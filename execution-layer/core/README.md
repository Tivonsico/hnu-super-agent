# HNU Super Agent 执行层

看门狗提交消息包编号。Router 判断是否开单或归入已有工单。每张工单由固定 Worker 会话处理。成果首次已读（含直接确认）后，宿主记录待筛选的成果。达到工作台设置的条数或天数时，原 Worker 自动筛选 Note。存储层按同一策略统计新发布的 Note 并整理长期记忆。

| 位置 | 内容 |
| --- | --- |
| `src/orchestrator.ts`、`src/tickets.ts` | 工单流转、派工、终止和恢复 |
| `src/files.ts`、`src/durable-queue.ts`、`src/notifications.ts` | 文件存储、持久待办和通知回执 |
| `src/context.ts`、`src/prompts.ts`、`prompts/` | 共用提示、角色规则、回合信封和资料差分 |
| `src/dsh/` | DSH 会话适配、角色预设、原生工具权限和 HTTP 入口 |
| `test/scenarios/`、`test/dataset.json` | 按职责组织的 Benchmark 场景与样本 |
| `live/` | 真实模型冒烟脚本 |

## 本地验证

使用 macOS 和 Node.js 24.9 或更新版本。在本目录执行：

```sh
npm ci
npm run bench -- --id RT-15,WK-10,AC-05,ND-08,TM-08,DSH-09
npm test
```

`npm test` 包含完整离线回归。按需用 `npm run bench -- --list` 查看场景。真实模型使用当前环境中的 DeepSeek 配置或上一级目录的 `API_KEY.txt`。

```sh
npm run bench -- --live --id WK-04,WK-11,AC-08,ND-01,ND-02,DSH-02
npm run bench:ui -- --open
```

## 宿主约定

- HNU 的 `/api/tickets`、`/api/notifications`、`/api/router` 和 `/api/memory` 使用消息层下发的执行令牌。普通 POST 请求体上限为 2 MiB，记忆编辑沿用消息层的 16 MiB 请求上限。
- Worker 的原生文件读写受工单路径约束。Bash 依赖 DSH 的 `workspace-write` 执行器。筛选 Note 的回合只开放 `publishConfirmedNote`。
- 已关闭且没有待筛选 Note 的工作区满 30 天后移入 `work-archive/`。用户恢复主动终止的工单时取回对应草稿。
- 角色预设由 DSH 解析插件。独立测试安装并挂载 Bash、后台作业和压缩模块，桌面部署的依赖由消息层与 DSH 配套管理。

详见[执行层工作汇报](../执行层工作汇报.md)与[接口契约](../PRD初稿_2026-11-16/流程图/README.md)。
