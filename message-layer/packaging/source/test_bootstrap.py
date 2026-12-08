"""Exercise environment preparation with an offline, empty requirements file."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parent


class BootstrapTests(unittest.TestCase):
    def test_launches_in_cached_environment_and_recovers_from_failed_install(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "message layer"
            scripts = root / "packaging" / "source"
            scripts.mkdir(parents=True)
            shutil.copy(SOURCE / "bootstrap.py", scripts)
            (scripts / "launch.py").write_text(
                "from pathlib import Path\nimport sys\nprint('venv:', Path(sys.prefix))\n"
            )
            requirements = root / "requirements.txt"
            requirements.write_text("nonexistent-invalid-superdot-dependency==0\n")
            uv = shutil.which("uv")
            self.assertIsNotNone(uv, "Run the launcher acceptance test with uv on PATH")
            cmd = [sys.executable, str(scripts / "bootstrap.py"), uv]
            env = dict(os.environ, UV_OFFLINE="1", SUPERDOT_LAUNCHER_HOME=str(root / "profile"))
            def run():
                return subprocess.run(cmd, env=env, capture_output=True, text=True)
            self.assertNotEqual(run().returncode, 0)
            requirements.write_text("")
            first = run()
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn(str(root / "profile"), first.stdout)
            second = run()
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(first.stdout, second.stdout)


if __name__ == "__main__":
    unittest.main()
