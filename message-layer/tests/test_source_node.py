import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packaging/source"))
import node_runtime


class ManagedNodeTest(unittest.TestCase):
    def test_corrupt_download_is_rejected_before_installing_or_changing_path(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ), \
             patch("node_runtime.sys.platform", "darwin"), patch("node_runtime.platform.machine", return_value="arm64"), \
             patch("node_runtime.urlopen", side_effect=lambda *a, **kw: io.BytesIO(b"incomplete")), \
             patch("node_runtime.shutil.which", return_value=None):
            previous_path = os.environ["PATH"]
            with self.assertRaisesRegex(RuntimeError, "校验"):
                node_runtime.prepare_node_only(Path(directory))
            self.assertEqual(previous_path, os.environ["PATH"])
            self.assertFalse(any(Path(directory).rglob("node.exe")))
            self.assertFalse(any(Path(directory).rglob("node")))

    def test_second_start_uses_the_installed_version_without_network(self):
        import hashlib

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            profile = Path(directory)
            os.environ.pop("SUPERDOT_DSH_BIN", None)
            lock = node_runtime.DSH / "package-lock.json"
            harness = profile / "tools" / ("harness-" + hashlib.sha256(lock.read_bytes()).hexdigest()[:16])
            cli = harness / "node_modules/@deepseek-ai/dsh/lib/bin.js"
            cli.parent.mkdir(parents=True)
            cli.write_text("", encoding="utf-8")
            with patch("node_runtime._ready", return_value=True), \
                 patch("node_runtime.shutil.which", return_value=str(profile / "node")), \
                 patch("node_runtime.urlopen", side_effect=AssertionError("不应重新下载")), \
                 patch("node_runtime.subprocess.run", side_effect=AssertionError("不应重新安装")):
                node_runtime.prepare_node(profile)
            self.assertEqual(Path(os.environ["SUPERDOT_DSH_JS"]), cli)
