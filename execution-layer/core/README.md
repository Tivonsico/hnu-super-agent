# hnu-execution

HNU Super Agent 执行层。宿主接管消息包后由 Router 判断去向，Worker 在固定工单对应的 DSH 会话中执行并交付成果，确认后经同一会话筛选 Note 交给 Dreamer。

## 目录结构

```
src/
  types.ts, io.ts, ids.ts                    06 数据类型、绑定与稳定 ID
  ports.ts, files.ts                         外部端口与 superdot 原子文件存储（按路径串行锁）
  tickets.ts, notifications.ts               工单读写合并、通知登记与持久化回执
  message-tools.ts, validate.ts, tools.ts    消息查询/下载工具、业务工具定义与约束校验
  prompts.ts, skills.ts                      角色模板、资料快照与 Skill 按需加载
  orchestrator.ts, durable-queue.ts          工单编排、接管队列、重试与恢复
  confirmed-notes.ts, http.ts                确认后筛选 Note、与 Web 框架解耦的 HTTP 路由
  dsh/loop.ts, dsh/presets.ts, dsh/plugin.ts DSH 会话适配、角色预设与插件入口
prompts/                                     shared / router / worker / turns / note / dreamer
test/                                        85 条静态差分 Benchmark、runner、agent-cli 与可视化 viewer
live/                                        真实模型冒烟脚本（router.mjs / worker.mjs）
```

## 模型请求组装

| 组成 | Router、Worker 与 Dreamer 的实际构成 |
|---|---|
| 系统提示 | 剥离 DSH 原生提示、工具说明与默认运行上下文（含 `working-directory:current`、`subagent:identity`），仅由 `shared.md` 与对应角色模板构成固定唯一系统提示；支持 `<superdot>/resources/templates/` 与插件 `prompts` 覆盖。 |
| 工具列表 | 由 `src/dsh/presets.ts` 注册并挂载独立预设：`hnu-router` 仅保留只读 `read`；`hnu-worker` 开放文件读写搜索、终端 `bash`、`job_output` 与独立压缩组；`hnu-dreamer` 不挂原生工具；再拼入 HNU 业务工具与 `skill` 工具，列表跨轮保持稳定。 |
| 会话轨迹 | 统一采用 append-only 轨迹：按轮追加输入、[`turns.md`](prompts/turns.md) 阶段指引、工具回执、`MEMORY.md` / `ticket.md` / Skill 索引的更新快照，以及调用 `skill` 工具展开的技能正文，保持前缀稳定以复用 KV Cache。 |

- **Router 与 Worker 分工**：Router 仅只读查证并在保存去向后结束；后续归入与用户操作统一经 `steer` 交给本单 Worker，由其准备步骤按固定节点号登记输入。
- **确认筛选与 Dreamer**：成果确认落盘后，宿主从 `steer` 给原 Worker 追加 `note.md` 指令、确认成果及本人原话，运行期护栏只允许调用 `publishConfirmedNote`（无内容传空串）；之后的补充恢复常规 Worker 权限。Dreamer 独立运行（`dreamer.md` + `dreamer-review`），不注入通用 HNU 资料快照。

## 运行与验收

在 `execution-layer/core/` 下使用 Node.js 24.9+ 执行 `npm ci` 安装依赖；测试入口内置对存储层旧目录引用的映射，正式接入时请直接引用 `execution-layer/core/`。

```bash
# 1. 全量离线验收（228 项；若在禁用本地回环端口的沙盒内运行，请单独在允许回环下补跑 test/http-message-store.test.ts）
npm test

# 2. Agent / 开发者 Benchmark CLI
npm run bench -- --stats                                # 查看模块与 LIVE 分布矩阵
npm run bench -- --family R2,W6 --list                    # 按边界场景族列出用例
npm run bench -- --id WK-01,WK-04 --live --trace          # 抽测真实 DeepSeek 模型并打印轨迹

# 3. 用户可视化工作台（支持回放 --report 或直接导出离线 HTML）
npm run bench:ui -- --open                                # 启动本机界面 http://127.0.0.1:4173
npm run bench:ui -- --live --id WK-04 --export out.html   # 跑指定真模型用例并导出单文件 HTML 报告

# 4. 真实模型冒烟脚本（读取环境变量或 ../API_KEY.txt）
node live/router.mjs
node live/worker.mjs
```

## 配套文档

- 架构决策与阶段成果汇总：[../执行层工作汇报.md](../执行层工作汇报.md)
- 当前基线与开发进度记录：[../执行层迭代开发进度文档.md](../执行层迭代开发进度文档.md)
