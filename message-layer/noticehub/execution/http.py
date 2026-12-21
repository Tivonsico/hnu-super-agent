"""SuperDot HTTP handlers for execution."""

from __future__ import annotations

import re
import logging
import shutil
import sqlite3
import urllib.parse
from html import escape
from pathlib import Path

from noticehub.execution.managed import ManagedExecutionHost


LOGGER = logging.getLogger(__name__)

_ARTIFACT_PREVIEW_TYPES = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
}


class ExecutionRoutes:
    def _route_reconnect_execution(self, path: str) -> None:
        if not self._product_host_allowed():
            return
        if not self._is_local_workbench():
            self._json(403, {"error": "请在运行 SuperDot 的电脑上重连。"})
            return
        try:
            self._product_body()
        except ValueError:
            self._json(400, {"code": "INVALID_INPUT"})
            return
        host = self.server.execution
        if not isinstance(host, ManagedExecutionHost):
            self._json(409, {"error": "此执行服务由外部程序管理。"})
            return
        host.connect()
        self._json(202, {"startup": host.startup_status()})

    def _route_get_execution_status(self, path: str) -> None:
        try:
            queue = self.store.package_delivery_status()
        except sqlite3.Error:
            LOGGER.exception("读取消息包队列状态失败")
            queue = None
        host = self.server.execution
        startup = host.startup_status() if isinstance(host, ManagedExecutionHost) else None
        self._json(200, {
            "startup": startup,
            "model_enabled": self.server.settings.llm_enabled,
            "configured": self.server.execution.configured,
            "artifacts_available": bool(self.server.execution.configured and self.server.execution_data_root),
            "queue": queue,
        })

    def _route_open_worker(self, path: str) -> None:
        if not self._product_host_allowed():
            return
        try:
            ticket_id = self._product_body().get("ticket_id")
            if not isinstance(ticket_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", ticket_id):
                raise ValueError
        except ValueError:
            self._json(400, {"code": "INVALID_INPUT"})
            return
        execution = self.server.execution
        status, data = execution.request("/api/tickets/" + ticket_id)
        if status != 200:
            self._json(status, data)
            return
        worker = next((ref["id"] for node in reversed(data["ticket"]["nodes"]) if node["kind"] == "session"
                       for ref in node["refs"] if ref.get("role") == "worker" and ref.get("kind") == "session"), None)
        if worker != "worker-" + ticket_id:
            self._json(404, {"code": "REF_NOT_FOUND"})
            return
        query = urllib.parse.urlencode({"id": worker})
        status, link = execution.request("/superdot-session/open?" + query, {})
        if status != 200 or not isinstance(link.get("fragment"), str):
            self._json(status if status >= 400 else 502, {"code": link.get("code", "DSH_UNAVAILABLE")})
            return
        url = execution.base_url + "/superdot-session?" + query + "#" + link["fragment"]
        self._json(200, {"code": "OK", "url": url})

    def _route_get_artifact(self, path: str) -> None:
        from noticehub.execution.office_preview import OFFICE_EXTENSIONS, OfficePreviewError, open_office_preview
        from noticehub.execution.web import open_artifact, open_artifact_in_default_app

        if not self._product_host_allowed():
            return
        query = urllib.parse.urlsplit(self.path).query.split("&")
        if "open=1" in query:
            status, result = open_artifact_in_default_app(
                self.server.execution, self.server.execution_data_root, path,
            )
            self._json(status, result)
            return
        status, result = open_artifact(self.server.execution, self.server.execution_data_root, path)
        if status != 200:
            self._json(status, result)
            return
        filename, file, size = result
        suffix = Path(filename).suffix.lower()
        if suffix in OFFICE_EXTENSIONS and "preview=1" in query and "download=1" not in query:
            try:
                with file, open_office_preview(file, suffix, size) as (preview, preview_size):
                    self._send_artifact(Path(filename).with_suffix(".pdf").name, preview, preview_size, "application/pdf")
            except OfficePreviewError as error:
                self._html(
                    '<!doctype html><html lang="zh"><meta charset="utf-8"><title>成果预览</title>'
                    '<p>' + escape(str(error)) + '</p><a href="?download=1">下载原件</a></html>',
                    status=error.status,
                )
            return
        preview_type = _ARTIFACT_PREVIEW_TYPES.get(suffix)
        inline = preview_type is not None and "download=1" not in query
        with file:
            self._send_artifact(filename, file, size, preview_type if inline else None)

    def _send_artifact(self, filename, file, size, preview_type) -> None:
        disposition = "inline" if preview_type else "attachment"
        try:
            self.send_response(200)
            self.send_header("Content-Type", preview_type or "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.send_header("Content-Disposition", disposition + "; filename*=UTF-8''" + urllib.parse.quote(filename))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            shutil.copyfileobj(file, self.wfile, 64 * 1024)
        except (ConnectionError, OSError):
            self.close_connection = True

    def _route_read_workbench_notice(self, path: str) -> None:
        def mark_read():
            notice_id = self._product_body().get("id")
            self.server.desktop_pet.mark_notice_read(notice_id)
            return {"code": "OK", "id": notice_id}

        self._product_response(mark_read, {"OK": 200})

    def _route_execution_proxy(self, path: str) -> None:
        from noticehub.execution.web import ABILITY_PREFIX, MAX_MEMORY_BODY_BYTES, forward

        if not self._product_host_allowed():
            return
        limit = 2 * 1024 * 1024
        if self.command == "POST":
            if path == "/api/memory" or path.startswith(ABILITY_PREFIX):
                limit = MAX_MEMORY_BODY_BYTES
            origin = self.headers.get("Origin")
            host = self.headers.get("Host", "")
            if origin and origin not in {"http://" + host, "https://" + host}:
                self._json(403, {"code": "AUTHORIZATION_REQUIRED"})
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._json(400, {"code": "INVALID_INPUT"})
                return
            if length > limit:
                self._drain_oversized_body(length)
                self.close_connection = True
                self._json(413, {"code": "INVALID_INPUT"})
                return
        status, result = forward(
            self.server.execution, self.command, path, self.path,
            lambda **kwargs: self._product_body(max_bytes=kwargs.get("max_bytes", limit)),
            model_enabled=self.server.settings.llm_enabled,
        )
        if status == 200 and self.command == "GET" and path.startswith("/api/tickets"):
            self._add_ticket_conversations(path, result)
        if status == 200 and self.command == "GET" and path == "/api/notifications":
            if isinstance(result.get("items"), list):
                # Job failures must remain reachable on their ticket/package after the banner is read.
                if urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("state") == ["pending"]:
                    result["errors"] = [n for n in result["items"] if isinstance(n, dict) and n.get("code") == "ERROR"]
                try:
                    result["items"] = self.store.unread_notices(result["items"])
                except sqlite3.Error:
                    self._json(503, {"code": "STORE_UNAVAILABLE"})
                    return
            if urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("state") == ["pending"]:
                from noticehub.web.desktop_pet import reminder_tickets, work_order_reminders

                result["reminders"] = []
                if result.get("items"):
                    tickets_status, tickets = self.server.execution.request("/api/tickets")
                    if tickets_status == 200 and isinstance(tickets.get("items"), list):
                        try:
                            result["reminders"] = work_order_reminders(
                                self.store, reminder_tickets(tickets["items"]), result["items"],
                                self.server.desktop_pet.preferences(),
                            )
                        except sqlite3.Error:
                            self._json(503, {"code": "STORE_UNAVAILABLE"})
                            return
            desktop_notice_id = self.server.desktop_pet.active_notice_id()
            if desktop_notice_id:
                result["desktop_notice_id"] = desktop_notice_id
        self._json(status, result)


    def _inbox_package_outcomes(self, ids, reported):
        execution = self.server.execution
        requested = set(ids)
        outcomes = dict(reported)
        linked = {}
        status, data = execution.request("/api/tickets")
        if status == 200 and isinstance(data.get("items"), list):
            for entry in data["items"]:
                ticket = entry.get("ticket") if isinstance(entry, dict) else None
                if not isinstance(ticket, dict) or not isinstance(ticket.get("ticket_id"), str):
                    continue
                refs = ticket.get("package_refs")
                if not isinstance(refs, list):
                    continue
                package_ids = {ref["id"] for ref in refs if isinstance(ref, dict) and isinstance(ref.get("id"), str)}
                for package_id in requested.intersection(package_ids):
                    linked.setdefault(package_id, []).append(
                        {"id": ticket["ticket_id"], "title": str(ticket.get("title") or "查看工单")},
                    )
                    outcomes.setdefault(package_id, "linked")
        if requested - outcomes.keys():
            status, data = execution.request("/api/notifications?state=pending")
            if status == 200 and isinstance(data.get("items"), list):
                for notice in data["items"]:
                    if isinstance(notice, dict) and notice.get("code") == "ERROR":
                        ref = notice.get("package_ref")
                        package_id = ref.get("id") if isinstance(ref, dict) else None
                        if isinstance(package_id, str) and package_id in requested:
                            outcomes.setdefault(package_id, "failed")
        return outcomes, linked

    def _add_ticket_conversations(self, path: str, result: dict) -> None:
        entries = result.get("items") if path == "/api/tickets" else [result]
        if not isinstance(entries, list):
            return
        refs = []
        for entry in entries:
            ticket = entry.get("ticket") if isinstance(entry, dict) else None
            packages = ticket.get("package_refs") if isinstance(ticket, dict) else None
            if not isinstance(packages, list):
                continue
            ids = [ref["id"] for ref in packages
                   if isinstance(ref, dict) and isinstance(ref.get("id"), str)]
            if ids:
                refs.append((entry, ids))
        if not refs:
            return
        try:
            names = self.store.package_conversations([id_ for _, ids in refs for id_ in ids])
        except sqlite3.Error:
            LOGGER.warning("工单会话名称暂不可用", exc_info=True)
            return
        aliases = self.server.settings.group_aliases
        for entry, ids in refs:
            entry["available_package_ids"] = [id_ for id_ in ids if id_ in names]
            source = next((names[id_] for id_ in ids if id_ in names), None)
            if source:
                alias = aliases.get(source["id"]) if source["source"] == "qq" else None
                entry["source_conversation"] = {**source, "name": alias or source["name"]}
