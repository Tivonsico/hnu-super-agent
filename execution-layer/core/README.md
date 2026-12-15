# HNU Super Agent 执行层

看门狗提交消息包编号。Router 对每个包决定新建、归入或请用户确认。用户本人发送的消息同样受理，只有用户可以选择忽略整个消息包。每张工单由固定 Worker 会话处理。用户确认成果后，原 Worker 可以留下 Note，存储层负责后续整理。

| 位置 | 内容 |
| --- | --- |
| `src/orchestrator.ts`、`src/tickets.ts` | 工单流转、派工、终止和恢复 |
| `src/files.ts`、`src/durable-queue.ts`、`src/notifications.ts` | 文件存储、持久待办和通知回执 |
| `src/context.ts`、`src/prompts.ts`、`prompts/` | 共用提示、角色规则、回合信封和资料差分 |
| `src/dsh/` | DSH 会话适配、角色预设、原生工具权限和 HTTP 入口 |
| `test/scenarios/`、`test/dataset.json` | 按职责组织的 Benchmark 场景与样本 |
| `live/` | 真实模型冒烟脚本 |

## 提示词怎么维护

[提示词目录](prompts/)按适用范围分为三部分。`shared/` 说明协作哲学、资料依据和写作规范；`roles/` 说明长期职责；`turns/` 说明收到某类输入或完成关键工具调用后的处理方式（其中 `turns/worker/delivered.md` 引导 Worker 在 `publishResult` 成功后输出仅用于对话框展示的简短总结，不写入工单或长期记录）。`roles/note.md` 只在用户确认后交给原 Worker，不另开会话。

Router 的共用操作在[角色说明](prompts/roles/router.md)中定义。[首次分流](prompts/turns/router/route.md)判断新消息改变了什么、是否要请用户选择；[处理答复](prompts/turns/router/route-review.md)只处理原问题尚未解决的部分。两者由 [runRouter](src/orchestrator.ts) 按是否收到通知答复择一加载。[回复格式](prompts/turns/router/finish.md)只在成功保存决定后按需追加。用户选择忽略或指定仍可接收的工单时，宿主直接处理，无须再次分流。

以 [Worker](prompts/roles/worker.md) 为参照，按操作指南的方式编写。开头说明目的和职责，正文用短标题区分判断依据、操作顺序和交付标准。遇到相近的情形，说明区别及其对下一步的影响。只有在选用工具、区分来源或判断执行结果时才列出必要字段。使用自然的书面语，不以对话、连续设问或特定样本代替规则。

验证前检查数据目录的 `resources/templates/` 是否覆盖默认角色。已有会话会保留开头的系统提示，因此先用新工单验证共用说明和角色，再在同一张单上验证补充、反馈和确认。

离线用例验证流程，不评价模型的写作质量。真实模型验收还需确认每轮正常结束，对照原始要求检查成品、回执、追问和笔记。文件类场景应在测试环境清理前查看实物。只有完整通过验收的真实模型结果才用于更新 HTML 报告。

## 本地验证

使用 macOS 和 Node.js 24.9 或更新版本。在本目录执行：

```sh
npm ci
npm run bench -- --id RT-15,WK-10,AC-05,ND-08,TM-08,DSH-09
npm test
```

`npm test` 包含完整离线回归。按需用 `npm run bench -- --list` 查看场景。真实模型使用当前环境中的 DeepSeek 配置或上一级目录的 `API_KEY.txt`。

```sh
# 同一组 12 条样本，省略 --live 可离线检查流程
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

详见[执行层工作汇报](../执行层工作汇报.md)、[真实模型抽测报告](../执行层提示词测试报告.html)和[接口契约](../PRD初稿_2026-11-16/流程图/README.md)。
