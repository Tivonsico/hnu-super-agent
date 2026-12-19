// 构造 Router / Worker 的 HNU 工具定义。原生工具由 HNU 的 DSH 预设提供，
// 适配层只做工具名限制。此处注册的是执行层自有工具，绑定到当轮上下文。
import { KeyedSerial } from "./serial.ts"
import { resolve } from "node:path"
import { ID, NODE_ID, key, routerSessionId, workerSessionId } from "./ids.ts"
import type { MessageTools } from "./message-tools.ts"
import type { Notifications } from "./notifications.ts"
import type { readNoteWithEvidence } from "./confirmed-note-evidence.ts"
import type { Tickets } from "./tickets.ts"
import type { Tool } from "./ports.ts"
import type { AppendTicketNoteArgs, Notification, WorkerInput } from "./io.ts"
import type { MessageRef, Ticket } from "./types.ts"
import { checkAppend, checkMerge, explain, isFileName, validTimestamp } from "./validate.ts"

export const str = { type: "string", minLength: 1, pattern: "\\S" }
const shortText = { ...str, maxLength: 60 }
const summarize = (text: string) => [...text].slice(0, 60).join("")
export const id = { type: "string", pattern: ID.source }
export const obj = (properties: object, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false })

export type WorkerCtx = {
  msg: MessageTools; tickets: Tickets; notices: Notifications
  ticketId: string; workspace: string; superdot: string; noteId: string; sessionId: string
  group?: Extract<WorkerInput, { kind: "package" }>
  fused?: boolean
  authorizeDownload(rawId: string): boolean | Promise<boolean>
  readNoteWithEvidence(noteId: string): ReturnType<typeof readNoteWithEvidence>
}

export const readPackage = (read: (args: { package_id: string }) => Promise<unknown>): Tool => ({
  name: "readPackage",
  description: "按包 ID 读取原文和附件。package_role 区分触发消息、后续消息和历史上下文。context_package_refs 可用于核对历史包与候选工单的关系。degraded_refs 中的原件正文不全，按原 ID 用 readRawInBatch 重读。",
  parameters: obj({ package_id: str }, ["package_id"]),
  execute: a => read(a as { package_id: string }),
})
export const readRawInBatch = (ctx: { msg: MessageTools }): Tool => ({
  name: "readRawInBatch",
  description: "按原件 ID 批量读取记录，按发送时刻升序返回。missing_refs 表示未找到，degraded_refs 表示已找到但正文仍不完整。",
  parameters: obj({ raw_ids: { type: "array", items: str } }, ["raw_ids"]),
  execute: a => ctx.msg.readRawInBatch(a as { raw_ids: string[] }),
})
const workerNoticeCodes = ["INPUT_NEEDED", "RESULT_READY", "ERROR"]
const legacyApprovalCodes = ["APPROVAL_REQUIRED", "APPROVAL_NEEDED"]
const recordNotification = (ctx: WorkerCtx, delivered: Set<string>): Tool => ({
  name: "recordNotification",
  description: "需要用户提供材料或决定时，引用已保存的 blocked 节点发 INPUT_NEEDED。把当前问题放在开头，60 字以内。下载许可在 blocked 节点引用附件，并提供 allow 和 decline。成果用 publishResult 一次交付。",
  parameters: obj({
    notification_id: id, code: { enum: workerNoticeCodes }, content: str, occurred_at: { type: "string", format: "date-time" },
    options: { type: "array", items: obj({ value: str, label: str }, ["value", "label"]), minItems: 1 },
    package_ref: obj({ id: str }, ["id"]), ticket_id: str, session_id: str, node_id: str,
  }, ["notification_id", "code", "content", "occurred_at"]),
  execute: async a => {
    const n = a as Notification
    if (n.ticket_id && n.ticket_id !== ctx.ticketId) return { code: "INVALID_INPUT" }
    if (![...workerNoticeCodes, ...legacyApprovalCodes].includes(n.code)) return { code: "INVALID_INPUT", detail: "需要材料或下载许可时用 INPUT_NEEDED。" }
    if (n.code === "RESULT_READY" || (n.code === "INPUT_NEEDED" || legacyApprovalCodes.includes(n.code))) {
      const ticket = await ctx.tickets.ticket(ctx.ticketId)
      const valid = n.code === "RESULT_READY" ? n.node_id === ticket?.review.result_node_id
        : !!n.node_id && ticket?.review.blocked_node_ids.includes(n.node_id)
      if (n.code === "RESULT_READY" && n.node_id && delivered.has(n.node_id)) return { code: "REPLAYED" }
      if (!n.node_id || !valid) return { code: "INVALID_INPUT", detail: n.code === "RESULT_READY"
        ? "RESULT_READY 只能关联当前待确认成果。新成果通过 publishResult 自动通知。"
        : "请核对工单中实际存在的未解除卡点，已有待答通知时沿用原通知。" }
      if (n.code === "INPUT_NEEDED" && [...n.content].length > 60)
        return { code: "INVALID_INPUT", detail: "先写需要用户回答的问题，60 字以内。" }
    }
    if (!validTimestamp(n.occurred_at)) return { code: "INVALID_INPUT" }
    return ctx.notices.record({ ...n, ticket_id: ctx.ticketId, origin: "worker" })
  },
})

async function appendWorkerNode(args: AppendTicketNoteArgs, ctx: WorkerCtx, requireUnblocked = false) {
  if (!args || args.node?.kind === "note") return { code: "INVALID_INPUT" }
  const checked = await checkAppend(args, ctx)
  if ("code" in checked) return { ...checked, detail: explain(checked) }
  if (checked.node.kind === "input") {
    const ticket = await ctx.tickets.ticket(ctx.ticketId)
    const inputRefs = checked.node.refs.filter(ref => ref.kind === "operation" || ref.kind === "package")
    if (inputRefs.length && ticket?.nodes.some(node => ["input", "requirement", "feedback"].includes(node.kind) &&
        inputRefs.every(ref => node.refs.some(saved => saved.kind === ref.kind && saved.id === ref.id))))
      return { code: "REPLAYED" }
    return { code: "INVALID_INPUT", detail: "输入由宿主登记，请沿用已有输入节点。" }
  }
  const { node } = checked
  if ((node.kind === "blocked" || node.kind === "unblocked") && [...node.text].length > 60)
    return { code: "INVALID_INPUT", detail: "60 字以内先写要用户回答的问题或已解除的卡点，完整说明留在会话里。" }
  const r = await ctx.tickets.append({ ticket_id: ctx.ticketId, node: {
    ...node, ...(args.node.summary ? { summary: args.node.summary } : {}),
  } }, ctx.workspace, requireUnblocked, true)
  if ("blocked_node_ids" in r && r.blocked_node_ids?.length)
    return { ...r, detail: "先向用户说明缺什么，解除卡点后再发布正式成果。" }
  return r.code === "OK" || r.code === "REPLAYED" ? r : { ...r, detail: explain(r) }
}

function workerNode(kind: string, text: string, references: string) {
  return obj({
    kind: { const: kind },
    node_id: { type: "string", pattern: NODE_ID.source },
    text: { ...(kind === "blocked" || kind === "unblocked" ? shortText : str), description: text },
    refs: {
      type: "array", description: references,
      items: { anyOf: [
        obj({ kind: { enum: ["package", "message", "attachment", "artifact", "ticket", "node", "note", "operation"] }, id: str }, ["kind", "id"]),
        obj({ kind: { const: "session" }, id: str, role: { enum: ["router", "worker"] } }, ["kind", "id", "role"]),
      ] },
    },
  }, ["kind", "node_id", "text", "refs"])
}

async function workerEvidence(ctx: WorkerCtx) {
  const tickets: Ticket[] = []
  const visited = new Set<string>()
  const visit = async (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    const ticket = await ctx.tickets.ticket(id)
    if (!ticket) return
    tickets.push(ticket)
    for (const node of ticket.nodes)
      if (node.kind === "merge_in")
        for (const ref of node.refs) if (ref.kind === "ticket") await visit(ref.id)
  }
  await visit(ctx.ticketId)
  const packages = new Set(ctx.group?.package_refs?.map(ref => ref.id))
  const originals = new Set<string>()
  for (const ticket of tickets) for (const node of ticket.nodes) {
    if (!["requirement", "input", "feedback"].includes(node.kind)) continue
    for (const ref of node.refs) {
      if (ref.kind === "package") packages.add(ref.id)
      if (ref.kind === "attachment" || ref.kind === "message") originals.add(ref.id)
    }
  }
  return { packages, originals }
}

export function workerTools(ctx: WorkerCtx): Tool[] {
  const delivered = new Set<string>()
  const opened = new Set<string>()
  const originals = new Map<string, MessageRef>()
  const group = ctx.group
  const refs = group?.package_refs ?? []
  const first = group?.input_node_id === ctx.ticketId + "/1"
  const fusion = new KeyedSerial()
  const fuse: Tool = {
    name: "fusePackages",
    description: "读齐本组原包，先保存融合后的有效要求，再办理。新单同时填写标题和一句简述；归入时只填本次有效变化。宿主绑定全部包和节点编号。",
    parameters: obj({ title: { ...str, description: "新单的事项简称。" }, description: { ...str, description: "一句话概括预期成果。" },
      requirement: { ...str, description: "写成可以直接执行的一份要求。更正已明确时只写最终生效值，移除旧值及更正过程，不得逐包拼接。追加时只写本次变化。" } }, ["requirement"]),
    execute: args => fusion.run("group", async () => {
      if (!group) return { code: "INVALID_INPUT" }
      const { title, description, requirement } = args as Record<string, string>
      if (!requirement?.trim() || (first ? !title?.trim() || !description?.trim() : title !== undefined || description !== undefined))
        return { code: "INVALID_INPUT", detail: "新单填写 title、description、requirement；追加只填 requirement。" }
      if (ctx.fused) {
        const ticket = await ctx.tickets.ticket(ctx.ticketId)
        const node = ticket?.nodes.find(n => n.node_id === group.input_node_id)
        if (node?.text !== requirement || (first && (ticket?.title !== title || ticket.description.text !== description)))
          return { code: "CONFLICT", detail: "本组已保存，请沿用已有节点。" }
        return { code: "REPLAYED", node_id: group.input_node_id }
      }
      const missing = refs.filter(ref => !opened.has(ref.id))
      if (missing.length) return { code: "INVALID_INPUT", detail: "先用 readPackage 读齐原包。", missing }
      if (originals.size && [title, description, requirement].some(t => t && /(?:学习通作业|附件)正文暂未读取/.test(t)))
        return { code: "INVALID_INPUT", detail: "重读原件，只写已核实的要求。" }
      const saved = first
        ? await ctx.tickets.create({ ticket_id: ctx.ticketId, package_id: refs[0].id, package_refs: refs,
            title, description, requirement }, routerSessionId(ctx.superdot), [...originals.values()])
        : await ctx.tickets.append({ ticket_id: ctx.ticketId, node: { node_id: group.input_node_id, kind: "input",
            text: requirement, refs: [...refs.map(({ id }) => ({ kind: "package" as const, id })), ...originals.values()] } }, ctx.workspace, false, true)
      if (saved.code !== "OK" && saved.code !== "REPLAYED") return saved
      if (first) await ctx.tickets.appendHost(ctx.ticketId, {
        node_id: ctx.ticketId + "/session", kind: "session", text: "Worker 开始处理。",
        refs: [{ kind: "session", id: workerSessionId(ctx.ticketId), role: "worker" }],
      })
      ctx.fused = true
      return { code: saved.code, node_id: group.input_node_id }
    }),
  }
  const unauthorized = { code: "AUTHORIZATION_REQUIRED" } as const
  const readBoundPackage = async (args: { package_id: string }) => {
    if (typeof args?.package_id !== "string" || !args.package_id.trim()) return { code: "INVALID_INPUT" } as const
    const { packages } = await workerEvidence(ctx)
    if (!packages.has(args.package_id)) return unauthorized
    const result = await ctx.msg.readPackage(args)
    if (result.code === "OK" && refs.some(ref => ref.id === args.package_id)) {
      opened.add(args.package_id)
      const degraded = new Set(result.degraded_refs?.map(ref => ref.id))
      for (const { ref, package_role } of result.records) if (package_role !== "history" && degraded.has(ref.id))
        originals.set(ref.id, { kind: "message", id: ref.id })
    }
    return result
  }
  const checkRaw = async (ids: string[]) => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && id.trim())) return { code: "INVALID_INPUT" } as const
    if (!ids.length) return
    const { packages, originals } = await workerEvidence(ctx)
    const missing = new Set(ids.filter(id => !originals.has(id)))
    if (!missing.size) return
    let unavailable = false
    for (const package_id of packages) {
      const batch = await ctx.msg.readPackage({ package_id })
      if (batch.code === "STORE_UNAVAILABLE") unavailable = true
      if (batch.code !== "OK") continue
      for (const { ref } of batch.records) missing.delete(ref.id)
      for (const { id } of batch.missing_refs) missing.delete(id)
      if (!missing.size) return
    }
    return unavailable ? { code: "STORE_UNAVAILABLE" } as const : unauthorized
  }
  const tools: Tool[] = [
    fuse, readPackage(readBoundPackage),
    { ...readRawInBatch(ctx), execute: async args => {
      const raw_ids = (args as { raw_ids?: string[] } | null)?.raw_ids!
      return await checkRaw(raw_ids) ?? await ctx.msg.readRawInBatch({ raw_ids })
    } },
    {
      name: "readNoteWithEvidence",
      description: "核查记忆出处时，按已发布的正式 Note 编号读取笔记与原始依据。",
      parameters: obj({ note_id: id }, ["note_id"]),
      execute: a => ctx.readNoteWithEvidence((a as { note_id: string } | null)?.note_id ?? ""),
    },
    {
      name: "askDownloadFile",
      description: "用 file 记录的 ref.id 取得可读取的本地路径。DOWNLOADED 直接取路径；NOT_DOWNLOADED 先请求授权；UNAVAILABLE 请用户补发。",
      parameters: obj({ raw_id: str }, ["raw_id"]),
      execute: async a => {
        const raw_id = (a as { raw_id?: string } | null)?.raw_id!
        const denied = await checkRaw([raw_id])
        if (denied) return denied
        const authorized = await ctx.authorizeDownload(raw_id)
        if (!authorized) {
          const batch = await ctx.msg.readRawInBatch({ raw_ids: [raw_id] })
          if (batch.code !== "OK") return batch
          const file = batch.records.find(record => record.ref.id === raw_id)
          if (!file) return { code: "REF_NOT_FOUND" }
          if (file.type !== "file") return { code: "INVALID_INPUT" }
          if (file.download_state === "UNAVAILABLE") return { code: "CONFLICT" }
          if (file.download_state !== "DOWNLOADED") return { code: "AUTHORIZATION_REQUIRED" }
        }
        return ctx.msg.askDownloadFile({ raw_id }, authorized)
      },
    },
    {
      name: "appendTicketNote",
      description: "记录卡点和解卡。重用旧卡点时回执提供原 node_id，用它关联通知与解卡。输入由宿主登记，新成果交给 publishResult。",
      parameters: obj({
        ticket_id: { ...id, const: ctx.ticketId },
        node: {
          anyOf: [
            workerNode("input", "兼容已有会话的输入节点。", "归入 input 引用本轮包，用交付的节点号。"),
            workerNode("result", "历史会话成果入口，新成果用 publishResult。", "文件用 artifact 引用。"),
            workerNode("blocked", "60 字以内，开头直接写要用户回答的问题或补充的材料。", "下载许可用 attachment 引用原文件的 ref.id。"),
            workerNode("unblocked", "60 字以内，先说已补齐的信息或已解除的卡点。", "用 node 引用原卡点。"),
          ],
        },
      }, ["ticket_id", "node"]),
      execute: async a => {
        const args = a as AppendTicketNoteArgs
        if (args?.node?.kind === "blocked" && Array.isArray(args.node.refs)) {
          const denied = await checkRaw(args.node.refs.filter(ref => ref?.kind === "attachment").map(ref => ref.id))
          if (denied) return denied
        }
        return appendWorkerNode(args, ctx)
      },
    },
    {
      name: "publishResult",
      description: "交付本版唯一可直接采用的成果：单个数值填 value，其余填 content。保存成功后，再在对话框里给用户留一段简短总结。",
      parameters: obj({
        node_id: { ...str, description: "本工单尚未使用的节点 ID。" },
        value: { type: "number", description: "用户只问单个确定数值时填写，宿主直接交付。" },
        content: { ...str, description: "可直接使用的成品正文或结论；交付文件时，用一两句话写明真实文件名、主要内容和本版关键变化。不写完成声明、过程解释或备选版本。" },
        receipt: { ...shortText, description: "60 字以内，先写核心结论或新版文件名。无附件且正文超过 60 字时必填，完整成稿留在 content。" },
        artifacts: { type: "array", items: str, description: "本次写入 artifacts/ 的新文件名。每件作品默认只交一种格式，改版换新名字；纯文字无需填写。" },
      }, ["node_id"]),
      execute: async a => {
        const { node_id, value, content, receipt, artifacts = [] } = (a ?? {}) as {
          node_id: string; value?: number; content?: string; receipt?: string; artifacts?: string[]
        }
        const numeric = typeof value === "number" && Number.isFinite(value)
        const text = numeric ? String(value) : content
        if (typeof text !== "string" || !text.trim()) return { code: "INVALID_INPUT", detail: "提供数值 value 或成品正文 content。" }
        if (!Array.isArray(artifacts) || !artifacts.every(isFileName))
          return { code: "INVALID_INPUT" }
        if (!numeric && receipt !== undefined && (typeof receipt !== "string" || !receipt.trim() || [...receipt.trim()].length > 60))
          return { code: "INVALID_INPUT", detail: "请把 receipt 概括到 60 字以内，完整正文保留在 content。" }
        const summary = numeric ? undefined : receipt?.trim()
        const shortResult = [...text].length <= 60
        const ticket = numeric || summary || artifacts.length ? undefined : await ctx.tickets.ticket(ctx.ticketId)
        if (!numeric && !summary && !artifacts.length && !shortResult &&
            !ticket?.nodes.some(node => node.node_id === node_id && node.kind === "result"))
          return { code: "INVALID_INPUT", detail: "正文超过 60 字，请在 receipt 另写一句核心结论，最多 60 字。" }
        const delivery = numeric ? text : summary || summarize(`在工单中查看《${artifacts.join("、") || ticket?.title || "本次成果"}》。`)
        const refs = artifacts.map(name => ({ kind: "artifact" as const, id: ctx.ticketId + "/" + name }))
        const saved = await appendWorkerNode({ ticket_id: ctx.ticketId, node: {
          node_id, kind: "result", text, summary: numeric ? text : summary || (shortResult && !artifacts.length ? text : delivery), refs,
        } }, ctx, true)
        if (saved.code !== "OK" && saved.code !== "REPLAYED") return saved
        delivered.add(node_id)
        const files = refs.map(ref => ({ path: resolve(ctx.superdot, "artifacts", ref.id) }))
        const result = { ...saved, node_id, delivery, content: text, ...(files.length ? { files } : {}) }
        if (numeric) return { ...saved, node_id, delivery, ...(files.length ? { files } : {}) }
        const committed = await ctx.tickets.ticket(ctx.ticketId)
        const node = committed?.nodes.find(item => item.node_id === node_id)
        if (!node) return result
        const notification_id = "review-" + key(ctx.ticketId, node_id)
        const notice = await ctx.notices.record({ notification_id, code: "RESULT_READY", origin: "worker",
          content: delivery, occurred_at: node.created_at, ticket_id: ctx.ticketId, session_id: ctx.sessionId, node_id })
        const previous = notice.code === "CONFLICT" ? await ctx.notices.get(notification_id) : undefined
        return { ...result, delivery: previous?.content ?? delivery }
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
    recordNotification(ctx, delivered),
  ]
  if (group) for (const tool of tools) {
    if (!["appendTicketNote", "publishResult", "recordNotification", "mergeTickets"].includes(tool.name)) continue
    const execute = tool.execute
    tool.execute = async args => ctx.fused ? execute(args) : { code: "INVALID_INPUT", detail: "先用 fusePackages 保存本组要求。" }
  }
  return tools
}

// 06 contract.agentTools：原生工具名由适配层按角色放行。
export const NATIVE_TOOLS = {
  router: ["read"],
  worker: ["read", "read_image", "glob", "grep", "write", "edit", "bash", "job_output"],
  dreamer: [],
  note: [],
} as const

export { routerTools } from "./router.ts"
