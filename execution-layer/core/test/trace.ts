import { runTurn, type Fusion, type Delivery, type Turn } from "./fake-loop.ts"
export type { Delivery, Turn } from "./fake-loop.ts"
import { Readable } from "node:stream"
// 无侵入执行流采集器、静态数据集 Store、可控 FakeLoop 与真实 DSH 栈启动器。
// 仅在 test/ 层通过端口装饰器捕获全程轨迹，不修改 src/ 任何一行代码。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import * as DeepSeekApiKey from "@deepseek-ai/dsh-llm-deepseek-api-key"
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from "@deepseek-ai/dsh-llm"
import { turnParts } from "../src/context.ts"
import { Http, route, type Reply } from "../src/http.ts"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import type { Agent, AgentLoop as LoopPort, AgentSpec, MessageStore, RunEnd, Tool } from "../src/ports.ts"
import type { RawRecord } from "../src/types.ts"
import { loadApiKey } from "./api-key.ts"
import { mountWorkerTools } from "./dsh-stack.ts"
import type { AssertionResult, BenchCase, BenchRecord, TraceActor, TraceEvent, TraceKind } from "./types.ts"

// —— 全程执行轨迹记录器 ——
export class Tracer {
  readonly events: TraceEvent[] = []
  readonly assertions: AssertionResult[] = []
  private t0 = performance.now()

  emit(
    actor: TraceActor,
    kind: TraceKind,
    title: string,
    opts: { target?: TraceActor; summary?: string; detail?: unknown; ok?: boolean; durationMs?: number } = {},
  ): TraceEvent {
    const ev: TraceEvent = {
      seq: this.events.length + 1,
      atMs: Math.round((performance.now() - this.t0) * 10) / 10,
      actor,
      kind,
      title,
      ...(opts.target ? { target: opts.target } : {}),
      ...(opts.summary ? { summary: opts.summary } : {}),
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
      ...(opts.ok !== undefined ? { ok: opts.ok } : {}),
      ...(opts.durationMs !== undefined ? { durationMs: Math.round(opts.durationMs * 10) / 10 } : {}),
    }
    this.events.push(ev)
    return ev
  }

  check(label: string, cond: boolean, detail?: string): boolean {
    this.assertions.push({ label, passed: Boolean(cond), ...(detail && !cond ? { detail } : {}) })
    return Boolean(cond)
  }

  note(title: string, summary?: string, detail?: unknown): void {
    this.emit("system", "note", title, { summary, detail })
  }
}

function summarizeTool(name: string, args: any, out: any): string {
  const code = out && typeof out === "object" && "code" in out ? String(out.code) : typeof out === "string" ? "PATH" : Array.isArray(out) ? `${out.length}条` : "OK"
  if (name === "createTicket") return `分组新建 ${args.package_ids.join("、")} → ${out?.ticket_id ?? code}`
  if (name === "attachToTicket") return `归入 ${args.ticket_id}：${args.package_ids.join("、")} → ${code}`
  if (name === "extendReview") return `补充待确认事项 ${args.notification_id}：${args.package_ids.join("、")} → ${code}`
  if (name === "fusePackages") return `融合${args.title ? `「${args.title}」` : "追加要求"} → ${code}`
  if (name === "publishResult") return `交付成果 ${args?.node_id ?? ""} → ${code}`
  if (name === "appendTicketNote") return `追加 ${args?.node?.kind ?? ""} 节点 ${args?.node?.node_id ?? ""} → ${code}`
  if (name === "mergeTickets") return `合并 ${args?.source_ticket_id ?? ""} → ${args?.target_ticket_id ?? ""} → ${code}`
  if (name === "recordNotification") return `发通知 ${args?.code ?? ""} (${args?.notification_id ?? out?.notification_id ?? ""}) → ${code}`
  if (name === "readPackage") return `读包 ${args?.package_id ?? ""} → ${out?.records ? `${out.records.length}条原件` : code}`
  if (name === "readRawInBatch") return `批读 ${args?.raw_ids?.length ?? 0} 条 → ${out?.records ? `命中${out.records.length}/缺${out.missing_refs?.length ?? 0}` : code}`
  if (name === "readCandidateTickets") return `查可见候选 → ${Array.isArray(out) ? `${out.length}张工单` : code}`
  if (name === "askDownloadFile") return `取文件 ${args?.raw_id ?? ""} → ${typeof out === "string" ? out : code}`
  return `${name} → ${code}`
}

const ROLE_LABEL = { router: "Router", worker: "Worker", note: "Note", dreamer: "Dreamer" }

function summarizeBinding(role: AgentSpec["role"], text: string): { summary: string; parsed: unknown } {
  try {
    const b = JSON.parse(text)
    if (role === "router") {
      const batch = `批次 ${b.batch_id}：${b.package_refs.map((ref: { id: string }) => ref.id).join("、")}`
      return { summary: b.notification ? `${batch} 复判（${b.notification.code}: ${b.notification.answer ?? ""}）` : batch, parsed: b }
    }
    if (role === "note") return { summary: `工单 ${b.ticket_id} 确认成果 ${b.result_node_id}`, parsed: b }
    const inp = b.input ?? {}
    if (inp.kind === "package") return { summary: `工单 ${b.ticket_id} 收包 ${(inp.package_refs ?? [inp.package_ref]).map((ref: { id: string }) => ref.id).join("、")}（${inp.input_node_id}）`, parsed: b }
    if (inp.kind === "operation") return { summary: `工单 ${b.ticket_id} 收操作 ${inp.operation_id}`, parsed: b }
    if (inp.kind === "download") return { summary: `工单 ${b.ticket_id} 附件已下载 ${inp.raw_id}`, parsed: b }
    if (inp.kind === "notification") return { summary: `工单 ${b.ticket_id} 收通知回执 ${inp.notification?.code} (${inp.notification?.answer ?? "无答复"})`, parsed: b }
    return { summary: `工单 ${b.ticket_id}`, parsed: b }
  } catch {
    return { summary: text.slice(0, 80), parsed: text }
  }
}

// 包裹一组工具：在调用入口占位，确保因果时间序清晰（先角色调工具，再下层存储响应）。
export function traceTools(role: AgentSpec["role"], tools: Tool[], tracer: Tracer): Tool[] {
  return tools.map(t => ({
    ...t,
    async execute(args: unknown) {
      const s = performance.now()
      const ev = tracer.emit(role, "tool", `调用 ${t.name}`, {
        target: t.name === "readPackage" || t.name === "readRawInBatch" || t.name === "askDownloadFile" ? "store" : "host",
      })
      const out = await t.execute(args)
      const dt = Math.round((performance.now() - s) * 10) / 10
      const code = out && typeof out === "object" && "code" in out ? String((out as any).code) : undefined
      const ok = !code || code === "OK" || code === "REPLAYED" || code === "ACCEPTED"
      const rendered = t.render ? t.render(out) : undefined
      ev.summary = summarizeTool(t.name, args, out)
      ev.detail = { arguments: args, result: out, ...(rendered && rendered !== JSON.stringify(out) ? { rendered } : {}) }
      ev.ok = ok
      ev.durationMs = dt
      return out
    },
  }))
}

function promptParts(spec: AgentSpec) {
  return {
    prompt: spec.prompt,
    resources: spec.resources,
    guidance: spec.guidance,
    tools: spec.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
  }
}

export function traceLoop<T extends LoopPort>(inner: T, tracer: Tracer): T {
  const wrapTools = (role: AgentSpec["role"], tools: Tool[]): Tool[] => traceTools(role, tools, tracer)

  const wrapAgent = (role: AgentSpec["role"], sessionId: string, a: Agent): Agent => ({
    async send(requestId, text, mode) {
      const { summary, parsed } = summarizeBinding(role, text)
      tracer.emit("host", "delivery", `宿主交付 ${ROLE_LABEL[role]} (${mode})`, {
        target: role,
        summary,
        detail: { requestId, mode, sessionId, binding: parsed },
      })
      return a.send(requestId, text, mode)
    },
    cancel() {
      tracer.emit("host", "cancel", `取消活跃 ${ROLE_LABEL[role]}`, {
        target: role,
        summary: sessionId,
      })
      a.cancel()
    },
    async idle(): Promise<RunEnd> {
      const s = performance.now()
      const end = await a.idle()
      const title = end.ok ? `${ROLE_LABEL[role]} 本轮结束`
        : end.aborted ? `${ROLE_LABEL[role]} 被取消`
        : `${ROLE_LABEL[role]} 异常退出`
      tracer.emit(role, "turn_end", title, {
        target: "host",
        summary: end.error ? `${end.error.status ?? end.error.code ?? "ERR"}: ${end.error.message}` : (end.text || "(无文本回复)").slice(0, 120),
        detail: end,
        ok: end.ok,
        durationMs: performance.now() - s,
      })
      return end
    },
    dispose: () => a.dispose(),
  })

  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === "create") {
        return async (spec: AgentSpec) => {
          tracer.emit("host", "session", `创建 ${ROLE_LABEL[spec.role]} 会话`, {
            target: spec.role,
            summary: `${spec.sessionId}（工具 ${spec.tools.length} 个）`,
            detail: { sessionId: spec.sessionId, cwd: spec.cwd, ...promptParts(spec) },
          })
          const a = await target.create({ ...spec, tools: wrapTools(spec.role, spec.tools) })
          return wrapAgent(spec.role, spec.sessionId, a)
        }
      }
      if (prop === "cancel" && target.cancel) {
        return async (id: string) => {
          tracer.emit("host", "cancel", "取消活跃 Worker", { target: "worker", summary: id })
          await target.cancel?.(id)
        }
      }
      if (prop === "resume") {
        return async (spec: AgentSpec) => {
          tracer.emit("host", "session", `续用 ${ROLE_LABEL[spec.role]} 会话`, {
            target: spec.role,
            summary: spec.sessionId,
            detail: { sessionId: spec.sessionId, cwd: spec.cwd, ...promptParts(spec) },
          })
          const a = await target.resume({ ...spec, tools: wrapTools(spec.role, spec.tools) })
          return wrapAgent(spec.role, spec.sessionId, a)
        }
      }
      const v = Reflect.get(target, prop, recv)
      return typeof v === "function" ? v.bind(target) : v
    },
  })
}

export function traceStore(inner: MessageStore, tracer: Tracer): MessageStore {
  return {
    async readPackage(packageId) {
      const s = performance.now()
      const r = await inner.readPackage(packageId)
      tracer.emit("store", "store", `消息层 readPackage(${packageId})`, {
        summary: r.code === "OK" ? `返回 ${r.records.length} 条原件` : r.code,
        detail: r,
        ok: r.code === "OK",
        durationMs: performance.now() - s,
      })
      return r
    },
    async readRawInBatch(rawIds) {
      const s = performance.now()
      const r = await inner.readRawInBatch(rawIds)
      tracer.emit("store", "store", `消息层 readRawInBatch(${rawIds.length}条)`, {
        summary: r.code === "OK" ? `命中 ${r.records.length} / 缺 ${r.missing_refs.length}` : r.code,
        detail: { rawIds, result: r },
        ok: r.code === "OK",
        durationMs: performance.now() - s,
      })
      return r
    },
    async download(rawId) {
      const s = performance.now()
      const r = await inner.download(rawId)
      const ok = typeof r === "string"
      tracer.emit("store", "store", `消息层 download(${rawId})`, {
        summary: ok ? r : r.code,
        detail: { rawId, result: r },
        ok,
        durationMs: performance.now() - s,
      })
      return r
    },
  }
}

export async function tracedHttp(
  http: Http,
  tracer: Tracer,
  actor: "watchdog" | "user",
  method: string,
  path: string,
  body: unknown = {},
  query: Record<string, string> = {},
): Promise<Reply> {
  const s = performance.now()
  const ev = tracer.emit(actor, "http", `${method} /api${path}`, { target: "host" })
  const reply = await route(http, method, path.split("/").filter(Boolean), query, () => body)!
  const code = reply.body && typeof reply.body === "object" && "code" in reply.body ? String((reply.body as any).code) : ""
  ev.summary = `HTTP ${reply.status}${code ? ` ${code}` : ""}`
  ev.detail = { request: method === "GET" ? query : body, response: reply }
  ev.ok = reply.status >= 200 && reply.status < 300
  ev.durationMs = Math.round((performance.now() - s) * 10) / 10
  return reply
}

// —— 静态数据集 MessageStore 构建 ——
export async function buildDatasetStore(c: BenchCase, rootDir: string): Promise<MessageStore> {
  const recMap = new Map<string, RawRecord>()
  const metaMap = new Map<string, BenchRecord>()
  const dlDir = join(rootDir, "downloads")
  const failedOnce = new Set<string>()
  const filePaths = new Map<string, string>()

  for (const r of c.input.records ?? []) {
    metaMap.set(r.id, r)
    const frontend = r.source === "frontend"
    const base = {
      ref: { id: r.id },
      source: r.source ?? "qq",
      account_id: frontend ? "local" : "hnu-acc-1",
      conversation_id: r.conversation_id ?? (frontend ? "global-input" : "campus-group-1"),
      message_id: `msg-${r.id}`,
      ...(r.sender_is_confirmed_user !== undefined ? { sender_is_confirmed_user: r.sender_is_confirmed_user } : {}),
      sender_id: r.sender_id ?? (frontend ? "user" : "student-1"),
      sent_at: r.sent_at ?? "2026-11-26T10:00:00+08:00",
      reply_to_message_id: null,
      content: r.content,
    }
    recMap.set(r.id, r.type === "file"
      ? { ...base, type: "file", download_state: r.download_state ?? "NOT_DOWNLOADED" }
      : { ...base, type: "text" })
    if (r.type === "file" && r.file_content !== undefined) {
      await mkdir(dlDir, { recursive: true })
      const p = join(dlDir, `${r.id}-${r.content}`)
      await writeFile(p, r.file_content, "utf8")
      filePaths.set(r.id, p)
    }
  }

  const pkgs = c.input.packages ?? {}
  return {
    async readPackage(packageId) {
      const ids = pkgs[packageId]
      if (!ids) return { code: "REF_NOT_FOUND" }
      const records: RawRecord[] = []
      const missing: { id: string }[] = []
      for (const id of ids) {
        const hit = recMap.get(id)
        if (hit) records.push(hit); else missing.push({ id })
      }
      return { code: "OK", records, missing_refs: missing }
    },
    async readRawInBatch(rawIds) {
      const records: RawRecord[] = []
      const missing: { id: string }[] = []
      for (const id of rawIds) {
        const hit = recMap.get(id)
        if (hit) records.push(hit); else missing.push({ id })
      }
      return { code: "OK", records, missing_refs: missing }
    },
    async download(rawId) {
      const meta = metaMap.get(rawId)
      if (!meta) return { code: "REF_NOT_FOUND" }
      if (meta.type !== "file") return { code: "INVALID_INPUT" }
      if ((meta.download_state ?? "NOT_DOWNLOADED") === "UNAVAILABLE") return { code: "CONFLICT" }
      if (meta.download_error) return { code: meta.download_error }
      if (meta.download_fail_once && !failedOnce.has(rawId)) {
        failedOnce.add(rawId)
        return { code: meta.download_fail_once }
      }
      if (filePaths.has(rawId)) return filePaths.get(rawId)!
      await mkdir(dlDir, { recursive: true })
      const p = join(dlDir, `${rawId}-${meta.content}`)
      await writeFile(p, `placeholder for ${meta.content}\n`, "utf8")
      filePaths.set(rawId, p)
      return p
    },
  }
}

// —— 可控确定性 FakeLoop（用于离线核心与时机冲突场景） ——
export class FakeLoop implements LoopPort {
  deliveries: Delivery[] = []
  sessions = new Set<string>()
  cancelled: string[] = []
  resumes = 0
  private drafts = new Map<string, Fusion>()
  private script: Record<string, Turn[]>
  private seen: Record<string, number> = {}
  private live = new Map<string, AbortController>()
  constructor(script: Record<string, Turn[]> = {}) { this.script = script }

  exists = async (sessionId: string): Promise<boolean> => this.sessions.has(sessionId)
  create = async (spec: AgentSpec): Promise<Agent> => { this.sessions.add(spec.sessionId); return this.agent(spec) }
  resume = async (spec: AgentSpec): Promise<Agent> => { this.resumes++; return this.agent(spec) }
  cancelLive = (sessionId: string): boolean => {
    const c = this.live.get(sessionId)
    if (!c) return false
    this.cancelled.push(sessionId)
    c.abort()
    return true
  }

  private agent(spec: AgentSpec): Agent {
    const loop = this
    const queue: Delivery[] = []
    let running: Promise<RunEnd> | undefined
    let lastEnd: RunEnd = { ok: true, text: "" }

    const tool = (name: string, args: unknown) => {
      const t = spec.tools.find(x => x.name === name)
      if (!t) throw new Error(`tool ${name} 未注册到 ${spec.role}`)
      return t.execute(args)
    }

    const drain = async (): Promise<RunEnd> => {
      const ac = new AbortController()
      loop.live.set(spec.sessionId, ac)
      try {
        while (queue.length > 0) {
          const item = queue.shift()!
          const scriptKey = spec.role === "note" ? "note" : spec.sessionId
          const turns = loop.script[scriptKey] ?? loop.script[spec.role] ?? []
          const n = loop.seen[scriptKey] ?? 0
          loop.seen[scriptKey] = n + 1
          const turn = turns[n]
          const out = await runTurn(spec, item, turn, tool, loop.drafts, ac.signal)
          lastEnd = {
            ok: out?.ok ?? !ac.signal.aborted,
            text: out?.text ?? "",
            ...(out?.aborted !== undefined ? { aborted: out.aborted } : ac.signal.aborted ? { aborted: true } : {}),
            ...(out?.error ? { error: out.error } : {}),
          }
          if (ac.signal.aborted || !lastEnd.ok) break
        }
        return lastEnd
      } finally {
        if (loop.live.get(spec.sessionId) === ac) loop.live.delete(spec.sessionId)
      }
    }

    return {
      async send(requestId, text, mode) {
        const delivery = { sessionId: spec.sessionId, requestId, text, mode, parts: turnParts(spec, text) }
        loop.deliveries.push(delivery)
        queue.push(delivery)
        if (!running) running = drain().finally(() => { running = undefined })
      },
      cancel() { loop.cancelLive(spec.sessionId) },
      async idle(): Promise<RunEnd> {
        while (running) await running
        return lastEnd
      },
      async dispose() {},
    }
  }
}

// —— 真实 DSH 栈启动器（Mock LLM 与真实 DeepSeek LLM 共用） ——
export type MockStep = (opts: GenerateOptions) => AsyncGenerator<StreamChunk>
class MockLlm extends LlmAdapter {
  private handler: MockStep
  constructor(handler: MockStep) { super(); this.handler = handler }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> { return this.handler(options) }
}

export async function* textReply(text: string): AsyncGenerator<StreamChunk> {
  yield { type: "block-start", index: 0, blockType: "text" }
  yield { type: "text-delta", index: 0, text }
  yield { type: "block-end", index: 0, block: { type: "text", text } }
  yield { type: "finish", reason: { kind: "stop" } }
}

export async function* toolReply(id: string, name: string, args: unknown): AsyncGenerator<StreamChunk> {
  const raw = JSON.stringify(args)
  yield { type: "block-start", index: 0, blockType: "tool-call" }
  yield { type: "tool-call-delta", index: 0, id: ToolCallId(id), name, argumentsDelta: raw }
  yield { type: "block-end", index: 0, block: { type: "tool-call", id: ToolCallId(id), name, arguments: raw } }
  yield { type: "finish", reason: { kind: "tool-calls" } }
}

export function createFakeWebServer() {
  const prefixes = new Map<string, (req: any, res: any) => Promise<void> | void>()
  return {
    register(r: { kind: string; path: string; handler: any }) {
      if (prefixes.has(r.path)) throw new Error(`duplicate route "${r.path}"`)
      prefixes.set(r.path, r.handler)
      return () => { prefixes.delete(r.path) }
    },
    async dispatch(method: string, url: string, body?: string, headers: Record<string, string> = {}) {
      const pathname = new URL(url, "http://localhost").pathname
      let best: { path: string; handler: any } | undefined
      for (const [p, h] of prefixes) {
        if (pathname !== p && !pathname.startsWith(`${p}/`)) continue
        if (!best || p.length > best.path.length) best = { path: p, handler: h }
      }
      if (!best) return { status: 404, body: "" }
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), { method, url, headers })
      let status = 200
      let out = ""
      const res = {
        writeHead(s: number) { status = s },
        end(chunk?: string) { if (chunk) out += chunk },
      }
      await best.handler(req, res)
      return { status, body: out }
    },
  }
}

export async function bootMockDsh(handler: MockStep) {
  const root = await mkdtemp(join(tmpdir(), "hnu-bench-dsh-"))
  const superdot = join(root, "superdot")
  await mkdir(superdot, { recursive: true })
  const ctx = new Context()
  await ctx.plugin(Jsonl, { root: join(superdot, "session-logs"), compression: "none" })
  await mountWorkerTools(ctx, superdot)
  ctx.llm.registerAdapter(["mock", "deepseek-official"], new MockLlm(handler))
  await ctx.plugin(AgentLoop, { agents: [] })
  return { root, superdot, ctx, dispose: () => ctx.fiber.dispose() }
}

// 写入静态用例声明的记忆、模板、附加文件与 Skills 到 superdot 目录。
export async function seedSuperdot(c: BenchCase, superdot: string): Promise<void> {
  if (c.input.rootMemory) await writeFile(join(superdot, "MEMORY.md"), c.input.rootMemory, "utf8")
  if (c.input.memory) {
    await mkdir(join(superdot, "memory"), { recursive: true })
    await writeFile(join(superdot, "memory", "MEMORY.md"), c.input.memory, "utf8")
  }
  if (c.input.templates) {
    await mkdir(join(superdot, "resources", "templates"), { recursive: true })
    for (const [k, v] of Object.entries(c.input.templates)) {
      await writeFile(join(superdot, "resources", "templates", k), v, "utf8")
    }
  }
  if (c.input.superdotFiles) {
    for (const [rel, content] of Object.entries(c.input.superdotFiles)) {
      const target = join(superdot, rel)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, "utf8")
    }
  }
  for (const s of c.input.skills ?? []) {
    await mkdir(join(superdot, "resources", "skills", s.name), { recursive: true })
    await writeFile(join(superdot, "resources", "skills", s.name, "SKILL.md"), `---\nname: ${s.name}\ndescription: ${s.description}\n---\n${s.content}\n`, "utf8")
  }
}

export async function bootLiveEnv(c: BenchCase, tracer: Tracer) {
  const { key, url, model } = loadApiKey()
  process.env.DEEPSEEK_API_KEY = key
  process.env.DEEPSEEK_BASE_URL = url

  const root = await mkdtemp(join(tmpdir(), "hnu-bench-live-"))
  const superdot = join(root, "superdot")
  await mkdir(superdot, { recursive: true })
  await seedSuperdot(c, superdot)

  const ctx = new Context()
  await ctx.plugin(Jsonl, { root: join(superdot, "session-logs"), compression: "none" })
  await mountWorkerTools(ctx, superdot)
  await ctx.plugin(DeepSeekApiKey, {})
  await ctx.plugin(AgentLoop, { agents: [] })

  const files = new Files(superdot)
  const store = traceStore(await buildDatasetStore(c, root), tracer)
  const loop = traceLoop(new DshAgentLoop(ctx, { provider: "deepseek-official", model }), tracer)
  const o = new Orchestrator({
    superdot,
    files, loop, store: new MessageTools(store),
  })
  const http = new Http(o)
  return {
    root, superdot, files, o, http, ctx,
    dispose: async () => { await o.stopPackages(); await o.stopConfirmedNotes(); await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) },
  }
}
