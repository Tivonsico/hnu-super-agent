import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { ID, type Files } from "../../execution-layer/core/src/files.ts"
import { MemoryEntries, memoryEntryKey, type MemoryEntrySelection } from "./memory-entries.ts"
import type { EvidenceSelection, MemoryEdit, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit } from "./memory-types.ts"
import type { NoteWithEvidence } from "./note-evidence.ts"
import type { NotificationOption, NotificationOutcome, OriginReceiptAck } from "../../execution-layer/core/src/io.ts"
import type { Notifications } from "../../execution-layer/core/src/notifications.ts"
import type { StoreError } from "../../execution-layer/core/src/types.ts"

export type ReviewFailureCode =
  | "INVALID_JSON"
  | "INCOMPLETE_REVIEW"
  | "INVALID_INPUT"
  | "CONFLICT"
  | "MEMORY_TOO_LARGE"
  | "MODEL_ERROR"
  | "STORE_UNAVAILABLE"

export type ReviewFailureKind = "deterministic" | "transient" | "terminal"

export class DreamerFailure extends Error {
  readonly code: ReviewFailureCode
  readonly kind: ReviewFailureKind
  constructor(code: ReviewFailureCode, kind: ReviewFailureKind, message: string) {
    super(message)
    this.name = "DreamerFailure"
    this.code = code
    this.kind = kind
  }
}

export type MemoryReviewOptions = {
  retryDelays?: {
    deterministic?: readonly number[]
    transient?: readonly number[]
  }
}

type ReviewState = "confirmed" | "completed" | "failed"
// 兼容历史磁盘数据上可能残留的 pending / deferred 旧邀请记录，运行期不再写入这两种状态。
type LegacyReviewState = ReviewState | "pending" | "deferred"

type Review = {
  notification_id: string
  // confirmed 表示 note_ids 已固定，整理回调可按此清单读写。
  state: LegacyReviewState
  note_ids: string[]
  result: { reviewed_count: number; changed_entries: number } | null
}
type SavedReview = Review & {
  occurred_at: string
  submission?: VerifiedMemoryEdit[]
  attempt?: number
  reopen_count?: number
  last_failure?: "RETRYING" | ReviewFailureCode
  failure_reason?: string
  error_notice_count?: number
  remind_after?: string | null
  dismissed?: boolean
}
type RequestResult = { code: "OK" | "REPLAYED"; notification_id: string | null } |
  StoreError<"INVALID_INPUT" | "CONFLICT" | "STORE_UNAVAILABLE">
type RetryResult = { code: "OK" | "REPLAYED" } |
  StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE">
type ReviewError = StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
type CompletedReview = {
  code: "OK" | "REPLAYED"; notification_id: string; state: "completed"; result: NonNullable<Review["result"]>
}
type RunReview = (id: string, noteIds: readonly string[]) => Promise<void>
type ReadEvidence = (noteId: string) => Promise<NoteWithEvidence | StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">>

const DEFAULT_DETERMINISTIC_DELAYS: readonly number[] = [2_000, 5_000]
const DEFAULT_TRANSIENT_DELAYS: readonly number[] = [5_000, 15_000, 45_000]
const RETRY_OPTION = { value: "retry", label: "重试本批整理" } as const
const DISMISS_OPTION = { value: "dismiss", label: "暂不重试，关闭提醒" } as const
const DREAMER_ERROR_OPTIONS: readonly NotificationOption[] = [RETRY_OPTION, DISMISS_OPTION]

const submittedEdits = (submission: VerifiedMemoryEdit[]): MemoryEdit[] =>
  submission.map(({ sources, history_sources, ...edit }) => edit)
const evidenceRefs = (edit: MemoryEdit) => [...(edit.evidence ?? []), ...(edit.history ?? [])]
const usesImplicitEvidence = (edit: MemoryEdit) => "action" in edit && edit.evidence === undefined

function classifyError(error: unknown): { code: ReviewFailureCode; kind: ReviewFailureKind; reason: string } {
  if (error instanceof DreamerFailure) return { code: error.code, kind: error.kind, reason: error.message }
  const message = error instanceof Error ? error.message : String(error)
  if (message === "MEMORY_TOO_LARGE") return { code: "MEMORY_TOO_LARGE", kind: "terminal", reason: "写入整理结果会超出记忆大小上限" }
  if (message === "CONFLICT") return { code: "CONFLICT", kind: "deterministic", reason: "整理提案与当前记忆内容冲突" }
  if (message === "INVALID_INPUT") return { code: "INVALID_INPUT", kind: "deterministic", reason: "整理提案不符合格式或校验要求" }
  if (message === "STORE_UNAVAILABLE") return { code: "STORE_UNAVAILABLE", kind: "transient", reason: "存储暂不可用" }
  return { code: "MODEL_ERROR", kind: "transient", reason: message || "Dreamer 执行失败" }
}

export class MemoryReviews {
  private files: Files
  private notices: Notifications
  private entries: MemoryEntries
  private readEvidence: ReadEvidence
  private clock: () => string
  private deterministicDelays: readonly number[]
  private transientDelays: readonly number[]
  private updating: Promise<void> = Promise.resolve()
  // 首次启动前可按指定 ID 手动开批，停机后等下一次 start。
  private lifecycle: "idle" | "running" | "stopped" = "idle"
  private timer?: ReturnType<typeof setTimeout>
  private retryingId?: string
  private dreamer?: RunReview
  private reviewTask?: Promise<void>
  private lastRejection?: { notification_id: string; code: ReviewFailureCode; reason: string }

  constructor(
    files: Files,
    notices: Notifications,
    clock: () => string,
    readEvidence: ReadEvidence,
    options: MemoryReviewOptions = {},
  ) {
    this.files = files
    this.notices = notices
    this.entries = new MemoryEntries(files)
    this.readEvidence = readEvidence
    this.clock = clock
    this.deterministicDelays = options.retryDelays?.deterministic ?? DEFAULT_DETERMINISTIC_DELAYS
    this.transientDelays = options.retryDelays?.transient ?? DEFAULT_TRANSIENT_DELAYS
    // 注册 Dreamer 通知回执：支持失败挂起后由用户在通知栏手动重试，并保持旧通知读取兼容。
    notices.register("Dreamer", outcome => this.handleDreamerNotice(outcome))
  }

  async start(dreamer?: RunReview): Promise<void> {
    this.lifecycle = "idle"
    this.dreamer = dreamer
    this.clearRetryTimer()
    await this.serialize(async () => {
      await this.entries.prepareDocument()
      if (this.lifecycle === "idle") this.lifecycle = "running"
    })
    await this.check()
  }

  async stop(): Promise<void> {
    this.lifecycle = "stopped"
    this.clearRetryTimer()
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

  private clearRetryTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.retryingId = undefined
  }

  private retryAfter(delay: number, notificationId?: string) {
    this.clearRetryTimer()
    if (this.lifecycle !== "running") return
    this.retryingId = notificationId
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.retryingId = undefined
      void this.check()
    }, delay)
    this.timer.unref()
  }

  consumeRejection(notificationId: string): { code: ReviewFailureCode; reason: string } | undefined {
    if (this.lastRejection?.notification_id !== notificationId) return undefined
    const rejection = this.lastRejection
    this.lastRejection = undefined
    return { code: rejection.code, reason: rejection.reason }
  }

  private noteRejection(notificationId: string, code: ReviewFailureCode, reason: string) {
    this.lastRejection = { notification_id: notificationId, code, reason }
  }

  async readMemoryReview({ notification_id }: { notification_id: string }) {
    if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" } as const
    try {
      const saved = await this.files.getRecord<SavedReview>("memory-review", notification_id)
      if (!saved) return { code: "REF_NOT_FOUND" } as const
      const { occurred_at, submission, error_notice_count, remind_after, ...review } = saved
      return {
        code: "OK",
        ...review,
        ...(saved.attempt !== undefined ? { attempt: saved.attempt } : {}),
        ...(saved.reopen_count !== undefined ? { reopen_count: saved.reopen_count } : {}),
        ...(saved.last_failure ? { last_failure: saved.last_failure } : {}),
        ...(saved.failure_reason ? { failure_reason: saved.failure_reason } : {}),
      } as const
    } catch { return { code: "STORE_UNAVAILABLE" } as const }
  }

  listEntries = (selection?: MemoryEntrySelection) => this.entries.list(selection)
  listAbilities = () => this.entries.listAbilities()
  readGlobalMemory = () => this.entries.readGlobalMemory()
  readReviewSnapshot = () => this.entries.readReviewSnapshot()

  setExceptionState = (target: MemoryEntryRef, operation: MemoryStateOperation) =>
    this.entries.setExceptionState(target, operation, this.clock())

  async saveUserMemory(expected: string, markdown: string) {
    try {
      const reviews = await this.files.listRecords<SavedReview>("memory-review")
      const active = reviews.find(review => review.state === "confirmed" && review.submission)
      const saved = await this.entries.saveUserMemory(expected, markdown, active?.notification_id)
      if (saved.code === "OK" && Buffer.byteLength(markdown) < Buffer.byteLength(expected)) {
        await this.serialize(async () => {
          const current = await this.files.listRecords<SavedReview>("memory-review")
          const oversized = current.find(review =>
            review.state === "failed" && review.last_failure === "MEMORY_TOO_LARGE" && Boolean(review.submission) && !review.dismissed)
          if (oversized) await this.reopenFailedReview(oversized.notification_id)
        })
      }
      return saved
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
      if (this.lastRejection?.notification_id === notification_id) this.lastRejection = undefined
      try {
        const review = await this.files.getRecord<SavedReview>("memory-review", notification_id)
        if (!review) return { code: "REF_NOT_FOUND" }
        if (review.state === "completed" && review.result && review.submission && isDeepStrictEqual(edits, submittedEdits(review.submission)))
          return { code: "REPLAYED", notification_id, state: "completed", result: review.result }
        if (review.state !== "confirmed") {
          this.noteRejection(notification_id, "CONFLICT", `批次当前状态为 ${review.state}，不能提交整理结果`)
          return { code: "CONFLICT" }
        }
        const shapeError = validateEditsShape(edits)
        if (shapeError) {
          this.noteRejection(notification_id, "INVALID_INPUT", shapeError)
          return { code: "INVALID_INPUT" }
        }
        const typedEdits = edits as MemoryEdit[]

        let submission = review.submission
        if (submission) {
          if (!isDeepStrictEqual(typedEdits, submittedEdits(submission))) {
            this.noteRejection(notification_id, "CONFLICT", "提交内容与该批已保存提案不一致")
            return { code: "CONFLICT" }
          }
        } else {
          const verified = await this.verifyEdits(notification_id, review.note_ids, typedEdits)
          if (!Array.isArray(verified)) return verified
          submission = verified
          await this.files.putRecord("memory-review", notification_id, { ...review, submission })
        }
        const saved = submission.length ? await this.entries.applyReview(notification_id, submission)
          : { code: "OK" as const, changed_entries: 0 }
        if (saved.code !== "OK") {
          const reason = this.entries.consumeLastReason() ?? saved.code
          this.noteRejection(notification_id, saved.code, reason)
          if ("prepared" in saved && saved.prepared === false) {
            const { submission: _submission, ...confirmed } = review
            await this.files.putRecord("memory-review", notification_id, confirmed)
          }
          return { code: saved.code }
        }
        const result = { reviewed_count: review.note_ids.length, changed_entries: saved.changed_entries }
        const { last_failure: _lf, failure_reason: _fr, ...clean } = review
        await this.files.putRecord("memory-review", notification_id, { ...clean, submission, result, state: "completed" })
        return { code: "OK", notification_id, state: "completed", result }
      } catch (error) {
        this.noteRejection(notification_id, "STORE_UNAVAILABLE", error instanceof Error ? error.message : "存储暂不可用")
        return { code: "STORE_UNAVAILABLE" }
      }
    })
  }

  private async verifyEdits(notificationId: string, noteIds: string[], edits: MemoryEdit[]): Promise<VerifiedMemoryEdit[] | ReviewError> {
    const allowed = new Set(noteIds)
    if (new Set(edits.map(memoryEntryKey)).size !== edits.length) {
      this.noteRejection(notificationId, "INVALID_INPUT", "edits 中存在重复的条目键（scope + entry_id 必须唯一）")
      return { code: "INVALID_INPUT" }
    }
    for (const edit of edits) {
      const badNote = edit.note_ids.find(id => !allowed.has(id))
      if (badNote) {
        this.noteRejection(notificationId, "INVALID_INPUT", `条目 ${memoryEntryKey(edit)} 引用了不在本批清单中的笔记 ${badNote}`)
        return { code: "INVALID_INPUT" }
      }
      if (usesImplicitEvidence(edit)) continue
      const cited = new Set(evidenceRefs(edit).map(ref => ref.note_id))
      if (edit.note_ids.some(id => !cited.has(id)) || [...cited].some(id => !edit.note_ids.includes(id))) {
        this.noteRejection(notificationId, "INVALID_INPUT", `条目 ${memoryEntryKey(edit)} 的 note_ids 与 evidence/history 中出现的 note_id 集合不一致`)
        return { code: "INVALID_INPUT" }
      }
    }

    const selected = new Set(edits.flatMap(edit => edit.note_ids))
    const evidence = new Map<string, { sources: MemorySource[]; complete: boolean }>()
    for (const noteId of noteIds) {
      if (selected.has(noteId)) {
        const read = await this.readEvidence(noteId)
        if (read.code !== "OK") {
          this.noteRejection(notificationId, "STORE_UNAVAILABLE", `读取笔记 ${noteId} 的原始证据失败：${read.code}`)
          return { code: "STORE_UNAVAILABLE" }
        }
        evidence.set(noteId, { sources: noteSources(read), complete: !read.missing_refs.length })
      } else if ((await this.files.readCommittedNote({ note_id: noteId })).code !== "OK") {
        this.noteRejection(notificationId, "STORE_UNAVAILABLE", `读取已提交笔记 ${noteId} 失败`)
        return { code: "STORE_UNAVAILABLE" }
      }
    }
    const verified: VerifiedMemoryEdit[] = []
    for (const edit of edits) {
      const sources: MemorySource[] = []
      if (usesImplicitEvidence(edit)) {
        for (const id of edit.note_ids) {
          const note = evidence.get(id)
          if (!note?.complete || note.sources.length !== 1) {
            this.noteRejection(notificationId, "INVALID_INPUT", `条目 ${memoryEntryKey(edit)} 省略 evidence 时，笔记 ${id} 必须仅含一条完整的用户原件证据`)
            return { code: "INVALID_INPUT" }
          }
          sources.push(note.sources[0])
        }
      } else {
        for (const ref of evidenceRefs(edit)) {
          const source = evidence.get(ref.note_id)?.sources.find(source => source.kind === ref.kind && source.id === ref.id)
          if (!source) {
            this.noteRejection(notificationId, "INVALID_INPUT", `条目 ${memoryEntryKey(edit)} 引用的证据 ${ref.note_id}/${ref.kind}/${ref.id} 不存在或不是已确认用户本人发言`)
            return { code: "INVALID_INPUT" }
          }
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
    this.clearRetryTimer()
    const { notification_id, submission } = review
    this.reviewTask = Promise.resolve().then(async () => {
      let scheduleNextCheck = false
      try {
        if (submission || !review.note_ids.length) {
          const result = await this.finishMemoryReview({ notification_id, edits: submittedEdits(submission ?? []) })
          if (result.code !== "OK" && result.code !== "REPLAYED") {
            const detail = this.consumeRejection(notification_id)
            const code = detail?.code ?? (result.code as ReviewFailureCode)
            const reason = detail?.reason ?? result.code
            const kind = code === "MEMORY_TOO_LARGE" ? "terminal"
              : code === "STORE_UNAVAILABLE" ? "transient" : "deterministic"
            throw new DreamerFailure(code, kind, reason)
          }
        } else {
          if (!dreamer) return
          await dreamer(notification_id, review.note_ids)
          const saved = await this.files.getRecord<SavedReview>("memory-review", notification_id)
          if (saved?.state !== "completed") {
            throw new DreamerFailure("INCOMPLETE_REVIEW", "deterministic", "本批笔记尚未登记完成")
          }
        }
        scheduleNextCheck = true
      } catch (error) {
        const suspended = await this.handleReviewFailure(notification_id, error)
        if (suspended) scheduleNextCheck = true
      } finally { this.reviewTask = undefined }
      if (scheduleNextCheck && this.lifecycle === "running") await this.check()
    })
  }

  // 返回 true 表示当前批次已转为 failed 挂起，调用方可继续推进后续新笔记开批。
  private async handleReviewFailure(notificationId: string, error: unknown): Promise<boolean> {
    const { code, kind, reason } = classifyError(error)
    console.warn("工单笔记整理未完成", notificationId, code, reason)
    let suspended = false
    try {
      await this.serialize(async () => {
        const current = await this.files.getRecord<SavedReview>("memory-review", notificationId)
        if (!current || current.state !== "confirmed") return
        const attempt = (current.attempt ?? 0) + 1
        const delays = kind === "terminal" ? [] : kind === "deterministic" ? this.deterministicDelays : this.transientDelays
        const delay = delays[attempt - 1]
        if (delay !== undefined) {
          await this.files.putRecord("memory-review", notificationId, {
            ...current,
            attempt,
            last_failure: "RETRYING",
            failure_reason: reason,
          })
          this.retryAfter(delay, notificationId)
          return
        }
        const noticeCount = (current.error_notice_count ?? 0) + 1
        await this.reportFailureNotice(notificationId, noticeCount, code, reason)
        await this.files.putRecord("memory-review", notificationId, {
          ...current,
          state: "failed",
          attempt,
          last_failure: code,
          failure_reason: reason,
          error_notice_count: noticeCount,
        })
        suspended = true
      })
    } catch (persistError) {
      console.warn("记录 Dreamer 失败状态出错", notificationId, persistError)
      this.retryAfter(5000, notificationId)
    }
    return suspended
  }

  private async reportFailureNotice(reviewId: string, ordinal: number, code: ReviewFailureCode, reason: string): Promise<void> {
    const noticeId = `dreamer-error-${reviewId}-${ordinal}`
    await this.files.putRecord("dreamer-error-review", noticeId, { review_id: reviewId })
    const content = code === "MEMORY_TOO_LARGE"
      ? `长期记忆整理已暂停：写入整理结果会超出记忆大小上限。请先在「记忆管理」中精简正文，再选择「${RETRY_OPTION.label}」，或选择「${DISMISS_OPTION.label}」。`
      : `长期记忆整理多次失败已暂停（${code}：${reason}）。可选择「${RETRY_OPTION.label}」恢复，或选择「${DISMISS_OPTION.label}」。`
    const recorded = await this.notices.record({
      notification_id: noticeId,
      origin: "Dreamer",
      code: "ERROR",
      content,
      occurred_at: this.clock(),
      options: [...DREAMER_ERROR_OPTIONS],
    })
    if (recorded.code !== "OK" && recorded.code !== "REPLAYED") {
      console.warn("无法登记 Dreamer 失败通知", noticeId, recorded.code)
    }
  }

  private handleDreamerNotice(outcome: NotificationOutcome): Promise<OriginReceiptAck> {
    return this.serialize(async () => {
      const link = await this.files.getRecord<{ review_id: string }>("dreamer-error-review", outcome.notification_id)
      if (!link) return { code: "OK" }
      if (outcome.answer === DISMISS_OPTION.value) {
        await this.dismissFailedReview(link.review_id)
        return { code: "OK" }
      }
      if (outcome.answer === RETRY_OPTION.value || outcome.answer === undefined) {
        const reopened = await this.reopenFailedReview(link.review_id)
        return reopened ? { code: "OK", accepted: true } : { code: "OK" }
      }
      throw new Error(`未知的 Dreamer 失败通知答复：${outcome.answer}`)
    })
  }

  private async dismissFailedReview(reviewId: string): Promise<void> {
    const review = await this.files.getRecord<SavedReview>("memory-review", reviewId)
    if (!review || review.state !== "failed" || review.dismissed) return
    await this.files.putRecord("memory-review", reviewId, { ...review, dismissed: true })
  }

  retryMemoryReview({ notification_id }: { notification_id: string }): Promise<RetryResult> {
    return this.serialize(async () => {
      if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" }
      try {
        const review = await this.files.getRecord<SavedReview>("memory-review", notification_id)
        if (!review) return { code: "REF_NOT_FOUND" }
        if (review.state === "confirmed") {
          if (this.lifecycle === "running" && !this.reviewTask) this.launchReview(review)
          return { code: "REPLAYED" }
        }
        if (review.state !== "failed") return { code: "CONFLICT" }
        await this.reopenFailedReview(notification_id)
        return { code: "OK" }
      } catch { return { code: "STORE_UNAVAILABLE" } }
    })
  }

  private async reopenFailedReview(reviewId: string): Promise<boolean> {
    const review = await this.files.getRecord<SavedReview>("memory-review", reviewId)
    if (!review || review.state !== "failed") return false
    const { last_failure: _lf, failure_reason: _fr, dismissed: _dismissed, ...base } = review
    const reopened: SavedReview = {
      ...base,
      state: "confirmed",
      attempt: 0,
      reopen_count: (review.reopen_count ?? 0) + 1,
    }
    await this.files.putRecord("memory-review", reviewId, reopened)
    if (this.lifecycle === "running" && !this.reviewTask) this.launchReview(reopened)
    return true
  }

  requestMemoryReview({ notification_id }: { notification_id: string }): Promise<RequestResult> {
    return this.serialize(async () => {
      if (typeof notification_id !== "string" || !ID.test(notification_id)) return { code: "INVALID_INPUT" }
      try { return await this.request(notification_id) }
      catch { return { code: "STORE_UNAVAILABLE" } as const }
    })
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.updating.then(action)
    this.updating = result.then(() => {}, () => {})
    return result
  }

  private async pendingNotes(reviews: SavedReview[]) {
    const notes = await this.files.listCommittedNotes()
    if (notes.code !== "OK") throw new Error(notes.code)
    // 已完成和已挂起失败的批次均不重复纳入后续新批，避免单批故障永久阻塞后续笔记。
    const excluded = new Set(
      reviews
        .filter(r => r.state === "completed" || r.state === "failed")
        .flatMap(r => r.note_ids),
    )
    return notes.items.filter(note => !excluded.has(note.note_id))
  }

  private async request(id?: string): Promise<RequestResult> {
    const reviews = await this.files.listRecords<SavedReview>("memory-review")
    const active = reviews.find(r => r.state === "confirmed")
    if (active) {
      if (this.retryingId !== active.notification_id) this.launchReview(active)
      return { code: "REPLAYED", notification_id: active.notification_id }
    }
    if (this.reviewTask) return { code: "OK", notification_id: null }
    if (id && reviews.some(review => review.notification_id === id)) return { code: "REPLAYED", notification_id: id }
    const notes = await this.pendingNotes(reviews)
    if (!notes.length || this.lifecycle === "stopped") return { code: "OK", notification_id: null }
    const review: SavedReview = {
      notification_id: id ?? "review-" + randomUUID(),
      occurred_at: this.clock(),
      state: "confirmed",
      note_ids: notes.map(note => note.note_id),
      result: null,
    }
    await this.files.putRecord("memory-review", review.notification_id, review)
    this.launchReview(review)
    return { code: "OK", notification_id: review.notification_id }
  }
}

function validateEditsShape(value: unknown): string | undefined {
  if (!Array.isArray(value)) return "edits 必须是数组"
  for (let i = 0; i < value.length; i++) {
    const err = validateEditItem(value[i], i)
    if (err) return err
  }
}

function validateEditItem(value: unknown, index: number): string | undefined {
  if (!value || typeof value !== "object") return `edits[${index}] 必须是对象`
  const edit = value as Record<string, unknown>
  if (!isEntryRef(edit)) return `edits[${index}] 缺少合法的 scope / entry_id / ability_id`
  if (edit.scope === "ability" && edit.ability_title !== undefined && !(typeof edit.ability_title === "string" && edit.ability_title.trim()))
    return `edits[${index}] 的 ability_title 必须为非空字符串`
  if (edit.scope === "ability" && edit.ability_summary !== undefined && !(typeof edit.ability_summary === "string" && edit.ability_summary.trim()))
    return `edits[${index}] 的 ability_summary 必须为非空字符串`
  if (!Array.isArray(edit.note_ids) || !edit.note_ids.length || !edit.note_ids.every(id => typeof id === "string" && ID.test(id)))
    return `edits[${index}] 缺少合法的非空 note_ids 数组`
  if (Object.hasOwn(edit, "sources") || Object.hasOwn(edit, "history_sources"))
    return `edits[${index}] 不允许手动传入 sources 或 history_sources`

  if (Object.hasOwn(edit, "action")) {
    if (edit.action !== "deactivate" && edit.action !== "reactivate")
      return `edits[${index}] 的 action 只能是 deactivate 或 reactivate`
    if (typeof edit.expected_text !== "string" || !edit.expected_text.trim())
      return `edits[${index}] 执行状态动作时必须提供非空 expected_text`
    if (edit.evidence !== undefined && !isEvidenceList(edit.evidence))
      return `edits[${index}] 的 evidence 格式不合法`
    if (edit.history !== undefined && !(edit.evidence !== undefined && Array.isArray(edit.history) && edit.history.every(isSelection)))
      return `edits[${index}] 的 history 格式不合法`
    if (["text", "exception", "distinct_from", "operation_id"].some(key => Object.hasOwn(edit, key)))
      return `edits[${index}] 状态动作不能同时携带 text / exception / distinct_from / operation_id`
    return undefined
  }

  if (typeof edit.text !== "string" || !edit.text.trim())
    return `edits[${index}] 缺少非空 text`
  if (edit.expected_text !== null && typeof edit.expected_text !== "string")
    return `edits[${index}] 的 expected_text 必须是字符串或 null`
  if (edit.exception !== undefined && !isException(edit.exception))
    return `edits[${index}] 的 exception 格式不合法`
  if (edit.distinct_from !== undefined && !(edit.scope === "global" && Array.isArray(edit.distinct_from) &&
      edit.distinct_from.every(id => typeof id === "string" && ID.test(id))))
    return `edits[${index}] 的 distinct_from 仅可用于 global 且元素必须为合法 ID`
  if (!isEvidenceList(edit.evidence))
    return `edits[${index}] 缺少合法的非空 evidence 数组`
  if (edit.history !== undefined && !(Array.isArray(edit.history) && edit.history.every(isSelection)))
    return `edits[${index}] 的 history 格式不合法`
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
