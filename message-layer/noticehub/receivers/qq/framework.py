from __future__ import annotations

import json
import os
import sys
import stat
import subprocess
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit


CONNECTION_HELP = "无法连接 Framework。请确认桌面 QQ 已打开，并在「设置 → QQ 接入」中检查端口和连接令牌。"


class PortUnavailable(ConnectionError):
    pass


class DesktopRepairRequired(PortUnavailable):
    pass


def desktop_restart_launcher() -> Path | None:
    """Resolve the recovery command provisioned by the local macOS installation."""
    if sys.platform != "darwin":
        return None
    profile = Path(os.environ.get("SUPERDOT_LAUNCHER_HOME") or Path.home() / "Library/Application Support/SuperDot")
    launcher = profile / "tools" / "Restart-NapCat.command"
    try:
        info = launcher.lstat()
    except OSError:
        return None
    if (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o022 and os.access(launcher, os.X_OK)):
        return launcher
    return None


def open_desktop_restart(launcher: Path) -> None:
    subprocess.run(["/usr/bin/open", "-a", "Terminal", str(launcher)],
                   check=True, timeout=5, capture_output=True)


def desktop_repair_required(url: str) -> bool:
    if sys.platform != "darwin" or urlsplit(url).hostname not in {"127.0.0.1", "localhost", "::1"}:
        return False
    resources = Path("/Applications/QQ.app/Contents/Resources/app")
    try:
        package = json.loads((resources / "package.json").read_text(encoding="utf-8"))
        main = package.get("main")
        if main not in {"./application.asar/app_launcher/index.js",
                        "./application/app_launcher/index.js", "./app_launcher/index.js", "./loadNapCat.js"}:
            return False
        missing_entry = main != "./loadNapCat.js" or not (resources / "loadNapCat.js").is_file()
        port = urlsplit(url).port
        return missing_entry and any(urlsplit(local).port == port for local, _ in local_connections())
    except (OSError, ValueError, AttributeError, TypeError):
        return False


def request_error(error: Exception) -> str:
    if isinstance(error, PortUnavailable):
        return str(error)
    if isinstance(error, HTTPError):
        if error.code in {401, 403}:
            return "Framework 拒绝了连接。请在「设置 → QQ 接入」中检查连接令牌。"
        if error.code in {404, 405, 501}:
            return "Framework 当前未提供所需的接口。请确认连接的是 Framework 的 OneBot HTTP 服务。"
    elif isinstance(error, OSError):
        return CONNECTION_HELP
    return "Framework 未能完成请求。请在「设置 → QQ 接入」中检查连接后重试。"


def local_connections() -> list[tuple[str, str]]:
    roots: list[Path] = []
    custom = os.environ.get("NOTICEHUB_FRAMEWORK_CONFIG_DIR")
    if custom:
        roots.append(Path(custom).expanduser())
    if sys.platform == "win32":
        # Reuse the managed NapCat discovery so Framework mode follows the same
        # Windows install locations without guessing one QQ directory.
        from noticehub.receivers.qq import napcat_admin

        roots.extend(item.root / "config" for item in napcat_admin.find_roots())
    else:
        roots.append(Path.home() / "Library/Containers/com.tencent.qq/Data/Library/Application Support/QQ/NapCat/config")
    connections: list[tuple[str, str]] = []
    seen_roots: set[str] = set()
    for root in roots:
        key = os.path.normcase(str(root))
        if key in seen_roots:
            continue
        seen_roots.add(key)
        try:
            files = sorted(root.glob("onebot11*.json"))
        except OSError:
            files = []
        for file in files:
            try:
                network = json.loads(file.read_text(encoding="utf-8-sig"))["network"]
                servers = network.get("httpServers", [])
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
            for server in servers if isinstance(servers, list) else ():
                if not isinstance(server, dict) or server.get("enable") is not True:
                    continue
                if server.get("host") not in {"127.0.0.1", "localhost", "0.0.0.0", "::", "::1", "", None}:
                    continue
                port = server.get("port")
                token = server.get("token", "")
                if type(port) is not int or not 1 <= port <= 65535 or not isinstance(token, str):
                    continue
                host = "[::1]" if server.get("host") == "::1" else "127.0.0.1"
                connection = (f"http://{host}:{port}", token)
                if connection not in connections:
                    connections.append(connection)
    return connections
