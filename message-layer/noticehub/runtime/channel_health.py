"""Confirmed channel outages shared by the workbench and desktop pet."""
from __future__ import annotations

import json
from uuid import uuid4

from noticehub.receivers.qq import framework

KEY = "channel_health_alerts"


def alerts(store):
    try:
        saved = json.loads(store.meta_get(KEY, "{}"))
    except (TypeError, ValueError):
        return {}
    if not isinstance(saved, dict):
        return {}
    return {key: value for key, value in saved.items() if isinstance(value, dict)}


class ChannelHealth:
    def __init__(self, store):
        self.store = store
        self.failures = {}

    def check(self, host, probe, stamp):
        current = alerts(self.store)
        updated = dict(current)
        settings = host.settings

        def observe(key, message="", sample=stamp, *, immediate=False):
            if not message:
                self.failures.pop(key, None)
                updated.pop(key, None)
                return
            previous = self.failures.get(key)
            self.failures[key] = sample
            if key in current or immediate or (previous is not None and previous != sample):
                incident = current.get(key) or {"id": uuid4().hex, "since": stamp}
                updated[key] = {**incident, "message": message}

        if settings.group_whitelist and settings.napcat_api_url:
            repair_required = False
            try:
                status = probe(settings, "get_status", 2)
                if not isinstance(status, dict) or not isinstance(status.get("online"), bool):
                    raise ValueError("missing online status")
                message = "" if status["online"] else "QQ 已离线，请在桌面 QQ 登录。"
            except (OSError, ValueError, RuntimeError, AttributeError) as error:
                if settings.windows_napcat_managed:
                    message = "QQ 收取中断。请在 QQ 接入检查 NapCat 和登录状态。"
                else:
                    message = "QQ 收取中断。" + framework.request_error(error)
                repair_required = isinstance(error, framework.DesktopRepairRequired)
            observe("qq", message, immediate=repair_required)
        else:
            observe("qq")

        for key, label, reader in (("wechat", "微信", host._wechat_reader),
                                   ("dingtalk", "钉钉", host._dingtalk_reader)):
            scan = dict(getattr(settings, key + "_status", {}) or {})
            if not getattr(settings, key + "_enabled") or not getattr(settings, key + "_group_whitelist"):
                observe(key)
            elif not reader or not reader.is_alive:
                observe(key, f"{label}监听已停止，请到设置检查接入。")
            elif scan.get("scan_state") == "error":
                observe(key, f"{label}读取失败，请到设置查看扫描结果。", scan.get("last_read_at") or stamp)
            elif scan.get("scan_state") == "idle" and scan.get("last_read_at"):
                observe(key)

        cx = getattr(settings, "chaoxing_status", {})
        reader = host._chaoxing_reader
        if not settings.chaoxing_enabled or not settings.chaoxing_cookie:
            observe("chaoxing")
        elif cx.get("expired"):
            observe("chaoxing", "学习通登录已过期，请到设置重新登录。", immediate=True)
        elif not reader or not reader.thread or not reader.thread.is_alive():
            observe("chaoxing", "学习通同步已停止，请到设置检查接入。")
        elif cx.get("ok"):
            observe("chaoxing")
        elif cx.get("last_error"):
            observe("chaoxing", "学习通连续同步失败，请到设置检查连接。", cx.get("checked_at") or "previous-sync")
        if updated != current:
            self.store.meta_set(KEY, json.dumps(updated, ensure_ascii=False))
