import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from noticehub.platform.config import Settings
from noticehub.receivers.qq.framework import DesktopRepairRequired, PortUnavailable
from noticehub.runtime.channel_health import KEY, ChannelHealth, alerts
from noticehub.storage.sqlite.store import Store


class ChannelHealthTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Store(Path(folder.name) / "test.db")
        self.health = ChannelHealth(self.store)
        self.settings = Settings.from_env({})
        self.host = SimpleNamespace(settings=self.settings, _wechat_reader=None,
                                    _dingtalk_reader=None, _chaoxing_reader=None)
        self.probe = Mock(return_value={"online": True})

    def check(self, stamp):
        self.health.check(self.host, self.probe, stamp)
        return alerts(self.store)

    def test_damaged_alert_cache_does_not_break_health_checks(self):
        self.settings.chaoxing_enabled = True
        self.settings.chaoxing_cookie = "fixture"
        self.settings.chaoxing_status = {"expired": True}
        for bad in ("", "[1]", '{"chaoxing": 1}'):
            with self.subTest(value=bad):
                self.store.meta_set(KEY, bad)
                self.assertIn("chaoxing", self.check("1"))

    def test_qq_alert_is_stable_until_connection_recovers(self):
        self.settings.group_whitelist = ("42",)
        self.settings.napcat_api_url = "http://127.0.0.1:33795"
        self.probe.side_effect = PortUnavailable("OneBot 端口 33795 无法连接")
        self.assertEqual(self.check("1"), {})
        incident = self.check("2")["qq"]
        self.assertIn("33795", incident["message"])
        self.assertEqual(self.check("3")["qq"], incident)
        self.probe.side_effect = None
        self.assertEqual(self.check("4"), {})
        self.probe.return_value = {"online": False}
        self.assertEqual(self.check("5"), {})
        self.assertNotEqual(self.check("6")["qq"]["id"], incident["id"])
        self.settings.group_whitelist = ()
        self.probe.reset_mock()
        self.assertEqual(self.check("7"), {})
        self.probe.assert_not_called()

    def test_missing_qq_entry_reports_immediately_and_clears_when_online(self):
        self.settings.group_whitelist = ("42",)
        self.settings.napcat_api_url = "http://127.0.0.1:33795"
        self.probe.side_effect = DesktopRepairRequired("桌面 QQ 的 NapCat 接入入口已丢失。")
        first = self.check("1")["qq"]
        self.assertIn("接入入口已丢失", first["message"])
        self.assertEqual(self.check("2")["qq"], first)
        self.probe.side_effect = None
        self.assertEqual(self.check("3"), {})

    def test_scan_error_requires_distinct_scans_and_success_clears_alert(self):
        self.settings.wechat_enabled = True
        self.settings.wechat_group_whitelist = ("chat",)
        self.host._wechat_reader = SimpleNamespace(is_alive=True)
        self.settings.wechat_status = {"scan_state": "error", "last_read_at": "1"}
        self.assertEqual(self.check("1"), {})
        self.assertEqual(self.check("2"), {})
        self.settings.wechat_status["scan_state"] = "running"
        self.assertEqual(self.check("3"), {})
        self.settings.wechat_status.update(scan_state="error", last_read_at="2")
        self.assertIn("wechat", self.check("4"))
        self.settings.wechat_status.update(scan_state="idle", last_read_at="3")
        self.assertEqual(self.check("5"), {})

    def test_expired_chaoxing_session_alerts_immediately(self):
        self.settings.chaoxing_enabled = True
        self.settings.chaoxing_cookie = "fixture"
        self.settings.chaoxing_status = {"expired": True}
        self.assertIn("chaoxing", self.check("1"))
        self.settings.chaoxing_enabled = False
        self.assertEqual(self.check("2"), {})
