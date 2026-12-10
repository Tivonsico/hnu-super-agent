from __future__ import annotations
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock
from noticehub.platform.config import Settings
from noticehub.receivers.qq.group_suggest import heuristic_for_source, suggest
from noticehub.storage.sqlite.store import Store
from noticehub.web.webapp import TaskWebServer

GROUPS = [{"group_id": "1", "group_name": "计算机课程群"}, {"group_id": "2", "group_name": "二手交易群"}]

class GroupSuggestTest(unittest.TestCase):
    def setUp(self):
        self.settings = Settings(llm_enabled=True, llm_backend="codebuddy", llm_timeout=1)

    def test_suggest_returns_keyword_result_when_llm_is_enabled(self):
        # 模型分类已移除（更新日志「群务台已移除模型摘要、推荐、分类…」，qq_digest.run_codebuddy 也不存在了）：原用例验证「模型异常时回落关键词」，现改为直接验证 suggest() 的关键词分类结果，断言不变。
        result = suggest(self.settings, GROUPS)
        self.assertEqual(result["source"], "heuristic"); self.assertEqual(result["groups"][0]["category"], "course"); self.assertTrue(result["groups"][0]["suggested"])

    def test_suggest_keeps_every_group(self):
        # 模型分类已移除（更新日志「群务台已移除模型摘要、推荐、分类…」，qq_digest.run_codebuddy 也不存在了）：原用例验证「模型返回垃圾时回落关键词且不丢群」，现改为直接验证关键词分类返回全部群，断言不变。
        result = suggest(self.settings, GROUPS)
        self.assertEqual(result["source"], "heuristic"); self.assertEqual(len(result["groups"]), 2)

    def test_external_groups_use_keyword_heuristics_without_network(self):
        # 模型分类已移除，suggest_for_source(settings, source, groups) 已由 heuristic_for_source(source, groups) 取代：只改调用方式，继续锁定微信外部群按关键词分类、逐群带 heuristic 来源且不发网络请求。
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("关键词分类不应发起网络请求")):
            result = heuristic_for_source("wechat", [
                {"id": "course-1", "name": "教务课程通知群"},
                {"id": "activity-1", "name": "社团活动群"},
            ])
        self.assertEqual(result["source"], "heuristic")
        self.assertEqual([item["source"] for item in result["groups"]], ["heuristic", "heuristic"])
        self.assertTrue(all(item["suggested"] for item in result["groups"]))

    def test_external_dingtalk_groups_share_one_heuristic_result(self):
        # 模型分类已移除（`_llm` 已不存在），无法再断言「只调用一次模型」；保留仍成立的部分：钉钉群按 cid 对应到 group_id 且所有群同出一个结果，期望来源由 "llm" 改为 "heuristic"。
        groups = [{"cid": "dt1", "title": "课程通知群"}, {"cid": "dt2", "title": "闲聊群"}]
        result = heuristic_for_source("dingtalk", groups)
        self.assertEqual(result["source"], "heuristic")
        self.assertEqual([item["source"] for item in result["groups"]], ["heuristic", "heuristic"])
        self.assertEqual(result["groups"][0]["group_id"], "dt1")

    def test_http_requires_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "x.sqlite3")
            server = TaskWebServer(Settings(web_host="127.0.0.1", web_port=0, web_token="secret"), store)
            self.assertTrue(server.start()); self.addCleanup(server.stop)
            port = server.server.server_address[1]
            request = urllib.request.Request(f"http://127.0.0.1:{port}/api/groups/suggest")
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(request, timeout=5)
            self.assertEqual(caught.exception.code, 401)

if __name__ == "__main__":
    unittest.main()
