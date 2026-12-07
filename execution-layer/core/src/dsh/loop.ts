// AgentLoop 的 DSH 实现：把执行层的 AgentSpec 映射到真实的 DSH Agent 生命周期。
// 工具注册、提示词段、工具名限制都在 setup 内完成，投递复用 DSSA 的幂等做法。
import { setTimeout } from "node:timers/promises"
import type { Context } from "@deepseek-ai/cordis"
import type { Agent as DshAgent, AgentHandle } from "@deepseek-ai/dsh-agent"
import type {} from "@deepseek-ai/dsh-tool-present"
import { createAssistantMessage, createUserMessage, freezeMessage, MessageId, type UserMessage } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-session-persistence"
import type { RouterBinding, WorkerBinding } from "../io.ts"
import type { Agent, AgentLoop, AgentSpec, RunEnd, Tool } from "../ports.ts"
import { NATIVE_TOOLS } from "../tools.ts"
import { loadTurnGuidance } from "../prompts.ts"
import type { EvidenceRef } from "../types.ts"

import { CONFIRMED_NOTE_TOOL } from "../confirmed-notes.ts"
import { agentPresets, ROLE_PRESETS } from "./presets.ts"

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap { "hnu-exec": { kind: "hnu-exec"; form: "relay" | "instructions" } }
}

const msgId = (requestId: string): string => MessageId(`hnu-exec:${requestId}`)
const instruction = (guidance: string) => ({ type: "text" as const,
  text: `HNU 本轮说明（由宿主提供）\n受理时间 ${new Date().toISOString()}\n\n${guidance}` })
const RESOURCES = "hnu:resources"

function isHnuResources({ source }: UserMessage): boolean {
  return source.kind === "runtime-context" && "sections" in source
    && source.sections.length === 1 && source.sections[0].name === RESOURCES
}

function isTrajectoryInput({ source }: UserMessage, role: AgentSpec["role"]): boolean {
  const kind: string = source.kind
  return kind === "hnu-exec" || (role === "worker" && (kind === "user" || kind === "tool-jobs"))
}

function sessionPrompt(agent: DshAgent, spec: AgentSpec, review?: string): { text: string; migrate: boolean } {
  const history = agent.session.deriveMessages()
  const head = history[0]
  const migrated = spec.role === "dreamer"
    ? history.length > 0 && history.every(message => message.role !== "user" || !message.content.length
        || isTrajectoryInput(message, spec.role) || String(message.source.kind) === "compact-checkpoint")
    : history.some(message => message.role === "user" && isHnuResources(message))
  if (migrated && head?.role === "system" && head.content[0]?.type === "text")
    return { text: head.content[0].text, migrate: false }

  // 旧会话的原始事件仍可追溯。首次按 HNU 组装时，从模型视图移除旧宿主自动注入。
  for (const seq of [...agent.session.surface.nodes]) {
    const event = agent.session.eventAt(seq)
    if (event?.type !== "user/message" || !event.data.content.length) continue
    if (isTrajectoryInput(event.data, spec.role) || String(event.data.source.kind) === "compact-checkpoint") continue
    agent.session.append("user/message", createUserMessage({ content: [], source: { kind: "hnu-exec", form: "instructions" } }),
      { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  }
  return { text: [spec.prompt, review].filter(Boolean).join("\n\n"), migrate: Boolean(agent.session.requestHeader()) }
}

const accepted = (result: unknown): boolean => Boolean(result && typeof result === "object" && "code" in result
  && (result.code === "OK" || result.code === "REPLAYED"))

type WorkerPhase = { stage(id: string, spec: AgentSpec): void; clear(id: string): void }

export type ModelChoice = { provider?: string; model?: string }

export class DshAgentLoop implements AgentLoop {
  private installed = new WeakMap<object, { spec: AgentSpec; phase?: WorkerPhase }>()
  private ctx: Context
  private model: ModelChoice | (() => Promise<ModelChoice>)
  constructor(ctx: Context, model: ModelChoice | (() => Promise<ModelChoice>) = {}) { this.ctx = ctx; this.model = model }

  async exists(sessionId: string): Promise<boolean> {
    return (await this.ctx.sessionPersistence.stat(SessionId(sessionId))) !== undefined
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
    const base = spec.worker ?? spec
    const selection = typeof this.model === "function" ? await this.model() : this.model
    const handle = await this.ctx.agents.create({
      sessionId: SessionId(spec.sessionId),
      meta: { cwd: spec.cwd, agentPreset: ROLE_PRESETS[base.role] },
      agentOptions: selection,
      setup: (_ctx, agent) => this.setup(agent, base),
    })
    return this.wrap(handle, spec, selection)
  }

  async resume(spec: AgentSpec): Promise<Agent> {
    const live = this.ctx.agents.get(SessionId(spec.sessionId))
    if (live) {
      if (spec.tools.length) await this.setup(live, spec.worker ?? spec, !spec.worker)
      return this.wrap({ agent: live, dispose: async () => {} }, spec)
    }
    const handle = await this.ctx.agents.resume({
      resumeSessionId: SessionId(spec.sessionId),
      setup: (_ctx, agent) => this.setup(agent, spec.worker ?? spec),
    })
    return this.wrap(handle, spec)
  }

  async restoreNativeWorkers(resolveSpec: (id: string) => Promise<AgentSpec | undefined>): Promise<void> {
    const restore = async (agent: DshAgent) => {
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
    if (existing) { if (update) existing.spec = spec; return }
    const presets = agentPresets(this.ctx)
    if (presets) await presets.mount(agentCtx, ROLE_PRESETS[spec.role])
    const nativeGuidance = spec.role === "worker" ? await loadTurnGuidance("native") : undefined
    const reviewGuidance = spec.role === "dreamer" ? await loadTurnGuidance("dreamer-review") : undefined
    const finish = spec.role === "router" || spec.role === "worker"
      ? await loadTurnGuidance(spec.role === "router" ? "route-finish" : "worker-finish") : undefined
    const current: { spec: AgentSpec; phase?: WorkerPhase } = { spec }
    let note: AgentSpec | undefined
    const pending = new Map<string, AgentSpec>()
    const staleNotes = new Set<string>()
    if (spec.role === "worker") current.phase = {
      stage: (id, summary) => pending.set(id, summary),
      clear: id => pending.delete(id),
    }
    this.installed.set(agentCtx, current)
    agentCtx.systemPrompt.suppressRuntimeContext()
    // DSH 默认保留这两项必需上下文，HNU 在自己的会话作用域覆盖。
    for (const name of ["working-directory:current", "subagent:identity"]) {
      agentCtx.systemPrompt.context({ name, order: 0, text: "" })
    }
    const prompt = sessionPrompt(agent, spec, reviewGuidance)
    agentCtx.systemPrompt.section({
      name: "hnu-exec", order: 0, interpolate: false, complete: true,
      text: prompt.text,
    })
    if (spec.role !== "dreamer") {
      agentCtx.systemPrompt.context({
        name: RESOURCES, order: 0, interpolate: false, required: true,
        text: () => "## 当前 HNU 资料\n\n" + (current.spec.resources || "当前没有工单模板、技能索引或用户记忆。"),
      })
    }
    agentCtx.on("agent/inbox/claimed", ({ message }) => {
      const summary = pending.get(message.id)
      if (summary) { pending.delete(message.id); note = summary }
      else if (current.phase && String(message.id).startsWith("hnu-exec:note-")) staleNotes.add(message.id)
      else if (nativeGuidance && message.source.kind === "user") note = undefined
    })
    agentCtx.on("agent/pre-step", async ({ messages: claimed }, next) => {
      const decision = await next()
      if (decision.kind !== "enter") return decision
      const stale = new Set(claimed.filter(message => staleNotes.delete(message.id)).map(message => message.id))
      if (stale.size && claimed.every(message => stale.has(message.id))) return { kind: "reject" }
      const admitted = new Set(decision.messages.map(message => message.id))
      const messages = claimed.filter(message => admitted.has(message.id) && !stale.has(message.id)
        && isTrajectoryInput(message, spec.role))
      if (!note && nativeGuidance && messages.some(message => message.source.kind === "user")) {
        messages.push(createUserMessage({ source: { kind: "hnu-exec", form: "instructions" }, content: [instruction(nativeGuidance)] }))
      }
      messages.push(...decision.messages.filter(isHnuResources))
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
      if (spec.role !== "worker") return
      const events = agent.session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]
        if (event.type === "turn/start") break
        if (event.type === "assistant/message" && event.data.message.source.provider === "superdot") break
        if (event.type !== "tool/result" || event.data.message.isError) continue
        const meta = event.data.meta as { delivery?: string; files?: { path: string }[] } | undefined
        if (!meta?.delivery) continue
        const step = (events.findLast(e => e.type === "step/end")?.data.step ?? event.data.step) + 1
        agent.session.append("step/start", { turn, step })
        agent.session.append("assistant/message", { turn, step, stream: [],
          message: createAssistantMessage({ source: { provider: "superdot", model: "publishResult" },
            content: [{ type: "text", text: meta.delivery }] }),
        }, { surfaceOp: "append" })
        if (meta.files?.length) agent.session.append("deliverables/presented", {
          turn, callId: event.data.message.toolCallId, files: meta.files,
        })
        agent.session.append("step/end", { turn, step })
        break
      }
    })
    agentCtx.on("agent/status", ({ status }) => {
      if (status === "idle") { retries.clear(); staleNotes.clear(); note = undefined }
    })
    for (const tool of spec.tools) {
      const terminal = ["publishResult", "publishConfirmedNote", "ignorePackage"].includes(tool.name)
      const closes = ["recordNotification", "createTicket", "attachToTicket"].includes(tool.name)
      this.registerTool(agentCtx, {
        ...tool,
        execute: async args => {
          const active = current.spec.tools.find(item => item.name === tool.name)
          return active ? active.execute(args) : { code: "INVALID_INPUT" }
        },
      }, closes ? finish : undefined, terminal)
    }
    if (current.phase) {
      this.registerTool(agentCtx, {
        ...CONFIRMED_NOTE_TOOL,
        execute: async args => note?.tools[0]?.execute(args) ?? { code: "INVALID_INPUT" },
      }, undefined, true)
    }
    const native = NATIVE_TOOLS[spec.role].filter(name => agentCtx.tools.get(name, agent) !== undefined)
    agentCtx.tools.restrict({ allow: native })
    const allowed = new Set<string>([...native, ...spec.tools.map(tool => tool.name)])
    const sandbox = agentCtx.get("sandboxPolicy")
    agentCtx.tools.guard(({ name, arguments: args }) => {
      const noteTool = name === CONFIRMED_NOTE_TOOL.name
      if (note) return noteTool ? undefined : "本轮只筛选并提交 Note，请使用 publishConfirmedNote。"
      if (noteTool) return "由宿主投递成果确认后，才可提交 Note。"
      if (!allowed.has(name)) return "该工具未向当前角色授权。"
      if ((args as { sandbox_permissions?: string } | null)?.sandbox_permissions ||
          (["bash", "write", "edit"].includes(name) && sandbox?.resolve({ session: agent.session }).mode === "danger-full-access"))
        return "使用工单工作区内的默认权限执行。"
    })
  }

  private registerTool(agentCtx: Context, tool: Tool, nextStep?: string, terminal = false): void {
    agentCtx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      // 空 schema 接受任意 JSON：readCandidateTickets 按接口文档返回数组。
      output: { schema: {}, render: (_a, value) => {
        const guidance = accepted(value) ? nextStep : undefined
        return [{ type: "text", text: [JSON.stringify(value), guidance].filter(Boolean).join("\n\n") }]
      }, presentationMeta: (_a, value) => {
        if (tool.name !== "publishResult" || !accepted(value)) return {}
        const { delivery, content, files } = value as { delivery: string; content?: string; files?: { path: string }[] }
        return { delivery: content || delivery, ...(files?.length ? { files } : {}) }
      } },
      execute: async (args, execution) => {
        const result = await tool.execute(args)
        if (terminal && accepted(result)) execution.concludeTurn()
        return result
      },
    })
  }

  private wrap(handle: AgentHandle, spec: AgentSpec, selection = typeof this.model === "function" ? {} : this.model): Agent {
    const agent = handle.agent
    const ctx = this.ctx
    const note = spec.worker ? spec : undefined
    const phase = this.installed.get(agent.ctx)?.phase
    let noteMessageId: string | undefined
    const resolveModel = typeof this.model === "function" ? this.model : undefined
    const { provider, model } = selection
    if (provider && model && !agent.session.requestHeader() &&
        !agent.session.snapshotEvents().some(event => event.type === "model/selection")) {
      agent.session.append("model/selection", { provider, model })
    }
    return {
      async send(requestId, text, mode) {
        if (note) {
          if (!phase) throw new Error("Worker confirmation delivery is unavailable")
          await agent.whenIdle()
          noteMessageId = msgId(requestId)
          phase.stage(noteMessageId, note)
        }
        if (await holds(ctx, agent, requestId)) { await ctx.sessionPersistence.flush(); return }
        if (resolveModel) {
          const { provider, model } = await resolveModel()
          if (provider && model) {
            const current = agent.model.current()
            if (current?.provider !== provider || current.model !== model) agent.model.select({ provider, model })
          }
        }
        const content: UserMessage["content"] = [{ type: "text", text }]
        const guidance = note?.prompt ?? spec.guidance
        const message = freezeMessage({
          id: msgId(requestId), role: "user",
          content: guidance ? [...content, instruction(guidance)] : content,
          source: { kind: "hnu-exec", form: "relay" },
        })
        if (mode === "steer") agent.steer(message); else agent.followup(message)
        await ctx.sessionPersistence.flush()
      },
      cancel() { agent.cancel({ kind: "user" }, { keepInbox: false }) },
      async idle(): Promise<RunEnd> {
        await agent.whenIdle()
        await ctx.sessionPersistence.flush()
        const reason = agent.session.snapshotEvents().findLast(event => event.type === "turn/end")?.data.reason
        const text = lastAssistantText(agent)
        if (reason?.kind === "error") return { ok: false, text, error: reason.error }
        if (reason?.kind === "aborted") return { ok: false, text, aborted: true }
        return { ok: agent.status !== "error", text }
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
  if ("package_id" in delivery && typeof delivery.package_id === "string" && delivery.package_id.trim())
    return [{ kind: "package", id: delivery.package_id }]
  if (!("note_id" in delivery) || delivery.note_id !== noteId) return []
  const input = delivery.input
  if (input?.kind === "package" && typeof input.package_ref?.id === "string" && input.package_ref.id.trim())
    return [{ kind: "package", id: input.package_ref.id }]
  if (input?.kind === "operation" && typeof input.operation_id === "string" && input.operation_id.trim())
    return [{ kind: "operation", id: input.operation_id }]
  if (input?.kind === "download" && typeof input.raw_id === "string" && input.raw_id.trim())
    return [{ kind: "attachment", id: input.raw_id }]
  return []
}

// 末条 assistant 文本：Router 归入时输出的 JSON，或 Worker 的最终回复。
function lastAssistantText(agent: DshAgent): string {
  const events = agent.session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === "turn/start") break
    if (e.type === "tool/result" && e.data.meta && typeof e.data.meta === "object" &&
        "delivery" in e.data.meta && typeof e.data.meta.delivery === "string") return e.data.meta.delivery
    if (e.type !== "assistant/message") continue
    return e.data.message.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n").trim()
  }
  return ""
}

// 幂等：同 requestId 已在历史或收件箱则不再投递。
async function holds(ctx: Context, agent: DshAgent, requestId: string): Promise<boolean> {
  const id = msgId(requestId)
  const inInbox = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some((m: UserMessage) => m.id === id)
  if (inInbox) return true
  await ctx.sessionPersistence.flush()
  await using handle = await ctx.sessionPersistence.open(agent.id, "read")
  for (let offset = 0; ;) {
    const { events } = await handle.read(offset, 512)
    if (!events.length) return false
    for (const e of events) if (e.type === "user/message" && e.data.id === id) return true
    offset += events.length
  }
}
