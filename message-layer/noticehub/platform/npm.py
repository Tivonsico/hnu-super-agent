"""Install the source launcher's locked JavaScript dependencies."""

import os
import subprocess
from pathlib import Path


def install_locked_dependencies(npm: list[str], cwd: Path) -> None:
    install = [*npm, "ci", "--no-audit", "--no-fund"]
    mirror = [*install, "--registry", "https://registry.npmmirror.com", "--replace-registry-host", "npmjs"]
    if os.environ.get("SUPERDOT_DOWNLOAD_MIRROR") == "cn":
        first, fallback = mirror, install
    else:
        first, fallback = install, mirror
    if subprocess.run(first, cwd=cwd).returncode:
        subprocess.run(fallback, cwd=cwd, check=True)
