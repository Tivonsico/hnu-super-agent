from concurrent.futures import ThreadPoolExecutor
import itertools
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import threading
import time
import unittest
import os
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / "packaging/source"
sys.path.insert(0, str(SOURCE))
import launch
from noticehub.platform.config import parse_env_file
from noticehub.execution.managed import ManagedExecutionHost


class SourceLaunchTest(unittest.TestCase):
    def test_mirror_choice_is_persisted_for_a_reused_service_and_reset_by_default(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder)
            preference = profile / "source-download-mirror"
            with patch.dict("os.environ", {"SUPERDOT_DOWNLOAD_MIRROR": "cn"}):
                launch.save_download_preference(profile)
            self.assertEqual(preference.read_text(encoding="ascii").strip(), "cn")
            with patch.dict("os.environ", {"SUPERDOT_DOWNLOAD_MIRROR": ""}):
                launch.save_download_preference(profile)
            self.assertEqual(preference.read_text(encoding="ascii").strip(), "default")

    def test_source_startup_waits_for_previous_service_lock_to_be_released(self):
        with tempfile.TemporaryDirectory() as folder:
            lock = Mock()
            with patch.object(launch, "acquire_lock", side_effect=[None, lock]) as acquire, \
                    patch.object(launch.time, "sleep") as sleep:
                launch.wait_for_service_lock(Path(folder) / "service.lock", time.monotonic() + 5)

        self.assertEqual(acquire.call_count, 2)
        sleep.assert_called_once_with(0.25)
        lock.close.assert_called_once_with()

    def test_source_startup_reuses_the_instance_that_already_serves_this_workbench(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "service.lock"
            held = launch.acquire_lock(path)
            try:
                with patch.object(launch.time, "sleep") as sleep:
                    self.assertFalse(launch.wait_for_service_lock(path, time.monotonic() + 5, lambda: True))
            finally:
                held.close()
        sleep.assert_not_called()

    def test_source_startup_gives_up_when_the_lock_holder_never_answers(self):
        tick = itertools.count()
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(launch.time, "monotonic", lambda: next(tick)), \
                patch.object(launch.time, "sleep") as sleep:
            path = Path(folder) / "service.lock"
            held = launch.acquire_lock(path)
            try:
                with self.assertRaisesRegex(RuntimeError, "上一个 SuperDot 实例仍在退出"):
                    launch.wait_for_service_lock(path, 3, lambda: False)
            finally:
                held.close()
        self.assertEqual(sleep.call_count, 3)

    def _fresh_profile(self, folder):
        """A launcher profile with its own configuration, as a first launch creates it."""
        profile = Path(folder) / "profile"
        profile.mkdir()
        env = launch.profile_env(profile)
        return profile, launch.Settings.from_env(env_file=env)

    def test_source_startup_waits_for_the_exiting_instance_and_then_starts_a_new_one(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(launch, "PROJECT", Path(folder)), \
                patch.object(launch.os, "chdir"):
            profile, settings = self._fresh_profile(folder)
            real_acquire, attempts = launch.acquire_lock, []
            process = Mock()
            process.poll.return_value = None

            def acquire(path):
                attempts.append(path)
                if len(attempts) == 3:
                    held.close()  # the previous instance has finished shutting down
                return real_acquire(path)

            with patch.object(launch, "acquire_lock", side_effect=acquire), \
                    patch.object(launch.subprocess, "Popen", return_value=process) as popen, \
                    patch.object(launch, "probe", side_effect=lambda *_: "ready" if popen.called else "free"), \
                    patch.object(launch.time, "sleep"), \
                    patch.object(launch.webbrowser, "open", return_value=True) as open_browser:
                held = real_acquire(profile / "service.lock")
                try:
                    launch.open_workbench(profile)
                finally:
                    held.close()

        self.assertEqual(len(attempts), 3)
        popen.assert_called_once()
        self.assertTrue(open_browser.call_args.args[0].startswith(f"http://127.0.0.1:{settings.web_port}/"))

    def test_source_startup_reuses_the_workbench_another_launcher_just_started(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(launch, "PROJECT", Path(folder)), \
                patch.object(launch.os, "chdir"):
            profile, settings = self._fresh_profile(folder)
            real_acquire = launch.acquire_lock
            # The port looks free at first; the instance that then takes the lock answers the next probe.
            with patch.object(launch, "acquire_lock", side_effect=real_acquire), \
                    patch.object(launch, "probe", side_effect=["free", "ready"]), \
                    patch.object(launch.subprocess, "Popen") as popen, \
                    patch.object(launch.webbrowser, "open", return_value=True) as open_browser:
                held = real_acquire(profile / "service.lock")
                try:
                    launch.open_workbench(profile)
                finally:
                    held.close()

        popen.assert_not_called()
        self.assertTrue(open_browser.call_args.args[0].startswith(f"http://127.0.0.1:{settings.web_port}/"))

    def test_source_startup_moves_a_profile_to_a_free_port(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(launch, "PROJECT", Path(folder)), \
                patch.object(launch.os, "chdir"):
            profile, settings = self._fresh_profile(folder)
            process = Mock()
            process.poll.return_value = None
            with patch.object(launch, "probe", side_effect=["occupied", "free", "ready"]), \
                    patch.object(launch, "_free_port", return_value=settings.web_port + 1), \
                    patch.object(launch.subprocess, "Popen", return_value=process), \
                    patch.object(launch.time, "sleep"), \
                    patch.object(launch.webbrowser, "open", return_value=True):
                launch.open_workbench(profile)

            self.assertIn(f"NOTICEHUB_WEB_PORT={settings.web_port + 1}",
                          (profile / ".env").read_text(encoding="utf-8"))

    def test_windows_source_startup_uses_hidden_process_creation(self):
        """Windows 源码入口要传 CREATE_NO_WINDOW，双击启动后不应留下黑色控制台。"""
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder) / "profile"
            profile.mkdir()
            path_type = type(profile)
            env_file = launch.profile_env(profile)
            settings = launch.Settings.from_env(env_file=env_file)
            process = Mock()
            process.poll.return_value = None
            service_lock = Mock()
            with patch.object(launch, "PROJECT", Path(folder)), \
                    patch.object(launch, "Path", path_type), \
                    patch.object(launch.os, "name", "nt"), \
                    patch.dict(os.environ, {"LOCALAPPDATA": folder + "/LocalAppData", "USERPROFILE": folder}), \
                    patch.object(launch.os, "chdir"), \
                    patch.object(launch, "profile_env", return_value=env_file), \
                    patch.object(launch.Settings, "from_env", return_value=settings), \
                    patch.object(launch, "acquire_lock", return_value=service_lock), \
                    patch.object(launch.subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True), \
                    patch.object(launch, "probe", side_effect=["free", "ready"]), \
                    patch.object(launch.subprocess, "Popen", return_value=process) as popen, \
                    patch.object(launch.webbrowser, "open", return_value=True):
                launch.open_workbench(profile)

        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x08000000)

    def test_second_launch_keeps_user_configuration(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder)
            with patch.object(launch, "PROJECT", profile / "new checkout"):
                env = launch.profile_env(profile)
            values = parse_env_file(env)
            self.assertEqual(values["NOTICEHUB_DATA_DIR"], str(profile / "messages"))
            self.assertEqual(values["NOTICEHUB_WEB_HOST"], "127.0.0.1")
            self.assertTrue(values["NOTICEHUB_WEB_TOKEN"])
            env.write_text("NOTICEHUB_GROUPS=my-selected-group")
            self.assertEqual(launch.profile_env(profile).read_text(), "NOTICEHUB_GROUPS=my-selected-group")

    def test_profile_identity_changes_when_switching_message_databases(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            settings = SimpleNamespace(env_file=root / ".env", data_dir=root / "one")
            first = launch.instance_key(root, settings)
            self.assertEqual(first, launch.instance_key(root, settings))
            settings.data_dir = root / "two"
            self.assertNotEqual(first, launch.instance_key(root, settings))

    def test_missing_configuration_with_storage_binding_is_an_error(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder)
            (profile / "storage-profile.json").write_text("{}")
            with self.assertRaisesRegex(RuntimeError, "恢复"):
                launch.profile_env(profile)
            self.assertFalse((profile / ".env").exists())

    def test_retry_after_failure_is_single_flight_and_checks_identity(self):
        entered, release = threading.Event(), threading.Event()
        def prepare():
            entered.set()
            self.assertTrue(release.wait(5))
        action = Mock(side_effect=[RuntimeError("offline"), prepare])
        def run():
            result = action()
            if callable(result):
                result()
        identity = Mock(return_value=True)
        host = ManagedExecutionHost("http://127.0.0.1:1234", "secret", run, identity)
        host.connect()
        host.worker.join(5)
        self.assertEqual(host.startup_status(), "failed")
        self.assertFalse(host.configured)
        self.assertEqual(host.request("/api/tickets")[0], 503)
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda _: host.connect(), range(4)))
        self.assertTrue(entered.wait(2))
        self.assertEqual(host.startup_status(), "starting")
        self.assertEqual(action.call_count, 2)
        release.set()
        host.worker.join(5)
        self.assertEqual(host.startup_status(), "ready")
        identity.return_value = False
        self.assertEqual(host.startup_status(), "failed")
        self.assertFalse(host.configured)
        identity.return_value = True
        self.assertEqual(host.startup_status(), "ready")
        self.assertTrue(host.configured)
        self.assertEqual(action.call_count, 2)

    def test_initial_ready_skips_starting_window_on_connect(self):
        prepare = Mock()
        identity = Mock(return_value=True)
        host = ManagedExecutionHost("http://127.0.0.1:1234", "secret", prepare, identity, initial_ready=True)
        self.assertTrue(host.configured)
        self.assertEqual(host.startup_status(), "ready")
        host.connect()
        self.assertIsNone(host.worker)
        prepare.assert_not_called()

    def test_startup_workbench_refresh_and_collapsed_group_note_rules(self):
        static_root = Path(__file__).resolve().parents[1] / "noticehub/web/web_static"
        page = (static_root / "page.html").read_text(encoding="utf-8")
        workbench = (static_root / "js/workbench.js").read_text(encoding="utf-8")
        studio_css = (static_root / "studio/studio.css").read_text(encoding="utf-8")
        self.assertIn(
            "if (window.superdotWorkbench) window.superdotWorkbench.refresh().catch(function () {});",
            page,
        )
        self.assertIn(
            "if (tab === 'tasks' && oldTab !== 'tasks' && window.superdotWorkbench) window.superdotWorkbench.refresh().catch(function () {});",
            page,
        )
        self.assertIn("if (tab === 'settings' && oldTab !== 'settings') { loadSettings(); ensureQqSetup(); }", page)
        self.assertIn("scheduleStartupRetry();", workbench)
        self.assertIn(
            "html[data-studio=magnets] #tab-settings:not(.mag-searching) .settings-group:has(.mag-folder-button):not(.mag-expanded)>:is(.settings-group-body,.settings-group-note){display:none}",
            studio_css,
        )
        self.assertNotIn("overscroll-behavior:contain", studio_css)
        self.assertIn(
            "html[data-studio=magnets] #tab-settings .mag-subscription .cx-courses{max-height:none;overflow:visible}",
            studio_css,
        )
