from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import threading
import time
import unittest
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
