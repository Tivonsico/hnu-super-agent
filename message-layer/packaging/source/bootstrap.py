"""Prepare a reusable Python environment before starting the source checkout."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import subprocess
import sys
import sysconfig
import time


def lock(handle):
    if os.name == "nt":
        import msvcrt
        while True:
            try:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                return
            except OSError as exc:
                if exc.errno not in (13, 11, 36):
                    raise
                time.sleep(0.25)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX)


def main():
    uv = sys.argv[1]
    source = Path(__file__).resolve().parent
    requirements = source.parents[1] / "requirements.txt"
    runtime = Path(os.environ["SUPERDOT_LAUNCHER_HOME"]) / "source-runtime"
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity = f"{sys.implementation.cache_tag}-{sysconfig.get_platform()}".encode()
    digest = hashlib.sha256(identity + requirements.read_bytes()).hexdigest()[:20]
    venv = runtime / ("venv-" + digest)
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    ready = venv / ".ready"
    with (runtime / "install.lock").open("a+b") as handle:
        lock(handle)
        if not (ready.exists() and python.is_file()):
            print("正在准备 SuperDot 的 Python 环境，首次启动需要联网。", file=sys.stderr, flush=True)
            subprocess.run([uv, "venv", "--clear", "--python", sys.executable, venv], check=True)
            install = [uv, "pip", "install", "--python", python, "-r", requirements]
            mirror = [*install, "--default-index", "https://pypi.tuna.tsinghua.edu.cn/simple/"]
            if os.environ.get("SUPERDOT_DOWNLOAD_MIRROR") == "cn":
                first, fallback = mirror, install
                retry_message = "清华镜像安装未完成，改用默认源重试。"
            else:
                first, fallback = install, mirror
                retry_message = "默认源安装未完成，改用清华镜像重试。"
            if subprocess.run(first).returncode:
                print(retry_message, file=sys.stderr, flush=True)
                subprocess.run(fallback, check=True)
            ready.touch()
    return subprocess.call([python, source / "launch.py"])


if __name__ == "__main__":
    sys.exit(main())
