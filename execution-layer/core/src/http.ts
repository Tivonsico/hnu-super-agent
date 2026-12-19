// 对外 HTTP 接口。与框架无关：返回 {status, body}，由适配层挂到 DSH webServer。
import { ID } from "./ids.ts"
import type { MemoryEntryRef } from "../../../storage-layer/src/memory-types.ts"
import { inputObject, isRef, nonBlank } from "./operation-input.ts"
import type { Orchestrator } from "./orchestrator.ts"

export type Reply = { status: number; body: unknown }
const errStatus = { INVALID_INPUT: 400, MEMORY_TOO_LARGE: 400, REF_NOT_FOUND: 404, TICKET_HIDDEN: 404, CONFLICT: 409, AUTHORIZATION_REQUIRED: 403, STORE_UNAVAILABLE: 503 }
const isErr = (v: unknown): v is { code: keyof typeof errStatus } => !!v && typeof v === "object" && "code" in v && Object.hasOwn(errStatus, String(v.code))
const invalid = (): Reply => err({ code: "INVALID_INPUT" })

type Page = { offset: number; limit: number }
async function pageOf<T>(source: AsyncIterable<T> | T[], page: Page) {
  const items: T[] = []
  let offset = 0
  for await (const item of source) {
    if (offset++ < page.offset) continue
    if (items.length === page.limit) return { items, next_offset: page.offset + page.limit }
    items.push(item)
  }
  return { items, next_offset: null }
}

export class Http {
  private orchestrator: Orchestrator
  constructor(orchestrator: Orchestrator) { this.orchestrator = orchestrator }

  // POST /api/router/notify
  async notify(body: unknown): Promise<Reply> {
    if (inputObject(body, ["batch_id", "package_refs"]) && nonBlank(body.batch_id) &&
        Array.isArray(body.package_refs) && body.package_refs.length && body.package_refs.every(isRef) &&
        new Set(body.package_refs.map(ref => ref.id)).size === body.package_refs.length) {
      const r = await this.orchestrator.notifyBatch({ batch_id: body.batch_id, package_refs: body.package_refs })
      return isErr(r) ? err(r) : { status: 200, body: r }
    }
    if (!inputObject(body, ["package_ref"]) || !isRef(body.package_ref)) return invalid()
    const r = await this.orchestrator.notify(body.package_ref)
    return isErr(r) ? err(r) : { status: 200, body: r }
  }

  async packageStatus(body: unknown): Promise<Reply> {
    if (!inputObject(body, ["ids"]) || !Array.isArray(body.ids) || body.ids.length > 100 ||
        !body.ids.every(id => nonBlank(id) && id.length <= 256)) return invalid()
    return { status: 200, body: { code: "OK", states: await this.orchestrator.packageStatus(body.ids) } }
  }

  // POST /api/tickets/actions —— SteerRequest 或 ConfirmRequest 共用入口
  async actions(body: unknown): Promise<Reply> {
    if (inputObject(body) && body.operation === "confirm") {
      const r = await this.orchestrator.confirm(body)
      return isErr(r) ? err(r) : { status: 200, body: r }
    }
    const r = await this.orchestrator.action(body)
    if (isErr(r)) return err(r)
    return { status: r.code === "ACCEPTED" ? 202 : 200, body: r }
  }

  // GET /api/tickets/{id}
  async ticket(id: string): Promise<Reply> {
    if (!ID.test(id)) return invalid()
    try {
      const ticket = await this.orchestrator.getTicket(id)
      return ticket ? { status: 200, body: { code: "OK", ticket } } : err({ code: "REF_NOT_FOUND" })
    } catch {
      return err({ code: "STORE_UNAVAILABLE" })
    }
  }

  // GET /api/tickets
  async tickets(page?: Page): Promise<Reply> {
    const result = page ? await pageOf(this.orchestrator.readableTickets(), page) : { items: await this.orchestrator.listTickets() }
    return { status: 200, body: { code: "OK", ...result, items: result.items.map(ticket => ({ ticket })) } }
  }

  // GET /api/memory
  async memory(): Promise<Reply> {
    return { status: 200, body: { code: "OK", ...await this.orchestrator.memory.readGlobalMemory() } }
  }

  // POST /api/memory
  async saveMemory(body: unknown): Promise<Reply> {
    if (!inputObject(body)) return invalid()
    if (Object.hasOwn(body, "action")) {
      const { entry_id } = body
      if (typeof entry_id !== "string" || !ID.test(entry_id) ||
          !inputObject(body, ["entry_id", "action", "operation_id", "expected_text"])) return invalid()
      return this.setExceptionState({ scope: "global", entry_id }, body)
    }
    const { expected_markdown, markdown } = body
    if (!inputObject(body, ["expected_markdown", "markdown"]) ||
        typeof expected_markdown !== "string" || typeof markdown !== "string") return invalid()
    const result = await this.orchestrator.saveUserMemory(expected_markdown, markdown)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  // GET /api/memory/entries
  async memoryEntries(): Promise<Reply> {
    const entries = await this.orchestrator.memory.listEntries({ scope: "global" })
    const items = entries.filter(entry => entry.active)
    const inactive_exceptions = entries.filter(entry => !entry.active && entry.exception)
    return { status: 200, body: { code: "OK", items, inactive_exceptions } }
  }

  async memorySettings(): Promise<Reply> {
    return { status: 200, body: { code: "OK", policy: await this.orchestrator.memorySettings.read() } }
  }

  async saveMemorySettings(body: unknown): Promise<Reply> {
    const result = await this.orchestrator.memorySettings.save(body)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  // GET /api/memory/abilities[/{ability_id}]
  async abilities(abilityId?: string): Promise<Reply> {
    if (abilityId === undefined) {
      const items = await this.orchestrator.memory.listAbilities()
      return { status: 200, body: { code: "OK", items } }
    }
    if (!ID.test(abilityId)) return err({ code: "INVALID_INPUT" })
    const entries = (await this.orchestrator.memory.listEntries({ scope: "ability", ability_id: abilityId })).filter(entry => entry.scope === "ability")
    if (!entries.length) return err({ code: "REF_NOT_FOUND" })
    return { status: 200, body: { code: "OK", ability_id: abilityId, title: entries[0].ability_title ?? abilityId, entries } }
  }

  // POST /api/memory/abilities/{ability_id}/entries/{entry_id}
  async correctAbilityEntry(abilityId: string, entryId: string, body: unknown): Promise<Reply> {
    if (!ID.test(abilityId) || !ID.test(entryId) || !inputObject(body)) return invalid()
    if (Object.hasOwn(body, "action")) {
      if (!inputObject(body, ["action", "operation_id", "expected_text"])) return invalid()
      return this.setExceptionState({ scope: "ability", ability_id: abilityId, entry_id: entryId }, body)
    }
    const { expected_text, text } = body
    if (!inputObject(body, ["expected_text", "text"]) ||
        typeof expected_text !== "string" || typeof text !== "string") return invalid()
    const result = await this.orchestrator.memory.correctAbilityEntry(abilityId, entryId, expected_text, text)
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  private async setExceptionState(ref: MemoryEntryRef, { action, operation_id, expected_text }: Record<string, unknown>): Promise<Reply> {
    if ((action !== "deactivate" && action !== "reactivate") || typeof operation_id !== "string" || !operation_id.trim() ||
        typeof expected_text !== "string") return err({ code: "INVALID_INPUT" })
    const result = await this.orchestrator.memory.setExceptionState(ref, { action, operation_id, expected_text })
    return isErr(result) ? err(result) : { status: 200, body: result }
  }

  // GET /api/memory/notes/{note_id}
  async note(id: string): Promise<Reply> {
    const r = await this.orchestrator.readCommittedNote({ note_id: id })
    return isErr(r) ? err(r) : { status: 200, body: r }
  }

  // GET /api/notifications?state=
  async notifications(state?: string, page?: Page): Promise<Reply> {
    if (state !== undefined && state !== "pending" && state !== "handled") return invalid()
    const notices = await this.orchestrator.listNotifications(state)
    const result = page ? await pageOf(notices, page) : { items: notices }
    const items = await Promise.all(result.items.map(async notice => {
      if (notice.origin !== "Dreamer" || notice.code !== "MEMORY_REVIEW") return notice
      const review = await this.orchestrator.memory.readMemoryReview({ notification_id: notice.id })
      if (review.code === "STORE_UNAVAILABLE") console.warn("记忆整理记录无法读取", notice.id)
      if (review.code !== "OK") return notice
      const failure = review.last_failure ? { last_failure: review.last_failure } : {}
      return { ...notice, memory_review: { state: review.state, result: review.result, ...failure } }
    }))
    return { status: 200, body: { code: "OK", ...result, items } }
  }

  // POST /api/notifications/{id}/handle
  async handle(id: string, body: unknown): Promise<Reply> {
    if (!nonBlank(id) || id === "." || id === ".." || /[/\\]/.test(id) || !inputObject(body, ["answer"])) return invalid()
    const { answer } = body
    if (Object.hasOwn(body, "answer") && !nonBlank(answer)) return invalid()
    const r = await this.orchestrator.handleNotification(id, typeof answer === "string" ? answer : undefined)
    if (isErr(r)) return err(r)
    const { accepted, ...receipt } = r
    return { status: accepted ? 202 : 200, body: receipt }
  }
}

const err = (r: { code: keyof typeof errStatus }): Reply => ({ status: errStatus[r.code], body: { code: r.code } })

// 把方法与路径映射到处理函数。路径段已解码。
export function route(http: Http, method: string, segments: string[], query: Record<string, string>, body: () => unknown): Promise<Reply> | undefined {
  const at = (i: number): string => segments[i] ?? ""
  if (method === "POST" && segments.length === 2 && at(0) === "router" && at(1) === "notify") return http.notify(body())
  if (method === "POST" && segments.length === 2 && at(0) === "router" && at(1) === "package-status") return http.packageStatus(body())
  if (method === "POST" && segments.length === 2 && at(0) === "tickets" && at(1) === "actions") return http.actions(body())
  if (method === "GET" && segments.length === 1 && (at(0) === "tickets" || at(0) === "notifications")) {
    let page: Page | undefined
    if (query.limit !== undefined || query.offset !== undefined) {
      const { limit, offset = "0" } = query
      if (!/^[1-9]\d*$/.test(limit) || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(limit) + Number(offset)))
        return Promise.resolve(invalid())
      page = { limit: Number(limit), offset: Number(offset) }
    }
    return at(0) === "tickets" ? http.tickets(page) : http.notifications(query.state, page)
  }
  if (method === "GET" && segments.length === 2 && at(0) === "tickets") return http.ticket(at(1))
  if (method === "GET" && segments.length === 1 && at(0) === "memory") return http.memory()
  if (method === "POST" && segments.length === 1 && at(0) === "memory") return http.saveMemory(body())
  if (segments.length === 2 && at(0) === "memory" && at(1) === "settings") {
    if (method === "GET") return http.memorySettings()
    if (method === "POST") return http.saveMemorySettings(body())
  }
  if (method === "GET" && segments.length === 2 && at(0) === "memory" && at(1) === "entries") return http.memoryEntries()
  if (method === "GET" && (segments.length === 2 || segments.length === 3) && at(0) === "memory" && at(1) === "abilities") return http.abilities(segments[2])
  if (method === "POST" && segments.length === 5 && at(0) === "memory" && at(1) === "abilities" && at(3) === "entries")
    return http.correctAbilityEntry(at(2), at(4), body())
  if (method === "GET" && segments.length === 3 && at(0) === "memory" && at(1) === "notes") return http.note(at(2))
  if (method === "POST" && segments.length === 3 && at(0) === "notifications" && at(2) === "handle") return http.handle(at(1), body())
  return undefined
}
