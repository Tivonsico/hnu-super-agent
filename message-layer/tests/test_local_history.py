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
