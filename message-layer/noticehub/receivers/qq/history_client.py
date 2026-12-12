"""NapCat(OneBot v11) HTTP 客户端 + 历史补采的公开面。

编排实现在 `noticehub.receivers.qq.history`；这里只做两件事：
1. 提供能直接打 OneBot 接口的客户端（出错时给出能看懂的中文句子）；
2. 把编排层的那几个函数再导出，让调用方与测试统一从 `noticehub.receivers.qq.history_client` 取。
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections import OrderedDict
import urllib.error
import urllib.request
from datetime import datetime
from typing import Any

from noticehub.receivers.qq.history import poll_group_messages, backfill_range, history_to_record
from noticehub.receivers.qq import framework
from noticehub.platform.timeutil import parse_iso

__all__ = ["NapCatError", "NapCatClient", "history_to_record", "poll_group_messages", "backfill_range"]

LOGGER = logging.getLogger(__name__)

# 错误正文截断长度：够看清服务端说了什么，又不至于把日志刷爆。
_DETAIL_LIMIT = 200
_MEMBER_ROLE_TTL = 60
_MEMBER_CACHE_LIMIT = 2048


class NapCatError(RuntimeError):
    """NapCat 调用失败；异常文本本身就是给人看的那句话（含动作名）。"""


def _clip(text: Any) -> str:
    return str(text or "")[:_DETAIL_LIMIT]


class NapCatClient:
    """最小的 OneBot v11 调用器：POST JSON、不重试（重试策略由调用方决定）。"""

    def __init__(self, base_url: str, token: str = "", timeout: int = 15, *, framework_mode: bool = False) -> None:
        self.base_url = str(base_url or "").strip().rstrip("/")
        self.token = str(token or "")
        self.timeout = max(5, int(timeout or 15))
        self.framework_mode = framework_mode
        self._member_roles: OrderedDict[tuple[str, str], tuple[float, str]] = OrderedDict()
        self._member_roles_lock = threading.Lock()

    def _endpoint(self, action: str) -> str:
        return "%s/%s" % (self.base_url, str(action).lstrip("/"))

    def _request(self, action: str, payload: dict) -> dict:
        if not self.base_url:
            if self.framework_mode:
                raise NapCatError(framework.CONNECTION_HELP)
            raise NapCatError("NapCat API 地址为空")
        body = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer %s" % self.token
        request = urllib.request.Request(self._endpoint(action), data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as error:
            if self.framework_mode:
                error.close()
                raise NapCatError(framework.request_error(error)) from error
            detail = ""
            try:
                detail = error.read().decode("utf-8", errors="replace")
            except Exception:  # noqa: BLE001 - 读不出正文也要报出状态码
                detail = ""
            raise NapCatError("%s HTTP %s: %s" % (action, error.code, _clip(detail))) from error
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            if self.framework_mode:
                raise NapCatError(framework.request_error(error)) from error
            raise NapCatError("%s 请求失败: %s" % (action, error)) from error
        try:
            data = json.loads(raw)
        except ValueError as error:
            if self.framework_mode:
                raise NapCatError(framework.request_error(error)) from error
            raise NapCatError("%s 返回不是 JSON: %s" % (action, _clip(raw))) from error
        if not isinstance(data, dict):
            if self.framework_mode:
                raise NapCatError("Framework 返回了无法读取的响应。请检查 OneBot HTTP 服务。")
            raise NapCatError("%s 返回不是 JSON: %s" % (action, _clip(raw)))
        code = data.get("retcode", 0)
        try:
            code = int(code or 0)
        except (TypeError, ValueError):
            code = 0
        if code != 0:
            if self.framework_mode:
                if action == "get_group_msg_history":
                    raise NapCatError("Framework 未能读取该群的历史消息。请确认当前 QQ 账号仍在该群，并检查 Framework 是否支持历史消息接口。")
                raise NapCatError("Framework 未能完成请求。请在「设置 → QQ 接入」中检查连接后重试。")
            detail = data.get("message") or data.get("wording") or data
            raise NapCatError("%s 返回错误: %s" % (action, detail))
        return data

    def call(self, action: str, payload: dict | None = None) -> dict:
        """调一个 OneBot 动作，成功返回**完整响应**（不是只给 data）。"""
        return self._request(str(action), dict(payload or {}))

    def group_history(self, group_id: str, count: int, message_seq: int | None = None) -> list[dict]:
        payload: dict[str, Any] = {"group_id": str(group_id), "count": int(count)}
        if message_seq is not None:
            payload["message_seq"] = int(message_seq)
        response = self.call("get_group_msg_history", payload)
        data = response.get("data")
        if not isinstance(data, dict):
            return []
        messages = data.get("messages")
        if not isinstance(messages, list):
            return []
        return [item for item in messages if isinstance(item, dict)]

    def friend_history(self, user_id: str, count: int, message_seq: int | None = None) -> list[dict]:
        payload: dict[str, Any] = {"user_id": str(user_id), "count": int(count)}
        if message_seq is not None:
            payload["message_seq"] = int(message_seq)
        response = self.call("get_friend_msg_history", payload)
        data = response.get("data")
        if not isinstance(data, dict):
            return []
        messages = data.get("messages")
        if not isinstance(messages, list):
            return []
        return [item for item in messages if isinstance(item, dict)]

    def _history_since(self, fetch_page: Any, count: int, cutoff: datetime) -> list[dict]:
        found: dict[str, dict] = {}
        cursor = None
        while True:
            page = fetch_page(count, cursor)
            if not page:
                return list(found.values())
            dated = [(parse_iso(row.get("time")), row) for row in page]
            dated = [(stamp, row) for stamp, row in dated if stamp is not None]
            previous_keys = set(found)
            found.update((str(row.get("message_id") or row.get("real_id")), row)
                         for stamp, row in dated if stamp >= cutoff)
            if not dated:
                raise NapCatError("群历史缺少消息时间，无法确认补采完整")
            oldest = min(stamp for stamp, _ in dated)
            if oldest < cutoff:
                return list(found.values())
            try:
                next_cursor = min(int(row["message_seq"]) for stamp, row in dated if stamp == oldest)
            except (KeyError, TypeError, ValueError):
                if len(page) < count:
                    return list(found.values())
                raise NapCatError("群历史缺少分页游标，无法确认补采完整") from None
            if cursor is not None and next_cursor >= cursor:
                # 部分 NapCat Framework 实现在已经翻到群/私聊最早一条消息时，会原样重返最后一页。
                # 若本页未引入任何新消息，说明已触达历史起点，直接返回已收集的记录即可，避免整群丢消息。
                if set(found) == previous_keys:
                    return list(found.values())
                raise NapCatError("群历史分页未推进，无法确认补采完整")
            cursor = next_cursor

    def history_since(self, group_id: str, count: int, cutoff: datetime) -> list[dict]:
        return self._history_since(lambda size, seq: self.group_history(group_id, size, seq), count, cutoff)

    def friend_history_since(self, user_id: str, count: int, cutoff: datetime) -> list[dict]:
        return self._history_since(lambda size, seq: self.friend_history(user_id, size, seq), count, cutoff)

    def member_role(self, group_id: str, sender_id: str, fallback: str) -> str:
        if not group_id or not sender_id or not self.base_url:
            return fallback
        key = (group_id, sender_id)
        with self._member_roles_lock:
            cached = self._member_roles.get(key)
            if cached and cached[0] > time.monotonic():
                self._member_roles.move_to_end(key)
                return cached[1]
        try:
            detail = self.call("get_group_member_info", {
                "group_id": group_id, "user_id": sender_id, "no_cache": True,
            }).get("data")
        except NapCatError:
            return fallback
        if (isinstance(detail, dict) and str(detail.get("user_id")) == sender_id
                and str(detail.get("group_id")) == group_id and detail.get("role") in ("admin", "owner", "member")):
            role = detail["role"]
            with self._member_roles_lock:
                self._member_roles[key] = (time.monotonic() + _MEMBER_ROLE_TTL, role)
                self._member_roles.move_to_end(key)
                if len(self._member_roles) > _MEMBER_CACHE_LIMIT:
                    self._member_roles.popitem(last=False)
            return role
        return fallback

    def login_info(self) -> dict:
        response = self.call("get_login_info", {})
        data = response.get("data")
        return data if isinstance(data, dict) else {}
