import { DEFAULT_MEMORY_POLICY, parseMemoryPolicy, reviewDelay, type MemoryPolicy } from "./memory-policy.ts"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Conflict, ID, type Files } from "../../execution-layer/core/src/files.ts"
import { MemoryEntries, memoryEntryKey, type MemoryEntrySelection } from "./memory-entries.ts"
import type { EvidenceSelection, MemoryEdit, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit } from "./memory-types.ts"
import type { NoteWithEvidence } from "./note-evidence.ts"
import type { NoticeItem, NotificationOutcome, OriginReceiptAck } from "../../execution-layer/core/src/io.ts"
import type { Notifications } from "../../execution-layer/core/src/notifications.ts"
import type { StoreError } from "../../execution-layer/core/src/types.ts"

type Review = {
  notification_id: string
  // confirmed 表示 note_ids 已固定，整理回调可按此清单读写。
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
type RunReview = (id: string, noteIds: readonly string[]) => Promise<void>
type ReadEvidence = (noteId: string) => Promise<NoteWithEvidence | StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">>
const submittedEdits = (submission: VerifiedMemoryEdit[]): MemoryEdit[] =>
  submission.map(({ sources, history_sources, ...edit }) => edit)
const evidenceRefs = (edit: MemoryEdit) => [...(edit.evidence ?? []), ...(edit.history ?? [])]
const usesImplicitEvidence = (edit: MemoryEdit) => "action" in edit && edit.evidence === undefined

export class MemoryReviews {
  private files: Files
  private entries: MemoryEntries
  private readEvidence: ReadEvidence
  private clock: () => string
  private updating: Promise<void> = Promise.resolve()
  // 首次启动前可按指定 ID 手动开批，停机后等下一次 start。
  private lifecycle: "idle" | "running" | "stopped" = "idle"
  private timer?: ReturnType<typeof setTimeout>
  private dreamer?: RunReview
  private reviewTask?: Promise<void>
  private reviewFailure?: { notification_id: string; code: "RETRYING" | "MEMORY_TOO_LARGE" }

  constructor(files: Files, notices: Notifications, clock: () => string, readEvidence: ReadEvidence) {
    this.files = files
    this.entries = new MemoryEntries(files)
    this.readEvidence = readEvidence
    this.clock = clock
    // 工作台仍可读取和重投以前发出的邀请。
    notices.register("Dreamer", {
      saveAnswer: (outcome, at) => this.receiveNotificationReceipt(outcome, at),
      readAnswer: async id => answerFor(await files.getRecord<SavedReview>("memory-review", id)),
    })
  }

  async policy(): Promise<MemoryPolicy> {
    const saved = await this.files.getRecord("memory-settings", "preferences")
    if (saved === undefined) return { ...DEFAULT_MEMORY_POLICY }
    const policy = parseMemoryPolicy(saved)
    if (!policy) throw new Error("记忆整理设置格式无效")
    return policy
  }

  async savePolicy(policy: MemoryPolicy): Promise<void> {
    const checked = parseMemoryPolicy(policy)
    if (!checked) throw new Error("INVALID_INPUT")
    await this.serialize(() => this.files.putRecord("memory-settings", "preferences", checked))
    await this.check()
  }

  async start(dreamer?: RunReview): Promise<void> {
    this.lifecycle = "idle"
    this.dreamer = dreamer
    await this.serialize(async () => {
      await this.entries.prepareDocument()
      await this.retireUnansweredInvitations()
      if (this.lifecycle === "idle") this.lifecycle = "running"
    })
    await this.check()
  }

  private async retireUnansweredInvitations(): Promise<void> {
    for (const review of await this.files.listRecords<SavedReview>("memory-review")) {
      if (review.state !== "pending" || await this.files.getRecord("memory-answer", review.notification_id)) continue
      const notice = await this.files.getRecord<NoticeItem>("notice", review.notification_id)
      if (notice?.origin === "Dreamer" && notice.code === "MEMORY_REVIEW" && notice.state === "pending")
        await this.files.putRecord("notice", notice.id, { ...notice, state: "handled" })
    }
  }

  async stop(): Promise<void> {
    this.lifecycle = "stopped"
    clearTimeout(this.timer)
    await this.updating
    await this.reviewTask
  }

  async check(): Promise<void> {
    await this.serialize(async () => {
      if (this.lifecycle !== "running" || this.reviewTask) return
      try { await this.request() }
      catch (error) {
        console.warn("无法检查待整理的工单笔记", error)
        this.retryAfter(5000)
      }
    })
  }

  private retryAfter(delay: number) {
    clearTimeout(this.timer)
    if (this.lifecycle !== "running") return
    this.timer = setTimeout(() => { void this.check() }, Math.min(delay, 2_147_483_647))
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
        const saved = submission.length ? await this.entries.applyReview(notification_id, submission)
          : { code: "OK" as const, changed_entries: 0 }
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
    if (this.lifecycle !== "running" || this.reviewTask) return
    clearTimeout(this.timer)
    const { notification_id, submission } = review
    this.reviewTask = Promise.resolve().then(async () => {
      try {
        if (submission || !review.note_ids.length) {
          const result = await this.finishMemoryReview({ notification_id, edits: submittedEdits(submission ?? []) })
          if (result.code !== "OK" && result.code !== "REPLAYED") throw new Error(result.code)
        } else {
          if (!dreamer) return
          await dreamer(notification_id, review.note_ids)
          const saved = await this.files.getRecord<SavedReview>("memory-review", notification_id)
          if (saved?.state !== "completed") throw new Error("本批笔记尚未登记完成")
        }
        this.reviewFailure = undefined
      } catch (error) {
        const message = error instanceof Error ? error.message : error
        this.reviewFailure = { notification_id, code: message === "MEMORY_TOO_LARGE" ? message : "RETRYING" }
        console.warn("工单笔记整理未完成", notification_id, message)
        this.retryAfter(60_000)
        return
      } finally { this.reviewTask = undefined }
      if (this.lifecycle === "running") await this.check()
    })
  }

  requestMemoryReview({ notification_id }: { notification_id: string }): Promise<RequestResult> {
    return this.serialize(async () => {
      if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" }
      try { return await this.request(notification_id) }
      catch { return { code: "STORE_UNAVAILABLE" } as const }
    })
  }

  receiveNotificationReceipt({ notification_id, state, answer }: NotificationOutcome, receivedAt = this.clock()): Promise<OriginReceiptAck> {
    return this.serialize(async () => {
      if (state !== "handled" || (answer !== "allow" && answer !== "later")) throw new Error("INVALID_INPUT")
      const review = await this.files.getRecord<SavedReview>("memory-review", notification_id)
      if (!review) throw new Error("REF_NOT_FOUND")
      const saved = await this.files.getRecord<ReviewAnswer>("memory-answer", notification_id)
      if (!saved) {
        const invitation = await this.files.getRecord<NoticeItem>("notice", notification_id)
        if (invitation?.origin !== "Dreamer" || invitation.code !== "MEMORY_REVIEW") throw new Error("REF_NOT_FOUND")
        if (review.state === "pending") throw new Conflict("旧邀请已由自动整理接管")
      }
      const previous = saved?.answer ?? answerFor(review)
      if (previous && previous !== answer) throw new Conflict("CONFLICT")
      if (review.state !== "pending") {
        if (review.state === "confirmed") this.launchReview(review)
        return { code: "REPLAYED" }
      }
      const answered = await this.applyAnswer(review, saved ?? { answer, received_at: receivedAt })
      if (answered.state === "confirmed") this.launchReview(answered)
      return { code: "OK" }
    })
  }

  private async applyAnswer(review: SavedReview, first: ReviewAnswer): Promise<SavedReview> {
    const id = review.notification_id
    let noteIds = first.note_ids
    if (!noteIds) {
      noteIds = []
      if (first.answer === "allow") {
        try {
          const reviews = await this.files.listRecords<SavedReview>("memory-review")
          const notes = await this.pendingNotes(reviews)
          const at = Date.parse(first.received_at)
          noteIds = notes.filter(note => Date.parse(note.committed_at) <= at).map(note => note.note_id)
        } catch (error) {
          // 清单尚不可读时保留首次选择和时间，供原答复重投。
          await this.files.putRecord("memory-answer", id, first)
          throw error
        }
      }
      await this.files.putRecord("memory-answer", id, { ...first, note_ids: noteIds })
    }
    const answered: SavedReview = first.answer === "allow"
      ? { ...review, state: "confirmed", note_ids: noteIds }
      : { ...review, state: "deferred", remind_after: new Date(Date.parse(first.received_at) + 24 * hour).toISOString() }
    await this.files.putRecord("memory-review", id, answered)
    return answered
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

  private async request(id?: string): Promise<RequestResult> {
    const reviews = await this.files.listRecords<SavedReview>("memory-review")
    let active = reviews.find(r => r.state === "confirmed") ?? reviews.find(r => r.state === "pending")
    if (active?.state === "pending") {
      // 旧邀请可能已保存答复和清单，但尚未写回批次。
      const answer = await this.files.getRecord<ReviewAnswer>("memory-answer", active.notification_id)
      if (answer) {
        active = await this.applyAnswer(active, answer)
        if (active.state === "deferred") active = undefined
      }
    }
    if (active?.state === "confirmed") {
      this.launchReview(active)
      return { code: "REPLAYED", notification_id: active.notification_id }
    }
    if (this.reviewTask) return { code: "OK", notification_id: null }
    if (id && !active && reviews.some(review => review.notification_id === id)) return { code: "REPLAYED", notification_id: id }
    const notes = await this.pendingNotes(reviews)
    if (!notes.length || this.lifecycle === "stopped") return { code: "OK", notification_id: null }
    const delay = reviewDelay(await this.policy(), notes.length, Date.parse(notes[0].committed_at), Date.parse(this.clock()))
    if (delay !== 0) {
      clearTimeout(this.timer)
      if (delay !== undefined) this.retryAfter(delay)
      return { code: "OK", notification_id: null }
    }
    const review: SavedReview = {
      notification_id: active?.notification_id ?? id ?? "review-" + randomUUID(),
      occurred_at: active?.occurred_at ?? this.clock(),
      state: "confirmed", note_ids: notes.map(note => note.note_id), result: null, remind_after: null,
    }
    await this.files.putRecord("memory-review", review.notification_id, review)
    this.launchReview(review)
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
