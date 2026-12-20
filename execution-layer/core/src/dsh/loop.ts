// AgentLoop 的 DSH 实现：把执行层的 AgentSpec 映射到真实的 DSH Agent 生命周期。
// 工具注册、提示词段、工具名限制都在 setup 内完成，投递复用 DSSA 的幂等做法。
import { basename, join } from "node:path"
import { setTimeout } from "node:timers/promises"
import type { Context } from "@deepseek-ai/cordis"
import type { Agent as DshAgent, AgentHandle } from "@deepseek-ai/dsh-agent"
import { ReasoningEffortId, createAssistantMessage, createUserMessage, freezeMessage, MessageId, type ToolCallId, type UserMessage } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import type { SessionEvent } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-session-persistence"
import type {} from "@deepseek-ai/dsh-tools"
import type { JsonValue } from "@deepseek-ai/dsh-util-values"
import {
  contextUpdate, escapeProtocolTags, finishGuidance, toolCompletion, turnInstruction, turnParts, type SlotDigests,
} from "../context.ts"
import type { RouterBinding, WorkerBinding } from "../io.ts"
import type { Agent, AgentLoop, AgentSpec, RunEnd, Tool } from "../ports.ts"
import { NATIVE_TOOLS } from "../tools.ts"
import type { EvidenceRef } from "../types.ts"

import { ID } from "../ids.ts"
import { checkNativePath } from "./paths.ts"
import { CONFIRMED_NOTE_TOOL } from "../confirmed-notes.ts"
import { agentPresets, ROLE_PRESETS } from "./presets.ts"

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "hnu-exec": { kind: "hnu-exec"; form: "relay" | "instructions" | "context"; digests?: SlotDigests }
  }
}

declare module "@deepseek-ai/dsh-session/types" {
  interface SessionEventMap {
    "deliverables/presented": { turn: number; callId: ToolCallId; files: { path: string }[] }
  }
}

const msgId = (requestId: string) => MessageId(`hnu-exec:${requestId}`)
function retainedSlotDigests(session: DshAgent["session"]): SlotDigests {
  const digests: SlotDigests = {}
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== "user/message") continue
    const source = event.data.source
    if (source.kind === "hnu-exec" && source.form === "context" && source.digests) {
      Object.assign(digests, source.digests)
    }
  }
  return digests
}

function buildContextMessage(spec: AgentSpec, session: DshAgent["session"]): UserMessage | undefined {
  const delta = contextUpdate(spec, retainedSlotDigests(session))
  if (!delta) return undefined
  return createUserMessage({
    content: [{ type: "text", text: delta.text }],
    source: { kind: "hnu-exec", form: "context", digests: delta.digests },
  })
}

function isTrajectoryInput({ source }: UserMessage, role: AgentSpec["role"]): boolean {
  const kind: string = source.kind
  return kind === "hnu-exec" || (role === "worker" && (kind === "user" || kind === "tool-jobs"))
}

function sessionPrompt(agent: DshAgent, spec: AgentSpec): { text: string; migrate: boolean } {
  const history = agent.session.deriveMessages()
  const head = history[0]
  const hasLegacyForeign = history.some(message => message.role === "user" && message.content.length > 0
    && !isTrajectoryInput(message, spec.role) && String(message.source.kind) !== "compact-checkpoint")
  if (history.length > 0 && !hasLegacyForeign && head?.role === "system" && head.content[0]?.type === "text")
    return { text: head.content[0].text, migrate: false }

  // 旧会话的原始事件仍可追溯。首次按 HNU 组装时，从模型视图移除旧宿主自动注入。
  for (const seq of [...agent.session.surface.nodes]) {
    const event = agent.session.eventAt(seq)
    if (event?.type !== "user/message" || !event.data.content.length) continue
    if (isTrajectoryInput(event.data, spec.role) || String(event.data.source.kind) === "compact-checkpoint") continue
    agent.session.append("user/message", createUserMessage({ content: [], source: { kind: "hnu-exec", form: "instructions" } }),
      { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  }
  return { text: spec.prompt, migrate: Boolean(agent.session.requestHeader()) }
}

type WorkerPhase = { stage(id: string, spec: AgentSpec): void; clear(id: string): void }
type Installation = { spec: AgentSpec; phase?: WorkerPhase; ready: Promise<void> }

export type ModelChoice = { provider?: string; model?: string; reasoningEffort?: ReturnType<typeof ReasoningEffortId> }

export class DshAgentLoop implements AgentLoop {
  private installed = new WeakMap<object, Installation>()
  private stopping = false
  private ctx: Context
  private model: ModelChoice | (() => Promise<ModelChoice>)
  constructor(ctx: Context, model: ModelChoice | (() => Promise<ModelChoice>) = {}) { this.ctx = ctx; this.model = model }

  stop(): void {
    this.stopping = true
    for (const agent of this.ctx.agents.list())
      if (this.installed.has(agent.ctx)) agent.cancel({ kind: "disposed" }, { keepInbox: true })
  }

  async exists(sessionId: string): Promise<boolean> {
    return (await this.ctx.sessionPersistence.stat(SessionId(sessionId))) !== undefined
  }

  async cancel(sessionId: string): Promise<void> {
    const agent = this.ctx.agents.get(SessionId(sessionId))
    if (!agent) return
    agent.cancel({ kind: "user" }, { keepInbox: false })
    await agent.whenIdle()
    await this.ctx.sessionPersistence.flush()
  }

  async readRelayRefs(sessionId: string, noteId: string): Promise<EvidenceRef[]> {
    const persistence = this.ctx.sessionPersistence
    await persistence.flush()
    const id = SessionId(sessionId)
    if (!(await persistence.stat(id))) return []
    await using handle = await persistence.open(id, "read")
    const refs: EvidenceRef[] = []
    for (let offset = 0; ;) {
      const { events } = await handle.read(offset, 512)
      if (!events.length) return refs
      for (const event of events) {
        if (event.type !== "user/message" || event.data.source.kind !== "hnu-exec" || event.data.source.form !== "relay") continue
        const part = event.data.content[0]
        if (part?.type !== "text") continue
        refs.push(...relayRefs(part.text, sessionId, noteId))
      }
      offset += events.length
    }
  }

  async create(spec: AgentSpec): Promise<Agent> {
    if (this.stopping) throw new Error("执行宿主正在关闭")
    const choice = typeof this.model === "function" ? await this.model() : this.model
    if (this.stopping) throw new Error("执行宿主正在关闭")
    const base = spec.worker ?? spec
    const selection = process.env.SUPERDOT_LAB_GLM_EFFORT === "1" &&
      choice.provider === "custom" && choice.model === "glm-5.3-flash" &&
      (base.role === "router" || base.role === "worker")
      ? { ...choice, reasoningEffort: ReasoningEffortId(base.role === "router" ? "low" : "high") }
      : choice
    const handle = await this.ctx.agents.create({
      sessionId: SessionId(spec.sessionId),
      meta: { cwd: spec.cwd, agentPreset: ROLE_PRESETS[base.role] },
      agentOptions: selection,
      setup: (_ctx, agent) => this.setup(agent, base),
    })
    return this.wrap(handle, spec, selection)
  }

  async resume(spec: AgentSpec): Promise<Agent> {
    if (this.stopping) throw new Error("执行宿主正在关闭")
    const live = this.ctx.agents.get(SessionId(spec.sessionId))
    if (live) {
      if (spec.prompt || spec.worker || spec.tools.length) await this.setup(live, spec.worker ?? spec, !spec.worker)
      return this.wrap({ agent: live, dispose: async () => {} }, spec)
    }
    const handle = await this.ctx.agents.resume({
      resumeSessionId: SessionId(spec.sessionId),
      setup: (_ctx, agent) => this.setup(agent, spec.worker ?? spec),
    })
    return this.wrap(handle, spec)
  }

  async restoreNativeWorkers(resolveSpec: (id: string) => Promise<AgentSpec | undefined>): Promise<void> {
    const restore = async (agent: DshAgent): Promise<undefined> => {
      if (this.installed.has(agent.ctx) || !agent.id.startsWith("worker-")) return
      const spec = await resolveSpec(agent.id)
      if (spec) await this.setup(agent, spec)
    }
    this.ctx.on("agent/created", ({ agent }) => restore(agent), { global: true })
    await Promise.all(this.ctx.agents.list().map(restore))
  }

  // 在 Agent 作用域注册角色模板、HNU 工具，并把工具名限制为该角色的原生 + HNU 工具。
  private async setup(agent: DshAgent, spec: AgentSpec, update = true): Promise<void> {
    const agentCtx = agent.ctx
    const existing = this.installed.get(agentCtx)
    if (existing) {
      if (update) existing.spec = spec
      return existing.ready
    }
    const current: Installation = { spec, ready: Promise.resolve().then(() => this.install(agent, current)) }
    this.installed.set(agentCtx, current)
    return current.ready
  }

  private async install(agent: DshAgent, current: Installation): Promise<void> {
    const { ctx: agentCtx } = agent
    const { spec } = current
    const presets = agentPresets(this.ctx)
    if (presets) await presets.mount(agentCtx, ROLE_PRESETS[spec.role])
    const { nativeGuidance, finish, delivered } = await finishGuidance(spec.role)
    let note: AgentSpec | undefined
    const pending = new Map<string, AgentSpec>()
    const staleNotes = new Set<string>()
    if (spec.role === "worker") current.phase = {
      stage: (id, summary) => pending.set(id, summary),
      clear: id => pending.delete(id),
    }
    const downloaded = new Set<string>()
    const candidates = new Set<string>()
    let candidateSpec = spec
    agentCtx.systemPrompt.suppressRuntimeContext()
    // DSH 默认保留这两项必需上下文，HNU 在自己的会话作用域覆盖。
    for (const name of ["working-directory:current", "subagent:identity"]) {
      agentCtx.systemPrompt.context({ name, order: 0, text: "" })
    }
    const prompt = sessionPrompt(agent, spec)
    agentCtx.systemPrompt.section({
      name: "hnu-exec", order: 0, interpolate: false, complete: true,
      text: prompt.text,
    })
    agentCtx.on("agent/inbox/claimed", ({ message }) => {
      const summary = pending.get(message.id)
      if (summary) { pending.delete(message.id); note = summary }
      else if (current.phase && String(message.id).startsWith("hnu-exec:note-")) staleNotes.add(message.id)
      else if (nativeGuidance && message.source.kind === "user") note = undefined
    })
    agentCtx.on("agent/pre-step", async ({ messages: claimed, step }, next) => {
      const decision = await next()
      if (decision.kind !== "enter") return decision
      const stale = new Set(claimed.filter(message => staleNotes.delete(message.id)).map(message => message.id))
      if (stale.size && claimed.every(message => stale.has(message.id))) return { kind: "reject" }
      const admitted = new Set(decision.messages.map(message => message.id))
      const incoming = claimed.filter(message => admitted.has(message.id) && !stale.has(message.id)
        && isTrajectoryInput(message, spec.role))
      const messages: UserMessage[] = []
      if (!note && (incoming.length > 0 || step > 1)) {
        const context = buildContextMessage(current.spec, agent.session)
        if (context) messages.push(context)
      }
      messages.push(...incoming.map(message => message.source.kind === "user" ? freezeMessage({
        ...message, content: message.content.map(part =>
          part.type === "text" ? { ...part, text: escapeProtocolTags(part.text) } : part),
      }) : message))
      if (!note && nativeGuidance && incoming.some(message => message.source.kind === "user")) {
        messages.push(createUserMessage({ source: { kind: "hnu-exec", form: "instructions" }, content: [turnInstruction("native", nativeGuidance)] }))
      }
      return { ...decision, messages, ...(prompt.migrate ? { startsRequestSeries: true } : {}) }
    }, { prepend: true })
    if (prompt.migrate) {
      agentCtx.on("agent/assistant-stream", ({ frame }) => {
        if (frame.type === "start") prompt.migrate = false
      })
    }
    const retries = new Map<string, number>()
    agentCtx.on("agent/request-error", async ({ turn, step, failure, retryPolicy, signal }, next) => {
      const handled = await next()
      if (handled || retryPolicy?.mode !== "normal" || !retryPolicy.retryableCodes.includes(failure.code)) return handled
      const attempt = turn + ":" + step
      const count = retries.get(attempt) ?? 0
      if (count >= retryPolicy.maxRetries) return
      retries.set(attempt, count + 1)
      const { initialDelayMs, maxDelayMs } = retryPolicy
      await setTimeout(Math.min(initialDelayMs * 2 ** count, maxDelayMs), undefined, { signal })
      return { kind: "retry" }
    })
    agentCtx.on("agent/turn-stopping", ({ turn }) => {
      note = undefined
      if (spec.role === "worker" && agent.inbox.nextStep.length === 0) presentDelivery(agent, turn)
    })
    agentCtx.on("agent/status", ({ status }) => {
      if (status === "idle") { retries.clear(); staleNotes.clear(); note = undefined }
    })
    for (const tool of spec.tools) {
      this.registerTool(agentCtx, {
        ...tool,
        execute: async args => {
          const active = current.spec.tools.find(item => item.name === tool.name)
          const result = active ? await active.execute(args) : { code: "INVALID_INPUT" }
          if (tool.name === "askDownloadFile" && typeof result === "string") downloaded.add(result)
          if (tool.name === "readCandidateTickets" && Array.isArray(result)) {
            candidateSpec = current.spec
            candidates.clear()
            for (const { ticket_id } of result) {
              if (typeof ticket_id === "string" && ID.test(ticket_id)) candidates.add(join(current.spec.cwd, "tickets", ticket_id + ".jsonl"))
            }
          }
          return result
        },
      }, finish, delivered)
    }
    if (current.phase) {
      this.registerTool(agentCtx, {
        ...CONFIRMED_NOTE_TOOL,
        execute: async args => note?.tools[0]?.execute(args) ?? { code: "INVALID_INPUT" },
      })
    }
    const native: string[] = NATIVE_TOOLS[spec.role].filter(name => agentCtx.tools.get(name, agent) !== undefined)
    agentCtx.tools.restrict({ allow: native })
    const allowed = new Set<string>([...native, ...spec.tools.map(tool => tool.name)])
    const sandbox = agentCtx.get("sandboxPolicy")
    const shell = agentCtx.get("shell")
    agentCtx.tools.guard(({ name, arguments: args }) => {
      const noteTool = name === CONFIRMED_NOTE_TOOL.name
      if (note) return noteTool ? undefined : "本轮只筛选并提交 Note，请使用 publishConfirmedNote。"
      if (noteTool) return "由宿主投递成果确认后，才可提交 Note。"
      if (!allowed.has(name)) return "该工具未向当前角色授权。"
      if ((args as { sandbox_permissions?: string } | null)?.sandbox_permissions ||
          (name === "bash" && (!shell?.sandboxMode || sandbox?.resolve({ session: agent.session }).mode !== "workspace-write")))
        return "使用工单工作区内的默认权限执行。"
      if (current.spec.role === "router" && candidateSpec !== current.spec) candidates.clear()
      if (current.spec.needsFusion?.() && !["read", "read_image", "glob", "grep"].includes(name) && native.includes(name))
        return "先读齐本组原包，调用 fusePackages 保存有效要求，再开始办理。"
      const cwd = agentCtx.get("workingDirectory")?.get(agent.session) ?? current.spec.cwd
      return checkNativePath(current.spec, name, args, cwd, spec.role === "router" ? candidates : downloaded)
    })
    agentCtx.on("tools/post-execute", async (execution, result, next) => {
      const decision = await next()
      if (!["read", "grep", "glob", "bash", "job_output"].includes(execution.name) || decision.kind !== "accept" ||
          decision.value !== undefined) return decision
      const content = (decision.content ?? result.content).map(part =>
        part.type === "text" ? { ...part, text: escapeProtocolTags(part.text) } : part)
      return { ...decision, content }
    })
  }

  private registerTool(agentCtx: Context, tool: Tool, finish?: string, delivered?: string): void {
    agentCtx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      // 空 schema 接受任意 JSON：readCandidateTickets 按接口文档返回数组。
      output: { schema: {}, render: (_a, value) => {
        const { guidance } = toolCompletion(tool.name, value, finish, delivered)
        return [{ type: "text", text: [escapeProtocolTags(JSON.stringify(value)), guidance].filter(Boolean).join("\n\n") }]
      }, presentationMeta: (_a, value): JsonValue => {
        const accepted = !!value && typeof value === "object" && "code" in value &&
          (((value as { code?: unknown }).code) === "OK" || (value as { code?: unknown }).code === "REPLAYED")
        if (tool.name !== "publishResult" || !accepted) return {}
        const { delivery, content, files } = value as { delivery?: string; content?: string; files?: { path: string }[] }
        const caption = content && [...content].length <= 60 ? content : delivery || content || ""
        if (!files?.length) return caption ? { delivery: caption } : {}
        const name = basename(files[0].path)
        return { delivery: files.length === 1 && !caption.includes(name) ? `${name}：${caption}` : caption, files }
      } },
      execute: async (args, execution) => {
        const result = await tool.execute(args)
        if (toolCompletion(tool.name, result, finish, delivered).terminal) execution.concludeTurn()
        return result
      },
    })
  }

  private wrap(handle: AgentHandle, spec: AgentSpec, selection: ModelChoice = typeof this.model === "function" ? {} : this.model): Agent {
    const loop = this
    const agent = handle.agent
    const ctx = this.ctx
    const note = spec.worker ? spec : undefined
    const phase = this.installed.get(agent.ctx)?.phase
    let noteMessageId: string | undefined
    let deliveredId: string | undefined
    const { provider, model } = selection
    if (provider && model && !agent.session.requestHeader() &&
        !agent.session.snapshotEvents().some(event => event.type === "model/selection")) {
      agent.session.append("model/selection", { provider, model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) })
    }
    return {
      async send(requestId, text, mode) {
        if (loop.stopping) throw new Error("执行宿主正在关闭")
        deliveredId = msgId(requestId)
        if (note) {
          if (!phase) throw new Error("Worker confirmation delivery is unavailable")
          await agent.whenIdle()
          noteMessageId = msgId(requestId)
          phase.stage(noteMessageId, note)
        }
        if (await holds(ctx, agent, requestId)) { await ctx.sessionPersistence.flush(); return }
        if (loop.stopping) throw new Error("执行宿主正在关闭")
        const message = freezeMessage({
          id: msgId(requestId), role: "user", content: turnParts(spec, text),
          source: { kind: "hnu-exec", form: "relay" },
        })
        // DSH 恢复收件箱不会自动开轮。移出未入历史的同键旧项，再按原键唤醒。
        if (agent.status === "idle") agent.inbox.remove(message.id)
        if (mode === "steer") agent.steer(message); else agent.followup(message)
        await ctx.sessionPersistence.flush()
      },
      cancel() { agent.cancel({ kind: "user" }, { keepInbox: false }) },
      async idle(): Promise<RunEnd> {
        await agent.whenIdle()
        await ctx.sessionPersistence.flush()
        const events = deliveryTurn(agent.session.snapshotEvents(), deliveredId)
        deliveredId = undefined
        const reason = events.findLast(event => event.type === "turn/end")?.data.reason
        const text = lastAssistantText(events)
        if (reason?.kind === "error") return { ok: false, text, error: reason.error }
        if (reason?.kind === "aborted" && reason.reason.kind === "user") return { ok: false, text, aborted: true }
        return { ok: reason?.kind === "completed", text }
      },
      dispose: async () => { if (noteMessageId) phase?.clear(noteMessageId); await handle.dispose() },
    }
  }
}

function relayRefs(text: string, sessionId: string, noteId: string): EvidenceRef[] {
  let delivery: RouterBinding | WorkerBinding | null
  try { delivery = JSON.parse(text) }
  catch (error) { if (error instanceof SyntaxError) return []; throw error }
  if (delivery?.session_id !== sessionId) return []
  if ("package_refs" in delivery && Array.isArray(delivery.package_refs))
    return delivery.package_refs.map(({ id }) => ({ kind: "package", id }))
  if ("package_id" in delivery && typeof delivery.package_id === "string" && delivery.package_id.trim())
    return [{ kind: "package", id: delivery.package_id }]
  if (!("note_id" in delivery) || delivery.note_id !== noteId) return []
  const input = delivery.input
  if (input?.kind === "package" && typeof input.package_ref?.id === "string" && input.package_ref.id.trim())
    return (input.package_refs ?? [input.package_ref]).map(({ id }) => ({ kind: "package", id }))
  if (input?.kind === "operation" && typeof input.operation_id === "string" && input.operation_id.trim())
    return [{ kind: "operation", id: input.operation_id }]
  if (input?.kind === "download" && typeof input.raw_id === "string" && input.raw_id.trim())
    return [{ kind: "attachment", id: input.raw_id }]
  return []
}

// 提取本轮最后一条对话框回复。

function lastAssistantText(events: readonly SessionEvent[]): string {
  const hasPresentedDelivery = events.some(event => event.type === "assistant/message" &&
    event.data.message.source.model === "publishResult")
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === "turn/start") break
    if (e.type === "tool/result" && e.data.meta && typeof e.data.meta === "object" &&
        !hasPresentedDelivery && "delivery" in e.data.meta && typeof e.data.meta.delivery === "string") return e.data.meta.delivery
    if (e.type !== "assistant/message") continue
    if (e.data.message.source.model === "publishResult") continue
    const text = e.data.message.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n").trim()
    if (text) return text
  }
  return "完成"
}

function deliveryTurn(events: readonly SessionEvent[], id?: string): readonly SessionEvent[] {
  const input = id === undefined ? events.length - 1 :
    events.findLastIndex(event => event.type === "user/message" && event.data.id === id)
  if (input < 0) return []
  const first = events.slice(0, input + 1).findLastIndex(event => event.type === "turn/start")
  if (first < 0) return []
  const turn = events.slice(first)
  const end = turn.findIndex(event => event.type === "turn/end")
  return end < 0 ? turn : turn.slice(0, end + 1)
}

function presentDelivery(agent: DshAgent, turn: number): void {
  const events = deliveryTurn(agent.session.snapshotEvents())
  const lastStep = events.findLast(event => event.type === "step/end")
  const delivery = events.findLast(event => event.type === "tool/result" && !event.data.message.isError &&
    event.data.meta && typeof event.data.meta === "object" && "delivery" in event.data.meta)
  if (!lastStep || delivery?.type !== "tool/result") return
  const { delivery: text, files } = delivery.data.meta as { delivery: string; files?: { path: string }[] }
  if (!text || !files?.length) return
  const session = agent.session
  const step = lastStep.data.step + 1
  session.append("step/start", { turn, step })
  session.append("assistant/message", { turn, step, stream: [],
    message: createAssistantMessage({ source: { provider: "superdot", model: "publishResult" }, content: [{ type: "text", text }] }),
  }, { surfaceOp: "append" })
  if (files?.length) session.append("deliverables/presented", { turn, callId: delivery.data.message.toolCallId, files })
  session.append("step/end", { turn, step })
}

// 幂等：同 requestId 已在历史或正由运行中的 Agent 排队则不再投递。
async function holds(ctx: Context, agent: DshAgent, requestId: string): Promise<boolean> {
  const id = msgId(requestId)
  const inInbox = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some((m: UserMessage) => m.id === id)
  if (inInbox && agent.status === "running") return true
  await ctx.sessionPersistence.flush()
  await using handle = await ctx.sessionPersistence.open(agent.id, "read")
  for (let offset = 0; ;) {
    const { events } = await handle.read(offset, 512)
    if (!events.length) return false
    for (const e of events) if (e.type === "user/message" && e.data.id === id) return true
    offset += events.length
  }
}
