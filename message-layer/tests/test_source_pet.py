from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from noticehub.storage.sqlite.store import Store
from noticehub.web.desktop_pet import DesktopPet


class SourcePetStartupTest(TestCase):
    def test_electron_download_retries_the_other_source_in_configured_order(self):
        import os
        import sys
        from subprocess import CalledProcessError
        from types import SimpleNamespace
        from noticehub.web.source_pet import prepare_pet

        binary = Path("electron.exe" if sys.platform == "win32" else "Electron.app/Contents/MacOS/Electron")
        sources = (
            "https://github.com/electron/electron/releases/download/",
            "https://cdn.npmmirror.com/binaries/electron/",
        )
        cases = (("", None, sources), ("cn", None, sources[::-1]), ("", "cn", sources[::-1]),
                 ("cn", "default", sources))
        for mirror, persisted, expected in cases:
            with self.subTest(mirror=mirror), TemporaryDirectory() as temp, patch.dict("os.environ", {
                "SUPERDOT_DOWNLOAD_MIRROR": mirror,
            }, clear=False), patch.dict("sys.modules", {
                "node_runtime": SimpleNamespace(prepare_node_only=lambda _: "node"),
            }):
                profile = Path(temp)
                if persisted:
                    (profile / "source-download-mirror").write_text(persisted + "\n", encoding="ascii")
                entry = profile / "desktop-pet/node_modules/dsh-pet/lib/standalone.js"
                entry.parent.mkdir(parents=True)
                entry.write_text("existing pet")
                attempts = []

                def download(cmd, *, env, **kwargs):
                    attempts.append(env["DSH_PET_ELECTRON_MIRROR"])
                    self.assertEqual(Path(cmd[1]), entry.parents[1] / "scripts/ensure-electron.mjs")
                    if len(attempts) == 1:
                        raise CalledProcessError(1, cmd)
                    staged = Path(env["DSH_HOME"]) / "electron" / binary
                    staged.parent.mkdir(parents=True, exist_ok=True)
                    staged.write_bytes(b"binary")

                with patch("subprocess.run", side_effect=download):
                    prepare_pet(profile, profile / "desktop-pet/runtime", entry)

                self.assertEqual(attempts, list(expected))
                self.assertEqual((profile / "desktop-pet/runtime/electron" / binary).read_bytes(), b"binary")

    def test_restart_restores_explicit_local_launch_and_quit_opts_out(self):
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            "SUPERDOT_SOURCE_LAUNCHER": "1", "SUPERDOT_LAUNCHER_HOME": directory,
        }):
            store = Store(Path(directory) / "db.sqlite3")

            def run_startup():
                pet = DesktopPet(store, None, 8000, "")
                with patch.object(pet, "launch") as launch, patch.object(pet, "_loop"):
                    pet.start()
                    pet.thread.join(2)
                return launch.call_count

            self.assertEqual(run_startup(), 0)
            first = DesktopPet(store, None, 8000, "")
            with patch.object(first, "_connect"), patch.object(first, "_ready"):
                first.launch()
            self.assertEqual(run_startup(), 1)
            with patch.object(first, "_ready"), patch.object(first, "_call"), patch.object(first, "_launch_agent", return_value=None):
                first.quit()
            self.assertEqual(run_startup(), 0)

    def test_missing_component_failure_keeps_next_start_opted_out(self):
        from subprocess import CalledProcessError
        from types import SimpleNamespace
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            "SUPERDOT_SOURCE_LAUNCHER": "1", "SUPERDOT_LAUNCHER_HOME": directory,
            "SUPERDOT_NPM_CLI": "npm-cli.js",
        }), patch.dict("sys.modules", {"node_runtime": SimpleNamespace(prepare_node_only=lambda _: "node")}), \
                patch("subprocess.run", side_effect=CalledProcessError(1, ["npm"])):
            store = Store(Path(directory) / "db.sqlite3")
            pet = DesktopPet(store, None, 8000, "")
            with patch.object(pet, "_launch_agent", return_value=None):
                with self.assertRaisesRegex(OSError, "启动桌宠"):
                    pet.launch()
            self.assertNotEqual(store.meta_get("desktop_pet_autostart"), "1")
            self.assertFalse(pet.status()["connected"])

    def test_existing_pet_retries_interrupted_electron_install(self):
        import sys
        from types import SimpleNamespace
        from subprocess import CalledProcessError
        from noticehub.web.source_pet import prepare_pet

        binary = Path("electron.exe" if sys.platform == "win32" else "Electron.app/Contents/MacOS/Electron")
        with TemporaryDirectory() as temp, patch.dict("sys.modules", {
            "node_runtime": SimpleNamespace(prepare_node_only=lambda _: "node"),
        }):
            profile = Path(temp)
            entry = profile / "desktop-pet/node_modules/dsh-pet/lib/standalone.js"
            entry.parent.mkdir(parents=True)
            entry.write_text("existing pet")
            home = profile / "desktop-pet/runtime"
            partial = home / "electron/partial.zip"
            partial.parent.mkdir(parents=True)
            partial.touch()
            with patch("subprocess.run", side_effect=CalledProcessError(1, ["node"])):
                with self.assertRaisesRegex(OSError, "启动桌宠"):
                    prepare_pet(profile, home, entry)
            self.assertTrue(partial.exists())
            def download(cmd, *, env, **kwargs):
                self.assertEqual(Path(cmd[1]), entry.parents[1] / "scripts/ensure-electron.mjs")
                staged = Path(env["DSH_HOME"]) / "electron" / binary
                staged.parent.mkdir(parents=True, exist_ok=True)
                staged.write_bytes(b"binary")
            with patch("subprocess.run", side_effect=download) as run:
                for _ in range(2):
                    self.assertEqual(prepare_pet(profile, home, entry), ["node", str(entry)])
                self.assertEqual(run.call_count, 1)
            self.assertEqual((home / "electron" / binary).read_bytes(), b"binary")
            self.assertFalse(partial.exists())

    def test_acknowledged_quit_keeps_autostart_if_host_still_running(self):
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            "SUPERDOT_SOURCE_LAUNCHER": "1", "SUPERDOT_LAUNCHER_HOME": directory,
        }):
            store = Store(Path(directory) / "db.sqlite3")
            store.meta_set("desktop_pet_autostart", "1")
            pet = DesktopPet(store, None, 8000, "")
            pet.connected = True
            with patch.object(pet, "_ready"), patch.object(pet, "_call"), \
                    patch.object(pet, "_launch_agent", return_value=None), \
                    patch.object(pet.client, "request", return_value=(200, {"name": "dsh-pet-standalone"})), \
                    patch("time.monotonic", side_effect=[1, 20]):
                with self.assertRaisesRegex(OSError, "退出"):
                    pet.quit()
            self.assertTrue(pet.status()["connected"])
            self.assertEqual(store.meta_get("desktop_pet_autostart"), "1")
