import { randomUUID } from "node:crypto"
import { Conflict, type Files } from "./files.ts"
import type { NoticeItem, NotificationOutcome, OriginReceiptAck } from "./io.ts"
import type { Notifications } from "./notifications.ts"
import type { StoreError } from "./types.ts"

type Review = {
  notification_id: string
  state: "pending" | "confirmed" | "deferred" | "completed"
  note_ids: string[]
  result: { reviewed_count: number; changed_entries: number } | null
  remind_after: string | null
}
type SavedReview = Review & { occurred_at: string }
type ReviewAnswer = { answer: "allow" | "later"; received_at: string; note_ids?: string[] }
const answerFor = (review: Review | undefined) =>
  !review || review.state === "pending" ? undefined : review.state === "deferred" ? "later" : "allow"
const hour = 60 * 60 * 1000
type RequestResult = { code: "OK" | "REPLAYED"; notification_id: string | null } |
  StoreError<"INVALID_INPUT" | "CONFLICT" | "STORE_UNAVAILABLE">

export class MemoryReviews {
  private files: Files
  private notices: Notifications
  private clock: () => string
  private updating: Promise<void> = Promise.resolve()
  private running = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(files: Files, notices: Notifications, clock: () => string) {
    this.files = files
    this.notices = notices
    this.clock = clock
    notices.register("Dreamer", {
      saveAnswer: (outcome, at) => this.receiveNotificationReceipt(outcome, at),
      readAnswer: async id => answerFor(await files.getRecord<SavedReview>("memory-review", id)),
    })
  }

  async start(): Promise<void> {
    this.running = true
    await this.check()
  }

  async stop(): Promise<void> {
    this.running = false
    clearTimeout(this.timer)
    await this.updating
  }

  async check(): Promise<void> {
    const result = await this.requestMemoryReview({ notification_id: "review-" + randomUUID() })
    if (result.code !== "OK" && result.code !== "REPLAYED") {
      console.warn("无法检查工单笔记整理邀请", result.code)
      this.wakeAt(Date.parse(this.clock()) + 5000)
    }
  }

  private wakeAt(at: number) {
    clearTimeout(this.timer)
    if (!this.running) return
    this.timer = setTimeout(() => { void this.check() }, Math.max(0, at - Date.parse(this.clock())))
    this.timer.unref()
  }

  async readMemoryReview({ notification_id }: { notification_id: string }) {
    try {
      const saved = await this.files.getRecord<SavedReview>("memory-review", notification_id)
      if (!saved) return { code: "REF_NOT_FOUND" } as const
      const { occurred_at, ...review } = saved
      return { code: "OK", ...review } as const
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  requestMemoryReview({ notification_id }: { notification_id: string }): Promise<RequestResult> {
    return this.serialize(async () => {
      try { return await this.request(notification_id) }
      catch { return { code: "STORE_UNAVAILABLE" } as const }
    })
  }

  receiveNotificationReceipt({ notification_id, state, answer }: NotificationOutcome, receivedAt = this.clock()): Promise<OriginReceiptAck> {
    return this.serialize(async () => {
      if (state !== "handled" || (answer !== "allow" && answer !== "later")) throw new Error("INVALID_INPUT")
      const first = await this.firstAnswer(notification_id, answer, receivedAt)
      const review = await this.files.getRecord<SavedReview>("memory-review", notification_id)
      if (!review) throw new Error("REF_NOT_FOUND")
      if (review.state !== "pending") {
        if (answer === answerFor(review)) return { code: "REPLAYED" }
        throw new Conflict("CONFLICT")
      }
      if (answer === "later") {
        const due = Date.parse(first.received_at) + 24 * hour
        await this.files.putRecord("memory-review", notification_id, { ...review, state: "deferred",
          remind_after: new Date(due).toISOString() })
        this.wakeAt(due)
        return { code: "OK" }
      }
      await this.files.putRecord("memory-review", notification_id, { ...review, state: "confirmed", note_ids: first.note_ids })
      return { code: "OK" }
    })
  }

  private async firstAnswer(id: string, answer: ReviewAnswer["answer"], received_at: string) {
    const saved = await this.files.getRecord<ReviewAnswer>("memory-answer", id)
    if (saved) {
      if (saved.answer !== answer) throw new Conflict("CONFLICT")
      if (saved.note_ids) return { ...saved, note_ids: saved.note_ids }
    } else {
      const invitation = await this.files.getRecord<NoticeItem>("notice", id)
      if (invitation?.origin !== "Dreamer" || invitation.code !== "MEMORY_REVIEW") throw new Error("REF_NOT_FOUND")
    }
    const first = saved ?? { answer, received_at }
    const decision = { ...first, note_ids: [] as string[] }
    if (answer === "allow") {
      try {
        const notes = await this.pendingNotes(await this.files.listRecords<SavedReview>("memory-review"))
        const at = Date.parse(first.received_at)
        decision.note_ids = notes.filter(n => Date.parse(n.committed_at) <= at).map(n => n.note_id)
      } catch (error) {
        // 清单尚不可读时保留首次选择和时间，供原答复重投。
        if (!saved) await this.files.putRecord("memory-answer", id, first)
        throw error
      }
    }
    // 首次可读的固定清单与答复一并提交，随后发布批次状态。
    await this.files.putRecord("memory-answer", id, decision)
    return decision
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.updating.then(action)
    this.updating = result.then(() => {}, () => {})
    return result
  }

  private async pendingNotes(reviews: SavedReview[]) {
    const notes = await this.files.listCommittedNotes()
    if (notes.code !== "OK") throw new Error(notes.code)
    const processed = new Set(reviews.filter(r => r.state === "completed").flatMap(r => r.note_ids))
    return notes.items.filter(note => !processed.has(note.note_id))
  }

  private async request(id: string): Promise<RequestResult> {
    const reviews = await this.files.listRecords<SavedReview>("memory-review")
    const active = reviews.find(r => r.state === "pending" || r.state === "confirmed")
    if (active?.state === "confirmed") return { code: "REPLAYED", notification_id: active.notification_id }
    let review = active
    if (!review) {
      const now = this.clock()
      const remindAfter = reviews.reduce((latest, r) =>
        r.remind_after ? Math.max(latest, Date.parse(r.remind_after)) : latest, 0)
      if (Date.parse(now) < remindAfter) {
        this.wakeAt(remindAfter)
        return { code: "OK", notification_id: null }
      }
      const notes = await this.pendingNotes(reviews)
      if (!notes.length) return { code: "OK", notification_id: null }
      const due = Date.parse(notes[0].committed_at) + 168 * hour
      if (notes.length < 10 && Date.parse(now) < due) {
        this.wakeAt(due)
        return { code: "OK", notification_id: null }
      }
      if (await this.notices.get(id)) return { code: "CONFLICT" }
      review = { notification_id: id, occurred_at: now, state: "pending", note_ids: [], result: null, remind_after: null }
      await this.files.putRecord("memory-review", id, review)
    }
    clearTimeout(this.timer)
    // 批次先落盘。两次写入之间中断时，沿用原 ID 和邀请时间补发通知。
    const receipt = await this.notices.record({ notification_id: review.notification_id, origin: "Dreamer",
      code: "MEMORY_REVIEW", occurred_at: review.occurred_at, content: "要整理这批工单笔记吗？",
      options: [{ value: "allow", label: "同意" }, { value: "later", label: "稍后" }] })
    if (receipt.code !== "OK" && receipt.code !== "REPLAYED") return { code: receipt.code }
    return { code: active ? "REPLAYED" : "OK", notification_id: review.notification_id }
  }
}
