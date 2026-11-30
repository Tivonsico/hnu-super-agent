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
  prompts.ts                            三层提示词与 MEMORY.md / 模板覆盖动态拼装
  orchestrator.ts, package-queue.ts      工单编排、消息接管、重试与恢复
  http.ts                               对外 HTTP 接口（与 Web 框架解耦）
  dsh/loop.ts, dsh/plugin.ts             DSH 会话与工具适配、工作台路由与插件入口
prompts/
  shared.md, router.md, worker.md       内置共用规则与 Router / Worker 默认模板
test/                                   静态差分 Benchmark（80 条 / 29 族）与双端封装工具
  dataset.json                          80 条手工编纂的差分用例（7 模块 × 6 侧重点 / 29 边界族，含 51 条 LIVE，占比 63.7%）
  types.ts, trace.ts, runner.ts         无侵入执行流采集器、筛选器与离线/真模型执行引擎
  benchmark.test.ts                     node:test 桥接入口（保持 npm test 一键跑全量离线基准）
  agent-cli.ts                          【封装 1 · Agent/开发者 CLI】筛选抽样、轨迹排错、JSON 与基线对比
  viewer.ts                             【封装 2 · 用户可视化工作台】本机 Web 可视化执行流与静态 HTML 导出
live/                                   真实 DeepSeek 模型冒烟测试（Router 7 项断言，Worker 18 项断言）
```

## 运行 Benchmark

在 `execution-layer/core/` 中使用 Node.js 24.9 或更高版本，先运行 `npm ci`。离线测试、Benchmark 和冒烟脚本会把存储层对旧执行层目录的导入定位到 `core/src/`。正式联调时，调用方直接引用新目录。

### 1. 一键全量离线验收（零网络、零 API key）

```bash
npm test
```

### 2. Agent / 开发者 CLI（自定义筛选、抽样、轨迹与基线比对）

```bash
npm run bench -- --stats                                # 查看 7 模块 × 6 侧重点与 LIVE 占比矩阵
npm run bench -- --list                                 # 列出全部 80 条静态差分用例（含所属场景族）
npm run bench -- --family R2,B1,N1 --list               # 按边界差分场景族前缀筛选
npm run bench -- -m timing,router -f timing-conflict -n 3 --trace
npm run bench -- --id RT-01,ND-01 --json report.json    # 输出结构化 JSON 报告
npm run bench -- --live --id RT-02,WK-08,ND-02 --trace  # 对 51 条 liveReady 用例按需跑真实 DeepSeek 模型
```

### 3. 用户可视化执行流工作台（全程查看消息流向与每个角色的行动）

```bash
npm run bench:ui                                        # 启动本机 Web 工作台 http://127.0.0.1:4173
npm run bench:ui -- --open                              # 启动并自动打开浏览器
npm run bench:ui -- --export hnu-bench.html --family R2,N1  # 按场景族导出离线 HTML 报告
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
