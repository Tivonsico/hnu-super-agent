from __future__ import annotations

import importlib.util
import io
import sqlite3
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from noticehub.receivers.chaoxing_receiver import ChaoxingReader
from noticehub.receivers.dingtalk_receiver import DingTalkLocalReader
from noticehub.receivers.qq.history import _resolve_roles
from noticehub.receivers.qq.history_client import NapCatClient, NapCatError
from noticehub.remote import hosting
from noticehub.storage import raw_downloads
from noticehub.web.webapp import _Handler

ROOT = Path(__file__).resolve().parents[1]


class MessageFollowupTests(unittest.TestCase):
    def test_history_message_role_is_not_overwritten_by_member_cache(self):
        api = Mock(member_role=Mock(return_value="admin"))
        store = Mock()
        store.known_message_ids.return_value = set()
        records = [
            {"msg_id": "first", "sender_id": "5", "sender_role": "member"},
            {"msg_id": "second", "sender_id": "5", "sender_role": "owner"},
            {"msg_id": "third", "sender_id": "6", "sender_role": ""},
        ]

        _resolve_roles(api, store, "9", records, True)

        self.assertEqual([row["sender_role"] for row in records], ["member", "owner", "admin"])
        api.member_role.assert_called_once_with("9", "6", "")

    def test_npm_dependencies_fall_back_between_default_and_domestic_registry(self):
        from noticehub.platform.npm import install_locked_dependencies

        runs = [SimpleNamespace(returncode=1), SimpleNamespace(returncode=0)]
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {"SUPERDOT_DOWNLOAD_MIRROR": "cn"}), \
                patch("noticehub.platform.npm.subprocess.run", side_effect=runs) as run:
            install_locked_dependencies(["node", "npm-cli.js"], Path(folder),
                                        extra_args=("--ignore-scripts", "--legacy-peer-deps"))

        self.assertEqual(run.call_count, 2)
        first, second = (call.args[0] for call in run.call_args_list)
        self.assertIn("https://registry.npmmirror.com", first)
        self.assertNotIn("https://registry.npmmirror.com", second)
        for command in (first, second):
            self.assertIn("--ignore-scripts", command)
            self.assertIn("--legacy-peer-deps", command)

    def test_npm_dependencies_fall_back_to_domestic_registry_by_default(self):
        from noticehub.platform.npm import install_locked_dependencies

        runs = [SimpleNamespace(returncode=1), SimpleNamespace(returncode=0)]
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {}, clear=False), \
                patch.dict("os.environ", {"SUPERDOT_DOWNLOAD_MIRROR": ""}), \
                patch("noticehub.platform.npm.subprocess.run", side_effect=runs) as run:
            install_locked_dependencies(["node", "npm-cli.js"], Path(folder))

        self.assertEqual(run.call_count, 2)
        first, second = (call.args[0] for call in run.call_args_list)
        self.assertNotIn("https://registry.npmmirror.com", first)
        self.assertIn("https://registry.npmmirror.com", second)

    def test_npm_timeout_also_retries_using_the_other_registry(self):
        from subprocess import TimeoutExpired
        from noticehub.platform.npm import install_locked_dependencies

        runs = [TimeoutExpired(["npm", "ci"], timeout=600), SimpleNamespace(returncode=0)]
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {"SUPERDOT_DOWNLOAD_MIRROR": ""}), \
                patch("noticehub.platform.npm.subprocess.run", side_effect=runs) as run:
            install_locked_dependencies(["node", "npm-cli.js"], Path(folder), timeout=600)

        self.assertEqual(run.call_count, 2)
        self.assertIn("https://registry.npmmirror.com", run.call_args.args[0])

    def test_member_role_uses_cached_success_and_expires_without_caching_failure(self):
        client = NapCatClient("http://127.0.0.1")
        verified = {"data": {"user_id": 5, "group_id": 9, "role": "admin"}}
        requests = Mock(side_effect=[verified, NapCatError("offline"), verified])
        with patch.object(client, "call", requests), patch(
            "noticehub.receivers.qq.history_client.time.monotonic", return_value=100
        ) as clock:
            self.assertEqual(client.member_role("9", "5", "member"), "admin")
            self.assertEqual(client.member_role("9", "5", "member"), "admin")
            requests.assert_called_once()
            clock.return_value = 161
            self.assertEqual(client.member_role("9", "5", "member"), "member")
            self.assertEqual(client.member_role("9", "5", "member"), "admin")
            self.assertEqual(requests.call_count, 3)

    def test_dingtalk_selects_only_tables_with_changed_pages(self):
        with sqlite3.connect(":memory:") as db:
            db.executescript("CREATE TABLE tbmsg_000 (x); CREATE TABLE tbmsg_126 (x); CREATE TABLE unrelated (x);")
            if not any("ENABLE_DBSTAT_VTAB" in row[0] for row in db.execute("PRAGMA compile_options")):
                self.assertEqual(DingTalkLocalReader._message_tables(db, {1}), ["tbmsg_000", "tbmsg_126"])
                return
            page = db.execute("SELECT rootpage FROM sqlite_schema WHERE name='tbmsg_126'").fetchone()[0]
            self.assertEqual(DingTalkLocalReader._message_tables(db, {1, page}), ["tbmsg_126"])
            self.assertEqual(DingTalkLocalReader._message_tables(db, {1}), [])
            self.assertEqual(DingTalkLocalReader._message_tables(db, None), ["tbmsg_000", "tbmsg_126"])

    def test_windows_qq_fallback_accepts_file_cache_and_rejects_other_folders(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            with patch.object(raw_downloads, "_qq_download_roots", return_value=(root,)), patch.object(
                raw_downloads.sys, "platform", "win32"
            ):
                allowed = root / "12345/nt_qq/nt_data/File/2026-12/document.txt"
                self.assertTrue(raw_downloads._allowed_qq_file(allowed))
                self.assertTrue(raw_downloads._allowed_qq_file(root / "12345/FileRecv/document.txt"))
                self.assertFalse(raw_downloads._allowed_qq_file(root / "12345/nt_qq/secret/document.txt"))
                self.assertFalse(raw_downloads._allowed_qq_file(root.parent / "document.txt"))
                allowed.parent.mkdir(parents=True)
                outside = root / "outside.txt"
                outside.touch()
                allowed.symlink_to(outside)
                self.assertFalse(raw_downloads._allowed_qq_file(allowed))

    def test_autostart_missing_launcher_cannot_register_background_service(self):
        with tempfile.TemporaryDirectory() as folder:
            service = Path(folder) / "noticehub.exe"
            service.touch()
            registry = Mock()
            with patch.object(hosting.sys, "executable", str(service)), patch.object(
                hosting, "os", SimpleNamespace(name="nt", environ={})
            ), patch.object(hosting, "_winreg", return_value=registry):
                self.assertFalse(hosting.set_autostart(True)["ok"])
                registry.OpenKey.assert_not_called()
                launcher = service.with_name(hosting.PACKAGED_LAUNCHER_NAME)
                launcher.touch()
                key = Mock()
                registry.OpenKey.return_value = nullcontext(key)
                self.assertTrue(hosting.set_autostart(True)["ok"])
                registry.SetValueEx.assert_called_once_with(key, hosting.AUTOSTART_NAME, 0, registry.REG_SZ,
                                                           f'"{launcher}"')

    def test_source_autostart_runs_the_checked_out_cmd_script(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            launcher = root / "SuperDot.cmd"
            launcher.touch()
            service_module = root / "message-layer/noticehub/remote/hosting.py"
            local = root / "Local"
            registry = Mock()
            registry.OpenKey.return_value = nullcontext(Mock())
            env = {"SUPERDOT_SOURCE_LAUNCHER": "1", "LOCALAPPDATA": str(local),
                   "SUPERDOT_LAUNCHER_HOME": str(local / "SuperDot"), "SystemRoot": str(root / "Windows")}
            with patch.object(hosting, "os", SimpleNamespace(name="nt", environ=env)), patch.object(
                hosting, "__file__", str(service_module)
            ), patch.object(hosting, "_winreg", return_value=registry):
                self.assertTrue(hosting.set_autostart(True)["ok"])
                system_cmd = root / "Windows/System32/cmd.exe"
                self.assertEqual(registry.SetValueEx.call_args.args[-1], f'"{system_cmd}" /D /S /C ""{launcher}""')
                registry.SetValueEx.reset_mock()
                env["SUPERDOT_LAUNCHER_HOME"] = str(root / "custom profile")
                self.assertFalse(hosting.set_autostart(True)["ok"])
                registry.SetValueEx.assert_not_called()

    def test_chaoxing_short_retry_and_manual_wakeup(self):
        settings = SimpleNamespace(chaoxing_cookie="x", http_timeout=1,
                                   chaoxing_group_whitelist=(), chaoxing_scan_interval_seconds=1800)
        reader = ChaoxingReader(settings, Mock())
        self.assertFalse(reader.request_sync())
        reader.thread = Mock()
        self.assertTrue(reader.request_sync())
        self.assertTrue(reader._sync_requested.is_set())
        client = Mock()
        client.notices.side_effect = TimeoutError("offline")
        delays = []

        def wait(delay):
            delays.append(delay)
            if len(delays) == 3:
                reader.stop_event.set()

        with patch.object(reader._sync_requested, "wait", side_effect=wait), patch(
            "noticehub.receivers.chaoxing_receiver.ChaoxingClient", return_value=client
        ):
            reader._run()
        self.assertEqual(delays, [30, 60, 120])

    def test_source_lifecycle_denies_nonlocal_and_validates_action_before_request(self):
        handler = Mock()
        service = handler.server.service
        handler._is_local_workbench.return_value = False
        _Handler._route_post_api_source_lifecycle(handler, "")
        handler._json.assert_called_with(403, unittest.mock.ANY)
        service.request_source_action.assert_not_called()
        handler._is_local_workbench.return_value = True
        handler._product_body.return_value = {"action": "other"}
        _Handler._route_post_api_source_lifecycle(handler, "")
        handler._json.assert_called_with(400, unittest.mock.ANY)
        service.request_source_action.assert_not_called()
        handler._product_body.return_value = {"action": "restart"}
        _Handler._route_post_api_source_lifecycle(handler, "")
        service.request_source_action.assert_called_once_with("restart")
        handler._json.assert_called_with(202, {"ok": True})

    def test_bad_primary_node_archive_falls_back_and_rechecks_hash(self):
        import hashlib
        import zipfile

        spec = importlib.util.spec_from_file_location("node_followup", ROOT / "packaging/source/node_runtime.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        artifact = io.BytesIO()
        stem = f"node-v{module.VERSION}-win-x64"
        with zipfile.ZipFile(artifact, "w") as archive:
            archive.writestr(stem + "/node.exe", b"fixture")
        payload = artifact.getvalue()
        digest = hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as folder, patch.object(
            module, "sys", SimpleNamespace(platform="win32")
        ), patch.object(module.platform, "machine", return_value="amd64"), patch.dict(
            module.SHA256, {("win", "x64"): digest}
        ), patch.object(module, "_ready", side_effect=Path.is_file), patch.object(
            module, "urlopen", side_effect=[io.BytesIO(b"corrupt"), io.BytesIO(payload)]
        ) as request:
            node = module._download_node(Path(folder))
            self.assertEqual(node.read_bytes(), b"fixture")
            self.assertTrue(request.call_args_list[1].args[0].startswith(module.NODE_DOWNLOADS[1]))
