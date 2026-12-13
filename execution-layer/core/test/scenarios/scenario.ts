import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type GenerateOptions } from "@deepseek-ai/dsh-llm"
import { Files } from "../../src/files.ts"
import { Http } from "../../src/http.ts"
import { MessageTools } from "../../src/message-tools.ts"
import { Orchestrator } from "../../src/orchestrator.ts"
import type { MessageStore, Tool } from "../../src/ports.ts"
import type { RawBatch, Ticket } from "../../src/types.ts"
import { buildDatasetStore, FakeLoop, seedSuperdot, traceLoop, Tracer, traceStore, type Turn } from "../trace.ts"
import type { BenchCase, CaseResult, RunMode } from "../types.ts"

export const byName = (tools: Tool[], name: string): Tool => tools.find(t => t.name === name)!
export const currentResources = ({ messages }: GenerateOptions): string =>
  JSON.stringify(messages.filter(message => message.role === "user"
    && message.source.kind === "hnu-exec" && message.source.form === "context"))
const REF_KINDS = ["package", "message", "attachment", "artifact", "ticket", "node", "note", "operation", "session"]
export const refsOk = (tk: Ticket): boolean => tk.nodes.every(n => n.refs.every(r => REF_KINDS.includes(r.kind) && typeof r.id === "string"))
export const pkgKeys = (c: BenchCase): string[] => Object.keys(c.input.packages ?? {})
export const resultText = (tk: Ticket | undefined): string => (tk?.nodes.filter(n => n.kind === "result").map(n => n.text).join("\n")) ?? ""
export const lastResultText = (tk: Ticket | undefined): string => tk?.nodes.filter(n => n.kind === "result").at(-1)?.text ?? ""
export const matchPattern = (text: string, pat: string): boolean => new RegExp(pat).test(text)

export async function makeCoreEnv(
  c: BenchCase,
  tracer: Tracer,
  script: Record<string, Turn[]>,
  opts: { root?: string; dot?: string; store?: MessageStore; loadDiskPrompts?: boolean } = {},
) {
  const root = opts.root ?? await mkdtemp(join(tmpdir(), "hnu-bench-"))
  const dot = opts.dot ?? join(root, "superdot")
  await mkdir(dot, { recursive: true })
  if (!opts.dot) await seedSuperdot(c, dot)
  const files = new Files(dot)
  const rawLoop = new FakeLoop(script)
  const loop = traceLoop(rawLoop, tracer)
  const store = traceStore(opts.store ?? await buildDatasetStore(c, root), tracer)
  let tick = 0
  const o = new Orchestrator({
    superdot: dot,
    files, loop,
    store: new MessageTools(store),
    ...(opts.loadDiskPrompts ? {} : { prompts: { router: "R", worker: "W" } }),
    clock: () => `2026-11-26T10:30:${String(tick++).padStart(2, "0")}+08:00`,
  })
  return { root, dot, files, rawLoop, o, http: new Http(o) }
}

export const reviewTurn = (ticketId?: string): Turn => async ({ binding, tool }) => {
  const id = binding.package_id
  await tool("readPackage", { package_id: id })
  await tool("readCandidateTickets", {})
  await tool("recordNotification", {
    notification_id: `notice-${id}`, code: "ROUTE_REVIEW", content: "是否跟进这条消息？",
    occurred_at: "2026-11-26T14:01:00+08:00", package_ref: { id },
    options: [ticketId ? { value: `attach:${ticketId}`, label: "归入原单" } : { value: "create", label: "建单" },
      { value: "ignore", label: "忽略" }],
  })
}

export const createTurn = (ticketId: string, title = "测试工单", description = "任务简述。", requirement?: string): Turn =>
  async ({ binding, tool }) => {
    const pkg = await tool("readPackage", { package_id: binding.package_id }) as RawBatch
    const req = requirement ?? (pkg.code === "OK" ? pkg.records.map(r => r.content).join("\n") : "任务需求。")
    await tool("readCandidateTickets", {})
    await tool("createTicket", { package_id: binding.package_id, ticket_id: ticketId, title, description, requirement: req })
  }

export type Snapshot = NonNullable<CaseResult["snapshot"]>
export type ScenarioFn = (c: BenchCase, t: Tracer, mode: RunMode) => Promise<Snapshot | void>
export const snapOf = async (o: Orchestrator): Promise<Snapshot> => {
  await o.waitForPackageWork()
  await o.waitForConfirmedNotes()
  const tickets = await o.listTickets()
  const note_outcomes = (await Promise.all(tickets.flatMap(ticket =>
    ticket.nodes.filter(node => node.kind === "confirm").map(async node => {
      const outcome = await o.confirmedNoteStatus(ticket.ticket_id, node)
      return outcome && { ...outcome, ticket_id: ticket.ticket_id, confirm_node_id: node.node_id }
    })))).filter(outcome => outcome !== undefined)
  const notes = (await Promise.all(tickets.flatMap(ticket => ticket.note_refs.map(ref =>
    o.readCommittedNote({ note_id: ref.id }))))).flatMap(result => result.code === "OK" ? [result.note] : [])
  return { tickets, notifications: await o.listNotifications(), ...(note_outcomes.length ? { notes, note_outcomes } : {}) }
}
