# HNU Super Agent 流程图与契约说明

[05 总体流程图](05_总体流程图.svg) 展示消息、工单与各角色整体关系（55 对象 / 76 端口 / 38 连线）；[06 执行层流程图](06_执行层流程图.svg) 定义执行层对外输入输出与工具数据结构（15 对象 / 40 端口 / 20 连线）。具体接口签名与错误码约定见 [执行模块对外接口文档](执行模块对外接口文档.md) 与 [执行模块与数据库间的工具接口文档](执行模块与数据库间的工具接口文档.md)。

## 三方职责边界

| 对接方 | 约定边界与交互方式 |
|---|---|
| 消息层（看门狗 / 存储） | 看门狗仅凭 `package_ref` 唤醒执行侧，持久化接管后即回 `OK`/`REPLAYED`。消息存储提供 `readPackage`、`readRawInBatch`（按 `sent_at` 升序）和 `download`，无需维护下载授权表。 |
| 存储与记忆层（Dreamer） | 宿主在新建/恢复会话时热读顶层 `MEMORY.md` 与模板，Skills 索引按需经 `skill` 工具展开。工单按序追加 JSONL 节点；仅在用户确认成果后触发筛选并发布 Note，保留 `evidence_refs` 供 Dreamer 回查。 |
| 前端 / 工作台 | 新任务先封包入队；已有工单的补充、反馈、终止、恢复与合并直接调用工单操作接口；确认成果写入 `confirm` 节点。待处理通知展示给用户，处理后将 `answer` 回投原发起方。 |

## 执行层核心约定

- **单工单单 Worker 写锁**：Router 只读查证、保存决定并派工后即结束；归入包经 `steer` 交给目标工单固定 Worker，由其准备阶段登记 `input` 节点，并发或重启场景沿用同一决定与投递键。
- **DSH 适配与日志**：执行层自建角色预设与系统提示（剥离 DSH 默认环境说明），历史轨迹按轮 append-only 写入 DSH Session，并在 `<superdot>/sessions/{id}.jsonl` 自动维护软链指向会话日志。
- **权限边界**：Router 仅保留只读 `read`；Worker 按工单完成需求拥有文件读写与终端执行权限；通知授权按 `(ticket_id, raw_id)` 持久化校验。

## 解析 SVG 流程图

两张图均采用 `hnu-flow-graph/1` 嵌入 `metadata#hnu-graph`（包含 `contract.databaseTools`、`contract.agentTools`、`contract.interfaces`、`contract.schema` 等），可直接配合 [SVG 连接表](SVG连接表.md) 或下列脚本校验与导出：

```sh
python3 读取SVG连接.py 05_总体流程图.svg
python3 读取SVG连接.py 06_执行层流程图.svg
python3 读取SVG连接.py 06_执行层流程图.svg --format json
```
