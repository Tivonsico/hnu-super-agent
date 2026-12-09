from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

from noticehub.platform.config import Settings
from noticehub.receivers import local_history
from noticehub.receivers import chaoxing_receiver as cx, dingtalk_receiver as dt, wechat_receiver as wx
from noticehub.platform.timeutil import parse_iso


class LocalHistoryTest(unittest.TestCase):
    def test_wechat_reads_text_from_selected_conversation_and_reports_unreadable_shard(self):
        with tempfile.TemporaryDirectory() as tmp:
            storage = Path(tmp)
            folder = storage / "message"
            folder.mkdir()
            db = folder / "message_0.db"
            other_shard = folder / "message_1.db"
            other_shard.touch()
            with sqlite3.connect(db) as conn:
                for group in ("g1@chatroom", "g2@chatroom"):
                    table = wx.message_table_name(group)
                    conn.execute(f"CREATE TABLE {table}(local_id, local_type INTEGER, real_sender_id, create_time INTEGER, message_content)")
                    conn.execute(f"INSERT INTO {table} VALUES (1, 1, NULL, 1700000000, '通知')")
            with patch.object(wx, "locate_storage", return_value=storage), \
                 patch.object(wx, "manual_key", return_value=b"fixture"), \
                 patch.object(wx, "resolve_key", side_effect=[b"fixture", None]), \
                 patch.object(wx, "decrypt_database", return_value=db.read_bytes()), \
                 patch.object(wx, "_safe_group_names", return_value={"g1@chatroom": "测试群"}):
                rows, error = local_history._read_records(Settings(), "wechat", ["g1@chatroom"], parse_iso(1699999999), Mock())
        self.assertEqual([row["msg_id"] for row in rows], ["wechat:g1@chatroom:1"])
        self.assertEqual(rows[0]["group_name"], "测试群")
        self.assertIn("1 个分片读取失败", error)

    def test_dingtalk_reads_history_snapshot_without_live_cursor(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "DBFiles"
            folder.mkdir()
            with sqlite3.connect(folder / "dingtalk.db") as conn:
                conn.executescript("""
                    CREATE TABLE tbconversation(cid TEXT, title TEXT);
                    CREATE TABLE tbmsg_000(cid TEXT, mid TEXT, senderId TEXT, createdAt INTEGER, contentType INTEGER, content TEXT);
                    INSERT INTO tbconversation VALUES ('g1', '选中会话'), ('g2', '未订阅会话');
                """)
                conn.executemany("INSERT INTO tbmsg_000 VALUES (?, ?, 'user', ?, 1, ?)", [
                    ("g1", "older", 1699999998000, '{"text":"旧消息"}'),
                    ("g1", "chosen", 1700000000000, '{"text":"通知"}'),
                    ("g2", "other", 1700000000000, '{"text":"其它会话"}'),
                ])
            settings = Settings()
            cipher = Mock()
            cipher.decrypt.side_effect = lambda page: page
            def install_cipher(reader, _directory):
                reader._cipher = cipher
            with patch.object(dt.DingTalkLocalReader, "_locate_db_dir", return_value=Path(tmp)), \
                 patch.object(dt.DingTalkLocalReader, "_ensure_cipher", install_cipher):
                rows, error = local_history._read_records(settings, "dingtalk", ["g1"], parse_iso(1699999999), Mock())
            self.assertEqual(error, "")
            self.assertEqual([row["msg_id"] for row in rows], ["dingtalk:g1:chosen"])
            self.assertEqual(rows[0]["group_name"], "选中会话")
            self.assertFalse(getattr(settings, "dingtalk_status", None))
            cipher.close.assert_called_once()

    def test_chaoxing_uses_notice_dates_and_surfaces_expired_login(self):
        settings = Settings(chaoxing_cookie="fixture")
        client = Mock()
        client.my_courses.return_value = [{"course_id": "c1", "course_name": "数学"}]
        client.notices.return_value = {"data": [
            {"uuid": "dated", "content": "课程名称：数学", "sendTime": 1700000000000},
            {"uuid": "undated", "content": "课程名称：数学"},
        ]}
        with patch.object(cx, "ChaoxingClient", return_value=client):
            rows, error = local_history._read_records(settings, "chaoxing", ["c1"], parse_iso(1699999999), Mock())
            self.assertFalse(error)
            self.assertEqual([(row["msg_id"], row["ts"]) for row in rows],
                             [("chaoxing:c1:dated", "1700000000000"), ("chaoxing:c1:undated", "")])
            client.notices.side_effect = cx.ChaoxingAuthError("expired")
            with self.assertRaisesRegex(RuntimeError, "重新连接后导入"):
                local_history._read_records(settings, "chaoxing", ["c1"], parse_iso(1699999999), Mock())

    def test_manual_homework_import_only_packages_verified_pending_work_once(self):
        from noticehub.storage.sqlite.store import Store

        settings = Settings(chaoxing_cookie="fixture")
        client = Mock()
        client.endpoints = cx.ENDPOINTS
        client.parse_work_window.return_value = ("", "2099-06-20 23:59")
        client.my_courses.return_value = [
            {"course_id": "c1", "course_name": "数学", "clazz_id": "cl1", "cpi": "p1"},
        ]
        assignments = [
            ("交过的实验", "已提交"), ("状态未知", "进行中"), ("待写实验", "未提交"),
            ("重名", "未提交"), ("重名", "已完成"),
        ]
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = {"workEnc": "w", "openc": "o", "enc": "e"}
        client.work_list.return_value = [
            {"title": name, "url": f"/work?workId={i}", "status": status}
            for i, (name, status) in enumerate(assignments)
        ]
        titles = ["交过的实验", "状态未知", "重名", "待写实验", "待写实验"]
        client.notices.return_value = [
            {"uuid": str(i), "courseId": "c1", "title": f"作业：{title}",
             "content": f"作业名称：{title}", "sendTime": 1700000000000 + i * 1000}
            for i, title in enumerate(titles)
        ]
        with tempfile.TemporaryDirectory() as tmp, patch.object(cx, "ChaoxingClient", return_value=client):
            store = Store(Path(tmp) / "messages.sqlite3")
            for expected_inserted in (len(titles), 0):
                result = local_history.import_range(
                    settings, store, source="chaoxing", groups=["c1"],
                    since=parse_iso(1699999999), until=parse_iso(1700000020),
                    progress=Mock(), cancel=lambda: False,
                )
                self.assertTrue(result["ok"])
                self.assertEqual(result["scanned"], len(titles))
                self.assertEqual(result["inserted"], expected_inserted)
            ids = [f"chaoxing:c1:{i}" for i in range(len(titles))]
            self.assertEqual(store.read_raw_in_batch(ids)["missing_refs"], [])
            packages = store.list_message_packages()
            self.assertEqual(len(packages), 1)
            members = store.read_package(packages[0]["package_id"])["records"]
            self.assertEqual([row["ref"]["id"] for row in members], ["chaoxing:work:c1:2"])
            self.assertEqual(client.work_list.call_count, 2)

    def test_manual_history_matches_explicit_id_before_titles_and_preserves_unverified(self):
        settings = Settings(chaoxing_cookie="fixture")
        client = Mock()
        client.endpoints = cx.ENDPOINTS
        client.parse_work_window.return_value = ("", "2099-06-20 23:59")
        client.my_courses.return_value = [
            {"course_id": cid, "clazz_id": "cl", "cpi": "p", "course_name": cid} for cid in ("A", "B", "C")
        ]
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = {"workEnc": "w", "openc": "o", "enc": "e"}
        works = [
            {"title": "实验", "status": status, "url": f"/work?workId={key}"}
            for status, key in (("未提交", "1"), ("已交", "2"))
        ]
        client.work_list.side_effect = [works, cx.ChaoxingError("unavailable")]
        client.notices.return_value = [
            {"uuid": f"n{i}", "courseId": cid, "title": "作业：实验", "sendTime": stamp,
             "attachment": {"att_web": {"url": f"https://example.test/assignment?course=42&amp;workId={key}"}}}
            for i, (cid, key, stamp) in enumerate((
                ("A", "1", 1700000000), ("A", "2", 1700000000), ("A", "3", 1700000000),
                ("B", "1", 1700000000), ("C", "1", 1700000002),
            ))
        ]
        with patch.object(cx, "ChaoxingClient", return_value=client):
            records, warning = local_history._read_records(
                settings, "chaoxing", ["A", "B", "C"], parse_iso(1699999999), Mock(), until=parse_iso(1700000001)
            )
        self.assertEqual([row["verified_work"]["msg_id"] for row in records if row.get("verified_work")],
                         ["chaoxing:work:A:1"])
        self.assertTrue(all(row["history_only"] for row in records[:4]))
        self.assertEqual([call.args[0] for call in client.work_list.call_args_list], ["A", "B"])
        self.assertIn("1 门课程", warning)

    def test_old_packaged_notice_and_canonical_work_are_not_dispatched_twice(self):
        from noticehub.storage.sqlite.store import Store

        settings = Settings(chaoxing_cookie="fixture")
        client = Mock()
        client.endpoints = cx.ENDPOINTS
        client.parse_work_window.return_value = ("", "2099-06-20 23:59")
        client.my_courses.return_value = [{"course_id": "c1", "clazz_id": "cl", "cpi": "p"}]
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = {"workEnc": "w", "openc": "o", "enc": "e"}
        client.work_list.return_value = [
            {"title": f"实验{n}", "status": "未提交", "url": f"/work?workId={n}"} for n in (1, 2)
        ]
        client.notices.return_value = [
            {"uuid": f"n{n}", "courseId": "c1", "sendTime": 1700000000, "title": f"作业：实验{n}"}
            for n in (1, 2)
        ]
        with tempfile.TemporaryDirectory() as tmp, patch.object(cx, "ChaoxingClient", return_value=client):
            store = Store(Path(tmp) / "messages.sqlite3")
            old = cx.to_record("c1", "数学", "n1", "作业：实验1", "", ts="1700000000")
            seen = cx.to_record("c1", "数学", "work:c1:2", "未提交作业：实验2", "", ts="1700100000", event="WORK_DUE")
            for row in (old, seen):
                row.update(route_to_router=True, received_at=row["ts"])
                store.insert_catchup_messages([row], parse_iso(1700200000))
            result = local_history.import_range(
                settings, store, source="chaoxing", groups=["c1"], since=parse_iso(1699999999),
                until=parse_iso(1700000010), progress=Mock(), cancel=lambda: False,
            )
            self.assertTrue(result["ok"])
            self.assertEqual(store.known_message_ids(["chaoxing:work:c1:1", "chaoxing:work:c1:2"]), {"chaoxing:work:c1:2"})
            self.assertEqual(len(store.list_message_packages()), 2)

    def test_manual_history_unknown_status_can_be_rechecked_on_retry(self):
        from noticehub.storage.sqlite.store import Store

        settings = Settings(chaoxing_cookie="fixture")
        client = Mock()
        client.endpoints = cx.ENDPOINTS
        client.parse_work_window.return_value = ("", "2099-06-20 23:59")
        client.my_courses.return_value = [{"course_id": "c1", "clazz_id": "cl", "cpi": "p"}]
        client.notices.return_value = [{"uuid": "n1", "courseId": "c1", "sendTime": 1700000000, "title": "作业：实验"}]
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = {"workEnc": "w", "openc": "o", "enc": "e"}
        client.work_list.side_effect = [cx.ChaoxingError("timeout"), cx.ChaoxingAuthError("login"), [
            {"title": "实验", "status": "未提交", "url": "/work?workId=1"}
        ]]
        with tempfile.TemporaryDirectory() as tmp, patch.object(cx, "ChaoxingClient", return_value=client):
            store = Store(Path(tmp) / "messages.sqlite3")
            for succeeded, inserts in [(False, 1), (False, 0), (True, 0)]:
                result = local_history.import_range(
                    settings, store, source="chaoxing", groups=["c1"], since=parse_iso(1699999999),
                    until=parse_iso(1700000010), progress=Mock(), cancel=lambda: False,
                )
                self.assertEqual(result["ok"], succeeded)
                self.assertEqual(result["inserted"], inserts)
                self.assertEqual(len(store.list_message_packages()), int(succeeded))
            self.assertEqual(store.known_message_ids(["chaoxing:work:c1:1"]), {"chaoxing:work:c1:1"})
