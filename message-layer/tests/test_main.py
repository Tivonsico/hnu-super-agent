"""SuperDot 命令行入口与诊断包测试。"""

from __future__ import annotations

import shutil
import hashlib
import socket
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import main as cli
from noticehub.execution import runtime
from noticehub.bootstrap.cli import _storage_binding
from noticehub.platform.config import Settings


class StorageBindingTest(unittest.TestCase):
    def test_relaunch_refuses_missing_or_replaced_database(self) -> None:
        import json
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = Settings(data_dir=root)
            binding_path, binding = _storage_binding(settings, root)
            binding_path.write_text(json.dumps(binding))
            database = root / "digest.sqlite3"
            from noticehub.storage.sqlite.store import Store
            Store(database)
            self.assertEqual(_storage_binding(settings, root)[1], binding)
            with self.assertRaisesRegex(RuntimeError, "确认是否迁移"):
                _storage_binding(Settings(data_dir=root / "other"), root)
            database.unlink()
            with self.assertRaisesRegex(RuntimeError, "找不到上次使用"):
                _storage_binding(settings, root)


class ExecutionRuntimeTest(unittest.TestCase):
    def test_startup_rejects_a_host_running_with_the_legacy_config_identity(self) -> None:
        with tempfile.TemporaryDirectory() as directory, socket.socket() as listener:
            root = Path(directory).resolve()
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            message_url = "http://127.0.0.1:8766"
            legacy = {
                "id": hashlib.sha256(str(root).encode()).hexdigest(),
                "messageServiceUrl": message_url,
            }
            with mock.patch.object(runtime, "_identity", side_effect=lambda _, expected: expected == legacy):
                with self.assertRaisesRegex(RuntimeError, "旧配置.*重启"):
                    runtime.ensure_execution_runtime(root, message_url=message_url, port=port,
                                                     model_env_file=root / ".env")

    def test_startup_reuses_a_host_with_the_same_model_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            model_file = root / ".env"
            message_url = "http://127.0.0.1:8766"
            with mock.patch.object(runtime, "_identity", return_value=True) as identity, \
                 mock.patch.object(runtime, "_prepare") as prepare:
                runtime.ensure_execution_runtime(root, message_url=message_url, model_env_file=model_file)
                first = identity.call_args.args[1]
                runtime.ensure_execution_runtime(root, message_url=message_url, model_env_file=model_file)
                self.assertEqual(identity.call_args.args[1], first)
                runtime.ensure_execution_runtime(root, message_url=message_url, model_env_file=root / "another.env")
                self.assertNotEqual(identity.call_args.args[1], first)
                prepare.assert_not_called()


class ProductCommandsTest(unittest.TestCase):
    def test_the_cli_lists_the_superdot_operations(self) -> None:
        help_text = cli.build_parser().format_help()
        self.assertIn("{run,tick,stats,doctor,send-test,attach-test}", help_text)
        self.assertNotIn("import-existing", help_text)


class DoctorBundleCliTest(unittest.TestCase):
    def test_plain_doctor_does_not_bundle(self) -> None:
        args = cli.build_parser().parse_args(["doctor"])
        self.assertIsNone(args.bundle)
        self.assertIs(cli.build_parser().parse_args(["doctor", "--bundle"]).bundle, "")

    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="nh-main-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        (self.root / "data").mkdir()
        (self.root / "logs").mkdir()
        self.env_file = self.root / ".env"
        self.env_file.write_text(
            f"QQ_DIGEST_DATA_DIR={self.root / 'data'}\n"
            f"QQ_DIGEST_LOG_DIR={self.root / 'logs'}\n"
            "QQ_BOT_SECRET=supersecretvalue\n",
            encoding="utf-8",
        )

    def test_doctor_bundle_writes_zip_and_prints_absolute_path(self) -> None:
        out = self.root / "out"
        # 不碰真实进程/端口：托管探测在测试里打桩。
        patches = (
            mock.patch("noticehub.remote.hosting.user_qq_pids", return_value=[]),
            mock.patch("noticehub.remote.hosting.user_qq_path", return_value=None),
            mock.patch("noticehub.remote.hosting._port_open", return_value=False),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

        with mock.patch("builtins.print") as printed:
            code = cli.main(["--env", str(self.env_file), "doctor", "--bundle", str(out)])

        self.assertEqual(code, 0)
        text = "\n".join(str(call.args[0]) for call in printed.call_args_list if call.args)
        bundles = list(out.glob("*.zip"))
        self.assertEqual(len(bundles), 1, text)
        self.assertIn(str(bundles[0].resolve()), text)
        with zipfile.ZipFile(bundles[0]) as archive:
            names = archive.namelist()
            self.assertIn("napcat.txt", names)
            self.assertNotIn("supersecretvalue", archive.read("env.sanitized.txt").decode("utf-8"))


if __name__ == "__main__":
    unittest.main()
