import { randomUUID } from "node:crypto"
import { join } from "node:path"
// 执行宿主：Router / Worker 的生命周期、工单操作、通知处理与下载流程。
// 宿主登记工单操作，Worker 写执行节点，确认后的专用回合发布 Note。
import { mkdir } from "node:fs/promises"
import { DeferredJob, DurableQueue } from "./durable-queue.ts"
import { ConfirmedNotes, type NoteSteer } from "./confirmed-notes.ts"
import { Conflict, Files } from "./files.ts"
import { KeyedSerial } from "./serial.ts"
import { isOperationRequest } from "./operation-input.ts"
import { Tickets } from "./tickets.ts"
import { Notifications } from "./notifications.ts"
import { MemoryReviews } from "../../../storage-layer/src/memory-review.ts"
import { MemorySettings } from "./memory-settings.ts"
import { MessageTools } from "./message-tools.ts"
import { readNoteEvidence, readNoteWithEvidence } from "./confirmed-note-evidence.ts"
import { formatRouterEnv, formatWorkerEnv } from "./context.ts"
import { loadRolePrompt, loadTurnGuidance } from "./prompts.ts"
import { skillTool } from "./skills.ts"
import { routerTools, type Route, type RouteCandidate } from "./router.ts"
import { workerTools, NATIVE_TOOLS, type WorkerCtx } from "./tools.ts"
import { deliveryRequestId, downloadOperationId, ID, key, newTicketId, routerSessionId, workerSessionId } from "./ids.ts"
import type { Agent, AgentLoop, AgentSpec, RunEnd, Tool } from "./ports.ts"
import type {
  ActionReceipt, ConfirmReceipt, ConfirmRequest, Notification, NotificationOutcome, NotificationReplyInput,
  NotifyReceipt, OriginReceiptAck, RouterBinding, PackageBatch, SteerRequest, WorkerBinding, WorkerInput,
} from "./io.ts"
import type { EvidenceRef, Node, StoreError, Ticket, Ref } from "./types.ts"

export type Prompts = { router: string; worker: string }
export type OrchestratorDeps = {
  superdot: string
  files: Files
  loop: AgentLoop
  store: MessageTools
  prompts?: Prompts
  clock?: () => string
  onMemoryChanged?: () => Promise<void>
}
type Err = StoreError
type OperationResult = { replay: boolean } | Err
type PackageState = "pending" | "failed" | "ignored" | "linked"
type PackageInput = Extract<WorkerInput, { kind: "package" }>
type WorkerDelivery = { mode?: "queue" | "steer"; attempt?: number; original?: string }
type WorkerTurnInput = WorkerInput | { kind: "confirm"; note: NoteSteer; tool: Tool; prompt: string }
type RouterDispatch = { package_id: string; batch_id?: string; package_refs?: Ref[]; notification?: NotificationReplyInput; attachTicketId?: string }
const isIntake = (id: string, job: RouterDispatch) => !!job.batch_id || (!job.notification && id === job.package_id)
const refsOf = (job: RouterDispatch) => job.package_refs ?? [{ id: job.package_id }]
const inputRefs = (input: PackageInput) => input.package_refs ?? [input.package_ref]
type WorkerDispatch = { ticket_id: string; input: PackageInput; mode: "queue" | "steer" }
type OperationDispatch = { ticket_id: string; input: OperationInput }
type OperationInput = Extract<WorkerInput, { kind: "operation" }> & { input_node_id: string }
type WorkerRetry = { id: string; queue?: "note" | "operation" | "reply" | "merge" }
type MergeRequest = Extract<SteerRequest, { operation: "merge" }>
type WorkerReply = { ticket_id: string; notification: NotificationReplyInput; download: boolean }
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
  private routerTurns = new KeyedSerial()
  private intake = new KeyedSerial()
  private owners?: Map<string, string>
  private opening = new Map<string, Ref[]>()
  private workerSlots = new TurnSlots(4)
  private workerTurns = new KeyedSerial()
  private operationLocks = new KeyedSerial()
  private ticketOperations = new KeyedSerial()
  private activeWorkers = new Map<string, { agent: Agent; cancelled: boolean }>()
  private merging = new Map<string, string>()
  private packages: DurableQueue<RouterDispatch>
  private workerPackages: DurableQueue<WorkerDispatch>
  private workerOperations: DurableQueue<OperationDispatch>
  private workerReplies: DurableQueue<WorkerReply>
  private workerMerges: DurableQueue<MergeRequest>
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
  readonly memorySettings: MemorySettings

  constructor(deps: OrchestratorDeps) {
    this.superdot = deps.superdot
    this.files = deps.files
    this.loop = deps.loop
    this.store = deps.store
    this.prompts = deps.prompts
    this.packages = new DurableQueue(this.files, "takeover", "package-done",
      (id, job) => this.routerTurns.run("router", () => this.runRouter(id, job)), {
        paused: (id, job, error) => this.reportRouterFailure(id, job.package_id, error instanceof DeferredJob
          ? "模型鉴权失败或额度不足。修复后处理本通知，即可接续消息包。"
          : "消息包多次处理失败，处理通知后可重新派工。"),
      })
    this.workerPackages = new DurableQueue(this.files, "worker-package", "worker-package-done", async (id, job) => {
      try { await this.deliverWorker(job.ticket_id, job.input, { mode: job.mode }) }
      catch (error) {
        if (!(error instanceof Conflict) || job.mode !== "steer") throw error
        await this.packages.accept("reroute-" + id, { package_id: job.input.package_ref.id, package_refs: inputRefs(job.input) })
      }
    }, { paused: (id, job) => this.reportFailure("worker", job.input.input_node_id, "消息包多次派发失败。检查后处理本通知可重新派工。", job.ticket_id, undefined, { id }) })
    this.workerOperations = new DurableQueue(this.files, "worker-operation", "worker-operation-done",
      (_, job) => this.deliverWorker(job.ticket_id, job.input),
      { paused: (id, job) => this.reportFailure("worker", id,
        "工单操作多次派发失败。检查后处理本通知可重试。", job.ticket_id, undefined, { id, queue: "operation" }) })
    this.workerReplies = new DurableQueue(this.files, "worker-reply", "worker-reply-done", async (_, { ticket_id, notification, download }) => {
      if (download && notification.node_id) return this.runDownload(ticket_id, notification.node_id, notification.notification_id)
      await this.deliverWorker(ticket_id, { kind: "notification", notification })
    }, { paused: (id, job) => this.reportFailure("worker", id, "答复派发失败。处理本通知可重试。",
      job.ticket_id, undefined, { id, queue: "reply" }) })
    this.workerMerges = new DurableQueue(this.files, "worker-merge", "worker-merge-done", (jobId, req) => this.runMerge(jobId, req), {
      paused: (id, req) => this.reportFailure("worker", id, "合并结果暂时无法保存。处理本通知可重试。",
        req.target_ticket_id, undefined, { id, queue: "merge" }),
    })
    this.clock = deps.clock ?? (() => new Date().toISOString())
    this.tickets = new Tickets(this.files, this.clock)
    this.notices = new Notifications(this.files, {
      router: o => this.onRouterReceipt(o),
      worker: (o, receivedAt) => this.onWorkerReceipt(o, receivedAt),
    }, this.clock)
    const now = () => Date.parse(this.clock())
    this.memorySettings = new MemorySettings(this.files, now, () => this.memory.check())
    this.memory = new MemoryReviews(this.files.forMemoryReview(notes => this.memorySettings.selectNotes(notes)),
      this.notices, this.clock, this.readNoteWithEvidence)
    this.confirmedNotes = new ConfirmedNotes(this.files, (ticketId, note, tool, prompt, attempt) =>
      this.deliverWorker(ticketId, { kind: "confirm", note, tool, prompt }, { attempt }),
    this.workspace, this.store, deps.onMemoryChanged ?? (() => this.memory.check()),
    (id, job, error) => this.reportFailure("worker", id, error instanceof DeferredJob
      ? "模型鉴权失败或额度不足。修复后处理本通知，可继续筛选笔记。"
      : "确认后的笔记多次筛选失败。检查后处理本通知可重试。",
    job.ticket_id, undefined, { id, queue: "note" }), this.clock, async () => (await this.memorySettings.read()).note_delay_minutes)
  }

  // —— Router：看门狗唤醒，判断并派发 ——
  async resumePackages() {
    await this.resumeOperations()
    await this.workerMerges.resume(async (req, jobId) => {
      const state = await this.files.getRecord<{ attempt: number }>("merge-dispatch", req.operation_id)
      if (!state || jobId !== key(req.operation_id, state.attempt) || await this.files.getRecord("merge-failed", jobId)) return false
      if (!(await this.files.getRecord<{ paused: boolean }>("worker-merge-paused", jobId))?.paused) this.reserveMerge(req)
      return true
    })
    await this.workerPackages.resume(async job => {
      if (job.mode === "queue" && !await this.tickets.ticket(job.ticket_id)) this.opening.set(job.ticket_id, inputRefs(job.input))
      return true
    })
    await this.workerOperations.resume()
    await this.workerReplies.resume()
    await this.packages.resume()
  }

  async stopPackages() {
    await Promise.all([this.packages.stop(), this.workerPackages.stop(), this.workerOperations.stop(), this.workerReplies.stop(), this.workerMerges.stop()])
  }

  async waitForPackageWork() {
    do {
      await this.packages.idle()
      await Promise.all([this.workerPackages.idle(), this.workerOperations.idle(), this.workerReplies.idle(), this.workerMerges.idle()])
    } while (this.packages.busy || this.workerPackages.busy || this.workerOperations.busy || this.workerReplies.busy || this.workerMerges.busy)
  }
  resumeConfirmedNotes = () => this.confirmedNotes.resume()
  stopConfirmedNotes = () => this.confirmedNotes.stop()
  startMemory(dreamer: Parameters<MemoryReviews["start"]>[0]) {
    this.memorySettings.activateDefaults()
    return this.memory.start(dreamer)
  }

  stopMemory = () => { this.memorySettings.stop(); return this.memory.stop() }
  waitForConfirmedNotes = () => this.confirmedNotes.idle()

  async notify(packageRef: Ref): Promise<NotifyReceipt | StoreError> {
    if (typeof packageRef?.id !== "string" || !packageRef.id.trim()) return { code: "INVALID_INPUT" }
    return this.acceptPackages(packageRef.id, { package_id: packageRef.id }, { package_ref: packageRef })
  }

  async notifyBatch(batch: PackageBatch): Promise<NotifyReceipt | StoreError> {
    return this.acceptPackages("batch-" + key(batch.batch_id), { package_id: batch.package_refs[0].id, ...batch }, batch)
  }

  // 接管记录本身就是批次快照。按首次接管顺序恢复包归属，不把重投的包交给另一批。
  private async packageOwners() {
    if (!this.owners) {
      const owners = new Map<string, string>()
      for (const id of await this.files.recordIds("takeover", true)) {
        const job = await this.files.getRecord<RouterDispatch>("takeover", id)
        if (!job || !isIntake(id, job)) continue
        for (const ref of refsOf(job)) if (!owners.has(ref.id)) owners.set(ref.id, id)
      }
      this.owners = owners
    }
    return this.owners
  }

  private acceptPackages(id: string, job: RouterDispatch, request: PackageBatch | { package_ref: Ref }): Promise<NotifyReceipt | StoreError> {
    return this.intake.run("accept", async (): Promise<NotifyReceipt | StoreError> => {
      try {
        const owners = await this.packageOwners()
        if (!job.batch_id && owners.has(job.package_id) && owners.get(job.package_id) !== id) return { code: "REPLAYED", ...request }
        const saved = await this.files.getRecord<RouterDispatch>("takeover", id)
        if (saved && (saved.batch_id !== job.batch_id || JSON.stringify(refsOf(saved)) !== JSON.stringify(refsOf(job)))) return { code: "CONFLICT" }
        const fresh = refsOf(job).filter(ref => !owners.has(ref.id))
        const code = await this.packages.accept(id, job)
        for (const ref of fresh) owners.set(ref.id, id)
        return { code: fresh.length ? code : "REPLAYED", ...request }
      } catch { this.owners = undefined; return { code: "STORE_UNAVAILABLE" } }
    })
  }

  async packageStatus(ids: string[]) {
    const states = new Map<string, PackageState>(ids.map(id => [id, "pending"]))
    if (!states.size) return {}
    for await (const ticket of this.files.readableTickets())
      for (const { id } of ticket.package_refs) if (states.has(id)) states.set(id, "linked")
    const failed = new Set<string>()
    for (const jobId of await this.files.recordIds("takeover-paused")) {
      if (!(await this.files.getRecord<{ paused: boolean }>("takeover-paused", jobId))?.paused) continue
      const job = await this.files.getRecord<RouterDispatch>("takeover", jobId)
      if (!job) { failed.add(jobId); continue }
      const assigned = await this.files.getRecord<Route[]>("router-groups", jobId) ?? []
      const done = new Set(assigned.flatMap(route => route.refs.map(ref => ref.id)))
      const owners = await this.intake.run("accept", () => this.packageOwners())
      for (const { id } of refsOf(job)) if (!done.has(id) && (!isIntake(jobId, job) || owners.get(id) === jobId)) failed.add(id)
    }
    for (const jobId of await this.files.recordIds("worker-package-paused")) {
      if (!(await this.files.getRecord<{ paused: boolean }>("worker-package-paused", jobId))?.paused) continue
      const job = await this.files.getRecord<WorkerDispatch>("worker-package", jobId)
      if (job) for (const ref of inputRefs(job.input)) failed.add(ref.id)
    }
    await Promise.all([...states].map(async ([id, state]) => {
      if (state === "linked") return
      if (await this.files.getRecord("package-ignored", id)) states.set(id, "ignored")
      else if (failed.has(id)) states.set(id, "failed")
    }))
    return Object.fromEntries(states)
  }

  private async runRouter(jobId: string, job: RouterDispatch) {
    const owners = await this.intake.run("accept", () => this.packageOwners())
    const refs = isIntake(jobId, job) ? refsOf(job).filter(ref => owners.get(ref.id) === jobId) : refsOf(job)
    if (!refs.length) return
    const sessionId = routerSessionId(this.superdot)
    const saved = await this.files.getRecord<Route[]>("router-groups", jobId) ?? []
    const routes: Route[] = []
    const assigned = new Set<string>()
    const commit = async (route: Route, replay = false) => {
      if (route.kind === "attach" && !(replay && await this.files.getRecord("worker-package", key(route.ticket_id, route.refs[0].id))) &&
          !await this.canAttach(route.ticket_id)) return false
      routes.push(route)
      if (!replay) await this.files.putRecord("router-groups", jobId, routes)
      if (route.kind === "extend") {
        if (!await this.notices.extendReview(route.notification_id, route.refs)) {
          routes.pop()
          if (!replay) await this.files.putRecord("router-groups", jobId, routes)
          return false
        }
      } else if (route.kind === "review") {
        const existing = await this.notices.get(route.notice.notification_id)
        if (!existing && !ok(await this.notices.record(route.notice))) throw new Error("分流通知未保存")
      } else {
        await this.dispatchGroup(route.ticket_id, route.refs, route.kind === "create")
      }
      for (const ref of route.refs) assigned.add(ref.id)
      return true
    }
    for (const route of saved) await commit(route, true)
    if (saved.length !== routes.length) await this.files.putRecord("router-groups", jobId, routes)
    const pending = refs.filter(ref => !assigned.has(ref.id))
    if (!pending.length) return
    if (job.attachTicketId && await commit({ kind: "attach", ticket_id: job.attachTicketId, refs: pending })) return
    if (!job.batch_id && !job.notification && !saved.length && jobId === job.package_id) {
      const legacy = await this.files.getRecord<PackageInput>("first-worker-input", newTicketId(job.package_id))
      if (legacy) return this.workerPackages.accept(key(newTicketId(job.package_id), job.package_id), {
        ticket_id: newTicketId(job.package_id), input: legacy, mode: "queue",
      }).then(() => {})
      const oldId = deliveryRequestId(routerSessionId(job.package_id), "package", job.package_id)
      const prior = await this.files.getRecord<{ ticket_id?: string; review?: Notification }>("router-decision", oldId)
      if (prior?.review) { await commit({ kind: "review", notice: prior.review, refs: pending }); return }
      if (prior?.ticket_id && await commit({ kind: "attach", ticket_id: prior.ticket_id, refs: pending })) return
    }
    const binding: RouterBinding = {
      kind: "package_batch", batch_id: job.batch_id ?? jobId, session_id: sessionId, superdot: this.superdot,
      package_refs: pending, ...(job.notification && { notification: job.notification }),
      pending_reviews: await this.notices.pendingReviews(),
    }
    const tools = routerTools({ binding, msg: this.store, clock: this.clock, commit, candidates: async () => {
      const opening = [...this.opening]
      const list: RouteCandidate[] = await this.tickets.candidates()
      for (const [ticket_id, package_refs] of opening) {
        if (list.some(t => t.ticket_id === ticket_id) || await this.tickets.ticket(ticket_id)) this.opening.delete(ticket_id)
        else list.push({ ticket_id, pending: true, package_refs })
      }
      return list
    } })
    const guidanceKind = job.notification ? "route-review" : "route"
    const role = await this.rolePrompt("router")
    const agent = await this.spawn({ sessionId, role: "router", cwd: this.superdot, ...role,
      paths: { readDirectories: [join(this.superdot, "resources")] },
      context: { env: formatRouterEnv({ superdot: this.superdot }), ...role.context },
      guidanceKind, guidance: await loadTurnGuidance(guidanceKind), tools: [...tools, skillTool(this.superdot)],
    })
    const attempt = (await this.files.getRecord<{ n: number }>("router-attempt", jobId))?.n ?? 0
    const requestId = deliveryRequestId(sessionId, "batch", key(jobId, pending, attempt))
    try {
      await agent.send(requestId, JSON.stringify(binding), "queue")
      const end = await agent.idle()
      if (assigned.size === refs.length) return
      await this.files.putRecord("router-attempt", jobId, { n: attempt + 1 })
      if (modelAccessFailure(end)) throw new DeferredJob()
      throw new Error("本批仍有未分流的消息包")
    } finally { await agent.dispose() }
  }

  private async canAttach(id: string) {
    const ticket = await this.tickets.ticket(id)
    return ticket ? Boolean(ticket.description.visible) : this.opening.has(id)
  }

  private async dispatchGroup(ticketId: string, refs: Ref[], create: boolean) {
    const first = refs[0]
    const suffix = ID.test(first.id) ? "package-" + first.id : "delivery-" + deliveryRequestId(workerSessionId(ticketId), "package", first.id)
    const input: PackageInput = { kind: "package", package_ref: first, package_refs: refs, input_node_id: ticketId + "/" + (create ? "1" : suffix) }
    if (create && !await this.tickets.ticket(ticketId)) this.opening.set(ticketId, refs)
    await this.workerPackages.accept(key(ticketId, first.id), { ticket_id: ticketId, input, mode: create ? "queue" : "steer" })
  }

  // —— 用户对已有工单的操作 ——
  async action(input: unknown): Promise<ActionReceipt | StoreError> {
    if (!isOperationRequest(input) || input.operation === "confirm") return { code: "INVALID_INPUT" }
    const req = input
    const ticketId = req.operation === "merge" ? req.target_ticket_id : req.ticket_id
    const result = req.operation === "merge"
      ? await this.operationLocks.run(req.operation_id, () => this.acceptMerge(req))
      : await this.commitOperation(req, () => this.applyOperation(req, ticketId))
    if (!ok(result)) return result
    return { code: result.replay ? "REPLAYED" : "ACCEPTED", operation_id: req.operation_id, ticket_id: ticketId }
  }

  private commitOperation(req: SteerRequest | ConfirmRequest, apply: () => Promise<void | OperationResult>): Promise<OperationResult> {
    return this.operationLocks.run(req.operation_id, async () => {
      try {
        const saved = await this.files.saveOperation(req, this.clock())
        if (saved.state === "conflict") return { code: "CONFLICT" }
        if (await this.files.getRecord("completed-operation", req.operation_id)) return { replay: true }
        const outcome = await apply()
        if (outcome && !ok(outcome)) return outcome
        await this.files.putRecord("completed-operation", req.operation_id, { operation_id: req.operation_id })
        return outcome ?? { replay: false }
      } catch (error) {
        if (error instanceof Conflict) return { code: "CONFLICT" }
        return { code: "STORE_UNAVAILABLE" }
      }
    })
  }

  private async resumeOperations() {
    for (const id of await this.files.operationIds()) {
      if (await this.files.getRecord("completed-operation", id)) continue
      const req = await this.files.operation(id)
      if (!isOperationRequest(req) || req.operation === "confirm") continue
      if (req.operation === "merge") {
        if (await this.files.getRecord("merge-dispatch", id)) continue
        const target = await this.tickets.ticket(req.target_ticket_id)
        if (target?.nodes.some(node => node.kind === "merge_in" && node.node_id === operationNodeId(req.target_ticket_id, id))) {
          const result = await this.action(req)
          if (!ok(result)) throw new Error(result.code)
        } else if (await this.files.getRecord("merge-attempt", id) || await this.files.getRecord("accepted-operation", id)) {
          await this.reportMergeFailure(req)
        }
        continue
      }
      const ticket = await this.tickets.ticket(req.ticket_id)
      if (!ticket) continue
      const nodeId = operationNodeId(req.ticket_id, id)
      if (req.operation === "supplement" && ticket.nodes.some(node =>
        node.node_id === nodeId && node.refs.some(ref => ref.kind === "node"))) continue
      const previouslyAccepted = await this.files.getRecord("accepted-operation", id)
      if (!ticket.nodes.some(node => node.node_id === nodeId)) {
        if (!previouslyAccepted) continue
        const outcome = await this.stageOperation(req)
        if (outcome) {
          if (outcome.code === "STORE_UNAVAILABLE") throw new Error(outcome.code)
          continue
        }
      }
      if (req.operation !== "stop") {
        if (!previouslyAccepted) await this.workerOperations.prepare(id, operationDispatch(req.ticket_id, id))
        else if (canDeliverOperation(await this.tickets.ticket(req.ticket_id), nodeId) &&
                 !await this.files.getRecord("finished-operation-turn", id)) {
          const delivery = deliveryRequestId(workerSessionId(req.ticket_id), "operation", id)
          await this.recordInterrupted(req.ticket_id, delivery, id)
        }
      }
      await this.files.putRecord("completed-operation", id, { operation_id: id })
    }
  }

  async readOperationEvidence({ operation_id }: { operation_id: string }) {
    if (typeof operation_id !== "string" || !operation_id.trim()) return { code: "INVALID_INPUT" } as const
    try {
      const evidence = await this.files.operationEvidence(operation_id)
      return evidence ? { code: "OK", ...evidence } as const : { code: "REF_NOT_FOUND" } as const
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  private async applyOperation(req: Exclude<SteerRequest, MergeRequest>, ticketId: string): Promise<void | OperationResult> {
    return this.ticketOperations.run(ticketId, async () => {
      const outcome = await this.stageOperation(req)
      if (outcome) return outcome
      if (req.operation === "stop") return this.cancelWorker(ticketId)
      await this.workerOperations.accept(req.operation_id, operationDispatch(ticketId, req.operation_id))
    })
  }

  private async stageOperation(req: Exclude<SteerRequest, { operation: "merge" }>): Promise<StoreError | undefined> {
    const { ticket_id: ticketId, operation_id: id } = req
    const ticket = await this.tickets.ticket(ticketId)
    if (!ticket) return { code: "REF_NOT_FOUND" }
    const nodeId = operationNodeId(ticketId, id)
    if (ticket.nodes.some(node => node.node_id === nodeId)) return
    if (this.merging.has(ticketId)) return { code: "CONFLICT" }
    const boundary = operationState(ticket, req)
    if (boundary) return boundary
    const refs = opRefs(id, "attachment_refs" in req ? req.attachment_refs : undefined)
    if ("node_id" in req) refs.push({ kind: "node", id: req.node_id })
    const node = {
      supplement: { kind: "input", text: req.operation === "supplement" ? supplementText(req) : "" },
      feedback: { kind: "feedback", text: "text" in req ? req.text ?? "（见附件）" : "（见附件）" },
      stop: { kind: "stop", text: "用户终止了本工单。" },
      resume: { kind: "resume", text: "用户恢复了本工单。" },
      recover: { kind: "recover", text: "上轮执行中断，按已保存的工单继续。" },
    } as const
    if (req.operation === "stop") await this.files.saveRecord("accepted-operation", id, { ticket_id: ticketId })
    if (req.operation === "resume") await this.files.restoreWorkspace(ticketId)
    await this.appendHostNode(ticketId, { node_id: nodeId, ...node[req.operation], refs })
  }

  private reserveMerge(req: MergeRequest) {
    if ([req.source_ticket_id, req.target_ticket_id].some(ticket => {
      const owner = this.merging.get(ticket)
      return owner && owner !== req.operation_id
    })) throw new Conflict("工单正在处理另一项合并")
    this.merging.set(req.source_ticket_id, req.operation_id)
    this.merging.set(req.target_ticket_id, req.operation_id)
  }

  private async acceptMerge(req: MergeRequest): Promise<OperationResult> {
    const { source_ticket_id: source, target_ticket_id: target, operation_id: id } = req
    const [first, second] = [source, target].sort()
    try {
      return await this.ticketOperations.run(first, () => this.ticketOperations.run(second, async () => {
        if ((await this.files.saveOperation(req, this.clock())).state === "conflict") return { code: "CONFLICT" }
        if (await this.files.getRecord("completed-operation", id)) return { replay: true }
        const previous = await this.files.getRecord<{ attempt: number }>("merge-dispatch", id)
        if (previous && !await this.files.getRecord("merge-failed", key(id, previous.attempt))) {
          await this.workerMerges.accept(key(id, previous.attempt), req)
          return { replay: true }
        }
        if (this.merging.has(source) || this.merging.has(target)) return { code: "CONFLICT" }
        const [from, to] = await Promise.all([this.tickets.ticket(source), this.tickets.ticket(target)])
        if (!from || !to) return { code: "REF_NOT_FOUND" }
        const committed = to.nodes.some(node => node.kind === "merge_in" && node.node_id === operationNodeId(target, id))
        if (!committed && !to.description.visible) return { code: "TICKET_HIDDEN" }
        if (!committed && !from.description.visible) return { code: "CONFLICT" }
        const attempt = previous ? previous.attempt + 1 : (await this.files.getRecord<{ n: number }>("merge-attempt", id))?.n ?? 0
        const jobId = key(id, attempt)
        await this.workerMerges.prepare(jobId, req)
        await this.files.putRecord("merge-dispatch", id, { attempt })
        this.reserveMerge(req)
        try { await this.workerMerges.accept(jobId, req) }
        catch (error) {
          this.merging.delete(source)
          this.merging.delete(target)
          throw error
        }
        return { replay: false }
      }))
    } catch (error) { return { code: error instanceof Conflict ? "CONFLICT" : "STORE_UNAVAILABLE" } }
  }

  private async runMerge(jobId: string, req: MergeRequest): Promise<void> {
    const { source_ticket_id: source, target_ticket_id: target, operation_id: id } = req
    const attempt = (await this.files.getRecord<{ attempt: number }>("merge-dispatch", id))?.attempt
    if (attempt === undefined || jobId !== key(id, attempt) || await this.files.getRecord("merge-failed", jobId)) return
    this.reserveMerge(req)
    try {
      const committed = async () => (await this.tickets.ticket(target))?.nodes
        .some(node => node.kind === "merge_in" && node.node_id === operationNodeId(target, id))
      if (!await committed() && !await this.files.getRecord("merge-started", jobId)) {
        await this.cancelWorker(source)
        await this.files.putRecord("merge-started", jobId, { started: true })
        try { await this.deliverWorker(target, { kind: "operation", operation_id: id }, { attempt }) }
        catch (error) { if (await committed()) throw error }
      }
      if (!await committed()) {
        await this.reportMergeFailure(req, attempt)
        await this.files.putRecord("merge-failed", jobId, { failed: true })
        return
      }
      const ack = await this.tickets.merge(req)
      if (isErrCode(ack.code)) throw new Error(ack.code)
      await this.files.putRecord("completed-operation", id, { operation_id: id })
    } finally {
      this.merging.delete(source)
      this.merging.delete(target)
    }
  }

  // 用户确认成果：宿主直接写 confirm 节点，刷新即可见。
  async confirm(input: unknown): Promise<ConfirmReceipt | StoreError> {
    if (!isOperationRequest(input) || input.operation !== "confirm") return { code: "INVALID_INPUT" }
    const req = input
    const nodeId = operationNodeId(req.ticket_id, req.operation_id)
    const result = await this.commitOperation(req, () => this.ticketOperations.run(req.ticket_id, async () => {
      const ticket = await this.tickets.ticket(req.ticket_id)
      if (!ticket) return { code: "REF_NOT_FOUND" }
      const existing = ticket.nodes.find(node => node.node_id === nodeId)
      if (!existing && !ticket.nodes.some(node => node.node_id === req.node_id)) return { code: "REF_NOT_FOUND" }
      if (!existing && ticket.review.result_node_id !== req.node_id) return { code: "CONFLICT" }
      const created_at = existing?.created_at ?? this.clock()
      const job = await this.confirmedNotes.prepare({
        ticket_id: req.ticket_id, operation_id: req.operation_id, result_node_id: req.node_id, confirm_node_id: nodeId,
      }, created_at)
      await this.files.append(req.ticket_id, { node_id: nodeId, created_at, kind: "confirm", text: "用户确认成果。", refs: [{ kind: "operation", id: req.operation_id }, { kind: "node", id: req.node_id }] })
      await this.confirmedNotes.enqueue(job)
    }))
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
  readableTickets = () => this.files.readableTickets()
  listTickets = () => this.tickets.all()
  listNotifications = (state?: "pending" | "handled") => this.notices.list(state)
  handleNotification = (id: string, answer?: string) => this.notices.handle(id, answer)

  // —— 通知回执：Router 的 ROUTE_REVIEW 结果回流，Worker 的下载授权推进 ——
  private async onRouterReceipt(outcome: NotificationOutcome): Promise<OriginReceiptAck> {
    const notice = await this.notices.get(outcome.notification_id)
    if (notice?.code === "ERROR") {
      const job = await this.files.getRecord<{ id: string }>("router-error-job", notice.id)
      if (job) await this.packages.retry(job.id)
    }
    if (notice?.code === "ROUTE_REVIEW" && notice.package_ref) {
      const group = notice.package_refs ?? [notice.package_ref]
      if (outcome.answer === "ignore") {
        for (const ref of group) await this.files.saveRecord("package-ignored", ref.id, { ignored: true })
        return { code: "OK" }
      }
      const selected = notice.options?.find(option => option.value === outcome.answer)?.value
      await this.packages.accept("receipt-" + key(notice.id), { package_id: notice.package_ref.id, package_refs: group,
        ...(selected?.startsWith("attach:") ? { attachTicketId: selected.slice("attach:".length) } : {}),
        notification: { notification_id: notice.id, code: notice.code, content: notice.content,
          ...(outcome.answer ? { answer: outcome.answer } : {}) } })
      return { code: "OK", accepted: true } as const
    }
    return { code: "OK" }
  }

  private async reportRouterFailure(id: string, packageId: string, content: string) {
    const count = (await this.files.getRecord<{ count: number }>("router-errors", id))?.count ?? 0
    const notificationId = "error-" + key(id, count)
    await this.files.putRecord("router-errors", id, { count: count + 1 })
    await this.files.putRecord("router-error-job", notificationId, { id })
    await this.reportFailure("router", notificationId, content, undefined, packageId)
  }

  private async reportFailure(origin: "router" | "worker", id: string, content: string, ticketId?: string, packageId?: string, retry?: WorkerRetry) {
    const notification_id = origin === "router" ? id : "error-" + key(ticketId, id, retry ? randomUUID() : undefined)
    if (await this.notices.get(notification_id)) return
    if (retry) await this.files.putRecord("worker-error-job", notification_id, retry)
    const result = await this.notices.record({ notification_id, origin, code: "ERROR", content, occurred_at: this.clock(),
      ...(ticketId ? { ticket_id: ticketId, session_id: workerSessionId(ticketId) } : {}),
      ...(packageId ? { package_ref: { id: packageId } } : {}) })
    if (!ok(result)) throw new Error(result.code)
  }

  private async reportMergeFailure(req: Extract<SteerRequest, { operation: "merge" }>, attempt?: number) {
    const { operation_id: operationId, target_ticket_id: ticket_id } = req
    await this.files.releaseUncommittedMerge(req)
    const ordinal = attempt ?? Math.max(0, ((await this.files.getRecord<{ n: number }>("merge-attempt", operationId))?.n ?? 1) - 1)
    const notification_id = "merge-incomplete-" + key(operationId, ordinal)
    if (await this.notices.get(notification_id)) return
    const result = await this.notices.record({ notification_id, origin: "worker", code: "MERGE_INCOMPLETE",
      content: "合并未完成，来源工单仍可继续使用。", occurred_at: this.clock(), ticket_id, session_id: workerSessionId(ticket_id) })
    if (!ok(result)) throw new Error(result.code)
  }

  private async onWorkerReceipt(o: NotificationOutcome, receivedAt: string): Promise<OriginReceiptAck> {
    const n = await this.notices.get(o.notification_id)
    if (n?.code === "ERROR") {
      const job = await this.files.getRecord<WorkerRetry>("worker-error-job", n.id)
      if (job?.queue === "note") await this.confirmedNotes.retry(job.id)
      else if (job?.queue === "operation") await this.workerOperations.retry(job.id)
      else if (job?.queue === "reply") await this.workerReplies.retry(job.id)
      else if (job?.queue === "merge") await this.workerMerges.retry(job.id)
      else if (job) await this.workerPackages.retry(job.id)
    }
    if (!n || !["INPUT_NEEDED", "APPROVAL_REQUIRED", "APPROVAL_NEEDED"].includes(n.code) || !n.ticket_id || !n.node_id) return { code: "OK" }
    const ticket = await this.tickets.ticket(n.ticket_id)
    const target = ticket?.nodes.find(node => node.node_id === n.node_id)
    if (!ticket?.description.visible) return { code: "OK" }
    if (target?.kind === "blocked" && !ticket.review.blocked_node_ids.includes(n.node_id)) return { code: "OK" }
    const download = n.code === "INPUT_NEEDED" && o.answer === "allow" && !!target?.refs.some(ref => ref.kind === "attachment")
    if (!download && n.code === "INPUT_NEEDED" && !n.options?.length && o.answer) {
      const operation_id = "notification-" + key(n.ticket_id, o.notification_id)
      const saved = await this.files.saveOperation({
        operation: "supplement", operation_id, ticket_id: n.ticket_id, text: o.answer,
      }, receivedAt)
      if (saved.state === "conflict") throw new Conflict()
      await this.appendHostNode(n.ticket_id, { node_id: `${n.ticket_id}/operation-${operation_id}`, kind: "input",
        text: o.answer, refs: [{ kind: "operation", id: operation_id }, { kind: "node", id: n.node_id }] })
    }
    await this.workerReplies.accept(n.id, { ticket_id: n.ticket_id, download,
      notification: { notification_id: o.notification_id, code: n.code, content: n.content, node_id: n.node_id, ...(o.answer ? { answer: o.answer } : {}) } })
    return { code: "OK", accepted: true } as const
  }

  // 下载授权通过：宿主取附件 raw_id、下载、写 download 输入，交付 Worker 解除卡点。
  private async runDownload(ticketId: string, blockedNodeId: string, notificationId: string): Promise<void> {
    const ticket = await this.tickets.ticket(ticketId)
    if (!ticket?.description.visible) return
    type Download = Extract<WorkerInput, { kind: "download" }>
    let saved = await this.files.getRecord<Download & { delivery_id?: string }>("download-input", notificationId)
    if (!saved) {
      if (!ticket.review.blocked_node_ids.includes(blockedNodeId)) return
      const blocked = ticket.nodes.find(n => n.node_id === blockedNodeId)
      const raw = blocked?.refs.find(r => r.kind === "attachment")?.id
      if (!raw) return
      const path = await this.store.askDownloadFile({ raw_id: raw })
      if (!ok(path)) {
        if (path.code === "STORE_UNAVAILABLE") throw new Error(path.code)
        await this.deliverWorker(ticketId, { kind: "notification", notification: {
          notification_id: notificationId, code: "DOWNLOAD_FAILED", node_id: blockedNodeId,
          content: path.code === "CONFLICT" ? "附件已过期，无法下载。请告知用户需要重新提供原件。" : "附件无法下载，请告知用户并请其重新提供原件。",
        } })
        return
      }
      const op = downloadOperationId(notificationId)
      await this.files.putRecord("download-approval", key(ticketId, raw), { ticket_id: ticketId, raw_id: raw })
      saved = { kind: "download", delivery_id: op, notification_id: notificationId, operation_id: op, input_node_id: `${ticketId}/operation-${op}`,
        blocked_node_id: blockedNodeId, raw_id: raw, file_path: path }
      await this.files.saveRecord("download-input", notificationId, saved)
    }
    // 旧下载已按通知号写入 DSH，恢复时沿用原键。
    const { delivery_id = notificationId, ...input } = saved
    await this.appendHostNode(ticketId, { node_id: input.input_node_id, kind: "input", text: "已下载所需文件。",
      refs: [{ kind: "operation", id: input.operation_id }, { kind: "attachment", id: input.raw_id }] })
    await this.deliverWorker(ticketId, input, { original: delivery_id })
  }

  // —— Worker 交付：复用每单固定 Session。首次派工开新一轮（queue），之后的归入包与用户操作都用 steer ——
  private async deliverWorker(ticketId: string, input: WorkerTurnInput, delivery: WorkerDelivery = {}): Promise<void> {
    return this.workerTurns.run(ticketId, () => this.workerSlots.run(() => this.runWorker(ticketId, input, delivery)))
  }

  private async runWorker(ticketId: string, input: WorkerTurnInput, options: WorkerDelivery): Promise<void> {
    const { mode = "steer", attempt = 0 } = options
    const ticket = await this.tickets.ticket(ticketId)
    const creating = !ticket && input.kind === "package" && mode === "queue"
    if (!creating && input.kind !== "confirm" && !ticket?.description.visible) {
      if (input.kind === "package" && mode === "steer" && !ticket?.nodes.some(node => node.node_id === input.input_node_id)) {
        if (this.opening.has(ticketId)) throw new Error("等待首组融合")
        throw new Conflict("Worker ticket is unavailable")
      }
      return
    }
    if (this.merging.has(ticketId) && !(input.kind === "operation" && this.merging.get(ticketId) === input.operation_id))
      throw new Error("工单暂缓派发")
    if (input.kind === "package" && mode === "queue" && ticket && !ticket.nodes.some(n => n.kind === "session")) await this.appendHostNode(ticketId, {
      node_id: `${ticketId}/session`, kind: "session", text: "Worker 开始处理。",
      refs: [{ kind: "session", id: workerSessionId(ticketId), role: "worker" }],
    })
    const sessionId = workerSessionId(ticketId)
    if (input.kind === "confirm") {
      const base = await this.workerSpec(ticketId, input.note.note_id)
      await mkdir(base.cwd, { recursive: true })
      const spec = { ...base, role: "note" as const, prompt: input.prompt, guidanceKind: "confirm-note", tools: [input.tool], worker: base }
      const agent = await this.spawn(spec)
      try {
        const requestId = "note-" + deliveryRequestId(sessionId, "confirm", input.note.operation_id) + "-" + attempt
        await agent.send(requestId, JSON.stringify({ ...input.note, kind: "confirm", ticket_id: ticketId, session_id: sessionId }), "steer")
        if (modelAccessFailure(await agent.idle())) throw new DeferredJob()
      } finally { await agent.dispose() }
      return
    }
    const original = options.original ?? originalId(input)
    const requestId = deliveryRequestId(sessionId, input.kind, original)
    const operationNode = input.kind === "operation" ? input.input_node_id : undefined
    if (operationNode) {
      if (!canDeliverOperation(ticket, operationNode) ||
          await this.files.getRecord("finished-operation-turn", original)) return
      if (await this.files.getRecord("started-operation-turn", original)) {
        await this.recordInterrupted(ticketId, requestId, original)
        return
      }
    }
    const noteId = `n-${ticketId}-${original}`
    await mkdir(this.workspace(ticketId), { recursive: true }) // Worker 以工作区为 cwd，需先建目录
    const binding: WorkerBinding = {
      ticket_id: ticketId, session_id: sessionId, superdot: this.superdot,
      ticket_path: this.files.ticketPath(ticketId), workspace: this.workspace(ticketId),
      // 包号和操作号可以含路径分隔符，此时用本轮投递键命名 Note。
      note_id: ID.test(noteId) ? noteId : `n-${requestId}`, input,
    }
    const followup = input.kind === "package" && mode === "steer"
    const group = input.kind === "package" ? { ...input, package_refs: inputRefs(input) } : undefined
    if (group) binding.input = group
    const fused = !!group && ticket?.nodes.some(node => node.node_id === group.input_node_id &&
      group.package_refs.every(ref => node.refs.some(saved => saved.kind === "package" && saved.id === ref.id)))
    const spec = await this.workerSpec(ticketId, binding.note_id, group, fused)
    if (input.kind === "operation") {
      const saved = await this.files.operation(input.operation_id)
      const operation = saved?.operation
      if (operation === "supplement" || operation === "feedback" || operation === "resume" || operation === "recover" || operation === "merge") {
        spec.guidanceKind = operation
        spec.guidanceMeta = ["原操作文件：" + this.files.operationPath(input.operation_id)]
        spec.guidance = await loadTurnGuidance(operation)
        spec.paths?.readFiles?.push(this.files.operationPath(input.operation_id))
        const source = saved?.source_ticket_id
        if (operation === "merge" && typeof source === "string" && ID.test(source)) spec.paths?.readFiles?.push(this.files.ticketPath(source))
      }
    } else {
      if (input.kind === "download") spec.paths?.readFiles?.push(input.file_path)
      const kind = followup ? "attach" : input.kind
      spec.guidanceKind = kind
      spec.guidance = await loadTurnGuidance(kind)
    }
    const agent = await this.spawn(spec)
    const active = { agent, cancelled: false }
    this.activeWorkers.set(ticketId, active)
    const retry = group ? (await this.files.getRecord<{ n: number }>("fusion-attempt", requestId))?.n ?? 0 : attempt
    const delivery = retry ? requestId + "-" + retry : requestId
    try {
      const current = await this.tickets.ticket(ticketId)
      if (!creating && !current?.description.visible && group && !fused) throw new Conflict("Worker ticket is unavailable")
      if (!creating && (!current?.description.visible || (operationNode && !canDeliverOperation(current, operationNode)))) return
      if (this.merging.has(ticketId) && (input.kind !== "operation" || this.merging.get(ticketId) !== input.operation_id))
        throw new Error("工单暂缓派发")
      if (operationNode) await this.files.saveRecord("started-operation-turn", original, { request_id: requestId })
      if (active.cancelled && group && !fused) throw new Conflict("Worker ticket is unavailable")
      if (active.cancelled) return
      await agent.send(delivery, JSON.stringify(binding), mode)
      if (active.cancelled) agent.cancel()
      const end = await agent.idle()
      if (group && spec.needsFusion?.()) {
        if (active.cancelled) throw new Conflict("Worker ticket is unavailable")
        await this.files.putRecord("fusion-attempt", requestId, { n: retry + 1 })
        if (modelAccessFailure(end)) throw new DeferredJob()
        throw new Error("Worker 未保存本组要求")
      }
      if (creating) this.opening.delete(ticketId)
      if (!end.ok && !active.cancelled) {
        await this.recordInterrupted(ticketId, delivery, input.kind === "operation" ? input.operation_id : undefined)
        if (modelAccessFailure(end)) await this.reportFailure("worker", delivery, "模型鉴权失败或额度不足。修复后可在工单接续执行。", ticketId)
      }
      if (operationNode) await this.files.putRecord("finished-operation-turn", original, { finished: true })
    } finally {
      this.activeWorkers.delete(ticketId)
      await agent.dispose()
    }
  }

  private rolePrompt(role: keyof Prompts) {
    return loadRolePrompt(this.files, role, this.prompts?.[role])
  }

  private readNoteWithEvidence = (noteId: string) => readNoteWithEvidence(noteId, this.files, this.store, this.loop)

  private async workerSpec(ticketId: string, boundNoteId: string, group?: PackageInput, fused = false): Promise<AgentSpec> {
    const sessionId = workerSessionId(ticketId)
    const workspace = this.workspace(ticketId)
    const worker: WorkerCtx = { group, fused,
      msg: this.store, tickets: this.tickets, notices: this.notices, ticketId,
      workspace, superdot: this.superdot, noteId: boundNoteId, sessionId,
      authorizeDownload: async raw => Boolean(await this.files.getRecord("download-approval", key(ticketId, raw))),
      readNoteWithEvidence: this.readNoteWithEvidence,
    }
    const tools = workerTools(worker)
    const role = await this.rolePrompt("worker")
    const env = formatWorkerEnv({ ticketId, sessionId, superdot: this.superdot, ticketPath: this.files.ticketPath(ticketId), workspace })
    return {
      sessionId, role: "worker", cwd: workspace, ...role, needsFusion: () => Boolean(group && !worker.fused),
      paths: {
        readFiles: [this.files.ticketPath(ticketId), join(this.superdot, "MEMORY.md")],
        readDirectories: [join(this.superdot, "resources"), join(this.superdot, "memory", "abilities")],
      },
      context: { env, ...role.context },
      tools: [...tools, skillTool(this.superdot)],
    }
  }

  async nativeWorkerSpec(sessionId: string): Promise<AgentSpec | undefined> {
    if (!sessionId.startsWith("worker-")) return
    const ticketId = sessionId.slice(7)
    if (!ID.test(ticketId)) return
    const ticket = await this.tickets.ticket(ticketId)
    if (!ticket?.nodes.some(node => node.kind === "session" && node.refs.some(ref =>
      ref.kind === "session" && ref.role === "worker" && ref.id === sessionId))) return
    const boundNoteId = "n-" + ticketId + "-" + randomUUID()
    const spec = await this.workerSpec(ticketId, boundNoteId)
    const envBinding = "当前工单会话绑定：" + JSON.stringify({
      ticket_id: ticketId, session_id: sessionId, superdot: this.superdot, ticket_path: this.files.ticketPath(ticketId),
      workspace: spec.cwd,
    })
    spec.resources = [envBinding, spec.resources].filter(Boolean).join("\n\n")
    return spec
  }

  private async cancelWorker(ticketId: string): Promise<void> {
    const active = this.activeWorkers.get(ticketId)
    if (active) { active.cancelled = true; active.agent.cancel() }
    await this.workerTurns.run(ticketId, async () => {
      if (active) return
      const sessionId = workerSessionId(ticketId)
      if (this.loop.cancel) return this.loop.cancel(sessionId)
      if (!(await this.loop.exists(sessionId))) return
      const agent = await this.loop.resume({ sessionId, role: "worker", cwd: this.workspace(ticketId), prompt: "", tools: [] })
      try { agent.cancel() } finally { await agent.dispose() }
    })
  }

  private async recordInterrupted(ticketId: string, delivery: string, operationId?: string): Promise<void> {
    await this.appendHostNode(ticketId, {
      node_id: `${ticketId}/interrupted-${delivery}`, kind: "interrupted",
      text: "Worker 异常中断，本次执行已退出。",
      refs: [{ kind: "session", id: workerSessionId(ticketId), role: "worker" },
        ...(operationId ? [{ kind: "operation" as const, id: operationId }] : [])],
    })
  }

  private async spawn(spec: AgentSpec) {
    return (await this.loop.exists(spec.sessionId)) ? this.loop.resume(spec) : this.loop.create(spec)
  }

  private async appendHostNode(ticketId: string, node: Omit<Node, "created_at">): Promise<void> {
    await this.tickets.appendHost(ticketId, node)
  }

  async archiveClosedWorkspaces(now = Date.now()) {
    const before = now - 30 * 24 * 60 * 60 * 1000
    for await (const ticket of this.readableTickets()) {
      if (ticket.description.visible) continue
      await this.ticketOperations.run(ticket.ticket_id, () => this.workerTurns.run(ticket.ticket_id, async () => {
        const current = await this.tickets.ticket(ticket.ticket_id)
        for (const node of current?.nodes ?? []) {
          if (node.kind === "confirm" && (await this.confirmedNoteStatus(ticket.ticket_id, node))?.state === "pending") return
        }
        await this.files.archiveWorkspace(ticket.ticket_id, before)
      }))
    }
  }

  private workspace = (ticketId: string): string => this.files.workspacePath(ticketId)
  nativeTools = NATIVE_TOOLS
}

function originalId(input: WorkerInput): string {
  switch (input.kind) {
    case "package": return input.package_ref.id
    case "operation": return input.operation_id
    case "notification": return input.notification.notification_id
    case "download": return input.operation_id
  }
}
const supplementText = (req: Extract<SteerRequest, { operation: "supplement" }>): string =>
  req.text ?? ((req.attachment_refs ?? []).map(r => r.id).join("、") || "（见附件）")
const opRefs = (op: string, attachments?: { id: string }[]): EvidenceRef[] =>
  [{ kind: "operation", id: op }, ...(attachments ?? []).map(r => ({ kind: "attachment", id: r.id } as EvidenceRef))]

const operationNodeId = (ticketId: string, operationId: string): string => `${ticketId}/operation-${operationId}`

function modelAccessFailure(end: RunEnd): boolean {
  return [401, 402, 403].includes(end.error?.status ?? Number(end.error?.code))
    || ["AUTH", "AUTHENTICATION_ERROR", "PERMISSION_DENIED", "INSUFFICIENT_QUOTA"].includes(end.error?.code?.toUpperCase() ?? "")
}

function operationDispatch(ticketId: string, operationId: string): OperationDispatch {
  return { ticket_id: ticketId,
    input: { kind: "operation", operation_id: operationId, input_node_id: operationNodeId(ticketId, operationId) } }
}

function canDeliverOperation(ticket: Ticket | undefined, nodeId: string): boolean {
  if (!ticket?.description.visible) return false
  const index = ticket.nodes.findIndex(node => node.node_id === nodeId)
  return index >= 0 && !ticket.nodes.slice(index + 1).some(node => node.kind === "stop" || node.kind === "merge_out")
}

function operationState(ticket: Ticket, req: Exclude<SteerRequest, { operation: "merge" }>): StoreError | undefined {
  const { nodes, description } = ticket
  if (req.operation === "resume") {
    const last = nodes.findLast(node => ["stop", "resume", "merge_out"].includes(node.kind))
    return description.visible || last?.kind !== "stop" ? { code: "CONFLICT" } : undefined
  }
  if (!description.visible) return { code: req.operation === "stop" ? "CONFLICT" : "TICKET_HIDDEN" }
  if (req.operation !== "recover" && req.operation !== "feedback") return
  const target = nodes.find(node => node.node_id === req.node_id)
  if (!target) return { code: "REF_NOT_FOUND" }
  if (req.operation === "feedback") {
    if (target.kind !== "result" || ticket.review.result_node_id !== target.node_id) return { code: "CONFLICT" }
    return
  }
  const recent = nodes.findLast(node => ["interrupted", "recover", "resume", "stop", "result", "merge_out"].includes(node.kind))
  if (target.kind !== "interrupted" || recent !== target) return { code: "CONFLICT" }
}
