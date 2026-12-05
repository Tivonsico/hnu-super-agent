import { Conflict, type Files } from "../../execution-layer/core/src/files.ts"
import type { MemoryEntry, MemoryEntryRef, VerifiedMemoryEdit } from "./memory-types.ts"

export type StoredEntry = MemoryEntry & { supported_at: string | null; user_text?: string }
export type MarkdownBlock = { start: number; text: string }
type DocumentWrite = { ability_id?: string; expected: string; markdown: string; uses_staging?: true }
export type ReviewPlan = {
  edits: VerifiedMemoryEdit[]
  documents: DocumentWrite[]
  entries: StoredEntry[]
  changed_entries: number
  applied: boolean
}

export const memoryEntryKey = (entry: MemoryEntryRef) =>
  entry.scope === "global" ? `global:${entry.entry_id}` : `ability:${entry.ability_id}:${entry.entry_id}`
const markerId = (entry: MemoryEntryRef) => entry.scope === "global" ? entry.entry_id : memoryEntryKey(entry)
const lf = (text: string) => text.replaceAll("\r\n", "\n")
const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function markedBlock(document: string, id: string): MarkdownBlock | undefined {
  const pattern = new RegExp(`^<!-- memory-entry:${id}(?: inactive| exception=[^\\r\\n]*)? -->\\r?\\n[\\s\\S]*?^<!-- /memory-entry:${id} -->(?=\\r?$)`, "m")
  const match = pattern.exec(document)
  if (match) return { start: match.index, text: match[0] }
}

export const entryBlock = (document: string, entry: MemoryEntryRef) => markedBlock(document, markerId(entry))

const markedEntries = /^<!-- memory-entry:([\w:-]+)(?: inactive| exception=[^\r\n]*)? -->\r?\n[\s\S]*?^<!-- \/memory-entry:\1 -->(?=\r?$)/gm

export function documentBlocks(document: string): Map<string, MarkdownBlock> {
  const blocks = new Map<string, MarkdownBlock>()
  for (const match of document.matchAll(markedEntries)) {
    const id = match[1]
    blocks.set(id.startsWith("ability:") ? id : "global:" + id, { start: match.index, text: match[0] })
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
  const parts = entry.scope === "ability" ? [entry.ability_title ?? entry.ability_id] : []
  if (entry.exception) parts.push(entry.exception.applies_when)
  return parts
}

export function renderEntry(entry: StoredEntry): string {
  const id = markerId(entry)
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

export const sameBlock = (a: string | undefined, b: string | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && lf(a) === lf(b))

function blockBody(block: string): string | null {
  const normalized = lf(block)
  const firstEnd = normalized.indexOf("\n")
  if (normalized.slice(0, firstEnd).endsWith(" inactive -->")) return null
  return normalized.slice(firstEnd + 1, normalized.lastIndexOf("\n"))
}

const bulletText = (body: string) => body.startsWith("- ") ? body.slice(2).replaceAll("\n  ", "\n") : body

export function observedEntry(entry: StoredEntry, block: MarkdownBlock | undefined): StoredEntry {
  const body = block ? blockBody(block.text) : null
  let text = body === null ? "" : bulletText(body)
  const parts = contexts(entry)
  const prefix = parts.join(" · ") + "："
  if (parts.length && text !== (entry.user_text ?? entry.text) && text.startsWith(prefix)) text = text.slice(prefix.length)
  const active = !!text.trim()
  if (active === entry.active && (!active || text === (entry.user_text ?? entry.text))) return entry
  return { ...entry, active, corrected_by_user: true, user_text: active ? text : entry.user_text }
}

// 旧能力页上的手工修订可能尚未写回条目记录，导入时以已发布的正文为准。
function legacyEntry<T extends StoredEntry>(entry: T, block: string): T {
  const body = blockBody(block)
  if (body === null) return { ...entry, active: false }
  const corrected = "<!-- corrected-by-user -->\n"
  const bullet = body.startsWith(corrected) ? body.slice(corrected.length) : body
  const sources = bullet.lastIndexOf("\n  - 来源 ")
  const text = bulletText(sources < 0 ? bullet : bullet.slice(0, sources))
  return { ...entry, active: !!text.trim() && (entry.active || body.startsWith(corrected)), user_text: text }
}

export function originalExceptionBlock(entry: StoredEntry, before: string | null): string | undefined {
  if (entry.scope !== "ability" || !before?.startsWith(`<!-- memory-entry:${entry.entry_id} `)) return before ?? undefined
  const imported = legacyEntry({ ...entry, active: true }, before)
  return imported.active ? renderEntry(imported) : undefined
}

export async function reviewPublished(files: Files, id: string, plan: ReviewPlan, markdown: string): Promise<boolean> {
  const top = plan.documents.find(doc => doc.ability_id === undefined)
  if (top) return top.uses_staging ? !await files.hasStagedUserMemory(id) : markdown === top.markdown
  // 旧批次可能只写能力页。仍有一页停在原版时，全批需要在主文件上重做。
  for (const doc of plan.documents) {
    if (doc.ability_id && (await files.readMemoryAbility(doc.ability_id)) === doc.expected) return false
  }
  return true
}

const importId = "$ability-document"
const importRecord = "memory-document"

async function legacyAbilities(files: Files) {
  const records = await files.listRecords<StoredEntry>("memory-entry")
  const entries = new Map(records.map(entry => [memoryEntryKey(entry), entry]))
  const pages = new Map<string, string>()
  const { markdown } = await files.readUserMemory()
  for (const id of await files.recordIds("memory-entry-review")) {
    const plan = await files.getRecord<ReviewPlan>("memory-entry-review", id)
    if (!plan || plan.applied) continue
    if (await reviewPublished(files, id, plan, markdown)) {
      // 旧正文已发布，但对应条目记录可能还未落盘。
      for (const entry of plan.entries) entries.set(memoryEntryKey(entry), entry)
    } else {
      for (const doc of plan.documents) {
        if (doc.ability_id && await files.readMemoryAbility(doc.ability_id) === doc.markdown)
          pages.set(doc.ability_id, doc.expected)
      }
    }
  }
  const abilities = []
  for (const entry of entries.values()) {
    if (entry.scope !== "ability") continue
    let page = pages.get(entry.ability_id)
    if (page === undefined) {
      page = await files.readMemoryAbility(entry.ability_id)
      pages.set(entry.ability_id, page)
    }
    const block = markedBlock(page, entry.entry_id)
    abilities.push(block ? legacyEntry(entry, block.text) : entry)
  }
  return abilities
}

export async function importAbilityDocuments(files: Files): Promise<void> {
  // rename 会同时发布整份正文并消耗暂存文件。即使用户随后删去一条偏好，也只导入一次。
  const imported = async () => !!await files.getRecord(importRecord, importId) && !await files.hasStagedUserMemory(importId)
  if (await imported()) return
  await files.serializeMemoryEntries(async () => {
    if (await imported()) return
    const abilities = await legacyAbilities(files)
    const indexLines = new Set(abilities.map(entry => {
      const label = (entry.ability_title ?? entry.ability_id).replace(/[\\\[\]]/g, "\\$&")
      return `- [${label}](abilities/${entry.ability_id}.md)`
    }))
    const recordImport = () => files.putRecord(importRecord, importId, { imported: true })
    for (let attempt = 0; attempt < 2; attempt++) {
      const { markdown: current } = await files.readUserMemory()
      let markdown = current
      for (const link of indexLines)
        markdown = markdown.replace(new RegExp(`^${escapePattern(link)}(?:\\r?\\n|$)`, "m"), "")
      for (const entry of abilities) {
        if (entry.active && !entryBlock(markdown, entry)) markdown = replaceBlock(markdown, undefined, renderEntry(entry))
      }
      const saved = await files.saveReviewMemory(importId, current, markdown, recordImport)
      if (saved.code !== "CONFLICT") return
    }
    throw new Conflict("合并旧能力偏好期间 MEMORY.md 已改变")
  })
}
