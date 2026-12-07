"""SuperDot 路由、处理器和鉴权次序。"""

from __future__ import annotations

import ast
import inspect
import json
import unittest
from io import BytesIO
from textwrap import dedent
from unittest.mock import MagicMock, Mock, patch

from noticehub.execution.client import ExecutionHost
from noticehub.execution.web import forward
from noticehub.web import routes, webapp

# 产品路由的精确清单。增删入口时同步检查公开权限和客户端依赖。
EXPECTED_GET = {
    "/api/desktop-pet/state",
    "/api/settings/reminders",
    "/api/settings/desktop-pet",
    "/api/settings/screening",
    "/",
    "/api/app/qr.png",
    "/api/artifacts/<id>",
    "/api/backup",
    "/api/chaoxing/cookie/status",
    "/api/chaoxing/courses",
    "/api/chaoxing/status",
    "/api/config/audit",
    "/api/dingtalk/groups",
    "/api/dingtalk/status",
    "/api/execution/status",
    "/api/firewall/status",
    "/api/groups/suggest",
    "/api/health",
    "/api/history/fetch/status",
    "/api/history/groups",
    "/api/hosting/status",
    "/api/inbox",
    "/api/inbox/image",
    "/api/lab/rules",
    "/api/memory",
    "/api/memory/settings",
    "/api/memory/abilities",
    "/api/memory/abilities/<id>",
    "/api/memory/entries",
    "/api/memory/notes/<id>",
    "/api/meta",
    "/api/napcat/doctor",
    "/api/napcat/groups",
    "/api/napcat/install/status",
    "/api/napcat/qrcode",
    "/api/napcat/status",
    "/api/notices",
    "/api/notifications",
    "/api/onboarding",
    "/api/overview",
    "/api/packages/<id>",
    "/api/pair/info",
    "/api/pair/pending",
    "/api/pair/status",
    "/api/ping",
    "/api/qq/conversations",
    "/api/qq/groups/status",
    "/api/router/orders",
    "/api/router/queue",
    "/api/selfcheck",
    "/api/settings",
    "/api/settings/ui",
    "/api/settings/package-rule",
    "/api/setup/status",
    "/api/sync/info",
    "/api/sync/qr.png",
    "/api/sync/test",
    "/api/tasks",
    "/api/tickets",
    "/api/tickets/<id>",
    "/api/tunnel/status",
    "/api/wechat/groups",
    "/api/wechat/status",
    "/api/work-orders",
    "/api/work-orders/events",
    "/calendar",
    "/calendar.ics",
    "/floatball",
    "/floatball.html",
    "/health",
    "/icon.svg",
    "/index.html",
    "/js/*",
    "/manifest.webmanifest",
    "/setup",
    "/sw.js",
    "/whale/hello.png",
    "/whale/done.png",
    "/whale/inbox.png",
    "/whale/settings.png",
    "/whale/pat.gif",
    "/whale/brand-still.png", "/whale/brand-react.gif", "/whale/key-token.png",
    "/whale/inbox-checklist.png", "/whale/guide-wave.png",
    "/workbench.css",
}
EXPECTED_POST = {
    "/api/desktop-pet/action",
    "/api/settings/reminders",
    "/api/settings/desktop-pet",
    "/api/settings/screening",
    "/api/chaoxing/auto_cookie",
    "/api/chaoxing/cookie/validate",
    "/api/dingtalk/scan",
    "/api/dsh/session",
    "/api/firewall/allow",
    "/api/history/fetch",
    "/api/history/fetch/cancel",
    "/api/inbox/archive",
    "/api/hosting/start",
    "/api/hosting/stop",
    "/api/inbox/manual",
    "/api/inbox/promote",
    "/api/lab/rules",
    "/api/memory",
    "/api/memory/settings",
    "/api/memory/abilities/<id>/entries/<id>",
    "/api/napcat/autosetup",
    "/api/napcat/connect",
    "/api/napcat/install",
    "/api/napcat/launch",
    "/api/napcat/restart",
    "/api/notifications/<id>/{handle,retry}",
    "/api/onboarding/accept",
    "/api/packages",
    "/api/pair/approve",
    "/api/pair/deny",
    "/api/pair/pending/clear",
    "/api/pair/public",
    "/api/pair/start",
    "/api/raw/attachments",
    "/api/raw/batch",
    "/api/raw/download",
    "/api/router/decide",
    "/api/session/exchange",
    "/api/settings",
    "/api/settings/ui",
    "/api/settings/package-rule",
    "/api/settings/test-push",
    "/api/subscriptions",
    "/api/tasks/<id>",
    "/api/tasks/create",
    "/api/tasks/pin",
    "/api/tasks/urgent",
    "/api/tickets/actions",
    "/api/tunnel/start",
    "/api/tunnel/stop",
    "/api/wechat/scan",
    "/api/work-orders/action",
    "/api/work-orders/worker",
}

# 桌宠桥接在分派后检查独立的本机令牌，其余路由按网页会话鉴权。
PUBLIC_GET = {
    "/api/desktop-pet/state",
    "/health", "/api/health", "/manifest.webmanifest", "/icon.svg", "/sw.js",
    "/api/onboarding", "/api/pair/status", "/api/ping", "/workbench.css", "/whale/hello.png", "/whale/done.png",
    "/whale/inbox.png", "/whale/settings.png", "/whale/pat.gif",
    "/whale/brand-still.png", "/whale/brand-react.gif", "/whale/key-token.png",
    "/whale/inbox-checklist.png", "/whale/guide-wave.png",
}
PUBLIC_POST = {"/api/desktop-pet/action", "/api/onboarding/accept", "/api/pair/start", "/api/session/exchange"}

ALIASES = (
    ("GET", "/health", "/api/health"),
    ("GET", "/floatball", "/floatball.html"),
    ("GET", "/", "/index.html"),
    ("POST", "/api/tunnel/start", "/api/pair/public"),
    ("POST", "/api/hosting/start", "/api/hosting/stop"),
)


def _table(method: str) -> dict:
    return routes.GET_ROUTES if method == "GET" else routes.POST_ROUTES


def _labels(method: str) -> set:
    """表项 + 模式项登记名，合起来就是「分派 path 清单」。"""
    table = _table(method)
    patterns = routes.GET_PATTERN_ROUTES if method == "GET" else routes.POST_PATTERN_ROUTES
    return set(table) | {label for *_rest, label in patterns}


def _handler_src(name: str) -> str:
    # 以实际 Handler 的 MRO 找实现，覆盖各业务 mixin。
    return dedent(inspect.getsource(getattr(webapp._Handler, name)))


def _handler_node(name: str) -> ast.FunctionDef:
    node, = ast.parse(_handler_src(name)).body
    assert isinstance(node, ast.FunctionDef)
    return node


class RoutesTableTests(unittest.TestCase):
    def test_product_routes_are_exact(self) -> None:
        self.assertEqual(_labels("GET"), EXPECTED_GET)
        self.assertEqual(_labels("POST"), EXPECTED_POST)

    def test_every_registered_handler_exists(self) -> None:
        for method, patterns in (("GET", routes.GET_PATTERN_ROUTES), ("POST", routes.POST_PATTERN_ROUTES)):
            names = {handler for handler, _ in _table(method).values()}
            names.update(handler for _, handler, _, _ in patterns)
            for name in names:
                with self.subTest(method=method, handler=name):
                    self.assertTrue(callable(getattr(webapp._Handler, name)))

    def test_alias_groups_share_one_handler(self) -> None:
        for method, first, second in ALIASES:
            with self.subTest(pair=(first, second)):
                table = _table(method)
                self.assertEqual(table[first][0], table[second][0])

    def test_public_routes_are_exactly_the_pre_auth_ones(self) -> None:
        public_get = {path for path, (_, public) in routes.GET_ROUTES.items() if public}
        public_post = {path for path, (_, public) in routes.POST_ROUTES.items() if public}
        self.assertEqual(public_get, PUBLIC_GET)
        self.assertEqual(public_post, PUBLIC_POST)
        self.assertEqual(
            [(prefix, public, label) for prefix, _, public, label in routes.GET_PATTERN_ROUTES],
            [
                ("/js/", True, "/js/*"),
                ("/api/packages/", False, "/api/packages/<id>"),
                ("/api/tickets/", False, "/api/tickets/<id>"),
                ("/api/memory/abilities/", False, "/api/memory/abilities/<id>"),
                ("/api/memory/notes/", False, "/api/memory/notes/<id>"),
                ("/api/artifacts/", False, "/api/artifacts/<id>"),
            ],
        )

    def test_post_patterns_match_tasks_notification_replies_and_ability_corrections(self) -> None:
        self.assertNotIn("/api/tasks/<id>", routes.POST_ROUTES)  # 不能按字面量登记
        self.assertEqual(
            [(prefix, public, label) for prefix, _, public, label in routes.POST_PATTERN_ROUTES],
            [
                ("/api/tasks/", False, "/api/tasks/<id>"),
                ("/api/notifications/", False, "/api/notifications/<id>/{handle,retry}"),
                ("/api/memory/abilities/", False, "/api/memory/abilities/<id>/entries/<id>"),
            ],
        )
        self.assertEqual(routes.match_pattern("POST", "/api/tasks/7"), ("_route_post_tasks", False))
        self.assertEqual(
            routes.match_pattern("POST", "/api/notifications/note-1/handle"), ("_route_execution_proxy", False),
        )
        self.assertIsNone(routes.match_pattern("POST", "/api/tasks"))
        self.assertIsNone(routes.match_pattern("POST", "/api/meta"))

    def test_js_prefix_miss_falls_back_to_auth(self) -> None:
        """GET /js/ 未命中必须返回 False，让调用方继续走鉴权/404，不能回空响应。"""
        body = _handler_src("_route_get_js")
        self.assertIn("return True", body)
        self.assertIn("return False", body)


class AbilityCorrectionProxyTests(unittest.TestCase):
    def test_ability_correction_forwards_valid_ids_and_preserves_conflict(self) -> None:
        request_path = "/api/memory/abilities/slides/entries/%77ording"
        payload = {"expected_text": "旧" * 14000, "text": "新" * 14000}
        conflict = (409, {"code": "CONFLICT"})
        execution = Mock()
        read_body = Mock(return_value=payload)
        execution.request.return_value = conflict

        self.assertEqual(forward(execution, "POST", request_path, request_path, read_body), conflict)
        read_body.assert_called_once_with(max_bytes=16 * 1024 * 1024)
        execution.request.assert_called_once_with("/api/memory/abilities/slides/entries/wording", payload)

    def test_oversized_correction_stops_before_forwarding(self) -> None:
        execution = Mock()
        path = "/api/memory/abilities/slides/entries/wording"
        payload = {"expected_text": "旧结论", "text": "\n" * (4 * 1024 * 1024)}

        self.assertEqual(forward(execution, "POST", path, path, lambda **_: payload),
                         (400, {"code": "MEMORY_TOO_LARGE"}))
        execution.request.assert_not_called()

    def test_invalid_ability_correction_path_stops_before_forwarding(self) -> None:
        execution, read_body = Mock(), Mock()
        for suffix in ("slides/entries/%2E%2E", "%2Fslides/entries/wording"):
            with self.subTest(suffix=suffix):
                path = "/api/memory/abilities/" + suffix
                self.assertEqual(forward(execution, "POST", path, path, read_body), (400, {"code": "INVALID_INPUT"}))
        execution.request.assert_not_called()
        read_body.assert_not_called()


class WorkerActionProxyTests(unittest.TestCase):
    def test_notification_retry_keeps_its_own_endpoint(self):
        execution = Mock()
        path = "/api/notifications/example/retry"
        execution.request.return_value = (200, {"code": "REPLAYED", "id": "example"})
        self.assertEqual(forward(execution, "POST", path, path, lambda: {}), execution.request.return_value)
        execution.request.assert_called_once_with(path, {})

    def test_unknown_notification_action_is_not_forwarded(self):
        execution = Mock()
        path = "/api/notifications/example/resubmit"
        self.assertEqual(forward(execution, "POST", path, path, lambda: {}), (404, {"code": "REF_NOT_FOUND"}))
        execution.request.assert_not_called()

    def test_worker_writes_have_a_separate_timeout(self):
        execution = ExecutionHost("http://127.0.0.1:1")
        with patch.object(execution.opener, "open", side_effect=TimeoutError) as send:
            execution.request("/api/tickets")
            read_timeout = send.call_args.kwargs["timeout"]
            for path in ("/api/tickets/actions", "/api/notifications/example/handle"):
                execution.request(path, {})
                self.assertGreater(send.call_args.kwargs["timeout"], read_timeout)


class MemoryReadProxyTests(unittest.TestCase):
    def test_memory_read_accepts_markdown_and_exceptions_with_separate_budgets(self) -> None:
        body = {"code": "OK", "markdown": "x" * 95, "exceptions": [{"entry_id": "example"}]}
        encoded = json.dumps(body).encode()
        self.assertLess(len(encoded), 256)
        self.assertGreater(len(encoded), 128)
        execution = ExecutionHost("http://127.0.0.1:1")

        def open_response(*args, **kwargs):
            response = MagicMock()
            response.__enter__.return_value = response
            response.getcode.return_value = 200
            response.read.side_effect = BytesIO(encoded).read
            return response

        with patch("noticehub.execution.client.RESPONSE_LIMIT", 128), patch.object(execution.opener, "open", open_response):
            self.assertEqual(execution.request("/api/memory"), (200, body))
            too_large = (502, {"code": "INVALID_EXECUTION_RESPONSE"})
            self.assertEqual(execution.request("/api/memory", {"markdown": "draft"}), too_large)
            self.assertEqual(execution.request("/api/memory/abilities/slides"), too_large)


class DispatchStructureTests(unittest.TestCase):
    def test_dispatch_methods_have_no_hand_written_path_branches(self) -> None:
        for name in ("do_GET", "do_POST"):
            with self.subTest(method=name):
                leftovers = []
                for sub in ast.walk(_handler_node(name)):
                    if isinstance(sub, ast.If):
                        text = ast.unparse(sub.test)
                        if "path" in text and ("==" in text or " in " in text or "startswith" in text):
                            leftovers.append(text)
                if name == "do_POST":
                    # Framework 模式的写操作禁用检查也受网页鉴权保护。
                    gate, = [test for test in leftovers if "napcat_mode" in test]
                    gate_node = ast.parse(gate, mode="eval").body
                    self.assertIsInstance(gate_node, ast.BoolOp)
                    membership = gate_node.values[-1]
                    self.assertIsInstance(membership, ast.Compare)
                    self.assertEqual(ast.unparse(membership.left), "path")
                    self.assertIsInstance(membership.ops[0], ast.In)
                    self.assertEqual(ast.literal_eval(membership.comparators[0]), {
                        "/api/napcat/install", "/api/napcat/launch", "/api/napcat/restart",
                        "/api/napcat/autosetup", "/api/hosting/start", "/api/hosting/stop",
                    })
                    body = _handler_src(name)
                    self.assertLess(body.index("self._authorized()"), body.index("napcat_mode"))
                    leftovers.remove(gate)
                self.assertEqual(leftovers, [], "业务路径应登记在路由表")

    def test_dispatch_uses_tables_and_patterns(self) -> None:
        for method in ("GET", "POST"):
            with self.subTest(method=method):
                body = _handler_src(f"do_{method}")
                self.assertIn(f"routes.{method}_ROUTES.get(path)", body)
                self.assertEqual(body.count(f'routes.match_pattern("{method}", path)'), 1)

    def test_auth_gate_sits_between_public_and_private_dispatch(self) -> None:
        for name in ("do_GET", "do_POST"):
            with self.subTest(method=name):
                body = _handler_src(name)
                public_at = body.index("entry[1]")
                auth_at = body.index("self._authorized()")
                private_at = body.index("getattr(self, entry[0])(path)", auth_at)
                self.assertLess(public_at, auth_at)
                self.assertLess(auth_at, private_at)
                self.assertIn("getattr(self, pattern[0])(path)", body[auth_at:])
                if name == "do_GET":
                    self.assertIn("pattern[1] and getattr(self, pattern[0])(path)", body[:auth_at])
                    self.assertIn("not pattern[1]", body[auth_at:])
                else:
                    self.assertNotIn("getattr(self, pattern[0])(path)", body[:auth_at])


class AliasBehaviourTests(unittest.TestCase):
    def test_tunnel_confirm_gate_only_applies_to_the_new_path(self) -> None:
        body = _handler_src("_route_post_api_tunnel_start")
        self.assertIn('path == "/api/tunnel/start"', body)
        # 请求体只能读一次，所以确认闸改成 handler 自己比对 payload；
        # 但「只对新路径要确认」这条没变：path 判断必须排在 confirm 判断前面。
        self.assertLess(body.index('path == "/api/tunnel/start"'), body.index('payload.get("confirm") is not True'))

    def test_hosting_alias_keeps_path_identity(self) -> None:
        self.assertIn('path.endswith("/start")', _handler_src("_route_post_api_hosting_start"))


if __name__ == "__main__":
    unittest.main()
