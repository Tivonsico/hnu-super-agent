"""Restart a source-installed SuperDot service when its health check fails."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import subprocess
import signal
import sys
import time

from launch import acquire_lock, profile_env, probe
from noticehub.platform.config import Settings


CHECK_SECONDS = 5
START_TIMEOUT_SECONDS = 60
RETRY_SECONDS = 30
PROJECT = Path(__file__).resolve().parents[2]


def _start_service(profile: Path, settings: Settings, key: str, log: Path):
    env = os.environ.copy()
    env.update(
        SUPERDOT_SOURCE_LAUNCHER="1",
        SUPERDOT_LAUNCHER_HOME=str(profile),
        SUPERDOT_SOURCE_INSTANCE_KEY=key,
        SUPERDOT_RUNTIME_DIR=str(profile / "execution"),
    )
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with open(os.open(log, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600), "ab") as output:
        return subprocess.Popen(
            [sys.executable, str(PROJECT / "main.py"), "--env", str(settings.env_file), "run"],
            cwd=PROJECT, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=output, **options,
        )


def run(profile: Path) -> None:
    profile = profile.expanduser().resolve()
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    watchdog_lock = acquire_lock(profile / "source-watchdog.lock")
    if watchdog_lock is None:
        return
    pid_path = profile / "source-watchdog.pid"
    pid_path.unlink(missing_ok=True)
    pid_path.write_text(str(os.getpid()), encoding="ascii")
    log = profile / "logs/source-watchdog.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    def stop(_signum, _frame):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        env_file = profile_env(profile)
        settings = Settings.from_env(env_file=env_file)
        key_path = profile / "source-instance.key"
        key = key_path.read_text(encoding="ascii").strip() if key_path.is_file() else ""
        while True:
            if probe(settings, key) == "ready":
                time.sleep(CHECK_SECONDS)
                continue
            service_lock = acquire_lock(profile / "service.lock")
            if service_lock is None:
                time.sleep(CHECK_SECONDS)
                continue
            try:
                if probe(settings, key) == "ready":
                    continue
                service_lock.close()
                service_lock = None
                process = _start_service(profile, settings, key, profile / "logs/source-launch.log")
                deadline = time.monotonic() + START_TIMEOUT_SECONDS
                while time.monotonic() < deadline and process.poll() is None:
                    if probe(settings, key) == "ready":
                        break
                    time.sleep(0.25)
                if probe(settings, key) != "ready":
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=2)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                    time.sleep(RETRY_SECONDS)
            finally:
                if service_lock is not None:
                    service_lock.close()
    finally:
        pid_path.unlink(missing_ok=True)
        watchdog_lock.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", required=True)
    args = parser.parse_args()
    run(Path(args.profile))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
