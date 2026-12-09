"""Install the source launcher's locked JavaScript dependencies."""

import os
import subprocess
from pathlib import Path


def install_locked_dependencies(
    npm: list[str], cwd: Path, *, extra_args: tuple[str, ...] = (), mirror_first: bool | None = None,
    timeout: float | None = None,
) -> None:
    install = [*npm, "ci", *extra_args, "--no-audit", "--no-fund"]
    mirror = [*install, "--registry", "https://registry.npmmirror.com", "--replace-registry-host", "npmjs"]
    prefer_mirror = os.environ.get("SUPERDOT_DOWNLOAD_MIRROR") == "cn" if mirror_first is None else mirror_first
    if prefer_mirror:
        first, fallback = mirror, install
    else:
        first, fallback = install, mirror
    try:
        result = subprocess.run(first, cwd=cwd, timeout=timeout)
    except subprocess.TimeoutExpired:
        result = None
    if result is None or result.returncode:
        subprocess.run(fallback, cwd=cwd, check=True, timeout=timeout)
