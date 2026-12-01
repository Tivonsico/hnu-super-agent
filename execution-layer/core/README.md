# hnu-execution

HNU Super Agent 执行层由胡帆负责。执行宿主接管消息包，由 Router 判断去向，Worker 在工单对应的 DSH 会话中执行任务。工单节点、通知和用户记忆通过执行层接口提供给工作台。

## 分层

```
src/
  types.ts, io.ts, ids.ts               06 数据类型、绑定与稳定 ID
  ports.ts                              外部依赖端口（MessageStore、AgentLoop）
  files.ts                              superdot 文件存储（按路径串行锁、原子发布）
  tickets.ts, notifications.ts          工单读写、合并、通知登记与持久化回执
  message-tools.ts                      readPackage / readRawInBatch（时刻排序）/ askDownloadFile
  validate.ts, tools.ts                 工具定义与执行期约束校验
  prompts.ts, skills.ts                 角色模板、当前资料与 Skill 按需加载
  orchestrator.ts, durable-queue.ts      工单编排、消息接管、重试与恢复
  confirmed-notes.ts                    确认后调度并发布内部 Note
  http.ts                               对外 HTTP 接口（与 Web 框架解耦）
  dsh/loop.ts, dsh/presets.ts, dsh/plugin.ts  DSH 会话适配、角色预设与插件入口
prompts/
  shared.md, router.md, worker.md       共用原则和默认角色
  turns.md, note.md, dreamer.md         本轮说明、确认筛选及记忆整理
test/                                   静态差分 Benchmark（85 条 / 30 族）与双端封装工具
  dataset.json                          85 条差分用例（其中 56 条支持真模型）
  types.ts, trace.ts, runner.ts         无侵入执行流采集器、筛选器与离线/真模型执行引擎
  benchmark.test.ts                     node:test 桥接入口（保持 npm test 一键跑全量离线基准）
  agent-cli.ts                          【封装 1 · Agent/开发者 CLI】筛选抽样、轨迹排错、JSON 与基线对比
  viewer.ts                             【封装 2 · 用户可视化工作台】本机 Web 可视化执行流与静态 HTML 导出
live/                                   真实 DeepSeek 模型冒烟测试（Router 7 项断言，Worker 20 项断言）
```

Router 保存去向及派工后即可结束。后续输入统一用 steer 交给同一工单的 Worker。归入包由本单 Worker 在准备回合时按固定节点 ID 登记，再开始模型调用。重复派工沿用同一条投递和输入节点。

## 模型请求如何组装

| 模型收到的部分 | Router 和 Worker 的内容 |
|---|---|
| 系统提示 | 剥离 DSH 原生系统提示、工具说明段和默认运行上下文（含 `working-directory:current` 与 `subagent:identity`），仅由 HNU 的 `shared.md` 与对应角色模板（`router.md` 或 `worker.md`）构成唯一且固定的系统提示。仍支持通过 `<superdot>/resources/templates/` 或插件 `prompts` 覆盖角色模板。 |
| 工具定义 | 由 `dsh/presets.ts` 为不同角色安装独立 DSH 预设（`hnu-router` 仅保留只读 `read`；`hnu-worker` 开放 `read`、`read_image`、`glob`、`grep`、`write`、`edit`、`bash`、`job_output`；`hnu-dreamer` 不挂原生工具），与 HNU 业务工具及按需披露的 `skill` 工具共同构成稳定列表。Worker 在普通输入与 Note 回合间保持工具定义不变，由宿主在执行期校验当前阶段是否放行。 |
| 会话消息（仅追加轨迹） | DSH 会话统一以 append-only 方式追加每轮输入、`turns.md` 阶段说明、工具调用与回执、`MEMORY.md` / `ticket.md` / Skill 索引的更新快照，以及调用 `skill` 工具展开的技能正文。直接会话输入附带 `native` 说明，工具回执可附收尾说明。Skill 正文和二层记忆文档按需读取，不写入前置静态区域。 |

插件启动时在 `src/dsh/presets.ts` 中自行注册并按角色挂载 `hnu-router`、`hnu-worker` 与 `hnu-dreamer` 预设，由执行层独立控制各角色可见的 DSH 工具与压缩能力组，不再沿用 DSSA 的通用预设或自动提示段。

用户确认成果落盘后，宿主从 steer 给原 Worker 追加 `note.md` 指令、确认的成果和截至确认的本人原话。实际调用只允许提交 `publishConfirmedNote`。空筛选也有回执。之后的补充恢复普通 Worker 的工具调用。Dreamer 使用自己独立的会话，系统提示由 `dreamer.md` 和 `dreamer-review` 组成，不注入通用 HNU 资料快照，直接从当前批次查 Note 和证据。

同一会话的基础系统提示和工具列表保持稳定，后续轮次只向轨迹末尾追加新内容，保证前缀字节稳定以复用 KV Cache。DSH 的历史压缩和切换模型由 `hnu-worker` 预设中的压缩能力组管理。

Benchmark 回放的会话步骤可以展开 HNU 角色文本、资料、阶段说明和注册的业务工具。DSH 实际组装的系统提示看会话记录的 `system/message`，工具看 `request/header`，追加内容看对应的 `user/message`。

## 运行 Benchmark

在 `execution-layer/core/` 中使用 Node.js 24.9 或更高版本，先运行 `npm ci`。离线测试、Benchmark 和冒烟脚本会把存储层对旧执行层目录的导入定位到 `core/src/`。正式联调时，调用方直接引用新目录。

### 1. 一键全量离线验收（零网络、零 API key）

```bash
npm test
```

### 2. Agent / 开发者 CLI（自定义筛选、抽样、轨迹与基线比对）

```bash
npm run bench -- --stats                                # 查看 7 模块 × 6 侧重点与 LIVE 占比矩阵
npm run bench -- --list                                 # 列出全部 85 条静态差分用例（含所属场景族）
npm run bench -- --family R2,B1,N1 --list               # 按边界差分场景族前缀筛选
npm run bench -- -m timing,router -f timing-conflict -n 3 --trace
npm run bench -- --id RT-01,ND-01 --json report.json    # 输出结构化 JSON 报告
npm run bench -- --live --id RT-02,WK-08,ND-02 --trace  # 按用例运行真实 DeepSeek 模型
DEEPSEEK_MODEL=deepseek-flash npm run bench -- --live --family W6 --json note-live.json # 用 V4 Flash 跑五个 Note 场景
```

### 3. 用户可视化执行流工作台（全程查看消息流向与每个角色的行动）

```bash
npm run bench:ui                                        # 启动本机 Web 工作台 http://127.0.0.1:4173
npm run bench:ui -- --open                              # 启动并自动打开浏览器
npm run bench:ui -- --export hnu-bench.html --family R2,N1  # 按场景族导出离线 HTML 报告
npm run bench:ui -- --report report.json --export hnu-bench.html  # 回放已保存的 JSON 结果
```

### 4. 真实模型冒烟测试

脚本使用 Anthropic 格式的 DeepSeek 端点，密钥从环境变量或本地 `../API_KEY.txt` 读取。

```bash
node live/router.mjs
node live/worker.mjs
```

## 配套文档

- 成果汇报与架构说明：[../执行层工作汇报.md](../执行层工作汇报.md)
- 迭代节点、接口核查台账与改动记录：[../执行层迭代开发进度文档.md](../执行层迭代开发进度文档.md)
