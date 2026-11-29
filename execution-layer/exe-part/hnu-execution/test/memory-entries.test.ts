import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { Files } from "../src/files.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import type { VerifiedMemoryEdit } from "../src/memory-types.ts"

function textEdit(id: string, expected_text: string | null, text: string, occurred_at: string | null): VerifiedMemoryEdit {
  const source = { note_id: `note-${id}`, kind: "operation" as const, id }
  return {
    scope: "global", entry_id: "summary", expected_text, text, note_ids: [source.note_id], evidence: [source],
    sources: [{ ...source, occurred_at, text: `以后末页使用“${text}”。` }],
  }
}

test("保存全局偏好和能力正文，顶层保留原文和相对索引", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-entries-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const original = "# 用户自己的正文\n\n" + "保留这段文字。\n".repeat(1000) + "最后一行有两个空格  \n"
  assert.ok(Buffer.byteLength(original) > 15 * 1024)
  assert.equal((await files.saveUserMemory("", original)).code, "OK")

  const global: VerifiedMemoryEdit = {
    scope: "global", entry_id: "language", expected_text: null, text: "回复使用简体中文。", note_ids: ["n-language"],
    evidence: [{ note_id: "n-language", kind: "operation", id: "op-language" }],
    sources: [{ note_id: "n-language", kind: "operation", id: "op-language", text: "今后回复都使用简体中文。", occurred_at: "2026-11-03T09:00:00Z" }],
  }
  const ability: VerifiedMemoryEdit = {
    scope: "ability", ability_id: "slides", ability_title: "课堂汇报", entry_id: "wording", expected_text: null,
    text: "课堂汇报用短句。", note_ids: ["n-slides"],
    evidence: [{ note_id: "n-slides", kind: "message", id: "raw-slides" }],
    sources: [{ note_id: "n-slides", kind: "message", id: "raw-slides", text: "今后课堂汇报用短句。", occurred_at: "2026-11-04T09:00:00+08:00", sender: "student" }],
  }
  const entries = new MemoryEntries(files)
  assert.deepEqual(await entries.applyReview("review-1", [global, ability]), { code: "OK", changed_entries: 2 })
  const reopened = new MemoryEntries(new Files(dot))
  const top = await files.readUserMemory()
  assert.ok(top.markdown.startsWith(original))
  assert.match(top.markdown, /回复使用简体中文/)
  assert.doesNotMatch(top.markdown, /课堂汇报用短句/)
  assert.match(top.markdown, /\[课堂汇报\]\(abilities\/slides\.md\)/)
  assert.match(await readFile(resolve(dot, "memory", "abilities", "slides.md"), "utf8"), /课堂汇报用短句/)
  assert.deepEqual((await reopened.list()).find(entry => entry.entry_id === "wording")?.sources, ability.sources)
  assert.deepEqual((await reopened.list()).find(entry => entry.entry_id === "language")?.note_ids, ["n-language"])
  assert.deepEqual(await reopened.applyReview("review-1", [global, ability]), { code: "OK", changed_entries: 2 })
  assert.equal((await files.readUserMemory()).markdown, top.markdown)

  const modified = top.markdown.replace(global.text, "用户手工写入的新正文。")
  assert.equal((await files.saveUserMemory(top.markdown, modified)).code, "OK")
  const globalView = (await reopened.list()).find(entry => entry.entry_id === "language")
  assert.equal(globalView?.active, false)
  assert.equal(globalView?.corrected_by_user, true)
  assert.equal((await reopened.list()).find(entry => entry.scope === "ability")?.active, true)
  assert.equal((await files.saveUserMemory(modified, "")).code, "OK")
  assert.equal((await reopened.list()).find(entry => entry.entry_id === "language")?.active, false)
})

test("按本人原话的实际时刻维护同一条目，保留迟到和先后不明的来源", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-order-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const publish = (id: string, edit: VerifiedMemoryEdit) => memory.applyReview(`review-${id}`, [edit])
  assert.deepEqual(await publish("a", textEdit("a", null, "总结", "2026-11-01T13:00:00+08:00")), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("b", textEdit("b", "总结", "待确认事项", "2026-11-02T09:00:00+08:00")), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("c", textEdit("c", "待确认事项", "待确认事项", "2026-11-03T10:00:00+08:00")), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("late", textEdit("late", "总结", "下一步", "2026-11-03T01:30:00Z")), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("unknown", textEdit("unknown", "待确认事项", "问题", null)), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("duplicate-source", textEdit("c", "待确认事项", "待确认事项", "2026-11-03T10:00:00+08:00")), {
    code: "OK", changed_entries: 0,
  })
  assert.deepEqual(await publish("a", textEdit("a", null, "总结", "2026-11-01T13:00:00+08:00")), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await publish("a", textEdit("a", null, "问题", "2026-11-01T13:00:00+08:00")), {
    code: "CONFLICT",
  })

  const [current] = await new MemoryEntries(new Files(dot)).list()
  assert.equal(current.text, "待确认事项")
  assert.deepEqual(current.note_ids, ["note-a", "note-b", "note-c", "note-late", "note-unknown"])
  assert.deepEqual(current.sources.map(source => source.id), ["a", "b", "c", "late", "unknown"])
  const { markdown } = await files.readUserMemory()
  assert.equal(markdown.match(/<!-- memory-entry:summary -->/g)?.length, 1)
  assert.match(markdown, /- 待确认事项/)
  assert.doesNotMatch(markdown, /总结|下一步|问题/)
})

test("同一毫秒内按原话的微秒与时区分出先后", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-microseconds-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const memory = new MemoryEntries(new Files(dot))
  assert.deepEqual(await memory.applyReview("earlier", [textEdit("micros-1", null, "总结", "2026-11-03T10:00:00.123001+08:00")]), {
    code: "OK", changed_entries: 1,
  })
  assert.deepEqual(await memory.applyReview("later", [textEdit("micros-2", "总结", "下一步", "2026-11-03T02:00:00.123002Z")]), {
    code: "OK", changed_entries: 1,
  })
  assert.equal((await memory.list())[0].text, "下一步")
})

test("顶层接近工作台传输上限时，保留用户正文并允许缩短后重试", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-transport-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  // JSON 会转义反斜杠，文件本身仍远小于工作台的传输预算。
  const original = "\\".repeat((8 * 1024 * 1024 - 1024 - 2) / 2)
  assert.equal((await files.saveUserMemory("", original)).code, "OK")
  const edit = textEdit("budget", null, "总结", "2026-11-03T02:00:00Z")
  assert.deepEqual(await memory.applyReview("review-budget", [edit]), { code: "MEMORY_TOO_LARGE" })
  assert.ok((await files.readUserMemory()).markdown === original)
  assert.deepEqual(await memory.list(), [])

  const shortened = "# 我的正文\n"
  assert.equal((await files.saveUserMemory(original, shortened)).code, "OK")
  assert.deepEqual(await memory.applyReview("review-budget", [edit]), { code: "OK", changed_entries: 1 })
  assert.ok((await files.readUserMemory()).markdown.startsWith(shortened))
})
