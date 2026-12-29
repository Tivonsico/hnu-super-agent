import datetime as dt
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from noticehub.bootstrap import settings as settings_loader
from noticehub.platform.config import Settings
from noticehub.receivers.qq import napcat_admin
from noticehub.runtime.channel_health import KEY
from noticehub.runtime.service import DigestService


class WindowsQQRecoveryTests(TestCase):
    def test_source_launcher_defaults_to_framework_and_keeps_shell_as_opt_in(self):
        with patch.object(settings_loader.sys, "platform", "win32"):
            source = {"SUPERDOT_SOURCE_LAUNCHER": "1", "NOTICEHUB_ONEBOT_ENABLED": "1"}
            settings = Settings.from_env(source)
            self.assertFalse(settings.windows_napcat_managed)
            self.assertEqual(settings.napcat_mode, "framework")
            self.assertTrue(settings.onebot_enabled)
            fallback = Settings.from_env({**source, "NOTICEHUB_WINDOWS_QQ_BACKEND": "shell"})
            self.assertEqual(fallback.napcat_mode, "shell")
            self.assertTrue(fallback.windows_napcat_managed)

    def test_private_runtime_survives_desktop_install_update(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            desktop = root / "qq"
            (desktop / "versions").mkdir(parents=True)
            qq = desktop / "QQ.exe"
            qq.write_bytes(b"version-one")
            data = root / "data"
            data.mkdir()
            independent = napcat_admin._private_qq_runtime(qq, data)
            qq.write_bytes(b"version-two")
            self.assertEqual(napcat_admin._private_qq_runtime(qq, data), independent)
            self.assertEqual(independent.read_bytes(), b"version-one")

    def test_recovery_only_starts_managed_engine_and_waits_between_retries(self):
        with TemporaryDirectory() as temp:
            data = Path(temp)
            settings = Settings.from_env({"NOTICEHUB_DATA_DIR": str(data)})
            settings.windows_napcat_managed = True
            settings.group_whitelist = ("42",)
            service = DigestService(settings)
            service.store.meta_set(KEY, json.dumps({"qq": {"id": "offline"}}))
            stamp = dt.datetime(2026, 12, 8, tzinfo=dt.timezone.utc)
            with patch.object(napcat_admin, "detect_boot", return_value={"boot_exe": str(data / "other.exe")}) as boot, \
                 patch.object(napcat_admin, "launch", return_value={"ok": True}) as launch:
                service._recover_windows_napcat(stamp)
                launch.assert_not_called()
                boot.return_value = {"boot_exe": str(data / "napcat" / "NapCatWinBootMain.exe")}
                service._recover_windows_napcat(stamp)
                service._recover_windows_napcat(stamp + dt.timedelta(seconds=30))
                launch.assert_called_once_with(settings)
