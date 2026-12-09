import io
import logging
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from noticehub.receivers.chaoxing_receiver import (
    ChaoxingClient,
    ChaoxingError,
    ChaoxingHTTPError,
    ChaoxingReader,
    ENDPOINTS,
    parse_deadline,
    to_record,
)


def _finish(retries, seconds=10):
    """Wait for the queued retries. One that never ends fails the test instead of hanging it."""
    waiter = threading.Thread(target=retries.wait, daemon=True)
    waiter.start()
    waiter.join(seconds)
    if waiter.is_alive():
        raise AssertionError("后台补抓没有结束")


class ChaoxingTests(unittest.TestCase):
    WORK_URL = "https://mooc1-api.chaoxing.com/mooc-ans/mooc2/work/task"
    DEGRADED = "截止时间：2099-01-05 23:59\n学习通作业正文暂未读取。\n详情：" + WORK_URL
    COMPLETE = "截止时间：2099-01-05 23:59\n详情：" + WORK_URL + "\n作业详情：\n需完成实验报告"

    def _stored_degraded_work(self, folder):
        """A real store holding one assignment whose text was missing when it was packaged."""
        from types import SimpleNamespace
        from noticehub.receivers.chaoxing_work import DetailRetries, retry_degraded_details
        from noticehub.storage.sqlite.store import Store

        store = Store(Path(folder) / "messages.sqlite3")
        record = to_record("c1", "课程", "work:c1:1", "实验", self.DEGRADED, event="WORK_DUE")
        self.assertTrue(store.insert_message(**record))
        settings, retries = SimpleNamespace(chaoxing_cookie="cookie"), DetailRetries()

        def read():
            return retry_degraded_details(store.read_raw_in_batch([record["msg_id"]]), settings, store, retries)

        def latest():
            return store.latest_chaoxing_work("c1", record["msg_id"])["content"]

        return retries, read, latest

    def test_raw_read_answers_before_chaoxing_does_and_the_retry_completes_the_store(self):
        from noticehub.receivers import chaoxing_work

        entered, release, fetched = threading.Event(), threading.Event(), []

        def fetch(url, cookie, deadline):
            fetched.append(url)
            entered.set()
            release.wait(5)
            return "需完成实验报告"

        with tempfile.TemporaryDirectory() as folder, patch.object(chaoxing_work, "assignment_text", fetch):
            retries, read, latest = self._stored_degraded_work(folder)
            started = time.monotonic()
            first = read()
            # The read came back while Chaoxing had not answered yet.
            self.assertLess(time.monotonic() - started, 2)
            self.assertEqual(first["degraded_refs"], [{"id": "chaoxing:work:c1:1"}])
            self.assertEqual(first["records"][0]["content"], "实验\n" + self.DEGRADED)
            self.assertTrue(entered.wait(5))
            release.set()
            _finish(retries)
            self.assertEqual(fetched, [self.WORK_URL])
            self.assertEqual(latest(), "实验\n" + self.COMPLETE)
            second = read()
            _finish(retries)
            self.assertNotIn("degraded_refs", second)
            self.assertEqual(second["records"][0]["content"], "实验\n" + self.COMPLETE)
            self.assertEqual(fetched, [self.WORK_URL])

    def test_failed_retry_keeps_the_marker_and_waits_before_fetching_again(self):
        from noticehub.receivers import chaoxing_work

        clock = [1000.0]
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(chaoxing_work, "monotonic", lambda: clock[0]), \
                patch.object(chaoxing_work, "assignment_text", return_value="") as fetch:
            retries, read, latest = self._stored_degraded_work(folder)
            first = read()
            _finish(retries)
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(first["degraded_refs"], [{"id": "chaoxing:work:c1:1"}])
            self.assertEqual(first["records"][0]["content"], "实验\n" + self.DEGRADED)
            self.assertEqual(latest(), "实验\n" + self.DEGRADED)
            # Inside the retry interval a read only returns the stored text.
            clock[0] += 30
            second = read()
            _finish(retries)
            self.assertEqual(fetch.call_count, 1)
            self.assertEqual(second["degraded_refs"], [{"id": "chaoxing:work:c1:1"}])
            self.assertEqual(latest(), "实验\n" + self.DEGRADED)
            # Once the interval has passed, the next read fetches again.
            clock[0] += 31
            read()
            _finish(retries)
            self.assertEqual(fetch.call_count, 2)

    def test_reads_during_a_retry_share_that_retry(self):
        from noticehub.receivers import chaoxing_work

        entered, release, fetched = threading.Event(), threading.Event(), []

        def fetch(url, cookie, deadline):
            fetched.append(url)
            entered.set()
            release.wait(5)
            return "需完成实验报告"

        with tempfile.TemporaryDirectory() as folder, patch.object(chaoxing_work, "assignment_text", fetch):
            retries, read, latest = self._stored_degraded_work(folder)
            for _ in range(3):
                read()
            self.assertTrue(entered.wait(5))
            release.set()
            _finish(retries)
            self.assertEqual(fetched, [self.WORK_URL])
            self.assertEqual(latest(), "实验\n" + self.COMPLETE)

    def test_a_retry_that_fails_does_not_stop_the_retries_behind_it(self):
        import sqlite3
        from types import SimpleNamespace
        from unittest.mock import Mock
        from noticehub.receivers.chaoxing_work import DetailRetries, retry_degraded_details

        def degraded(raw_id):
            return {"source": "chaoxing", "ref": {"id": raw_id},
                    "content": "实验\n学习通作业正文暂未读取。\n详情：" + self.WORK_URL}

        retries, settings = DetailRetries(), SimpleNamespace(chaoxing_cookie="cookie")
        busy, healthy = Mock(), Mock()
        busy.complete_chaoxing_work.side_effect = sqlite3.OperationalError("database is locked")
        with patch("noticehub.receivers.chaoxing_work.assignment_text", return_value="需完成实验报告") as fetch, \
                self.assertLogs("noticehub.receivers.chaoxing_work", level="ERROR"):
            retry_degraded_details({"code": "OK", "records": [degraded("work-1")]}, settings, busy, retries)
            _finish(retries)
            retry_degraded_details({"code": "OK", "records": [degraded("work-2")]}, settings, healthy, retries)
            _finish(retries)
        self.assertEqual(fetch.call_count, 2)
        healthy.complete_chaoxing_work.assert_called_once_with(
            "work-2", degraded("work-2")["content"], "实验\n详情：" + self.WORK_URL + "\n作业详情：\n需完成实验报告")

    def test_course_name_survives_restart_and_id_only_refresh(self):
        from noticehub.storage.sqlite.store import Store
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test.sqlite3"
            store = Store(path)
            store.remember_chaoxing_courses([{"course_id": "123", "course_name": "计算机网络"}])
            store = Store(path)
            store.remember_group_names({"123": "同编号 QQ 群"})
            store.remember_chaoxing_courses([{"course_id": "123", "course_name": "123"}])
            self.assertEqual(store.chaoxing_course_names(["123"]), {"123": "计算机网络"})
            self.assertEqual(store.group_names(["123"]), {"123": "同编号 QQ 群"})

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_unauthorized_response_is_expired_cookie(self, opener):
        opener.side_effect = HTTPError("https://i.chaoxing.com/base", 403, "forbidden", {}, io.BytesIO(b""))
        with self.assertRaises(Exception) as ctx:
            ChaoxingClient("COOKIE-SHOULD-STAY-PRIVATE")._get("https://i.chaoxing.com/base")
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError
        self.assertIsInstance(ctx.exception, ChaoxingAuthError)
        self.assertNotIn("COOKIE-SHOULD-STAY-PRIVATE", str(ctx.exception))
        class LoginPage:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *args): return None
            def read(self): return "<html>请登录</html>".encode()
            def getcode(self): return 200
            def geturl(self): return "https://passport2.chaoxing.com/login"
        opener.side_effect = None
        opener.return_value = LoginPage()
        with self.assertRaises(ChaoxingAuthError):
            ChaoxingClient("COOKIE-SHOULD-STAY-PRIVATE")._get("https://i.chaoxing.com/base")

    def test_expired_status_endpoint_exposes_banner_fields_without_cookie(self):
        import urllib.request
        from noticehub.platform.config import Settings
        from noticehub.storage.sqlite.store import Store
        from noticehub.web.webapp import TaskWebServer
        secret = "COOKIE-MUST-NOT-LEAK"
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(web_host="127.0.0.1", web_port=0, web_token="test-token", data_dir=Path(tmp), chaoxing_cookie=secret)
            settings.chaoxing_status = {"ok": False, "expired": True, "last_sync_at": "2026-10-10T20:00:00+08:00", "last_error": "Cookie 已过期（需重新登录）"}
            server = TaskWebServer(settings, Store(Path(tmp) / "test.sqlite3"))
            server.start()
            self.addCleanup(server.stop)
            request = urllib.request.Request(f"http://127.0.0.1:{server.server.server_address[1]}/api/chaoxing/status", headers={"X-Token": "test-token"})
            try:
                with urllib.request.urlopen(request) as response:
                    body = response.read().decode("utf-8")
            finally:
                server.stop()
            self.assertIn('"expired": true', body)
            self.assertIn("读取学习通 Cookie", body)
            self.assertIn("https://passport2.chaoxing.com/login", body)
            self.assertIn('"has_cookie": true', body)
            self.assertNotIn(secret, body)

    def test_cookie_file_fallback_and_env_precedence(self):
        from noticehub.platform.config import Settings
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "chaoxing.cookie"
            path.write_text("COOKIE-FROM-FILE", encoding="utf-8")
            base = {"QQ_DIGEST_DATA_DIR": tmp}
            self.assertEqual(Settings.from_env(base).chaoxing_cookie, "COOKIE-FROM-FILE")
            env = dict(base, QQ_DIGEST_CHAOXING_COOKIE="COOKIE-FROM-ENV")
            self.assertEqual(Settings.from_env(env).chaoxing_cookie, "COOKIE-FROM-ENV")

    def test_courses_endpoint_no_cookie_is_safe(self):
        import urllib.request
        from noticehub.platform.config import Settings
        from noticehub.storage.sqlite.store import Store
        from noticehub.web.webapp import TaskWebServer
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "test.sqlite3")
            settings = Settings(web_host="127.0.0.1", web_port=0, web_token="test-token", data_dir=Path(tmp))
            server = TaskWebServer(settings, store)
            server.start()
            self.addCleanup(server.stop)
            request = urllib.request.Request(f"http://127.0.0.1:{server.server.server_address[1]}/api/chaoxing/courses", headers={"X-Token": "test-token"})
            with self.assertRaises(Exception) as ctx:
                urllib.request.urlopen(request)
            self.assertEqual(ctx.exception.code, 400)
            self.assertNotIn("secret", ctx.exception.read().decode("utf-8").lower())

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_courses_endpoint_auth_error_is_chinese_and_actionable(self, opener):
        import urllib.request
        from noticehub.platform.config import Settings
        from noticehub.storage.sqlite.store import Store
        from noticehub.web.webapp import TaskWebServer
        opener.side_effect = HTTPError("https://i.chaoxing.com/base", 403, "forbidden", {}, io.BytesIO(b""))
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(web_host="127.0.0.1", web_port=0, web_token="test-token", data_dir=Path(tmp), chaoxing_cookie="sid=1")
            server = TaskWebServer(settings, Store(Path(tmp) / "test.sqlite3")); server.start(); self.addCleanup(server.stop)
            request = urllib.request.Request(f"http://127.0.0.1:{server.server.server_address[1]}/api/chaoxing/courses", headers={"X-Token": "test-token"})
            with self.assertRaises(Exception) as ctx: urllib.request.urlopen(request)
            body = ctx.exception.read().decode("utf-8")
            self.assertIn("学习通登录已失效", body)
            self.assertIn("重新登录", body)
            self.assertNotIn("HTTP 502", body)

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_courses_endpoint_network_error_does_not_echo_cookie(self, opener):
        import urllib.request
        from urllib.error import URLError
        from noticehub.platform.config import Settings
        from noticehub.storage.sqlite.store import Store
        from noticehub.web.webapp import TaskWebServer
        secret = "SENSITIVE-COOKIE-VALUE"
        opener.side_effect = URLError("unreachable")
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(web_host="127.0.0.1", web_port=0, web_token="test-token", data_dir=Path(tmp), chaoxing_cookie=secret)
            server = TaskWebServer(settings, Store(Path(tmp) / "test.sqlite3"))
            server.start()
            self.addCleanup(server.stop)
            request = urllib.request.Request(f"http://127.0.0.1:{server.server.server_address[1]}/api/chaoxing/courses", headers={"X-Token": "test-token"})
            with self.assertRaises(Exception) as ctx:
                urllib.request.urlopen(request)
            body = ctx.exception.read().decode("utf-8")
            self.assertEqual(ctx.exception.code, 502)
            self.assertNotIn(secret, body)

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_my_courses_parses_synthetic_payload(self, opener):
        body = b'<a href="/visit/stucoursemiddle?courseid=1&clazzid=2&cpi=3"><span class="course-name overHidden2" title="Math"></span></a>'
        class Response:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *args): return None
            def read(self): return body
            def getcode(self): return 200
        opener.return_value = Response()
        self.assertEqual(ChaoxingClient("fid=2847").my_courses(), [{"course_id": "1", "course_name": "Math", "clazz_id": "2", "cpi": "3"}])

    def test_active_courses_exclude_ended_class_links(self):
        def card(cid, clazz, title, ended=False):
            href = f'/visit/stucoursemiddle?courseid={cid}&amp;clazzid={clazz}&amp;cpi=3'
            status = f'<a href="{href}" class="not-open-tip"> 课程已结束 </a>' if ended else ''
            return status + f'<a href="{href}"><span class="course-name" title="{title}"></span></a>'
        page = card(1, 9, "旧班", True) + card(1, 10, "在读班") + card(2, 9, "历史课程", True)
        self.assertEqual([row["course_name"] for row in ChaoxingClient._courses_from_html(page, active_only=True)],
                         ["在读班"])
        self.assertEqual(len(ChaoxingClient._courses_from_html(page)), 2)

    def test_duplicate_course_cards_do_not_shift_later_course_names(self):
        def card(course_id, name):
            return (f'<a href="/visit/stucoursemiddle?courseid={course_id}&amp;clazzid=2&amp;cpi=3">'
                    f'<span class="course-name" title="{name}"></span></a>')
        rows = ChaoxingClient._courses_from_html(card(1, "大学体育") * 2 + card(2, "思政实践"))
        self.assertEqual([(r["course_id"], r["course_name"]) for r in rows],
                         [("1", "大学体育"), ("2", "思政实践")])

    def test_expired_unsubmitted_notice_filtered_for_live_and_history(self):
        from noticehub.receivers.chaoxing_receiver import notice_records
        notices = [{"uuid": "closed", "content": "未交，截止时间：2020-11-10 11:15"},
                   {"uuid": "open", "content": "布置时间：2020-11-10 11:15，截止时间：2099-12-10 11:15"}]
        self.assertEqual([key for key, _, _ in notice_records(notices, [])], ["open"])

    def test_record_and_stable_id(self):
        a = to_record("c1", "数学", "n9", "标题", "正文", received_at="2026-01-01T00:00:00+08:00")
        b = to_record("c1", "数学", "n9", "标题", "正文", received_at="2026-01-02T00:00:00+08:00")
        self.assertEqual(a["msg_id"], "chaoxing:c1:n9")
        self.assertEqual(a["msg_id"], b["msg_id"])
        self.assertEqual(set(a), {"msg_id", "source", "event", "group_id", "group_name", "sender_id", "sender_name", "ts", "received_at", "content"})

    def test_headers_redact_cookie_in_logger(self):
        cookie = "UID=secret-value; JSESSIONID=abc"
        client = ChaoxingClient(cookie)
        self.assertEqual(client._headers()["Cookie"], cookie)
        stream = io.StringIO()
        logger = logging.getLogger("chaoxing-test")
        logger.handlers[:] = [logging.StreamHandler(stream)]
        logger.warning("Cookie: <redacted>")
        self.assertNotIn(cookie, stream.getvalue())

    def test_url_constants(self):
        self.assertTrue(ENDPOINTS["notices"].startswith("https://notice.chaoxing.com/"))
        self.assertTrue(ENDPOINTS["work_list"].startswith("https://mooc1.chaoxing.com/"))

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_http_and_network_errors(self, opener):
        opener.side_effect = HTTPError("https://example.invalid", 503, "down", {}, io.BytesIO(b""))
        with self.assertRaises(ChaoxingHTTPError):
            ChaoxingClient("x").notices()
        opener.side_effect = URLError("timed out")
        with self.assertRaises(ChaoxingError):
            ChaoxingClient("x").notices()

    def test_deadline_from_constructed_html(self):
        import datetime as dt

        self.assertEqual(parse_deadline("<span>截止：07-01 18:51</span>", year=2026), "2026-07-01 18:51")
        self.assertEqual(parse_deadline("2026-07-01 18:51"), "2026-07-01 18:51")
        self.assertEqual(parse_deadline("<span>2026年7月1日 18:51</span>"), "2026-07-01 18:51")
        self.assertEqual(parse_deadline("<span>2026/7/1 18:51</span>"), "2026-07-01 18:51")
        self.assertIsNone(parse_deadline("没有截止时间"))
        self.assertIsNone(parse_deadline("18:51"))
        self.assertEqual(parse_deadline("开始时间：2026-10-08 11:40结束时间：2026-10-08 23:59"), "2026-10-08 23:59")
        self.assertEqual(parse_deadline("考试时间：2026-11-01 09:00"), "2026-11-01 09:00")

    def test_deadline_without_year_rolls_forward_only_when_long_past(self):
        import datetime as dt

        reference = dt.datetime(2026, 12, 20, 9, 0)
        self.assertEqual(parse_deadline("01-05 08:00", now=reference), "2027-01-05 08:00")
        self.assertEqual(parse_deadline("12-20 08:00", now=reference), "2026-12-20 08:00")
        self.assertEqual(parse_deadline("07-01 18:51", year=2026, now=reference), "2026-07-01 18:51")

    def test_assignment_notification_and_current_personal_status(self):
        from noticehub.receivers.chaoxing_receiver import is_assignment_notice, is_pending_work_status
        for content in ("作业：实验一", "老师发布了新作业", "提醒\n作业名称：实验一",
                        "课程提醒\n详情：https://mooc1.chaoxing.com/work?courseId=42&workId=9",
                        "课程提醒\n详情：https://mooc1.chaoxing.com/assignment?WORKID=9",
                        "学习通通知\n详情：https://mooc1-api.chaoxing.com/examApi/intoexamorwork?workId=9"):
            self.assertTrue(is_assignment_notice({"content": content}), content)
        for content in ("调课通知\n下周改到周二上课", "作业讲评课调课通知\n周五改线上"):
            self.assertFalse(is_assignment_notice({"content": content}), content)
        self.assertTrue(is_assignment_notice({"content": "实验通知\n请完成以下作业并于周五提交。"}))
        for status in ("未交", "待提交", "进行中（未提交）", "待补交", "待补做"):
            self.assertTrue(is_pending_work_status(status), status)
        for status in ("进行中", "进行中（已提交）", "未提交 / 已批阅", "未提交（已截止）", "未交 / 不可提交", "已过期，未交", "已完成", "未知", None):
            self.assertFalse(is_pending_work_status(status), status)

    def test_live_sync_resumes_without_backfilling_and_rechecks_pending_work(self):
        from types import SimpleNamespace
        from unittest.mock import Mock

        settings = SimpleNamespace(chaoxing_cookie="fixture", http_timeout=1, chaoxing_group_whitelist=("c1",),
                                   chaoxing_scan_interval_seconds=1800)
        client = Mock(spec=ChaoxingClient)
        client.endpoints = ENDPOINTS
        client.my_courses.return_value = [
            {"course_id": cid, "course_name": cid, "clazz_id": "2", "cpi": "3"} for cid in ("c1", "c2")
        ]
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = dict(workEnc="w", openc="o", enc="e")
        client.parse_work_window.return_value = ("", "2099-12-31 23:59")
        store = Mock()
        store.chaoxing_sync_state.return_value = {"initialized": True, "notice_ids": ["seen"]}
        store.known_message_ids.return_value = set()
        store.packaged_chaoxing_notices.return_value = []
        got = []
        reader = ChaoxingReader(settings, got.append, store=store)
        round_no = 0

        def poll():
            nonlocal round_no
            round_no += 1
            if round_no == 1:
                return [{"uuid": "downtime", "courseId": "c1", "content": "报名截止时间：2099-01-01 08:00"}]
            rows = [
                {"uuid": "done", "courseId": "c1", "title": "作业：实验一", "sendTime": "2099-01-01"},
                {"uuid": "pending", "courseId": "c1", "content": "请查收",
                 "attachment": [{"url": "https://mooc1-api.chaoxing.com/examApi/intoexamorwork?workId=w2"}]},
                {"uuid": "unmatched", "courseId": "c1", "title": "老师发布了新作业", "sendTime": "2099-01-01"},
                {"uuid": "old", "courseId": "c1", "content": "新抓到的旧通知", "sendTime": "2020-03-02"},
                {"uuid": "ordinary", "courseId": "c1", "title": "下周调课", "sendTime": "2099-01-01"},
            ]
            if round_no > 2:
                settings.chaoxing_group_whitelist = ("c1", "c2")
                rows.append({"uuid": "new-course-old", "courseId": "c2", "title": "旧消息"})
            if round_no == 4:
                reader.stop_event.set()
                rows.append({"uuid": "new-course-live", "courseId": "c2", "title": "教室变更"})
            return rows

        def work_list(cid, **kwargs):
            if cid != "c1":
                return []
            if round_no == 1:
                raise ChaoxingError("作业列表暂时超时")
            return [{"url": f"/mooc-ans/mooc2/work/task?workId=w{i}", "title": title, "status": status}
                    for i, title, status in ((1, "实验一", "已提交"), (2, "实验二", "待补交"), (3, "实验三", "进行中"),
                                             (4, "状态冲突", "未交"), (4, "状态冲突", "已交"))]

        client.notices.side_effect = poll
        client.work_list.side_effect = work_list
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", return_value=client), \
             patch("noticehub.receivers.chaoxing_receiver.WORK_DETAIL_DELAY_SECONDS", 0), \
             patch.object(reader._sync_requested, "wait"):
            reader._run()
        self.assertEqual([record["msg_id"] for record in got], [
            "chaoxing:c1:ordinary", "chaoxing:work:c1:w2", "chaoxing:c2:new-course-live",
        ])
        client.work_detail.assert_called_once_with("/mooc-ans/mooc2/work/task?workId=w2")

    def test_nested_assignment_status_prefers_completed(self):
        rows = ChaoxingClient.parse_work_list(
            '<li onclick="goTask(this);" data="/work?workId=1"><p class="overHidden2 fl">实验一</p>'
            '<p class="status fl"><span>进行中</span>（<b>已提交</b>）</p></li>')
        self.assertEqual(rows[0]["status"], "进行中（已提交）")

    def test_work_list_keeps_title_status_and_id_in_one_row(self):
        rows = ChaoxingClient.parse_work_list(
            '<li onclick="goTask(this);" data="/work?workId=1"><p class="overHidden2 fl"><span>实验一</span></p>'
            '<p class="status fl">已提交</p></li>'
            '<li onclick="goTask(this);" data="/work?workId=2"><p class="overHidden2 fl">漏掉状态</p></li>'
            '<li onclick="goTask(this);" data="/work?workId=3"><p class="overHidden2 fl">实验三</p>'
            '<p class="status fl">未提交</p></li>')
        self.assertEqual(rows, [
            {"url": "/work?workId=1", "title": "实验一", "status": "已提交"},
            {"url": "/work?workId=3", "title": "实验三", "status": "未提交"},
        ])

    def test_work_records_skip_course_with_zero_identifier(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace

        class Client:
            endpoints = ENDPOINTS
            def __init__(self): self.calls = 0
            def _get(self, *args, **kwargs):
                self.calls += 1
                return 200, b"", "work page"

        settings = SimpleNamespace(chaoxing_group_whitelist=())
        reader = ChaoxingReader(settings, lambda record: None)
        client = Client()
        self.assertEqual(
            reader._work_records(
                client,
                [{"course_id": "c1", "clazz_id": 0, "cpi": "3"}],
                baseline=False,
            ),
            [],
        )
        self.assertEqual(client.calls, 0)

    def test_work_records_run_concurrently_and_keep_serial_order(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace
        import noticehub.receivers.chaoxing_receiver as receiver

        class Client:
            endpoints = ENDPOINTS
            def _get(self, url, params=None):
                time.sleep(0.1)
                return 200, b"", "work page"
            def extract_work_signatures(self, page): return {"workEnc": "w", "openc": "o", "enc": "e"}
            def work_list(self, course_id, *, clazz_id, cpi, signatures):
                time.sleep(0.1)
                return [{"status": "未提交", "url": f"https://example.test/?workId={course_id}", "title": f"作业{course_id}"}]
            def work_detail(self, url):
                time.sleep(0.1)
                return "work detail"
            def parse_work_window(self, page): return ("", "2099-12-31 23:59")

        courses = [{"course_id": f"c{i}", "course_name": f"课{i}", "clazz_id": "2", "cpi": "3"} for i in range(8)]
        settings = SimpleNamespace(chaoxing_group_whitelist=())
        reader = ChaoxingReader(settings, lambda record: None)
        client = Client()
        with patch.object(receiver, "WORK_DETAIL_DELAY_SECONDS", 0.0):
            with patch.object(receiver, "WORK_WORKERS", 1):
                started = time.monotonic()
                serial = reader._work_records(client, courses, baseline=False)
                serial_elapsed = time.monotonic() - started
            with patch.object(receiver, "WORK_WORKERS", 4):
                started = time.monotonic()
                parallel = reader._work_records(client, courses, baseline=False)
                parallel_elapsed = time.monotonic() - started
        stable = lambda rows: [(row["msg_id"], row["group_name"], row["content"]) for row in rows]
        self.assertEqual(stable(parallel), stable(serial))
        self.assertEqual(len(serial), 8)
        self.assertEqual([f"chaoxing:work:c{i}:c{i}" for i in range(8)], [row["msg_id"] for row in serial])
        self.assertLess(parallel_elapsed, serial_elapsed * 0.6)

    def test_automatic_sync_requires_a_current_deadline_and_retries_unavailable_details(self):
        from types import SimpleNamespace
        from unittest.mock import Mock

        reader = ChaoxingReader(SimpleNamespace(chaoxing_group_whitelist=("c1",)), lambda record: None)
        client = Mock(spec=ChaoxingClient)
        client.endpoints = ENDPOINTS
        client._get.return_value = (200, b"", "")
        client.extract_work_signatures.return_value = dict(workEnc="w", openc="o", enc="e")
        client.work_list.return_value = [
            {"url": f"/work?workId={i}", "title": f"实验{i}", "status": "未交"} for i in (1, 2, 3, 4)]
        client.work_detail.side_effect = [ChaoxingError("详情超时"), "未截止", "已过期", "缺时间"]
        client.parse_work_window.side_effect = [("", "2099-01-05 22:00"), ("", "2020-09-11 23:59"), None]
        rows = reader._course_work_records(client, {}, "c1", "c2", "p1", 0)
        self.assertEqual([row["msg_id"] for row in rows], ["chaoxing:work:c1:2"])
        self.assertIn("截止时间：2099-01-05 22:00", rows[0]["content"])

    def test_recovered_assignment_is_available_under_original_raw_id(self):
        from noticehub.receivers.chaoxing_work import assignment_revision, mark_unavailable_details
        from noticehub.storage.sqlite.store import Store

        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / "messages.sqlite3")
            original = to_record("c1", "课程", "work:c1:1", "实验",
                                 "截止时间：2099-01-05 23:59\n学习通作业正文暂未读取。", event="WORK_DUE")
            self.assertTrue(store.insert_message(**original))
            raw_ids = [original["msg_id"]]
            self.assertEqual(mark_unavailable_details(store.read_raw_in_batch(raw_ids))["degraded_refs"],
                             [{"id": original["msg_id"]}])
            recovered = {**original, "content": "实验\n截止时间：2099-01-05 23:59\n作业详情：\n补齐正文"}
            self.assertFalse(assignment_revision(recovered, store))
            batch = mark_unavailable_details(store.read_raw_in_batch(raw_ids))
            self.assertNotIn("degraded_refs", batch)
            self.assertIn("补齐正文", batch["records"][0]["content"])

    def test_ordinary_notice_keeps_next_january_deadline(self):
        import datetime as dt
        from noticehub.receivers.chaoxing_receiver import notice_deadline_passed

        now = dt.datetime(2026, 12, 8, 12)
        self.assertFalse(notice_deadline_passed("截止时间：01-05 23:59", now))
        self.assertTrue(notice_deadline_passed("截止时间：2026-01-05 23:59", now))

    def test_fresh_work_deadline_rolls_into_january_with_aware_clock(self):
        import datetime as dt
        from unittest.mock import Mock
        from noticehub.receivers.chaoxing_receiver import current_work_deadline

        now = dt.datetime(2026, 12, 8, 12).astimezone()
        client = Mock()
        client.parse_work_window.return_value = ("12-08 09:00", "01-05 23:59")
        self.assertEqual(current_work_deadline(client, "/work", now=now, fresh_notice=True), "2027-01-05 23:59")
        self.assertIsNone(parse_deadline("02-30 23:59", now=now))

    def test_undated_old_course_window_is_not_rolled_into_next_year(self):
        from unittest.mock import Mock
        import datetime as dt
        from noticehub.receivers.chaoxing_receiver import current_work_deadline

        client = Mock()
        client.parse_work_window.side_effect = ChaoxingClient.parse_work_window
        now = dt.datetime(2026, 12, 7, 20)
        for page in ("作答时间：05-01 08:00 至 06-01 23:59",
                     "作答时间：12-01 08:00 至 12-21 23:59",
                     "作答时间：2025-12-01 08:00 至 2025-12-21 23:59"):
            client.work_detail.return_value = page
            self.assertIsNone(current_work_deadline(client, "/work", now=now))
        client.work_detail.return_value = "作答时间：2026-12-01 08:00 至 2026-12-21 23:59"
        self.assertEqual(current_work_deadline(client, "/work", now=now), "2026-12-21 23:59")

    def test_work_records_include_assignments_after_the_first_ten(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace

        reader = ChaoxingReader(SimpleNamespace(chaoxing_group_whitelist=()), lambda record: None)
        courses = [{"course_id": str(i), "clazz_id": "2", "cpi": "3"} for i in range(2)]
        with patch.object(reader, "_course_work_records", side_effect=lambda client, course, *args: [
            {"msg_id": course["course_id"] + ":" + str(index)} for index in range(6)
        ]):
            first = reader._work_records(object(), courses, baseline=True)
            later = reader._work_records(object(), courses, baseline=False)
        self.assertEqual(len(first), 12)
        self.assertEqual(first, later)
        self.assertEqual(first[-1]["msg_id"], "1:5")

    def test_work_records_isolate_course_failure(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace

        class Client:
            endpoints = ENDPOINTS
            def _get(self, url, params=None):
                if "courseid=bad" in url: raise ChaoxingError("boom")
                if "courseid=dead" in url: raise ChaoxingAuthError("expired")
                return 200, b"", "work page"
            def extract_work_signatures(self, page): return {"workEnc": "w", "openc": "o", "enc": "e"}
            def work_list(self, course_id, *, clazz_id, cpi, signatures):
                return [{"status": "未提交", "url": f"https://example.test/?workId={course_id}", "title": f"作业{course_id}"}]
            def work_detail(self, url): return "work detail"
            def parse_work_window(self, page): return ("", "2099-12-31 23:59")

        reader = ChaoxingReader(SimpleNamespace(chaoxing_group_whitelist=()), lambda record: None)
        client = Client()
        courses = [{"course_id": cid, "clazz_id": "2", "cpi": "3"} for cid in ("a", "bad", "b")]
        with patch("noticehub.receivers.chaoxing_receiver.WORK_DETAIL_DELAY_SECONDS", 0.0):
            records = reader._work_records(client, courses, baseline=False)
        self.assertEqual(["chaoxing:work:a:a", "chaoxing:work:b:b"], [record["msg_id"] for record in records])
        with patch("noticehub.receivers.chaoxing_receiver.WORK_DETAIL_DELAY_SECONDS", 0.0):
            with self.assertRaises(ChaoxingAuthError):
                reader._work_records(client, [{"course_id": "dead", "clazz_id": "2", "cpi": "3"}], baseline=False)

    def test_reader_baselines_existing_notices(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace
        class Store:
            def __init__(self): self.saved = None
            def chaoxing_sync_state(self): return {"notice_ids": []}
            def save_chaoxing_sync_state(self, state): self.saved = state
        class Client:
            reader = None
            def __init__(self, *args, **kwargs): pass
            def notices(self):
                rows = [{"uuid": "n1", "content": "课程名称：数学", "title": "旧"}]
                self.reader.stop_event.set()
                return rows
            def my_courses(self): return [{"course_id": "c1", "course_name": "数学"}]
        store, got = Store(), []
        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=("c1",), chaoxing_scan_interval_seconds=1800)
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=store)
            Client.reader = reader
            reader._run()
        self.assertEqual(got, [])
        self.assertEqual(store.saved["notice_ids"], ["n1"])

    def test_reader_runs_work_records_and_preserves_empty_value_fallbacks(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace

        class Store:
            def chaoxing_sync_state(self): return {"notice_ids": ["old"]}
            def save_chaoxing_sync_state(self, state): self.saved = state

        class Client(ChaoxingClient):
            reader = None
            def notices(self):
                self.reader.stop_event.set()
                return {"data": [
                    {"uuid": "matched", "sendTime": "2099-01-01 00:00", "content": "通知", "attachment": [{"courseId": "1"}]},
                    {"uuid": "unmatched", "sendTime": "2099-01-01 00:00", "content": "课程名称：数学"},
                ]}
            def my_courses(self):
                return [
                    {"course_id": "1", "course_name": "", "clazz_id": "2", "cpi": "3"},
                    {"course_id": None, "course_name": "数学", "clazz_id": "4", "cpi": "5"},
                ]
            def _get(self, url, params=None):
                self.work_url = url
                return 200, b"", "work page"
            def extract_work_signatures(self, page): return {"workEnc": "w", "openc": "o", "enc": "e"}
            def work_list(self, course_id, *, clazz_id, cpi, signatures):
                return [{"status": "未提交", "url": "https://example.test/?workId=w1", "title": "作业"}]
            def work_detail(self, url): return "work detail"
            def parse_work_window(self, page): return ("", "2099-12-31 23:59")

        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=(), chaoxing_scan_interval_seconds=1800)
        store, got, client = Store(), [], Client("x")
        client.reader = ChaoxingReader(settings, got.append, store=store)
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", return_value=client), patch("noticehub.receivers.chaoxing_receiver.time.sleep"):
            client.reader._run()

        self.assertEqual([(r["msg_id"], r["group_name"]) for r in got], [
            ("chaoxing:1:matched", "1"),
            ("chaoxing:unknown:unmatched", "数学"),
            ("chaoxing:work:1:w1", "1"),
        ])
        self.assertIn("courseid=1&clazzid=2&cpi=3", client.work_url)
        self.assertNotIn("courseid=None", client.work_url)
        self.assertTrue(settings.chaoxing_status["ok"])
        self.assertCountEqual(store.saved["notice_ids"], ["old", "matched", "unmatched"])

    def test_reader_treats_null_notice_data_as_empty(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace

        class Store:
            def chaoxing_sync_state(self): return {"notice_ids": ["old"]}
            def save_chaoxing_sync_state(self, state): self.saved = state

        class Client:
            reader = None
            def __init__(self, *args, **kwargs): pass
            def notices(self):
                self.reader.stop_event.set()
                return {"data": None}
            def my_courses(self): return []

        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=(), chaoxing_scan_interval_seconds=1800)
        store, got = Store(), []
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=store)
            Client.reader = reader
            reader._run()

        self.assertEqual(got, [])
        self.assertTrue(settings.chaoxing_status["ok"])
        self.assertEqual(store.saved["notice_ids"], ["old"])

    def test_reader_skips_malformed_course_rows_and_persists_notices(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace

        class Store:
            def __init__(self): self.saved = None
            def chaoxing_sync_state(self): return {"notice_ids": ["old"]}
            def save_chaoxing_sync_state(self, state): self.saved = state

        class Client:
            reader = None
            def __init__(self, *args, **kwargs): pass
            def notices(self):
                Client.reader.stop_event.set()
                return [
                    {"uuid": "n1", "sendTime": "2099-01-01 00:00", "content": "通知一", "attachment": [{"courseId": "c1"}]},
                    {"uuid": "n2", "sendTime": "2099-01-01 00:00", "content": "通知二", "attachment": [{"courseId": "1"}]},
                ]
            def my_courses(self):
                return [{"course_id": "c1", "course_name": "数学"}, None, {"course_id": 1}]

        store, got = Store(), []
        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=(), chaoxing_scan_interval_seconds=1800)
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=store)
            Client.reader = reader
            reader._run()

        self.assertEqual([record["msg_id"] for record in got], ["chaoxing:c1:n1", "chaoxing:1:n2"])
        self.assertEqual(got[1]["group_name"], "1")
        self.assertTrue(settings.chaoxing_status["ok"])
        self.assertTrue(settings.chaoxing_status["last_sync_at"])
        self.assertCountEqual(store.saved["notice_ids"], ["old", "n1", "n2"])

    def test_reader_baseline_pushes_future_deadline(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace
        class Store:
            def chaoxing_sync_state(self): return {"notice_ids": []}
            def save_chaoxing_sync_state(self, state): self.saved = state
        class Client:
            reader = None
            def __init__(self, *args, **kwargs): pass
            def notices(self):
                Client.reader.stop_event.set()
                return [{"uuid": "future", "content": "课程名称：数学\n结束时间：2099-01-01 00:00"}]
            def my_courses(self): return [{"course_id": "c1", "course_name": "数学"}]
        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=("c1",), chaoxing_scan_interval_seconds=1800)
        got = []
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=Store()); Client.reader = reader; reader._run()
        self.assertEqual(len(got), 1)

    def test_reader_baseline_skips_expired_deadline(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingReader
        from types import SimpleNamespace
        class Store:
            def chaoxing_sync_state(self): return {"notice_ids": []}
            def save_chaoxing_sync_state(self, state): self.saved = state
        class Client:
            reader = None
            def __init__(self, *args, **kwargs): pass
            def notices(self):
                Client.reader.stop_event.set()
                return [{"uuid": "old", "content": "结束时间：2000-01-01 00:00"}]
            def my_courses(self): return [{"course_id": "c1", "course_name": "数学"}]
        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1, chaoxing_group_whitelist=("c1",), chaoxing_scan_interval_seconds=1800)
        got = []
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=Store()); Client.reader = reader; reader._run()
        self.assertEqual(got, [])

    def test_fanyalogin_subsite_redirect_does_not_flip_cookie_to_expired(self):
        # issue #1：泛雅子站/作业页缺子站 Cookie 回落到登录页，登录本身仍有效，不能判过期
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace
        class Store:
            def chaoxing_sync_state(self): return {"notice_ids": ["old"]}
            def save_chaoxing_sync_state(self, state): self.saved = state
        class Client:
            endpoints = ENDPOINTS
            reader = None
            made = 0
            def __init__(self, *args, **kwargs):
                Client.made += 1
                self.is_probe = Client.made > 1
                self.reader = Client.reader
            def validate_login(self):
                assert self.is_probe
            def notices(self):
                Client.reader.stop_event.set()
                return [{"uuid": "n1", "content": "通知", "attachment": [{"courseId": "c1"}]}]
            def my_courses(self): return [{"course_id": "c1", "course_name": "数学", "clazz_id": "2", "cpi": "3"}]
            def _get(self, url, params=None):
                raise ChaoxingAuthError("Chaoxing login session is invalid or expired")
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1, chaoxing_group_whitelist=(), chaoxing_scan_interval_seconds=1800)
        got = []
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader = ChaoxingReader(settings, got.append, store=Store()); Client.reader = reader; reader._run()
        self.assertEqual(Client.made, 2)  # 读数一次 + 失败后的登录复核一次
        self.assertFalse(settings.chaoxing_status["expired"])
        self.assertFalse(settings.chaoxing_status["ok"])
        self.assertIn("未标记为过期", settings.chaoxing_status["last_error"])

    def test_expired_only_when_login_probe_also_fails(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace
        class Client:
            def __init__(self, *args, **kwargs): pass
            def validate_login(self): raise ChaoxingAuthError("Chaoxing login session is invalid or expired")
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1)
        reader = ChaoxingReader(settings, lambda record: None)
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader._record_failure(ChaoxingAuthError("Chaoxing login session is invalid or expired"))
        self.assertTrue(settings.chaoxing_status["expired"])
        self.assertEqual(settings.chaoxing_status["last_error"], "Cookie 已过期（需重新登录）")

    def test_login_probe_network_error_keeps_previous_status(self):
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingError, ChaoxingReader
        from types import SimpleNamespace
        class Client:
            def __init__(self, *args, **kwargs): pass
            def validate_login(self): raise ChaoxingError("Chaoxing request failed")
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1)
        reader = ChaoxingReader(settings, lambda record: None)
        with patch("noticehub.receivers.chaoxing_receiver.ChaoxingClient", Client):
            reader._record_failure(ChaoxingAuthError("Chaoxing login session is invalid or expired"))
        self.assertFalse(settings.chaoxing_status["expired"])  # 复核不可用时不凭空判过期
        self.assertIn("学习通登录复核失败", settings.chaoxing_status["last_error"])

    # ---- issue #1：校级泛雅子站账号（i.chaoxing.com 302 到 i.mooc.<校名>.edu.cn/base）----
    @staticmethod
    def _resp(body, url, status=200):
        class Response:
            def __init__(self):
                self._body = body.encode("utf-8") if isinstance(body, str) else body
            def __enter__(self): return self
            def __exit__(self, *args): return None
            def read(self): return self._body
            def getcode(self): return status
            def geturl(self): return url
        return Response()

    def _sso_opener(self, sso_body, page_body, page_url="https://i.mooc.xtu.edu.cn/base"):
        def opener(request, timeout=None):
            url = request.full_url
            if "userLogin4Uname.do" in url:
                if isinstance(sso_body, Exception):
                    raise sso_body
                return self._resp(sso_body, url)
            return self._resp(page_body, page_url)
        return opener

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_university_subsite_redirect_with_sso_result_one_is_valid(self, opener):
        """泛雅子站首页带 fanyalogin/请登录 不影响判活：SSO result=1 就是有效。"""
        opener.side_effect = self._sso_opener(
            '{"result": 1, "msg": {"name": "张三", "phone": "138****0000"}}',
            "<html>fanyalogin 请登录</html>",
        )
        ChaoxingClient("COOKIE").validate_login()  # 不抛异常即有效

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_university_subsite_account_is_not_marked_expired(self, opener):
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace
        opener.side_effect = self._sso_opener(
            '{"result": 1, "msg": {"name": "张三"}}',
            "<html>fanyalogin 请登录</html>",
        )
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1)
        reader = ChaoxingReader(settings, lambda record: None)
        reader._record_failure(ChaoxingAuthError("Chaoxing login session is invalid or expired"))
        self.assertFalse(settings.chaoxing_status["expired"])
        self.assertIn("未标记为过期", settings.chaoxing_status["last_error"])

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_sso_result_not_one_is_expired(self, opener):
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace
        opener.side_effect = self._sso_opener('{"result": 0, "msg": "未登录"}', "<html>ok</html>")
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1)
        reader = ChaoxingReader(settings, lambda record: None)
        reader._record_failure(ChaoxingAuthError("Chaoxing login session is invalid or expired"))
        self.assertTrue(settings.chaoxing_status["expired"])
        self.assertEqual(settings.chaoxing_status["last_error"], "Cookie 已过期（需重新登录）")

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_sso_login_page_falls_back_to_home_probe(self, opener):
        """SSO 被 302 到登录页（不是 JSON）时退回首页探测；首页也是登录页 → 判过期。"""
        opener.side_effect = self._sso_opener(
            "<html>请登录</html>",
            "<html>请登录</html>",
            page_url="https://passport2.chaoxing.com/login",
        )
        from noticehub.receivers.chaoxing_receiver import ChaoxingAuthError, ChaoxingReader
        from types import SimpleNamespace
        settings = SimpleNamespace(chaoxing_cookie="COOKIE", http_timeout=1)
        reader = ChaoxingReader(settings, lambda record: None)
        reader._record_failure(ChaoxingAuthError("Chaoxing login session is invalid or expired"))
        self.assertTrue(settings.chaoxing_status["expired"])

    @patch("noticehub.receivers.chaoxing_receiver.urlopen")
    def test_sso_network_error_falls_back_without_false_expiry(self, opener):
        """SSO 断网时退回首页探测；首页是泛雅子站且不含登录标记 → 仍然有效。"""
        opener.side_effect = self._sso_opener(
            URLError("sso unreachable"),
            "<html>我的课程</html>",
        )
        ChaoxingClient("COOKIE").validate_login()

    def test_work_signatures_accept_attribute_orders(self):
        c = ChaoxingClient("x")
        self.assertEqual(c.extract_work_signatures('<input id="workEnc" value="w"><input value="o" id="openc"><input name="enc" value="e">'), {"workEnc": "w", "openc": "o", "enc": "e"})

    def test_work_list_and_permission_error(self):
        text = '<li onclick="goTask(this);" data="https%3A%2F%2Fexample.com%2Fwork%3FworkId%3Dw1"><p class="overHidden2 fl">作业</p><p class="status fl">未提交</p>'
        self.assertEqual(ChaoxingClient.parse_work_list(text)[0]["url"], "https://example.com/work?workId=w1")
        with self.assertRaises(ChaoxingError): ChaoxingClient.parse_work_list("无权限的操作")

    def test_assignment_ignores_hidden_verification_and_includes_docx(self):
        from types import SimpleNamespace
        from zipfile import ZipFile
        from noticehub.receivers.chaoxing_work import with_assignment_details
        url = "https://mooc1-api.chaoxing.com/mooc-ans/mooc2/work/dowork"
        doc = io.BytesIO()
        with ZipFile(doc, "w") as z:
            z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:t>每人负责一题</w:t></w:p></w:document>')
        page = '<h3 class="mark_name colorDeep">讨论要求<iframe class="attach-iframe" objectid="' + '5'*32 + '" filename="要求.docx"></iframe></h3><aside hidden>请输入验证码</aside>'
        client = ChaoxingClient("test")
        with patch.object(client, "_fetch", return_value=(200, b"", page, url)):
            self.assertEqual(client.work_detail(url), page)
        record = {"source":"chaoxing", "content":"作业\n详情：" + url.replace("/dowork", "/task")}
        with patch("noticehub.receivers.chaoxing_work._read", side_effect=[
            (url,page.encode()), (url,b'<a class="btnDown" href="https://d0.cldisk.com/doc">Get</a>'), (url,doc.getvalue())
        ]) as read:
            with_assignment_details({"records":[record]}, SimpleNamespace(chaoxing_cookie="test"))
            self.assertNotIn("Cookie", read.call_args.args[1])
        self.assertIn("每人负责一题", record["content"])
        self.assertNotIn("验证码", record["content"])
        with patch.object(client, "_fetch", return_value=(200,b"","请输入验证码",url)):
            with self.assertRaises(ChaoxingError):
                client.work_detail(url)

    def test_work_detail_window(self):
        self.assertEqual(ChaoxingClient.parse_work_window("<div>作答时间：10-08 11:40 至 10-08 23:59</div>"), ("10-08 11:40", "10-08 23:59"))

    def test_work_record_contract(self):
        record = to_record("c1", "数学", "work:c1:w1", "作业", "未提交", event="WORK_DUE")
        self.assertEqual(record["msg_id"], "chaoxing:work:c1:w1")
        self.assertEqual(record["event"], "WORK_DUE")

    def test_deadline_overview_joins_relative_work_url(self):
        client = ChaoxingClient("x")

        class Stub(ChaoxingClient):
            def work_list(self, course_id=None):
                return [{"title": "作业一", "url": "/mooc-ans/work/1"}]

            def work_detail(self, url):
                self.seen = url
                return "<div>截止时间 07-01 18:51</div>"

        stub = Stub("x")
        rows = stub.deadline_overview()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["title"], "作业一")
        self.assertTrue(rows[0]["deadline"].endswith("07-01 18:51"))
        self.assertEqual(stub.seen, "https://mooc1.chaoxing.com/mooc-ans/work/1")


class ChaoxingBaseOverrideTests(unittest.TestCase):
    """QQ_DIGEST_CHAOXING_BASE：只给 E2E 用，未设置时行为完全不变。"""

    ENV = "QQ_DIGEST_CHAOXING_BASE"

    def _without_env(self):
        saved = os.environ.pop(self.ENV, None)
        if saved is not None:
            self.addCleanup(os.environ.__setitem__, self.ENV, saved)

    def test_unset_env_keeps_real_hosts(self):
        self._without_env()
        client = ChaoxingClient("cookie")
        self.assertEqual(client.endpoints["sso_login"], ENDPOINTS["sso_login"])
        self.assertTrue(client.endpoints["courses"].startswith("https://i.chaoxing.com/"))

    def test_env_base_rewrites_host_and_keeps_path(self):
        with patch.dict(os.environ, {self.ENV: "http://127.0.0.1:8765/"}):
            client = ChaoxingClient("cookie")
            self.assertEqual(
                client.endpoints["sso_login"], "http://127.0.0.1:8765/apis/login/userLogin4Uname.do"
            )
            self.assertEqual(client.endpoints["courses"], "http://127.0.0.1:8765/base")
            seen: list[str] = []

            class _Response:
                status = 200

                def getcode(self) -> int:
                    return 200

                def read(self) -> bytes:
                    return b"{}"

                def geturl(self) -> str:
                    return seen[-1]

                def __enter__(self):
                    return self

                def __exit__(self, *_exc) -> bool:
                    return False

            def fake_urlopen(request, timeout=None):
                seen.append(request.full_url)
                return _Response()

            with patch("noticehub.receivers.chaoxing_receiver.urlopen", fake_urlopen):
                client._fetch(client.endpoints["sso_login"], {"name": "x"})
        self.assertEqual(len(seen), 1, "只发一次请求")
        self.assertTrue(seen[0].startswith("http://127.0.0.1:8765/apis/login/userLogin4Uname.do"))
        self.assertIn("name=x", seen[0])
        self.assertNotIn("chaoxing.com", seen[0], "覆盖后不能再打到真实服务器")

    def test_invalid_base_raises(self):
        for value in ("ftp://x", "", "   ", "not-a-url", "http://"):
            with self.subTest(value=value):
                with patch.dict(os.environ, {self.ENV: value}):
                    with self.assertRaises(ValueError):
                        ChaoxingClient("cookie")

    def test_course_page_also_uses_overridden_host(self):
        """扫描器的课程详情页以前写死 mooc1.chaoxing.com，覆盖 base 后必须一起走替身。"""
        seen: list[str] = []

        def fake_urlopen(request, timeout=None):
            seen.append(request.full_url)
            return _StubResponse(seen)

        with patch.dict(os.environ, {self.ENV: "http://127.0.0.1:8765"}):
            client = ChaoxingClient("cookie")
            with patch("noticehub.receivers.chaoxing_receiver.urlopen", fake_urlopen), patch.object(
                ChaoxingClient,
                "extract_work_signatures",
                lambda self, _text: {"workEnc": "a", "openc": "b", "enc": "c"},
            ), patch.object(ChaoxingClient, "work_list", lambda self, *a, **k: []):
                records = ChaoxingReader._course_work_records(None, client, {"course_name": "C"}, "11", "22", "33", 0)
        self.assertEqual(records, [])
        self.assertTrue(seen[0].startswith("http://127.0.0.1:8765/visit/stucoursemiddle?"), seen[0])
        self.assertIn("courseid=11", seen[0])
        self.assertNotIn("mooc1.chaoxing.com", seen[0])

    def test_work_detail_completes_relative_url_on_same_host(self):
        seen: list[str] = []

        def fake_urlopen(request, timeout=None):
            seen.append(request.full_url)
            return _StubResponse(seen)

        with patch.dict(os.environ, {self.ENV: "http://127.0.0.1:8765"}):
            client = ChaoxingClient("cookie")
            with patch("noticehub.receivers.chaoxing_receiver.urlopen", fake_urlopen):
                client.work_detail("details?workId=9")
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0].startswith("http://127.0.0.1:8765/"), seen[0])
        self.assertIn("details?workId=9", seen[0])
        self.assertNotIn("chaoxing.com", seen[0])

    def test_work_detail_keeps_absolute_url_untouched(self):
        seen: list[str] = []

        def fake_urlopen(request, timeout=None):
            seen.append(request.full_url)
            return _StubResponse(seen)

        self._without_env()
        client = ChaoxingClient("cookie")
        with patch("noticehub.receivers.chaoxing_receiver.urlopen", fake_urlopen):
            client.work_detail("https://mooc1.chaoxing.com/mooc-ans/work/1")
        self.assertEqual(seen[0], "https://mooc1.chaoxing.com/mooc-ans/work/1")


class _StubResponse:
    status = 200

    def __init__(self, seen: list[str]) -> None:
        self._seen = seen

    def getcode(self) -> int:
        return 200

    def read(self) -> bytes:
        return b"{}"

    def geturl(self) -> str:
        return self._seen[-1]

    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> bool:
        return False


if __name__ == "__main__":
    unittest.main()
