"""读取已保存的原件，或在执行宿主核验许可后向来源取回。"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sys
import sqlite3
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit
from typing import Any, Callable

from noticehub.storage.sqlite.raw_records import valid_id
from noticehub.storage.attachment_files import AttachmentError, AttachmentHTTPError, _read_into, download, sanitize_name
from noticehub.receivers.qq.history_client import NapCatError

LOGGER = logging.getLogger(__name__)
ON_DEMAND_MAX_BYTES = 1024 * 1024 * 1024
_LOCKS = tuple(threading.Lock() for _ in range(32))
GONE_STATUSES = {404, 410}
# 后台预取时，连续失败的记录按这个间隔再试：1 分钟、4 分钟、16 分钟，之后每小时一次。
BACKOFF_SECONDS = (60, 240, 960, 3840)


def _readable(path: Path) -> bool:
    if not path.is_absolute() or not path.is_file() or path.is_symlink():
        return False
    try:
        with path.open("rb"):
            return True
    except OSError:
        return False


def _qq_download_roots() -> tuple[Path, ...]:
    home = Path.home()
    if sys.platform == "win32":
        documents = home / "Documents"
        try:
            import winreg
            key = r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as folder:
                configured, _ = winreg.QueryValueEx(folder, "Personal")
                path = Path(os.path.expandvars(configured))
                if path.is_absolute():
                    documents = path
        except (OSError, ImportError, TypeError):
            pass
        return (documents / "Tencent Files",)
    return (home / "Library/Containers/com.tencent.qq/Data/Downloads",)


def _allowed_qq_file(path: Path) -> bool:
    resolved = path.resolve()
    for root in _qq_download_roots():
        root = root.resolve()
        if not resolved.is_relative_to(root):
            continue
        if sys.platform != "win32":
            return True
        parts = resolved.relative_to(root).parts
        if len(parts) >= 3 and parts[0].isascii() and parts[0].isdecimal():
            folders = tuple(part.lower() for part in parts[1:-1])
            return folders[0] == "filerecv" or folders[:3] == ("nt_qq", "nt_data", "file")
    return False


def _can_renew(row: sqlite3.Row, locator: dict, napcat_call: Callable | None) -> bool:
    """群文件的下载地址能向 NapCat 重新换一条；图片等其它附件换不了，只能用存下的那条。"""
    return bool(
        napcat_call and locator.get("file_id") and locator.get("kind") == "file"
        and not row["conversation_id"].startswith("private:")
    )


def _renewed_url(row: sqlite3.Row, locator: dict, napcat_call: Callable | None) -> str:
    """向 NapCat 换一条新的群文件下载地址；换不到就返回空串，调用方退回存下的地址。"""
    if not _can_renew(row, locator, napcat_call):
        return ""
    payload = {"group_id": row["conversation_id"], "file_id": locator["file_id"]}
    busid = locator.get("busid")
    if busid:
        payload["busid"] = int(busid) if busid.isascii() and busid.isdecimal() else busid
    try:
        response = napcat_call("get_group_file_url", payload)
    except NapCatError:
        return ""
    return str((response.get("data") or {}).get("url") or "")


def _is_gone(error: AttachmentHTTPError, *, renewed: bool, can_renew: bool) -> bool:
    """这个原件是不是再也取不回来了：地址不存在（404、410）或者已过期。

    只有两种情况算数：这条地址是刚换来的，或者根本没法换。NapCat 没应答时换不到新地址，
    可能只是它暂时不在线，这种留着下次再试。
    """
    return (error.status in GONE_STATUSES or error.expired) and (renewed or not can_renew)


def _save_state(store: Any, raw_id: str, state: str, path: str | None = None) -> bool:
    with store._connect() as connection:
        saved = connection.execute(
            "UPDATE raw_records SET download_state=?,file_path=? WHERE raw_id=?",
            (state, path, raw_id),
        )
        return saved.rowcount == 1


def ask_download_file(
    store: Any, raw_id: str, *, authorized: bool, settings: Any, napcat_call: Callable | None, prefetch: bool = False,
) -> str | dict:
    if not valid_id(raw_id):
        return {"code": "INVALID_INPUT"}
    with _LOCKS[hash((store.path, raw_id)) % len(_LOCKS)]:
        try:
            with store._connect() as connection:
                row = connection.execute("SELECT * FROM raw_records WHERE raw_id=?", (raw_id,)).fetchone()
            if row is None:
                return {"code": "REF_NOT_FOUND"}
            if row["kind"] != "file":
                return {"code": "INVALID_INPUT"}
            if row["download_state"] == "DOWNLOADED" and row["file_path"] and _readable(Path(row["file_path"])):
                return row["file_path"]
            if row["download_state"] == "UNAVAILABLE":
                return {"code": "CONFLICT"}
            if authorized is not True:
                return {"code": "AUTHORIZATION_REQUIRED"}

            locator = json.loads(row["locator"] or "{}")
            threshold = max(1, settings.attachment_max_mb) * 1024 * 1024
            size = str(locator.get("size") or "")
            expected = int(size) if size.isascii() and size.isdecimal() else 0
            max_bytes = threshold if prefetch else ON_DEMAND_MAX_BYTES
            if expected > max_bytes:
                return {"code": "CONFLICT"}
            destination = (
                store.path.parent.resolve() / "downloads" / hashlib.sha256(raw_id.encode()).hexdigest()
                / sanitize_name(row["content"])
            )
            if not _readable(destination):
                renewed = ""
                try:
                    renewed = _renewed_url(row, locator, napcat_call)
                    url = renewed or str(locator.get("url") or "")
                    if url:
                        download(url, destination, max_bytes, timeout=max(20, settings.http_timeout * 2))
                    elif locator.get("file_id") and napcat_call and row["source"] == "qq":
                        data = napcat_call("get_file", {"file_id": locator["file_id"]}).get("data") or {}
                        if data.get("url") and urlsplit(data["url"]).scheme in {"http", "https"}:
                            download(data["url"], destination, max_bytes, timeout=max(20, settings.http_timeout * 2))
                        else:
                            local = Path(data.get("file") or "")
                            endpoint = urlsplit(getattr(settings, "napcat_api_url", ""))
                            if (endpoint.hostname not in {"localhost", "127.0.0.1", "::1"}
                                    or local.name != row["content"] or not _readable(local)
                                    or not _allowed_qq_file(local)):
                                return {"code": "STORE_UNAVAILABLE"}
                            with local.open("rb") as source:
                                _read_into(source, destination, max_bytes, expected)
                    else:
                        _save_state(store, raw_id, "UNAVAILABLE")
                        return {"code": "CONFLICT"}
                except AttachmentHTTPError as error:
                    if not _is_gone(error, renewed=bool(renewed), can_renew=_can_renew(row, locator, napcat_call)):
                        raise
                    _save_state(store, raw_id, "UNAVAILABLE")
                    LOGGER.warning("消息原件取不回来了，不再重试 raw_id=%s（%s）", raw_id, error)
                    return {"code": "CONFLICT"}
            if not _readable(destination):
                return {"code": "STORE_UNAVAILABLE"}
            if not _save_state(store, raw_id, "DOWNLOADED", str(destination)):
                destination.unlink(missing_ok=True)
                return {"code": "REF_NOT_FOUND"}
            return str(destination)
        except (AttachmentError, NapCatError, OSError, ValueError, sqlite3.Error) as error:
            LOGGER.warning("读取或下载消息原件失败 raw_id=%s（%s）", raw_id, error)
            return {"code": "STORE_UNAVAILABLE"}


def _retry_due(failures: dict[str, tuple[int, float]], raw_id: str, now: float) -> bool:
    """到了该再试的时间（或者从没失败过）才返回 True。"""
    entry = failures.get(raw_id)
    return entry is None or now >= entry[1]


def _note_result(failures: dict[str, tuple[int, float]], raw_id: str, failed: bool, now: float) -> None:
    """记一次结果：连续失败就按档拉长间隔，成功或已有定论就清掉。"""
    if not failed:
        failures.pop(raw_id, None)
        return
    count = failures.get(raw_id, (0, 0.0))[0] + 1
    failures[raw_id] = (count, now + BACKOFF_SECONDS[min(count, len(BACKOFF_SECONDS)) - 1])


def prefetch_small_files(
    store: Any, settings: Any, napcat_call: Callable, stopped: threading.Event,
    *, clock: Callable[[], float] = time.monotonic,
) -> None:
    """Walk persisted raw records so catch-up, live events and pre-existing rows share a cache."""
    # Prioritize documents over QQ media URLs, which can take a full timeout each.
    # Each pass advances independently to avoid starving media in a busy group.
    cursors = {"file": 0, "media": 0}
    # 连续失败的记录（服务端出错、网络不通、NapCat 没应答）越试越稀，不再每轮都撞一遍。
    failures: dict[str, tuple[int, float]] = {}
    while not stopped.is_set():
        try:
            found = False
            for lane in cursors:
                with store._connect() as connection:
                    rows = connection.execute(
                        "SELECT rowid,raw_id FROM raw_records WHERE rowid>? AND source='qq' AND kind='file'"
                        " AND (json_extract(locator,'$.kind')='file')=? AND download_state='NOT_DOWNLOADED'"
                        " AND CAST(json_extract(locator,'$.size') AS INTEGER) BETWEEN 1 AND ?"
                        " ORDER BY rowid LIMIT 4",
                        (cursors[lane], lane == "file", max(1, settings.attachment_max_mb) * 1024 * 1024),
                    ).fetchall()
                for row in rows:
                    if stopped.is_set():
                        return
                    found = True
                    cursors[lane] = row["rowid"]
                    if not _retry_due(failures, row["raw_id"], clock()):
                        continue
                    result = ask_download_file(store, row["raw_id"], settings=settings, authorized=True,
                                               napcat_call=napcat_call, prefetch=True)
                    _note_result(failures, row["raw_id"], isinstance(result, dict)
                                 and result.get("code") == "STORE_UNAVAILABLE", clock())
            if found:
                continue
            cursors = dict.fromkeys(cursors, 0)
        except sqlite3.Error:
            LOGGER.exception("扫描待下载附件失败")
        stopped.wait(15)
