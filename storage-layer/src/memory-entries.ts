import { isDeepStrictEqual } from "node:util"
import { Conflict, ID, type Files, type SavedMemoryMarkdown } from "../../execution-layer/core/src/files.ts"
import { compareTimestamps } from "../../execution-layer/core/src/message-tools.ts"
import type { MemoryEntry, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit, VerifiedMemoryTextEdit } from "./memory-types.ts"
import type { StoreError } from "../../execution-layer/core/src/types.ts"
import {
  documentBlocks, entryBlock, handwrittenBlock, importAbilityDocuments, memoryEntryKey, observedEntry, originalExceptionBlock,
  renderEntry, replaceBlock, reviewPublished, sameBlock, type MarkdownBlock, type ReviewPlan, type StoredEntry,
} from "./memory-document.ts"

export { memoryEntryKey } from "./memory-document.ts"
export type MemoryEntrySelection = { scope: "global" } | { scope: "ability"; ability_id: string }
type UnpreparedReview = { code: "INVALID_INPUT" | "CONFLICT"; prepared: false }
type ApplyResult = { code: "OK"; changed_entries: number } | UnpreparedReview | { code: "CONFLICT" } |
  StoreError<"STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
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

export class MemoryEntries {
  private files: Files
  private documentReady = false
  constructor(files: Files) { this.files = files }

  async listAbilities(): Promise<{ ability_id: string; title: string }[]> {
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
      await importAbilityDocuments(this.files)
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

  private async listEntries(selection?: MemoryEntrySelection, markdown?: string): Promise<MemoryEntry[]> {
    const records = await this.files.listRecords<StoredEntry>("memory-entry")
    const document = markdown ?? (await this.files.readUserMemory()).markdown
    const blocks = documentBlocks(document)
    let pending: Promise<StoredEntry[]> | undefined
    const published = () => pending ??= this.pendingReviewEntries(document)
    const views: MemoryEntry[] = []
    for (const entry of records) {
      if (selection && (entry.scope !== selection.scope ||
          entry.scope === "ability" && selection.scope === "ability" && entry.ability_id !== selection.ability_id)) continue
      views.push(entryView(await this.observeEntry(entry, blocks.get(memoryEntryKey(entry)), published)))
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

  private async readEntry(target: MemoryEntryRef, document: string): Promise<StoredEntry | undefined> {
    const key = memoryEntryKey(target)
    let pending: Promise<StoredEntry[]> | undefined
    const published = () => pending ??= this.pendingReviewEntries(document)
    const stored = await this.files.getRecord<StoredEntry>("memory-entry", key) ??
      (await published()).find(entry => memoryEntryKey(entry) === key)
    return stored && this.observeEntry(stored, entryBlock(document, target), published)
  }

  private async serialize<T>(work: () => Promise<T>): Promise<T> {
    await this.prepareDocument()
    return this.files.serializeMemoryEntries(async () => {
      await this.finishExceptionOperation()
      return work()
    })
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
        const { markdown: document } = await this.files.readUserMemory()
        const observed = await this.readEntry(target, document)
        if (!observed) return { code: "REF_NOT_FOUND" }
        if (!observed.exception) return { code: "INVALID_INPUT" }
        const view = entryView(observed)
        if (receipt) return { code: "REPLAYED", entry: view }
        if (view.text !== expected_text) return { code: "CONFLICT" }
        const entry = {
          ...observed, active: action === "reactivate", corrected_by_user: true, state_changed_at: occurred_at,
          user_operations: [...(observed.user_operations ?? []), { action, operation_id, occurred_at }],
        }
        const before = entryBlock(document, target)
        if (Buffer.byteLength(JSON.stringify(replaceBlock(document, before, renderEntry(entry)))) > memoryMarkdownLimit)
          return { code: "MEMORY_TOO_LARGE" }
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
      const { markdown: document } = await this.files.readUserMemory()
      const block = entryBlock(document, target)
      let code: FinishedExceptionOperation["code"] = "CONFLICT"
      if (observedEntry(entry, block) === entry) code = "OK"
      else if (sameBlock(block?.text, originalExceptionBlock(entry, before))) {
        const markdown = replaceBlock(document, block, renderEntry(entry))
        const saved = await this.files.saveUserMemory(document, markdown)
        if (saved.code !== "CONFLICT") code = "OK"
      }
      if (code === "OK") await this.files.putRecord("memory-entry", memoryEntryKey(target), entry)
      receipt = { target, operation, code }
      await this.files.putRecord(exceptionOperations, operation_id, receipt)
    }
    await this.files.putRecord(exceptionOperations, pendingOperation, {})
    return receipt.code
  }

  saveUserMemory(expected: string, markdown: string, reviewId?: string): Promise<SavedMemoryMarkdown> {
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
      const observed = await this.rememberDecisions(current, records)
      const saved = await this.files.saveUserMemory(expected, markdown)
      if (saved.code !== "CONFLICT") await this.rememberDecisions(saved.markdown, observed)
      return saved
    })
  }

  private async rememberDecisions(markdown: string, records?: StoredEntry[]): Promise<StoredEntry[]> {
    const blocks = documentBlocks(markdown)
    const observed: StoredEntry[] = []
    for (const entry of records ?? await this.files.listRecords<StoredEntry>("memory-entry")) {
      const key = memoryEntryKey(entry)
      const updated = observedEntry(entry, blocks.get(key))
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
    if (!ID.test(abilityId) || !ID.test(entryId) || !text.trim()) return { code: "INVALID_INPUT" }
    try {
      return await this.serialize(async () => {
        const target = { scope: "ability", ability_id: abilityId, entry_id: entryId } as const
        const { markdown: document } = await this.files.readUserMemory()
        const current = await this.readEntry(target, document)
        if (!current) return { code: "REF_NOT_FOUND" }
        if (!current.active) return { code: "CONFLICT" }
        const view = entryView(current)
        if (view.text === text && view.corrected_by_user) return { code: "REPLAYED", entry: view }
        if (view.text !== expectedText) return { code: "CONFLICT" }
        const entry = { ...current, user_text: text, corrected_by_user: true }
        const markdown = replaceBlock(document, entryBlock(document, entry), renderEntry(entry))
        if (Buffer.byteLength(JSON.stringify(markdown)) > memoryMarkdownLimit) return { code: "MEMORY_TOO_LARGE" }
        const saved = await this.files.saveUserMemory(document, markdown)
        if (saved.code === "CONFLICT") return saved
        await this.files.putRecord("memory-entry", memoryEntryKey(target), entry)
        return { code: saved.code, entry: entryView(entry) }
      })
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  async applyReview(notificationId: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    try { return await this.serialize(() => this.applyReviewOnce(notificationId, edits)) }
    catch (error) { return error instanceof Conflict ? { code: "CONFLICT" } : { code: "STORE_UNAVAILABLE" } }
  }

  private async applyReviewOnce(id: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = await this.files.getRecord<ReviewPlan>("memory-entry-review", id)
      if (saved && !isDeepStrictEqual(edits, saved.edits)) return { code: "CONFLICT" }
      if (saved?.applied) return { code: "OK", changed_entries: saved.changed_entries }
      const { markdown } = await this.files.readUserMemory()
      if (saved && await reviewPublished(this.files, id, saved, markdown)) return await this.finishPublished(id, saved)

      // 全批只有一次正文发布。若基线已变，用最新段落重新应用本批的原文比较。
      const plan = await this.plan(edits, markdown, !!saved || attempt > 0)
      if (!plan) return { code: "CONFLICT", prepared: false }
      if ("code" in plan) return plan
      const top = plan.documents[0]
      const savePlan = () => this.files.putRecord("memory-entry-review", id, plan)
      if (top || saved?.documents.length) {
        const next = top?.markdown ?? markdown
        if (next !== markdown && Buffer.byteLength(JSON.stringify(next)) > memoryMarkdownLimit)
          return { code: "MEMORY_TOO_LARGE" }
        const result = await this.files.saveReviewMemory(id, markdown, next, savePlan)
        if (result.code === "CONFLICT") continue
      } else await savePlan()
      return await this.finishPublished(id, plan)
    }
    if (await this.files.getRecord<ReviewPlan>("memory-entry-review", id)) return { code: "CONFLICT" }
    return { code: "CONFLICT", prepared: false }
  }

  private async finishPublished(id: string, plan: ReviewPlan): Promise<ApplyResult> {
    if (plan.documents.length) {
      plan = { ...plan, documents: [] }
      await this.files.putRecord("memory-entry-review", id, plan)
    }
    const { markdown } = await this.files.readUserMemory()
    for (const entry of plan.entries) {
      const key = memoryEntryKey(entry)
      const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
      if ((previous?.user_operations?.length ?? 0) > (entry.user_operations?.length ?? 0)) continue
      const updated = observedEntry(entry, entryBlock(markdown, entry))
      if (!isDeepStrictEqual(previous, updated)) await this.files.putRecord("memory-entry", key, updated)
    }
    await this.files.putRecord("memory-entry-review", id, { ...plan, entries: [], applied: true })
    return { code: "OK", changed_entries: plan.changed_entries }
  }

  private async plan(edits: VerifiedMemoryEdit[], markdown: string, rebasing: boolean): Promise<ReviewPlan | UnpreparedReview | undefined> {
    const plan: ReviewPlan = { edits, documents: [], entries: [], changed_entries: 0, applied: false }
    // 工单原件的引用保存在 sources。正文只接受偏好和适用场景。
    if (edits.some(edit => "text" in edit && /\]\((?:(?:\.\.?\/)?notes\/[\w-]+\.json|\/api\/memory\/notes\/[\w-]+)\)/.test(edit.text)))
      return { code: "INVALID_INPUT", prepared: false }
    const current = await this.rememberDecisions(markdown)
    const entries = new Map(current.map(entry => [memoryEntryKey(entry), entry]))
    const titles = new Map(current.flatMap(entry =>
      entry.scope === "ability" && entry.ability_title ? [[entry.ability_id, entry.ability_title] as const] : []))
    for (const edit of edits) {
      if (edit.scope === "ability" && edit.ability_title?.trim() && !titles.has(edit.ability_id))
        titles.set(edit.ability_id, edit.ability_title)
    }
    let draft = markdown

    for (const edit of edits) {
      const key = memoryEntryKey(edit)
      let previous = entries.get(key)
      const title = edit.scope === "ability" ? titles.get(edit.ability_id) : undefined
      if (edit.scope === "ability" && !title) return
      const tracked = entryBlock(draft, edit)
      let oldBlock = tracked
      if (!previous && tracked) return
      const at = lastSpokenAt(edit.sources)
      const previousAt = previous?.supported_at ?? null
      let updated: StoredEntry
      if ("action" in edit) {
        if (!previous?.exception) return { code: "INVALID_INPUT", prepared: false }
        if ((previous.user_text ?? previous.text) !== edit.expected_text) {
          if (rebasing) continue
          return { code: "CONFLICT", prepared: false }
        }
        const active = edit.action === "reactivate"
        const lastDecision = previous.state_changed_at ?? previousAt
        if (at === null || !newerThan(at, lastDecision) ||
            !active && previousAt !== null && !newerThan(at, previousAt)) continue
        updated = { ...previous, ...mergeSources(previous, edit), active, state_changed_at: at }
      } else {
        if (!tracked && edit.expected_text !== null) {
          oldBlock = handwrittenBlock(draft, edit.expected_text)
          if (oldBlock && previous) previous = { ...previous, active: true, corrected_by_user: true, user_text: edit.expected_text }
          if (!oldBlock && !previous) {
            if (rebasing) continue
            return
          }
        }
        const previousText = previous?.user_text ?? previous?.text
        if (previous?.active === false || previous?.corrected_by_user && edit.expected_text !== previousText) continue
        if (previous && edit.exception && !isDeepStrictEqual(edit.exception, previous.exception)) return
        if (!previous && edit.expected_text === null && repeatsUserDecision(edit, current)) continue
        const unchanged = previousText === edit.text
        const stateChangedAt = previous?.state_changed_at
        const newer = newerThan(at, previousAt) && (!stateChangedAt || newerThan(at, stateChangedAt))
        const textChanges = !previous || !unchanged && newer
        if (previous && textChanges && edit.expected_text !== previousText) {
          if (rebasing) continue
          return
        }
        const supportsCurrent = unchanged && (newer || previousAt === null)
        const exception = previous?.exception ?? edit.exception
        const retained = textChanges ? undefined : previous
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
        updated = edit.scope === "global" ? { ...entry, scope: "global" }
          : { ...entry, scope: "ability", ability_id: edit.ability_id, ability_title: title }
      }
      entries.set(key, updated)
      plan.entries.push(updated)
      const changed = "action" in edit ? previous?.active !== updated.active : changesEntry(previous, updated)
      if (changed) plan.changed_entries++
      if (!previous || tracked !== oldBlock || updated.active !== previous.active ||
          (updated.user_text ?? updated.text) !== (previous.user_text ?? previous.text))
        draft = replaceBlock(draft, oldBlock, renderEntry(updated))
    }

    const exceptions = [...entries.values()].filter(entry => entry.exception)
    for (const entry of plan.entries) {
      if (!entry.exception) continue
      const rule = entries.get(memoryEntryKey(entry.exception.rule))
      if (!rule || rule.exception) return
      if (exceptions.some(other => other !== entry && other.scope === entry.scope &&
          (entry.scope === "global" || other.scope === "ability" && other.ability_id === entry.ability_id) &&
          isDeepStrictEqual(other.exception, entry.exception))) return
    }
    if (draft !== markdown) plan.documents.push({ expected: markdown, markdown: draft, uses_staging: true })
    return plan
  }
}
