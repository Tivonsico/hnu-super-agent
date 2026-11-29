import { isDeepStrictEqual } from "node:util"
import { Conflict, ID, type Files, type SavedMemoryMarkdown } from "../../execution-layer/exe-part/hnu-execution/src/files.ts"
import { compareTimestamps } from "../../execution-layer/exe-part/hnu-execution/src/message-tools.ts"
import type { MemoryEntry, MemoryEntryRef, MemorySource, MemoryStateOperation, VerifiedMemoryEdit, VerifiedMemoryTextEdit } from "./memory-types.ts"
import type { StoreError } from "../../execution-layer/exe-part/hnu-execution/src/types.ts"

type StoredEntry = MemoryEntry & { supported_at: string | null; user_text?: string }
export type MemoryEntrySelection = { scope: "global" } | { scope: "ability"; ability_id: string }
type DocumentWrite = { ability_id?: string; expected: string; markdown: string; uses_staging?: true }
type ReviewPlan = {
  edits: VerifiedMemoryEdit[]
  documents: DocumentWrite[]
  entries: StoredEntry[]
  changed_entries: number
  changed_entry_keys?: string[]
  applied: boolean
}
type UnpreparedReview = { code: "INVALID_INPUT" | "CONFLICT"; prepared: false }
type ApplyResult = { code: "OK"; changed_entries: number } | UnpreparedReview | { code: "CONFLICT" } |
  StoreError<"STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">
type CorrectionResult = { code: "OK" | "REPLAYED"; entry: MemoryEntry } |
  StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE">
type ExceptionResult = CorrectionResult | StoreError<"MEMORY_TOO_LARGE">
type ExceptionOperation = { target: MemoryEntryRef; operation: MemoryStateOperation }
type PendingExceptionOperation = ExceptionOperation & { before: string | null; entry: StoredEntry }
type FinishedExceptionOperation = ExceptionOperation & { code: "OK" | "CONFLICT" }
const exceptionOperations = "memory-exception-operation"
const pendingOperation = "$pending"

// 消息服务代理为 8 MiB 读回回执预留 1 KiB，其余由 JSON 正文字符串使用。
const memoryMarkdownLimit = 8 * 1024 * 1024 - 1024

export const memoryEntryKey = (entry: MemoryEntryRef) =>
  entry.scope === "global" ? `global:${entry.entry_id}` : `ability:${entry.ability_id}:${entry.entry_id}`
const sourceKey = (source: MemorySource) => `${source.note_id}:${source.kind}:${source.id}`
const changesEntry = (before: StoredEntry | undefined, after: StoredEntry): boolean =>
  before?.text !== after.text || before?.sources.length !== after.sources.length

function addBlock(document: string, block: string): string {
  return document + (document ? (document.endsWith("\n") ? "\n" : "\n\n") : "") + block + "\n"
}

function entryMarkers(id: string) {
  const marker = "memory-entry:" + id
  return { start: "<!-- " + marker, end: "<!-- /" + marker + " -->" }
}

const correctedMarker = "<!-- corrected-by-user -->\n"
const abilitySources = "\n  - 来源 "

function renderEntry(entry: MemoryEntry & { user_text?: string }): string {
  const { start, end } = entryMarkers(entry.entry_id)
  const corrected = entry.scope === "ability" && entry.corrected_by_user ? correctedMarker : ""
  if (!entry.active) return `${start} inactive -->\n${corrected}${end}`
  const bullet = "- " + (entry.user_text ?? entry.text).replaceAll("\n", "\n  ")
  const notes = entry.scope === "ability"
    ? abilitySources + entry.note_ids.map(id => `[${id}](../notes/${id}.json)`).join("、")
    : ""
  const exception = entry.exception
    ? " exception=" + JSON.stringify({
      applies_when: entry.exception.applies_when, rule: memoryEntryKey(entry.exception.rule),
    }).replaceAll(">", "\\u003e")
    : ""
  return `${start}${exception} -->\n${corrected}${bullet}${notes}\n${end}`
}

const abilityTarget = (id: string) => "abilities/" + id + ".md"

function addAbilityLink(document: string, id: string, title: string): string {
  const target = abilityTarget(id)
  if (document.includes(`](${target})`)) return document
  const label = title.replace(/[\\\[\]]/g, "\\$&")
  return addBlock(document, `- [${label}](${target})`)
}

function entryBlock(document: string, id: string): string | undefined {
  const { start, end } = entryMarkers(id)
  const first = new RegExp(`^${start}(?: inactive| exception=[^\\r\\n]*)? -->\\r?$`, "m").exec(document)
  if (!first) return
  const last = new RegExp(`^${end}\\r?$`, "gm")
  last.lastIndex = first.index + first[0].length
  const closing = last.exec(document)
  return closing ? document.slice(first.index, closing.index + end.length) : undefined
}

const lf = (text: string) => text.replaceAll("\r\n", "\n")
const sameBlock = (a: string | undefined, b: string | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && lf(a) === lf(b))
const inactiveBlock = (block: string): boolean =>
  block.slice(0, block.indexOf("\n")).trimEnd().endsWith(" inactive -->")

function globalText(block: string | undefined): string | null {
  if (!block || inactiveBlock(block)) return null
  const normalized = lf(block)
  const body = normalized.slice(normalized.indexOf("\n") + 1, normalized.lastIndexOf("\n"))
  const text = body.startsWith("- ") ? body.slice(2).replaceAll("\n  ", "\n") : body
  return text.trim() ? text : null
}

function globalDecision(entry: StoredEntry, block: string | undefined): StoredEntry {
  if (sameBlock(block, renderEntry(entry))) return entry
  const text = globalText(block)
  const active = text !== null
  const user_text = text ?? entry.user_text
  return entry.corrected_by_user && entry.active === active && entry.user_text === user_text ? entry
    : { ...entry, corrected_by_user: true, active, user_text }
}

function restoresProtectedGlobal(edit: VerifiedMemoryTextEdit, entries: StoredEntry[]): boolean {
  if (edit.scope !== "global") return false
  const text = edit.text.trim()
  return entries.some(entry => {
    if (!isDeepStrictEqual(edit.exception?.rule, entry.exception?.rule)) return false
    if (edit.exception?.applies_when === entry.exception?.applies_when &&
        (text === entry.text.trim() || text === entry.user_text?.trim())) return true
    if (edit.distinct_from?.includes(entry.entry_id)) return false
    return edit.sources.some(source => entry.sources.some(previous => source.kind === previous.kind && source.id === previous.id))
  })
}

function readAbilityEntry(document: string, id: string) {
  const block = entryBlock(document, id)
  if (!block) return
  let body = block.slice(block.indexOf("\n") + 1)
  const corrected_by_user = body.startsWith(correctedMarker)
  if (corrected_by_user) body = body.slice(correctedMarker.length)
  if (inactiveBlock(block)) return { block, text: null, corrected_by_user }
  const end = body.lastIndexOf(abilitySources)
  if (!body.startsWith("- ") || end < 0) return
  return { block, text: body.slice(2, end).replaceAll("\n  ", "\n"), corrected_by_user }
}

function isCorrectedAbilityEntry(document: string, id: string): boolean {
  return readAbilityEntry(document, id)?.corrected_by_user === true
}

function publishedEntry(entries: StoredEntry[], key: string, block: string): StoredEntry | undefined {
  return entries.find(entry => memoryEntryKey(entry) === key && sameBlock(renderEntry(entry), block))
}

function entryView(entry: StoredEntry): MemoryEntry {
  const { supported_at, user_text, ...view } = entry
  return user_text === undefined || user_text === view.text ? view
    : { ...view, text: user_text, previous_text: view.text }
}

function rebaseTop(top: DocumentWrite, entries: StoredEntry[], current: string) {
  let markdown = current
  const skipped = new Set<StoredEntry>()
  for (const entry of entries) {
    if (entry.scope === "ability") {
      const link = "](" + abilityTarget(entry.ability_id) + ")"
      if (!top.expected.includes(link) && entry.ability_title)
        markdown = addAbilityLink(markdown, entry.ability_id, entry.ability_title)
      continue
    }
    const block = renderEntry(entry)
    const before = entryBlock(top.expected, entry.entry_id)
    const present = entryBlock(current, entry.entry_id)
    if (sameBlock(before, block) || (!top.uses_staging && sameBlock(present, block))) continue
    if (!sameBlock(present, before)) {
      skipped.add(entry)
      continue
    }
    markdown = present ? markdown.replace(present, () => block) : addBlock(markdown, block)
  }
  return { markdown, skipped }
}

function rebaseAbility(doc: DocumentWrite, entries: StoredEntry[], current: string): DocumentWrite {
  if (current === doc.expected || current === doc.markdown) return doc
  let markdown = current
  for (const entry of entries) {
    if (entry.scope !== "ability" || entry.ability_id !== doc.ability_id) continue
    const after = renderEntry(entry)
    const before = entryBlock(doc.expected, entry.entry_id)
    const present = entryBlock(current, entry.entry_id)
    if (after === before || present === after) continue
    if (present !== before) throw new Conflict()
    markdown = present ? markdown.replace(present, () => after) : addBlock(markdown, after)
  }
  return { ...doc, expected: current, markdown }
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

  readGlobalMemory(): Promise<{ markdown: string; exceptions: MemoryEntry[] }> {
    return this.serialize(async () => {
      const { markdown } = await this.files.readUserMemory()
      const entries = await this.listEntries({ scope: "global" }, markdown)
      return { markdown, exceptions: entries.filter(entry => entry.exception) }
    })
  }

  private async listEntries(selection?: MemoryEntrySelection, markdown?: string): Promise<MemoryEntry[]> {
    const records = await this.files.listRecords<StoredEntry>("memory-entry")
    const entries = records.filter(entry => !selection || entry.scope === selection.scope &&
      (entry.scope === "global" || selection.scope === "ability" && entry.ability_id === selection.ability_id))
    const top = markdown ?? (entries.some(entry => entry.scope === "global") ? (await this.files.readUserMemory()).markdown : undefined)
    const abilities = new Map<string, string>()
    const views: MemoryEntry[] = []
    let pendingEntries: Promise<StoredEntry[]> | undefined
    for (const entry of entries) {
      let document = top ?? ""
      if (entry.scope === "ability") {
        document = abilities.get(entry.ability_id) ?? await this.files.readMemoryAbility(entry.ability_id)
        abilities.set(entry.ability_id, document)
      }
      const observed = await this.observeEntry(entry, document, () => pendingEntries ??= this.pendingReviewEntries(top))
      views.push(entryView(observed))
    }
    return views
  }

  private async observeEntry(entry: StoredEntry, document: string, pending: () => Promise<StoredEntry[]>): Promise<StoredEntry> {
    const current = entry.scope === "ability" ? readAbilityEntry(document, entry.entry_id) : undefined
    const block = current?.block ?? entryBlock(document, entry.entry_id)
    if (current?.corrected_by_user)
      return { ...entry, text: current.text ?? entry.text, active: current.text !== null, corrected_by_user: true }
    if (block && !entry.corrected_by_user && !sameBlock(block, renderEntry(entry)))
      entry = publishedEntry(await pending(), memoryEntryKey(entry), block) ?? entry
    return entry.scope === "global" ? globalDecision(entry, block) : entry
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    return this.files.serializeMemoryEntries(async () => {
      await this.finishExceptionOperation()
      return work()
    })
  }

  async setExceptionState(target: MemoryEntryRef, operation: MemoryStateOperation, occurred_at: string): Promise<ExceptionResult> {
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
        const previous = await this.files.getRecord<StoredEntry>("memory-entry", memoryEntryKey(target))
        if (!previous) return { code: "REF_NOT_FOUND" }
        if (!previous.exception) return { code: "INVALID_INPUT" }
        const document = await this.readDocument(target)
        const observed = await this.observeEntry(previous, document, () =>
          this.pendingReviewEntries(target.scope === "global" ? document : undefined))
        const view = entryView(observed)
        if (receipt) return { code: "REPLAYED", entry: view }
        if (view.text !== expected_text) return { code: "CONFLICT" }
        const entry = {
          ...observed, active: action === "reactivate", corrected_by_user: true,
          user_operations: [...(observed.user_operations ?? []), { action, operation_id, occurred_at }],
        }
        const before = entryBlock(document, target.entry_id)
        if (target.scope === "global" &&
            Buffer.byteLength(JSON.stringify(this.updateDocument(document, before, entry))) > memoryMarkdownLimit)
          return { code: "MEMORY_TOO_LARGE" }
        await this.files.putRecord(exceptionOperations, pendingOperation, { ...request, before: before ?? null, entry })
        const code = await this.finishExceptionOperation()
        return code === "OK" ? { code, entry: entryView(entry) } : { code: "CONFLICT" }
      })
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  private readDocument(target: MemoryEntryRef): Promise<string> {
    return target.scope === "ability" ? this.files.readMemoryAbility(target.ability_id)
      : this.files.readUserMemory().then(result => result.markdown)
  }

  private updateDocument(document: string, block: string | undefined, entry: StoredEntry): string {
    const after = renderEntry(entry)
    return block ? document.replace(block, () => after) : addBlock(document, after)
  }

  private async finishExceptionOperation(): Promise<"OK" | "CONFLICT" | undefined> {
    const pending = await this.files.getRecord<PendingExceptionOperation>(exceptionOperations, pendingOperation)
    if (!pending?.operation) return
    const { target, operation, before, entry } = pending
    const { operation_id } = operation
    let receipt = await this.files.getRecord<FinishedExceptionOperation>(exceptionOperations, operation_id)
    if (!receipt) {
      const document = await this.readDocument(target)
      const block = entryBlock(document, target.entry_id)
      let code: FinishedExceptionOperation["code"] = "CONFLICT"
      if (sameBlock(block, renderEntry(entry))) code = "OK"
      else if (sameBlock(block, before ?? undefined)) {
        const markdown = this.updateDocument(document, block, entry)
        const saved = target.scope === "global" ? await this.files.saveUserMemory(document, markdown)
          : await this.files.saveMemoryAbility(target.ability_id, document, markdown)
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
      const top = reviewId && plan ? await this.unpublishedTop(reviewId, plan, current) : undefined
      const observed = await this.rememberGlobalDecisions(current, top ? undefined : plan)
      if (observed.some(entry => entry.scope === "global" && entry.exception &&
          (!entry.active || entry.user_operations?.length) &&
          entry.active !== (globalText(entryBlock(markdown, entry.entry_id)) !== null)))
        return { code: "CONFLICT" }
      const saved = await this.files.saveUserMemory(expected, markdown)
      if (saved.code !== "CONFLICT") await this.rememberGlobalDecisions(saved.markdown, undefined, observed)
      return saved
    })
  }

  private async rememberGlobalDecisions(markdown: string, published?: ReviewPlan, records?: StoredEntry[]): Promise<StoredEntry[]> {
    const entries = new Map((records ?? await this.files.listRecords<StoredEntry>("memory-entry"))
      .map(entry => [memoryEntryKey(entry), entry]))
    // 批次可能已发布正文，但还没补齐条目。用实际发布过的版本识别手改。
    if (published && !published.applied) for (const entry of published.entries) {
      if (entry.scope !== "global") continue
      const key = memoryEntryKey(entry)
      const previous = entries.get(key)
      if (!previous?.corrected_by_user && (previous?.text !== entry.text || previous?.active !== entry.active)) entries.set(key, entry)
    }
    const observed: StoredEntry[] = []
    for (const entry of entries.values()) {
      const updated = entry.scope === "global" ? globalDecision(entry, entryBlock(markdown, entry.entry_id)) : entry
      if (updated !== entry) await this.files.putRecord("memory-entry", memoryEntryKey(entry), updated)
      observed.push(updated)
    }
    return observed
  }

  private async unpublishedTop(id: string, plan: ReviewPlan, markdown: string): Promise<DocumentWrite | undefined> {
    const top = plan.documents.find(doc => doc.ability_id === undefined)
    if (top && (top.uses_staging ? await this.files.hasStagedUserMemory(id) : markdown !== top.markdown)) return top
  }

  private async pendingReviewEntries(markdown?: string): Promise<StoredEntry[]> {
    const entries: StoredEntry[] = []
    for (const id of await this.files.recordIds("memory-entry-review")) {
      const plan = await this.files.getRecord<ReviewPlan>("memory-entry-review", id)
      if (!plan || plan.applied) continue
      const publishedTop = markdown !== undefined && !await this.unpublishedTop(id, plan, markdown)
      entries.push(...plan.entries.filter(entry => entry.scope === "ability" || publishedTop))
    }
    return entries
  }

  async correctAbilityEntry(abilityId: string, entryId: string, expectedText: string, text: string): Promise<CorrectionResult> {
    if (!ID.test(abilityId) || !ID.test(entryId) || !text.trim()) return { code: "INVALID_INPUT" }
    try {
      return await this.serialize(async () => {
        const key = memoryEntryKey({ scope: "ability", ability_id: abilityId, entry_id: entryId })
        const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
        if (!previous) return { code: "REF_NOT_FOUND" }
        const document = await this.files.readMemoryAbility(abilityId)
        const current = readAbilityEntry(document, entryId)
        if (!current || current.text === null) return { code: "CONFLICT" }
        const replay = current.text === text && current.corrected_by_user
        if (!replay && current.text !== expectedText) return { code: "CONFLICT" }
        let published = previous
        if (!current.corrected_by_user && current.block !== renderEntry(previous)) {
          const matched = publishedEntry(await this.pendingReviewEntries(), key, current.block)
          if (!matched) return { code: "CONFLICT" }
          // 正文已由 Dreamer 发布。先补齐该版本的来源，再保存人工纠正。
          await this.files.putRecord("memory-entry", key, matched)
          published = matched
        }
        const { supported_at, ...stored } = published
        const entry = { ...stored, text, corrected_by_user: true }
        if (replay) return { code: "REPLAYED", entry }
        // 在同一次发布中保存正文和人工标记。
        const markdown = document.replace(current.block, () => renderEntry(entry))
        const saved = await this.files.saveMemoryAbility(abilityId, document, markdown)
        return saved.code === "CONFLICT" ? saved : { code: saved.code, entry }
      })
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  applyReview(notificationId: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    return this.serialize(() => this.applyReviewOnce(notificationId, edits))
  }

  private async applyReviewOnce(notificationId: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    try {
      // 磁盘正文变化时，重读已保存的计划和最新基线。
      for (let attempt = 0; attempt < 2; attempt++) {
        const saved = await this.files.getRecord<ReviewPlan>("memory-entry-review", notificationId)
        if (saved && !isDeepStrictEqual(edits, saved.edits)) return { code: "CONFLICT" }
        const plan = saved ?? await this.plan(edits)
        if (!plan) break
        if ("code" in plan) return plan
        const result = await this.publishPlan(notificationId, plan, !saved)
        if (result.code !== "CONFLICT") return result
      }
      if (await this.files.getRecord<ReviewPlan>("memory-entry-review", notificationId)) return { code: "CONFLICT" }
      return { code: "CONFLICT", prepared: false }
    } catch (error) {
      return error instanceof Conflict ? { code: "CONFLICT" } : { code: "STORE_UNAVAILABLE" }
    }
  }

  private async publishPlan(id: string, plan: ReviewPlan, fresh: boolean): Promise<ApplyResult> {
    if (plan.applied) return { code: "OK", changed_entries: plan.changed_entries }
    const savedPlan = plan
    if (!fresh) plan = await this.protectAbilityCorrections(plan)
    const oldTop = plan.documents.find(doc => doc.ability_id === undefined)
    let top = oldTop
    if (!fresh) {
      const { markdown: current } = await this.files.readUserMemory()
      top = await this.unpublishedTop(id, plan, current)
      const observed = await this.rememberGlobalDecisions(current, top ? undefined : plan)
      const records = new Map(observed.map(entry => [memoryEntryKey(entry), entry]))
      const protectedGlobals = observed.filter(entry => entry.scope === "global" && entry.corrected_by_user)
      const proposed = new Map(plan.edits.map(edit => [memoryEntryKey(edit), edit]))
      const skipped = new Set(plan.entries.filter(entry => {
        if (entry.scope !== "global") return false
        const key = memoryEntryKey(entry)
        const previous = records.get(key)
        const edit = proposed.get(key)
        return previous?.corrected_by_user || !!(top && !previous && edit && !("action" in edit) &&
          restoresProtectedGlobal(edit, protectedGlobals))
      }))
      if (top && (current !== top.expected || skipped.size)) {
        const remaining = plan.entries.filter(entry => !skipped.has(entry))
        const rebased = rebaseTop(top, remaining, current)
        for (const entry of rebased.skipped) skipped.add(entry)
        const { markdown } = rebased
        top = { expected: current, markdown, uses_staging: true }
      }
      if (skipped.size) {
        let changed_entries = plan.changed_entries
        for (const entry of skipped) {
          const key = memoryEntryKey(entry)
          const differs = changesEntry(records.get(key), entry)
          if ((top || differs) && (plan.changed_entry_keys?.includes(key) ?? differs)) changed_entries--
        }
        plan = {
          ...plan,
          entries: plan.entries.filter(entry => !skipped.has(entry)),
          changed_entries,
        }
      }
    }
    if (top && !top.uses_staging) top = { ...top, uses_staging: true }
    if (top !== oldTop) plan = {
      ...plan, documents: plan.documents.flatMap(doc => doc !== oldTop ? [doc] : top ? [top] : []),
    }
    const savePlan = fresh || plan !== savedPlan
    const savePlanAndAbilities = async () => {
      if (savePlan) await this.files.putRecord("memory-entry-review", id, plan)
      for (const doc of plan.documents) {
        if (doc.ability_id === undefined) continue
        const saved = await this.files.saveMemoryAbility(doc.ability_id, doc.expected, doc.markdown)
        if (saved.code === "CONFLICT") throw new Conflict()
      }
    }
    if (top) {
      if (top.markdown !== top.expected && Buffer.byteLength(JSON.stringify(top.markdown)) > memoryMarkdownLimit)
        return { code: "MEMORY_TOO_LARGE" }
      // 先比较顶层基线，发布能力文档后才写入它的相对链接。
      const saved = await this.files.saveReviewMemory(id, top.expected, top.markdown, savePlanAndAbilities)
      if (saved.code === "CONFLICT") return saved
    } else if (savePlan || plan.documents.length) await savePlanAndAbilities()
    if (plan.documents.length) {
      // 正文已发布。恢复时只补条目和回执，保留此后保存的正文。
      plan = { ...plan, documents: [] }
      await this.files.putRecord("memory-entry-review", id, plan)
    }
    let changed_entries = plan.changed_entries
    let currentTop: string | undefined
    for (const entry of plan.entries) {
      const key = memoryEntryKey(entry)
      if (!fresh || entry.scope === "global") {
        const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
        if (isDeepStrictEqual(previous, entry)) continue
        if (entry.scope === "global") {
          currentTop ??= (await this.files.readUserMemory()).markdown
          const block = entryBlock(currentTop, entry.entry_id)
          // 只补来源的条目从未改过正文。用户已改正文时，舍弃待补的来源。
          if (previous?.text === entry.text && previous.active === entry.active &&
              (previous.corrected_by_user || globalDecision(previous, block) !== previous)) {
            const observed = globalDecision(previous, block)
            if (observed !== previous) await this.files.putRecord("memory-entry", key, observed)
            if (changesEntry(previous, entry) && (plan.changed_entry_keys?.includes(key) ?? true)) changed_entries--
            continue
          }
          await this.files.putRecord("memory-entry", key, globalDecision(entry, block))
          continue
        }
      }
      await this.files.putRecord("memory-entry", key, entry)
    }
    await this.files.putRecord("memory-entry-review", id, { ...plan, entries: [], changed_entries, applied: true })
    return { code: "OK", changed_entries }
  }

  private async protectAbilityCorrections(plan: ReviewPlan): Promise<ReviewPlan> {
    const current = new Map<string, string>()
    const entries: StoredEntry[] = []
    const stateEdits = new Set(plan.edits.filter(edit => "action" in edit).map(memoryEntryKey))
    let changed_entries = plan.changed_entries
    for (const entry of plan.entries) {
      if (entry.scope === "ability") {
        let markdown = current.get(entry.ability_id)
        if (markdown === undefined) {
          markdown = await this.files.readMemoryAbility(entry.ability_id)
          current.set(entry.ability_id, markdown)
        }
        if (isCorrectedAbilityEntry(markdown, entry.entry_id)) {
          const key = memoryEntryKey(entry)
          const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
          const counted = plan.changed_entry_keys?.includes(key) ?? changesEntry(previous, entry)
          const publishedState = stateEdits.has(key) && previous?.state_changed_at === entry.state_changed_at
          if (counted && !publishedState && !isDeepStrictEqual(previous, entry)) changed_entries--
          continue
        }
      }
      entries.push(entry)
    }

    const documents = plan.documents.flatMap(doc => {
      const markdown = doc.ability_id === undefined ? undefined : current.get(doc.ability_id)
      if (markdown === undefined) return [doc]
      const rebased = rebaseAbility(doc, entries, markdown)
      return rebased.markdown === rebased.expected ? [] : [rebased]
    })
    if (entries.length === plan.entries.length && documents.length === plan.documents.length &&
        documents.every((doc, index) => doc === plan.documents[index])) return plan
    return { ...plan, entries, documents, changed_entries }
  }

  private async plan(edits: VerifiedMemoryEdit[]): Promise<ReviewPlan | UnpreparedReview | undefined> {
    const changedEntryKeys: string[] = []
    const plan: ReviewPlan = { edits, documents: [], entries: [], changed_entries: 0, changed_entry_keys: changedEntryKeys, applied: false }
    const { markdown } = await this.files.readUserMemory()
    const current = await this.rememberGlobalDecisions(markdown)
    const protectedGlobals = current.filter(entry => entry.scope === "global" && entry.corrected_by_user)
    const entries = new Map(current.map(entry => [memoryEntryKey(entry), entry]))
    const titles = new Map(current.flatMap(entry =>
      entry.scope === "ability" && entry.ability_title ? [[entry.ability_id, entry.ability_title] as const] : []))
    for (const edit of edits) {
      if (edit.scope === "ability" && edit.ability_title?.trim() && !titles.has(edit.ability_id))
        titles.set(edit.ability_id, edit.ability_title)
    }
    const top = { expected: markdown, markdown }
    const abilities = new Map<string, DocumentWrite>()

    for (const edit of edits) {
      const key = memoryEntryKey(edit)
      const previous = entries.get(key)
      if ("action" in edit) {
        if (!previous?.exception) return { code: "INVALID_INPUT", prepared: false }
        if (previous.corrected_by_user || previous.text !== edit.expected_text)
          return { code: "CONFLICT", prepared: false }
      } else {
        if (previous?.corrected_by_user || previous?.active === false) continue
        if (!previous && restoresProtectedGlobal(edit, protectedGlobals)) continue
        if (previous && edit.exception && !isDeepStrictEqual(edit.exception, previous.exception)) return
      }

      let document: DocumentWrite = top
      let title: string | undefined
      if (edit.scope === "ability") {
        const { ability_id } = edit
        title = titles.get(ability_id)
        if (!title) return
        let draft = abilities.get(ability_id)
        if (!draft) {
          const original = await this.files.readMemoryAbility(ability_id)
          draft = { ability_id, expected: original, markdown: original }
          abilities.set(ability_id, draft)
        }
        document = draft
        if (isCorrectedAbilityEntry(document.markdown, edit.entry_id)) {
          if ("action" in edit) return { code: "CONFLICT", prepared: false }
          continue
        }
      }

      const oldBlock = previous && entryBlock(document.markdown, previous.entry_id)
      if (previous && !sameBlock(oldBlock, renderEntry(previous))) {
        if ("action" in edit) return { code: "CONFLICT", prepared: false }
        continue
      }
      const at = lastSpokenAt(edit.sources)
      const previousAt = previous?.supported_at ?? null
      let updated: StoredEntry
      if ("action" in edit) {
        if (!previous) return { code: "INVALID_INPUT", prepared: false }
        const active = edit.action === "reactivate"
        const lastDecision = previous.state_changed_at ?? previousAt
        if (at === null || !newerThan(at, lastDecision) ||
            !active && previousAt !== null && !newerThan(at, previousAt)) continue
        updated = { ...previous, ...mergeSources(previous, edit), active, state_changed_at: at }
      } else {
        const unchanged = previous?.text === edit.text
        const stateChangedAt = previous?.state_changed_at
        const newer = newerThan(at, previousAt) && (!stateChangedAt || newerThan(at, stateChangedAt))
        const textChanges = !previous || !unchanged && newer
        if (textChanges && edit.expected_text !== (previous?.text ?? null)) return
        const supportsCurrent = unchanged && (newer || previousAt === null)
        const exception = previous?.exception ?? edit.exception
        const entry = {
          entry_id: edit.entry_id,
          text: textChanges ? edit.text : previous.text,
          ...mergeSources(previous, edit),
          supported_at: textChanges || supportsCurrent ? at : previousAt,
          corrected_by_user: false,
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
      if (changed) {
        plan.changed_entries++
        changedEntryKeys.push(key)
      }
      if (updated.scope === "ability" && title) {
        top.markdown = addAbilityLink(top.markdown, updated.ability_id, title)
        if (!document.markdown) document.markdown = `# ${title}\n`
      }
      document.markdown = this.updateDocument(document.markdown, oldBlock, updated)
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
    plan.documents = [...abilities.values(), top].filter(doc => doc.markdown !== doc.expected)
    return plan
  }
}
