import { DEFAULT_MEMORY_POLICY, parseMemoryPolicy, type MemoryPolicy } from "./memory-policy.ts"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Conflict, ID, type Files } from "../../execution-layer/exe-part/hnu-execution/src/files.ts"
import { MemoryEntries, memoryEntryKey, type MemoryEntrySelection } from "./memory-entries.ts"
import type { EvidenceSelection, MemoryEdit, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit } from "./memory-types.ts"
import type { NoteWithEvidence } from "./note-evidence.ts"
import type { NoticeItem, NotificationOutcome, OriginReceiptAck } from "../../execution-layer/exe-part/hnu-execution/src/io.ts"
import type { Notifications } from "../../execution-layer/exe-part/hnu-execution/src/notifications.ts"
import type { StoreError } from "../../execution-layer/exe-part/hnu-execution/src/types.ts"

type Review = {
  notification_id: string
  state: "pending" | "confirmed" | "deferred" | "completed"
  note_ids: string[]
  result: { reviewed_count: number; changed_entries: number } | null
  remind_after: string | null
}
type SavedReview = Review & { occurred_at: string; submission?: VerifiedMemoryEdit[] }
type ReviewAnswer = { answer: "allow" | "later"; received_at: string; note_ids?: string[] }
const answerFor = (review: Review | undefined) =>
  !review || review.state === "pending" ? undefined : review.state === "deferred" ? "later" : "allow"
const hour = 60 * 60 * 1000
type RequestResult = { code: "OK" | "REPLAYED"; notification_id: string | null } |
  StoreError<"INVALID_INPUT" | "CONFLICT" | "STORE_UNAVAILABLE">
type ReviewError = StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
type CompletedReview = {
  code: "OK" | "REPLAYED"; notification_id: string; state: "completed"; result: NonNullable<Review["result"]>
}
type ReadEvidence = (noteId: string) => Promise<NoteWithEvidence | StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">>
const submittedEdits = (submission: VerifiedMemoryEdit[]): MemoryEdit[] =>
  submission.map(({ sources, history_sources, ...edit }) => edit)
const evidenceRefs = (edit: MemoryEdit) => [...(edit.evidence ?? []), ...(edit.history ?? [])]
const usesImplicitEvidence = (edit: MemoryEdit) => "action" in edit && edit.evidence === undefined

export class MemoryReviews {
  private files: Files
  private entries: MemoryEntries
  private readEvidence: ReadEvidence
  private notices: Notifications
  private clock: () => string
  private updating: Promise<void> = Promise.resolve()
  private running = false
  private timer?: ReturnType<typeof setTimeout>
  private dreamer?: (id: string) => Promise<void>
  private reviewTask?: Promise<void>
  private reviewFailure?: { notification_id: string; code: "RETRYING" | "MEMORY_TOO_LARGE" }

  constructor(files: Files, notices: Notifications, clock: () => string, readEvidence: ReadEvidence) {
    this.files = files
    this.entries = new MemoryEntries(files)
    this.readEvidence = readEvidence
    this.notices = notices
    this.clock = clock
    notices.register("Dreamer", {
      saveAnswer: (outcome, at) => this.receiveNotificationReceipt(outcome, at),
      readAnswer: async id => answerFor(await files.getRecord<SavedReview>("memory-review", id)),
    })
  }

  async policy(): Promise<MemoryPolicy> {
    return parseMemoryPolicy(await this.files.getRecord("memory-settings", "preferences")) ?? DEFAULT_MEMORY_POLICY
  }

  async savePolicy(policy: MemoryPolicy): Promise<void> {
    await this.serialize(() => this.files.putRecord("memory-settings", "preferences", policy))
    if (this.running) await this.check()
  }

  async start(dreamer?: (id: string) => Promise<void>): Promise<void> {
    this.running = true
    this.dreamer = dreamer
    await this.check()
  }

  async stop(): Promise<void> {
    this.running = false
    clearTimeout(this.timer)
    await this.updating
    await this.reviewTask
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
    this.timer = setTimeout(() => { void this.check() }, Math.min(2_147_483_647, Math.max(0, at - Date.parse(this.clock()))))
    this.timer.unref()
  }

  async readMemoryReview({ notification_id }: { notification_id: string }) {
    if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" } as const
    try {
      const saved = await this.files.getRecord<SavedReview>("memory-review", notification_id)
      if (!saved) return { code: "REF_NOT_FOUND" } as const
      const { occurred_at, submission, ...review } = saved
      const failure = review.state === "confirmed" && this.reviewFailure?.notification_id === notification_id
        ? { last_failure: this.reviewFailure.code } : {}
      return { code: "OK", ...review, ...failure } as const
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  listEntries = (selection?: MemoryEntrySelection) => this.entries.list(selection)
  listAbilities = () => this.entries.listAbilities()
  readGlobalMemory = () => this.entries.readGlobalMemory()

  setExceptionState = (target: MemoryEntryRef, operation: MemoryStateOperation) =>
    this.entries.setExceptionState(target, operation, this.clock())

  async saveUserMemory(expected: string, markdown: string) {
    try {
      const reviews = await this.files.listRecords<SavedReview>("memory-review")
      const active = reviews.find(review => review.state === "confirmed" && review.submission)
      return await this.entries.saveUserMemory(expected, markdown, active?.notification_id)
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  correctAbilityEntry = (abilityId: string, entryId: string, expectedText: string, text: string) =>
    this.entries.correctAbilityEntry(abilityId, entryId, expectedText, text)

  async readReviewNote({ notification_id, note_id }: { notification_id: string; note_id: string }) {
    const review = await this.readMemoryReview({ notification_id })
    if (review.code !== "OK") return review
    if (review.state !== "confirmed") return { code: "CONFLICT" } as const
    if (!review.note_ids.includes(note_id)) return { code: "REF_NOT_FOUND" } as const
    return this.readEvidence(note_id)
  }

  finishMemoryReview({ notification_id, edits }: { notification_id: string; edits: unknown }): Promise<CompletedReview | ReviewError> {
    return this.serialize(async () => {
      if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" }
      try {
        const review = await this.files.getRecord<SavedReview>("memory-review", notification_id)
        if (!review) return { code: "REF_NOT_FOUND" }
        if (review.state === "completed" && review.result && review.submission && isDeepStrictEqual(edits, submittedEdits(review.submission)))
          return { code: "REPLAYED", notification_id, state: "completed", result: review.result }
        if (review.state !== "confirmed") return { code: "CONFLICT" }
        if (!Array.isArray(edits) || !edits.every(isEdit)) return { code: "INVALID_INPUT" }

        let submission = review.submission
        if (submission) {
          if (!isDeepStrictEqual(edits, submittedEdits(submission))) return { code: "CONFLICT" }
        } else {
          const verified = await this.verifyEdits(review.note_ids, edits)
          if (!Array.isArray(verified)) return verified
          submission = verified
          await this.files.putRecord("memory-review", notification_id, { ...review, submission })
        }
        const saved = await this.entries.applyReview(notification_id, submission)
        if (saved.code !== "OK") {
          if ("prepared" in saved && saved.prepared === false) {
            const { submission: _submission, ...confirmed } = review
            await this.files.putRecord("memory-review", notification_id, confirmed)
          }
          return { code: saved.code }
        }
        const result = { reviewed_count: review.note_ids.length, changed_entries: saved.changed_entries }
        await this.files.putRecord("memory-review", notification_id, { ...review, submission, result, state: "completed" })
        return { code: "OK", notification_id, state: "completed", result }
      } catch { return { code: "STORE_UNAVAILABLE" } }
    })
  }

  private async verifyEdits(noteIds: string[], edits: MemoryEdit[]): Promise<VerifiedMemoryEdit[] | ReviewError> {
    const allowed = new Set(noteIds)
    if (new Set(edits.map(memoryEntryKey)).size !== edits.length || edits.some(edit => {
      if (edit.note_ids.some(id => !allowed.has(id))) return true
      if (usesImplicitEvidence(edit)) return false
      const cited = new Set(evidenceRefs(edit).map(ref => ref.note_id))
      return edit.note_ids.some(id => !cited.has(id)) || [...cited].some(id => !edit.note_ids.includes(id))
    })) return { code: "INVALID_INPUT" }

    const selected = new Set(edits.flatMap(edit => edit.note_ids))
    const evidence = new Map<string, { sources: MemorySource[]; complete: boolean }>()
    for (const noteId of noteIds) {
      if (selected.has(noteId)) {
        const read = await this.readEvidence(noteId)
        if (read.code !== "OK") return { code: "STORE_UNAVAILABLE" }
        evidence.set(noteId, { sources: noteSources(read), complete: !read.missing_refs.length })
      } else if ((await this.files.readCommittedNote({ note_id: noteId })).code !== "OK") return { code: "STORE_UNAVAILABLE" }
    }
    const verified: VerifiedMemoryEdit[] = []
    for (const edit of edits) {
      const sources: MemorySource[] = []
      if (usesImplicitEvidence(edit)) {
        for (const id of edit.note_ids) {
          const note = evidence.get(id)
          if (!note?.complete || note.sources.length !== 1) return { code: "INVALID_INPUT" }
          sources.push(note.sources[0])
        }
      } else {
        for (const ref of evidenceRefs(edit)) {
          const source = evidence.get(ref.note_id)?.sources.find(source => source.kind === ref.kind && source.id === ref.id)
          if (!source) return { code: "INVALID_INPUT" }
          sources.push(source)
        }
      }
      const history = edit.evidence && edit.history?.length ? { history_sources: sources.splice(edit.evidence.length) } : {}
      verified.push({ ...edit, sources, ...history })
    }
    return verified
  }

  private launchReview(review: SavedReview): void {
    const dreamer = this.dreamer
    if (!this.running || !dreamer || this.reviewTask) return
    const { notification_id, submission } = review
    this.reviewTask = Promise.resolve().then(async () => {
      try {
        if (submission) {
          const result = await this.finishMemoryReview({ notification_id, edits: submittedEdits(submission) })
          if (result.code !== "OK" && result.code !== "REPLAYED") throw new Error(result.code)
        } else await dreamer(notification_id)
        this.reviewFailure = undefined
      } catch (error) {
        const message = error instanceof Error ? error.message : error
        this.reviewFailure = { notification_id, code: message === "MEMORY_TOO_LARGE" ? message : "RETRYING" }
        console.warn("工单笔记整理未完成", notification_id, message)
        this.wakeAt(Date.parse(this.clock()) + 60_000)
        return
      } finally { this.reviewTask = undefined }
      if (this.running) await this.check()
    })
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
        if (answer === answerFor(review)) {
          if (review.state === "confirmed") this.launchReview(review)
          return { code: "REPLAYED" }
        }
        throw new Conflict("CONFLICT")
      }
      if (answer === "later") {
        const due = Date.parse(first.received_at) + 24 * hour
        await this.files.putRecord("memory-review", notification_id, { ...review, state: "deferred",
          remind_after: new Date(due).toISOString() })
        this.wakeAt(due)
        return { code: "OK" }
      }
      const confirmed = { ...review, state: "confirmed" as const, note_ids: first.note_ids }
      await this.files.putRecord("memory-review", notification_id, confirmed)
      this.launchReview(confirmed)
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
    if (active?.state === "confirmed") {
      this.launchReview(active)
      return { code: "REPLAYED", notification_id: active.notification_id }
    }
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
      const policy = await this.policy()
      const byTime = policy.review_strategy !== "count"
      const due = Date.parse(notes[0].committed_at) + policy.review_days * 24 * hour
      const enoughNotes = policy.review_strategy !== "time" && notes.length >= policy.review_count
      if (!enoughNotes && (!byTime || Date.parse(now) < due)) {
        if (byTime) this.wakeAt(due)
        else clearTimeout(this.timer)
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

function isEdit(value: unknown): value is MemoryEdit {
  if (!value || typeof value !== "object") return false
  const edit = value as Record<string, unknown>
  if (!isEntryRef(edit) ||
      edit.scope === "ability" && edit.ability_title !== undefined && !(typeof edit.ability_title === "string" && edit.ability_title.trim()) ||
      !Array.isArray(edit.note_ids) || !edit.note_ids.length || !edit.note_ids.every(id => typeof id === "string" && ID.test(id)) ||
      Object.hasOwn(edit, "sources") || Object.hasOwn(edit, "history_sources")) return false
  if (Object.hasOwn(edit, "action")) {
    return (edit.action === "deactivate" || edit.action === "reactivate") && typeof edit.expected_text === "string" &&
      !!edit.expected_text.trim() && (edit.evidence === undefined || isEvidenceList(edit.evidence)) &&
      (edit.history === undefined || edit.evidence !== undefined && Array.isArray(edit.history) && edit.history.every(isSelection)) &&
      !["text", "exception", "distinct_from", "operation_id"].some(key => Object.hasOwn(edit, key))
  }
  return typeof edit.text === "string" && !!edit.text.trim() &&
    (edit.expected_text === null || typeof edit.expected_text === "string") &&
    (edit.exception === undefined || isException(edit.exception)) &&
    (edit.distinct_from === undefined || (edit.scope === "global" && Array.isArray(edit.distinct_from) &&
      edit.distinct_from.every(id => typeof id === "string" && ID.test(id)))) &&
    isEvidenceList(edit.evidence) &&
    (edit.history === undefined || (Array.isArray(edit.history) && edit.history.every(isSelection)))
}

function isException(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const { applies_when, rule } = value as Record<string, unknown>
  if (typeof applies_when !== "string" || !applies_when.trim() || !rule || typeof rule !== "object") return false
  return isEntryRef(rule as Record<string, unknown>)
}

function isEntryRef(ref: Record<string, unknown>): boolean {
  return typeof ref.entry_id === "string" && ID.test(ref.entry_id) &&
    (ref.scope === "global" && !Object.hasOwn(ref, "ability_id") ||
      ref.scope === "ability" && typeof ref.ability_id === "string" && ID.test(ref.ability_id))
}

function isEvidenceList(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(isSelection)
}

function isSelection(value: unknown): value is EvidenceSelection {
  if (!value || typeof value !== "object") return false
  const ref = value as Record<string, unknown>
  return typeof ref.note_id === "string" && ID.test(ref.note_id) && typeof ref.id === "string" && !!ref.id.trim() &&
    (ref.kind === "message" || ref.kind === "operation")
}

function noteSources({ note: { note_id }, records, operations }: NoteWithEvidence): MemorySource[] {
  const sources: MemorySource[] = []
  for (const raw of records) {
    if (raw.type === "text" && raw.sender_is_confirmed_user === true && raw.content.trim())
      sources.push({ note_id, kind: "message", id: raw.ref.id, text: raw.content, occurred_at: raw.sent_at, sender: raw.sender_id })
  }
  for (const { operation, first_received_at } of operations) {
    if (typeof operation.operation_id === "string" && (operation.operation === "supplement" || operation.operation === "feedback") &&
        typeof operation.text === "string" && operation.text.trim())
      sources.push({ note_id, kind: "operation", id: operation.operation_id, text: operation.text, occurred_at: first_received_at })
  }
  return sources
}
