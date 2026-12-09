"""HTTP client for the SuperDot execution host."""

from __future__ import annotations

import http.client
import json
from copy import deepcopy
from threading import Lock
from time import monotonic
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

REQUEST_TIMEOUT = 5
WORKER_ACTION_TIMEOUT = 180
LIST_TTL = 3
LIST_PATHS = ("/api/tickets", "/api/notifications", "/api/notifications?state=pending", "/api/notifications?state=handled")
RESPONSE_LIMIT = 8 * 1024 * 1024


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ExecutionHost:
    def __init__(self, base_url: str, token: str = "") -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self._list_locks = {path: Lock() for path in LIST_PATHS}
        self._cache_lock = Lock()
        self._list_cache = {}
        self._generation = 0
        self.opener = build_opener(ProxyHandler({}), _NoRedirect())
        if self.base_url:
            parts = urlsplit(self.base_url)
            if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None
                    or parts.query or parts.fragment or parts.path):
                raise ValueError("NOTICEHUB_EXECUTION_URL 必须是执行宿主的 HTTP(S) 源地址")
            parts.port  # 验证配置中的端口格式与范围

    @property
    def configured(self) -> bool:
        return bool(self.base_url)

    def request(self, path: str, payload: dict | None = None, *, extra_headers: dict[str, str] | None = None, method: str | None = None) -> tuple[int, dict]:
        if not self.configured:
            return 503, {"code": "EXECUTION_NOT_CONFIGURED"}
        verb = method or ("POST" if payload is not None else "GET")
        options = {"extra_headers": extra_headers, "method": method}
        if verb == "GET" and path in self._list_locks and not extra_headers:
            with self._list_locks[path]:
                with self._cache_lock:
                    cached = self._list_cache.get(path)
                    if cached and cached[0] > monotonic():
                        return 200, deepcopy(cached[1])
                    generation = self._generation
                status, body = self._request(path, payload, **options)
                with self._cache_lock:
                    if status == 200 and generation == self._generation:
                        self._list_cache[path] = (monotonic() + LIST_TTL, deepcopy(body))
                return status, body
        if verb != "GET" and (path == "/api/router/notify" or path.startswith(("/api/tickets", "/api/notifications"))):
            self.invalidate_lists()
            try:
                return self._request(path, payload, **options)
            finally:
                self.invalidate_lists()
        return self._request(path, payload, **options)

    def invalidate_lists(self):
        with self._cache_lock:
            self._generation += 1
            self._list_cache.clear()

    def _request(self, path: str, payload: dict | None = None, *, extra_headers: dict[str, str] | None = None, method: str | None = None) -> tuple[int, dict]:
        if not self.configured:
            return 503, {"code": "EXECUTION_NOT_CONFIGURED"}
        headers = {"Accept": "application/json", **(extra_headers or {})}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            request = Request(self.base_url + path, data=data, headers=headers, method=method)
            # 顶层正文和全局例外列表各有一个响应预算。
            limit = 2 * RESPONSE_LIMIT if path == "/api/memory" and request.get_method() == "GET" else RESPONSE_LIMIT
            try:
                waits_for_worker = request.get_method() == "POST" and (
                    path == "/api/tickets/actions" or path.startswith("/api/notifications/") and path.endswith("/handle")
                )
                response = self.opener.open(request, timeout=WORKER_ACTION_TIMEOUT if waits_for_worker else REQUEST_TIMEOUT)
            except HTTPError as error:
                if not 400 <= error.code <= 599:
                    error.close()
                    return 502, {"code": "INVALID_EXECUTION_RESPONSE"}
                response = error
            with response:
                raw = response.read(limit + 1)
                status = response.getcode()
        except (OSError, http.client.HTTPException):
            return 503, {"code": "EXECUTION_UNAVAILABLE"}
        try:
            body = json.loads(raw) if len(raw) <= limit else None
        except (ValueError, RecursionError):
            body = None
        if not isinstance(body, dict):
            return 502, {"code": "INVALID_EXECUTION_RESPONSE"}
        return status, body
