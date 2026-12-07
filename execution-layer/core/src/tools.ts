// 构造 Router / Worker 的 HNU 工具定义。原生工具由 HNU 的 DSH 预设提供，
// 适配层只做工具名限制。此处注册的是执行层自有工具，绑定到当轮上下文。
import { basename } from "node:path"
import { Files, ID } from "./files.ts"
import { key } from "./ids.ts"
import type { MessageTools } from "./message-tools.ts"
import type { Notifications } from "./notifications.ts"
import type { readNoteWithEvidence } from "./note-evidence.ts"
import type { Tickets } from "./tickets.ts"
import type { Tool } from "./ports.ts"
import type { AppendTicketNoteArgs, Notification } from "./io.ts"
import { checkAppend, checkCreate, checkMerge, explain } from "./validate.ts"

const str = { type: "string", minLength: 1, pattern: "\\S" }
const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" }
const obj = (properties: object, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false })

// 当轮上下文：Router 侧有包与 Router Session；Worker 侧有工单、工作区与下载授权核验。
export type RouterCtx = { msg: MessageTools; tickets: Tickets; notices: Notifications; packageId: string; routerSessionId: string; newTicketId: string; searched: { value: boolean }; attach?: (ticketId: string) => Promise<RouterDecisionAck>; reviewed?: () => void; ignore?: () => Promise<RouterDecisionAck> }
type RouterDecisionAck = { code: "OK" | "REPLAYED" | "CONFLICT" | "STORE_UNAVAILABLE" | "INVALID_INPUT"; detail?: string }
export type WorkerCtx = {
  msg: MessageTools; tickets: Tickets; notices: Notifications
  ticketId: string; workspace: string; superdot: string; noteId: string; sessionId: string
  pendingInput?: { packageId: string; nodeId: string }
  authorizeDownload(rawId: string): boolean | Promise<boolean>
  readNoteWithEvidence(noteId: string): ReturnType<typeof readNoteWithEvidence>
}

const readPackage = (ctx: { msg: MessageTools }): Tool => ({
  name: "readPackage",
  description: "按包 ID 读取原文和附件。package_role 区分触发消息、后续消息和历史上下文。context_package_refs 是可回读、可对照候选工单的关联包号。",
  parameters: obj({ package_id: str }, ["package_id"]),
  execute: a => ctx.msg.readPackage(a as { package_id: string }),
})
const readRawInBatch = (ctx: { msg: MessageTools }): Tool => ({
  name: "readRawInBatch",
  description: "按原件 ID 批量读取记录，按发送时刻升序返回，缺失项单列。",
  parameters: obj({ raw_ids: { type: "array", items: str } }, ["raw_ids"]),
  execute: a => ctx.msg.readRawInBatch(a as { raw_ids: string[] }),
})
const workerNoticeCodes = ["INPUT_NEEDED", "RESULT_READY", "ERROR"]
const legacyApprovalCodes = ["APPROVAL_REQUIRED", "APPROVAL_NEEDED"]
const recordNotification = (ctx: RouterCtx | WorkerCtx, origin: string, delivered?: Set<string>): Tool => ({
  name: "recordNotification",
  description: origin === "router"
    ? "归属不明确时发 ROUTE_REVIEW，带本轮 package_ref。可选跟进的活动给 create（建单跟进）和 ignore（忽略）；确认归属给 attach:<ticket_id>。正文给出用户作决定需要的任务和分歧，省去候选筛选过程。"
    : "需要用户提供材料或决定时，引用已保存的 blocked 节点发 INPUT_NEEDED，只问当前缺什么。下载许可在 blocked 节点引用附件，并提供 allow 和 decline。文字问题留作直接答复。成果用 publishResult 一次交付；已有会话的 RESULT_READY 可沿用。",
  parameters: obj({
    notification_id: id, code: { enum: origin === "router" ? ["ROUTE_REVIEW", "ERROR"] : workerNoticeCodes }, content: str, occurred_at: { type: "string", format: "date-time" },
    options: { type: "array", items: obj({ value: str, label: str }, ["value", "label"]), minItems: 1 },
    package_ref: obj({ id: str }, ["id"]), ticket_id: str, session_id: str, node_id: str,
  }, ["notification_id", "code", "content", "occurred_at"]),
  execute: async a => {
    const n = a as Notification
    if ("ticketId" in ctx) {
      if (n.ticket_id && n.ticket_id !== ctx.ticketId) return { code: "INVALID_INPUT" }
      if (![...workerNoticeCodes, ...legacyApprovalCodes].includes(n.code)) return { code: "INVALID_INPUT", detail: "需要材料或下载许可时用 INPUT_NEEDED。" }
      if (n.code === "RESULT_READY" || (n.code === "INPUT_NEEDED" || legacyApprovalCodes.includes(n.code))) {
        const ticket = await ctx.tickets.ticket(ctx.ticketId)
        const valid = n.code === "RESULT_READY" ? n.node_id === ticket?.review.result_node_id
          : !!n.node_id && ticket?.review.blocked_node_ids.includes(n.node_id)
        if (n.code === "RESULT_READY" && n.node_id && delivered?.has(n.node_id)) return { code: "REPLAYED" }
        if (!n.node_id || !valid) return { code: "INVALID_INPUT", detail: n.code === "RESULT_READY"
          ? "RESULT_READY 只能关联当前待确认成果。新成果通过 publishResult 自动通知。"
          : "请引用当前未解除的 blocked 节点。" }
      }
      return ctx.notices.record({ ...n, ticket_id: ctx.ticketId, origin })
    }
    if (n.code === "ERROR") return ctx.notices.record({ ...n, origin })
    if (n.code !== "ROUTE_REVIEW" || n.package_ref?.id !== ctx.packageId ||
        n.options?.some(option => !/^(create|ignore|attach:[A-Za-z0-9][A-Za-z0-9_-]*)$/.test(option.value)))
      return { code: "INVALID_INPUT", detail: "ROUTE_REVIEW 的选项值使用 create、ignore 或 attach:工单ID。" }
    const saved = await ctx.notices.record({ ...n, origin })
    if (saved.code === "OK" || saved.code === "REPLAYED") ctx.reviewed?.()
    return saved
  },
})

export function routerTools(ctx: RouterCtx): Tool[] {
  return [
    readPackage(ctx), readRawInBatch(ctx),
    {
      name: "readCandidateTickets",
      description: "列出全部可见工单的标题、简述和已关联包号。遇到追问时用包号和原文识别原工单。",
      parameters: obj({}, []),
      execute: async () => { ctx.searched.value = true; return ctx.tickets.candidates(true) },
    },
    {
      name: "createTicket",
      description: "先读消息包并查询候选。确定是独立任务后，用本轮包号和拟定工单号创建。只记录原始诉求。标题点出任务对象，简述交付目标，requirement 保留会影响结果的事实和约束。",
      parameters: obj({
        package_id: { ...str, const: ctx.packageId }, ticket_id: { ...id, const: ctx.newTicketId },
        title: { ...str, description: "读者能从标题辨认这件事。" },
        description: { ...str, description: "用户要得到什么，便于对照其他工单。" },
        requirement: { ...str, maxLength: 60, description: "用60字以内概括交付目标和关键约束。完整要求由原包保留。" },
      },
        ["package_id", "ticket_id", "title", "description", "requirement"]),
      execute: a => {
        const args = a as Parameters<typeof checkCreate>[0]
        const bad = checkCreate(args, { packageId: ctx.packageId, ticketId: ctx.newTicketId, searched: ctx.searched.value })
        if (!bad) return ctx.tickets.create(args, ctx.routerSessionId)
        const detail = !ctx.searched.value ? "先调用 readCandidateTickets，再用本轮绑定新建工单。"
          : "package_id 和 ticket_id 须原样使用本轮的 package_id 和 new_ticket_id。"
        return Promise.resolve({ ...bad, detail })
      },
    },
    {
      name: "attachToTicket",
      description: "当前包是已有任务的补充或更正时，选择候选工单。原包由宿主交给该工单，无需输出 JSON 或说明。",
      parameters: obj({ ticket_id: id }, ["ticket_id"]),
      execute: async args => {
        const ticketId = (args as { ticket_id?: string })?.ticket_id
        if (!ticketId || !ID.test(ticketId) || !ctx.searched.value || !ctx.attach) return { code: "INVALID_INPUT" }
        const ticket = await ctx.tickets.ticket(ticketId)
        if (!ticket?.description.visible) return { code: "REF_NOT_FOUND" }
        return ctx.attach(ticketId)
      },
    },
    {
      name: "ignorePackage",
      description: "当前包没有需要跟进的任务时，结束接管。",
      parameters: obj({}, []),
      execute: async () => ctx.ignore?.() ?? { code: "INVALID_INPUT" },
    },
    recordNotification(ctx, "router"),
  ]
}

export async function registerWorkerInput(msg: MessageTools, tickets: Tickets, ticketId: string, workspace: string,
  input: { packageId: string; nodeId: string }) {
  const message = await msg.readPackage({ package_id: input.packageId })
  if (message.code === "STORE_UNAVAILABLE") return message
  const text = message.code === "OK" ? message.records.filter(record => record.package_role !== "history")
    .map(record => record.content.trim()).filter(Boolean).join("\n") : ""
  return tickets.append({ ticket_id: ticketId, node: {
    node_id: input.nodeId, kind: "input", text: text || "收到补充消息，原文和附件见消息包。",
    refs: [{ kind: "package", id: input.packageId }],
  } }, workspace, false, true)
}

async function appendWorkerNode(args: AppendTicketNoteArgs, ctx: WorkerCtx, requireUnblocked = false) {
  if (!args || args.node?.kind === "note") return { code: "INVALID_INPUT" }
  const checked = await checkAppend(args, ctx)
  if ("code" in checked) return { ...checked, detail: explain(checked) }
  if (ctx.pendingInput) {
    const { packageId, nodeId } = ctx.pendingInput
    if (checked.node.kind === "input") {
      if (checked.node.node_id !== nodeId || !checked.node.refs.some(ref => ref.kind === "package" && ref.id === packageId))
        return { code: "INVALID_INPUT", detail: "先用本轮 input_node_id 追加 input，refs 引用本轮包。" }
      const input = (await ctx.tickets.ticket(ctx.ticketId))?.nodes.find(node => node.node_id === nodeId)
      if (input?.kind === "input" && input.refs.some(ref => ref.kind === "package" && ref.id === packageId))
        return { code: "REPLAYED" }
    }
  }
  const r = await ctx.tickets.append({ ticket_id: ctx.ticketId, node: checked.node }, ctx.workspace, requireUnblocked)
  if ("blocked_node_ids" in r && r.blocked_node_ids?.length)
    return { ...r, detail: "先向用户说明缺什么，解除卡点后再发布正式成果。" }
  return r.code === "OK" || r.code === "REPLAYED" ? r : { ...r, detail: explain(r) }
}

function workerNode(kind: string, text: string, references: string) {
  return obj({
    kind: { const: kind },
    node_id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*/[A-Za-z0-9][A-Za-z0-9_-]*$" },
    text: { ...str, ...(kind === "result" ? {} : {maxLength: 60}), description: text },
    refs: {
      type: "array", description: references,
      items: { anyOf: [
        obj({ kind: { enum: ["package", "message", "attachment", "artifact", "ticket", "node", "note", "operation"] }, id: str }, ["kind", "id"]),
        obj({ kind: { const: "session" }, id: str, role: { enum: ["router", "worker"] } }, ["kind", "id", "role"]),
      ] },
    },
  }, ["kind", "node_id", "text", "refs"])
}

export function workerTools(ctx: WorkerCtx): Tool[] {
  const delivered = new Set<string>()
  return [
    readPackage(ctx), readRawInBatch(ctx),
    {
      name: "readNoteWithEvidence",
      description: "仅在追溯记忆来源时使用，传记忆条目明确引用的正式 Note ID；当前交付绑定中的 note_id 不是已发布笔记。",
      parameters: obj({ note_id: id }, ["note_id"]),
      execute: a => ctx.readNoteWithEvidence((a as { note_id: string } | null)?.note_id ?? ""),
    },
    {
      name: "askDownloadFile",
      description: "用 file 记录的 ref.id 取得可读取的本地路径。DOWNLOADED 直接取路径；NOT_DOWNLOADED 先请求授权；UNAVAILABLE 请用户补发。",
      parameters: obj({ raw_id: str }, ["raw_id"]),
      execute: async a => {
        const { raw_id } = a as { raw_id: string }
        if (typeof raw_id !== "string" || !raw_id.trim()) return { code: "INVALID_INPUT" }
        if (!await ctx.authorizeDownload(raw_id)) {
          const batch = await ctx.msg.readRawInBatch({ raw_ids: [raw_id] })
          if (batch.code !== "OK") return batch
          const file = batch.records.find(record => record.ref.id === raw_id)
          if (!file) return { code: "REF_NOT_FOUND" }
          if (file.type !== "file") return { code: "INVALID_INPUT" }
          if (file.download_state === "UNAVAILABLE") return { code: "CONFLICT" }
          if (file.download_state !== "DOWNLOADED") return { code: "AUTHORIZATION_REQUIRED" }
        }
        return ctx.msg.askDownloadFile({ raw_id })
      },
    },
    {
      name: "appendTicketNote",
      description: "记录卡点和解卡。归入包由执行本单的 Worker 登记，补充和反馈沿用已登记的输入。新成果交给 publishResult。",
      parameters: obj({
        ticket_id: { ...id, const: ctx.ticketId },
        node: {
          anyOf: [
            workerNode("input", "兼容已有会话的输入节点。", "归入 input 引用本轮包，用交付的节点号。"),
            workerNode("result", "历史会话成果入口，新成果用 publishResult。", "文件用 artifact 引用。"),
            workerNode("blocked", "写出妨碍当前交付的具体缺口，以及用户现在可以提供什么。", "下载许可用 attachment 引用原文件的 ref.id。"),
            workerNode("unblocked", "指出哪份信息已补齐，哪个步骤可以继续。", "用 node 引用原卡点。"),
          ],
        },
      }, ["ticket_id", "node"]),
      execute: a => appendWorkerNode(a as AppendTicketNoteArgs, ctx),
    },
    {
      name: "publishResult",
      description: "把能直接采用的成果交到工单。单个数值用 value，稿件、文件和其他答案用 content。工具确认交付后本轮结束。",
      parameters: obj({
        node_id: { ...str, description: "本工单尚未使用的节点 ID。" },
        value: { type: "number", description: "用户只问一个数值时，填写已核实的数值。宿主直接交付数值，无需正文或回执。" },
        content: { ...str, description: "写可直接使用的成品正文、实质结论或随文件交付的说明。代写按原读者的用法交完整稿件。查询给出结果及采用它所需的范围。附文件时写真实文件名和文件提供的内容。任务复述和完成声明留在正文之外。" },
        receipt: { ...str, maxLength: 60, description: "能帮助委托人定位是哪份成果、看到本版关键变化或采用成果时填写。先点出成果或文件名称再写变化，避免复述任务或成稿。可以直接给答案时省略。" },
        artifacts: { type: "array", items: str, description: "本次交付且已写在工作区 artifacts/ 的文件名。文字已在 content 交付时无需另存。新版文件使用新名字。" },
      }, ["node_id"]),
      execute: async a => {
        const { node_id, value, content, receipt, artifacts = [] } = (a ?? {}) as {
          node_id: string; value?: number; content?: string; receipt?: string; artifacts?: string[]
        }
        const numeric = typeof value === "number" && Number.isFinite(value)
        const text = numeric ? String(value) : content
        if (typeof text !== "string" || !text.trim()) return { code: "INVALID_INPUT", detail: "提供数值 value 或成品正文 content。" }
        if (!numeric && [...text].length > 60 && (typeof receipt !== "string" || !receipt.trim()))
          return { code: "INVALID_INPUT", detail: "请用 receipt 自行概括60字以内的节点摘要，content 保留完整成果。" }
        if (receipt && (typeof receipt !== "string" || [...receipt].length > 60))
          return { code: "INVALID_INPUT", detail: "receipt 请概括到60字以内。" }
        if (!Array.isArray(artifacts) || artifacts.some(name => !name || typeof name !== "string" || basename(name) !== name || name === "." || name === ".."))
          return { code: "INVALID_INPUT" }
        const saved = await appendWorkerNode({ ticket_id: ctx.ticketId, node: {
          node_id, kind: "result", text, ...(receipt?.trim() && !numeric ? { summary: receipt.trim() } : {}), refs: artifacts.map(name => ({ kind: "artifact", id: ctx.ticketId + "/" + name })),
        } }, ctx, true)
        if (saved.code !== "OK" && saved.code !== "REPLAYED") return saved
        delivered.add(node_id)
        const storage = new Files(ctx.superdot)
        const published = artifacts.length ? { files: artifacts.map(name => ({ path: storage.artifactPath(ctx.ticketId + "/" + name) })) } : {}
        const result = { ...saved, node_id, ...published }
        if (numeric) return { ...result, delivery: text }

        const ticket = await ctx.tickets.ticket(ctx.ticketId)
        const node = ticket?.nodes.find(item => item.node_id === node_id)
        const location = artifacts.length ? artifacts.join("、") : ticket?.title
        const summary = receipt?.trim()
        const delivery = summary && summary !== text.trim() ? summary : `在工单中查看《${location}》。`
        if (!node) return { ...result, delivery, content: text }
        const notification_id = "review-" + key(ctx.ticketId, node_id)
        const notice = await ctx.notices.record({ notification_id, code: "RESULT_READY", origin: "worker",
          content: delivery, occurred_at: node.created_at, ticket_id: ctx.ticketId, session_id: ctx.sessionId, node_id })
        const previous = notice.code === "CONFLICT" ? await ctx.notices.get(notification_id) : undefined
        return { ...result, delivery: previous?.content ?? delivery, content: text }
      },
    },
    {
      name: "mergeTickets",
      description: "把一张工单并入另一张，写 merge_in 与 merge_out 两侧节点。",
      parameters: obj({ source_ticket_id: id, target_ticket_id: id, operation_id: str },
        ["source_ticket_id", "target_ticket_id", "operation_id"]),
      execute: async a => {
        const args = a as { source_ticket_id: string; target_ticket_id: string; operation_id: string }
        const saved = await ctx.tickets.operation(args.operation_id)
        const bad = checkMerge(args, { ticketId: ctx.ticketId, saved })
        return bad ? { ...bad, detail: explain(bad) } : ctx.tickets.merge(args)
      },
    },
    recordNotification(ctx, "worker", delivered),
  ]
}

// 06 contract.agentTools：原生工具名由适配层按角色放行。
export const NATIVE_TOOLS = {
  router: ["read"],
  worker: ["read", "read_image", "glob", "grep", "write", "edit", "bash", "job_output"],
  dreamer: [],
  note: [],
} as const
