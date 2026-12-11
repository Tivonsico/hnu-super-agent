"""命令行动作。命令名和参数仍由 main.py 解析。"""

from __future__ import annotations

import argparse
import json
import logging
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

from qq_digest import Message
from noticehub.storage.attachment_files import IMAGE_EXTS, Attachment
from noticehub.platform.config import Settings, ensure_dirs
from noticehub.platform.logging_setup import setup_logging
from noticehub.runtime.service import DigestService
from noticehub.storage.sqlite.store import Store
from noticehub.notifications.digest import Digest, finalize_digest
from noticehub.platform.timeutil import iso, now_local

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENV = PROJECT_ROOT / ".env"


def _mac_profile() -> Path:
    return Path.home() / "Library/Application Support/SuperDot"


def configure_console() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:  # noqa: BLE001
                pass


def load_settings(args: argparse.Namespace) -> Settings:
    profile = _mac_profile() / ".env"
    if sys.platform == "darwin" and not getattr(args, "env", "") and not profile.is_file() and (
        profile.parent / "storage-profile.json"
    ).is_file():
        raise RuntimeError(f"找不到 SuperDot 的配置文件。请恢复原配置后重试：{profile}")
    default_env = profile if sys.platform == "darwin" and profile.is_file() else DEFAULT_ENV
    env_file = Path(args.env).expanduser() if getattr(args, "env", "") else default_env
    return Settings.from_env(env_file=env_file)


def build_service(settings: Settings, *, console: bool = True) -> DigestService:
    ensure_dirs(settings)
    setup_logging(settings.log_dir, level=logging.INFO, console=console)
    store = Store(settings.data_dir / "digest.sqlite3", strict=True,
                  retention_days=settings.message_retention_days,
                  confirmed_user_senders=settings.confirmed_user_senders)
    return DigestService(settings, store=store)


def _storage_binding(settings: Settings, profile: Path) -> tuple[Path, dict[str, str]]:
    path = profile / "storage-profile.json"
    database = (settings.data_dir / "digest.sqlite3").resolve()
    root = Path(settings.execution_data_root).expanduser().resolve() if settings.execution_data_root else None
    binding = {"messages": str(database), "execution": str(root) if root else "",
               "execution_url": settings.execution_url}
    if path.exists():
        previous = json.loads(path.read_text(encoding="utf-8"))
        if previous != binding:
            raise RuntimeError(
                "检测到 SuperDot 数据位置发生变化。已停止启动，请确认是否迁移原有消息和工单。"
                f" 当前存储记录：{path}"
            )
        if not database.is_file() or not database.stat().st_size or (root is not None and not root.is_dir()):
            raise RuntimeError(f"找不到上次使用的存储。请恢复原目录后重试：{path}")
    return path, binding


def command_run(args: argparse.Namespace) -> int:
    source_launch = os.environ.get("SUPERDOT_SOURCE_LAUNCHER") == "1"
    launch_env = os.environ.copy() if source_launch else None
    settings = load_settings(args)
    ensure_dirs(settings)
    from main import acquire_lock

    profile = Path(os.environ["SUPERDOT_LAUNCHER_HOME"]) if source_launch else _mac_profile()
    standard_profile = ((source_launch or sys.platform == "darwin") and settings.env_file is not None
                        and settings.env_file.resolve() == (profile / ".env").resolve())
    lock = acquire_lock((profile if standard_profile else settings.data_dir) / "service.lock")
    if lock is None:
        print("已有实例在运行（service.lock 被占用），本次退出。")
        return 3
    try:
        shared_execution = not settings.execution_url
        if shared_execution:
            from noticehub.execution.runtime import DEFAULT_PORT, runtime_directory, runtime_execution_token

            settings.execution_token = settings.execution_token or runtime_execution_token()
            settings.execution_data_root = str(runtime_directory() / "superdot")
            port = int(os.environ.get("SUPERDOT_DSH_PORT", DEFAULT_PORT)) if source_launch else DEFAULT_PORT
            settings.execution_url = f"http://127.0.0.1:{port}"
        if standard_profile:
            path, binding = _storage_binding(settings, profile)
        service = build_service(settings)
        if source_launch:
            service.enable_source_controls()
        if shared_execution:
            from noticehub.execution.runtime import ensure_execution_runtime
            from noticehub.web.webapp import TaskWebServer

            message_url = f"http://127.0.0.1:{settings.web_port}"
            token = TaskWebServer.resolve_token(settings, service.store)

            from noticehub.execution.managed import ManagedExecutionHost
            from noticehub.execution.runtime import _save_callback_token, runtime_ready

            runtime = runtime_directory()

            def ready():
                return runtime_ready(runtime, message_url, settings.env_file, port)

            def prepare():
                if source_launch and not ready():
                    from node_runtime import prepare_node

                    prepare_node(profile)
                ensure_execution_runtime(message_url=message_url, port=port, model_env_file=settings.env_file,
                                         execution_token=settings.execution_token, web_token=token)

            Path(settings.execution_data_root).mkdir(parents=True, exist_ok=True)
            already_ready = ready()
            if already_ready:
                runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
                _save_callback_token(runtime, token or os.environ.get("NOTICEHUB_WEB_TOKEN", ""))
            managed = ManagedExecutionHost(
                settings.execution_url, settings.execution_token, prepare, ready,
                initial_ready=already_ready,
            )
            service.execution = service.package_watchdog.execution = managed
            managed.connect()
        if standard_profile and not path.exists():
            pending = path.with_suffix(".tmp")
            pending.write_text(json.dumps(binding, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            pending.replace(path)
        for problem in settings.problems():
            logging.getLogger("main").warning("配置提示：%s", problem)
        logging.getLogger("main").info("配置：%s", json.dumps(settings.describe(), ensure_ascii=False))
        service.run_forever(poll_seconds=args.poll)
    finally:
        lock.close()
    if source_launch and service.source_action == "restart":
        options = ({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt"
                   else {"start_new_session": True})
        command = [sys.executable, str(PROJECT_ROOT / "main.py"),
                   "--env", str(settings.env_file.resolve()), "run"]
        if args.poll is not None:
            command.extend(["--poll", str(args.poll)])
        try:
            subprocess.Popen(command, env=launch_env, stdin=subprocess.DEVNULL, **options)
        except OSError:
            logging.getLogger("main").exception("无法重新启动 SuperDot，请重新打开启动器。")
            return 1
    return 0


def command_tick(args: argparse.Namespace) -> int:
    settings = load_settings(args)
    service = build_service(settings)
    start_bot = not args.no_bot
    if start_bot:
        service.start()
    produced = service.tick()
    if start_bot:
        service.stop()
    for digest in produced:
        logging.getLogger("main").info(
            "本轮产出 digest#%s kind=%s items=%d messages=%d",
            digest.id,
            digest.kind,
            len(digest.items),
            digest.message_count,
        )
    return 0


def command_stats(args: argparse.Namespace) -> int:
    settings = load_settings(args)
    service = build_service(settings, console=False)
    print(json.dumps(service.status(), ensure_ascii=False, indent=2))
    return 0


def _check_token(settings: Settings, timeout: int = 15) -> tuple[bool, str]:
    payload = json.dumps({"appId": settings.appid, "clientSecret": settings.secret}).encode("utf-8")
    request = urllib.request.Request(
        "https://bots.qq.com/app/getAppAccessToken",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8", errors="replace") or "{}")
    except urllib.error.HTTPError as error:
        return False, f"HTTP {error.code}: {error.read().decode('utf-8', errors='replace')[:200]}"
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        return False, f"请求失败: {error}"
    if data.get("access_token"):
        return True, f"获取 access_token 成功（expires_in={data.get('expires_in')}）"
    return False, f"返回异常: {str(data)[:200]}"


def command_doctor(args: argparse.Namespace) -> int:
    configure_console()
    settings = load_settings(args)
    if getattr(args, "bundle", None) is not None:
        from noticehub.update.doctor import DoctorError, build_bundle

        try:
            path = build_bundle(settings, args.bundle or None)
        except DoctorError as error:
            print(f"诊断包生成失败：{error}")
            return 1
        print(f"诊断包已生成：{path}")
        print("把它发给我们；包内已脱敏，不含密钥、Cookie 或消息内容。")
        return 0
    service = build_service(settings)
    ok = True

    print("== 配置 ==")
    print(json.dumps(settings.describe(), ensure_ascii=False, indent=2))
    for problem in settings.problems():
        print(f"  ! {problem}")
    print(f"  env_file: {settings.env_file}")

    print("== 数据库 ==")
    counts = service.store.counts()
    print(f"  {settings.data_dir / 'digest.sqlite3'}")
    print(f"  {json.dumps(counts, ensure_ascii=False)}")

    print("== 推送通道 ==")
    manager = service.push_manager()
    if manager.pushers:
        for pusher in manager.pushers:
            print(f"  - {pusher.describe()} tier={pusher.tier}")
    else:
        ok = False
        print("  ! 未配置任何可用通道")

    print("== QQ 机器人 ==")
    if args.online:
        if not settings.appid or not settings.secret:
            ok = False
            print("  ! 缺少 AppID/AppSecret，跳过在线校验")
        else:
            passed, message = _check_token(settings, settings.http_timeout)
            ok = ok and passed
            print(("  OK " if passed else "  ! ") + message)
    else:
        print("  （默认离线自检；加 --online 会校验 AppID/AppSecret）")

    return 0 if ok else 1


def command_send_test(args: argparse.Namespace) -> int:
    settings = load_settings(args)
    service = build_service(settings)
    started = False
    if settings.official_bot_enabled and settings.appid and settings.secret:
        started = bool(service.bot.start())
        if started:
            ready = service.bot.wait_ready(timeout=args.wait)
            print(f"机器人就绪：{ready}")
    manager = service.push_manager()
    if not manager.pushers:
        print("没有可用推送通道，请先配置 .env")
        if started:
            service.stop()
        return 2
    title = "QQ群通知助手测试"
    stamp = now_local()
    deadline = stamp.replace(hour=18, minute=0, second=0, microsecond=0)

    def card_item(text: str, category: str, summary: str, action: str, due, group: str) -> dict:
        return {
            "message": Message(timestamp=stamp, sender="辅导员", text=text, source=group),
            "category": category,
            "importance": 5 if category == "urgent" else 4,
            "score": 5,
            "summary": summary,
            "action": action,
            "deadline_dt": due,
            "group_name": group,
            "evidence": text,
            "msg_id": "",
        }

    digest = Digest(
        kind="window",
        window_start=stamp,
        window_end=stamp,
        items=[
            card_item(
                "请各班班长今天18:00前提交实验报告",
                "action",
                "提交实验报告",
                "今晚18:00前交给班长",
                deadline,
                "测仪2602班群",
            ),
            card_item(
                "今晚务必完成安全知识答题",
                "urgent",
                "安全知识答题今晚截止",
                "立即完成答题",
                deadline,
                "电气学院2026级群",
            ),
            card_item(
                "【通知】图书馆周末闭馆",
                "info",
                "图书馆周末闭馆",
                "",
                None,
                "电气学院2026级群",
            ),
            card_item(
                "下周一开始选课",
                "academic",
                "下周一开始选课",
                "",
                None,
                "测仪2602班群",
            ),
        ],
        message_count=4,
        groups=["电气学院2026级群", "测仪2602班群"],
    )
    digest = finalize_digest(digest, settings)
    outcomes = manager.send_card(
        title,
        digest.body,
        dedupe_key=f"test:{iso(stamp)}",
        summary=digest.summary,
        html=digest.html,
    )
    failed = 0
    for item in outcomes:
        status = "OK" if item.ok else "失败"
        print(f"  {status} {item.channel}:{item.target} {item.error}")
        failed += 0 if item.ok else 1
    if started:
        service.stop()
    return 0 if failed == 0 else 1


def command_attach_test(args: argparse.Namespace) -> int:
    """解析群文件 / 本地图片并打印摘要，不写库也不推送。"""
    settings = load_settings(args)
    service = build_service(settings, console=True)
    worker = service.attachment_worker
    source = str(getattr(args, "path", "") or "").strip()
    record: dict | None = None
    if source:
        local = Path(source).expanduser()
        if not local.is_file():
            print(f"本地文件不存在：{local}")
            return 2
        attachment = Attachment(
            kind="image" if local.suffix.lower() in IMAGE_EXTS else "file",
            name=local.name,
            group_id=str(args.group or "local"),
            group_name=settings.group_name(str(args.group)) if args.group else "本地测试",
            sender_name="本地文件",
            size=local.stat().st_size,
        )
        record = worker.process_local(attachment, local)
    elif args.group and args.file_id:
        attachment = Attachment(
            kind="file",
            name=str(args.name or "群文件"),
            group_id=str(args.group),
            group_name=settings.group_name(str(args.group)),
            sender_name="群文件",
            file_id=str(args.file_id),
            busid=str(args.busid or ""),
        )
        record = worker.process(attachment)
    else:
        print(
            "用法：attach-test <本地文件路径>"
            " 或 attach-test --group <群号> --file-id <id> [--busid 102] [--name 文件名]"
        )
        return 2
    if not record:
        print("没有生成摘要（内容为空或被限流，详见日志）。")
        return 1
    print("==== 附件摘要 ====")
    print(f"来源：{record['group_name']} · {record['sender_name']}")
    print(record["content"])
    return 0
