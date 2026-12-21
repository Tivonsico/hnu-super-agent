"""同源工单、记忆和通知接口，按执行宿主契约转发。"""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path
from typing import BinaryIO
from urllib.parse import parse_qs, quote, unquote, urlsplit

from noticehub.execution.client import RESPONSE_LIMIT

RECORD_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
OPERATIONS = {"supplement", "feedback", "stop", "resume", "recover", "merge", "confirm"}
ABILITY_PREFIX = "/api/memory/abilities/"
# 保存请求含旧正文与新正文。新正文须为后续读取的回执字段留出空间。
MAX_MEMORY_BODY_BYTES = 2 * RESPONSE_LIMIT
MAX_MEMORY_TEXT_BYTES = RESPONSE_LIMIT - 1024


def forward(execution, method: str, path: str, request_url: str, read_body, *, model_enabled: bool = True) -> tuple[int, dict]:
    payload = None
    if method == "GET" and path == "/api/notifications":
        try:
            state = parse_qs(urlsplit(request_url).query, max_num_fields=8, keep_blank_values=True).get("state")
        except ValueError:
            return 400, {"code": "INVALID_INPUT"}
        if state is not None:
            if state not in (["pending"], ["handled"]):
                return 400, {"code": "INVALID_INPUT"}
            path += "?state=" + state[0]
    elif method == "GET":
        for prefix in ("/api/tickets/", "/api/memory/notes/", ABILITY_PREFIX):
            if not path.startswith(prefix):
                continue
            record_id = unquote(path.removeprefix(prefix))
            if not RECORD_ID.fullmatch(record_id):
                return 400, {"code": "INVALID_INPUT"}
            path = prefix + record_id
            break
    elif method == "POST":
        ability_correction = path.startswith(ABILITY_PREFIX)
        if ability_correction:
            parts = path.removeprefix(ABILITY_PREFIX).split("/")
            if len(parts) != 3 or parts[1] != "entries":
                return 404, {"code": "REF_NOT_FOUND"}
            ability_id, entry_id = unquote(parts[0]), unquote(parts[2])
            if not RECORD_ID.fullmatch(ability_id) or not RECORD_ID.fullmatch(entry_id):
                return 400, {"code": "INVALID_INPUT"}
            path = ABILITY_PREFIX + ability_id + "/entries/" + entry_id
        elif path not in ("/api/tickets/actions", "/api/memory", "/api/memory/settings"):
            parts = path.split("/")
            if len(parts) != 5 or parts[-1] != "handle":
                return 404, {"code": "REF_NOT_FOUND"}
            notice_id = unquote(parts[3])
            if not notice_id.strip() or notice_id in {".", ".."} or "/" in notice_id or "\\" in notice_id:
                return 400, {"code": "INVALID_INPUT"}
            path = "/api/notifications/" + quote(notice_id, safe="") + "/handle"
        try:
            if path == "/api/memory" or ability_correction:
                payload = read_body(max_bytes=MAX_MEMORY_BODY_BYTES)
                text = payload.get("text" if ability_correction else "markdown")
                if (isinstance(text, str)
                        and len(json.dumps(text, ensure_ascii=False).encode("utf-8")) > MAX_MEMORY_TEXT_BYTES):
                    return 400, {"code": "MEMORY_TOO_LARGE"}
            else:
                payload = read_body()
        except ValueError:
            return 400, {"code": "INVALID_INPUT"}
        if path == "/api/tickets/actions":
            operation = payload.get("operation")
            operation_id = payload.get("operation_id")
            if (not isinstance(operation, str) or operation not in OPERATIONS
                    or not isinstance(operation_id, str) or not operation_id.strip()):
                return 400, {"code": "INVALID_INPUT"}
        if not model_enabled and (
            path.startswith("/api/notifications/")
            or path == "/api/tickets/actions" and operation != "stop"
        ):
            return 409, {"code": "MODEL_DISABLED", "error": "AI 模型已停用，请在设置中启用后重试。"}
        if path == "/api/tickets/actions" and operation == "confirm":
            ticket_id, node_id = payload.get("ticket_id"), payload.get("node_id")
            if not isinstance(ticket_id, str) or not RECORD_ID.fullmatch(ticket_id) or not isinstance(node_id, str):
                return 400, {"code": "INVALID_INPUT"}
            status, view = execution.request("/api/tickets/" + ticket_id)
            if status != 200:
                return status, view
            ticket = view.get("ticket")
            if not isinstance(ticket, dict) or not isinstance(ticket.get("nodes"), list):
                return 502, {"code": "INVALID_EXECUTION_RESPONSE"}
            latest = None
            replay = False
            for row in ticket["nodes"]:
                if not isinstance(row, dict) or not isinstance(row.get("refs", []), list):
                    return 502, {"code": "INVALID_EXECUTION_RESPONSE"}
                if row.get("kind") == "result":
                    latest = row.get("node_id")
                elif row.get("kind") in {"input", "supplement", "feedback"}:
                    latest = None
                elif row.get("kind") == "confirm":
                    refs = row.get("refs", [])
                    replay |= {"kind": "operation", "id": operation_id} in refs and {"kind": "node", "id": node_id} in refs
            if latest != node_id and not replay:
                return 409, {"code": "CONFLICT"}
    return execution.request(path, payload)


def open_artifact(
    execution, data_root: Path | None, path: str,
) -> tuple[int, dict | tuple[str, BinaryIO, int]]:
    if data_root is None:
        return 503, {"code": "ARTIFACTS_NOT_CONFIGURED"}
    parts = path.removeprefix("/api/artifacts/").split("/")
    if len(parts) != 2:
        return 400, {"code": "INVALID_INPUT"}
    ticket_id, filename = (unquote(part) for part in parts)
    if (not RECORD_ID.fullmatch(ticket_id) or not filename.strip() or filename in (".", "..")
            or filename.endswith((".", " ")) or any(char in '/\\:' or ord(char) < 32 for char in filename)):
        return 400, {"code": "INVALID_INPUT"}

    status, view = execution.request("/api/tickets/" + ticket_id)
    if status != 200 or view.get("code") != "OK":
        return (status, view) if status >= 400 else (502, {"code": "INVALID_EXECUTION_RESPONSE"})
    ticket = view.get("ticket")
    if not isinstance(ticket, dict) or ticket.get("ticket_id") != ticket_id or not isinstance(ticket.get("nodes"), list):
        return 502, {"code": "INVALID_EXECUTION_RESPONSE"}
    ref = {"kind": "artifact", "id": f"{ticket_id}/{filename}"}
    if not any(
        isinstance(node, dict) and node.get("kind") == "result"
        and isinstance(node.get("refs"), list) and ref in node["refs"]
        for node in ticket["nodes"]
    ):
        return 404, {"code": "REF_NOT_FOUND"}
    try:
        root = data_root.resolve(strict=True) / "artifacts"
        file_path = root / ticket_id / filename
        if file_path.resolve(strict=True) != file_path or not file_path.is_file():
            return 404, {"code": "REF_NOT_FOUND"}
        descriptor = os.open(file_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
                             | getattr(os, "O_BINARY", 0))
        file = os.fdopen(descriptor, "rb")
        try:
            st = os.fstat(file.fileno())
            if stat.S_ISREG(st.st_mode):
                return 200, (filename, file, st.st_size)
        except BaseException:
            file.close()
            raise
        file.close()
        return 404, {"code": "REF_NOT_FOUND"}
    except (FileNotFoundError, RuntimeError):
        return 404, {"code": "REF_NOT_FOUND"}
    except OSError:
        return 503, {"code": "STORE_UNAVAILABLE"}


def open_artifact_in_default_app(
    execution, data_root: Path | None, path: str,
) -> tuple[int, dict]:
    """验证成果引用后，用当前电脑的文件关联打开原文件。"""
    status, result = open_artifact(execution, data_root, path)
    if status != 200:
        return status, result
    filename, file, _size = result
    file.close()
    parts = path.removeprefix("/api/artifacts/").split("/")
    ticket_id = unquote(parts[0])
    try:
        file_path = (data_root.resolve(strict=True) / "artifacts" / ticket_id / filename).resolve(strict=True)
        if sys.platform == "darwin":
            # 不把服务进程所在的中文项目目录传给默认应用。部分 JetBrains
            # 启动器会把继承的 cwd 按 Latin-1 显示，最终变成「è®¾è®¡」。
            # 文件路径仍使用绝对路径，确保从任意启动位置都能打开正确成果。
            launch_env = os.environ.copy()
            launch_env["PWD"] = "/"
            subprocess.Popen(["open", str(file_path)], cwd="/", env=launch_env,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        elif os.name == "nt":
            os.startfile(str(file_path))  # type: ignore[attr-defined]
        else:
            subprocess.Popen(["xdg-open", str(file_path)], cwd="/", stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, RuntimeError) as error:
        return 503, {"code": "ARTIFACT_OPEN_FAILED", "error": str(error)}
    return 200, {"code": "OK", "filename": filename}
