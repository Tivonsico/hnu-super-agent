import { isDeepStrictEqual } from "node:util"
import { Conflict, ID, type Files, type SavedMemoryMarkdown } from "../../execution-layer/core/src/files.ts"
import { compareTimestamps } from "../../execution-layer/core/src/message-tools.ts"
import type { MemoryEntry, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit, VerifiedMemoryTextEdit } from "./memory-types.ts"
import type { StoreError } from "../../execution-layer/core/src/types.ts"
import {
  abilityHeading, documentBlocks, ensureProgressiveLayout, entryBlock, handwrittenBlock, memoryEntryKey,
  observedEntry, originalExceptionBlock, readDocumentMeta, renderEntry, replaceBlock, reviewPublished,
  sameBlock, summarizeAbility, syncAbilityIndex, validateStructuredText, validateUserMarkdown, writeDocumentMeta,
  type DocumentMeta, type DocumentWrite, type MarkdownBlock, type ReviewPlan, type StoredEntry,
} from "./memory-document.ts"

export { memoryEntryKey } from "./memory-document.ts"
export type MemoryEntrySelection = { scope: "global" } | { scope: "ability"; ability_id: string }
type UnpreparedReview = { code: "INVALID_INPUT" | "CONFLICT"; prepared: false }
type ApplyResult = { code: "OK"; changed_entries: number } | UnpreparedReview | { code: "CONFLICT" } |
  StoreError<"STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
type SaveUserMemoryResult = SavedMemoryMarkdown | StoreError<"INVALID_INPUT">
type CorrectionResult = { code: "OK" | "REPLAYED"; entry: MemoryEntry } |
  StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
type ExceptionOperation = { target: MemoryEntryRef; operation: MemoryStateOperation }
type PendingExceptionOperation = ExceptionOperation & { before: string | null; entry: StoredEntry }
type FinishedExceptionOperation = ExceptionOperation & { code: "OK" | "CONFLICT" }
const exceptionOperations = "memory-exception-operation"
const pendingOperation = "$pending"

// 消息服务代理为 8 MiB 读回回执预留 1 KiB，其余由 JSON 正文字符串使用。
const memoryMarkdownLimit = 8 * 1024 * 1024 - 1024

const sourceKey = (source: MemorySource) => `${source.note_id}:${source.kind}:${source.id}`
const changesEntry = (before: StoredEntry | undefined, after: StoredEntry): boolean =>
  (before?.user_text ?? before?.text) !== (after.user_text ?? after.text) || before?.sources.length !== after.sources.length
const exceedsLimit = (markdown: string) => Buffer.byteLength(JSON.stringify(markdown)) > memoryMarkdownLimit

function repeatsUserDecision(edit: VerifiedMemoryTextEdit, entries: StoredEntry[]): boolean {
  const text = edit.text.trim()
  return entries.some(entry => {
    if (!entry.corrected_by_user || entry.scope !== edit.scope ||
        entry.scope === "ability" && edit.scope === "ability" && entry.ability_id !== edit.ability_id) return false
    if (!isDeepStrictEqual(edit.exception?.rule, entry.exception?.rule)) return false
    if (edit.exception?.applies_when === entry.exception?.applies_when &&
        (text === entry.text.trim() || text === entry.user_text?.trim())) return true
    if (edit.distinct_from?.includes(entry.entry_id)) return false
    return edit.sources.some(source => entry.sources.some(previous => source.kind === previous.kind && source.id === previous.id))
  })
}

function entryView(entry: StoredEntry): MemoryEntry {
  const { supported_at, user_text, ...view } = entry
  return user_text === undefined || user_text === view.text ? view
    : { ...view, text: user_text, previous_text: view.text }
}

function lastSpokenAt(sources: MemorySource[]): string | null {
  let latest: string | null = null
  for (const { occurred_at } of sources) {
    if (!occurred_at || !/(?:Z|[+-]\d{2}:?\d{2})$/.test(occurred_at) || !Number.isFinite(Date.parse(occurred_at))) continue
    if (latest === null || compareTimestamps(occurred_at, latest) > 0) latest = occurred_at
  }
  return latest
}

function mergeSources(previous: StoredEntry | undefined, edit: VerifiedMemoryEdit) {
  const sources = new Map((previous?.sources ?? []).map(source => [sourceKey(source), source]))
  for (const source of [...edit.sources, ...(edit.history_sources ?? [])])
    if (!sources.has(sourceKey(source))) sources.set(sourceKey(source), source)
  return {
    note_ids: [...new Set([...(previous?.note_ids ?? []), ...edit.note_ids])],
    sources: [...sources.values()],
  }
}

function newerThan(at: string | null, previous: string | null): boolean {
  return at !== null && previous !== null && compareTimestamps(at, previous) > 0
}

function validateEditContent(edit: VerifiedMemoryEdit): string | undefined {
  if (edit.scope === "ability") {
    if (edit.ability_title !== undefined) {
      const err = validateStructuredText(edit.ability_title, "ability_title")
      if (err) return err
    }
    if (edit.ability_summary !== undefined) {
      const err = validateStructuredText(edit.ability_summary, "ability_summary")
      if (err) return err
    }
  }
  if ("text" in edit) {
    const err = validateStructuredText(edit.text, `条目 ${memoryEntryKey(edit)} 的正文`)
    if (err) return err
    if (edit.exception) {
      const condErr = validateStructuredText(edit.exception.applies_when, `条目 ${memoryEntryKey(edit)} 的适用条件`)
      if (condErr) return condErr
    }
  }
}

export class MemoryEntries {
  private files: Files
  private documentReady = false
  private lastReason?: string
  constructor(files: Files) { this.files = files }

  consumeLastReason(): string | undefined {
    const reason = this.lastReason
    this.lastReason = undefined
    return reason
  }

  async listAbilities(): Promise<{ ability_id: string; title: string }[]> {
    await this.prepareDocument()
    const entries = await this.files.listRecords<StoredEntry>("memory-entry")
    const titles = new Map(entries.filter(entry => entry.scope === "ability")
      .map(entry => [entry.ability_id, entry.ability_title ?? entry.ability_id]))
    return [...titles].map(([ability_id, title]) => ({ ability_id, title }))
  }

  list(selection?: MemoryEntrySelection): Promise<MemoryEntry[]> {
    return this.serialize(() => this.listEntries(selection))
  }

  async prepareDocument(): Promise<void> {
    if (!this.documentReady) {
      await ensureProgressiveLayout(this.files)
      this.documentReady = true
    }
  }

  async readGlobalMemory(): Promise<{ markdown: string; exceptions: MemoryEntry[] }> {
    await this.prepareDocument()
    // 读取已发布的快照，无须等待正在暂存的整理。
    const { markdown } = await this.files.readUserMemory()
    const entries = await this.listEntries({ scope: "global" }, markdown)
    return { markdown, exceptions: entries.filter(entry => entry.exception) }
  }

  // 在同一写锁内读取 MEMORY.md 与全部条目，避免与并发保存之间发生快照撕裂。
  readReviewSnapshot(): Promise<{ markdown: string; entries: MemoryEntry[] }> {
    return this.serialize(async () => {
      const { markdown } = await this.files.readUserMemory()
      const entries = await this.listEntries(undefined, markdown)
      return { markdown, entries }
    })
  }

  private async listEntries(selection?: MemoryEntrySelection, markdown?: string): Promise<MemoryEntry[]> {
    const records = await this.files.listRecords<StoredEntry>("memory-entry")
    const filtered = records.filter(entry => !selection || (entry.scope === selection.scope &&
      (entry.scope === "global" || (selection.scope === "ability" && entry.ability_id === selection.ability_id))))
    const needTop = filtered.some(entry => entry.scope === "global")
    const topDocument = markdown ?? (needTop ? (await this.files.readUserMemory()).markdown : "")
    const topBlocks = needTop ? documentBlocks(topDocument) : new Map<string, MarkdownBlock>()
    const abilityBlocks = new Map<string, Map<string, MarkdownBlock>>()
    let pending: Promise<StoredEntry[]> | undefined
    const published = () => pending ??= this.pendingReviewEntries(topDocument)
    const views: MemoryEntry[] = []
    for (const entry of filtered) {
      let block: MarkdownBlock | undefined
      if (entry.scope === "global") {
        block = topBlocks.get(memoryEntryKey(entry))
      } else {
        let map = abilityBlocks.get(entry.ability_id)
        if (!map) {
          map = documentBlocks(await this.files.readMemoryAbility(entry.ability_id), entry.ability_id)
          abilityBlocks.set(entry.ability_id, map)
        }
        block = map.get(memoryEntryKey(entry))
      }
      views.push(entryView(await this.observeEntry(entry, block, published)))
    }
    return views
  }

  private async observeEntry(entry: StoredEntry, block: MarkdownBlock | undefined, pending: () => Promise<StoredEntry[]>): Promise<StoredEntry> {
    if (block && !sameBlock(block.text, renderEntry(entry))) {
      const key = memoryEntryKey(entry)
      const published = (await pending()).find(item => memoryEntryKey(item) === key && sameBlock(block.text, renderEntry(item)))
      if (published) entry = published
    }
    return observedEntry(entry, block)
  }

  private async readEntry(target: MemoryEntryRef, document: string, topMarkdown?: string): Promise<StoredEntry | undefined> {
    const key = memoryEntryKey(target)
    let pending: Promise<StoredEntry[]> | undefined
    const published = () => pending ??= (async () => this.pendingReviewEntries(
      topMarkdown ?? (target.scope === "global" ? document : (await this.files.readUserMemory()).markdown),
    ))()
    const stored = await this.files.getRecord<StoredEntry>("memory-entry", key) ??
      (await published()).find(entry => memoryEntryKey(entry) === key)
    return stored && this.observeEntry(stored, entryBlock(document, target), published)
  }

  private async readTargetDocument(target: MemoryEntryRef): Promise<string> {
    return target.scope === "ability"
      ? this.files.readMemoryAbility(target.ability_id)
      : (await this.files.readUserMemory()).markdown
  }

  private async serialize<T>(work: () => Promise<T>): Promise<T> {
    await this.prepareDocument()
    return this.files.serializeMemoryEntries(async () => {
      await this.finishExceptionOperation()
      return work()
    })
  }

  private async syncSingleAbilityIndex(abilityId: string, updatedEntry?: StoredEntry): Promise<void> {
    const records = await this.files.listRecords<StoredEntry>("memory-entry")
    const group = records
      .filter((entry): entry is Extract<StoredEntry, { scope: "ability" }> => entry.scope === "ability" && entry.ability_id === abilityId)
      .map(entry => updatedEntry && memoryEntryKey(entry) === memoryEntryKey(updatedEntry) ? updatedEntry : entry)
    const abilityDoc = await this.files.readMemoryAbility(abilityId)
    const blocks = documentBlocks(abilityDoc, abilityId)
    const observedGroup = group.map(entry => observedEntry(entry, blocks.get(memoryEntryKey(entry))))
    const title = observedGroup.find(entry => entry.ability_title)?.ability_title ?? abilityId
    const summary = summarizeAbility(observedGroup)
    const hasActive = observedGroup.some(entry => entry.active)
    const meta = await readDocumentMeta(this.files)
    const { markdown: top } = await this.files.readUserMemory()
    const synced = syncAbilityIndex(top, abilityId, title, summary, hasActive, meta.index_lines[abilityId])
    if (synced.markdown !== top && !exceedsLimit(synced.markdown)) {
      const saved = await this.files.saveUserMemory(top, synced.markdown)
      if (saved.code !== "CONFLICT") {
        if (synced.autoLine) meta.index_lines[abilityId] = synced.autoLine
        else delete meta.index_lines[abilityId]
        await writeDocumentMeta(this.files, meta)
      }
    }
  }

  async setExceptionState(target: MemoryEntryRef, operation: MemoryStateOperation, occurred_at: string): Promise<CorrectionResult> {
    const { action, operation_id, expected_text } = operation
    if (!ID.test(target.entry_id) || target.scope === "ability" && !ID.test(target.ability_id) || !ID.test(operation_id) ||
        (action !== "deactivate" && action !== "reactivate") || !expected_text.trim()) return { code: "INVALID_INPUT" }
    try {
      return await this.serialize(async () => {
        const request = { target, operation }
        const receipt = await this.files.getRecord<FinishedExceptionOperation>(exceptionOperations, operation_id)
        if (receipt) {
          const { code, ...original } = receipt
          if (code === "CONFLICT" || !isDeepStrictEqual(original, request)) return { code: "CONFLICT" }
        }
        const document = await this.readTargetDocument(target)
        const observed = await this.readEntry(target, document)
        if (!observed) return { code: "REF_NOT_FOUND" }
        if (!observed.exception) return { code: "INVALID_INPUT" }
        const view = entryView(observed)
        if (receipt) return { code: "REPLAYED", entry: view }
        if (view.text !== expected_text) return { code: "CONFLICT" }
        const entry: StoredEntry = {
          ...observed, active: action === "reactivate", corrected_by_user: true, state_changed_at: occurred_at,
          user_operations: [...(observed.user_operations ?? []), { action, operation_id, occurred_at }],
        }
        const before = entryBlock(document, target)
        const title = entry.scope === "ability" ? entry.ability_title ?? entry.ability_id : undefined
        const baseDoc = entry.scope === "ability" && !document.trim() ? abilityHeading(document, title!) : document
        if (exceedsLimit(replaceBlock(baseDoc, before, renderEntry(entry)))) return { code: "MEMORY_TOO_LARGE" }
        await this.files.putRecord(exceptionOperations, pendingOperation, { ...request, before: before?.text ?? null, entry })
        const code = await this.finishExceptionOperation()
        return code === "OK" ? { code, entry: entryView(entry) } : { code: "CONFLICT" }
      })
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  private async finishExceptionOperation(): Promise<"OK" | "CONFLICT" | undefined> {
    const pending = await this.files.getRecord<PendingExceptionOperation>(exceptionOperations, pendingOperation)
    if (!pending?.operation) return
    const { target, operation, before, entry } = pending
    const { operation_id } = operation
    let receipt = await this.files.getRecord<FinishedExceptionOperation>(exceptionOperations, operation_id)
    if (!receipt) {
      const document = await this.readTargetDocument(target)
      const block = entryBlock(document, target)
      let code: FinishedExceptionOperation["code"] = "CONFLICT"
      if (observedEntry(entry, block) === entry) code = "OK"
      else if (sameBlock(block?.text, originalExceptionBlock(entry, before))) {
        const title = entry.scope === "ability" ? entry.ability_title ?? entry.ability_id : undefined
        const baseDoc = entry.scope === "ability" && !document.trim() ? abilityHeading(document, title!) : document
        const markdown = replaceBlock(baseDoc, block, renderEntry(entry))
        const saved = target.scope === "ability"
          ? await this.files.saveMemoryAbility(target.ability_id, document, markdown)
          : await this.files.saveUserMemory(document, markdown)
        if (saved.code !== "CONFLICT") code = "OK"
      }
      if (code === "OK") {
        await this.files.putRecord("memory-entry", memoryEntryKey(target), entry)
        if (target.scope === "ability") await this.syncSingleAbilityIndex(target.ability_id, entry)
      }
      receipt = { target, operation, code }
      await this.files.putRecord(exceptionOperations, operation_id, receipt)
    }
    await this.files.putRecord(exceptionOperations, pendingOperation, {})
    return receipt.code
  }

  async saveUserMemory(expected: string, markdown: string, reviewId?: string): Promise<SaveUserMemoryResult> {
    if (validateUserMarkdown(markdown)) return { code: "INVALID_INPUT" }
    return this.serialize(async () => {
      const { markdown: current } = await this.files.readUserMemory()
      if (current !== expected && current !== markdown) return { code: "CONFLICT" }
      const plan = reviewId ? await this.files.getRecord<ReviewPlan>("memory-entry-review", reviewId) : undefined
      let records = await this.files.listRecords<StoredEntry>("memory-entry")
      if (reviewId && plan && !plan.applied && await reviewPublished(this.files, reviewId, plan, current)) {
        // 正文已经生效，用户保存时也要识别其中尚未补齐条目记录的偏好。
        const entries = new Map(plan.entries.map(entry => [memoryEntryKey(entry), entry]))
        for (const record of records) {
          const key = memoryEntryKey(record)
          if (!entries.has(key) || record.corrected_by_user) entries.set(key, record)
        }
        records = [...entries.values()]
      }
      const observed = await this.rememberGlobalDecisions(current, records)
      const saved = await this.files.saveUserMemory(expected, markdown)
      if (saved.code !== "CONFLICT") await this.rememberGlobalDecisions(saved.markdown, observed)
      return saved
    })
  }

  private async rememberGlobalDecisions(markdown: string, records?: StoredEntry[]): Promise<StoredEntry[]> {
    const blocks = documentBlocks(markdown)
    const observed: StoredEntry[] = []
    for (const entry of records ?? await this.files.listRecords<StoredEntry>("memory-entry")) {
      if (entry.scope !== "global") { observed.push(entry); continue }
      const key = memoryEntryKey(entry)
      const updated = observedEntry(entry, blocks.get(key))
      if (updated !== entry) await this.files.putRecord("memory-entry", key, updated)
      observed.push(updated)
    }
    return observed
  }

  private async rememberAllDecisions(markdown: string, abilityDocs: Map<string, string>): Promise<StoredEntry[]> {
    const topBlocks = documentBlocks(markdown)
    const abilityBlocks = new Map<string, Map<string, MarkdownBlock>>()
    const observed: StoredEntry[] = []
    for (const entry of await this.files.listRecords<StoredEntry>("memory-entry")) {
      const key = memoryEntryKey(entry)
      let block: MarkdownBlock | undefined
      if (entry.scope === "global") {
        block = topBlocks.get(key)
      } else {
        let doc = abilityDocs.get(entry.ability_id)
        if (doc === undefined) {
          doc = await this.files.readMemoryAbility(entry.ability_id)
          abilityDocs.set(entry.ability_id, doc)
        }
        let map = abilityBlocks.get(entry.ability_id)
        if (!map) {
          map = documentBlocks(doc, entry.ability_id)
          abilityBlocks.set(entry.ability_id, map)
        }
        block = map.get(key)
      }
      const updated = observedEntry(entry, block)
      if (updated !== entry) await this.files.putRecord("memory-entry", key, updated)
      observed.push(updated)
    }
    return observed
  }

  private async pendingReviewEntries(markdown: string): Promise<StoredEntry[]> {
    const entries: StoredEntry[] = []
    for (const id of await this.files.recordIds("memory-entry-review")) {
      const plan = await this.files.getRecord<ReviewPlan>("memory-entry-review", id)
      if (!plan || plan.applied) continue
      if (await reviewPublished(this.files, id, plan, markdown)) entries.push(...plan.entries)
    }
    return entries
  }

  async correctAbilityEntry(abilityId: string, entryId: string, expectedText: string, text: string): Promise<CorrectionResult> {
    if (!ID.test(abilityId) || !ID.test(entryId) || !text.trim() || validateStructuredText(text, "能力偏好正文"))
      return { code: "INVALID_INPUT" }
    try {
      return await this.serialize(async () => {
        const target = { scope: "ability", ability_id: abilityId, entry_id: entryId } as const
        const document = await this.files.readMemoryAbility(abilityId)
        const current = await this.readEntry(target, document)
        if (!current) return { code: "REF_NOT_FOUND" }
        if (!current.active) return { code: "CONFLICT" }
        const view = entryView(current)
        if (view.text === text && view.corrected_by_user) return { code: "REPLAYED", entry: view }
        if (view.text !== expectedText) return { code: "CONFLICT" }
        const entry: StoredEntry = { ...current, user_text: text, corrected_by_user: true }
        const title = entry.scope === "ability" ? entry.ability_title ?? abilityId : abilityId
        const baseDoc = document.trim() ? document : abilityHeading(document, title)
        const markdown = replaceBlock(baseDoc, entryBlock(baseDoc, entry), renderEntry(entry))
        if (exceedsLimit(markdown)) return { code: "MEMORY_TOO_LARGE" }
        const saved = await this.files.saveMemoryAbility(abilityId, document, markdown)
        if (saved.code === "CONFLICT") return saved
        await this.files.putRecord("memory-entry", memoryEntryKey(target), entry)
        await this.syncSingleAbilityIndex(abilityId, entry)
        return { code: saved.code, entry: entryView(entry) }
      })
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  async applyReview(notificationId: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    this.lastReason = undefined
    try { return await this.serialize(() => this.applyReviewOnce(notificationId, edits)) }
    catch (error) {
      if (error instanceof Conflict) {
        this.lastReason ??= error.message || "并发写入记忆文档冲突"
        return { code: "CONFLICT" }
      }
      this.lastReason ??= error instanceof Error ? error.message : "存储暂不可用"
      return { code: "STORE_UNAVAILABLE" }
    }
  }

  private async applyReviewOnce(id: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await this.files.getRecord<ReviewPlan>("memory-entry-review", id)
      if (saved && !isDeepStrictEqual(edits, saved.edits)) {
        this.lastReason = "同批次提交内容与已暂存提案冲突"
        return { code: "CONFLICT" }
      }
      if (saved?.applied) return { code: "OK", changed_entries: saved.changed_entries }
      const { markdown } = await this.files.readUserMemory()
      if (saved && await reviewPublished(this.files, id, saved, markdown)) return await this.finishPublished(id, saved)

      const meta = await readDocumentMeta(this.files)
      const plan = await this.plan(edits, markdown, meta, !!saved || attempt > 0, saved?.entries)
      if (!plan) return { code: "CONFLICT", prepared: false }
      if ("code" in plan) return plan

      for (const doc of plan.documents) {
        if (doc.markdown !== doc.expected && exceedsLimit(doc.markdown)) {
          this.lastReason = doc.ability_id
            ? `能力文档 abilities/${doc.ability_id}.md 超出 8 MiB 保存上限`
            : "写入整理结果会使 MEMORY.md 超出 8 MiB 保存上限"
          return { code: "MEMORY_TOO_LARGE" }
        }
      }

      const top = plan.documents.find(doc => doc.ability_id === undefined)
      const abilityDocs = plan.documents.filter((doc): doc is DocumentWrite & { ability_id: string } => doc.ability_id !== undefined)
      const savePlanAndAbilities = async () => {
        await this.files.putRecord("memory-entry-review", id, plan)
        for (const doc of abilityDocs) {
          const res = await this.files.saveMemoryAbility(doc.ability_id, doc.expected, doc.markdown)
          if (res.code === "CONFLICT") throw new Conflict(`能力文档 abilities/${doc.ability_id}.md 在写入期间发生变化`)
        }
      }

      if (top || saved?.documents.some(doc => doc.ability_id === undefined)) {
        const next = top?.markdown ?? markdown
        try {
          const result = await this.files.saveReviewMemory(id, markdown, next, savePlanAndAbilities)
          if (result.code === "CONFLICT") continue
        } catch (error) {
          if (error instanceof Conflict) continue
          throw error
        }
      } else if (abilityDocs.length) {
        try { await savePlanAndAbilities() }
        catch (error) {
          if (error instanceof Conflict) continue
          throw error
        }
      } else {
        await this.files.putRecord("memory-entry-review", id, plan)
      }
      return await this.finishPublished(id, plan)
    }
    this.lastReason ??= "连续并发冲突导致无法发布记忆更新"
    if (await this.files.getRecord<ReviewPlan>("memory-entry-review", id)) return { code: "CONFLICT" }
    return { code: "CONFLICT", prepared: false }
  }

  private async finishPublished(id: string, plan: ReviewPlan): Promise<ApplyResult> {
    if (plan.documents.length) {
      plan = { ...plan, documents: [] }
      await this.files.putRecord("memory-entry-review", id, plan)
    }
    const { markdown: topMarkdown } = await this.files.readUserMemory()
    const abilityCache = new Map<string, string>()
    for (const entry of plan.entries) {
      const key = memoryEntryKey(entry)
      const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
      if ((previous?.user_operations?.length ?? 0) > (entry.user_operations?.length ?? 0)) continue
      let doc = topMarkdown
      if (entry.scope === "ability") {
        let cached = abilityCache.get(entry.ability_id)
        if (cached === undefined) {
          cached = await this.files.readMemoryAbility(entry.ability_id)
          abilityCache.set(entry.ability_id, cached)
        }
        doc = cached
      }
      const updated = observedEntry(entry, entryBlock(doc, entry))
      if (!isDeepStrictEqual(previous, updated)) await this.files.putRecord("memory-entry", key, updated)
    }
    if (plan.index_lines && Object.keys(plan.index_lines).length) {
      const meta = await readDocumentMeta(this.files)
      for (const [abilityId, line] of Object.entries(plan.index_lines)) {
        if (line === null) delete meta.index_lines[abilityId]
        else meta.index_lines[abilityId] = line
      }
      await writeDocumentMeta(this.files, meta)
    }
    await this.files.putRecord("memory-entry-review", id, { ...plan, entries: [], index_lines: undefined, applied: true })
    return { code: "OK", changed_entries: plan.changed_entries }
  }

  private async plan(
    edits: VerifiedMemoryEdit[],
    markdown: string,
    meta: DocumentMeta,
    rebasing: boolean,
    savedEntries?: StoredEntry[],
  ): Promise<ReviewPlan | UnpreparedReview | undefined> {
    const plan: ReviewPlan = { edits, documents: [], entries: [], changed_entries: 0, applied: false, index_lines: {} }
    for (const edit of edits) {
      const reason = validateEditContent(edit)
      if (reason) {
        this.lastReason = reason
        return { code: "INVALID_INPUT", prepared: false }
      }
    }
    const abilityDocs = new Map<string, string>()
    for (const edit of edits) {
      if (edit.scope === "ability" && !abilityDocs.has(edit.ability_id)) {
        abilityDocs.set(edit.ability_id, await this.files.readMemoryAbility(edit.ability_id))
      }
    }
    const current = await this.rememberAllDecisions(markdown, abilityDocs)
    const entries = new Map(current.map(entry => [memoryEntryKey(entry), entry]))
    const savedByKey = new Map((savedEntries ?? []).map(entry => [memoryEntryKey(entry), entry]))
    const titles = new Map(current.flatMap(entry =>
      entry.scope === "ability" && entry.ability_title ? [[entry.ability_id, entry.ability_title] as const] : []))
    for (const edit of edits) {
      if (edit.scope === "ability" && edit.ability_title?.trim() && !titles.has(edit.ability_id))
        titles.set(edit.ability_id, edit.ability_title)
    }

    let topDraft = markdown
    const abilityDrafts = new Map(abilityDocs)
    const touchedAbilities = new Set<string>()

    for (const edit of edits) {
      const key = memoryEntryKey(edit)
      let previous = entries.get(key)
      const title = edit.scope === "ability" ? titles.get(edit.ability_id) : undefined
      if (edit.scope === "ability" && !title) {
        this.lastReason = `新建能力 ${edit.ability_id} 时必须提供 ability_title`
        return
      }
      const targetDraft = edit.scope === "ability" ? (abilityDrafts.get(edit.ability_id) ?? "") : topDraft
      const tracked = entryBlock(targetDraft, edit)
      let oldBlock = tracked
      if (!previous && tracked) {
        const selfWritten = rebasing ? savedByKey.get(key) : undefined
        const matchesSelf = selfWritten && (
          sameBlock(tracked.text, renderEntry(selfWritten)) ||
          sameBlock(renderEntry(observedEntry(selfWritten, tracked)), renderEntry(selfWritten))
        )
        if (!matchesSelf) {
          this.lastReason = `条目 ${key} 在文档中已存在但缺少条目记录`
          return
        }
      }
      const at = lastSpokenAt(edit.sources)
      const previousAt = previous?.supported_at ?? null
      let updated: StoredEntry
      if ("action" in edit) {
        if (!previous?.exception) {
          this.lastReason = `条目 ${key} 不是已存在的例外规则，不能执行 ${edit.action}`
          return { code: "INVALID_INPUT", prepared: false }
        }
        if ((previous.user_text ?? previous.text) !== edit.expected_text) {
          if (rebasing) continue
          this.lastReason = `条目 ${key} 的 expected_text 与当前正文不一致（当前为：${previous.user_text ?? previous.text}）`
          return { code: "CONFLICT", prepared: false }
        }
        const active = edit.action === "reactivate"
        const lastDecision = previous.state_changed_at ?? previousAt
        if (at === null || !newerThan(at, lastDecision) ||
            !active && previousAt !== null && !newerThan(at, previousAt)) continue
        updated = { ...previous, ...mergeSources(previous, edit), active, state_changed_at: at }
      } else {
        if (!tracked && edit.expected_text !== null) {
          oldBlock = handwrittenBlock(targetDraft, edit.expected_text)
          if (oldBlock && previous) previous = { ...previous, active: true, corrected_by_user: true, user_text: edit.expected_text }
          if (!oldBlock && !previous) {
            if (rebasing) continue
            this.lastReason = `找不到条目 ${key} 指定的待替换手写原文（可能不存在或存在多处歧义）`
            return
          }
        }
        const previousText = previous?.user_text ?? previous?.text
        if (previous?.active === false || previous?.corrected_by_user && edit.expected_text !== previousText) continue
        if (previous && edit.exception && !isDeepStrictEqual(edit.exception, previous.exception)) {
          this.lastReason = `条目 ${key} 已有不同的 exception 定义，不允许直接改写`
          return
        }
        if (!previous && edit.expected_text === null && repeatsUserDecision(edit, current)) continue
        const unchanged = previousText === edit.text
        const stateChangedAt = previous?.state_changed_at
        const newer = newerThan(at, previousAt) && (!stateChangedAt || newerThan(at, stateChangedAt))
        const textChanges = !previous || !unchanged && newer
        if (previous && textChanges && edit.expected_text !== previousText) {
          if (rebasing) continue
          this.lastReason = `条目 ${key} 的 expected_text 与当前正文不一致（当前 entries[].text 为：${previousText}，请不要带标题前缀或列表符号）`
          return
        }
        const supportsCurrent = unchanged && (newer || previousAt === null)
        const exception = previous?.exception ?? edit.exception
        const retained = textChanges ? undefined : previous
        const summary = edit.scope === "ability"
          ? (edit.ability_summary?.trim() || (previous?.scope === "ability" ? previous.ability_summary : undefined))
          : undefined
        const entry = {
          ...previous,
          entry_id: edit.entry_id,
          text: retained?.text ?? edit.text,
          user_text: retained?.user_text,
          ...mergeSources(previous, edit),
          supported_at: textChanges || supportsCurrent ? at : previousAt,
          corrected_by_user: retained?.corrected_by_user ?? false,
          active: true,
          ...(exception ? { exception } : {}),
          ...(stateChangedAt ? { state_changed_at: stateChangedAt } : {}),
        }
        updated = edit.scope === "global"
          ? { ...entry, scope: "global" }
          : { ...entry, scope: "ability", ability_id: edit.ability_id, ability_title: title, ...(summary ? { ability_summary: summary } : {}) }
      }
      entries.set(key, updated)
      plan.entries.push(updated)
      const changed = "action" in edit ? previous?.active !== updated.active : changesEntry(previous, updated)
      if (changed) plan.changed_entries++
      if (!previous || tracked !== oldBlock || updated.active !== previous.active ||
          (updated.user_text ?? updated.text) !== (previous.user_text ?? previous.text)) {
        if (updated.scope === "ability") {
          const base = abilityHeading(targetDraft, title!)
          abilityDrafts.set(updated.ability_id, replaceBlock(base, oldBlock, renderEntry(updated)))
          touchedAbilities.add(updated.ability_id)
        } else {
          topDraft = replaceBlock(topDraft, oldBlock, renderEntry(updated))
        }
      } else if (updated.scope === "ability" && edit.scope === "ability" && edit.ability_summary?.trim()) {
        touchedAbilities.add(updated.ability_id)
      }
    }

    const exceptions = [...entries.values()].filter(entry => entry.exception)
    for (const entry of plan.entries) {
      if (!entry.exception) continue
      const rule = entries.get(memoryEntryKey(entry.exception.rule))
      if (!rule || rule.exception) {
        this.lastReason = `例外 ${memoryEntryKey(entry)} 引用的基础规则 ${memoryEntryKey(entry.exception.rule)} 不存在或本身也是例外`
        return
      }
      if (exceptions.some(other => other !== entry && other.scope === entry.scope &&
          (entry.scope === "global" || other.scope === "ability" && other.ability_id === entry.ability_id) &&
          isDeepStrictEqual(other.exception, entry.exception))) {
        this.lastReason = `同一作用域内已存在重复的例外规则（${entry.exception.applies_when}）`
        return
      }
    }

    for (const abilityId of touchedAbilities) {
      const group = [...entries.values()].filter(
        (entry): entry is Extract<StoredEntry, { scope: "ability" }> => entry.scope === "ability" && entry.ability_id === abilityId,
      )
      const title = titles.get(abilityId) ?? abilityId
      const summary = summarizeAbility(group)
      const hasActive = group.some(entry => entry.active)
      const synced = syncAbilityIndex(topDraft, abilityId, title, summary, hasActive, meta.index_lines[abilityId])
      topDraft = synced.markdown
      plan.index_lines![abilityId] = synced.autoLine
    }

    for (const [abilityId, nextAbility] of abilityDrafts) {
      const expectedAbility = abilityDocs.get(abilityId) ?? ""
      if (nextAbility !== expectedAbility) {
        plan.documents.push({ ability_id: abilityId, expected: expectedAbility, markdown: nextAbility })
      }
    }
    if (topDraft !== markdown) plan.documents.push({ expected: markdown, markdown: topDraft, uses_staging: true })
    return plan
  }
}
