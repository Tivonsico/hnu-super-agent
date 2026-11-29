// 对外 HTTP 接口。与框架无关：返回 {status, body}，由适配层挂到 DSH webServer。
import { ID } from "./files.ts"
import type { Orchestrator } from "./orchestrator.ts"
import type { ConfirmRequest, NotifyRequest, SteerRequest } from "./io.ts"

export type Reply = { status: number; body: unknown }
const errStatus: Record<string, number> = { INVALID_INPUT: 400, REF_NOT_FOUND: 404, TICKET_HIDDEN: 404, CONFLICT: 409, AUTHORIZATION_REQUIRED: 403, STORE_UNAVAILABLE: 503 }
const isErr = (v: unknown): v is { code: string } => !!v && typeof v === "object" && "code" in v && (v as { code: string }).code in errStatus

export class Http {
  private o: Orchestrator
  constructor(o: Orchestrator) { this.o = o }

  // POST /api/router/notify
  async notify(body: NotifyRequest): Promise<Reply> {
    const r = await this.o.notify(body?.package_ref)
    return isErr(r) ? err(r) : { status: 200, body: r }
  }

  // POST /api/tickets/actions —— SteerRequest 或 ConfirmRequest 共用入口
  async actions(body: SteerRequest | ConfirmRequest): Promise<Reply> {
    if (body?.operation === "confirm") {
      const r = await this.o.confirm(body)
      return isErr(r) ? err(r) : { status: 200, body: r }
    }
    const r = await this.o.action(body as SteerRequest)
    if (isErr(r)) return err(r)
    return { status: r.code === "ACCEPTED" ? 202 : 200, body: r }
  }

  // GET /api/tickets/{id}
  async ticket(id: string): Promise<Reply> {
    const t = await this.o.getTicket(id).catch(() => undefined)
    if (t === undefined) return { status: 404, body: { code: "REF_NOT_FOUND" } }
    return { status: 200, body: { code: "OK", ticket: t } }
  }

  // GET /api/tickets
  async tickets(): Promise<Reply> {
    return { status: 200, body: { code: "OK", items: (await this.o.listTickets()).map(ticket => ({ ticket })) } }
  }

  // GET /api/memory
  async memory(): Promise<Reply> {
    const { markdown } = await this.o.readUserMemory()
    return { status: 200, body: { code: "OK", markdown, exceptions: [] } }
  }

  // POST /api/memory
  async saveMemory(body: unknown): Promise<Reply> {
    const { expected_markdown, markdown } = (body ?? {}) as { expected_markdown?: unknown; markdown?: unknown }
    if (typeof expected_markdown !== "string" || typeof markdown !== "string") return err({ code: "INVALID_INPUT" })
    const result = await this.o.saveUserMemory(expected_markdown, markdown)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  // GET /api/memory/entries
  async memoryEntries(): Promise<Reply> {
    const items = (await this.o.memory.listEntries()).filter(entry => entry.scope === "global" && entry.active)
    return { status: 200, body: { code: "OK", items } }
  }

  // GET /api/memory/abilities[/{ability_id}]
  async abilities(abilityId?: string): Promise<Reply> {
    if (abilityId !== undefined && !ID.test(abilityId)) return err({ code: "INVALID_INPUT" })
    const abilities = (await this.o.memory.listEntries()).filter(entry => entry.scope === "ability")
    if (abilityId === undefined) {
      const titles = new Map(abilities.map(entry => [entry.ability_id, entry.ability_title ?? entry.ability_id]))
      const items = [...titles].map(([ability_id, title]) => ({ ability_id, title }))
      return { status: 200, body: { code: "OK", items } }
    }
    const entries = abilities.filter(entry => entry.ability_id === abilityId)
    if (!entries.length) return err({ code: "REF_NOT_FOUND" })
    return { status: 200, body: { code: "OK", ability_id: abilityId, title: entries[0].ability_title ?? abilityId, entries } }
  }

  // GET /api/memory/notes/{note_id}
  async note(id: string): Promise<Reply> {
    const r = await this.o.readCommittedNote({ note_id: id })
    return isErr(r) ? err(r) : { status: 200, body: r }
  }

  // GET /api/notifications?state=
  async notifications(state?: "pending" | "handled"): Promise<Reply> {
    const notices = await this.o.listNotifications(state)
    const items = await Promise.all(notices.map(async notice => {
      if (notice.origin !== "Dreamer" || notice.code !== "MEMORY_REVIEW") return notice
      const review = await this.o.memory.readMemoryReview({ notification_id: notice.id })
      if (review.code === "STORE_UNAVAILABLE") throw new Error(review.code)
      if (review.code !== "OK") return notice
      const failure = review.last_failure ? { last_failure: review.last_failure } : {}
      return { ...notice, memory_review: { state: review.state, result: review.result, ...failure } }
    }))
    return { status: 200, body: { code: "OK", items } }
  }

  // POST /api/notifications/{id}/handle
  async handle(id: string, body: { answer?: string }): Promise<Reply> {
    const r = await this.o.handleNotification(id, body?.answer)
    return isErr(r) ? err(r) : { status: 200, body: r }
  }
}

const err = (r: { code: string }): Reply => ({ status: errStatus[r.code] ?? 500, body: { code: r.code } })

// 把方法与路径映射到处理函数。路径段已解码。
export function route(http: Http, method: string, segments: string[], query: Record<string, string>, body: () => unknown): Promise<Reply> | undefined {
  const at = (i: number): string => segments[i] ?? ""
  if (method === "POST" && segments.length === 2 && at(0) === "router" && at(1) === "notify") return http.notify(body() as NotifyRequest)
  if (method === "POST" && segments.length === 2 && at(0) === "tickets" && at(1) === "actions") return http.actions(body() as SteerRequest)
  if (method === "GET" && segments.length === 1 && at(0) === "tickets") return http.tickets()
  if (method === "GET" && segments.length === 2 && at(0) === "tickets") return http.ticket(at(1))
  if (method === "GET" && segments.length === 1 && at(0) === "memory") return http.memory()
  if (method === "POST" && segments.length === 1 && at(0) === "memory") return http.saveMemory(body())
  if (method === "GET" && segments.length === 2 && at(0) === "memory" && at(1) === "entries") return http.memoryEntries()
  if (method === "GET" && (segments.length === 2 || segments.length === 3) && at(0) === "memory" && at(1) === "abilities") return http.abilities(segments[2])
  if (method === "GET" && segments.length === 3 && at(0) === "memory" && at(1) === "notes") return http.note(at(2))
  if (method === "GET" && segments.length === 1 && at(0) === "notifications") return http.notifications(query.state as "pending" | "handled" | undefined)
  if (method === "POST" && segments.length === 3 && at(0) === "notifications" && at(2) === "handle") return http.handle(at(1), body() as { answer?: string })
  return undefined
}
