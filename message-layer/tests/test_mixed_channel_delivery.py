from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from noticehub.platform.config import Settings
from noticehub.runtime.service import DigestService
from noticehub.storage.sqlite.store import Store


class MixedChannelDeliveryTest(TestCase):
    def test_twenty_packages_remain_distinct_and_replay_safe(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "digest.sqlite3"
            store = Store(path)
            settings = Settings(data_dir=path.parent, group_whitelist=("12345",),
                                wechat_enabled=True, wechat_group_whitelist=("class",),
                                chaoxing_enabled=True, chaoxing_group_whitelist=("course",))
            service = DigestService(settings, store=store, pushers=[])
            start = datetime(2026, 11, 23, 9)
            events = {}
            for index, topic in enumerate(("计网实验", "班会发言", "读书报告", "活动报名", "小组讨论")):
                simultaneous = []
                for source, group, text in (
                    ("onebot", "12345", f"下发{topic}，准备材料。"),
                    ("wechat", "class", f"老师补充：{topic}须附原始记录。"),
                    ("chaoxing", "course", f"发布{topic}作业，按微信群要求附原始记录。"),
                    ("onebot", "12345", f"引用本群上条{topic}通知，截止延期一日。"),
                ):
                    followup = len(simultaneous) == 3
                    stamp = start + timedelta(minutes=index * 24 + (16 if followup else 0))
                    key = f"msg-{len(events)}"
                    msg = dict(msg_id=key, group_id=group, source=source, received_at=stamp,
                               content=text, sender_role="admin", sender_id="teacher", account_id="1234")
                    if source == "onebot":
                        msg["event"] = "GROUP_MESSAGE_CREATE"
                    events[key] = msg
                    if followup:
                        with ThreadPoolExecutor(max_workers=3) as pool:
                            self.assertEqual(list(pool.map(service.on_message, simultaneous)), [True] * 3)
                        self.assertEqual(store.seal_message_packages(stamp - timedelta(minutes=11)), 3)
                        self.assertTrue(service.on_message(msg))
                        self.assertEqual(store.seal_message_packages(stamp + timedelta(minutes=5)), 1)
                    else:
                        simultaneous.append(msg)
            ids = set()
            for source, count in (("qq", 10), ("wechat", 5), ("chaoxing", 5)):
                feed = store.inbox_feed(source=source, q="", limit=30, offset=0)
                self.assertEqual(len(feed), count)
                for entry in feed:
                    package = entry["package_id"]
                    ids.add(package)
                    records = store.read_package(package)["records"]
                    self.assertEqual({r["source"] for r in records}, {source})
                    self.assertIn(events[entry["trigger_msg_id"]]["content"], [r["content"] for r in records])
            self.assertEqual(len(ids), 20)
            end = start + timedelta(hours=2)
            delivered = set()
            for _ in ids:
                package = store.next_package_delivery(end)
                self.assertIn(package, ids - delivered)
                self.assertTrue(store.acknowledge_package_delivery(
                    package, {"code": "OK", "package_ref": {"id": package}}, end))
                delivered.add(package)
            reopened = Store(path)
            restarted = DigestService(settings, store=reopened, pushers=[])
            for msg in events.values():
                restarted.on_message(msg)
            self.assertEqual(reopened.seal_message_packages(end + timedelta(hours=2)), 0)
            self.assertIsNone(reopened.next_package_delivery(end))
            self.assertEqual({p["package_id"] for p in reopened.list_message_packages()}, ids)
