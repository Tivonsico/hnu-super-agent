# SVG 连接表

每行是一条从起点到终点的单向线。两图的端口 ID 都由边 ID 加后缀构成，起点用 `-out`，终点用 `-in`。例如 `edge-router-input-out` 属于「归入已有工单」，`edge-router-input-in` 属于「工单补充／反馈（steer）」。

## [05_总体流程图](05_总体流程图.svg)

55 个对象，76 个端口，38 条单向连线。

| 边 ID | 起点对象 | 终点对象 | 含义 |
|---|---|---|---|
| `edge-qq-filter` | QQ<br>`node-qq` | 规则初筛<br>`node-rule-filter` | 将QQ消息送入规则初筛 |
| `edge-wechat-filter` | 微信<br>`node-wechat` | 规则初筛<br>`node-rule-filter` | 将微信消息送入规则初筛 |
| `edge-xuexitong-filter` | 学习通<br>`node-xuexitong` | 规则初筛<br>`node-rule-filter` | 将学习通消息送入规则初筛 |
| `edge-filter-context` | 规则初筛<br>`node-rule-filter` | 追溯和补齐上下文<br>`node-complete-context` | 初筛后追溯和补齐上下文 |
| `edge-context-queue` | 追溯和补齐上下文<br>`node-complete-context` | 看门狗 · 每 5 秒一批<br>`node-message-queue` | 将消息包加入队列 |
| `edge-queue-router` | 看门狗 · 每 5 秒一批<br>`node-message-queue` | 整批排队<br>`node-router-listen` | 消息层看门狗后续每 5 秒主动提交整批。宿主保存后回执，按批 queue 进入同一会话；旧单包兼容，不另设定时器。 |
| `edge-filter-raw-storage` | 筛选 / 打包<br>`node-filter` | 原始消息 / 附件引用<br>`node-raw-messages` | 保存原始消息和附件引用 |
| `edge-tickets-router` | 工单（左侧读取视图）<br>`node-tickets-left` | Router（长期会话）<br>`node-router` | 程序只返回 description.visible=1 的候选工单。Router 先看简述，命中后再读节点。 |
| `edge-contexts-router` | 各级上下文（Worker / Router）<br>`node-contexts-left` | Router（长期会话）<br>`node-router` | 按 superdot 恢复长期 Router Session，使用 DSH 原生压缩。每批仍重新读包、查候选。 |
| `edge-memories-router` | 用户记忆与分类记忆等（左侧读取视图）<br>`node-memories-left` | Router（长期会话）<br>`node-router` | 向 Router 提供记忆 |
| `edge-contexts-worker` | 各级上下文（Worker / Router）<br>`node-contexts-left` | Worker（对应工单 B）<br>`node-worker-b` | 向 Worker 提供已保存的上下文与追加轨迹。同一工单续用同一 Worker Session。 |
| `edge-skills-worker` | Skills（左侧视图）<br>`node-skills-left` | Worker（对应工单 B）<br>`node-worker-b` | 向 Worker 提供 Skills（以 B 为例） |
| `edge-memories-worker` | 用户记忆与分类记忆等（左侧读取视图）<br>`node-memories-left` | Worker（对应工单 B）<br>`node-worker-b` | 向 Worker 提供记忆（以 B 为例） |
| `edge-dispatch-worker` | 按组派 Worker<br>`node-router-dispatch` | Worker（对应工单 A）<br>`node-worker-a` | 每组投递一次有序 package_refs，首包同时作为 package_ref；Worker 逐一核实并融合。 |
| `edge-create-ticket` | 预定新单 ID<br>`node-router-create-ticket` | 工单 A<br>`node-ticket-a` | createTicket 仅按首包预定工单 ID、保存关联与派工；此边表示目标标识，不写工单文件。 |
| `edge-worker-ticket-a` | Worker（对应工单 A）<br>`node-worker-a` | 工单 A<br>`node-ticket-a` | Worker 逐包 readPackage，先 fusePackages 再办理；宿主首次建单，后续每组只追加一个 input，旧节点保留。 |
| `edge-worker-ticket-b` | Worker（对应工单 B）<br>`node-worker-b` | 工单 B<br>`node-ticket-b` | Worker 逐包 readPackage，先 fusePackages 再办理；宿主首次建单，后续每组只追加一个 input，旧节点保留。 |
| `edge-worker-ticket-c` | Worker（对应工单 C）<br>`node-worker-c` | 工单 C<br>`node-ticket-c` | Worker 逐包 readPackage，先 fusePackages 再办理；宿主首次建单，后续每组只追加一个 input，旧节点保留。 |
| `edge-worker-finish-note` | Worker（对应工单 B）<br>`node-worker-b` | 成果确认后生成任务笔记（Note）<br>`node-worker-note` | 用户确认成果后，宿主从 steer 投递给原工单 Worker。该轮筛选可复用信息，有内容时发布 Note。 |
| `edge-dreamer-memories` | Dreamer（记忆整理 Agent）<br>`node-dreamer` | 用户记忆与分类记忆等<br>`node-memories-right` | Dreamer整个模块到用户记忆与分类记忆等存储的统一连接；不再单独绘制内部读取笔记、更新目录的两条连线。 |
| `edge-note-storage` | 成果确认后生成任务笔记（Note）<br>`node-worker-note` | 用户记忆与分类记忆等<br>`node-memories-right` | 保存已确认成果的 Note 和证据引用，供 Dreamer 整理。 |
| `edge-global-input-package` | 全局输入：新任务<br>`node-global-input` | 拼预制描述模板并打包<br>`node-user-package` | 全局新任务保留用户原文，套预制模板打包后进入消息队列。 |
| `edge-global-merge-input` | 指定合并工单<br>`node-global-merge` | 工单补充／反馈（steer）<br>`node-input` | 用户指定来源和目标工单后进入工单补充／反馈（steer）入口，不经过模板打包和消息队列。 |
| `edge-global-resume-input` | 恢复已终止工单<br>`node-global-resume` | 工单补充／反馈（steer）<br>`node-input` | 恢复已终止工单进入同一steer入口，保留恢复事实；代码自动维护description.visible=1。 |
| `edge-global-recover-input` | 恢复异常中断工单<br>`node-global-recover` | 工单补充／反馈（steer）<br>`node-input` | 恢复异常中断工单进入同一steer入口，依据已保存工单、Session和输入记录安排继续；旧执行退出未确认时不另开。 |
| `edge-user-package-queue` | 拼预制描述模板并打包<br>`node-user-package` | 看门狗 · 每 5 秒一批<br>`node-message-queue` | 新任务模板消息包进入既有消息包队列。 |
| `edge-review-input` | 阶段成果／反馈<br>`node-review` | 工单补充／反馈（steer）<br>`node-input` | 前端把用户补充或反馈送到指定工单。宿主先保存原操作及节点，再交给 Worker 执行。 |
| `edge-router-input` | 归入已有工单<br>`node-router-merge` | 工单补充／反馈（steer）<br>`node-input` | attachToTicket 指定整组目标，由宿主经 steer 交付固定 Worker，投递前不写 input。 |
| `edge-input-worker` | 工单补充／反馈（steer）<br>`node-input` | Worker（对应工单 A）<br>`node-worker-a` | 原有补充、反馈、手动合并、终止和恢复按工单处理；归入包组由 Worker 逐包核实后融合。 |
| `edge-frontend-skills` | 编辑 Skills<br>`node-edit-skills` | Skills（左侧视图）<br>`node-skills-left` | 前端编辑Skills直接连接左侧数据库的Skills存储框；沿图外缘走线，不与其他业务线交叉。 |
| `edge-frontend-memory` | 查看／编辑记忆<br>`node-edit-memory` | 用户记忆与分类记忆等<br>`node-memories-right` | 用户查看／编辑合并后的用户记忆与分类记忆等。 |
| `edge-tickets-frontend` | 工单（左侧读取视图）<br>`node-tickets-left` | 查看工单<br>`node-view-tickets` | 向前端提供工单节点流；显示从事件推导，不保存工单status |
| `edge-ticket-a-storage` | 工单 A<br>`node-ticket-a` | 工单（右侧存储视图）<br>`node-tickets-right` | 以工单A为例，直接向右侧数据库工单／节点流保存固定工单信息和不可变节点流；包索引与Note索引由节点生成。 |
| `edge-stop-input` | 终止工单<br>`node-global-stop` | 工单补充／反馈（steer）<br>`node-input` | 终止要求进入与阶段成果反馈相同的工单输入入口；代码记录终止节点并自动设visible=0，再向对应Worker传递终止要求 |
| `edge-refresh-ticket` | 刷新工单状态<br>`node-global-refresh` | 工单（右侧存储视图）<br>`node-tickets-right` | 刷新从数据库读取工单固定字段、已提交节点和引用，更新前端显示 |
| `edge-router-notification` | Router（长期会话）<br>`node-router` | 接收agent提示通知<br>`node-agent-notifications` | 分组后异步发出 ROUTE_REVIEW，未决卡可加入同事项新包。宿主按整组处理用户指定的有效目标或忽略选择，必要时排队复判。 |
| `edge-worker-notification` | Worker（对应工单 A）<br>`node-worker-a` | 接收agent提示通知<br>`node-agent-notifications` | Worker向前端发送提示通知（以工单A的Worker为例），例如补材料、等待答复或阶段成果。 |
| `edge-dreamer-notification` | Dreamer（记忆整理 Agent）<br>`node-dreamer` | 接收agent提示通知<br>`node-agent-notifications` | Dreamer向前端发送记忆整理相关的提示通知。 |

## [06_执行层流程图](06_执行层流程图.svg)

15 个对象，40 个端口，20 条单向连线。

| 边 ID | 起点对象 | 终点对象 | 含义 |
|---|---|---|---|
| `in-message` | 看门狗与消息包<br>`message` | Router<br>`router` | 看门狗后续每 5 秒整批投递，兼容旧单包。原序全量回执，重叠仅派新包。宿主不设定时器，queue 串行交付长期 Router。 |
| `in-worker-evidence` | 看门狗与消息包<br>`message` | Worker<br>`worker` | Worker 按包 ID 读整包原文，按 ref.id 回查指定原件。下载后沿实际路径打开文件。 |
| `in-knowledge-router` | Skills、模板与记忆<br>`knowledge` | Router<br>`router` | Router 用 read 或 skill 读资料，按会话 ID 用 read 或 bash 读原生 JSONL。 |
| `in-knowledge-worker` | Skills、模板与记忆<br>`knowledge` | Worker<br>`worker` | Worker 用 read 或 bash 按固定路径读取原操作、Note 和 Session 轨迹。 |
| `in-candidates-router` | 先分组，再核对候选<br>`candidates` | Router<br>`router` | 读完新包并初分组后查候选。按需 read 已写工单；pending:true 仅沿 package_refs 读包。 |
| `in-user-steer` | 用户对已有工单的操作<br>`user` | 工单补充／反馈（steer）<br>`steer` | 用户的补充、反馈、终止、恢复已终止工单、恢复异常中断及指定合并，均按目标工单直接交到 steer。 |
| `in-user-ticket` | 用户对已有工单的操作<br>`user` | 工单与节点<br>`ticket` | 工单程序追加确认节点。刷新由前端宿主直接读取已提交工单。 |
| `router-dispatch` | Router<br>`router` | Worker<br>`worker` | 按首包预定 ID 后，每组向固定 Worker 交付一次全部有序引用。 |
| `router-existing` | Router<br>`router` | 工单补充／反馈（steer）<br>`steer` | attachToTicket 按组选择目标，宿主保存关联，不预写 input。 |
| `router-ticket` | Router<br>`router` | 工单与节点<br>`ticket` | createTicket 仅预定首包派生的工单 ID；Worker 首次融合前不落盘。 |
| `steer-worker` | 工单补充／反馈（steer）<br>`steer` | Worker<br>`worker` | 归入整组经 steer 交付，Worker 先逐包读取再融合；用户手动合并仍交付原操作。 |
| `worker-ticket` | Worker<br>`worker` | 工单与节点<br>`ticket` | Worker 先 fusePackages，首组写头与引用全组及 Router 会话的首需求，后续每组写一个 input。手动合并仍用 mergeTickets。 |
| `out-router-session` | Router<br>`router` | 上下文与新增轨迹<br>`contexts` | 每个 superdot 复用一个 Router Session，DSH 原生压缩并持久化事件。 |
| `out-worker-session` | Worker<br>`worker` | 上下文与新增轨迹<br>`contexts` | DSH 追加 Worker 的消息、工具调用及返回。本轮正常收尾时确认 flush 成功。 |
| `out-router-notify` | Router<br>`router` | 给前端的通知<br>`notices` | 初分组后按事项异步发 ROUTE_REVIEW，宿主自动编号，对外引用首包。extendReview 可追加新包，不阻塞后续判断。 |
| `out-worker-notify` | Worker<br>`worker` | 给前端的通知<br>`notices` | 成果发布后自动提供提醒。Worker 登记卡点后可发补材料或下载授权通知。 |
| `notice-receipt-router` | 给前端的通知<br>`notices` | Router<br>`router` | 宿主按通知号取整组，直接处理有效目标或 ignore；仅需复判的答复带 notification 排入原会话。 |
| `notice-receipt-worker` | 给前端的通知<br>`notices` | Worker<br>`worker` | 通知 ID 定位原工单、卡点和文件引用。宿主持久接收结果，仅安排一次后续工作。 |
| `out-notes` | Worker<br>`worker` | 任务笔记 Note<br>`notes` | 按确认时保存的延迟，从 steer 投递给原工单 Worker。有内容时发布正式 Note。 |
| `out-tickets` | 工单与节点<br>`ticket` | 工单及其节点流<br>`tickets` | 固定头与节点按 JSONL 保存。刷新直接读取已提交工单并组装 nodes。 |
