from __future__ import annotations

import json
import tempfile
import unittest
from types import SimpleNamespace
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from noticehub.storage.sqlite.store import Store
from noticehub.platform.config import Settings
from noticehub.receivers.qq import napcat_admin
from noticehub.web import webapp


class FrameworkModeTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        settings = Settings.from_env({
            "NOTICEHUB_WEB_HOST": "127.0.0.1",
            "NOTICEHUB_WEB_TOKEN": "framework-test",
        }, env_file=root / ".env")
        settings.web_port = 0
        settings.data_dir = root
        self.server = webapp.TaskWebServer(settings, Store(root / "test.sqlite3"))
        self.assertTrue(self.server.start())
        self.addCleanup(self.server.stop)
        self.base = f"http://127.0.0.1:{self.server.server.server_address[1]}"

    def read(self, path: str) -> dict:
        request = Request(self.base + path, headers={"X-Token": "framework-test"})
        with urlopen(request, timeout=5) as response:
            return json.load(response)

    def write(self, path: str, body: dict | None = None, *, origin: str = "") -> tuple[int, dict]:
        headers = {"X-Token": "framework-test", "Content-Type": "application/json"}
        if origin:
            headers["Origin"] = origin
        request = Request(self.base + path, data=json.dumps(body or {}).encode(), headers=headers)
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            with error:
                return error.code, json.load(error)

    def test_wildcard_listener_accepts_local_calls_but_rejects_remote_peers(self):
        self.server.settings.web_host = "0.0.0.0"
        with patch.object(webapp.framework, "local_connections", return_value=[]):
            self.assertEqual(self.write("/api/napcat/connect")[0], 404)
            self.assertEqual(self.write("/api/napcat/connect", origin="https://example.test")[0], 403)
        from types import SimpleNamespace

        handler = object.__new__(webapp._Handler)
        handler.client_address = ("192.168.0.23", 60000)
        handler.headers = {"Host": "127.0.0.1:8766", "Origin": "http://127.0.0.1:8766"}
        handler.server = SimpleNamespace(settings=self.server.settings)
        self.assertFalse(handler._is_local_framework_request())

    def test_fresh_server_reads_all_welcome_channel_preferences(self):
        prefs = self.read("/api/settings")
        self.assertNotIn("error", prefs, prefs)
        self.assertFalse(prefs["wechat_enabled"])
        self.assertFalse(prefs["dingtalk_enabled"])
        self.assertFalse(prefs["chaoxing_enabled"])
        self.assertIn("chaoxing_status", prefs)

    def test_connected_framework_keeps_existing_group_read(self) -> None:
        actions = {
            "get_status": {"online": True, "good": True},
            "get_login_info": {"nickname": "演示账号", "user_id": 123},
            "get_group_list": [{"group_id": 42, "group_name": "演示群"}],
        }
        with patch.object(webapp, "_request_napcat_action",
                          side_effect=lambda settings, action, timeout: actions[action]):
            status = self.read("/api/napcat/status")
            self.assertEqual(status["mode"], "framework")
            self.assertTrue(status["online"])
            self.assertEqual(status["nickname"], "演示账号")
            self.assertEqual(self.read("/api/napcat/groups")["groups"], [
                {"group_id": "42", "name": "演示群", "member_count": 0, "selected": False},
            ])
            setup = self.read("/api/setup/status")["platforms"]["qq"]
            self.assertTrue(setup["configured"])
            self.assertIsNone(setup["action"])

    def test_windows_local_connections_reads_discovered_napcat_config(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / "config"
            config.mkdir()
            (config / "onebot11_42.json").write_text(json.dumps({
                "network": {"httpServers": [{
                    "enable": True, "host": "127.0.0.1", "port": 33795, "token": "test-secret",
                }]},
            }), encoding="utf-8")
            root = SimpleNamespace(root=Path(folder))
            with patch.object(webapp.framework.sys, "platform", "win32"), \
                 patch.object(napcat_admin, "find_roots", return_value=[root]), \
                 patch.object(webapp.framework, "_windows_framework_roots", return_value=[]):
                self.assertEqual(webapp.framework.local_connections(), [
                    ("http://127.0.0.1:33795", "test-secret"),
                ])

    def test_windows_local_connections_discovers_standalone_framework_layout(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            fw = base / "SuperDot" / "messages" / "napcat-framework"
            config = fw / "config"
            config.mkdir(parents=True)
            (fw / "napimain.exe").write_bytes(b"MZ")
            (fw / "napiloader.dll").write_bytes(b"MZ")
            (fw / "nativeLoader.cjs").write_text("module.exports = {};\n", encoding="utf-8")
            (config / "napcat.json").write_text("{}", encoding="utf-8")
            (config / "onebot11.json").write_text(json.dumps({
                "network": {"httpServers": [{
                    "enable": True, "host": "127.0.0.1", "port": 3001, "token": "fw-token",
                }]},
            }), encoding="utf-8")
            empty = str(base / "empty")
            env = {
                "NOTICEHUB_FRAMEWORK_CONFIG_DIR": "",
                "NOTICEHUB_NAPCAT_DIR": "",
                "QQ_DIGEST_NAPCAT_DIR": "",
                "NOTICEHUB_DATA_DIR": "",
                "QQ_DIGEST_DATA_DIR": "",
                "SUPERDOT_LAUNCHER_HOME": "",
                "APPDATA": empty,
                "LOCALAPPDATA": str(base),
                "ProgramFiles": empty,
                "ProgramFiles(x86)": empty,
            }
            with patch.object(webapp.framework.sys, "platform", "win32"), \
                 patch.object(napcat_admin, "find_roots", return_value=[]), \
                 patch.object(napcat_admin, "_registry_qq_exe", return_value=None), \
                 patch.dict(webapp.framework.os.environ, env, clear=False):
                self.assertEqual(webapp.framework.local_connections(), [
                    ("http://127.0.0.1:3001", "fw-token"),
                ])

    def test_windows_desktop_restart_launcher_tracks_qq_and_framework_presence(self) -> None:
        fw = webapp.framework
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            qq_exe = base / "QQNT" / "QQ.exe"
            qq_exe.parent.mkdir(parents=True)
            qq_exe.write_bytes(b"MZ")
            with patch.object(fw.sys, "platform", "win32"), \
                 patch.object(napcat_admin, "find_qq_exe", return_value=None):
                self.assertIsNone(fw.desktop_restart_launcher())
            with patch.object(fw.sys, "platform", "win32"), \
                 patch.object(napcat_admin, "find_qq_exe", return_value=qq_exe), \
                 patch.object(fw, "_windows_framework_roots", return_value=[]), \
                 patch.dict(fw.os.environ, {"SUPERDOT_LAUNCHER_HOME": str(base)}, clear=False):
                launcher = fw.desktop_restart_launcher()
                self.assertEqual(launcher, (base / "messages" / "napcat-framework" / "napimain.exe").resolve())

    def test_windows_open_desktop_restart_launches_napimain_without_console(self) -> None:
        fw = webapp.framework
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            qq_exe = base / "QQNT" / "QQ.exe"
            qq_exe.parent.mkdir(parents=True)
            qq_exe.write_bytes(b"MZ")
            root = base / "napcat-framework"
            root.mkdir()
            (root / "napimain.exe").write_bytes(b"MZ")
            (root / "napiloader.dll").write_bytes(b"MZ")
            (root / "nativeLoader.cjs").write_text("", encoding="utf-8")
            with patch.object(fw.sys, "platform", "win32"), \
                 patch.object(napcat_admin, "find_qq_exe", return_value=qq_exe), \
                 patch.object(fw, "install_windows_framework", return_value=root) as installer, \
                 patch.object(fw, "_stop_windows_qq_processes") as stopper, \
                 patch.object(fw.subprocess, "Popen") as popen:
                fw.open_desktop_restart(root / "napimain.exe")
            installer.assert_called_once_with(root)
            stopper.assert_called_once_with()
            popen.assert_called_once()
            argv = popen.call_args.args[0]
            self.assertEqual(argv[0], str(root / "napimain.exe"))
            self.assertEqual(argv[1], str(qq_exe))
            self.assertEqual(argv[2], str(root / "napiloader.dll"))
            self.assertEqual(argv[3], (root / "nativeLoader.cjs").as_posix())
            self.assertEqual(popen.call_args.kwargs["cwd"], str(root))

    def test_windows_install_framework_verifies_sha256_and_writes_config(self) -> None:
        import hashlib, io, zipfile
        fw = webapp.framework
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("napimain.exe", b"MZ")
            zf.writestr("napiloader.dll", b"MZ")
            zf.writestr("nativeLoader.cjs", "module.exports = {};\n")
            zf.writestr("config/napcat.json", "{}")
        raw_zip = buf.getvalue()
        good_sha = hashlib.sha256(raw_zip).hexdigest()

        class _Resp(io.BytesIO):
            def __enter__(self): return self
            def __exit__(self, *args): return False

        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "napcat-framework"
            settings = Settings.from_env({"NOTICEHUB_ONEBOT_TOKEN": "tok-123"})
            with patch.object(fw, "_bundled_windows_framework_archive", return_value=None), \
                 patch.object(fw.urllib.request, "urlopen", side_effect=lambda *a, **kw: _Resp(raw_zip)), \
                 patch.object(fw, "WINDOWS_FRAMEWORK_SHA256", "0" * 64):
                with self.assertRaises(RuntimeError):
                    fw.install_windows_framework(target, settings=settings)
            self.assertFalse(target.exists())

            with patch.object(fw, "_bundled_windows_framework_archive", return_value=None), \
                 patch.object(fw.urllib.request, "urlopen", side_effect=lambda *a, **kw: _Resp(raw_zip)), \
                 patch.object(fw, "WINDOWS_FRAMEWORK_SHA256", good_sha):
                installed = fw.install_windows_framework(target, settings=settings)
            self.assertEqual(installed, target.resolve())
            self.assertTrue((target / "napimain.exe").is_file())
            cfg = json.loads((target / "config" / "onebot11.json").read_text(encoding="utf-8"))
            self.assertEqual(cfg["network"]["httpServers"][0]["port"], 3001)
            self.assertEqual(cfg["network"]["httpServers"][0]["token"], "tok-123")

    def test_windows_install_framework_prefers_bundled_archive_offline(self) -> None:
        fw = webapp.framework
        bundled = fw._bundled_windows_framework_archive()
        self.assertIsNotNone(bundled)
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "napcat-framework"
            settings = Settings.from_env({"NOTICEHUB_ONEBOT_TOKEN": "offline-tok"})
            with patch.object(fw.urllib.request, "urlopen") as urlopen_mock:
                installed = fw.install_windows_framework(target, settings=settings)
            urlopen_mock.assert_not_called()
            self.assertEqual(installed, target.resolve())
            self.assertTrue((target / "napimain.exe").is_file())
            self.assertTrue((target / "napiloader.dll").is_file())
            cfg = json.loads((target / "config" / "onebot11.json").read_text(encoding="utf-8"))
            self.assertEqual(cfg["network"]["httpServers"][0]["port"], 3001)
            self.assertEqual(cfg["network"]["httpServers"][0]["token"], "offline-tok")

    def test_disconnected_framework_does_not_offer_install_or_scan(self) -> None:
        with patch.object(webapp, "_request_napcat_action", side_effect=OSError("offline")):
            status = self.read("/api/napcat/status")
            self.assertEqual(status["stage"], "framework_unavailable")
            self.assertFalse(status["online"])
            self.assertIn("桌面 QQ", status["error"])

    def test_unavailable_framework_names_the_connection_in_group_errors(self) -> None:
        self.assertEqual(self.server.settings.napcat_mode, "framework")
        with patch.object(webapp, "_napcat_port_accepts", return_value=False):
            for path in ("/api/napcat/groups", "/api/groups/suggest"):
                with self.subTest(path=path):
                    result = self.read(path)
                    self.assertFalse(result["ok"])
                    self.assertIn("无法连接 Framework", result["error"])
                    self.assertIn("QQ 接入", result["error"])
                    self.assertNotIn("127.0.0.1", result["error"])
            setup = self.read("/api/setup/status")["platforms"]["qq"]
            self.assertEqual(setup["headline"], "Framework 未连接")
            self.assertEqual(setup["action"]["label"], "检查 QQ 接入")

    def test_saved_shell_mode_from_older_env_does_not_reenable_shell(self) -> None:
        settings = Settings.from_env({"NOTICEHUB_NAPCAT_MODE": "shell"})
        self.assertEqual(settings.napcat_mode, "framework")

    def test_connected_framework_with_no_logged_in_account_prompts_for_qq_login(self) -> None:
        with patch.object(webapp, "_request_napcat_action", return_value={"online": False}) as request:
            status = self.read("/api/napcat/status")
            self.assertTrue(status["ok"])
            self.assertFalse(status["online"])
            self.assertEqual(status["stage"], "framework_waiting_login")
            self.assertEqual(request.call_count, 1)
            self.assertEqual(request.call_args.args[1], "get_status")

    def test_connect_uses_discovered_local_port_without_returning_token(self) -> None:
        def request(settings, action, timeout):
            self.assertEqual(settings.napcat_api_url, "http://127.0.0.1:33795")
            self.assertEqual(settings.napcat_api_token, "test-secret")
            return {
                "get_version_info": {"app_name": "NapCat.Onebot"},
                "get_status": {"online": True},
                "get_login_info": {"user_id": 42, "nickname": "演示"},
            }[action]

        with patch.object(webapp.framework, "local_connections", return_value=[("http://127.0.0.1:33795", "test-secret")]), \
             patch.object(webapp, "_request_napcat_action", side_effect=request):
            code, result = self.write("/api/napcat/connect")
            self.assertEqual(code, 200)
            self.assertEqual(result, {"ok": True, "online": True, "user_id": "42", "nickname": "演示"})
            self.assertTrue(self.read("/api/napcat/status")["online"])

    def test_connect_reports_onebot_listener_missing(self):
        with patch.object(webapp.framework, "local_connections", return_value=[("http://127.0.0.1:33795", "test-secret")]), \
             patch.object(webapp, "_napcat_port_accepts", return_value=False):
            code, result = self.write("/api/napcat/connect")
        self.assertEqual(code, 409)
        self.assertIn("OneBot 端口 33795", result["error"])
        self.assertNotIn("test-secret", result["error"])

    def test_status_distinguishes_missing_desktop_entry(self):
        with patch.object(webapp, "_napcat_port_accepts", return_value=False), \
             patch.object(webapp.framework, "desktop_repair_required", return_value=True):
            result = self.read("/api/napcat/status")
        self.assertFalse(result["online"])
        self.assertTrue(result["repair_required"])
        self.assertIn("接入入口已丢失", result["error"])

    def test_desktop_entry_check_uses_local_configured_port(self):
        framework = webapp.framework
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            spec = root / "package.json"
            spec.write_text(json.dumps({"main": "./application.asar/app_launcher/index.js"}))
            url = "http://127.0.0.1:33795"
            with patch.object(framework, "Path", return_value=root), \
                 patch.object(framework.sys, "platform", "darwin"), \
                 patch.object(framework, "local_connections", return_value=[(url, "test-secret")]):
                self.assertTrue(framework.desktop_repair_required(url))
                self.assertFalse(framework.desktop_repair_required("http://127.0.0.1:12345"))
                spec.write_text(json.dumps({"main": "./loadNapCat.js"}))
                (root / "loadNapCat.js").touch()
                self.assertFalse(framework.desktop_repair_required(url))

    def test_connect_offers_restart_only_when_local_launcher_is_available(self):
        launcher = Path("/configured/Restart-NapCat.command")
        with patch.object(webapp.framework, "local_connections", return_value=[]), \
             patch.object(webapp.framework, "desktop_restart_launcher", return_value=launcher):
            code, result = self.write("/api/napcat/connect")
        self.assertEqual(code, 404)
        self.assertTrue(result["restart_available"])

    def test_restart_opens_terminal_without_reporting_connection_success(self):
        launcher = Path("/configured/Restart-NapCat.command")
        with patch.object(webapp.framework, "desktop_restart_launcher", return_value=launcher), \
             patch.object(webapp.framework, "open_desktop_restart") as launch:
            code, result = self.write("/api/napcat/framework/restart")
        self.assertEqual(code, 202)
        self.assertNotIn("online", result)
        launch.assert_called_once_with(launcher)

    def test_restart_requires_local_request_and_registered_launcher(self):
        with patch.object(webapp.framework, "desktop_restart_launcher", return_value=None), \
             patch.object(webapp.framework, "open_desktop_restart") as launch:
            self.assertEqual(self.write("/api/napcat/framework/restart")[0], 409)
            self.assertEqual(self.write("/api/napcat/framework/restart", origin="https://example.com")[0], 403)
        launch.assert_not_called()

    def test_shell_lifecycle_requests_never_reach_the_engine(self) -> None:
        blocked = ("napcat/install", "napcat/launch", "napcat/restart", "napcat/autosetup",
                   "hosting/start", "hosting/stop")
        with patch.object(webapp.napcat_admin, "install") as install, \
             patch.object(webapp.napcat_admin, "launch") as launch, \
             patch.object(webapp.napcat_admin, "restart") as restart:
            for action in blocked:
                with self.subTest(action=action):
                    code, response = self.write(f"/api/{action}")
                    self.assertEqual(code, 409)
                    self.assertFalse(response["ok"])
            for method in (install, launch, restart):
                method.assert_not_called()

    def test_conversation_list_distinguishes_group_and_private_ids(self) -> None:
        recent = [
            {"peerUin": "42", "peerName": "作业群", "chatType": 2, "msgTime": "200", "lastestMsg": {"raw_message": "不可出现在列表"}},
            {"peerUin": "42", "peerName": "同学", "chatType": 1, "msgTime": "100"},
            {"peerUin": "33", "peerName": "课程群", "chatType": 2, "msgTime": "300"},
        ]
        actions = {"get_recent_contact": recent,
                   "get_group_list": [{"group_id": 42, "group_name": "作业群"},
                                      {"group_id": 77, "group_name": "置顶群", "isGroupAssistantTop": True}],
                   "get_friend_list": [{"user_id": 12345, "nickname": "好友"}]}
        with patch.object(webapp, "_request_napcat_action", side_effect=lambda settings, action, timeout: actions[action]):
            payload = self.read("/api/qq/conversations")
            self.assertEqual([(row["id"], row["pinned"]) for row in payload["conversations"]],
                             [("33", False), ("42", False), ("private:42", False), ("77", True), ("private:12345", False)])
            self.assertNotIn("不可出现在列表", json.dumps(payload, ensure_ascii=False))
            self.assertEqual(self.write("/api/qq/conversations", {"all_enabled": True})[0], 404)

    def test_history_group_order_uses_pins_and_latest_qq_activity(self) -> None:
        self.server.settings.group_whitelist = ("42",)
        groups = [{"group_id": 42}, {"group_id": 77, "isGroupAssistantTop": True}, {"group_id": 33}, {"group_id": 11}]
        recent = [
            {"peerUin": "42", "chatType": 2, "msgTime": "200"},
            {"peerUin": "11", "chatType": 1, "msgTime": "500"},
            {"peerUin": "33", "chatType": 2, "msgTime": "300"},
        ]
        with patch.object(webapp, "_request_napcat_action", side_effect=lambda settings, action, timeout: {
            "get_group_list": groups, "get_recent_contact": recent,
        }[action]):
            payload = self.read("/api/napcat/groups?order=conversation")
            self.assertEqual([row["group_id"] for row in payload["groups"]], ["77", "33", "42", "11"])
            self.assertEqual([row["group_id"] for row in payload["groups"] if row["selected"]], ["42"])
            self.assertEqual([row["group_id"] for row in self.read("/api/napcat/groups")["groups"]], ["42", "77", "33", "11"])
        with patch.object(webapp, "_request_napcat_action", side_effect=[groups, OSError("unsupported")]):
            payload = self.read("/api/napcat/groups?order=conversation")
            self.assertEqual([row["group_id"] for row in payload["groups"]], ["77", "42", "33", "11"])

    def test_unified_save_preserves_private_subscriptions_from_group_only_clients(self) -> None:
        config = Path(self.server.settings.env_file)
        config.touch()
        code, data = self.write("/api/subscriptions", {"groups": ["12345"], "private_ids": ["67890"]})
        self.assertEqual(code, 200, data)
        self.assertEqual(self.server.settings.group_whitelist, ("12345",))
        with patch.object(webapp, "_request_napcat_action", return_value=[]):
            subscribed = [row["id"] for row in self.read("/api/qq/conversations")["conversations"] if row["selected"]]
            self.assertEqual(subscribed, ["private:67890"])
        self.assertIn("NOTICEHUB_QQ_PRIVATE_IDS=67890", config.read_text())
        self.assertEqual(self.write("/api/subscriptions", {"groups": ["23456"]})[0], 200)
        with patch.object(webapp, "_request_napcat_action", return_value=[]):
            subscribed = [row["id"] for row in self.read("/api/qq/conversations")["conversations"] if row["selected"]]
            self.assertEqual(subscribed, ["private:67890"])
