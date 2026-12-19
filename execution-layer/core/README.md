# HNU Super Agent 执行层

每个数据目录复用一个 Router 会话。看门狗一次交来的包构成一批，Router 在批内判断哪些包对应同一件事。每组由一位 Worker 读原文、融合要求并办理；需要询问时，Router 发卡后继续处理其他组，不等用户回复。只有用户能选择忽略。确认成果后，原 Worker 仍可按需留下 Note。

| 位置 | 内容 |
| --- | --- |
| `src/orchestrator.ts`、`src/router.ts`、`src/tools.ts`、`src/tickets.ts` | 批次接管、分组判断、融合落单和工单流转 |
| `src/files.ts`、`src/durable-queue.ts`、`src/notifications.ts` | 文件存储、持久待办和通知回执 |
| `src/context.ts`、`src/prompts.ts`、`prompts/` | 共用提示、角色规则、回合信封和资料差分 |
| `src/dsh/` | DSH 会话适配、角色预设、原生工具权限和 HTTP 入口 |
| `test/scenarios/`、`test/dataset.json` | 按职责组织的 Benchmark 场景与样本 |
| `live/` | 真实模型冒烟脚本 |

## 看门狗如何提交

向 `POST /api/router/notify` 发送一次检查得到的有序引用，沿用执行令牌，空队列不发。例如：

```json
{"batch_id":"watch-041","package_refs":[{"id":"A"},{"id":"B"},{"id":"C"}]}
```

收到 `200` 且 `code` 为 `OK` 或 `REPLAYED`，批号和全部引用与请求一致时，才可出队。回执仅表示已接管。未收到回执时原样重试；同号换包或换序返回 `409`。批次之间有重叠时只分流未接管的包。旧请求 `{"package_ref":{"id":"A"}}` 仍按单包回执。消息层目前每 5 秒检查、逐包调用；发送方改用整批请求后，同次检查的消息才能一起进入 Router。执行层没有另设计时器。

宿主在 Router 空闲时立即唤醒，忙时把每批独立排队。A、B 若是同一份通知及其更正，就一起交给一个 Worker；C 可以另开工单，也可以先问用户。若后续 D 补充的是 C，Router 可把它加入原卡。用户对该卡的选择覆盖 C、D，不影响 A、B。完整字段与错误语义见[对外接口文档](../PRD初稿_2026-11-16/流程图/执行模块对外接口文档.md)。

## 提示词怎么维护

[提示词目录](prompts/)按适用范围分为三部分。`shared/` 说明协作哲学、资料依据和写作规范；`roles/` 说明长期职责；`turns/` 说明收到某类输入或完成关键工具调用后的处理方式（其中 `turns/worker/delivered.md` 引导 Worker 在 `publishResult` 成功后输出仅用于对话框展示的简短总结，不写入工单或长期记录）。`roles/note.md` 只在用户确认后交给原 Worker，不另开会话。

Router 的共用操作在[角色说明](prompts/roles/router.md)中定义。[首次分流](prompts/turns/router/route.md)判断新消息改变了什么、是否要请用户选择；[处理答复](prompts/turns/router/route-review.md)只处理原问题尚未解决的部分。两者由 [runRouter](src/orchestrator.ts) 按是否收到通知答复择一加载。[回复格式](prompts/turns/router/finish.md)只在本轮最后一组成功且 `remaining` 为空时追加。用户选择忽略或指定仍可接收的工单时，宿主直接处理，无须再次分流。

Worker 首组使用[首次派工](prompts/turns/worker/package.md)，追加使用[归入续办](prompts/turns/worker/attach.md)。新单 `fusePackages` 写标题、简述及首条要求；归入只写一条变化。工具的包引用、目标与节点由宿主绑定。两条路径都通过 `loadRolePrompt` 加载常驻规则、`loadTurnGuidance` 选择本轮说明，由 `turnParts` 随绑定投递。资料变化沿用 `<hnu-context>` 差分，回合指引沿用 `<hnu-turn>`，收尾由 `toolCompletion` 注入，不需在看门狗或派工代码里再拼一段提示词。

以手写的 [Worker](prompts/roles/worker.md) 为写作参照，用平实、连贯的“老带新”操作指南体例编写。开头交代目的、分工和读者视角，正文用简明标题按“总-分”结构说明判断依据、操作顺序和交付标准。只有区分来源、选择工具或核实结果时才点出必要字段，不堆砌参数清单。

- **规则从哪里来**：只写角色职责、用户授权和现行接口支持的通用规则。严禁在提示词里放具体任务示例、任务类型分桶、题目细节或预期答案；脱离具体测试题仍能自洽说清道理的内容，才适合保留。
- **如何核对输出**：工单要求只写给用户看的生效条件，不混入内部纪律；正文供最终读者直接使用，回执和对话框总结直奔核心结论与真实新文件名，不报字数、不露内部目录或技能名、不把拟稿说成已对外发出。确认后的笔记只保留用户本人说过、仍然有效且脱离本次任务仍用得上的信息。

验证前检查数据目录的 `resources/templates/` 是否覆盖默认角色。已有会话会保留开头的系统提示，因此先用新工单验证共用说明和角色，再在同一张单上验证补充、反馈和确认。

离线用例验证流程，不评价模型的写作质量。真实模型验收还需确认每轮正常结束，对照原始要求检查成品、回执、追问和笔记。文件类场景应在测试环境清理前查看实物。复测单独导出，保留所有失败、跳过和实际断言结果，不覆盖历史报告。

## 本地验证

使用 macOS 和 Node.js 24.9 或更新版本。在本目录执行：

```sh
npm ci
npm run bench -- --id RT-15,WK-10,AC-05,ND-08,TM-08,DSH-09
npm test
```

`npm test` 包含完整离线回归。按需用 `npm run bench -- --list` 查看场景。真实模型使用当前环境中的 DeepSeek 配置或上一级目录的 `API_KEY.txt`。

### 与 12 月 15 日的原版报告比较

在 `core/` 执行 `npm run bench:baseline`。该命令从 Git 提交 `efc60172` 读取完整原版 `test/`，用当时的 12 个样本、断言、运行器和可视化工具测试**当前**源码与提示词。需要本地有该提交及真实模型配置。输出保存在 `execution-layer/` 下独立的带时间戳 HTML 中；即使断言失败也导出并返回非零状态。比较时逐项核对原报告的 39 条断言，不只看用例通过数。

### 提示词的少样本验收与补充抽样

日常验收优先采用固定 12 条基准抽样，再按需从未入选模块中另抽 6 条做交叉核验，确认真实模型输出既通过流程断言，又具备清晰克制的交付观感。当前的[2026-12-20 操作指南验收报告](../执行层提示词测试报告_2026-12-20_操作指南验收.html)由现行查看器直接导出，验收边界与详细解读见[工作汇报](../执行层工作汇报.md)。

### 长期 Router 压力测试

`router-stress` 是独立的 Benchmark 类别。`RS-01` 是一个连续场景，不把单次投递或单条断言算成独立样本。它让同一 Router 连续处理 99 个不同的包，逐轮核对 12 张相似工单的归属、原文引用和最新成果，并在最后处理首轮留下的待确认卡。重复投递或重复答复都不应增加派工。

```sh
npm run bench -- --module router-stress --live --json router-stress.json
npm run bench:ui -- --report router-stress.json --export router-stress.html
```

真实模式在五轮之间主动调用四次 DSH `compactNow`，核对摘要和上下文长度，再检查下一轮判断。去掉 `--live` 只用模拟决策检查队列、工单归属和通知，不验证模型内容或压缩效果。参见[长期 Router 压力测试报告](../长期Router压力测试报告.html)。

### 当前协议的离线回归和专项检查

`npm test` 采用当前批次协议的离线脚本，不能等同于上述真实模型基线。`live/router.mjs` 保留原有三个冒烟场景。`live/batch.mjs` 是连续批次专项，和基准题分开记录。

```sh
# 同一会话连续办理 12 个批次专项场景
node --experimental-strip-types live/batch.mjs
# 当前工作区的基准脚本，省略 --live 可离线检查流程
npm run bench -- --live --id RT-06,RT-09,RT-10,RT-12,WK-01,WK-02,WK-04,WK-11,WK-18,AC-08,ND-04,DSH-07 --json sample.json
# 从已保存的抽测结果导出，不再请求模型
npm run bench:ui -- --report sample.json --export report.html
# 本地交互查看
npm run bench:ui -- --open
```

## 宿主约定

- HNU 的 `/api/tickets`、`/api/notifications`、`/api/router` 和 `/api/memory` 使用消息层下发的执行令牌。普通 POST 请求体上限为 2 MiB，记忆编辑沿用消息层的 16 MiB 请求上限。
- Worker 的原生文件读写受工单路径约束。Bash 依赖 DSH 的 `workspace-write` 执行器。确认后筛选 Note 的回合只开放 `publishConfirmedNote`。
- 已关闭且没有待筛选 Note 的工作区满 30 天后移入 `work-archive/`。用户恢复主动终止的工单时取回对应草稿。
- 角色预设由 DSH 解析插件。独立测试安装并挂载 Bash、后台作业和压缩模块，桌面部署的依赖由消息层与 DSH 配套管理。

详见[执行层工作汇报](../执行层工作汇报.md)、[12 月 15 日原版报告](../执行层提示词测试报告.html)、[12 月 19 日原版复测](../执行层提示词测试报告_2026-12-19_原版复测.html)、[批次专项报告](../Router批量分流专项测试报告.html)和[接口契约](../PRD初稿_2026-11-16/流程图/README.md)。
