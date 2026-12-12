import { Conflict, type Files } from "../../execution-layer/core/src/files.ts"
import type { MemoryEntry, MemoryEntryRef, VerifiedMemoryEdit } from "./memory-types.ts"

export type StoredEntry = MemoryEntry & { supported_at: string | null; user_text?: string }
export type MarkdownBlock = { start: number; text: string }
export type DocumentWrite = { ability_id?: string; expected: string; markdown: string; uses_staging?: true }
export type ReviewPlan = {
  edits: VerifiedMemoryEdit[]
  documents: DocumentWrite[]
  entries: StoredEntry[]
  changed_entries: number
  applied: boolean
  index_lines?: Record<string, string | null>
}
export type DocumentMeta = {
  version: number
  index_lines: Record<string, string>
}

export const memoryEntryKey = (entry: MemoryEntryRef) =>
  entry.scope === "global" ? `global:${entry.entry_id}` : `ability:${entry.ability_id}:${entry.entry_id}`
export const abilityTarget = (abilityId: string) => `abilities/${abilityId}.md`

const lf = (text: string) => text.replaceAll("\r\n", "\n")
const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const escapeLinkLabel = (title: string) => title.replace(/[\\[\]]/g, "\\$&")

const CONTROL_TAG = /<\/?(?:hnu-context|hnu-turn|system-reminder)\b/i
const ENTRY_MARKER = /<!--\s*\/?memory-entry:/i
const NOTE_LINK = /\]\((?:(?:\.\.?\/)?notes\/[\w-]+\.json|\/api\/memory\/notes\/[\w-]+)\)/

export function validateUserMarkdown(markdown: string): string | undefined {
  if (CONTROL_TAG.test(markdown)) return "正文包含禁止的内部协议控制标签"
}

export function validateStructuredText(text: string, field: string, allowNoteLink = false): string | undefined {
  if (CONTROL_TAG.test(text)) return `${field}包含禁止的内部协议控制标签`
  if (ENTRY_MARKER.test(text)) return `${field}包含禁止的记忆条目注释标记`
  if (!allowNoteLink && NOTE_LINK.test(text)) return `${field}不能包含工单笔记链接`
}

function markedBlock(document: string, id: string): MarkdownBlock | undefined {
  const escaped = escapePattern(id)
  const pattern = new RegExp(`^<!-- memory-entry:${escaped}(?: inactive| exception=[^\\r\\n]*)? -->\\r?\\n[\\s\\S]*?^<!-- /memory-entry:${escaped} -->(?=\\r?$)`, "m")
  const match = pattern.exec(document)
  if (match) return { start: match.index, text: match[0] }
}

// 顶层 MEMORY.md 与能力文档内均以 entry_id 为标记；仅迁移旧单文件合入块时按 ability:<ability_id>:<entry_id> 定位。
export const entryBlock = (document: string, entry: MemoryEntryRef) => markedBlock(document, entry.entry_id)
export const inlineAbilityBlock = (document: string, entry: Extract<MemoryEntryRef, { scope: "ability" }>) =>
  markedBlock(document, memoryEntryKey(entry))

const markedEntries = /^<!-- memory-entry:([\w:-]+)(?: inactive| exception=[^\r\n]*)? -->\r?\n[\s\S]*?^<!-- \/memory-entry:\1 -->(?=\r?$)/gm

export function documentBlocks(document: string, abilityId?: string): Map<string, MarkdownBlock> {
  const blocks = new Map<string, MarkdownBlock>()
  for (const match of document.matchAll(markedEntries)) {
    const id = match[1]
    const key = abilityId
      ? (id.startsWith("ability:") ? id : `ability:${abilityId}:${id}`)
      : (id.startsWith("ability:") ? id : `global:${id}`)
    blocks.set(key, { start: match.index, text: match[0] })
  }
  return blocks
}

// 手写偏好用原段落定位。相同的文字出现在其他条目里时，不属于手写段落。
export function handwrittenBlock(document: string, expected: string): MarkdownBlock | undefined {
  if (!expected.trim()) return
  const text = escapePattern(lf(expected)).replaceAll("\n", "\\r?\\n")
  const pattern = new RegExp(`^(?:[-*+] )?${text}[ \\t]*(?=\\r?$)`, "gm")
  const blocks = document.matchAll(markedEntries)
  let managed = blocks.next().value
  let found: MarkdownBlock | undefined
  for (const match of document.matchAll(pattern)) {
    while (managed && managed.index + managed[0].length <= match.index) managed = blocks.next().value
    if (managed && managed.index < match.index + match[0].length) continue
    if (found) return
    found = { start: match.index, text: match[0] }
  }
  return found
}

function contexts(entry: MemoryEntry): string[] {
  return entry.exception ? [entry.exception.applies_when] : []
}

function legacyInlineContexts(entry: MemoryEntry): string[] {
  const parts = entry.scope === "ability" ? [entry.ability_title ?? entry.ability_id] : []
  if (entry.exception) parts.push(entry.exception.applies_when)
  return parts
}

export function renderEntry(entry: StoredEntry): string {
  const id = entry.entry_id
  const end = `<!-- /memory-entry:${id} -->`
  if (!entry.active) return `<!-- memory-entry:${id} inactive -->\n${end}`
  const text = entry.user_text ?? entry.text
  const parts = contexts(entry)
  const prefix = parts.every(part => text.includes(part)) ? "" : parts.join(" · ") + "："
  const exception = entry.exception ? " exception=" + JSON.stringify({
    applies_when: entry.exception.applies_when, rule: memoryEntryKey(entry.exception.rule),
  }).replaceAll(">", "\\u003e") : ""
  return `<!-- memory-entry:${id}${exception} -->\n- ${prefix}${text.replaceAll("\n", "\n  ")}\n${end}`
}

export function replaceBlock(document: string, before: MarkdownBlock | undefined, after: string): string {
  const newline = document.includes("\r\n") ? "\r\n" : "\n"
  const block = lf(after).replaceAll("\n", newline)
  if (before) return document.slice(0, before.start) + block + document.slice(before.start + before.text.length)
  const separator = document ? (document.endsWith("\n") ? newline : newline + newline) : ""
  return document + separator + block + newline
}

export function removeBlock(document: string, block: MarkdownBlock): string {
  let start = block.start
  let end = block.start + block.text.length
  if (document.slice(end, end + 2) === "\r\n") end += 2
  else if (document[end] === "\n") end += 1
  if (start >= 2 && document.slice(start - 2, start) === "\r\n" && document.slice(end, end + 2) === "\r\n") end += 2
  else if (start >= 1 && document[start - 1] === "\n" && document[end] === "\n") end += 1
  else if (end === document.length) {
    while (start >= 4 && document.slice(start - 2, start) === "\r\n" && document.slice(start - 4, start - 2) === "\r\n") start -= 2
    while (start >= 2 && document[start - 1] === "\n" && document[start - 2] === "\n") start -= 1
  }
  return document.slice(0, start) + document.slice(end)
}

export const sameBlock = (a: string | undefined, b: string | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && lf(a) === lf(b))

function blockBody(block: string): string | null {
  const normalized = lf(block)
  const firstEnd = normalized.indexOf("\n")
  if (normalized.slice(0, firstEnd).endsWith(" inactive -->")) return null
  return normalized.slice(firstEnd + 1, normalized.lastIndexOf("\n"))
}

const bulletText = (body: string) => body.startsWith("- ") ? body.slice(2).replaceAll("\n  ", "\n") : body

function stripLegacyAbilityDecorations(body: string): { text: string; corrected: boolean } {
  const correctedPrefix = "<!-- corrected-by-user -->\n"
  const corrected = body.startsWith(correctedPrefix)
  const withoutCorrected = corrected ? body.slice(correctedPrefix.length) : body
  const sources = withoutCorrected.lastIndexOf("\n  - 来源 ")
  const core = sources < 0 ? withoutCorrected : withoutCorrected.slice(0, sources)
  return { text: bulletText(core), corrected }
}

export function observedEntry(entry: StoredEntry, block: MarkdownBlock | undefined, inlineLegacy = false): StoredEntry {
  const body = block ? blockBody(block.text) : null
  let text = ""
  let legacyCorrected = false
  if (body !== null) {
    if (entry.scope === "ability") {
      const parsed = stripLegacyAbilityDecorations(body)
      text = parsed.text
      legacyCorrected = parsed.corrected
    } else {
      text = bulletText(body)
    }
  }
  const parts = inlineLegacy ? legacyInlineContexts(entry) : contexts(entry)
  const prefix = parts.join(" · ") + "："
  if (parts.length && text !== (entry.user_text ?? entry.text) && text.startsWith(prefix)) text = text.slice(prefix.length)
  const active = !!text.trim()
  if (active === entry.active && (!active || text === (entry.user_text ?? entry.text)) && (!legacyCorrected || entry.corrected_by_user))
    return entry
  return { ...entry, active, corrected_by_user: true, user_text: active ? text : entry.user_text }
}

export function abilityHeading(document: string, title: string): string {
  if (document.trim()) return document
  return `# ${title}\n`
}

export function summarizeAbility(entries: StoredEntry[]): string {
  const active = entries.filter(entry => entry.active)
  if (!active.length) return ""
  for (let i = active.length - 1; i >= 0; i--) {
    const summary = active[i].ability_summary?.replace(/\s+/g, " ").trim()
    if (summary) return truncate(summary, 60)
  }
  const snippets: string[] = []
  for (const entry of active) {
    const raw = (entry.user_text ?? entry.text).replace(/\s+/g, " ").trim()
    const firstSentence = raw.split(/[。\n！？!?]/, 1)[0]?.trim() || raw
    const part = entry.exception ? `${entry.exception.applies_when}：${firstSentence}` : firstSentence
    if (part && !snippets.includes(part)) snippets.push(part)
    if (snippets.length >= 2) break
  }
  return truncate(snippets.join("；"), 50)
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text
}

export function renderAbilityIndexLine(abilityId: string, title: string, summary: string): string {
  const label = escapeLinkLabel(title)
  const target = abilityTarget(abilityId)
  return summary ? `- [${label}](${target}) — ${summary}` : `- [${label}](${target})`
}

export function findAbilityIndexLine(document: string, abilityId: string): MarkdownBlock | undefined {
  const pattern = new RegExp(`^[^\\r\\n]*\\]\\(${escapePattern(abilityTarget(abilityId))}\\)[^\\r\\n]*`, "m")
  const match = pattern.exec(document)
  if (match) return { start: match.index, text: match[0] }
}

export function syncAbilityIndex(
  document: string,
  abilityId: string,
  title: string,
  summary: string,
  hasActive: boolean,
  previousAutoLine?: string,
): { markdown: string; autoLine: string | null } {
  const existing = findAbilityIndexLine(document, abilityId)
  const bareLine = `- [${escapeLinkLabel(title)}](${abilityTarget(abilityId)})`
  const nextLine = renderAbilityIndexLine(abilityId, title, summary)
  const isManaged = (line: string) =>
    (previousAutoLine !== undefined && lf(line).trimEnd() === lf(previousAutoLine).trimEnd()) ||
    lf(line).trimEnd() === bareLine

  if (!hasActive) {
    if (existing && isManaged(existing.text)) return { markdown: removeBlock(document, existing), autoLine: null }
    return { markdown: document, autoLine: previousAutoLine ?? null }
  }
  if (!existing) return { markdown: replaceBlock(document, undefined, nextLine), autoLine: nextLine }
  if (isManaged(existing.text)) {
    if (lf(existing.text).trimEnd() === nextLine) return { markdown: document, autoLine: nextLine }
    return { markdown: replaceBlock(document, existing, nextLine), autoLine: nextLine }
  }
  // 用户手动修改过该行索引，保留用户原稿不覆盖。
  return { markdown: document, autoLine: previousAutoLine ?? null }
}

export function originalExceptionBlock(entry: StoredEntry, before: string | null): string | undefined {
  if (!before) return undefined
  if (entry.scope !== "ability") return before
  const isInline = before.startsWith(`<!-- memory-entry:${memoryEntryKey(entry)} `)
  const imported = observedEntry({ ...entry, active: true }, { start: 0, text: before }, isInline)
  return imported.active ? renderEntry(imported) : undefined
}

export async function reviewPublished(files: Files, id: string, plan: ReviewPlan, markdown: string): Promise<boolean> {
  const top = plan.documents.find(doc => doc.ability_id === undefined)
  if (top) return top.uses_staging ? !await files.hasStagedUserMemory(id) : markdown === top.markdown
  if (!plan.documents.length) return true
  for (const doc of plan.documents) {
    if (doc.ability_id && (await files.readMemoryAbility(doc.ability_id)) === doc.expected) return false
  }
  return true
}

const layoutId = "$progressive-v1"
const layoutRecord = "memory-document"

export async function readDocumentMeta(files: Files): Promise<DocumentMeta> {
  const saved = await files.getRecord<DocumentMeta>(layoutRecord, layoutId)
  return saved ? { version: saved.version ?? 1, index_lines: { ...(saved.index_lines ?? {}) } } : { version: 1, index_lines: {} }
}

export async function writeDocumentMeta(files: Files, meta: DocumentMeta): Promise<void> {
  await files.putRecord(layoutRecord, layoutId, meta)
}

export async function ensureProgressiveLayout(files: Files): Promise<void> {
  const ready = async () => !!await files.getRecord<DocumentMeta>(layoutRecord, layoutId) && !await files.hasStagedUserMemory(layoutId)
  if (await ready()) return
  await files.serializeMemoryEntries(async () => {
    if (await ready()) return
    const records = await files.listRecords<StoredEntry>("memory-entry")
    const entries = new Map(records.map(entry => [memoryEntryKey(entry), entry]))
    const { markdown: initialTop, path: initialPath } = await files.readUserMemory()
    const legacyRootOnly = initialTop.length > 0 && !initialPath.endsWith("/memory/MEMORY.md") && !initialPath.endsWith("\\memory\\MEMORY.md")
    for (const id of await files.recordIds("memory-entry-review")) {
      const plan = await files.getRecord<ReviewPlan>("memory-entry-review", id)
      if (!plan || plan.applied) continue
      if (await reviewPublished(files, id, plan, initialTop)) {
        for (const entry of plan.entries) entries.set(memoryEntryKey(entry), entry)
      }
    }
    const hadLegacySingleFile = !!await files.getRecord(layoutRecord, "$ability-document")
    const abilityGroups = new Map<string, StoredEntry[]>()
    for (const entry of entries.values()) {
      if (entry.scope !== "ability") continue
      const list = abilityGroups.get(entry.ability_id) ?? []
      list.push(entry)
      abilityGroups.set(entry.ability_id, list)
    }
    if (!abilityGroups.size) {
      const recordMeta = () => writeDocumentMeta(files, { version: 1, index_lines: {} })
      if (legacyRootOnly) {
        const saved = await files.saveReviewMemory(layoutId, initialTop, initialTop, recordMeta)
        if (saved.code === "CONFLICT") throw new Conflict("迁移根目录 MEMORY.md 期间文件已改变")
      } else {
        await recordMeta()
      }
      return
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const { markdown: currentTop } = await files.readUserMemory()
      let nextTop = currentTop
      const indexLines: Record<string, string> = {}
      const abilityWrites: { abilityId: string; expected: string; markdown: string }[] = []
      const changedRecords: StoredEntry[] = []

      for (const [abilityId, group] of abilityGroups) {
        const title = group.find(e => e.ability_title)?.ability_title ?? abilityId
        const existingAbility = await files.readMemoryAbility(abilityId)
        let nextAbility = abilityHeading(existingAbility, title)
        const updatedEntries: StoredEntry[] = []

        for (const entry of group) {
          const inline = entry.scope === "ability" ? inlineAbilityBlock(nextTop, entry) : undefined
          const inAbility = entryBlock(existingAbility, entry)
          let observed = entry
          if (inline) {
            observed = observedEntry(entry, inline, true)
            nextTop = removeBlock(nextTop, inline)
          } else if (inAbility) {
            observed = observedEntry(entry, inAbility, false)
          } else if (hadLegacySingleFile || existingAbility) {
            observed = observedEntry(entry, undefined, hadLegacySingleFile)
          }
          if (observed !== entry) changedRecords.push(observed)
          updatedEntries.push(observed)
          const targetBlock = entryBlock(nextAbility, observed)
          if (observed.active || targetBlock) nextAbility = replaceBlock(nextAbility, targetBlock, renderEntry(observed))
        }

        const hasActive = updatedEntries.some(e => e.active)
        if ((hasActive || existingAbility) && nextAbility !== existingAbility) {
          abilityWrites.push({ abilityId, expected: existingAbility, markdown: nextAbility })
        }
        const synced = syncAbilityIndex(nextTop, abilityId, title, summarizeAbility(updatedEntries), hasActive)
        nextTop = synced.markdown
        if (synced.autoLine) indexLines[abilityId] = synced.autoLine
      }

      const saveMetaAndAbilities = async () => {
        for (const write of abilityWrites) {
          const res = await files.saveMemoryAbility(write.abilityId, write.expected, write.markdown)
          if (res.code === "CONFLICT") throw new Conflict("迁移能力文档期间发生并发修改")
        }
        for (const entry of changedRecords) {
          await files.putRecord("memory-entry", memoryEntryKey(entry), entry)
        }
        await writeDocumentMeta(files, { version: 1, index_lines: indexLines })
      }

      if (nextTop !== currentTop) {
        try {
          const saved = await files.saveReviewMemory(layoutId, currentTop, nextTop, saveMetaAndAbilities)
          if (saved.code !== "CONFLICT") return
        } catch (error) {
          if (!(error instanceof Conflict)) throw error
        }
      } else {
        try {
          await saveMetaAndAbilities()
          return
        } catch (error) {
          if (!(error instanceof Conflict)) throw error
        }
      }
    }
    throw new Conflict("拆分能力文档到渐进式索引期间 MEMORY.md 已改变")
  })
}
