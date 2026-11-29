import { isDeepStrictEqual } from "node:util"
import { Conflict, type Files } from "./files.ts"
import { compareTimestamps } from "./message-tools.ts"
import type { MemoryEdit, MemoryEntry, MemorySource, VerifiedMemoryEdit } from "./memory-types.ts"
import type { StoreError } from "./types.ts"

type StoredEntry = MemoryEntry & { supported_at: string | null }
type DocumentWrite = { ability_id?: string; expected: string; markdown: string; uses_staging?: true }
type ReviewPlan = {
  edits: VerifiedMemoryEdit[]
  documents: DocumentWrite[]
  entries: StoredEntry[]
  changed_entries: number
  applied: boolean
}
type ApplyResult = { code: "OK"; changed_entries: number } | { code: "CONFLICT"; prepared?: false } |
  StoreError<"STORE_UNAVAILABLE" | "MEMORY_TOO_LARGE">

// 消息服务代理为 8 MiB 读回回执预留 1 KiB，其余由 JSON 正文字符串使用。
const memoryMarkdownLimit = 8 * 1024 * 1024 - 1024

export const memoryEntryKey = (entry: MemoryEntry | MemoryEdit) =>
  entry.scope === "global" ? `global:${entry.entry_id}` : `ability:${entry.ability_id}:${entry.entry_id}`
const sourceKey = (source: MemorySource) => `${source.note_id}:${source.kind}:${source.id}`
const changesEntry = (before: StoredEntry | undefined, after: StoredEntry): boolean =>
  before?.text !== after.text || before?.sources.length !== after.sources.length

function addBlock(document: string, block: string): string {
  return document + (document ? (document.endsWith("\n") ? "\n" : "\n\n") : "") + block + "\n"
}

function entryMarkers(id: string) {
  const marker = "memory-entry:" + id
  return { start: "<!-- " + marker + " -->", end: "<!-- /" + marker + " -->" }
}

function renderEntry(entry: MemoryEntry): string {
  const { start, end } = entryMarkers(entry.entry_id)
  const bullet = "- " + entry.text.replaceAll("\n", "\n  ")
  const notes = entry.scope === "ability"
    ? "\n  - 来源 " + entry.note_ids.map(id => `[${id}](../notes/${id}.json)`).join("、")
    : ""
  return `${start}\n${bullet}${notes}\n${end}`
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
  const from = document.indexOf(start)
  if (from < 0) return
  const to = document.indexOf(end, from + start.length)
  return to >= 0 ? document.slice(from, to + end.length) : undefined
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
    if (top.expected.includes(block)) continue
    if (!top.uses_staging && current.includes(block)) continue
    const before = entryBlock(top.expected, entry.entry_id)
    if (entryBlock(current, entry.entry_id) !== before) {
      skipped.add(entry)
      continue
    }
    markdown = before ? markdown.replace(before, () => block) : addBlock(markdown, block)
  }
  return { markdown, skipped }
}

function lastSpokenAt(sources: MemorySource[]): string | null {
  let latest: string | null = null
  for (const { occurred_at } of sources) {
    if (!occurred_at || !/(?:Z|[+-]\d{2}:?\d{2})$/.test(occurred_at) || !Number.isFinite(Date.parse(occurred_at))) continue
    if (latest === null || compareTimestamps(occurred_at, latest) > 0) latest = occurred_at
  }
  return latest
}

export class MemoryEntries {
  private files: Files
  constructor(files: Files) { this.files = files }

  async list(): Promise<MemoryEntry[]> {
    const entries = await this.files.listRecords<StoredEntry>("memory-entry")
    const top = entries.some(entry => entry.scope === "global" && entry.active)
      ? (await this.files.readUserMemory()).markdown : ""
    return entries.map(({ supported_at, ...entry }) =>
      entry.scope === "global" && entry.active && !top.includes(renderEntry(entry))
        ? { ...entry, active: false, corrected_by_user: true } : entry)
  }

  async applyReview(notificationId: string, edits: VerifiedMemoryEdit[]): Promise<ApplyResult> {
    try {
      const saved = await this.files.getRecord<ReviewPlan>("memory-entry-review", notificationId)
      if (saved) {
        if (!isDeepStrictEqual(edits, saved.edits)) return { code: "CONFLICT" }
        return await this.publishPlan(notificationId, saved, false)
      }
      // 工作台刚保存时，按最新顶层正文重做一次计划。此时本批尚未写入。
      for (let attempt = 0; attempt < 2; attempt++) {
        const plan = await this.plan(edits)
        if (!plan) break
        const result = await this.publishPlan(notificationId, plan, true)
        if (result.code !== "CONFLICT") return result
      }
      return { code: "CONFLICT", prepared: false }
    } catch (error) {
      return { code: error instanceof Conflict ? "CONFLICT" : "STORE_UNAVAILABLE" }
    }
  }

  private async publishPlan(id: string, plan: ReviewPlan, fresh: boolean): Promise<ApplyResult> {
    if (plan.applied) return { code: "OK", changed_entries: plan.changed_entries }
    const oldTop = plan.documents.find(doc => doc.ability_id === undefined)
    let top = oldTop
    if (top?.uses_staging && !(await this.files.hasStagedUserMemory(id))) {
      top = undefined
    } else if (top && !fresh) {
      const { markdown: current } = await this.files.readUserMemory()
      if (current !== top.expected && (top.uses_staging || current !== top.markdown)) {
        const { markdown, skipped } = rebaseTop(top, plan.entries, current)
        top = { expected: current, markdown, uses_staging: true }
        plan = {
          ...plan,
          entries: plan.entries.filter(entry => !skipped.has(entry)),
          changed_entries: plan.changed_entries - skipped.size,
        }
      }
    }
    if (top && !top.uses_staging) top = { ...top, uses_staging: true }
    if (top !== oldTop) plan = {
      ...plan, documents: plan.documents.flatMap(doc => doc !== oldTop ? [doc] : top ? [top] : []),
    }
    const savePlan = fresh || top !== oldTop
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
      if (!fresh) {
        const previous = await this.files.getRecord<StoredEntry>("memory-entry", key)
        if (isDeepStrictEqual(previous, entry)) continue
        // 只补来源的条目从未改过正文。用户已改正文时，舍弃待补的来源。
        if (entry.scope === "global" && previous?.text === entry.text) {
          currentTop ??= (await this.files.readUserMemory()).markdown
          if (!currentTop.includes(renderEntry(entry))) {
            if (changesEntry(previous, entry)) changed_entries--
            continue
          }
        }
      }
      await this.files.putRecord("memory-entry", key, entry)
    }
    await this.files.putRecord("memory-entry-review", id, { ...plan, entries: [], changed_entries, applied: true })
    return { code: "OK", changed_entries }
  }

  private async plan(edits: VerifiedMemoryEdit[]): Promise<ReviewPlan | undefined> {
    const plan: ReviewPlan = { edits, documents: [], entries: [], changed_entries: 0, applied: false }
    if (!edits.length) return plan
    const current = await this.files.listRecords<StoredEntry>("memory-entry")
    const entries = new Map(current.map(entry => [memoryEntryKey(entry), entry]))
    const titles = new Map(current.flatMap(entry =>
      entry.scope === "ability" && entry.ability_title ? [[entry.ability_id, entry.ability_title] as const] : []))
    const { markdown } = await this.files.readUserMemory()
    const top = { expected: markdown, markdown }
    const abilities = new Map<string, DocumentWrite>()

    for (const edit of edits) {
      const key = memoryEntryKey(edit)
      const previous = entries.get(key)
      if (previous?.corrected_by_user) continue

      let document: DocumentWrite = top
      let title: string | undefined
      if (edit.scope === "ability") {
        const { ability_id } = edit
        title = titles.get(ability_id) ?? edit.ability_title
        if (!title?.trim()) return
        titles.set(ability_id, title)
        let draft = abilities.get(ability_id)
        if (!draft) {
          const original = await this.files.readMemoryAbility(ability_id)
          draft = { ability_id, expected: original, markdown: original }
          abilities.set(ability_id, draft)
        }
        document = draft
      }

      const oldBlock = previous && renderEntry(previous)
      if (oldBlock && !document.markdown.includes(oldBlock)) continue
      const at = lastSpokenAt(edit.sources)
      const previousAt = previous?.supported_at ?? null
      const unchanged = previous?.text === edit.text
      const newer = at !== null && previousAt !== null && compareTimestamps(at, previousAt) > 0
      const textChanges = !previous || !unchanged && newer
      if (textChanges && edit.expected_text !== (previous?.text ?? null)) return
      const supportsCurrent = unchanged && (newer || previousAt === null)
      const sources = new Map((previous?.sources ?? []).map(source => [sourceKey(source), source]))
      for (const source of [...edit.sources, ...(edit.history_sources ?? [])])
        if (!sources.has(sourceKey(source))) sources.set(sourceKey(source), source)
      const entry = {
        entry_id: edit.entry_id,
        text: textChanges ? edit.text : previous.text,
        note_ids: [...new Set([...(previous?.note_ids ?? []), ...edit.note_ids])],
        sources: [...sources.values()],
        supported_at: textChanges || supportsCurrent ? at : previousAt,
        corrected_by_user: false,
        active: true,
      }
      const updated: StoredEntry = edit.scope === "global" ? { ...entry, scope: "global" }
        : { ...entry, scope: "ability", ability_id: edit.ability_id, ability_title: title }
      entries.set(key, updated)
      plan.entries.push(updated)
      if (changesEntry(previous, updated)) plan.changed_entries++
      if (updated.scope === "ability" && title) {
        top.markdown = addAbilityLink(top.markdown, updated.ability_id, title)
        if (!document.markdown) document.markdown = `# ${title}\n`
      }
      const block = renderEntry(updated)
      document.markdown = oldBlock ? document.markdown.replace(oldBlock, () => block) : addBlock(document.markdown, block)
    }

    plan.documents = [...abilities.values(), top].filter(doc => doc.markdown !== doc.expected)
    return plan
  }
}
