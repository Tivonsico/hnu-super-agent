// AgentLoop 的 DSH 实现：把执行层的 AgentSpec 映射到真实的 DSH Agent 生命周期。
// 工具注册、提示词段、工具名限制都在 setup 内完成，投递复用 DSSA 的幂等做法。
import { setTimeout } from "node:timers/promises"
import type { Context } from "@deepseek-ai/cordis"
import type { Agent as DshAgent, AgentHandle } from "@deepseek-ai/dsh-agent"
import { createUserMessage, freezeMessage, MessageId, type UserMessage } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import type {} from "@deepseek-ai/dsh-session-persistence"
import type { RouterBinding, WorkerBinding } from "../io.ts"
import type { Agent, AgentLoop, AgentSpec, RunEnd, Tool } from "../ports.ts"
import { NATIVE_TOOLS } from "../tools.ts"
import { loadTurnGuidance } from "../prompts.ts"
import type { EvidenceRef } from "../types.ts"

import { CONFIRMED_NOTE_TOOL } from "../confirmed-notes.ts"
import { routerBashGuard } from "./router-bash-guard.ts"
export { routerBashGuard } from "./router-bash-guard.ts"

export const WORKER_PRESET = "dsh-superagent-worker"
export const ROUTER_PRESET = "dsh-superagent-router"
const rolePresets = { router: ROUTER_PRESET, worker: WORKER_PRESET, dreamer: undefined, note: undefined }

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap { "hnu-exec": { kind: "hnu-exec"; form: "relay" } }
}

const msgId = (requestId: string): string => MessageId(`hnu-exec:${requestId}`)

const accepted = (result: unknown): boolean => Boolean(result && typeof result === "object" && "code" in result
  && (result.code === "OK" || result.code === "REPLAYED"))

type WorkerPhase = { stage(id: string, spec: AgentSpec): void; clear(id: string): void }

export type ModelChoice = { provider?: string; model?: string }

export class DshAgentLoop implements AgentLoop {
  private installed = new WeakMap<object, { spec: AgentSpec; phase?: WorkerPhase }>()
  private ctx: Context
  private model: ModelChoice
  constructor(ctx: Context, model: ModelChoice = {}) { this.ctx = ctx; this.model = model }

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
    const handle = await this.ctx.agents.create({
      sessionId: SessionId(spec.sessionId),
      meta: { cwd: spec.cwd, agentPreset: rolePresets[base.role] },
      agentOptions: this.model,
      setup: agentCtx => this.setup(agentCtx, base),
    })
    return this.wrap(handle, spec.worker ? spec : undefined)
  }

  async resume(spec: AgentSpec): Promise<Agent> {
    const live = this.ctx.agents.get(SessionId(spec.sessionId))
    if (live) {
      if (spec.tools.length) await this.setup(live.ctx, spec.worker ?? spec, !spec.worker)
      return this.wrap({ agent: live, dispose: async () => {} }, spec.worker ? spec : undefined)
    }
    const handle = await this.ctx.agents.resume({
      resumeSessionId: SessionId(spec.sessionId),
      setup: agentCtx => this.setup(agentCtx, spec.worker ?? spec),
    })
    return this.wrap(handle, spec.worker ? spec : undefined)
  }

  async restoreNativeWorkers(resolveSpec: (id: string) => Promise<AgentSpec | undefined>): Promise<void> {
    const restore = async (agent: DshAgent) => {
      if (this.installed.has(agent.ctx) || !agent.id.startsWith("worker-")) return
      const spec = await resolveSpec(agent.id)
      if (spec) await this.setup(agent.ctx, spec)
    }
    this.ctx.on("agent/created", ({ agent }) => restore(agent), { global: true })
    await Promise.all(this.ctx.agents.list().map(restore))
  }

  // 在 Agent 作用域注册角色模板、HNU 工具，并把工具名限制为该角色的原生 + HNU 工具。
  private async setup(agentCtx: Context, spec: AgentSpec, update = true): Promise<void> {
    const existing = this.installed.get(agentCtx)
    if (existing) { if (update) existing.spec = spec; return }
    const nativeGuidance = spec.role === "worker" ? await loadTurnGuidance("native") : undefined
    const reviewGuidance = spec.role === "dreamer" ? await loadTurnGuidance("dreamer-review") : undefined
    const finish = spec.role === "router" || spec.role === "worker"
      ? await loadTurnGuidance(spec.role === "router" ? "route-finish" : "worker-finish") : undefined
    const current: { spec: AgentSpec; phase?: WorkerPhase } = { spec }
    let note: AgentSpec | undefined
    let restoreNative: (() => void) | undefined
    const pending = new Map<string, AgentSpec>()
    const staleNotes = new Set<string>()
    const setNote = (next?: AgentSpec) => {
      if (note === next) return
      restoreNative?.()
      restoreNative = next ? agentCtx.tools.restrict({ allow: [] }) : undefined
      note = next
    }
    if (spec.role === "worker") current.phase = {
      stage: (id, summary) => pending.set(id, summary),
      clear: id => pending.delete(id),
    }
    let closing = false
    this.installed.set(agentCtx, current)
    agentCtx.systemPrompt.section({ name: "hnu-exec", order: 9999, interpolate: false, text: () => [note?.prompt ?? current.spec.prompt, reviewGuidance].filter(Boolean).join("\n\n"), ...(spec.role === "dreamer" || spec.role === "note" ? { complete: true } : {}) })
    agentCtx.systemPrompt.section({ name: "hnu-exec-input", order: 10000, interpolate: false,
      text: () => note ? "" : closing ? finish ?? "" : current.spec.guidance ?? "" })
    let proposedPrompt: string | undefined
    let sentPrompt: string | undefined
    agentCtx.on("agent/inbox/claimed", ({ message }) => {
      closing = false
      const summary = pending.get(message.id)
      if (summary) { pending.delete(message.id); setNote(summary) }
      else if (current.phase && String(message.id).startsWith("hnu-exec:note-")) staleNotes.add(message.id)
      else if (nativeGuidance && message.source.kind === "user") {
        setNote()
        current.spec.guidance = nativeGuidance
      }
    })
    agentCtx.on("agent/pre-step", async ({ agent, messages: claimed }, next) => {
      const prompt = note ? JSON.stringify([note.prompt, "confirm"]) : JSON.stringify([current.spec.prompt, current.spec.guidance, closing])
      const decision = await next()
      if (decision.kind !== "enter") return decision
      const stale = new Set(claimed.filter(message => staleNotes.delete(message.id)).map(message => message.id))
      if (stale.size && claimed.every(message => stale.has(message.id))) return { kind: "reject" }
      const admitted = stale.size ? decision.messages.filter(message => !stale.has(message.id)) : decision.messages
      const messages = !note && closing && finish && sentPrompt !== prompt
        ? [...admitted, createUserMessage({ source: { kind: "hnu-exec", form: "relay" },
          content: [{ type: "text", text: finish }] })]
        : admitted
      proposedPrompt = prompt
      // 新阶段使用自己的系统说明，历史消息仍提供本轮事实和工具结果。
      return sentPrompt !== prompt && agent.session.requestHeader()
        ? { ...decision, messages, startsRequestSeries: true }
        : { ...decision, messages }
    })
    agentCtx.on("agent/assistant-stream", ({ frame }) => {
      if (frame.type === "start") sentPrompt = proposedPrompt
    })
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
    agentCtx.on("agent/turn-stopping", () => setNote())
    agentCtx.on("agent/status", ({ status }) => {
      if (status === "idle") { retries.clear(); staleNotes.clear(); setNote() }
    })
    for (const tool of spec.tools) {
      const terminal = ["publishResult", "publishConfirmedNote", "ignorePackage"].includes(tool.name)
      const closes = ["recordNotification", "createTicket", "attachToTicket"].includes(tool.name)
      this.registerTool(agentCtx, {
        ...tool,
        execute: async args => {
          const active = current.spec.tools.find(item => item.name === tool.name)
          if (!active) return { code: "INVALID_INPUT" }
          const result = await active.execute(args)
          if (closes && accepted(result)) closing = true
          return result
        },
      }, closes ? finish : undefined, terminal, spec.role === "worker" ? () => !note : undefined)
    }
    if (current.phase) this.registerTool(agentCtx, {
      ...CONFIRMED_NOTE_TOOL,
      execute: async args => note?.tools[0]?.execute(args) ?? { code: "INVALID_INPUT" },
    }, undefined, true, () => !!note)
    // 只限制全局原生工具（同 DSSA 取已装工具的交集）；Agent 作用域注册的 HNU 工具不受限制，无需列入。
    agentCtx.tools.restrict({ allow: NATIVE_TOOLS[spec.role].filter(name => agentCtx.tools.get(name) !== undefined) })
    // Router 只判断去向：bash 仅用于只读查看，写入与改动一律拒绝。
    if (spec.role === "router") agentCtx.tools.guard(execution => routerBashGuard(execution))
  }

  private registerTool(agentCtx: Context, tool: Tool, nextStep?: string, terminal = false, when?: () => boolean): void {
    agentCtx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      // 空 schema 接受任意 JSON：readCandidateTickets 按接口文档返回数组。
      output: { schema: {}, render: (_a, value) => {
        const guidance = accepted(value) ? nextStep : undefined
        return [{ type: "text", text: [JSON.stringify(value), guidance].filter(Boolean).join("\n\n") }]
      }, presentationMeta: (_a, value) =>
        tool.name === "publishResult" && value && typeof value === "object" && "delivery" in value
          ? { delivery: value.delivery } : {} },
      execute: async (args, execution) => {
        const result = await tool.execute(args)
        if (terminal && accepted(result)) execution.concludeTurn()
        return result
      },
    }, when ? { when } : undefined)
  }

  private wrap(handle: AgentHandle, note?: AgentSpec): Agent {
    const agent = handle.agent
    const ctx = this.ctx
    const phase = this.installed.get(agent.ctx)?.phase
    let noteMessageId: string | undefined
    const { provider, model } = this.model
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
        const message = freezeMessage({ id: msgId(requestId), role: "user", content: [{ type: "text", text }], source: { kind: "hnu-exec", form: "relay" } })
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
