"""Open the workbench attached to this user's profile."""
from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import socket
from urllib.parse import urlencode
import webbrowser

PROJECT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT))
from main import acquire_lock
from noticehub.platform.config import Settings


def profile_env(profile: Path) -> Path:
    explicit = os.environ.get("NOTICEHUB_ENV")
    if explicit:
        env = Path(explicit).expanduser().resolve()
        if not env.is_file():
            raise RuntimeError(f"找不到指定的配置文件：{env}")
        return env
    env = profile / ".env"
    if env.is_file():
        return env
    if (profile / "storage-profile.json").exists():
        raise RuntimeError(f"请恢复原有配置后再启动：{env}")
    if (PROJECT / ".env").is_file():
        return PROJECT / ".env"
    values = {
        "WEB": "1", "WEB_HOST": "127.0.0.1", "WEB_TOKEN": secrets.token_urlsafe(32),
        "DATA_DIR": profile / "messages", "LOG_DIR": profile / "logs",
        "ONEBOT_ENABLED": "0" if os.name == "nt" else "1", "ONEBOT_TOKEN": secrets.token_urlsafe(32),
        "GROUPS": "", "GROUP_ALIASES": "", "LLM": "0",
    }
    with tempfile.NamedTemporaryFile("w", dir=profile, delete=False, encoding="utf-8") as out:
        for name, value in values.items():
            print(f"NOTICEHUB_{name}={value}", file=out)
    Path(out.name).replace(env)
    return env


def access_token(settings):
    if settings.web_token:
        return settings.web_token
    db = settings.data_dir / "digest.sqlite3"
    if db.is_file():
        with sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True) as connection:
            row = connection.execute("SELECT value FROM meta WHERE key='web_token'").fetchone()
            if row:
                return row[0]
    return ""


def profile_key(profile):
    path = profile / "source-instance.key"
    if not path.exists():
        with tempfile.NamedTemporaryFile("w", dir=profile, delete=False, encoding="ascii") as out:
            out.write(secrets.token_hex(32))
        Path(out.name).replace(path)
    key = path.read_text(encoding="ascii").strip()
    if len(key) != 64:
        raise RuntimeError(f"启动器身份文件损坏，请移走 {path} 后重试。")
    return key


def instance_key(profile, settings):
    # One launcher profile can be used with an explicitly selected older install.
    identity = json.dumps([str(settings.env_file.resolve()), str(settings.data_dir.resolve())])
    return hmac.new(profile_key(profile).encode(), identity.encode(), hashlib.sha256).hexdigest()


def probe(settings, key):
    # Prove ownership before passing a browser URL containing the access token.
    nonce = secrets.token_hex(16)
    conn = http.client.HTTPConnection("127.0.0.1", settings.web_port, timeout=3.5)
    try:
        conn.request("GET", "/api/health", headers={"X-SuperDot-Challenge": nonce})
        response = conn.getresponse()
        payload = json.loads(response.read(8192))
        proof = hmac.new(key.encode(), nonce.encode(), hashlib.sha256).hexdigest()
        if (response.status == 200 and payload.get("ok") is True and
                payload.get("service") == "qq-tasks" and key and
                hmac.compare_digest(str(payload.get("proof", "")), proof)):
            return "ready"
    except ConnectionRefusedError:
        return "free"
    except (OSError, http.client.HTTPException, ValueError, AttributeError, sqlite3.Error):
        pass
    finally:
        conn.close()
    return "occupied"


def wait_for_service_lock(path, deadline, serving=None):
    """Wait until the previous instance has completed its shutdown and released its lock.

    Returns False when `serving` reports a healthy instance while the lock is still
    taken: that instance is not on its way out, so the caller should reuse it.
    """
    while time.monotonic() < deadline:
        lock = acquire_lock(path)
        if lock is not None:
            lock.close()
            return True
        if serving is not None and serving():
            return False
        time.sleep(0.25)
    raise RuntimeError("上一个 SuperDot 实例仍在退出。请稍等片刻，再重新打开启动器。")


def save_download_preference(profile):
    """Make --mirror visible to an already running service that installs the pet later."""
    preference = profile / "source-download-mirror"
    value = "cn" if os.environ.get("SUPERDOT_DOWNLOAD_MIRROR") == "cn" else "default"
    with tempfile.NamedTemporaryFile("w", dir=profile, delete=False, encoding="ascii") as out:
        out.write(value + "\n")
    Path(out.name).replace(preference)


def _free_port(start: int) -> int:
    for port in range(max(1024, start + 1), min(65535, start + 101)):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_socket:
            probe_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe_socket.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise RuntimeError("没有找到可用的工作台端口。请关闭占用端口的程序后重试。")


def _save_port(env_file: Path, port: int) -> None:
    lines = env_file.read_text(encoding="utf-8").splitlines()
    replaced = False
    for index, line in enumerate(lines):
        if line.startswith("NOTICEHUB_WEB_PORT="):
            lines[index] = f"NOTICEHUB_WEB_PORT={port}"
            replaced = True
            break
    if not replaced:
        lines.append(f"NOTICEHUB_WEB_PORT={port}")
    with tempfile.NamedTemporaryFile("w", dir=env_file.parent, delete=False, encoding="utf-8") as out:
        out.write("\n".join(lines) + "\n")
    Path(out.name).replace(env_file)


def open_workbench(profile):
    env = profile_env(profile)
    # Historical relative data/log paths were relative to the old installation.
    os.chdir(env.parent if env != profile / ".env" else PROJECT)
    launch_env = os.environ.copy()
    settings = Settings.from_env(env_file=env)
    if not settings.web_enabled:
        raise RuntimeError(f"工作台在现有配置中已关闭。请在 {settings.env_file} 启用 NOTICEHUB_WEB。")
    key = instance_key(profile, settings)
    if port_releaser := launch_env.pop("SUPERDOT_DEMO_PORT_RELEASER", None):
        if subprocess.call(["/bin/bash", port_releaser, str(settings.web_port)]):
            raise RuntimeError(f"无法释放工作台端口 {settings.web_port}，请查看上方提示。")
    state = probe(settings, key)
    if state == "occupied":
        standard_profile = settings.env_file is not None and settings.env_file.resolve() == (profile / ".env").resolve()
        if not standard_profile:
            raise RuntimeError(f"端口 {settings.web_port} 已被占用。请退出旧版 SuperDot 或在配置中更换工作台端口。")
        previous_port = settings.web_port
        settings.web_port = _free_port(settings.web_port)
        _save_port(settings.env_file, settings.web_port)
        print(f"工作台端口 {previous_port} 已被占用，已切换到 {settings.web_port}。")
        state = probe(settings, key)
    if state == "free":
        log = profile / "logs/source-launch.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        child_env = dict(launch_env, SUPERDOT_SOURCE_LAUNCHER="1", SUPERDOT_LAUNCHER_HOME=str(profile))
        child_env["SUPERDOT_SOURCE_INSTANCE_KEY"] = key
        legacy_runtime = Path.home() / ".local/share/SuperDot/execution"
        use_legacy = (os.name == "nt" and not (profile / "execution").exists()
                      and legacy_runtime.joinpath("superdot").is_dir()
                      and profile == (Path(os.environ["LOCALAPPDATA"]) / "SuperDot").resolve())
        child_env.setdefault("SUPERDOT_RUNTIME_DIR", str(legacy_runtime if use_legacy else profile / "execution"))
        child_env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(Path(__file__).parent), child_env.get("PYTHONPATH"))))
        options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        deadline = time.monotonic() + 60
        standard_profile = (settings.env_file is not None
                            and settings.env_file.resolve() == (profile / ".env").resolve())
        service_lock = (profile if standard_profile else settings.data_dir) / "service.lock"

        def serving():
            return probe(settings, key) == "ready"

        ready = False
        while not ready and time.monotonic() < deadline:
            if not wait_for_service_lock(service_lock, deadline, serving):
                # Another instance took the lock and already serves this workbench.
                ready = True
                break
            with open(os.open(log, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600), "ab") as out:
                process = subprocess.Popen(
                    [sys.executable, str(PROJECT / "main.py"), "--env", str(settings.env_file), "run"],
                    cwd=Path.cwd(), env=child_env, stdin=subprocess.DEVNULL,
                    stdout=out, stderr=out, **options,
                )
            while process.poll() is None and time.monotonic() < deadline:
                if probe(settings, key) == "ready":
                    ready = True
                    break
                time.sleep(0.25)
            if ready:
                break
            if process.poll() == 3 and time.monotonic() < deadline:
                # Another launcher may have won the small gap between probing the lock and spawn.
                continue
            if process.poll() is None:
                process.terminate()
            raise RuntimeError(f"工作台没有完成启动。请查看 {log}，处理后重新打开 SuperDot。")
        if not ready:
            raise RuntimeError(f"工作台没有完成启动。请查看 {log}，处理后重新打开 SuperDot。")
    base = f"http://127.0.0.1:{settings.web_port}/"
    token = access_token(settings)
    if not webbrowser.open(base + ("?" + urlencode({"token": token}) if token else "")):
        raise RuntimeError("工作台已启动，但未能打开默认浏览器。请设置默认浏览器后重新打开 SuperDot。")


def start_source_watchdog(profile):
    """Keep the source install alive on macOS after the launcher exits."""
    if sys.platform != "darwin" or os.environ.get("SUPERDOT_DISABLE_SOURCE_WATCHDOG") == "1":
        return
    log = profile / "logs/source-watchdog.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["SUPERDOT_SOURCE_LAUNCHER"] = "1"
    env["SUPERDOT_LAUNCHER_HOME"] = str(profile)
    env["SUPERDOT_SOURCE_WATCHDOG"] = "1"
    with open(os.open(log, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600), "ab") as output:
        process = subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("watchdog.py")), "--profile", str(profile)],
            cwd=PROJECT, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=output,
            start_new_session=True,
        )
    # Popen 返回只代表进程创建成功。给看门狗一个短暂的启动窗口，尽早暴露路径或配置错误。
    time.sleep(0.1)
    if process.poll() is not None:
        raise RuntimeError(f"看门狗启动失败。请查看 {log}，处理后重新打开 SuperDot。")


def main():
    profile = Path(os.environ["SUPERDOT_LAUNCHER_HOME"]).expanduser().resolve()
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    deadline = time.monotonic() + 75
    while (lock := acquire_lock(profile / "source-launch.lock")) is None:
        if time.monotonic() >= deadline:
            raise RuntimeError("另一次启动仍在进行。请稍后重新打开 SuperDot。")
        time.sleep(0.25)
    with lock:
        save_download_preference(profile)
        open_workbench(profile)
        start_source_watchdog(profile)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError) as exc:
        sys.exit(str(exc))
