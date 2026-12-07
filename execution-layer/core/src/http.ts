import { parseMemoryPolicy } from "../../../storage-layer/src/memory-policy.ts"
// 对外 HTTP 接口。与框架无关：返回 {status, body}，由适配层挂到 DSH webServer。
import { ID } from "./files.ts"
import type { MemoryEntryRef } from "./memory-types.ts"
import type { Orchestrator } from "./orchestrator.ts"
import type { ConfirmRequest, NotifyRequest, SteerRequest } from "./io.ts"

export type Reply = { status: number; body: unknown }
const errStatus: Record<string, number> = { INVALID_INPUT: 400, MEMORY_TOO_LARGE: 400, REF_NOT_FOUND: 404, TICKET_HIDDEN: 404, CONFLICT: 409, AUTHORIZATION_REQUIRED: 403, STORE_UNAVAILABLE: 503 }
const isErr = (v: unknown): v is { code: string } => !!v && typeof v === "object" && "code" in v && (v as { code: string }).code in errStatus

export class Http {
  private o: Orchestrator
  constructor(o: Orchestrator) { this.o = o }

  // POST /api/router/notify
  async notify(body: NotifyRequest): Promise<Reply> {
    const r = await this.o.notify(body?.package_ref)
    return isErr(r) ? err(r) : { status: 200, body: r }
  }

  async packageStatus(body: unknown): Promise<Reply> {
    const ids = (body as { ids?: unknown } | null)?.ids
    if (!Array.isArray(ids) || ids.length > 100 ||
        !ids.every(id => typeof id === "string" && id.trim() && id.length <= 256))
      return err({ code: "INVALID_INPUT" })
    return { status: 200, body: { code: "OK", states: await this.o.packageStatus(ids) } }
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
    return { status: 200, body: { code: "OK", ...await this.o.memory.readGlobalMemory() } }
  }

  // POST /api/memory
  async saveMemory(body: unknown): Promise<Reply> {
    const input = (body ?? {}) as Record<string, unknown>
    const { entry_id, expected_markdown, markdown } = input
    if (Object.hasOwn(input, "action")) {
      if (typeof entry_id !== "string" || !ID.test(entry_id) || expected_markdown !== undefined || markdown !== undefined)
        return err({ code: "INVALID_INPUT" })
      return this.setExceptionState({ scope: "global", entry_id }, input)
    }
    if (typeof expected_markdown !== "string" || typeof markdown !== "string") return err({ code: "INVALID_INPUT" })
    const result = await this.o.saveUserMemory(expected_markdown, markdown)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  async memorySettings(body?: unknown): Promise<Reply> {
    if (body !== undefined) {
      const policy = parseMemoryPolicy(body)
      if (!policy) return err({ code: "INVALID_INPUT" })
      await this.o.memory.savePolicy(policy)
    }
    return { status: 200, body: { code: "OK", policy: await this.o.memory.policy() } }
  }

  // GET /api/memory/entries
  async memoryEntries(): Promise<Reply> {
    const entries = await this.o.memory.listEntries({ scope: "global" })
    const items = entries.filter(entry => entry.active)
    const inactive_exceptions = entries.filter(entry => !entry.active && entry.exception)
    return { status: 200, body: { code: "OK", items, inactive_exceptions } }
  }

  // GET /api/memory/abilities[/{ability_id}]
  async abilities(abilityId?: string): Promise<Reply> {
    if (abilityId === undefined) {
      const items = await this.o.memory.listAbilities()
      return { status: 200, body: { code: "OK", items } }
    }
    if (!ID.test(abilityId)) return err({ code: "INVALID_INPUT" })
    const entries = (await this.o.memory.listEntries({ scope: "ability", ability_id: abilityId })).filter(entry => entry.scope === "ability")
    if (!entries.length) return err({ code: "REF_NOT_FOUND" })
    return { status: 200, body: { code: "OK", ability_id: abilityId, title: entries[0].ability_title ?? abilityId, entries } }
  }

  // POST /api/memory/abilities/{ability_id}/entries/{entry_id}
  async correctAbilityEntry(abilityId: string, entryId: string, body: unknown): Promise<Reply> {
    const input = (body ?? {}) as Record<string, unknown>
    const { expected_text, text } = input
    if (Object.hasOwn(input, "action")) {
      if (!ID.test(abilityId) || !ID.test(entryId) || text !== undefined) return err({ code: "INVALID_INPUT" })
      return this.setExceptionState({ scope: "ability", ability_id: abilityId, entry_id: entryId }, input)
    }
    if (typeof expected_text !== "string" || typeof text !== "string") return err({ code: "INVALID_INPUT" })
    const result = await this.o.memory.correctAbilityEntry(abilityId, entryId, expected_text, text)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  private async setExceptionState(ref: MemoryEntryRef, { action, operation_id, expected_text }: Record<string, unknown>): Promise<Reply> {
    if ((action !== "deactivate" && action !== "reactivate") || typeof operation_id !== "string" || !operation_id.trim() ||
        typeof expected_text !== "string") return err({ code: "INVALID_INPUT" })
    const result = await this.o.memory.setExceptionState(ref, { action, operation_id, expected_text })
    return isErr(result) ? err(result) : { status: 200, body: result }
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
  if (method === "POST" && segments.length === 2 && at(0) === "router" && at(1) === "package-status") return http.packageStatus(body())
  if (method === "POST" && segments.length === 2 && at(0) === "tickets" && at(1) === "actions") return http.actions(body() as SteerRequest)
  if (method === "GET" && segments.length === 1 && at(0) === "tickets") return http.tickets()
  if (method === "GET" && segments.length === 2 && at(0) === "tickets") return http.ticket(at(1))
  if (method === "GET" && segments.length === 1 && at(0) === "memory") return http.memory()
  if (method === "POST" && segments.length === 1 && at(0) === "memory") return http.saveMemory(body())
  if (segments.length === 2 && at(0) === "memory" && at(1) === "settings") {
    if (method === "GET") return http.memorySettings()
    if (method === "POST") return http.memorySettings(body() ?? null)
  }
  if (method === "GET" && segments.length === 2 && at(0) === "memory" && at(1) === "entries") return http.memoryEntries()
  if (method === "GET" && (segments.length === 2 || segments.length === 3) && at(0) === "memory" && at(1) === "abilities") return http.abilities(segments[2])
  if (method === "POST" && segments.length === 5 && at(0) === "memory" && at(1) === "abilities" && at(3) === "entries")
    return http.correctAbilityEntry(at(2), at(4), body())
  if (method === "GET" && segments.length === 3 && at(0) === "memory" && at(1) === "notes") return http.note(at(2))
  if (method === "GET" && segments.length === 1 && at(0) === "notifications") return http.notifications(query.state as "pending" | "handled" | undefined)
  if (method === "POST" && segments.length === 3 && at(0) === "notifications" && at(2) === "handle") return http.handle(at(1), body() as { answer?: string })
  return undefined
}
