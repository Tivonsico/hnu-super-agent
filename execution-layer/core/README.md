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
  prompts.ts                            角色模板、当前阶段与 MEMORY.md 装载
  orchestrator.ts, durable-queue.ts      工单编排、消息接管、重试与恢复
  confirmed-notes.ts                    确认后调度并发布内部 Note
  http.ts                               对外 HTTP 接口（与 Web 框架解耦）
  dsh/loop.ts, dsh/plugin.ts             DSH 会话与工具适配、工作台路由与插件入口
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

1. DSH 提供当前会话的系统上下文。HNU 的基础段解释角色、所处环节和主流程。可用工具由宿主按角色注册，字段写作和参数约定由对应工具提供。新版用 `publishResult` 交付正文或正式文件。宿主保存 `result` 节点并提供成果通知，数值直接交付，其他成果使用简短回执或工单位置。提交成功后由 DSH 结束本轮。
2. 宿主根据包、复判、补充、反馈、恢复、合并、下载和通知选择本轮说明，并另发本轮输入。直接在 DSH 工作台发消息时，宿主在生成模型请求前切换到直接输入的说明。路由决定或待答通知保存后加载收尾说明，告诉模型怎样给出面向用户的回复。
3. 顶层用户记忆和 Skill 索引随回合装载，有关能力与 Skills 用到时再读。成果确认落盘后，宿主自动从 steer 向原 Worker 投递筛选任务。该轮只提供 Note 提示和提交工具，以确认时的成果和本人原话为依据。空筛选也有回执，后续输入恢复普通 Worker 工具。Dreamer 读取经确认的批次，再向宿主提交记忆变更。
4. Benchmark 回放的会话步骤可展开 HNU 角色提示、本轮说明与工具定义。要核对 DSH 实际组装的系统提示和工具表，可在会话记录查看 `system/message` 与 `request/header`。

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
