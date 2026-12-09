"""Provision the Node distribution and CLI matched to the repository's DSH plugins."""
from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import zipfile
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

VERSION = "24.21.0"
# https://nodejs.org/dist/v24.21.0/SHASUMS256.txt
SHA256 = {
    ("darwin", "arm64"): "bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057",
    ("darwin", "x64"): "1462cb3b3046b815cf8ea436d3da450ec1a9f11dac7e5a46b0ada5305d7e8097",
    ("win", "arm64"): "8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921",
    ("win", "x64"): "158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541",
}
NODE_DOWNLOADS = ("https://nodejs.org/dist", "https://cdn.npmmirror.com/binaries/node")
INSTALL_LOCK = threading.Lock()
DSH = Path(__file__).with_name("dsh")


def _npm(node: Path) -> Path:
    modules = node.parent / "node_modules" if os.name == "nt" else node.parent.parent / "lib/node_modules"
    return modules / "npm/bin/npm-cli.js"


def _ready(node: Path) -> bool:
    if not node.is_file() or not _npm(node).is_file():
        return False
    try:
        result = subprocess.run([str(node), "--version"], capture_output=True, text=True, timeout=10)
        return result.returncode == 0 and result.stdout.strip() == "v" + VERSION
    except (OSError, subprocess.TimeoutExpired):
        return False


def _download_node(profile: Path) -> Path:
    arch = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(arch, arch)
    system = "win" if sys.platform == "win32" else sys.platform
    digest = SHA256.get((system, arch))
    if digest is None:
        raise RuntimeError(f"暂不支持此系统的 Node 环境：{system} {arch}")
    stem = f"node-v{VERSION}-{system}-{arch}"
    filename = stem + (".zip" if system == "win" else ".tar.gz")
    cache = profile / "tools"
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / stem
    binary = Path("node.exe" if system == "win" else "bin/node")
    if _ready(target / binary):
        return target / binary
    with tempfile.TemporaryDirectory(dir=cache) as name:
        stage = Path(name)
        archive = stage / filename
        failures = []
        for base in NODE_DOWNLOADS:
            try:
                with urlopen(f"{base}/v{VERSION}/{filename}", timeout=20) as source, archive.open("wb") as output:
                    shutil.copyfileobj(source, output)
            except (URLError, TimeoutError, ConnectionError) as exc:
                failures.append(f"{base}：{exc}")
                continue
            with archive.open("rb") as source:
                if hashlib.file_digest(source, "sha256").hexdigest() == digest:
                    break
            failures.append(f"{base}：SHA-256 校验失败")
        else:
            raise RuntimeError("Node 下载失败，请检查网络后重新启动 SuperDot。\n" + "\n".join(failures))
        if system == "win":
            with zipfile.ZipFile(archive) as package:
                package.extractall(stage)
        else:
            with tarfile.open(archive) as package:
                package.extractall(stage, filter="data")
        if not _ready(stage / stem / binary):
            raise RuntimeError("Node 无法在此电脑启动，请检查系统版本后重试。")
        if target.exists():
            shutil.rmtree(target)
        (stage / stem).rename(target)
    return target / binary


def prepare_node_only(profile: Path) -> Path:
    """Publish Node/npm to the service environment only after a successful install."""
    with INSTALL_LOCK:
        existing = shutil.which("node")
        node = Path(existing).resolve() if existing else None
        if node is None or not _ready(node):
            node = _download_node(profile)
        entries = os.environ.get("PATH", "").split(os.pathsep)
        os.environ["PATH"] = os.pathsep.join([str(node.parent), *(e for e in entries if e != str(node.parent))])
        os.environ["SUPERDOT_NPM_CLI"] = str(_npm(node))
        return node


def prepare_node(profile: Path) -> None:
    node = prepare_node_only(profile)
    if os.environ.get("SUPERDOT_DSH_BIN"):
        return
    lockfile = DSH / "package-lock.json"
    digest = hashlib.sha256(lockfile.read_bytes()).hexdigest()
    cache = profile / "tools"
    cli = Path("node_modules/@deepseek-ai/dsh/lib/bin.js")
    target = cache / ("harness-" + digest[:16])
    with INSTALL_LOCK:
        if not (target / cli).is_file():
            cache.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=cache) as name:
                staged = Path(name) / "harness"
                staged.mkdir()
                shutil.copy2(lockfile, staged)
                shutil.copy2(DSH / "package.json", staged)
                install = [str(node), str(_npm(node)), "ci", "--no-audit", "--no-fund"]
                if subprocess.run(install, cwd=staged).returncode:
                    subprocess.run([*install, "--registry", "https://registry.npmmirror.com",
                                    "--replace-registry-host", "npmjs"], cwd=staged, check=True)
                subprocess.run([str(node), str(staged / cli), "--version"], check=True)
                if target.exists():
                    shutil.rmtree(target)
                staged.rename(target)
        os.environ["SUPERDOT_DSH_JS"] = str(target / cli)
