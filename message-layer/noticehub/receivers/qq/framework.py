from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit


CONNECTION_HELP = "无法连接 Framework。请确认桌面 QQ 已打开，并在「设置 → QQ 接入」中检查端口和连接令牌。"
WINDOWS_FRAMEWORK_VERSION = "v4.18.42"
WINDOWS_FRAMEWORK_URL = "https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/NapCat.Framework.zip"
WINDOWS_FRAMEWORK_SHA256 = "118d66bb4849b7fcec05a4cafc9e33ed44f9236d56661f7097aba2ab3081df2e"
_MAX_FRAMEWORK_BYTES = 500 * 1024 * 1024
_MAX_FRAMEWORK_ENTRIES = 5000


class PortUnavailable(ConnectionError):
    pass


class DesktopRepairRequired(PortUnavailable):
    pass


def _windows_managed_framework_dir() -> Path:
    launcher_home = os.environ.get("SUPERDOT_LAUNCHER_HOME", "").strip()
    if launcher_home:
        return (Path(launcher_home).expanduser() / "messages" / "napcat-framework").resolve()
    env_data = os.environ.get("NOTICEHUB_DATA_DIR", os.environ.get("QQ_DIGEST_DATA_DIR", "")).strip()
    if env_data:
        return (Path(env_data).expanduser() / "napcat-framework").resolve()
    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        return (Path(local) / "SuperDot" / "messages" / "napcat-framework").resolve()
    return (Path.home() / "SuperDot" / "messages" / "napcat-framework").resolve()


def _has_windows_framework_launcher(root: Path) -> bool:
    return (
        (root / "napimain.exe").is_file()
        and (root / "napiloader.dll").is_file()
        and (root / "nativeLoader.cjs").is_file()
    )


def _current_windows_settings():
    from noticehub.platform.config import Settings

    candidates: list[Path] = []
    explicit = os.environ.get("NOTICEHUB_ENV", "").strip()
    if explicit:
        candidates.append(Path(explicit).expanduser())
    launcher_home = os.environ.get("SUPERDOT_LAUNCHER_HOME", "").strip()
    if launcher_home:
        candidates.append(Path(launcher_home).expanduser() / ".env")
    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        candidates.append(Path(local) / "SuperDot" / ".env")
    for env_file in candidates:
        if env_file.is_file():
            return Settings.from_env(env_file=env_file)
    return Settings.from_env()


def _bundled_windows_framework_archive() -> Path | None:
    candidate = Path(__file__).resolve().parents[3] / "packaging" / "napcat" / "NapCat.Framework.zip"
    return candidate if candidate.is_file() else None


def install_windows_framework(target_dir: Path | None = None, settings=None) -> Path:
    """Extract bundled (or downloaded) NapCat.Framework.zip, verify SHA-256, and align OneBot config."""
    from noticehub.receivers.qq import napcat_admin

    target = (target_dir or _windows_managed_framework_dir()).expanduser().resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    if not _has_windows_framework_launcher(target):
        stage = Path(tempfile.mkdtemp(prefix="napcat-framework-stage-", dir=target.parent))
        archive = stage / "NapCat.Framework.zip"
        payload = (stage / "payload").resolve()
        old_dir: Path | None = None
        try:
            total = 0
            hasher = hashlib.sha256()
            bundled = _bundled_windows_framework_archive()
            if bundled is not None:
                with bundled.open("rb") as src, archive.open("wb") as out:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > _MAX_FRAMEWORK_BYTES:
                            raise RuntimeError("内置 NapCat Framework 体积超过上限，已中止。")
                        hasher.update(chunk)
                        out.write(chunk)
            else:
                with urllib.request.urlopen(WINDOWS_FRAMEWORK_URL, timeout=60) as response, archive.open("wb") as out:
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > _MAX_FRAMEWORK_BYTES:
                            raise RuntimeError("NapCat Framework 下载体积超过上限，已中止。")
                        hasher.update(chunk)
                        out.write(chunk)
            if hasher.hexdigest().lower() != WINDOWS_FRAMEWORK_SHA256:
                raise RuntimeError("NapCat Framework 安装包校验失败（SHA-256 不符），已丢弃。")
            payload.mkdir()
            with zipfile.ZipFile(archive) as zf:
                entries = zf.infolist()
                if len(entries) > _MAX_FRAMEWORK_ENTRIES:
                    raise RuntimeError("NapCat Framework 压缩包条目过多，已中止。")
                for info in entries:
                    rel = Path(info.filename.replace("\\", "/"))
                    if rel.is_absolute() or ".." in rel.parts:
                        raise RuntimeError("NapCat Framework 压缩包包含不安全路径。")
                    dest = (payload / rel).resolve()
                    if not dest.is_relative_to(payload):
                        raise RuntimeError("NapCat Framework 压缩包路径越界。")
                    if info.is_dir():
                        dest.mkdir(parents=True, exist_ok=True)
                        continue
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(info) as src, dest.open("wb") as dst:
                        shutil.copyfileobj(src, dst)
            if not _has_windows_framework_launcher(payload):
                raise RuntimeError("NapCat Framework 解压完成，但缺少 napimain.exe / napiloader.dll。")
            if target.exists():
                old_dir = target.parent / f"{target.name}-old-{time.time_ns()}"
                target.replace(old_dir)
            try:
                payload.replace(target)
            except Exception:
                if old_dir is not None and old_dir.exists() and not target.exists():
                    old_dir.replace(target)
                raise
            if old_dir is not None:
                shutil.rmtree(old_dir, ignore_errors=True)
        finally:
            shutil.rmtree(stage, ignore_errors=True)

    active_settings = settings or _current_windows_settings()
    cfg = napcat_admin.ensure_onebot_config(active_settings, engine=target)
    if not cfg.get("ok"):
        raise RuntimeError(str(cfg.get("error") or "无法写入 NapCat Framework OneBot 配置。"))
    return target


def _stop_windows_qq_processes(timeout: float = 5.0) -> None:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    def _qq_running() -> bool:
        try:
            out = subprocess.check_output(
                ["tasklist", "/FI", "IMAGENAME eq QQ.exe", "/NH"],
                stderr=subprocess.DEVNULL, timeout=5, creationflags=flags,
            ).decode("utf-8", errors="ignore")
            return "qq.exe" in out.lower()
        except (OSError, subprocess.SubprocessError):
            return False

    if not _qq_running():
        return
    subprocess.run(["taskkill", "/IM", "QQ.exe", "/T"], stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=5, creationflags=flags)
    deadline = time.monotonic() + min(timeout, 2.5)
    while time.monotonic() < deadline:
        if not _qq_running():
            return
        time.sleep(0.2)
    subprocess.run(["taskkill", "/F", "/IM", "QQ.exe", "/T"], stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=5, creationflags=flags)
    deadline = time.monotonic() + max(1.0, timeout - 2.5)
    while time.monotonic() < deadline:
        if not _qq_running():
            return
        time.sleep(0.2)


def desktop_restart_launcher() -> Path | None:
    """Resolve the local QQ Framework launcher (macOS script or Windows napimain.exe)."""
    if sys.platform == "win32":
        from noticehub.receivers.qq import napcat_admin

        if napcat_admin.find_qq_exe() is None:
            return None
        for root in _windows_framework_roots():
            if _has_windows_framework_launcher(root):
                return root / "napimain.exe"
        return _windows_managed_framework_dir() / "napimain.exe"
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
    if sys.platform == "win32":
        from noticehub.receivers.qq import napcat_admin

        qq_exe = napcat_admin.find_qq_exe()
        if qq_exe is None:
            raise RuntimeError("未找到本机官方桌面 QQ（QQ NT），请先安装 QQ 后重试。")
        root = install_windows_framework(launcher.parent)
        _stop_windows_qq_processes()
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        subprocess.Popen(
            [
                str(root / "napimain.exe"),
                str(qq_exe),
                str(root / "napiloader.dll"),
                (root / "nativeLoader.cjs").as_posix(),
            ],
            cwd=str(root),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        return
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


def _is_windows_framework_root(root: Path) -> bool:
    config = root / "config"
    if not root.is_dir() or not config.is_dir():
        return False
    has_marker = (
        ((root / "napimain.exe").is_file() and (root / "napiloader.dll").is_file())
        or (root / "nativeLoader.cjs").is_file()
        or (root / "napcat.mjs").is_file()
    )
    if not has_marker:
        return False
    if any((config / name).is_file() for name in ("napcat.json", "webui.json")):
        return True
    try:
        return any(config.glob("onebot11*.json"))
    except OSError:
        return False


def _windows_framework_roots() -> list[Path]:
    from noticehub.receivers.qq import napcat_admin

    bases: list[Path] = []
    for raw in (
        os.environ.get("NOTICEHUB_NAPCAT_DIR", ""),
        os.environ.get("QQ_DIGEST_NAPCAT_DIR", ""),
        os.environ.get("NOTICEHUB_DATA_DIR", ""),
        os.environ.get("QQ_DIGEST_DATA_DIR", ""),
        os.environ.get("APPDATA", ""),
        os.environ.get("LOCALAPPDATA", ""),
        os.environ.get("ProgramFiles", ""),
        os.environ.get("ProgramFiles(x86)", ""),
    ):
        if raw:
            bases.append(Path(raw).expanduser())
    launcher_home = os.environ.get("SUPERDOT_LAUNCHER_HOME", "")
    if launcher_home:
        bases.append(Path(launcher_home).expanduser() / "messages")
    elif os.environ.get("LOCALAPPDATA"):
        bases.append(Path(os.environ["LOCALAPPDATA"]) / "SuperDot" / "messages")
    qq_exe = napcat_admin._registry_qq_exe()
    if qq_exe is not None:
        bases.extend((qq_exe.parent, qq_exe.parent.parent))

    discovered: list[Path] = []
    seen: set[str] = set()
    for base in bases:
        if not base.is_dir():
            continue
        candidates = [base, base / "napcat", base / "napcat-framework"]
        try:
            for entry in base.iterdir():
                if entry.is_dir() and entry.name.casefold().startswith("napcat"):
                    candidates.append(entry)
                    for version in entry.glob("versions/*"):
                        candidates.append(version / "resources" / "app" / "napcat")
        except OSError:
            pass
        for candidate in candidates:
            if not _is_windows_framework_root(candidate):
                continue
            key = os.path.normcase(str(candidate.resolve()))
            if key not in seen:
                seen.add(key)
                discovered.append(candidate)
    return discovered


def local_connections() -> list[tuple[str, str]]:
    roots: list[Path] = []
    custom = os.environ.get("NOTICEHUB_FRAMEWORK_CONFIG_DIR")
    if custom:
        roots.append(Path(custom).expanduser())
    if sys.platform == "win32":
        # Reuse the managed NapCat discovery so Framework mode follows the same
        # Windows install locations without guessing one QQ directory, and also
        # discover standalone NapCat.Framework layouts (napimain.exe / napcat.mjs).
        from noticehub.receivers.qq import napcat_admin

        roots.extend(item.root / "config" for item in napcat_admin.find_roots())
        roots.extend(root / "config" for root in _windows_framework_roots())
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
