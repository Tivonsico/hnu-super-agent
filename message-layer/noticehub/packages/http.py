"""SuperDot HTTP handlers for packages."""

from __future__ import annotations

import urllib.parse

from noticehub.receivers.chaoxing_work import retry_degraded_details
from noticehub.platform.timeutil import now_local


class PackageRoutes:
    def _route_get_package(self, path: str) -> None:
        package_id = urllib.parse.unquote(path.removeprefix("/api/packages/"))
        self._product_response(
            lambda: retry_degraded_details(self.store.read_package(package_id), self.server.settings, self.store),
            {"OK": 200, "INVALID_INPUT": 400, "REF_NOT_FOUND": 404},
        )

    def _route_post_frontend_package(self, path: str) -> None:
        def submit():
            payload = self._product_body()
            if not self.server.settings.llm_enabled:
                return {"code": "MODEL_DISABLED", "error": "AI 模型已停用，请在设置中启用后提交。"}
            return self.store.submit_frontend_package(payload, now_local())

        self._product_response(
            submit,
            {"QUEUED": 202, "REPLAYED": 200, "INVALID_INPUT": 400, "CONFLICT": 409,
             "REF_NOT_FOUND": 404, "MODEL_DISABLED": 409},
        )
