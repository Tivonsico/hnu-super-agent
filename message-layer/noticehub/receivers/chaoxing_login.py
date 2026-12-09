"""Official sign-in in a new, private SuperDot WebKit/WebView2 window."""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

_LOCK = threading.Lock()
LOGIN_URL = "https://i.chaoxing.com/"


def supported() -> bool:
    return sys.platform in {"darwin", "win32"} and importlib.util.find_spec("webview") is not None


def connect() -> str:
    if not supported():
        raise ValueError("此安装缺少官方登录窗口组件，请更新 SuperDot 或展开高级接入。")
    if not _LOCK.acquire(blocking=False):
        raise ValueError("学习通登录窗口已打开，请在该窗口完成登录。")
    try:
        command = [sys.executable, "--chaoxing-login"] if getattr(sys, "frozen", False) else [
            sys.executable, "-m", "noticehub.receivers.chaoxing_login",
        ]
        try:
            result = subprocess.run(command, cwd=Path(__file__).resolve().parents[2],
                                    capture_output=True, timeout=180, check=False,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.TimeoutExpired:
            raise ValueError("登录超时，请重新连接。") from None
        if result.returncode or not result.stdout:
            raise ValueError("登录窗口未完成连接，请重新打开并完成官方登录。")
        value = json.loads(result.stdout)
        if not isinstance(value, str) or not value:
            raise ValueError("已关闭登录窗口，可重新连接。")
        return value
    finally:
        _LOCK.release()


def run_window() -> None:
    import webview

    window = webview.create_window("SuperDot · 学习通官方登录（登录后同步课程）", LOGIN_URL,
                                   width=900, height=720)
    session = []
    closed = threading.Event()
    window.events.closed += closed.set

    def wait_for_sign_in():
        while not closed.wait(1):
            address = urlsplit(window.get_current_url() or "")
            host = address.hostname or ""
            if address.scheme != "https" or not (host == "chaoxing.com" or host.endswith(".chaoxing.com")):
                continue
            # Only inspect this newly-created, nonpersistent app session after the
            # provider issues a user session for its own domain.
            values = {}
            for item in window.get_cookies() or []:
                for name, morsel in item.items():
                    if morsel["domain"].lstrip(".").lower() in {"chaoxing.com", "i.chaoxing.com"}:
                        values[name] = morsel.value
            if values.get("_uid") or values.get("UID"):
                session.append("; ".join(f"{key}={value}" for key, value in values.items()))
                window.destroy()
                break

    webview.start(wait_for_sign_in, private_mode=True)
    print(json.dumps(session[0] if session else ""), flush=True)


if __name__ == "__main__":
    run_window()
