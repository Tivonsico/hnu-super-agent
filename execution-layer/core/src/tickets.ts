// 工单写入与读取工具的核心逻辑。节点 ID 由调用方给定，宿主补 created_at 并发布引用文件。
import { Conflict, type Files } from "./files.ts"
import type { AppendTicketNoteArgs, CommitAck, CreateTicketArgs, MergeTicketsArgs, TicketWriteReceipt, WorkerInput } from "./io.ts"
import type { Candidate, MessageRef, Node, StoreError, Ticket, TicketHeader } from "./types.ts"
import { ID } from "./ids.ts"

type WriteErr = StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE"> & { blocked_node_ids?: string[] }
const nonEmpty = (s: unknown): s is string => typeof s === "string" && /\S/.test(s)

export const questionText = (text: string) => text.trim().replace(/[。？?！!]+$/, "").trimEnd()

export function ticketVisibility(nodes: Node[]): 0 | 1 {
  const change = nodes.findLast(node => ["stop", "merge_out", "resume"].includes(node.kind))
  return !change || change.kind === "resume" ? 1 : 0
}

// 工单日志决定待审结果、卡点和节点间的处理关系。
export function reviewNodes(nodes: Node[]) {
  let result: string | null = null
  const blocked = new Set<string>()
  const resolutions = new Map<string, string>()
  for (const node of nodes) {
    const targets = node.refs.filter(ref => ref.kind === "node").map(ref => ref.id)
    const targeted = (node.kind === "confirm" || node.kind === "feedback") && result && targets.includes(result)
    if (result && (targeted || ["input", "merge_in", "result", "stop", "merge_out"].includes(node.kind))) {
      resolutions.set(result, node.kind)
      result = null
    }
    if (node.kind === "result") result = node.node_id
    if (node.kind === "blocked") blocked.add(node.node_id)
    if (node.kind === "unblocked") {
      for (const id of targets) if (blocked.delete(id)) resolutions.set(id, "unblocked")
    }
    if (node.kind === "stop" || node.kind === "merge_out") {
      for (const id of blocked) resolutions.set(id, node.kind)
      blocked.clear()
    }
  }
  return { result_node_id: result, blocked_node_ids: [...blocked], resolutions }
}

export class Tickets {
  private files: Files
  private clock: () => string
  constructor(files: Files, clock: () => string) { this.files = files; this.clock = clock }

  // Router 建单：写工单头与首个 requirement 节点（宿主固定 <ticket>/1）。按包 ID 去重。
  async create(args: CreateTicketArgs, routerSessionId: string, originals: MessageRef[] = []): Promise<TicketWriteReceipt | WriteErr> {
    if (![args.package_id, args.title, args.description, args.requirement].every(nonEmpty) || !ID.test(args.ticket_id))
      return { code: "INVALID_INPUT" }
    const header: TicketHeader = {
      ticket_id: args.ticket_id, title: args.title,
      description: { text: args.description }, created_at: this.clock(),
    }
    const first: Node = {
      node_id: `${args.ticket_id}/1`, created_at: header.created_at, kind: "requirement", text: args.requirement,
      refs: [{ kind: "package", id: args.package_id }, { kind: "session", id: routerSessionId, role: "router" }, ...originals],
    }
    const record = await this.files.createTicketRecord({ header, first_node: first })
    if (!("ticket_id" in record)) return record
    try {
      const dispatch = await this.saveFirstInput(args.ticket_id, args.package_id, first.node_id)
      return { code: dispatch.fresh ? "OK" : "REPLAYED", ticket_id: args.ticket_id }
    } catch (e) { return mapError(e) }
  }

  private async saveFirstInput(ticketId: string, packageId: string, nodeId: string) {
    const input = { kind: "package", package_ref: { id: packageId }, input_node_id: nodeId } as const
    const saved = await this.files.saveRecord("first-worker-input", ticketId, input)
    if (saved.state === "conflict") throw new Conflict()
    return { input, fresh: saved.state === "fresh" }
  }

  async firstInput(ticketId: string, packageId: string) {
    type PackageInput = Extract<WorkerInput, { kind: "package" }>
    const saved = await this.files.getRecord<PackageInput>("first-worker-input", ticketId)
    if (saved) return saved
    // 旧工单或中断在固定头发布之后：从首节点恢复原派工输入。
    const first = (await this.files.ticket(ticketId))?.nodes[0]
    if (first?.kind !== "requirement" || !first.refs.some(r => r.kind === "package" && r.id === packageId)) return
    return (await this.saveFirstInput(ticketId, packageId, first.node_id)).input
  }

  // 在追加节点之前发布其引用的工作区成果。
  async append(args: AppendTicketNoteArgs, workspace: string, requireUnblocked = false, requireVisible = false): Promise<CommitAck | WriteErr> {
    return this.files.appendTicketNode({ ticket_id: args.ticket_id, node: { ...args.node, created_at: this.clock() }, workspace, requireUnblocked, requireVisible })
  }

  async appendHost(ticketId: string, node: Omit<Node, "created_at">): Promise<void> {
    await this.files.append(ticketId, { ...node, created_at: this.clock() })
  }

  // 目标 Worker 合并：源单停写后，目标写 merge_in，源单写 merge_out。节点 ID 由原操作稳定计算。
  async merge(args: MergeTicketsArgs): Promise<TicketWriteReceipt | WriteErr> {
    const { source_ticket_id: src, target_ticket_id: tgt, operation_id: op } = args
    if (!ID.test(src) || !ID.test(tgt) || src === tgt || !nonEmpty(op)) return { code: "INVALID_INPUT" }
    try {
      const target = await this.files.ticket(tgt)
      if (!target) return { code: "REF_NOT_FOUND" }
      const intoId = `${tgt}/operation-${op}`
      const at = target.nodes.find(n => n.node_id === intoId)?.created_at ?? this.clock()
      const into: Node = {
        node_id: intoId, created_at: at, kind: "merge_in",
        text: `已并入工单 ${src}，原要求和材料见来源工单。`,
        refs: [{ kind: "operation", id: op }, { kind: "ticket", id: src }],
      }
      const out: Node = {
        node_id: `${src}/operation-${op}`, created_at: at, kind: "merge_out",
        text: `本单已并入工单 ${tgt}，后续工作在 ${tgt} 继续。`,
        refs: [{ kind: "operation", id: op }, { kind: "ticket", id: tgt }],
      }
      return await this.files.commitTicketMerge({ ...args, merge_in: into, merge_out: out })
    } catch (e) { return mapError(e) }
  }

  async candidates(): Promise<Candidate[]> {
    const out: Candidate[] = []
    for await (const t of this.files.readableTickets()) {
      if (t.description.visible === 1) out.push({
        ticket_id: t.ticket_id, title: t.title, description: { text: t.description.text, visible: 1 },
        latest_package_ref: t.package_refs.at(-1) ?? null,
        awaiting_result_confirmation: Boolean(t.review.result_node_id),
      })
    }
    return out
  }

  ticket = (id: string): Promise<Ticket | undefined> => this.files.ticket(id)
  operation = (id: string): Promise<Record<string, unknown> | undefined> => this.files.operation(id)
  async all(): Promise<Ticket[]> {
    const out: Ticket[] = []
    for await (const ticket of this.files.readableTickets()) out.push(ticket)
    return out
  }
}

function mapError(e: unknown): WriteErr {
  if (e instanceof Conflict) return { code: "CONFLICT" }
  if (e instanceof Error && e.message === "REF_NOT_FOUND") return { code: "REF_NOT_FOUND" }
  return { code: "STORE_UNAVAILABLE" }
}
