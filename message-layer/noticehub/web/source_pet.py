"""Install a private patched standalone pet on the first local launch request."""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from noticehub.platform.npm import install_locked_dependencies

ASSETS = Path(__file__).resolve().parents[2] / "packaging" / "desktop-pet"
ELECTRON_DOWNLOADS = (
    "https://github.com/electron/electron/releases/download/",
    "https://cdn.npmmirror.com/binaries/electron/",
)


_PATCH_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@")


def _apply_pet_patch(modules: Path, patch: Path) -> None:
    """Apply the pinned, text-only patch against the clean npm install."""
    root = modules.resolve()
    for block in patch.read_text(encoding="utf-8").split("diff --git ")[1:]:
        lines = block.splitlines(keepends=True)
        name = next(line[6:].strip() for line in lines if line.startswith("+++ b/"))
        target = (modules / name).resolve()
        if not target.is_relative_to(root / "dsh-pet") or target == root / "dsh-pet":
            raise ValueError(f"桌宠补丁路径无效：{name}")
        original = target.read_bytes().decode("utf-8").splitlines(keepends=True) if target.is_file() else []
        rewritten = []
        position = 0
        index = next(i for i, line in enumerate(lines) if line.startswith("@@ "))
        while index < len(lines):
            hunk = _PATCH_HUNK.match(lines[index])
            if not hunk:
                raise ValueError(f"桌宠补丁格式无效：{name}")
            expected = max(0, int(hunk[1]) - 1)
            index += 1
            before, after = [], []
            while index < len(lines) and not lines[index].startswith("@@ "):
                marker, content = (" ", "\n") if lines[index] == "\n" else (lines[index][0], lines[index][1:])
                if marker not in {" ", "-", "+"}:
                    raise ValueError(f"桌宠补丁格式无效：{name}")
                if marker != "+":
                    before.append(content)
                if marker != "-":
                    after.append(content)
                index += 1
            start = expected
            if start < position or original[start:start + len(before)] != before:
                matches = [offset for offset in range(position, len(original) - len(before) + 1)
                           if original[offset:offset + len(before)] == before]
                if len(matches) != 1:
                    raise ValueError(f"桌宠版本与补丁不匹配：{name}:{expected + 1}")
                start = matches[0]
            rewritten.extend(original[position:start])
            rewritten.extend(after)
            position = start + len(before)
        rewritten.extend(original[position:])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes("".join(rewritten).encode("utf-8"))


def _mirror_first(profile: Path) -> bool:
    try:
        saved = (profile / "source-download-mirror").read_text(encoding="ascii").strip()
    except OSError:
        return os.environ.get("SUPERDOT_DOWNLOAD_MIRROR") == "cn"
    return saved == "cn"


def _pet_package(profile: Path, node: str) -> Path:
    # Include the lock and bridge patch in the directory name so upgrades never
    # replace a running pet's files. Publish the entire installation in one rename.
    patch = ASSETS / "dsh-pet-0.4.9.patch"
    revision = hashlib.sha256(patch.read_bytes() + (ASSETS / "package-lock.json").read_bytes()
                              + (ASSETS / "build.cjs").read_bytes())
    directory = profile / "desktop-pet" / revision.hexdigest()[:16]
    package = Path("node_modules/dsh-pet")
    if (directory / package / "lib/standalone.js").is_file():
        return directory / package
    directory.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory.parent) as temp:
        stage = Path(temp) / "build"
        stage.mkdir()
        for filename in ("package.json", "package-lock.json"):
            shutil.copyfile(ASSETS / filename, stage / filename)
        install_locked_dependencies([node, os.environ["SUPERDOT_NPM_CLI"]], stage,
                                    extra_args=("--ignore-scripts", "--legacy-peer-deps"),
                                    mirror_first=_mirror_first(profile), timeout=600)
        _apply_pet_patch(stage / "node_modules", patch)
        subprocess.run([node, str(ASSETS / "build.cjs"), str(stage / package)],
                       cwd=stage, check=True, timeout=120)
        stage.rename(directory)
    return directory / package


def _install_electron(node: str, package: Path, home: Path, destination: Path, exe: Path,
                      *, mirror_first: bool) -> None:
    home.mkdir(parents=True, exist_ok=True)
    sources = ELECTRON_DOWNLOADS[::-1] if mirror_first else ELECTRON_DOWNLOADS
    failures = []
    for source in sources:
        with tempfile.TemporaryDirectory(dir=home) as temp:
            env = {
                **os.environ,
                "DSH_HOME": temp,
                "DSH_PET_ELECTRON_MIRROR": source,
            }
            try:
                subprocess.run([node, str(package / "scripts/ensure-electron.mjs")], check=True,
                               timeout=600, env=env)
            except (OSError, subprocess.SubprocessError) as error:
                failures.append(error)
                continue
            electron = Path(temp) / "electron"
            binary = electron / exe
            if not binary.is_file() or not binary.stat().st_size:
                failures.append(OSError(f"{source} 未生成完整的 Electron 程序"))
                continue
            previous = Path(temp) / "incomplete"
            if destination.exists():
                destination.rename(previous)
            try:
                electron.rename(destination)
            except OSError:
                if previous.exists():
                    previous.rename(destination)
                raise
            return
    raise OSError("Electron 下载失败：GitHub 和国内镜像均未能安装桌宠组件。") from failures[-1]


def prepare_pet(profile: Path, home: Path, existing_entry: Path) -> list[str]:
    # The caller holds the same launch lock used for process creation.
    from node_runtime import prepare_node_only

    try:
        node = str(prepare_node_only(profile))
        package = existing_entry.parents[1] if existing_entry.is_file() else _pet_package(profile, node)
        exe = Path("electron.exe" if sys.platform == "win32" else "Electron.app/Contents/MacOS/Electron")
        destination = home / "electron"
        installed = destination / exe
        if not installed.is_file() or not installed.stat().st_size:
            # Keep an interrupted installation intact until a verified replacement is ready.
            _install_electron(node, package, home, destination, exe,
                              mirror_first=_mirror_first(profile))
        return [node, str(package / "lib/standalone.js")]
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        raise OSError("桌宠组件准备失败。请检查网络和磁盘空间，再点「启动桌宠」。") from error
