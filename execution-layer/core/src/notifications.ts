// 通知服务：登记、查询、处理、回执投递。所有来源（router/worker/Dreamer/DataBase）共用。
import { isDeepStrictEqual } from "node:util"
import { Conflict, type Files } from "./files.ts"
import type {
  HandledNotification, NoticeItem, Notification, NotificationOutcome,
  NotificationReceipt, OriginReceiptAck,
} from "./io.ts"
import type { Ref, StoreError, Ticket } from "./types.ts"
import { ID, key } from "./ids.ts"
import { KeyedSerial } from "./serial.ts"
import { questionText, reviewNodes } from "./tickets.ts"
import { compareTimestamps } from "./message-tools.ts"
import { inputObject, isRef, nonBlank } from "./operation-input.ts"
import { validTimestamp } from "./validate.ts"

const blockCodes = new Set(["INPUT_NEEDED", "APPROVAL_REQUIRED", "APPROVAL_NEEDED", "BLOCKED"])

function validNotice(value: unknown, id: string): value is NoticeItem {
  return inputObject(value) && value.id === id && nonBlank(value.origin) && nonBlank(value.code) &&
    typeof value.content === "string" && validTimestamp(value.occurred_at) &&
    (value.state === "pending" || value.state === "handled") &&
    [value.ticket_id, value.session_id, value.node_id, value.answer, value.resolution].every(field =>
      field === undefined || typeof field === "string") &&
    (value.read === undefined || typeof value.read === "boolean") &&
    (value.package_ref === undefined || isRef(value.package_ref)) &&
    (value.options === undefined || Array.isArray(value.options) && value.options.every(option =>
      inputObject(option) && nonBlank(option.value) && typeof option.label === "string"))
}

const blockerKey = (item: NoticeItem): string | undefined =>
  item.origin === "worker" && item.ticket_id && item.node_id && blockCodes.has(item.code)
    ? key(item.ticket_id, item.node_id) : undefined

const sameQuestion = (a: NoticeItem, b: NoticeItem): boolean =>
  a.code === b.code && questionText(a.content) === questionText(b.content) && isDeepStrictEqual(a.options, b.options)

function existingQuestion(related: NoticeItem[], item: NoticeItem): NoticeItem | undefined {
  const answered = related.filter(other => other.state === "handled")
  return answered.find(other => sameQuestion(other, item)) ??
    related.find(other => other.state === "pending" && !answered.some(answer => sameQuestion(answer, other)))
}

function bindNotices(ticket: Ticket, items: NoticeItem[]): NoticeItem[] {
  const { resolutions } = reviewNodes(ticket.nodes)
  const resultNodes = ticket.nodes.filter(node => node.kind === "result")
  const recorded = new Set<string>()
  const byId = new Map(ticket.nodes.map(node => [node.node_id, node]))
  const output = items.map(item => {
    const result = item.code === "RESULT_READY"
    let node = item.node_id ? byId.get(item.node_id) : undefined
    if (result && !item.node_id) {
      // 旧版成果提醒缺少节点引用。按发布时刻回看，不能把旧提醒绑到后来交付的版本。
      const at = Date.parse(item.occurred_at)
      node = resultNodes.filter(n => Date.parse(n.created_at) <= at).at(-1)
    }
    if (!node || !(result && node.kind === "result" || blockCodes.has(item.code) && node.kind === "blocked")) return item
    const resolution = resolutions.get(node.node_id)
    if (!result) return resolution ? { ...item, state: "handled" as const, resolution } : item
    recorded.add(node.node_id)
    return { ...item, node_id: node.node_id, read: item.read === true || item.state === "handled",
      state: resolution ? "handled" as const : "pending" as const, ...(resolution ? { resolution } : {}) }
  })
  for (const node of resultNodes) {
    if (recorded.has(node.node_id)) continue
    const resolution = resolutions.get(node.node_id)
    output.push({ id: "review-" + key(ticket.ticket_id, node.node_id), origin: "worker", code: "RESULT_READY",
      occurred_at: node.created_at, content: node.summary ?? node.text, ticket_id: ticket.ticket_id, node_id: node.node_id,
      state: resolution ? "handled" : "pending", read: false, ...(resolution ? { resolution } : {}) })
  }
  return output
}

// 按 origin 投递处理回执。执行宿主为自己的 router/worker 注册，外部来源各自注册。
export type ReceiptReceiver = (outcome: NotificationOutcome, receivedAt: string) => Promise<OriginReceiptAck>
// 能在业务记录中原子保存答复的来源，用同一条记录完成判重和回执。
type Receiver = ReceiptReceiver | {
  saveAnswer: (outcome: NotificationOutcome, receivedAt: string) => Promise<OriginReceiptAck>
  readAnswer: (id: string) => Promise<string | undefined>
}

const answerRequired = (n: NoticeItem): boolean =>
  !!n.options?.length || ["INPUT_NEEDED", "APPROVAL_REQUIRED", "APPROVAL_NEEDED", "ROUTE_REVIEW"].includes(n.code)

type NoticeCommit = NotificationReceipt | StoreError<"CONFLICT" | "STORE_UNAVAILABLE">

export class Notifications {
  private files: Files
  private receivers: Map<string, Receiver>
  private clock: () => string
  constructor(files: Files, receivers: Record<string, ReceiptReceiver> = {}, clock = () => new Date().toISOString()) {
    this.files = files
    this.receivers = new Map(Object.entries(receivers))
    this.clock = clock
  }
  register(origin: string, receiver: Receiver): void { this.receivers.set(origin, receiver) }

  // host-tool：来源用自分配的 notification_id 发布。首次 pending，同内容重放 REPLAYED，异内容 CONFLICT。
  async record(notification: Notification, prepare?: (notice: Notification) => Promise<NoticeCommit>): Promise<NoticeCommit | StoreError<"INVALID_INPUT">> {
    const { notification_id, ...notice } = notification
    if (notice.ticket_id && !ID.test(notice.ticket_id)) return { code: "INVALID_INPUT" }
    if (notice.origin === "execution" || !this.receivers.has(notice.origin)) return { code: "INVALID_INPUT" }
    const item: NoticeItem = { ...notice, id: notification_id, state: "pending" }
    if (!validNotice(item, notification_id)) return { code: "INVALID_INPUT" }
    const blocker = blockerKey(item)
    const save = async (): Promise<NoticeCommit> => {
      const existing = await this.get(item.id)
      if (existing) {
        const { answer, read, resolution, ...registered } = existing
        if (JSON.stringify({ ...registered, state: "pending" }) !== JSON.stringify(item)) return { code: "CONFLICT" }
      }
      if (!existing && blocker) {
        const related = (await this.savedNotices()).filter(other => blockerKey(other) === blocker)
        if (existingQuestion(await Promise.all(related.map(other => this.withSavedAnswer(other))), item))
          return { code: "REPLAYED" }
      }
      if (prepare) {
        const ack = await prepare(notification)
        if (ack.code !== "OK" && ack.code !== "REPLAYED") return ack
      }
      if (existing) return { code: "REPLAYED" }
      const saved = await this.files.saveRecord("notice", notification_id, item)
      return { code: saved.state === "fresh" ? "OK" : saved.state === "replay" ? "REPLAYED" : "CONFLICT" }
    }
    return this.handles.run(notification_id, () => blocker ? this.blockers.run(blocker, save) : save())
  }

  async list(state?: "pending" | "handled"): Promise<NoticeItem[]> {
    const all = await this.projectNotices()
    const results = new Map<string, NoticeItem>()
    const questions = Map.groupBy(all.filter(item => blockerKey(item) !== undefined), blockerKey)
    return all.filter(item => {
      if (state && item.state !== state) return false
      const related = questions.get(blockerKey(item))
      if (item.state === "pending" && related) return existingQuestion(related, item)?.id === item.id
      if (item.code !== "RESULT_READY" || !item.ticket_id || !item.node_id) return true
      const target = key(item.ticket_id, item.node_id)
      const first = results.get(target)
      if (!first) { results.set(target, item); return true }
      if (item.read) first.read = true
      return false
    })
  }

  private savedNotices() { return this.files.listRecords("notice", validNotice) }

  private async projectNotices(readAnswers = true): Promise<NoticeItem[]> {
    const all = await this.savedNotices()
    const grouped = new Map<string, NoticeItem[]>()
    for (const saved of all) {
      let item: NoticeItem
      try { item = readAnswers ? await this.withSavedAnswer(saved) : saved }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        console.warn("通知答复无法读取", saved.id)
        item = saved
      }
      const id = item.ticket_id ?? ""
      const group = grouped.get(id) ?? []
      group.push(item)
      grouped.set(id, group)
    }
    const items: NoticeItem[] = []
    for await (const ticket of this.files.readableTickets()) {
      const id = ticket.ticket_id
      const bound = bindNotices(ticket, grouped.get(id) ?? [])
      for (const item of bound) {
        if (item.code === "RESULT_READY" && item.node_id && !item.read) {
          try { item.read = (await this.files.getRecord<{ read?: boolean }>("result-read", key(id, item.node_id)))?.read === true }
          catch (error) {
            if (!(error instanceof SyntaxError)) throw error
            console.warn("成果已读记录无法读取", item.node_id)
          }
        }
        items.push(item)
      }
      grouped.delete(id)
    }
    for (const group of grouped.values()) items.push(...group)
    return items.sort((a, b) => compareTimestamps(a.occurred_at, b.occurred_at))
  }

  async get(id: string): Promise<NoticeItem | undefined> {
    const item = await this.files.getRecord("notice", id)
    return validNotice(item, id) ? this.withSavedAnswer(item) : undefined
  }

  async pendingReviews() {
    const reviews = (await this.savedNotices()).filter(n => n.origin === "router" && n.code === "ROUTE_REVIEW" && n.state === "pending" && n.package_ref)
    const items = await Promise.all(reviews.map(n => this.withSavedAnswer(n)))
    return items.filter(n => n.state === "pending").map(n => ({ notification_id: n.id, content: n.content,
      package_refs: n.package_refs ?? [n.package_ref!], options: n.options }))
  }

  extendReview(id: string, refs: Ref[]) {
    return this.handles.run(id, async () => {
      const notice = await this.get(id)
      if (notice?.origin !== "router" || notice.code !== "ROUTE_REVIEW" || !notice.package_ref) return false
      const group = notice.package_refs ?? [notice.package_ref]
      if (refs.every(ref => group.some(saved => saved.id === ref.id))) return true
      if (notice.state !== "pending" || await this.files.getRecord("notice-answer", id)) return false
      await this.files.putRecord("notice", id, { ...notice, package_refs: [...group, ...refs] })
      return true
    })
  }

  private async withSavedAnswer(item: NoticeItem): Promise<NoticeItem> {
    if (item.state !== "pending") return item
    const receiver = this.receivers.get(item.origin)
    if (typeof receiver === "object") {
      const answer = await receiver.readAnswer(item.id)
      return answer === undefined ? item : { ...item, state: "handled", answer }
    }
    if (!await this.files.getRecord("notice-delivered", item.id)) return item
    const outcome = await this.files.getRecord<NotificationOutcome>("notice-answer", item.id)
    return outcome ? { ...item, state: "handled", ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}) } : item
  }

  // 前端处理一条通知：校验答复，原子置 handled 并投递回执。重复同答复 REPLAYED，异答复 CONFLICT。
  async handle(id: string, answer?: string): Promise<HandledNotification | StoreError<"REF_NOT_FOUND" | "INVALID_INPUT" | "CONFLICT">> {
    const receivedAt = this.clock()
    return this.handles.run(id, async () => {
      const saved = await this.files.getRecord("notice", id).catch(error => {
        if (!(error instanceof SyntaxError)) throw error
      })
      const blocker = validNotice(saved, id) ? blockerKey(saved) : undefined
      const handle = () => this.handleOnce(id, answer, receivedAt)
      return blocker ? this.blockers.run(blocker, handle) : handle()
    })
  }

  private handles = new KeyedSerial()
  private blockers = new KeyedSerial()

  private async handleOnce(id: string, answer: string | undefined, receivedAt: string): Promise<HandledNotification | StoreError<"REF_NOT_FOUND" | "INVALID_INPUT" | "CONFLICT">> {
    const items = await this.projectNotices(false)
    const selected = items.find(notice => notice.id === id)
    if (!selected) return { code: "REF_NOT_FOUND" }
    const blocker = blockerKey(selected)
    const related = blocker ? items.filter(other => blockerKey(other) === blocker) : []
    if (selected.resolution) {
      const duplicates = blocker ? related.filter(other => sameQuestion(other, selected)) : [selected]
      for (const { id: candidateId } of duplicates) {
        const saved = await this.get(candidateId)
        const recorded = saved?.answer ?? (await this.files.getRecord<NotificationOutcome>("notice-answer", candidateId))?.answer
        if (recorded !== undefined)
          return recorded === answer ? { code: "REPLAYED", id, state: "handled" } : { code: "CONFLICT" }
      }
      return { code: "CONFLICT" }
    }
    let item = selected
    if (item.state === "pending" && blocker) {
      const current = existingQuestion(await Promise.all(related.map(other => this.withSavedAnswer(other))), item)
      if (current && current.id !== id) {
        if (!sameQuestion(current, item)) return { code: "CONFLICT" }
        item = current
      }
    }
    if (item.code === "RESULT_READY" && item.ticket_id && item.node_id && item.read !== undefined) {
      if (answer !== undefined) return { code: "INVALID_INPUT" }
      await this.files.putRecord("result-read", key(item.ticket_id, item.node_id), { read: true })
      return { code: item.read ? "REPLAYED" : "OK", id, state: "pending", read: true }
    }
    if (item.options?.length ? !item.options.some(o => o.value === answer) : answerRequired(item) ? typeof answer !== "string" || !answer.trim() : answer !== undefined)
      return { code: "INVALID_INPUT" }
    if (item.state === "handled") {
      if (item.answer === answer) return { code: "REPLAYED", id, state: "handled" }
      return { code: "CONFLICT" }
    }
    // 记住所选答复；来源没收妥时，通知仍可用相同答复重试。
    const outcome: NotificationOutcome = { notification_id: item.id, state: "handled", ...(answer !== undefined ? { answer } : {}) }
    const receiver = this.receivers.get(item.origin)
    let code: "OK" | "REPLAYED" = "OK"
    let accepted: true | undefined
    if (receiver && typeof receiver !== "function") {
      try { code = (await receiver.saveAnswer(outcome, receivedAt)).code }
      catch (error) {
        if (error instanceof Conflict) return { code: "CONFLICT" }
        throw error
      }
    } else {
      const saved = await this.files.saveRecord("notice-answer", item.id, outcome)
      if (saved.state === "conflict") return { code: "CONFLICT" }
      if (await this.files.getRecord("notice-delivered", item.id)) code = "REPLAYED"
      else {
        if (!receiver) throw new Error("notification receiver unavailable")
        accepted = (await receiver(outcome, receivedAt)).accepted
        await this.files.putRecord("notice-delivered", item.id, { delivered: true })
      }
    }
    await this.files.putRecord("notice", item.id, { ...item, state: "handled", ...(answer !== undefined ? { answer } : {}) })
    return { code, id, state: "handled", ...(accepted ? { accepted } : {}) }
  }

}
