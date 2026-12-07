import { randomUUID } from "node:crypto"
// 执行宿主：Router / Worker 的生命周期、工单操作、通知处理与下载流程。
// 宿主登记工单操作，Worker 写执行节点，确认后的专用回合发布 Note。
import { join } from "node:path"
import { mkdir } from "node:fs/promises"
import { DurableQueue } from "./durable-queue.ts"
import { ConfirmedNotes, type NoteSteer } from "./confirmed-notes.ts"
import { Conflict, Files, ID } from "./files.ts"
import { Tickets } from "./tickets.ts"
import { Notifications } from "./notifications.ts"
import { MemoryReviews } from "./memory-review.ts"
import { MessageTools } from "./message-tools.ts"
import { readNoteEvidence, readNoteWithEvidence } from "./note-evidence.ts"
import { loadRolePrompt, loadTurnGuidance } from "./prompts.ts"
import { skillTool } from "./skills.ts"
import { registerWorkerInput, routerTools, workerTools, NATIVE_TOOLS } from "./tools.ts"
import { deliveryRequestId, downloadOperationId, key, newTicketId, routerSessionId, workerSessionId } from "./ids.ts"
import type { AgentLoop, AgentSpec, RunEnd, Tool } from "./ports.ts"
import type {
  ActionReceipt, ConfirmReceipt, ConfirmRequest, NotificationOutcome, NotificationReplyInput,
  NotifyReceipt, RouterBinding, RouterPackageDelivery, SteerRequest, WorkerBinding, WorkerInput,
} from "./io.ts"
import type { EvidenceRef, Node, StoreError } from "./types.ts"

export type Prompts = { router: string; worker: string }
export type OrchestratorDeps = {
  superdot: string
  files: Files
  loop: AgentLoop
  store: MessageTools
  prompts?: Prompts
  clock?: () => string
}
type Err = StoreError
type OperationResult = { replay: boolean } | Err
type RouterDecision = { ticket_id: string } | { ignore: true }
type PackageInput = Extract<WorkerInput, { kind: "package" }>
type WorkerTurnInput = WorkerInput | { kind: "confirm"; note: NoteSteer; tool: Tool; prompt: string }
type WorkerDispatch = { ticket_id: string; input: PackageInput; mode: "queue" | "steer" }
const ok = <T>(v: T | Err): v is T => !(v && typeof v === "object" && "code" in v && isErrCode((v as Err).code))
const isErrCode = (c: string): boolean =>
  ["INVALID_INPUT", "REF_NOT_FOUND", "CONFLICT", "STORE_UNAVAILABLE", "AUTHORIZATION_REQUIRED", "TICKET_HIDDEN"].includes(c)

// Limits active model turns. A delivery waiting on its ticket takes no worker slot.
class TurnSlots {
  private available: number
  private waiting: Array<() => void> = []
  constructor(limit: number) { this.available = limit }

  async run<T>(turn: () => Promise<T>): Promise<T> {
    if (this.available > 0) this.available--
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try { return await turn() }
    finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.available++
    }
  }
}

export class Orchestrator {
  private routerSlots = new TurnSlots(4)
  private workerSlots = new TurnSlots(4)
  private workerTurns = new Map<string, Promise<void>>()
  private packages: DurableQueue<{ package_id: string }>
  private workerPackages: DurableQueue<WorkerDispatch>
  private confirmedNotes: ConfirmedNotes
  private superdot: string
  private files: Files
  private loop: AgentLoop
  private store: MessageTools
  private prompts?: Prompts
  private clock: () => string
  private tickets: Tickets
  readonly notices: Notifications
  readonly memory: MemoryReviews

  constructor(deps: OrchestratorDeps) {
    this.superdot = deps.superdot
    this.files = deps.files
    this.loop = deps.loop
    this.store = deps.store
    this.prompts = deps.prompts
    this.packages = new DurableQueue(this.files, "takeover", "package-done", id => this.runRouter(id))
    this.workerPackages = new DurableQueue(this.files, "worker-package", "worker-package-done", async (_, job) => {
      try { await this.deliverWorker(job.ticket_id, job.input, job.mode) }
      catch (error) {
        if (!(error instanceof Conflict) || job.mode !== "steer") throw error
        await this.runRouter(job.input.package_ref.id, undefined, true)
      }
    })
    this.clock = deps.clock ?? (() => new Date().toISOString())
    this.tickets = new Tickets(this.files, this.clock)
    this.notices = new Notifications(this.files, {
      router: o => this.onRouterReceipt(o),
      worker: (o, receivedAt) => this.onWorkerReceipt(o, receivedAt),
    }, this.clock)
    this.memory = new MemoryReviews(this.files, this.notices, this.clock, this.readNoteWithEvidence)
    this.confirmedNotes = new ConfirmedNotes(this.files, (ticketId, note, tool, prompt, attempt) =>
      this.deliverWorker(ticketId, { kind: "confirm", note, tool, prompt }, "steer", attempt),
    this.workspace, this.store, () => this.memory.check())
  }

  // —— Router：看门狗唤醒，判断并派发 ——
  async resumePackages() {
    await this.workerPackages.resume(undefined, true)
    await this.packages.resume()
  }

  async stopPackages() {
    await this.packages.stop()
    await this.workerPackages.stop()
  }

  async waitForPackageWork() {
    await this.packages.idle()
    await this.workerPackages.idle()
  }
  resumeConfirmedNotes = () => this.confirmedNotes.resume()
  stopConfirmedNotes = () => this.confirmedNotes.stop()
  waitForConfirmedNotes = () => this.confirmedNotes.idle()

  async notify(packageRef: { id: string }): Promise<NotifyReceipt | StoreError<"INVALID_INPUT" | "STORE_UNAVAILABLE">> {
    const id = packageRef?.id
    if (typeof id !== "string" || !id.trim()) return { code: "INVALID_INPUT" }
    try {
      return { code: await this.packages.accept(id, { package_id: id }), package_ref: { id } }
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  async packageStatus(ids: string[]): Promise<Record<string, "linked" | "ignored" | "failed">> {
    const idsToCheck = new Set(ids)
    const linked = new Set<string>()
    for (const ticket of await this.tickets.all()) {
      if (ticket.description.visible) for (const ref of ticket.package_refs) if (idsToCheck.has(ref.id)) linked.add(ref.id)
    }
    const states = await Promise.all([...idsToCheck].map(async id => {
      if (linked.has(id)) return [id, "linked"] as const
      if (this.packages.isWaitingToRetry(id)) return [id, "failed"] as const
      if (!await this.files.getRecord("package-done", id)) return
      const attempt = (await this.files.getRecord<{ n: number }>("router-attempt-package", id))?.n ?? 0
      const request = deliveryRequestId(routerSessionId(id), "package", id)
      const decision = await this.files.getRecord<RouterDecision>("router-decision", attempt ? request + "-" + attempt : request)
      if (decision && "ignore" in decision) return [id, "ignored"] as const
    }))
    return Object.fromEntries(states.filter(state => state !== undefined))
  }

  private async runRouter(packageId: string, notification?: NotificationReplyInput, allowRecheck = false): Promise<void> {
    const sessionId = routerSessionId(packageId)
    const ticketId = newTicketId(packageId)
    const pending = await this.tickets.firstInput(ticketId, packageId)
    if (pending) return this.launchPackage(ticketId, pending)
    let requestedReview = false
    const attemptKey = notification ? notification.notification_id : packageId
    const deliveryKind = notification ? "notification" : "package"
    const attempts = "router-attempt-" + deliveryKind
    const attempt = (await this.files.getRecord<{ n: number }>(attempts, attemptKey))?.n ?? 0
    const requestId = deliveryRequestId(sessionId, deliveryKind, attemptKey)
    const decisionId = attempt ? requestId + "-" + attempt : requestId
    const saveDecision = async (decision: RouterDecision) => {
      try {
        const saved = await this.files.saveRecord("router-decision", decisionId, decision)
        return { code: ({ fresh: "OK", replay: "REPLAYED", conflict: "CONFLICT" } as const)[saved.state] }
      } catch { return { code: "STORE_UNAVAILABLE" as const } }
    }
    const dispatch = async (decision: RouterDecision) => {
      if ("ticket_id" in decision) {
        try { await this.attachPackage(decision.ticket_id, packageId) }
        catch (error) {
          if (error instanceof Conflict) await this.files.putRecord(attempts, attemptKey, { n: attempt + 1 })
          throw error
        }
      }
    }
    const saved = await this.files.getRecord<RouterDecision>("router-decision", decisionId)
    if (saved) {
      try { return await dispatch(saved) }
      catch (error) {
        if (!(error instanceof Conflict) || !allowRecheck) throw error
        return this.runRouter(packageId, notification)
      }
    }
    const searched = { value: false }
    const ignore = async () => {
      if (!searched.value) {
        const original = await this.store.readPackage({ package_id: packageId })
        if (original.code !== "OK") return { code: "STORE_UNAVAILABLE" } as const
        if (original.context_package_refs?.length)
          return { code: "INVALID_INPUT", detail: "此包关联历史消息包，请先查候选工单再决定是否忽略。" } as const
      }
      return saveDecision({ ignore: true })
    }
    const tools = routerTools({
      attach: id => saveDecision({ ticket_id: id }), ignore,
      reviewed: () => { requestedReview = true }, msg: this.store, tickets: this.tickets, notices: this.notices,
      packageId, routerSessionId: sessionId, newTicketId: ticketId, searched,
    })
    const end = await this.routerSlots.run(async () => {
      const [candidates, original] = await Promise.all([
        this.tickets.candidates(true),
        this.store.readPackage({ package_id: packageId }),
      ])
      if (original.code !== "OK") throw new Error("Router could not read package: " + original.code)
      const related = new Set(original.context_package_refs)
      const binding: RouterBinding = {
        package_id: packageId,
        session_id: sessionId,
        superdot: this.superdot,
        new_ticket_id: ticketId,
        candidate_tickets: candidates.map(({ package_refs, ...candidate }) => candidate),
        related_ticket_ids: candidates.filter(ticket => ticket.package_refs?.some(ref => related.has(ref.id)))
          .map(ticket => ticket.ticket_id),
        ...(notification ? { notification } : {}),
      }
      const agent = await this.spawn({ sessionId, role: "router", cwd: this.superdot, ...await this.rolePrompt("router"),
        guidance: await loadTurnGuidance(notification ? "route-review" : "route"), tools: [...tools, skillTool(this.superdot)] })
      try {
        await agent.send(decisionId, JSON.stringify(binding), "queue")
        return await agent.idle()
      } finally { await agent.dispose() }
    })
    // 新建：Router 用 createTicket 落盘后，宿主启动 Worker。
    const input = await this.tickets.firstInput(ticketId, packageId)
    if (input) return this.launchPackage(ticketId, input)
    const decision = await this.files.getRecord<RouterDecision>("router-decision", decisionId)
    if (decision) return dispatch(decision)
    const attach = end.ok ? parseDelivery(end.text) : undefined
    if (attach && ID.test(attach.ticket_id) && attach.package_ref.id === packageId) {
      const legacyDecision = { ticket_id: attach.ticket_id }
      const ack = await saveDecision(legacyDecision)
      if (!ok(ack)) throw new Error(ack.code)
      return dispatch(legacyDecision)
    }
    if (requestedReview) return
    if (end.ok && /^ignore(?:[。.!！]?|\s*[（(].*[）)])$/i.test(end.text.trim())) {
      if (ok(await ignore())) return
    }
    await this.files.putRecord(attempts, attemptKey, { n: attempt + 1 })
    throw new Error(end.error ? "Router failed: " + end.error.code : "Router did not commit a decision")
  }

  private async launchPackage(ticketId: string, input: PackageInput): Promise<void> {
    await this.workerPackages.accept(key(ticketId, input.package_ref.id), { ticket_id: ticketId, input, mode: "queue" })
  }

  private async attachPackage(ticketId: string, packageId: string): Promise<void> {
    const ticket = await this.files.ticket(ticketId)
    if (!ticket?.description.visible) throw new Conflict("Worker ticket is unavailable")
    const firstPackage = ticket.nodes[0]?.refs.find(ref => ref.kind === "package")?.id
    if (firstPackage && !ticket.nodes.some(node => node.kind === "session")) {
      const first = await this.tickets.firstInput(ticketId, firstPackage)
      if (first) await this.launchPackage(ticketId, first)
    }
    const suffix = ID.test(packageId) ? "package-" + packageId
      : "delivery-" + deliveryRequestId(workerSessionId(ticketId), "package", packageId)
    const input = { kind: "package", package_ref: { id: packageId }, input_node_id: ticketId + "/" + suffix } as const
    await this.workerPackages.accept(key(ticketId, packageId), { ticket_id: ticketId, input, mode: "steer" })
  }

  // —— 用户对已有工单的操作 ——
  async action(req: SteerRequest): Promise<ActionReceipt | StoreError> {
    const ticketId = req?.operation === "merge" ? req.target_ticket_id : req?.ticket_id
    if (!["supplement", "feedback", "stop", "resume", "recover", "merge"].includes(req?.operation)
        || (req.operation === "merge" && (!ID.test(req.source_ticket_id ?? "") || req.source_ticket_id === ticketId)))
      return { code: "INVALID_INPUT" }
    const result = await this.commitOperation(req, ticketId, () => this.applyOperation(req, ticketId))
    if (!ok(result)) return result
    return { code: result.replay ? "REPLAYED" : "ACCEPTED", operation_id: req.operation_id, ticket_id: ticketId }
  }

  private operationLocks = new Map<string, Promise<void>>()

  private async commitOperation(req: SteerRequest | ConfirmRequest, ticketId: string, apply: () => Promise<void | OperationResult>): Promise<OperationResult> {
    if (typeof req?.operation_id !== "string" || !req.operation_id.trim() || typeof ticketId !== "string" || !ID.test(ticketId))
      return { code: "INVALID_INPUT" }
    const receivedAt = this.clock()
    const id = req.operation_id
    const previous = this.operationLocks.get(id)
    let release!: () => void
    const lock = new Promise<void>(resolve => { release = resolve })
    this.operationLocks.set(id, lock)
    try {
      await previous
      const saved = await this.files.saveOperation(req, receivedAt)
      if (saved.state === "conflict") return { code: "CONFLICT" }
      if (req.operation !== "merge" && await this.files.getRecord("completed-operation", id)) return { replay: true }
      const outcome = await apply()
      if (outcome) return outcome
      await this.files.putRecord("completed-operation", id, { operation_id: id })
      return { replay: false }
    } catch (e) {
      return { code: e instanceof Conflict ? "CONFLICT" : "STORE_UNAVAILABLE" }
    } finally {
      release()
      if (this.operationLocks.get(id) === lock) this.operationLocks.delete(id)
    }
  }

  async readOperationEvidence({ operation_id }: { operation_id: string }) {
    if (typeof operation_id !== "string" || !operation_id.trim()) return { code: "INVALID_INPUT" } as const
    try {
      const evidence = await this.files.operationEvidence(operation_id)
      return evidence ? { code: "OK", ...evidence } as const : { code: "REF_NOT_FOUND" } as const
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  private async applyOperation(req: SteerRequest, ticketId: string): Promise<void | OperationResult> {
    const t = await this.files.ticket(ticketId)
    if (!t) return { code: "REF_NOT_FOUND" }
    const op = req.operation_id
    const nodeId = `${ticketId}/operation-${op}`
    switch (req.operation) {
      case "supplement": {
        await this.appendHostNode(ticketId, { node_id: nodeId, kind: "input", text: supplementText(req), refs: opRefs(op, req.attachment_refs) })
        return this.deliverWorker(ticketId, { kind: "operation", operation_id: op, input_node_id: nodeId })
      }
      case "feedback": {
        await this.appendHostNode(ticketId, { node_id: nodeId, kind: "feedback", text: req.text ?? "（见附件）", refs: [{ kind: "operation", id: op }, { kind: "node", id: req.node_id }, ...(req.attachment_refs ?? []).map(r => ({ kind: "attachment", id: r.id } as EvidenceRef))] })
        return this.deliverWorker(ticketId, { kind: "operation", operation_id: op, input_node_id: nodeId })
      }
      case "stop": {
        await this.appendHostNode(ticketId, { node_id: nodeId, kind: "stop", text: "用户终止了本工单。", refs: [{ kind: "operation", id: op }] })
        await this.cancelWorker(ticketId)
        return
      }
      case "resume": {
        await this.appendHostNode(ticketId, { node_id: nodeId, kind: "resume", text: "用户恢复了本工单。", refs: [{ kind: "operation", id: op }] })
        return this.deliverWorker(ticketId, { kind: "operation", operation_id: op, input_node_id: nodeId })
      }
      case "recover": {
        await this.appendHostNode(ticketId, { node_id: nodeId, kind: "recover", text: "上轮执行中断，按已保存的工单继续。", refs: [{ kind: "operation", id: op }, { kind: "node", id: req.node_id }] })
        return this.deliverWorker(ticketId, { kind: "operation", operation_id: op, input_node_id: nodeId })
      }
      case "merge": {
        // merge_in 表明目标 Worker 已执行过原操作。恢复时直接补齐源单。
        const isMergeIn = (n: Node) => n.kind === "merge_in" && n.node_id === nodeId
        const started = t.nodes.some(isMergeIn)
        if (!started) {
          const source = await this.files.ticket(req.source_ticket_id)
          if (!source) return { code: "REF_NOT_FOUND" }
          if (!t.description.visible) return { code: "TICKET_HIDDEN" }
          if (!source.description.visible) return { code: "CONFLICT" }
          await this.cancelWorker(req.source_ticket_id)
          const attempt = (await this.files.getRecord<{ n: number }>("merge-attempt", op))?.n ?? 0
          await this.files.putRecord("merge-attempt", op, { n: attempt + 1 })
          await this.deliverWorker(ticketId, { kind: "operation", operation_id: op }, "steer", attempt)
          const target = await this.files.ticket(ticketId)
          if (!target?.nodes.some(isMergeIn)) return { code: (await this.files.ticket(req.source_ticket_id))?.description.visible
            ? "STORE_UNAVAILABLE" : "CONFLICT" }
        }
        const ack = await this.tickets.merge(req)
        if (!("ticket_id" in ack)) return ack
        return { replay: started && ack.code === "REPLAYED" }
      }
    }
  }

  // 用户确认成果：宿主直接写 confirm 节点，刷新即可见。
  async confirm(req: ConfirmRequest): Promise<ConfirmReceipt | StoreError> {
    const nodeId = `${req.ticket_id}/operation-${req.operation_id}`
    const result = await this.commitOperation(req, req.ticket_id, async () => {
      const ticket = await this.files.ticket(req.ticket_id)
      if (!ticket) return { code: "REF_NOT_FOUND" }
      const existing = ticket.nodes.find(node => node.node_id === nodeId)
      if (!existing && ticket.review.result_node_id !== req.node_id) return { code: "CONFLICT" }
      const job = { ticket_id: req.ticket_id, operation_id: req.operation_id, result_node_id: req.node_id, confirm_node_id: nodeId }
      const scheduled = await this.confirmedNotes.prepare(job, (await this.memory.policy()).note_delay_minutes)
      await this.files.append(req.ticket_id, { node_id: nodeId, created_at: existing?.created_at ?? this.clock(), kind: "confirm", text: "用户确认成果。", refs: [{ kind: "operation", id: req.operation_id }, { kind: "node", id: req.node_id }] })
      await this.confirmedNotes.enqueue(scheduled)
    })
    if (!ok(result)) return result
    return { code: result.replay ? "REPLAYED" : "OK", operation_id: req.operation_id, ticket_id: req.ticket_id, node_id: nodeId }
  }

  // —— 视图 ——
  getTicket = (id: string) => this.tickets.ticket(id)
  confirmedNoteStatus = async (ticketId: string, node: Node) => {
    const result = node.refs.find(ref => ref.kind === "node")
    const operation = node.refs.find(ref => ref.kind === "operation")
    if (node.kind === "confirm" && result && operation) return this.confirmedNotes.status({
      ticket_id: ticketId, confirm_node_id: node.node_id, result_node_id: result.id, operation_id: operation.id,
    })
  }
  readCommittedNote = (args: { note_id: string }) => this.files.readCommittedNote(args)
  readUserMemory = () => this.files.readUserMemory()
  saveUserMemory = (expectedMarkdown: string, markdown: string) => this.memory.saveUserMemory(expectedMarkdown, markdown)
  readNoteEvidence = ({ note_id }: { note_id: string }) => readNoteEvidence(note_id, this.files, this.store, this.loop)
  listTickets = () => this.tickets.all()
  listNotifications = (state?: "pending" | "handled") => this.notices.list(state)
  handleNotification = (id: string, answer?: string) => this.notices.handle(id, answer)

  // —— 通知回执：Router 的 ROUTE_REVIEW 结果回流，Worker 的下载授权推进 ——
  private async onRouterReceipt(o: NotificationOutcome): Promise<{ code: "OK" | "REPLAYED" }> {
    const n = await this.notices.get(o.notification_id)
    if (n?.code === "ROUTE_REVIEW" && n.package_ref && o.answer !== "ignore") {
      const selected = n.options?.find(option => option.value === o.answer)?.value
      if (selected?.startsWith("attach:")) {
        try {
          await this.attachPackage(selected.slice("attach:".length), n.package_ref.id)
          return { code: "OK" }
        } catch (error) { if (!(error instanceof Conflict)) throw error }
      }
      await this.runRouter(n.package_ref.id, { notification_id: o.notification_id, code: n.code, content: n.content, ...(o.answer ? { answer: o.answer } : {}) })
    }
    return { code: "OK" }
  }

  private async onWorkerReceipt(o: NotificationOutcome, receivedAt: string): Promise<{ code: "OK" | "REPLAYED" }> {
    const n = await this.notices.get(o.notification_id)
    if (!n || !["INPUT_NEEDED", "APPROVAL_REQUIRED", "APPROVAL_NEEDED"].includes(n.code) || !n.ticket_id || !n.node_id) return { code: "OK" }
    const ticket = await this.files.ticket(n.ticket_id)
    const target = ticket?.nodes.find(node => node.node_id === n.node_id)
    if (target?.kind === "blocked" && !ticket?.review.blocked_node_ids.includes(n.node_id)) return { code: "OK" }
    if (n.code === "INPUT_NEEDED" && o.answer === "allow" && target?.refs.some(ref => ref.kind === "attachment"))
      await this.runDownload(n.ticket_id, n.node_id, o.notification_id)
    else {
      if (n.code === "INPUT_NEEDED" && !n.options?.length && o.answer) {
        const operation_id = "notification-" + key(n.ticket_id, o.notification_id)
        const saved = await this.files.saveOperation({
          operation: "supplement", operation_id, ticket_id: n.ticket_id, text: o.answer,
        }, receivedAt)
        if (saved.state === "conflict") throw new Conflict()
        await this.appendHostNode(n.ticket_id, { node_id: `${n.ticket_id}/operation-${operation_id}`, kind: "input",
          text: o.answer, refs: [{ kind: "operation", id: operation_id }, { kind: "node", id: n.node_id }] })
      }
      await this.deliverWorker(n.ticket_id, { kind: "notification", notification: { notification_id: o.notification_id, code: n.code, content: n.content, node_id: n.node_id, ...(o.answer ? { answer: o.answer } : {}) } })
    }
    return { code: "OK" }
  }

  // 下载授权通过：宿主取附件 raw_id、下载、写 download 输入，交付 Worker 解除卡点。
  private async runDownload(ticketId: string, blockedNodeId: string, notificationId: string): Promise<void> {
    const t = await this.files.ticket(ticketId)
    const blocked = t?.nodes.find(n => n.node_id === blockedNodeId)
    const raw = blocked?.refs.find(r => r.kind === "attachment")?.id
    if (!raw) return
    const path = await this.store.askDownloadFile({ raw_id: raw })
    if (!ok(path)) throw new Error("attachment download failed")
    await this.files.putRecord("download-approval", key(ticketId, raw), { ticket_id: ticketId, raw_id: raw })
    const op = downloadOperationId(notificationId)
    const nodeId = `${ticketId}/operation-${op}`
    await this.appendHostNode(ticketId, { node_id: nodeId, kind: "input", text: "已下载所需文件。", refs: [{ kind: "operation", id: op }, { kind: "attachment", id: raw }] })
    await this.deliverWorker(ticketId, { kind: "download", notification_id: notificationId, operation_id: op, input_node_id: nodeId, blocked_node_id: blockedNodeId, raw_id: raw, file_path: path })
  }

  // —— Worker 交付：复用每单固定 Session。首次派工开新一轮（queue），之后的归入包与用户操作都用 steer ——
  private async deliverWorker(ticketId: string, input: WorkerTurnInput, mode: "queue" | "steer" = "steer", attempt = 0): Promise<void> {
    const previous = this.workerTurns.get(ticketId) ?? Promise.resolve()
    const turn = previous.catch(() => {}).then(() =>
      this.workerSlots.run(() => this.runWorker(ticketId, input, mode, attempt)))
    this.workerTurns.set(ticketId, turn)
    try { await turn }
    finally { if (this.workerTurns.get(ticketId) === turn) this.workerTurns.delete(ticketId) }
  }

  private async runWorker(ticketId: string, input: WorkerTurnInput, mode: "queue" | "steer", attempt: number): Promise<void> {
    if (input.kind === "package" && mode === "queue") await this.appendHostNode(ticketId, {
      node_id: `${ticketId}/session`, kind: "session", text: "Worker 开始处理。",
      refs: [{ kind: "session", id: workerSessionId(ticketId), role: "worker" }],
    })
    const sessionId = workerSessionId(ticketId)
    if (input.kind === "confirm") {
      const base = await this.workerSpec(ticketId, input.note.note_id)
      await mkdir(base.cwd, { recursive: true })
      const spec = { ...base, role: "note" as const, prompt: input.prompt, tools: [input.tool], worker: base }
      const agent = await this.spawn(spec)
      try {
        const requestId = "note-" + deliveryRequestId(sessionId, "confirm", input.note.operation_id) + "-" + attempt
        await agent.send(requestId, JSON.stringify({ ...input.note, kind: "confirm", ticket_id: ticketId, session_id: sessionId }), "steer")
        await agent.idle()
      } finally { await agent.dispose() }
      return
    }
    const original = originalId(input)
    const requestId = deliveryRequestId(sessionId, input.kind, original)
    const noteId = `n-${ticketId}-${original}`
    await mkdir(this.workspace(ticketId), { recursive: true }) // Worker 以工作区为 cwd，需先建目录
    const binding: WorkerBinding = {
      ticket_id: ticketId, session_id: sessionId, superdot: this.superdot,
      ticket_path: this.files.ticketPath(ticketId), workspace: this.workspace(ticketId),
      // 包号和操作号可以含路径分隔符，此时用本轮投递键命名 Note。
      note_id: ID.test(noteId) ? noteId : `n-${requestId}`, input,
    }
    const followup = input.kind === "package" && input.input_node_id !== ticketId + "/1"
      ? { packageId: input.package_ref.id, nodeId: input.input_node_id } : undefined
    if (input.kind === "package") {
      const ticket = await this.files.ticket(ticketId)
      const registered = followup && ticket?.nodes.some(node => node.kind === "input" && node.node_id === followup.nodeId &&
        node.refs.some(ref => ref.kind === "package" && ref.id === followup.packageId))
      if (!ticket?.description.visible) {
        if (followup && !registered) throw new Conflict("Worker ticket is unavailable")
        return
      }
      if (followup && !registered) {
        const saved = await registerWorkerInput(this.store, this.tickets, ticketId, binding.workspace, followup)
        if (saved.code === "CONFLICT" || saved.code === "REF_NOT_FOUND") throw new Conflict(saved.code)
        if (!ok(saved)) throw new Error(saved.code)
      }
    }
    const spec = await this.workerSpec(ticketId, binding.note_id, followup)
    if (input.kind === "operation") {
      const operation = (await this.files.operation(input.operation_id))?.operation
      if (operation === "supplement" || operation === "feedback" || operation === "resume" || operation === "recover" || operation === "merge")
        spec.guidance = await loadTurnGuidance(operation) + "\n原操作：" + this.files.operationPath(input.operation_id)
    } else {
      spec.guidance = await loadTurnGuidance(followup ? "attach" : input.kind)
    }
    const exists = await this.loop.exists(sessionId)
    const agent = exists ? await this.loop.resume(spec) : await this.loop.create(spec)
    try {
      const deliveryId = attempt ? requestId + "-" + attempt : requestId
      await agent.send(deliveryId, JSON.stringify(binding), mode)
      const end = await agent.idle()
      if (!end.ok && !end.aborted) await this.recordInterrupted(ticketId, deliveryId, end.error)
    } finally { await agent.dispose() }
  }

  private rolePrompt(role: keyof Prompts) {
    return loadRolePrompt(this.files, role, this.prompts?.[role])
  }

  private readNoteWithEvidence = (noteId: string) => readNoteWithEvidence(noteId, this.files, this.store, this.loop)

  private async workerSpec(ticketId: string, boundNoteId: string, pendingInput?: { packageId: string; nodeId: string }): Promise<AgentSpec> {
    const sessionId = workerSessionId(ticketId)
    const tools = workerTools({
      msg: this.store, tickets: this.tickets, notices: this.notices, ticketId,
      workspace: this.workspace(ticketId), superdot: this.superdot, noteId: boundNoteId, sessionId, pendingInput,
      authorizeDownload: async raw => Boolean(await this.files.getRecord("download-approval", key(ticketId, raw))),
      readNoteWithEvidence: this.readNoteWithEvidence,
    })
    return { sessionId, role: "worker", cwd: this.workspace(ticketId), ...await this.rolePrompt("worker"),
      tools: [...tools, skillTool(this.superdot)] }
  }

  async nativeWorkerSpec(sessionId: string): Promise<AgentSpec | undefined> {
    if (!sessionId.startsWith("worker-")) return
    const ticketId = sessionId.slice(7)
    if (!ID.test(ticketId)) return
    const ticket = await this.files.ticket(ticketId)
    if (!ticket?.nodes.some(node => node.kind === "session" && node.refs.some(ref =>
      ref.kind === "session" && ref.role === "worker" && ref.id === sessionId))) return
    const boundNoteId = "n-" + ticketId + "-" + randomUUID()
    const spec = await this.workerSpec(ticketId, boundNoteId)
    const binding = "当前工单会话绑定：" + JSON.stringify({
      ticket_id: ticketId, session_id: sessionId, superdot: this.superdot, ticket_path: this.files.ticketPath(ticketId),
      workspace: spec.cwd, note_id: boundNoteId,
    })
    spec.resources = [binding, spec.resources].filter(Boolean).join("\n\n")
    return spec
  }

  private async cancelWorker(ticketId: string): Promise<void> {
    const sessionId = workerSessionId(ticketId)
    if (!(await this.loop.exists(sessionId))) return
    // 终止不投递新一轮输入，记忆文件读失败时也要取消 Worker。
    const agent = await this.loop.resume({ sessionId, role: "worker", cwd: this.workspace(ticketId), prompt: "", tools: [] })
    agent.cancel()
    await agent.dispose()
  }

  private async recordInterrupted(ticketId: string, deliveryId: string, error: RunEnd["error"]): Promise<void> {
    const reason = error?.code === "PI_AI_ERROR" && /\bfinish_reason:\s*content_filter\b/i.test(error.message)
      ? "模型服务返回内容过滤，本轮执行已中断。请检查本轮输入，再点「接续执行」。"
      : error?.status === 401 || error?.status === 403
        ? "模型服务拒绝了鉴权。请在「模型与 API Key」检查授权，再点「接续执行」。"
        : error?.status === 429
          ? "模型服务请求受限。请检查额度或稍后点「接续执行」。"
          : "Worker 异常中断。可点「接续执行」，从已保存的工单继续。"
    await this.appendHostNode(ticketId, {
      node_id: `${ticketId}/interrupted-${deliveryId}`, kind: "interrupted",
      text: reason, refs: [{ kind: "session", id: workerSessionId(ticketId), role: "worker" }],
    })
  }

  private async spawn(spec: AgentSpec) {
    return (await this.loop.exists(spec.sessionId)) ? this.loop.resume(spec) : this.loop.create(spec)
  }

  private async appendHostNode(ticketId: string, node: Omit<Node, "created_at">): Promise<void> {
    await this.files.append(ticketId, { ...node, created_at: this.clock() })
  }

  private workspace = (ticketId: string): string => join(this.superdot, "..", "work", ticketId)
  nativeTools = NATIVE_TOOLS
}

function originalId(input: WorkerInput): string {
  switch (input.kind) {
    case "package": return input.package_ref.id
    case "operation": return input.operation_id
    case "notification": return input.notification.notification_id
    case "download": return input.notification_id
  }
}
const supplementText = (req: Extract<SteerRequest, { operation: "supplement" }>): string =>
  req.text ?? ((req.attachment_refs ?? []).map(r => r.id).join("、") || "（见附件）")
const opRefs = (op: string, attachments?: { id: string }[]): EvidenceRef[] =>
  [{ kind: "operation", id: op }, ...(attachments ?? []).map(r => ({ kind: "attachment", id: r.id } as EvidenceRef))]

function parseDelivery(text: string): RouterPackageDelivery | undefined {
  try {
    const v = JSON.parse(text.trim())
    if (v && typeof v.ticket_id === "string" && v.package_ref && typeof v.package_ref.id === "string") return v
  } catch { /* 非 JSON（如 ignore） */ }
  return undefined
}
