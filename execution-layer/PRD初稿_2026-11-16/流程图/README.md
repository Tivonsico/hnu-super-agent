# HNU Super Agent 流程图与契约说明

[05 总体流程图](05_总体流程图.svg) 展示消息、工单与各角色整体关系（55 对象 / 76 端口 / 38 连线）；[06 执行层流程图](06_执行层流程图.svg) 定义执行层对外输入输出与工具数据结构（15 对象 / 40 端口 / 20 连线）。具体接口签名与错误码约定见 [执行模块对外接口文档](执行模块对外接口文档.md) 与 [执行模块与数据库间的工具接口文档](执行模块与数据库间的工具接口文档.md)。

## 三方职责边界

| 对接方 | 约定边界与交互方式 |
|---|---|
| 消息层（看门狗 / 存储） | 看门狗后续每 5 秒主动投递一次整批引用；旧单包请求与回执兼容。执行宿主持久化接管后即回 `OK`/`REPLAYED`，不等待分流。消息存储提供 `readPackage`、`readRawInBatch`（按 `sent_at` 升序）和 `download`，无需维护下载授权表。 |
| 存储与记忆层（Dreamer） | 宿主在新建/恢复会话时热读顶层 `MEMORY.md` 与模板，Skills 索引按需经 `skill` 工具展开。工单按序追加 JSONL 节点；仅在用户确认成果后触发筛选并发布 Note，保留 `evidence_refs` 供 Dreamer 回查。 |
| 前端 / 工作台 | 新任务先封包入队；已有工单的补充、反馈、终止、恢复与合并直接调用工单操作接口；确认成果写入 `confirm` 节点。待处理通知展示给用户，处理后将 `answer` 回投原发起方。 |

## 执行层核心约定

1. **轮询批次由看门狗划分。** `POST /api/router/notify` 兼容 `{package_ref:{id}}`，新增 `{batch_id,package_refs:[{id}]}`，包组有序非空、可为单包且 ID 不重复。新回执含 `code`、原 `batch_id` 与完整 `package_refs`。同号异序或异内容回 409；跨批重叠只派新包。旧看门狗仍逐包投递，整批需要消息层后续对接，执行层不另设定时器。
2. **接收批次不等于语义分组。** 宿主以 `queue` 串行交付 `package_batch`，空闲即唤醒，忙时逐批排队。每个 `superdot` 复用 `session_id="r-"+key("router",superdot)`，启用 DSH 原生压缩。Router 逐一 `readPackage`，初分组后 `readCandidateTickets({})`；相关已提交工单按需 `read`，`pending:true` 候选只沿包引用查原文。
3. **Router 决定去向。** `createTicket` 按首包预定 ID，不写业务内容；`attachToTicket` 归入目标。存疑时 `recordNotification` 由宿主编号并按组异步询问，对外只给首包 `package_ref`。`extendReview` 可向同事项未决卡追加新包。四种决定均返回 `remaining`；问完继续其他组。用户明确选择有效目标或 `ignore` 时宿主处理整组，其余需要复判的答复回到 Router。
4. **Worker 先融合后办理。** 每组一次派工，`input.package_refs` 是全部来源，`package_ref` 指首包。固定 Worker 逐一读包后调用 `fusePackages`，首组写头和引用全部包及 Router 会话的首需求，后续每组只追加一个 `input`。旧单不重写，用户指定合并仍由 `mergeTickets` 保留双向历史。

- **DSH 适配与日志**：执行层自建角色预设与系统提示（剥离 DSH 默认环境说明），历史轨迹按轮 append-only 写入 DSH Session，并在 `<superdot>/sessions/{id}.jsonl` 自动维护软链指向会话日志。
- **权限边界**：Router 只读查证、通过分组工具提交决定，不直接写工单；Worker 按工单完成需求拥有文件读写与终端执行权限；通知授权按 `(ticket_id, raw_id)` 持久化校验。

## 解析 SVG 流程图

两张图均采用 `hnu-flow-graph/1` 嵌入 `metadata#hnu-graph`；05 描述跨角色关系，06 的 `contract` 另含 `databaseTools`、`agentTools`、`interfaces`、`schema` 与示例。可配合 [SVG 连接表](SVG连接表.md) 或下列脚本校验与导出：

```sh
python3 读取SVG连接.py 05_总体流程图.svg
python3 读取SVG连接.py 06_执行层流程图.svg
python3 读取SVG连接.py 06_执行层流程图.svg --format json
```

脚本校验图结构、对象成员、端口、路径和箭头。`--format json` 导出 metadata，不能代替接口 schema、示例与图面语义核对。`--format markdown` 输出单图简表，不含合并连接表中的节点 ID。
