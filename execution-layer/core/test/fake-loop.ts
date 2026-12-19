// 测试用 AgentLoop 假件：记录交付，按脚本调用工具并给出最终回复。
// 每个 session 的脚本按「收到第 n 次交付」触发一段动作。
import assert from "node:assert/strict"
import { newTicketId, routerSessionId } from "../src/ids.ts"
import type { RawBatch } from "../src/types.ts"
import { turnParts } from "../src/context.ts"
import type { Agent, AgentLoop, AgentSpec, RunEnd, Tool } from "../src/ports.ts"

export type Delivery = { sessionId: string; requestId: string; text: string; mode: "queue" | "steer"; parts: ReturnType<typeof turnParts> }
// 脚本：给定本轮绑定与工具表，执行工具并返回最终回复；ok=false 表示异常退出。
export type Fusion = { title: string; description: string; requirement?: string }
export type TurnContext = {
  binding: any
  tool: (name: string, args: unknown) => Promise<unknown>
  spec: AgentSpec
  signal: AbortSignal
  // 离线脚本的 Worker 文案，不是 Router 工具参数，也不注入交付消息。
  planFusion: (ticketId: string, content: Fusion) => void
}
export type Turn = (ctx: TurnContext) => Promise<Partial<RunEnd> | void>

export const packageIds = (binding: { package_refs: { id: string }[] }) => binding.package_refs.map(ref => ref.id)
export async function readBatch({ binding, tool }: TurnContext) {
  for (const package_id of packageIds(binding)) await tool("readPackage", { package_id })
  return await tool("readCandidateTickets", {}) as { ticket_id: string; pending?: boolean; latest_package_ref?: { id: string }; package_refs: { id: string }[] }[]
}

export const createTurn = (ticketId: string, title = "测试工单", description = "任务简述。", requirement?: string): Turn =>
  async ctx => {
    const package_ids = packageIds(ctx.binding)
    assert.equal(newTicketId(package_ids[0]), ticketId)
    await readBatch(ctx)
    ctx.planFusion(ticketId, { title, description, requirement })
    const result = await ctx.tool("createTicket", { package_ids }) as { code: string; remaining: string[] }
    assert.equal(result.code, "OK")
    assert.deepEqual(result.remaining, [])
  }

export const attachTurn = (ticket_id: string): Turn => async ctx => {
  const candidates = await readBatch(ctx)
  const target = candidates.find(candidate => candidate.ticket_id === ticket_id)
  if (target?.pending) {
    for (const ref of target.package_refs) await ctx.tool("readPackage", { package_id: ref.id })
  }
  const result = await ctx.tool("attachToTicket", { ticket_id, package_ids: packageIds(ctx.binding) }) as { code: string; remaining: string[] }
  assert.equal(result.code, "OK")
  assert.deepEqual(result.remaining, [])
}

export const reviewTurn = (ticketId?: string): Turn => async ctx => {
  await readBatch(ctx)
  const result = await ctx.tool("recordNotification", {
    package_ids: packageIds(ctx.binding), content: "是否跟进这条消息？",
    options: [ticketId ? { value: `attach:${ticketId}`, label: "归入原单" } : { value: "create", label: "建单" },
      { value: "ignore", label: "忽略" }],
  }) as { code: string; remaining: string[] }
  assert.equal(result.code, "OK")
  assert.deepEqual(result.remaining, [])
}

// 默认脚本只模拟 Worker 的前置步骤；故障、并发及参数边界测试可关闭它，手动调用真实工具。
async function fuseInput({ binding, tool }: TurnContext, draft?: Fusion) {
  const { input, ticket_id } = binding
  const ids = packageIds(input)
  assert.equal(input.package_ref.id, ids[0])
  const content: string[] = []
  for (const package_id of ids) {
    const batch = await tool("readPackage", { package_id }) as RawBatch
    assert.equal(batch.code, "OK")
    for (const record of batch.records) {
      if (record.package_role !== "history" && !batch.degraded_refs?.some(ref => ref.id === record.ref.id)) content.push(record.content)
    }
  }
  const requirement = draft?.requirement ?? (content.join("\n").trim() || "任务需求。")
  const first = input.input_node_id === `${ticket_id}/1`
  const result = await tool("fusePackages", first
    ? { title: draft?.title ?? "测试工单", description: draft?.description ?? "任务简述。", requirement }
    : { requirement }) as { code: string }
  assert.ok(["OK", "REPLAYED"].includes(result.code), `Worker 融合失败：${JSON.stringify(result)}`)
}

export class FakeLoop implements AgentLoop {
  deliveries: Delivery[] = []
  sessions = new Set<string>()
  cancelled: string[] = []
  private script: Record<string, Turn[]>
  private seen: Record<string, number> = {}
  private drafts = new Map<string, Fusion>()
  private autoFuse: boolean
  constructor(script: Record<string, Turn[]> = {}, { autoFuse = true } = {}) {
    this.script = script
    this.autoFuse = autoFuse
  }

  exists = async (sessionId: string): Promise<boolean> => this.sessions.has(sessionId)
  create = async (spec: AgentSpec): Promise<Agent> => { this.sessions.add(spec.sessionId); return this.agent(spec) }
  resume = async (spec: AgentSpec): Promise<Agent> => this.agent(spec)
  readRelayRefs = async () => []

  private agent(spec: AgentSpec): Agent {
    const loop = this
    let pending: Delivery | undefined
    const tool = (name: string, args: unknown) => {
      const t = spec.tools.find((x: Tool) => x.name === name)
      if (!t) throw new Error(`tool ${name} 未注册到 ${spec.role}`)
      return t.execute(args)
    }
    return {
      async send(requestId, text, mode) {
        pending = { sessionId: spec.sessionId, requestId, text, mode, parts: turnParts(spec, text) }
        loop.deliveries.push(pending)
      },
      cancel() { loop.cancelled.push(spec.sessionId) },
      async idle(): Promise<RunEnd> {
        const scriptKey = spec.role === "note" ? "note" : spec.sessionId
        const turns = loop.script[scriptKey] ?? loop.script[spec.role] ?? []
        const n = loop.seen[scriptKey] ?? 0
        loop.seen[scriptKey] = n + 1
        const turn = turns[n]
        if (!pending) throw new Error("未发送交付")
        const out = await runTurn(spec, pending, turn, tool, loop.drafts, new AbortController().signal, loop.autoFuse)
        return { ok: true, text: "", ...out }
      },
      async dispose() {},
    }
  }
}

// 单测和带取消能力的 benchmark 使用同一个协议适配，脚本本身只编写具体业务动作。
export async function runTurn(spec: AgentSpec, delivery: Delivery, turn: Turn | undefined,
  tool: TurnContext["tool"], drafts: Map<string, Fusion>, signal: AbortSignal, autoFuse = true) {
  const binding = JSON.parse(delivery.parts[0].text)
  const ctx: TurnContext = { binding, tool, spec, signal, planFusion: (id, draft) => { drafts.set(id, draft) } }
  if (spec.role === "router") {
    assert.equal(binding.kind, "package_batch")
    assert.equal(binding.session_id, routerSessionId(binding.superdot))
    assert.equal(spec.sessionId, binding.session_id)
    assert.equal(delivery.mode, "queue")
    assert.ok(binding.batch_id && binding.package_refs.length && Array.isArray(binding.pending_reviews))
  }
  if (spec.role === "worker" && binding?.input?.kind === "package" && autoFuse) {
    await fuseInput(ctx, drafts.get(binding.ticket_id))
    drafts.delete(binding.ticket_id)
  }
  return turn?.(ctx)
}
