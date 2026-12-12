from __future__ import annotations

import datetime as dt
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from noticehub.runtime.service import DigestService
from noticehub.receivers.qq.history_client import NapCatClient, poll_group_messages, backfill_range, history_to_record  # noqa: E402
from noticehub.platform.config import Settings  # noqa: E402
from noticehub.storage.sqlite.store import Store  # noqa: E402

# 固定「现在」，所有消息时间都用相对分钟数算，避免用例受真实时钟影响。
NOW = dt.datetime(2026, 9, 29, 1, 0, 0)


def history_message(msg_id: str, **overrides) -> dict:
    """造一条 NapCat 历史消息；只有需要区分的字段由调用方覆盖。"""
    base = {
        "post_type": "message",
        "message_type": "group",
        "group_id": "g1",
        "user_id": "u1",
        "self_id": "999",
        "message_id": msg_id,
        "time": int((NOW - dt.timedelta(minutes=30)).timestamp()),
        "message": [{"type": "text", "data": {"text": "请提交材料"}}],
        "sender": {"card": "辅导员", "nickname": "老师"},
    }
    if "minutes_ago" in overrides:
        minutes = overrides.pop("minutes_ago")
        base["time"] = int((NOW - dt.timedelta(minutes=minutes)).timestamp())
    if "group" in overrides:
        base["group_id"] = overrides.pop("group")
    if "user" in overrides:
        base["user_id"] = overrides.pop("user")
    if "text" in overrides:
        text = overrides.pop("text")
        base["message"] = [{"type": "text", "data": {"text": text}}]
    base.update(overrides)
    return base


class FakeNapCat:
    """一次性返回全部历史，记录每个群被要过几次。"""

    LOGIN = {"user_id": 999, "nickname": "bot"}

    def __init__(self, messages: list[dict]) -> None:
        self._records = list(messages)
        self.calls: list[tuple[str, int]] = []

    def login_info(self) -> dict:
        return dict(self.LOGIN)

    def group_history(self, group_id: str, count: int) -> list[dict]:
        self.calls.append((group_id, count))
        wanted = str(group_id)
        return [record for record in self._records if str(record.get("group_id")) == wanted]


class FailingNapCat:
    """拉历史必失败，用来验整组失败的统计口径。"""

    def login_info(self) -> dict:
        return {"user_id": 999, "nickname": "bot"}

    def group_history(self, group_id: str, count: int) -> list[dict]:
        raise RuntimeError("napcat unavailable")


class PagedNapCat:
    """按页返回，页尾返回空列表模拟「没有更早的消息了」。"""

    def __init__(self, pages: list[list[dict]]) -> None:
        self.pages = pages
        self.calls: list[tuple[str, int, int | None]] = []

    def login_info(self) -> dict:
        return dict(FakeNapCat.LOGIN)

    def group_history(self, group_id: str, count: int, message_seq: int | None = None) -> list[dict]:
        self.calls.append((group_id, count, message_seq))
        return self.pages[min(len(self.calls) - 1, len(self.pages) - 1)]


def make_settings(**overrides) -> Settings:
    """补采用例共用的配置；只有要改的字段由用例覆盖。"""
    base = {
        "group_whitelist": ("g1",),
        "group_aliases": {"g1": "学院通知群"},
        "catchup_count": 50,
        "napcat_api_token": "token",
    }
    base.update(overrides)
    return Settings(**base)


class CatchupTest(unittest.TestCase):
    def test_recent_history_reads_multiple_pages_even_when_server_caps_page_size(self):
        client = NapCatClient("http://127.0.0.1:3000")
        newest = history_message("newest", minutes_ago=1, message_seq=9)
        older = history_message("older", minutes_ago=3, message_seq=8)
        outside = history_message("outside", minutes_ago=6, message_seq=7)
        with patch.object(client, "group_history", side_effect=[[newest], [older, outside]]) as history:
            self.assertEqual(client.history_since("g1", 50, NOW - dt.timedelta(minutes=5)), [newest, older])
        self.assertEqual([call.args[-1] for call in history.call_args_list], [None, 9])

    def test_busy_group_drains_more_than_twenty_pages(self):
        client = NapCatClient("http://127.0.0.1:3000")
        records = [history_message(f"msg-{seq}", minutes_ago=40-seq, message_seq=seq)
                   for seq in range(40, 0, -1)]
        pages = [[row] for row in records]
        with patch.object(client, "group_history", side_effect=pages):
            found = client.history_since("g1", 50, NOW - dt.timedelta(minutes=30))
        self.assertEqual(found, records[:31])

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = make_settings()
        self.store = Store(Path(self.tmp.name) / "catchup.sqlite3")

    def backfill_with(self, client, **overrides) -> int:
        """默认按「强制全量采一次」调用；用例只给 client，个别参数按需覆盖。"""
        return poll_group_messages(self.settings, self.store, client=client, now=NOW,
                                   since=NOW - dt.timedelta(hours=24), **overrides)

    def test_backfill_inserts_recent_messages_and_dedupes(self) -> None:
        # 一批里混四种该跳过的情况：自己发的、超窗口、白名单外，只留两条真该入库的。
        client = FakeNapCat([
            history_message("m1"),
            history_message("m2", user="999"),
            history_message("m3", minutes_ago=60 * 48),
            history_message("m4", group="g2"),
            history_message("m5", minutes_ago=90),
        ])
        inserted = self.backfill_with(client)
        self.assertEqual(inserted, 2)
        counts = self.store.counts()
        self.assertEqual(counts["messages"], 2)
        self.assertEqual(counts["unprocessed"], 2)

        # 紧接着再采一次，同一条消息不该进第二行。
        self.assertEqual(self.backfill_with(client), 0)
        self.assertEqual(self.store.counts()["messages"], 2)

    def test_online_poll_packages_messages_once_in_original_order(self) -> None:
        self.settings = make_settings(group_whitelist=("12345",))
        self.store.save_package_rule({"group_ids": ["12345"]})
        context = history_message("context", group="12345", minutes_ago=22, text="课程背景")
        trigger = history_message("trigger", group="12345", minutes_ago=20, text="交报告",
                                  sender={"role": "admin"})
        followup = history_message("followup", group="12345", minutes_ago=18, text="请用 PDF")
        client = FakeNapCat([followup, trigger, context])
        self.assertEqual(self.backfill_with(client), 3)
        package, = self.store.list_message_packages()
        package_id = package["package_id"]
        self.assertEqual(self.store.next_package_delivery(), package_id)
        self.assertEqual([item["content"] for item in self.store.read_package(package_id)["records"]],
                         ["课程背景", "交报告", "请用 PDF"])
        self.assertEqual(self.backfill_with(client), 0)
        self.assertEqual(len(self.store.list_message_packages()), 1)

    def test_manual_range_after_restart_skips_delivered_message_but_recovers_missing_one(self):
        self.settings = make_settings(group_whitelist=("12345",))
        self.store.save_package_rule({"group_ids": ["12345"]})
        delivered = history_message("old", group="12345", minutes_ago=80, text="交第一份报告",
                                    sender={"role": "admin"})
        missing = history_message("new", group="12345", minutes_ago=20, text="交第二份报告",
                                  sender={"role": "admin"})
        self.assertEqual(self.backfill_with(FakeNapCat([delivered])), 1)
        package_id = self.store.next_package_delivery()
        self.assertTrue(self.store.acknowledge_package_delivery(
            package_id, {"code": "OK", "package_ref": {"id": package_id}}, NOW))
        self.store = Store(Path(self.tmp.name) / "catchup.sqlite3")
        for expected in (1, 0):
            result = backfill_range(self.settings, self.store, since=NOW - dt.timedelta(hours=2),
                                    until=NOW, client=PagedNapCat([[missing, delivered]]))
            self.assertEqual(result["inserted"], expected)
            self.assertIsNotNone(self.store.next_package_delivery())
        self.assertEqual(self.backfill_with(FakeNapCat([missing, delivered])), 0)
        recovered = self.store.next_package_delivery()
        self.assertIsNotNone(recovered)
        self.assertNotEqual(recovered, package_id)
        self.assertEqual(len(self.store.list_message_packages()), 2)

    def test_older_catchup_can_trigger_its_own_package_while_live_window_is_open(self) -> None:
        self.settings.group_whitelist = ("12345",)
        self.store.save_package_rule({"include_self": True})
        self.store.save_screening({"mode": "no_keywords", "keywords": ["作业"]})
        self.store.insert_message(
            msg_id="live", source="onebot", event="GROUP_MESSAGE_CREATE", group_id="12345",
            account_id="999", sender_id="999", subscribed_qq=True, content="当前消息", received_at=NOW,
        )
        older = history_message("late", group="12345", post_type="message_sent",
                                user="999", minutes_ago=180, text="之前漏收的消息")
        older_followup = history_message("followup", group="12345", minutes_ago=179, text="补充材料")
        client = FakeNapCat([older_followup, older])
        self.assertEqual(self.backfill_with(client), 2)
        self.assertEqual(self.backfill_with(client), 0)
        self.store.seal_message_packages(NOW + dt.timedelta(minutes=6))
        entries = {entry["trigger_msg_id"]: entry for entry in
                   self.store.inbox_feed(source="qq", q="", limit=10, offset=0)}
        self.assertEqual(set(entries), {"live", "onebot:12345:late"})
        records = self.store.read_package(entries["onebot:12345:late"]["package_id"])["records"]
        self.assertEqual([record["content"] for record in records], ["之前漏收的消息", "补充材料"])

    def test_subscribed_group_backfills_without_separate_package_selection(self):
        self.settings.group_whitelist = ("23456",)
        client = FakeNapCat([history_message("admin", group="23456", sender={"role": "admin"})])
        self.assertEqual(self.backfill_with(client), 1)
        package, = self.store.list_message_packages()
        self.assertEqual(package["messages"][0]["msg_id"], "onebot:23456:admin")
        self.assertEqual(self.store.next_package_delivery(), package["package_id"])

    def test_backfill_reports_total_group_failure(self) -> None:
        stats: dict[str, int] = {}
        inserted = self.backfill_with(FailingNapCat(), stats=stats)
        self.assertEqual(inserted, 0)
        self.assertEqual(stats["groups"], 1)
        self.assertEqual(stats["ok_groups"], 0)
        self.assertEqual(stats["failed_groups"], 1)

    def test_backfill_range_pages_and_filters_explicit_group(self) -> None:
        page1 = [
            history_message("new", group="other", minutes_ago=30, message_seq=300),
            history_message("mid", group="other", minutes_ago=90, message_seq=200),
        ]
        page2 = [history_message("old", group="other", minutes_ago=180, message_seq=100)]
        client = PagedNapCat([page1, page2, []])
        result = backfill_range(
            self.settings, self.store, groups=["other"],
            since=NOW - dt.timedelta(minutes=120), until=NOW, client=client,
        )
        self.assertEqual(result["inserted"], 2)
        self.assertEqual(result["groups"][0]["scanned"], 3)
        # 第二页必须带上第一页最小的 seq 才能继续往前翻。
        self.assertEqual(client.calls[1][2], 200)

    def test_manual_history_respects_own_message_setting_for_subscribed_groups(self) -> None:
        self.settings.group_whitelist = ("12345",)
        own = history_message("own-range", group="12345", post_type="message_sent", user="999")
        self.assertEqual(backfill_range(self.settings, self.store, client=PagedNapCat([[own]]))["inserted"], 0)
        history_without_self_id = {**own, "post_type": "message"}
        history_without_self_id.pop("self_id", None)
        self.assertEqual(backfill_range(
            self.settings, self.store, client=PagedNapCat([[history_without_self_id]]),
        )["inserted"], 0)
        self.store.save_package_rule({"include_self": True})
        other = {**own, "group_id": "54321"}
        self.assertEqual(backfill_range(self.settings, self.store, groups=["54321"],
                                        client=PagedNapCat([[other]]))["inserted"], 0)
        self.assertEqual(backfill_range(self.settings, self.store, client=PagedNapCat([[own]]))["inserted"], 1)

    def test_manual_import_does_not_prevent_online_package_of_same_message(self) -> None:
        self.settings.group_whitelist = ("12345",)
        self.store.save_package_rule({"include_self": True})
        self.store.save_screening({"mode": "no_keywords", "keywords": ["作业"]})
        own = history_message("manually-imported", group="12345", post_type="message_sent",
                              user="999", text="知道了")
        self.assertEqual(backfill_range(self.settings, self.store, client=PagedNapCat([[own]]))["inserted"], 1)
        self.assertEqual(len(self.store.list_message_packages()), 1)
        self.assertEqual(self.store.unprocessed_messages(), [])
        for _ in range(2):
            self.assertEqual(self.backfill_with(FakeNapCat([own])), 0)
        package, = self.store.list_message_packages()
        self.assertEqual(self.store.next_package_delivery(), package["package_id"])
        self.assertEqual(self.store.counts()["messages"], 1)
        arrivals = self.store.inbox_package_arrivals(0)
        self.assertEqual(arrivals["count"], 1)
        self.assertEqual(self.store.inbox_package_arrivals(arrivals["cursor"])["count"], 0)

    def test_own_history_message_can_trigger_without_keywords_and_is_deduplicated(self) -> None:
        self.settings.group_whitelist = ("12345",)
        self.store.save_package_rule({"include_self": True})
        self.store.save_screening({"mode": "no_keywords", "keywords": ["作业"]})
        own = history_message("own-catchup", group="12345", post_type="message_sent",
                              user="999", self_id="", text="你好")
        client = FakeNapCat([own])
        self.assertEqual(self.backfill_with(client), 1)
        package, = self.store.list_message_packages()
        entry, = self.store.inbox_feed(source="qq", q="", limit=10, offset=0)
        self.assertEqual(entry["trigger_msg_id"], "onebot:12345:own-catchup")
        self.assertEqual(self.store.next_package_delivery(), package["package_id"])
        self.assertEqual(self.backfill_with(client), 0)

    def test_backfill_range_cancel_preserves_inserted(self) -> None:
        message = history_message("cancel-me", message_seq=1)
        checks = iter((False, True))
        result = backfill_range(
            self.settings, self.store, client=PagedNapCat([[message]]),
            cancel=lambda: next(checks, True),
        )
        # 取消只是不再继续翻页，已经采进来的那条必须留着。
        self.assertEqual(result["inserted"], 1)
        self.assertEqual(self.store.counts()["messages"], 1)

    def test_history_accepts_message_sent_only_for_the_enabled_login_account(self) -> None:
        own = history_message("own", post_type="message_sent", user="999")
        self.assertIsNotNone(history_to_record(own, self.settings, include_self=True))
        self.assertIsNone(history_to_record(own, self.settings))
        other = {**own, "user_id": "123"}
        self.assertIsNone(history_to_record(other, self.settings, include_self=True))

    def test_history_record_keeps_segment_labels_and_origin_time(self) -> None:
        message = history_message("m6", message=[{"type": "image", "data": {"file": "a.png"}}])
        record = history_to_record(message, self.settings)
        self.assertIsNotNone(record)
        assert record is not None
        self.assertEqual(record["content"], "[图片]")
        self.assertEqual(record["group_name"], "学院通知群")
        self.assertEqual(record["sender_name"], "辅导员")

    def test_history_since_stops_cleanly_when_server_repeats_earliest_page(self) -> None:
        client = NapCatClient("http://127.0.0.1:3000")
        page = [
            history_message("oldest", minutes_ago=3, message_seq=10),
            history_message("newest", minutes_ago=1, message_seq=11),
        ]
        with patch.object(client, "group_history", side_effect=[page, page]):
            found = client.history_since("g1", 50, NOW - dt.timedelta(minutes=30))
        self.assertEqual([row["message_id"] for row in found], ["oldest", "newest"])

    def test_poll_group_messages_also_polls_and_packages_qq_private_chats(self) -> None:
        self.settings = make_settings(group_whitelist=(), qq_private_ids=("555001",))
        self.store.save_screening({"mode": "keywords", "keywords": ["作业"]})
        private_msg = {
            "post_type": "message",
            "message_type": "private",
            "user_id": "555001",
            "self_id": "999",
            "message_id": "pm-1",
            "message_seq": 100,
            "time": int((NOW - dt.timedelta(minutes=25)).timestamp()),
            "raw_message": "今晚十点前交作业",
            "message": [{"type": "text", "data": {"text": "今晚十点前交作业"}}],
            "sender": {"user_id": "555001", "nickname": "班长"},
        }

        class PrivateClient:
            def login_info(self) -> dict:
                return {"user_id": "999"}

            def friend_history_since(self, user_id: str, count: int, cutoff: dt.datetime) -> list[dict]:
                return [private_msg] if user_id == "555001" else []

        inserted = self.backfill_with(PrivateClient())
        self.assertEqual(inserted, 1)
        package, = self.store.list_message_packages()
        self.assertEqual(package["group_id"], "private:555001")
        self.assertEqual(self.store.next_package_delivery(), package["package_id"])
