import json
import sqlite3
from contextlib import contextmanager
from io import BytesIO
import threading
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener, urlopen

from noticehub.queue.watchdog import deliver_next_package, deliver_package_batch
from noticehub.runtime.service import DigestService
from noticehub.storage.sqlite.store import Store
from noticehub.platform.config import Settings
from noticehub.web.webapp import TaskWebServer


class PackageDeliveryTest(TestCase):
    def test_watchdog_submits_all_ready_packages_as_one_strict_batch(self):
        with TemporaryDirectory() as directory:
            store = Store(Path(directory) / "messages.sqlite3")
            stamp = datetime(2026, 11, 23, 9)
            package_ids = [
                store.submit_frontend_package(
                    {"kind": "new_task", "operation_id": key, "text": key}, stamp,
                )["package_ref"]["id"]
                for key in ("first", "second", "third")
            ]
            calls = []

            class BatchExecution:
                base_url = "http://fixture"
                configured = True

                def request(self, path, payload):
                    calls.append((path, payload))
                    return 200, {
                        "code": "OK",
                        "batch_id": payload["batch_id"],
                        "package_refs": payload["package_refs"],
                    }

            self.assertEqual(deliver_package_batch(store, BatchExecution()), "ACCEPTED")
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], "/api/router/notify")
            self.assertEqual(set(calls[0][1]), {"batch_id", "package_refs"})
            self.assertTrue(calls[0][1]["batch_id"].startswith("batch-"))
            self.assertEqual(calls[0][1]["package_refs"], [{"id": item} for item in package_ids])
            self.assertIsNone(store.next_package_delivery())

    def test_watchdog_rejects_partial_batch_receipt_without_acknowledging_any_package(self):
        with TemporaryDirectory() as directory:
            store = Store(Path(directory) / "messages.sqlite3")
            stamp = datetime(2026, 11, 23, 9)
            package_ids = [
                store.submit_frontend_package(
                    {"kind": "new_task", "operation_id": key, "text": key}, stamp,
                )["package_ref"]["id"]
                for key in ("first", "second")
            ]

            class PartialExecution:
                base_url = "http://fixture"
                configured = True

                def request(self, _path, payload):
                    return 200, {
                        "code": "OK",
                        "batch_id": payload["batch_id"],
                        "package_refs": [{"id": package_ids[0]}],
                    }

            self.assertEqual(deliver_package_batch(store, PartialExecution()), "ACK_UNKNOWN")
            self.assertIsNone(store.next_package_delivery())
            self.assertEqual(store.package_delivery_status()["pending_count"], 2)
            self.assertIsNone(store.next_package_delivery_batch())

    def test_retry_keeps_batch_id_and_members_when_a_new_package_arrives(self):
        with TemporaryDirectory() as directory:
            store = Store(Path(directory) / "messages.sqlite3")
            stamp = datetime(2026, 11, 23, 9)
            first = [
                store.submit_frontend_package(
                    {"kind": "new_task", "operation_id": key, "text": key}, stamp,
                )["package_ref"]["id"]
                for key in ("first", "second")
            ]
            batch = store.next_package_delivery_batch(stamp)
            for package_id in first:
                store.record_package_delivery_failure(package_id, "HTTP_503", stamp)
            store.submit_frontend_package(
                {"kind": "new_task", "operation_id": "third", "text": "third"}, stamp,
            )
            self.assertEqual(store.next_package_delivery_batch(stamp + timedelta(seconds=5)), batch)
            self.assertEqual(batch[1], first)

    def test_frontend_packages_are_listed_and_show_retry_then_acceptance(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "messages.sqlite3"
            stamp = datetime(2026, 11, 23, tzinfo=timezone.utc)
            store = Store(path)
            package_id = store.submit_frontend_package(
                {"kind": "new_task", "operation_id": "manual-1", "text": "整理实验结果"}, stamp,
            )["package_ref"]["id"]
            pet_id = store.submit_frontend_package(
                {"kind": "new_task", "operation_id": "desktop-pet-note:2", "text": "整理便签"}, stamp,
            )["package_ref"]["id"]
            store.record_package_delivery_failure(package_id, "HTTP_503", stamp)
            store.record_package_delivery_failure(package_id, "ACK_MISMATCH", stamp)
            reopened = Store(path)
            queue = reopened.package_delivery_status()
            self.assertEqual(queue["pending_count"], 2)
            self.assertEqual(queue["head"]["package_id"], package_id)
            self.assertEqual(queue["head"]["attempts"], 2)
            self.assertEqual(queue["head"]["last_error"], "ACK_MISMATCH")
            feed = reopened.inbox_feed(source="manual", q="整理", limit=2, offset=0)
            self.assertEqual([(item["package_id"], item["delivery_state"]) for item in feed],
                             [(package_id, "retry_wait"), (pet_id, "queued")])
            self.assertEqual([item["submission_origin"] for item in feed], ["frontend", "pet_note"])
            self.assertEqual(feed[0]["delivery_attempts"], 2)
            self.assertEqual(feed[0]["messages"][0]["content"], "整理实验结果")
            self.assertTrue(reopened.acknowledge_package_delivery(
                package_id, {"code": "REPLAYED", "package_ref": {"id": package_id}}, stamp,
            ))
            self.assertEqual(reopened.package_delivery_status()["head"]["package_id"], pet_id)
            item = reopened.inbox_feed(source="", q="", limit=1, offset=0, package_id=package_id)[0]
            self.assertEqual(item["delivery_state"], "accepted")

    def test_failed_delivery_leaves_other_packages_ready_and_retries_after_reopen(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "messages.sqlite3"
            store = Store(path)
            stamp = datetime(2026, 11, 23, 9)
            first, second = [store.submit_frontend_package(
                {"kind": "new_task", "operation_id": key, "text": key}, stamp,
            )["package_ref"]["id"] for key in ("first", "second")]
            store.record_package_delivery_failure(first, "HTTP_500", stamp)
            reopened = Store(path)
            self.assertEqual(reopened.next_package_delivery(stamp), second)
            self.assertTrue(reopened.acknowledge_package_delivery(
                second, {"code": "OK", "package_ref": {"id": second}}, stamp,
            ))
            self.assertIsNone(reopened.next_package_delivery(stamp))
            self.assertEqual(reopened.next_package_delivery(stamp + timedelta(seconds=5)), first)

    def test_sealed_package_survives_reopen_and_requires_matching_receipt(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "messages.sqlite3"
            store = Store(path)
            stamp = datetime(2026, 11, 23, tzinfo=timezone.utc)
            store.save_package_rule({"group_ids": ["12345"]})
            store.insert_message(
                msg_id="trigger-1", group_id="12345", group_name="课程群", content="实验提交",
                source="onebot", event="GROUP_MESSAGE_CREATE", account_id="83001",
                sender_id="10000", sender_role="admin", received_at=stamp,
            )
            self.assertIsNone(store.next_package_delivery())
            store.seal_message_packages(stamp + timedelta(minutes=5))
            package_id = store.list_message_packages()[0]["package_id"]

            reopened = Store(path)
            self.assertEqual(reopened.next_package_delivery(), package_id)
            self.assertFalse(reopened.acknowledge_package_delivery(
                package_id, {"code": "OK", "package_ref": {"id": "different"}}, stamp,
            ))
            self.assertEqual(reopened.next_package_delivery(), package_id)
            self.assertTrue(reopened.acknowledge_package_delivery(
                package_id, {"code": "REPLAYED", "package_ref": {"id": package_id}}, stamp,
            ))
            self.assertIsNone(Store(path).next_package_delivery())


    def test_opening_an_older_database_does_not_create_a_delivery_for_an_archived_package(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "messages.sqlite3"
            stamp = datetime(2026, 11, 23, tzinfo=timezone.utc)
            store = Store(path)
            store.save_package_rule({"group_ids": ["12345"]})
            store.insert_message(
                msg_id="archived", group_id="12345", content="旧通知",
                source="onebot", event="GROUP_MESSAGE_CREATE", account_id="83001",
                sender_role="admin", received_at=stamp,
            )
            store.seal_message_packages(stamp + timedelta(minutes=5))
            package_id = store.next_package_delivery()
            with sqlite3.connect(path) as connection:
                connection.execute("DROP TABLE package_delivery")

            reopened = Store(path)
            self.assertIsNone(reopened.next_package_delivery())
            self.assertEqual(reopened.read_package(package_id)["records"][0]["content"], "旧通知")
            self.assertIsNone(reopened.inbox_feed(source="", q="", limit=1, offset=0)[0]["delivery_state"])


class Day2HttpTest(TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(Path(directory.name) / "digest.sqlite3")
        self.received = []
        self.replayed = threading.Event()
        self.tickets = {}
        self.notes = {}
        self.memory_markdown = ""
        self.memory_views = {}
        self.handled_notices = []
        self.pending_notices = [{"id": "notice-1"}]
        self.execution_posts = []
        self.batch_ids = set()
        test = self

        class ExecutionFixture(BaseHTTPRequestHandler):
            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.assert_authorized()
                test.execution_posts.append(self.path)
                if self.path == "/api/router/notify":
                    refs = payload.get("package_refs")
                    batch_id = payload.get("batch_id")
                    package_refs = refs if refs is not None and batch_id is not None else [payload["package_ref"]]
                    test.received.extend(package_refs)
                    if any(ref["id"] not in test.tickets for ref in package_refs):
                        for ref in package_refs:
                            if ref["id"] in test.tickets:
                                continue
                            status, original = test.request("/api/packages/" + ref["id"])
                            test.assertEqual(status, 200)
                            ticket = {
                                "ticket_id": "B", "title": original["records"][0]["content"],
                                "description": {"text": "实验报告", "visible": 1},
                                "package_refs": [ref], "note_refs": [],
                                "nodes": [{"node_id": "B/1", "kind": "result", "text": "报告已生成",
                                           "refs": [{"kind": "package", "id": ref["id"]},
                                                    {"kind": "artifact", "id": "B/报告.txt"}]}],
                            }
                            test.tickets[ref["id"]] = ticket
                        if batch_id:
                            test.batch_ids.add(batch_id)
                        self.close_connection = True  # 已接管，但调用方没有收到回执
                        return
                    if batch_id:
                        self.respond(200, {"code": "REPLAYED", "batch_id": batch_id, "package_refs": package_refs})
                    else:
                        ref = package_refs[0]
                        self.respond(200, {"code": "REPLAYED", "package_ref": ref})
                    test.replayed.set()
                elif self.path == "/api/router/package-status":
                    self.respond(404, {"code": "REF_NOT_FOUND"})
                elif self.path == "/api/memory":
                    if payload["expected_markdown"] != test.memory_markdown:
                        self.respond(409, {"code": "CONFLICT"})
                        return
                    test.memory_markdown = payload["markdown"]
                    self.respond(200, {"code": "OK", "markdown": test.memory_markdown})
                else:
                    self.respond(202, {"code": "ACCEPTED", "operation_id": payload["operation_id"],
                                       "ticket_id": payload["ticket_id"]})

            def do_GET(self):
                self.assert_authorized()
                if self.path == "/api/notifications?state=pending":
                    self.respond(200, {"code": "OK", "items": test.pending_notices})
                elif self.path == "/api/notifications?state=handled":
                    self.respond(200, {"code": "OK", "items": test.handled_notices})
                elif self.path == "/api/tickets":
                    self.respond(200, {"code": "OK", "items": [{"ticket": t} for t in test.tickets.values()]})
                elif self.path == "/api/memory":
                    self.respond(200, {"code": "OK", "markdown": test.memory_markdown, "exceptions": []})
                elif self.path.startswith(("/api/memory/entries", "/api/memory/abilities")):
                    view = test.memory_views.get(self.path)
                    if view is None:
                        self.respond(404, {"code": "REF_NOT_FOUND"})
                    else:
                        self.respond(200, view)
                elif self.path.startswith("/api/memory/notes/"):
                    note = test.notes.get(self.path.removeprefix("/api/memory/notes/"))
                    if note:
                        self.respond(200, {"code": "OK", "note": note})
                    else:
                        self.respond(404, {"code": "REF_NOT_FOUND"})
                else:
                    self.respond(200, {"code": "OK", "ticket": next(iter(test.tickets.values()))})

            def assert_authorized(self):
                test.assertEqual(self.headers.get("Authorization"), "Bearer execution-secret")
                test.assertIsNone(self.headers.get("X-Token"))

            def respond(self, status, payload):
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        host = ThreadingHTTPServer(("127.0.0.1", 0), ExecutionFixture)
        runner = threading.Thread(target=host.serve_forever, daemon=True)
        runner.start()
        self.addCleanup(host.server_close)
        self.addCleanup(host.shutdown)
        self.web = TaskWebServer(
            Settings(
                web_host="127.0.0.1", web_port=0, web_token="web-secret", data_dir=Path(directory.name),
                execution_url="http://127.0.0.1:" + str(host.server_address[1]),
                execution_token="execution-secret", execution_data_root=directory.name, llm_enabled=True,
            ),
            self.store,
        )
        self.assertTrue(self.web.start())
        self.addCleanup(self.web.stop)
        self.base_url = "http://127.0.0.1:" + str(self.web.server.server_address[1])
        self.http = build_opener(ProxyHandler({}))

    def test_proxy_rejects_outdated_result_without_forwarding_confirm(self):
        self.tickets["package"] = {
            "ticket_id": "B", "title": "实验报告", "package_refs": [],
            "nodes": [{"node_id": "B/1", "kind": "result", "refs": []},
                      {"node_id": "B/2", "kind": "input", "refs": []}],
        }
        status, response = self.request("/api/tickets/actions", {
            "operation": "confirm", "operation_id": "old", "ticket_id": "B", "node_id": "B/1",
        })
        self.assertEqual((status, response["code"]), (409, "CONFLICT"))
        self.assertEqual(self.execution_posts, [])

    def test_execution_lists_are_copied_cached_and_invalidated_after_write(self):
        from noticehub.execution.client import ExecutionHost

        execution = ExecutionHost("http://127.0.0.1:1")
        with patch.object(execution, "_request", side_effect=[
            (200, {"items": [{"id": "old"}]}), (404, {}), (202, {}), (200, {"items": [{"id": "new"}]}),
        ]) as request:
            execution.request("/api/tickets")[1]["items"].clear()
            execution.request("/api/router/package-status", {"ids": ["p"]})
            self.assertEqual(execution.request("/api/tickets"), (200, {"items": [{"id": "old"}]}))
            execution.request("/api/tickets/actions", {"operation": "stop"})
            self.assertEqual(execution.request("/api/tickets"), (200, {"items": [{"id": "new"}]}))
            self.assertEqual(request.call_count, 4)

    def test_disabled_model_rejects_new_work_and_worker_feedback(self):
        self.web.settings.llm_enabled = False
        status, body = self.request("/api/packages", {"kind": "new_task", "operation_id": "off", "text": "任务"})
        self.assertEqual((status, body["code"]), (409, "MODEL_DISABLED"))
        status, body = self.request("/api/tickets/actions", {
            "operation": "feedback", "operation_id": "off-1", "ticket_id": "B", "node_id": "B/1", "text": "重做",
        })
        self.assertEqual((status, body["code"]), (409, "MODEL_DISABLED"))
        self.assertEqual(self.execution_posts, [])
        self.assertIsNone(self.store.next_package_delivery())

    def test_read_notification_is_local_persistent_and_idempotent(self):
        error = {"id": "notice-1", "code": "ERROR", "origin": "router", "package_ref": {"id": "p1"}}
        self.pending_notices = [error]
        path = "/api/workbench/notice-read"
        self.assertEqual(self.request(path, {"id": "notice-1"}, authenticated=False)[0], 401)
        for _ in range(2):
            self.assertEqual(self.request(path, {"id": "notice-1"}),
                             (200, {"code": "OK", "id": "notice-1"}))
        pending = self.request("/api/notifications?state=pending")[1]
        self.assertEqual(pending["items"], [])
        self.assertEqual(pending["errors"], [error])
        self.assertEqual(Store(self.store.path).unread_notices([error]), [])
        self.assertEqual(self.request(path, {"id": ""})[0], 400)
        self.assertEqual(self.execution_posts, [])

    def request(self, path, payload=None, *, authenticated=True, extra_headers=None):
        headers = {"X-Token": "web-secret"} if authenticated else {}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        headers.update(extra_headers or {})
        data = None if payload is None else json.dumps(payload).encode()
        request = Request(self.base_url + path, data=data, headers=headers)
        try:
            response = self.http.open(request, timeout=3)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def test_lost_ack_replays_then_published_ticket_points_to_the_same_package(self):
        task = {"kind": "new_task", "operation_id": "op-1", "text": " 请整理实验报告 "}
        self.assertEqual(self.request("/api/packages", task, extra_headers={"Content-Type": "text/plain"})[0], 400)
        self.assertEqual(self.request("/api/packages", task, extra_headers={"Origin": "https://example.test"})[0], 400)
        self.assertEqual(self.request("/api/raw/batch", {"raw_ids": [], "extra": True})[0], 400)
        status, first = self.request("/api/packages", task)
        self.assertEqual((status, first["code"]), (202, "QUEUED"))
        package_id = first["package_ref"]["id"]
        self.assertEqual(self.request("/api/packages", task), (200, {**first, "code": "REPLAYED"}))
        self.assertEqual(self.request("/api/packages", {**task, "text": "别的内容"})[0], 409)
        self.assertEqual(self.request("/api/packages/" + package_id, authenticated=False)[0], 401)

        self.assertEqual(deliver_next_package(self.store, self.web.execution), "ACK_UNKNOWN")
        later = datetime.now() + timedelta(seconds=10)
        with patch("noticehub.queue.watchdog.now_local", return_value=later):
            self.assertEqual(deliver_next_package(Store(self.store.path), self.web.execution), "ACCEPTED")
        self.assertIsNone(self.store.next_package_delivery())
        self.assertEqual(self.received, [first["package_ref"], first["package_ref"]])
        self.assertEqual(len(self.tickets), 1)

        status, detail = self.request("/api/tickets/B")
        self.assertEqual(status, 200)
        self.assertEqual(detail["available_package_ids"], [package_id])
        refs = detail["ticket"]["nodes"][0]["refs"]
        status, original = self.request("/api/packages/" + refs[0]["id"])
        self.assertEqual(status, 200)
        self.assertEqual(original["records"][0]["content"], task["text"])
        sent_at = datetime.fromisoformat(original["records"][0]["sent_at"]).astimezone().replace(tzinfo=None)
        self.assertEqual(detail["source_conversation"], {
            "source": "frontend", "id": "", "name": "", "sender": "", "sent_at": sent_at.isoformat(),
        })
        status, inbox = self.request("/api/inbox?feed=packages&package_id=" + quote(package_id))
        self.assertEqual(status, 200)
        self.assertEqual(len(inbox["items"]), 1)
        entry = inbox["items"][0]
        self.assertEqual(entry["package_id"], package_id)
        self.assertEqual([(message["msg_id"], message["content"]) for message in entry["messages"]],
                         [(entry["trigger_msg_id"], task["text"])])
        self.assertEqual(self.request("/api/notifications?state=pending")[1]["items"], [{"id": "notice-1"}])
        self.assertEqual(self.request("/api/tickets/actions", {
            "operation": "supplement", "operation_id": "keep-original", "ticket_id": "B", "text": "修改",
        }), (202, {"code": "ACCEPTED", "operation_id": "keep-original", "ticket_id": "B"}))

    def test_polled_channels_reach_published_ticket_with_original_package(self):
        from noticehub.receivers import chaoxing_receiver as cx, dingtalk_receiver as dt, wechat_receiver as wx

        settings = replace(
            self.web.settings, wechat_enabled=True, dingtalk_enabled=True, chaoxing_enabled=True,
            wechat_group_whitelist=("fixture@chatroom",), dingtalk_group_whitelist=("dt-course",),
            chaoxing_group_whitelist=("cx-course",), chaoxing_cookie="fixture",
        )
        service = DigestService(settings, store=self.store, pushers=[])
        stamp = datetime.now().astimezone().replace(microsecond=0)
        text = "请提交实验报告"
        dbs = self.store.path.parent / "message"
        dbs.mkdir()
        wx_db = dbs / "message_0.db"
        with sqlite3.connect(wx_db) as conn:
            table = wx.message_table_name("fixture@chatroom")
            conn.execute(f"CREATE TABLE {table}(local_id, local_type INTEGER, real_sender_id, create_time INTEGER, message_content)")
            conn.execute(f"INSERT INTO {table} VALUES (1, 1, NULL, ?, ?)", (int(stamp.timestamp()), text))
        with patch.object(wx.WeChatLocalReader, "start", return_value=True):
            service._start_wechat_reader()
        reader = service._wechat_reader
        reader._since = int(stamp.timestamp())
        with patch.object(wx, "locate_storage", return_value=dbs.parent), \
             patch.object(wx, "resolve_account_key", return_value=b"fixture"), \
             patch.object(wx, "resolve_key", return_value=b"fixture"), \
             patch.object(wx, "decrypt_database", return_value=wx_db.read_bytes()), \
             patch.object(wx, "_safe_group_names", return_value={"fixture@chatroom": "微信测试群"}):
            self.assertEqual(reader.scan_once(), 1)
            self.assertEqual(reader.scan_once(), 0)

        dt_dir = self.store.path.parent / "DBFiles"
        dt_dir.mkdir()
        listen_since_ms = int(stamp.timestamp()) * 1000 + 500
        self.store.save_dingtalk_sync_state({"last_created_at": listen_since_ms - 60000})
        with sqlite3.connect(dt_dir / "dingtalk.db") as conn:
            conn.executescript("CREATE TABLE tbconversation(cid,title); CREATE TABLE tbmsg_000(cid,mid,senderId,createdAt INTEGER,contentType INTEGER,content);")
            conn.execute("INSERT INTO tbconversation VALUES ('dt-course','钉钉测试群')")
            conn.execute("INSERT INTO tbmsg_000 VALUES ('dt-course','offline','staff',?,1,?)",
                         (listen_since_ms - 1, json.dumps({"text": "监听前的通知"})))
            conn.execute("INSERT INTO tbmsg_000 VALUES ('dt-course','m1','staff',?,1,?)",
                         (listen_since_ms, json.dumps({"text": text})))
        with patch.object(dt.time, "time_ns", return_value=listen_since_ms * 1_000_000), \
             patch.object(dt.DingTalkLocalReader, "start", return_value=True):
            service._start_dingtalk_reader()
        reader = service._dingtalk_reader
        with patch.object(reader, "_locate_db_dir", return_value=dt_dir.parent), \
             patch.object(reader, "_ensure_cipher"), patch.object(reader, "_rebuild_db", side_effect=lambda main, _wal: (main, (0, 0), 0)):
            self.assertEqual(reader.scan_once(), 1)
            self.assertEqual(reader.scan_once(), 0)

        class Client:
            def __init__(self, *_args, **_kwargs):
                pass

            def my_courses(self):
                return [{"course_id": "cx-course", "course_name": "学习通测试课"}]

            def notices(self):
                rows, last = next(notice_pages)
                if last:
                    service._chaoxing_reader.stop_event.set()
                return rows

        notice_text = "下周课程调整到三教 201"
        notes = [{"uuid": "m1", "courseId": "cx-course", "content": notice_text,
                  "sendTime": (stamp + timedelta(seconds=1)).isoformat()}]
        notice_pages = iter([([], False), (notes, False), (notes, True)])
        with patch.object(cx.ChaoxingReader, "start", return_value=True), patch.object(cx, "ChaoxingClient", Client):
            service._start_chaoxing_reader()
            with patch.object(service._chaoxing_reader._sync_requested, "wait"):
                service._chaoxing_reader._run()

        self.assertEqual(self.store.seal_message_packages(stamp + timedelta(minutes=6)), 3)
        host = self.web.execution
        seen = {}
        for _ in range(3):
            package_id = self.store.next_package_delivery()
            self.assertEqual(deliver_next_package(self.store, host), "ACK_UNKNOWN")
            with patch("noticehub.queue.watchdog.now_local", return_value=datetime.now() + timedelta(seconds=10)):
                self.assertEqual(deliver_next_package(self.store, host), "ACCEPTED")
            status, ticket = self.request("/api/tickets/B")
            self.assertEqual(status, 200)
            status, package = self.request("/api/packages/" + package_id)
            self.assertEqual(status, 200)
            source = package["records"][0]["source"]
            seen[source] = package_id
            self.assertEqual([record["content"] for record in package["records"]],
                             [notice_text if source == "chaoxing" else text])
            self.assertEqual(ticket["ticket"]["package_refs"], [{"id": package_id}])
            self.tickets.pop(package_id)
        self.assertEqual(set(seen), {"wechat", "dingtalk", "chaoxing"})

    def test_service_starts_its_watchdog_and_retries_without_a_manual_tick(self):
        task = {"kind": "new_task", "operation_id": "ll-1", "text": "自动交接任务"}
        status, submitted = self.request("/api/packages", task)
        self.assertEqual(status, 202)
        settings = replace(
            self.web.settings, web_enabled=False, onebot_enabled=False, attachments_enabled=False,
            wechat_enabled=False, chaoxing_enabled=False, dingtalk_enabled=False,
            log_dir=self.store.path.parent,
        )
        service = DigestService(settings, store=self.store, pushers=[])
        with patch("noticehub.queue.watchdog.POLL_SECONDS", 0.05):
            service.start(start_bot=False)
            try:
                self.assertTrue(self.replayed.wait(8))
            finally:
                service.stop()
        self.assertEqual(self.received, [submitted["package_ref"], submitted["package_ref"]])
        self.assertIsNone(self.store.next_package_delivery())

    def test_only_a_published_result_reference_can_open_the_shared_file(self):
        folder = self.store.path.parent / "artifacts" / "B"
        folder.mkdir(parents=True)
        (folder / "报告.txt").write_bytes(b"published")
        (folder / "other.txt").write_bytes(b"unpublished")
        self.tickets["pkg"] = {
            "ticket_id": "B", "nodes": [
                {"kind": "result", "refs": [{"kind": "artifact", "id": "B/报告.txt"}]},
            ],
        }
        path = "/api/artifacts/B/" + quote("报告.txt", safe="")
        with urlopen(Request(self.base_url + path, headers={"X-Token": "web-secret"}), timeout=3) as response:
            self.assertEqual(response.read(), b"published")
            self.assertIn("attachment", response.headers["Content-Disposition"])
        self.assertEqual(self.request(path, authenticated=False)[0], 401)
        self.assertEqual(self.request("/api/artifacts/B/other.txt")[0], 404)
        self.assertEqual(self.request("/api/artifacts/B/%2e%2e%2Fsecret")[0], 400)

    def test_published_pdf_opens_inline_and_has_an_explicit_download(self):
        folder = self.store.path.parent / "artifacts" / "B"
        folder.mkdir(parents=True)
        pdf = b"%PDF-1.7"
        (folder / "交付.PDF").write_bytes(pdf)
        (folder / "页面.html").write_bytes(b"<html></html>")
        self.tickets["pkg"] = {"ticket_id": "B", "nodes": [{"kind": "result", "refs": [
            {"kind": "artifact", "id": "B/交付.PDF"}, {"kind": "artifact", "id": "B/页面.html"},
        ]}]}
        for filename, query, response_type, disposition, content in (
            ("交付.PDF", "", "application/pdf", "inline", pdf),
            ("交付.PDF", "?download=1", "application/octet-stream", "attachment", pdf),
            ("页面.html", "", "application/octet-stream", "attachment", b"<html></html>"),
        ):
            path = "/api/artifacts/B/" + quote(filename, safe="") + query
            with urlopen(Request(self.base_url + path, headers={"X-Token": "web-secret"}), timeout=3) as response:
                self.assertEqual(response.read(), content)
                self.assertEqual(response.headers["Content-Type"], response_type)
                self.assertTrue(response.headers["Content-Disposition"].startswith(disposition + ";"))
                self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")

    def test_office_preview_returns_converted_pdf_and_preserves_original_download(self):
        from noticehub.execution.office_preview import OfficePreviewError
        folder = self.store.path.parent / "artifacts" / "B"
        folder.mkdir(parents=True)
        original = b"original Word file"
        (folder / "成果.docx").write_bytes(original)
        self.tickets["pkg"] = {"ticket_id": "B", "nodes": [{"kind": "result", "refs": [
            {"kind": "artifact", "id": "B/成果.docx"},
        ]}]}
        path = "/api/artifacts/B/" + quote("成果.docx", safe="")
        headers = {"X-Token": "web-secret"}
        pdf = b"%PDF-1.7"

        @contextmanager
        def convert(source, suffix, size):
            self.assertEqual((source.read(), suffix, size), (original, ".docx", len(original)))
            yield BytesIO(pdf), len(pdf)

        with patch("noticehub.execution.office_preview.open_office_preview", side_effect=convert) as converter:
            with urlopen(Request(self.base_url + path + "?preview=1", headers=headers), timeout=3) as response:
                self.assertEqual(response.read(), pdf)
                self.assertEqual(response.headers["Content-Type"], "application/pdf")
                self.assertTrue(response.headers["Content-Disposition"].startswith("inline;"))
            for query in ("", "?preview=1&download=1"):
                with urlopen(Request(self.base_url + path + query, headers=headers), timeout=3) as response:
                    self.assertEqual(response.read(), original)
                    self.assertTrue(response.headers["Content-Disposition"].startswith("attachment;"))
            self.assertEqual(self.request(path + "?preview=1", authenticated=False)[0], 401)
            converter.assert_called_once()
        with patch("noticehub.execution.office_preview.open_office_preview",
                   side_effect=OfficePreviewError(503, "暂时无法预览")):
            with self.assertRaises(HTTPError) as raised:
                urlopen(Request(self.base_url + path + "?preview=1", headers=headers), timeout=3)
            self.assertEqual(raised.exception.code, 503)
            self.assertIn("下载原件", raised.exception.read().decode())
            raised.exception.close()

    def test_opening_unicode_artifact_does_not_inherit_project_cwd(self):
        folder = self.store.path.parent / "artifacts" / "B"
        folder.mkdir(parents=True)
        filename = "计算机网络大纲.md"
        (folder / filename).write_text("正文", encoding="utf-8")
        self.tickets["pkg"] = {"ticket_id": "B", "nodes": [{"kind": "result", "refs": [
            {"kind": "artifact", "id": "B/" + filename},
        ]}]}
        path = "/api/artifacts/B/" + quote(filename, safe="")
        with patch("noticehub.execution.web.subprocess.Popen") as launch:
            with urlopen(Request(self.base_url + path + "?open=1",
                                 headers={"X-Token": "web-secret"}), timeout=3) as response:
                self.assertEqual(json.loads(response.read()), {"code": "OK", "filename": filename})
        command, kwargs = launch.call_args
        self.assertEqual(command[0][0], "open")
        self.assertEqual(command[0][1], str((folder / filename).resolve()))
        self.assertEqual(kwargs["cwd"], "/")
        self.assertEqual(kwargs["env"]["PWD"], "/")

    def test_workbench_can_read_the_note_referenced_by_a_ticket(self):
        note = {"note_id": "n-B", "ticket_id": "B", "session_id": "worker-B",
                "created_at": "2026-11-23T09:00:00+08:00", "content": "正式笔记\n保留原话。",
                "evidence_refs": [{"kind": "operation", "id": "reply-B"}]}
        self.notes["n-B"] = note
        self.tickets["pkg"] = {"ticket_id": "B", "nodes": [
            {"kind": "note", "refs": [{"kind": "note", "id": "n-B"}]},
        ]}

        status, body = self.request("/api/tickets/B")
        self.assertEqual(status, 200)
        ref, = body["ticket"]["nodes"][0]["refs"]
        path = "/api/memory/notes/" + ref["id"]
        self.assertEqual(self.request(path), (200, {"code": "OK", "note": note}))
        self.assertEqual(self.request(path, authenticated=False)[0], 401)
        self.assertEqual(self.request("/api/memory/notes/missing"), (404, {"code": "REF_NOT_FOUND"}))
        self.assertEqual(self.request("/api/memory/notes/%2E%2E%2Fnotes"), (400, {"code": "INVALID_INPUT"}))

    def test_workbench_passes_full_memory_and_conflicts_through_the_same_origin_proxy(self):
        path = "/api/memory"
        self.assertEqual(self.request(path, authenticated=False)[0], 401)
        self.assertEqual(self.request(path), (200, {"code": "OK", "markdown": "", "exceptions": []}))

        original = "\r\n" + "例" * 12_000 + "\r\n[能力](abilities/writing.md)\r\n"
        updated = original + "记住末段。\n"
        first = {"expected_markdown": "", "markdown": original}
        second = {"expected_markdown": original, "markdown": updated}
        self.assertEqual(self.request(path, first, authenticated=False)[0], 401)
        self.assertEqual(self.request(path, first, extra_headers={"Origin": "https://example.test"}),
                         (403, {"code": "AUTHORIZATION_REQUIRED"}))
        self.assertEqual(self.memory_markdown, "")
        self.assertEqual(self.request(path, first, extra_headers={"Origin": self.base_url}),
                         (200, {"code": "OK", "markdown": original}))
        self.assertEqual(self.request(path, second), (200, {"code": "OK", "markdown": updated}))
        self.assertEqual(self.request(path, first), (409, {"code": "CONFLICT"}))
        self.assertEqual(self.request(path), (200, {"code": "OK", "markdown": updated, "exceptions": []}))

    def test_workbench_can_edit_large_memory_and_rejects_unreadable_drafts(self):
        path = "/api/memory"
        original = "a" * (5 * 1024 * 1024) + "\n原正文末段\n"
        updated = original + "记住这条补充。\n"
        self.assertEqual(self.request(path, {"expected_markdown": "", "markdown": original})[0], 200)
        self.assertEqual(self.request(path, {"expected_markdown": original, "markdown": updated})[0], 200)

        oversized = "\n" * (4 * 1024 * 1024)  # JSON 中每个换行占两个字节。
        status, body = self.request(path, {"expected_markdown": updated, "markdown": oversized})
        self.assertEqual((status, body.get("code")), (400, "MEMORY_TOO_LARGE"))
        status, body = self.request(path)
        self.assertEqual((status, body.get("code")), (200, "OK"))
        self.assertTrue(body["markdown"] == updated, "拒绝超限草稿后，已保存正文应保持完整")

    def test_workbench_reads_review_counts_and_preference_sources_through_the_same_origin_proxy(self):
        source = {"note_id": "n-2", "kind": "operation", "id": "op-2",
                  "text": "今后课堂汇报用短句。", "occurred_at": "2026-11-23T09:00:00+08:00"}
        ability = {"ability_id": "slides", "title": "课堂汇报"}
        entry = {"scope": "ability", "ability_id": "slides", "ability_title": "课堂汇报",
                 "entry_id": "wording", "text": "课堂汇报用短句。",
                 "note_ids": ["n-2"], "sources": [source], "corrected_by_user": False, "active": True}
        self.memory_views = {
            "/api/memory/entries": {"code": "OK", "items": []},
            "/api/memory/abilities": {"code": "OK", "items": [ability]},
            "/api/memory/abilities/slides": {"code": "OK", **ability, "entries": [entry]},
        }
        self.handled_notices = [{
            "id": "review-1", "origin": "Dreamer", "code": "MEMORY_REVIEW", "state": "handled", "answer": "allow",
            "memory_review": {"state": "completed", "result": {"reviewed_count": 2, "changed_entries": 1}},
        }]

        for path, view in self.memory_views.items():
            self.assertEqual(self.request(path, authenticated=False)[0], 401)
            self.assertEqual(self.request(path), (200, view))
        self.assertEqual(self.request("/api/memory/abilities/missing"), (404, {"code": "REF_NOT_FOUND"}))
        self.assertEqual(self.request("/api/memory/abilities/%2E%2E%2Fnotes"), (400, {"code": "INVALID_INPUT"}))
        self.assertEqual(self.request("/api/notifications?state=handled"),
                         (200, {"code": "OK", "items": self.handled_notices}))

    def test_archive_can_restore_a_package_without_changing_delivery(self):
        original = self.request("/api/packages", {"kind": "new_task", "operation_id": "archive", "text": "任务"})
        self.assertEqual(original[0], 202)
        package_id = original[1]["package_ref"]["id"]
        entries = [[2, package_id]]
        path = "/api/inbox?feed=packages"
        self.assertEqual(self.request("/api/inbox/archive", {"entries": entries})[0], 200)
        self.assertEqual(self.request(path)[1]["items"], [])
        self.assertEqual(self.request(path + "&archived=1")[1]["items"][0]["package_id"], package_id)
        self.assertEqual(self.request("/api/inbox/archive", {"entries": entries, "archived": False})[0], 200)
        self.assertEqual(self.request(path)[1]["items"][0]["package_id"], package_id)
        self.assertEqual(self.store.next_package_delivery(), package_id)

    def test_desktop_pet_session_is_local_and_single_use(self):
        from http.client import HTTPConnection
        from urllib.parse import urlsplit

        pet = self.web.server.desktop_pet
        with patch("noticehub.web.desktop_pet.webbrowser.open", return_value=True) as launch:
            self.assertTrue(pet._open_workbench("#tasks"))
        url = urlsplit(launch.call_args.args[0])
        self.assertEqual(url.path, "/api/desktop-pet/session")
        self.assertEqual(url.fragment, "tasks")

        def request(host):
            connection = HTTPConnection(url.hostname, url.port, timeout=3)
            try:
                connection.request("GET", url.path + "?" + url.query, headers={"Host": host})
                response = connection.getresponse()
                response.read()
                return response.status, dict(response.getheaders())
            finally:
                connection.close()

        self.assertEqual(request("example.test")[0], 403)
        status, headers = request(url.netloc)
        self.assertEqual(status, 303)
        self.assertEqual(headers["Location"], "/")
        self.assertTrue(headers["Set-Cookie"])
        self.assertEqual(request(url.netloc)[0], 401)

    def test_tokenless_loopback_rejects_an_unrecognized_host_header(self):
        self.web.server.token = ""
        task = {"kind": "new_task", "operation_id": "local-op", "text": "实验任务"}
        self.assertEqual(self.request(
            "/api/packages", task, authenticated=False, extra_headers={"Host": "example.test"},
        ), (403, {"code": "INVALID_HOST"}))
        self.assertIsNone(self.store.next_package_delivery())
        self.assertEqual(self.request("/api/packages", task, authenticated=False)[0], 202)

    def test_reminder_preferences_are_authenticated_validated_and_persisted(self):
        path = "/api/settings/reminders"
        self.assertEqual(self.request(path, authenticated=False)[0], 401)
        self.assertEqual(self.request(path)[1]["preferences"],
                         {"action": True, "result": True, "problem": True})
        values = {"action": True, "result": False, "problem": False}
        self.assertEqual(self.request(path, values), (200, {"code": "OK", "preferences": values}))
        self.assertEqual(self.request(path, {**values, "action": "off"})[0], 400)
        self.assertEqual(self.request(path)[1]["preferences"], values)
        self.assertEqual(json.loads(Store(self.store.path).meta_get("web_reminder_preferences")), values)

    def test_attachment_reference_and_download_require_execution_identity(self):
        file = {"filename": "实验.txt", "operation_id": "up-1", "content_base64": "aGVsbG8="}
        status, result = self.request("/api/raw/attachments", file)
        self.assertEqual(status, 201)
        ref = result["ref"]
        self.assertEqual(self.request("/api/raw/attachments", file), (200, {"code": "REPLAYED", "ref": ref}))
        self.assertEqual(self.request("/api/raw/attachments", {**file, "filename": "../other"})[0], 400)
        self.assertEqual(self.request("/api/raw/attachments", {**file, "content_base64": "b3RoZXI="})[0], 409)
        request = {"raw_id": ref["id"], "authorized": True}
        self.assertEqual(self.request("/api/raw/download", request)[0], 403)
        status, downloaded = self.request(
            "/api/raw/download", request, extra_headers={"Authorization": "Bearer execution-secret"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(Path(downloaded["file_path"]).read_bytes(), b"hello")
        status, task = self.request("/api/packages", {
            "kind": "new_task", "operation_id": "task-1", "attachment_refs": [ref],
        })
        self.assertEqual(status, 202)
        status, original = self.request("/api/packages/" + task["package_ref"]["id"])
        self.assertEqual(status, 200)
        self.assertEqual(original["records"][0]["package_role"], "trigger")
        self.assertEqual((original["records"][0]["ref"], original["records"][0]["download_state"]),
                         (ref, "DOWNLOADED"))
