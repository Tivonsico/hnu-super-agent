import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { Files } from "../src/files.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import type { VerifiedMemoryEdit, VerifiedMemoryTextEdit } from "../src/memory-types.ts"

function textEdit(id: string, expected_text: string | null, text: string, occurred_at: string | null): VerifiedMemoryTextEdit {
  const source = { note_id: `note-${id}`, kind: "operation" as const, id }
  return {
    scope: "global", entry_id: "summary", expected_text, text, note_ids: [source.note_id], evidence: [source],
    sources: [{ ...source, occurred_at, text: `以后末页使用“${text}”。` }],
  }
}

test("手工停用写入中断后，下一次操作补齐原依据，旧重投读取当前状态", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-exception-operation-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const time = "2026-11-01T09:00:00Z"
  const rule = { scope: "global", entry_id: "summary" } as const
  const target = { scope: "global", entry_id: "defense" } as const
  const exception = { applies_when: "毕业答辩", rule }
  const edits = [textEdit("base", null, "待确认事项", time),
    { ...textEdit("scoped", null, "致谢", time), ...target, exception }]
  assert.deepEqual(await memory.applyReview("review-initial", edits), { code: "OK", changed_entries: 2 })
  const activeDraft = (await files.readUserMemory()).markdown

  const disable = { action: "deactivate", operation_id: "disable", expected_text: "致谢" } as const
  const restore = { ...disable, action: "reactivate", operation_id: "restore" } as const
  const putRecord = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "memory-entry" && id === "global:defense") throw new Error("例外记录暂不可写")
    return putRecord(kind, id, record)
  })
  const disabledAt = "2026-11-02T09:00:00Z"
  const restoredAt = "2026-11-03T09:00:00Z"
  assert.deepEqual(await memory.setExceptionState(target, disable, disabledAt), { code: "STORE_UNAVAILABLE" })
  const inactiveDraft = (await files.readUserMemory()).markdown
  assert.doesNotMatch(inactiveDraft, /致谢/)

  const reopened = new MemoryEntries(new Files(dot))
  assert.deepEqual(await reopened.saveUserMemory(inactiveDraft, activeDraft), { code: "CONFLICT" })
  const result = await reopened.setExceptionState(target, restore, restoredAt)
  assert.equal(result.code, "OK")
  assert.deepEqual(result.entry.user_operations, [
    { action: "deactivate", operation_id: "disable", occurred_at: disabledAt },
    { action: "reactivate", operation_id: "restore", occurred_at: restoredAt },
  ])
  assert.deepEqual(await reopened.setExceptionState(target, disable, restoredAt), { code: "REPLAYED", entry: result.entry })
  assert.deepEqual(await reopened.setExceptionState(target, { ...disable, expected_text: "鸣谢" }, restoredAt), { code: "CONFLICT" })
  const current = await reopened.readGlobalMemory()
  assert.equal(current.exceptions[0].active, true)
  assert.equal(current.exceptions[0].corrected_by_user, true)
  assert.deepEqual(current.exceptions[0].exception, exception)
  assert.match(current.markdown, /致谢/)
  assert.deepEqual(await reopened.saveUserMemory(current.markdown, inactiveDraft), { code: "CONFLICT" })
})

test("Dreamer 发布全局例外的撤回后中断，重启仍按原批次补齐状态和来源", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-scoped-review-recovery-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const time = "2026-11-01T09:00:00Z"
  const target = { scope: "global", entry_id: "defense" } as const
  const rule = { scope: "global", entry_id: "summary" } as const
  const scoped = { ...textEdit("scoped", null, "致谢", time), ...target, exception: { applies_when: "毕业答辩", rule } }
  assert.deepEqual(await memory.applyReview("review-initial", [textEdit("base", null, "待确认事项", time), scoped]),
    { code: "OK", changed_entries: 2 })
  const source = { note_id: "withdraw-note", kind: "message", id: "withdraw-msg" } as const
  const withdraw: VerifiedMemoryEdit = { ...target, action: "deactivate", expected_text: "致谢",
    note_ids: [source.note_id], sources: [{ ...source, text: "毕业答辩也按一般规则。", occurred_at: "2026-11-02T09:00:00Z" }] }
  const putRecord = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "memory-entry") throw new Error("条目记录暂不可写")
    return putRecord(kind, id, record)
  })
  assert.deepEqual(await memory.applyReview("review-withdraw", [withdraw]), { code: "STORE_UNAVAILABLE" })
  const reopened = new MemoryEntries(new Files(dot))
  const current = await reopened.readGlobalMemory()
  assert.doesNotMatch(current.markdown, /致谢|毕业答辩/)
  assert.equal(current.exceptions[0].active, false)
  assert.equal(current.exceptions[0].corrected_by_user, false)
  assert.deepEqual(current.exceptions[0].sources, [...scoped.sources, ...withdraw.sources])
  assert.deepEqual(await reopened.applyReview("review-withdraw", [withdraw]), { code: "OK", changed_entries: 1 })
  assert.deepEqual(await reopened.readGlobalMemory(), current)

  const reaffirm = { note_id: "reaffirm-note", kind: "message", id: "reaffirm-msg" } as const
  assert.deepEqual(await reopened.applyReview("review-reaffirm", [{
    ...withdraw, note_ids: [reaffirm.note_id],
    sources: [{ ...reaffirm, text: "毕业答辩继续按一般规则。", occurred_at: "2026-11-04T09:00:00Z" }],
  }]), { code: "OK", changed_entries: 0 })
  const restore = { note_id: "restore-note", kind: "message", id: "restore-msg" } as const
  assert.deepEqual(await reopened.applyReview("review-late-restore", [{
    ...withdraw, action: "reactivate", note_ids: [restore.note_id],
    sources: [{ ...restore, text: "毕业答辩恢复用致谢。", occurred_at: "2026-11-03T09:00:00Z" }],
  }]), { code: "OK", changed_entries: 0 })
  const inactive = (await reopened.readGlobalMemory()).exceptions[0]
  assert.equal(inactive.active, false)
  assert.deepEqual(inactive.sources.map(source => source.id), ["scoped", "withdraw-msg", "reaffirm-msg"])
})

test("能力例外已撤回时，随后手工恢复不会抹去原批次的一次变更", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-scoped-ability-recovery-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const time = "2026-11-01T09:00:00Z"
  const ability = { scope: "ability", ability_id: "slides", ability_title: "演示文稿" } as const
  const general = { ...textEdit("base", null, "待确认事项", time), ...ability }
  const target = { scope: ability.scope, ability_id: ability.ability_id, entry_id: "defense" } as const
  const scoped = { ...textEdit("scoped", null, "致谢", time), ...target,
    exception: { applies_when: "毕业答辩", rule: { ...target, entry_id: "summary" } } }
  assert.deepEqual(await memory.applyReview("establish", [general, scoped]), { code: "OK", changed_entries: 2 })

  const source = { note_id: "withdraw-note", kind: "message", id: "withdraw-msg" } as const
  const withdraw: VerifiedMemoryEdit = { ...target, action: "deactivate", expected_text: "致谢",
    note_ids: [source.note_id], sources: [{ ...source, text: "答辩也按一般规则。", occurred_at: "2026-11-02T09:00:00Z" }] }
  const putRecord = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "memory-entry") throw new Error("条目记录暂不可写")
    return putRecord(kind, id, record)
  })
  assert.deepEqual(await memory.applyReview("withdraw", [withdraw]), { code: "STORE_UNAVAILABLE" })
  const reopened = new MemoryEntries(new Files(dot))
  const restored = await reopened.setExceptionState(target,
    { action: "reactivate", operation_id: "restore", expected_text: "致谢" }, "2026-11-03T09:00:00Z")
  assert.equal(restored.code, "OK")
  assert.deepEqual(restored.entry.sources, [...scoped.sources, ...withdraw.sources])
  assert.deepEqual(await reopened.applyReview("withdraw", [withdraw]), { code: "OK", changed_entries: 1 })
  assert.deepEqual((await reopened.list()).find(entry => entry.entry_id === "defense"), restored.entry)
})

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
  assert.equal(globalView?.text, "用户手工写入的新正文。")
  assert.equal(globalView?.active, true)
  assert.equal(globalView?.corrected_by_user, true)
  assert.equal((await reopened.list()).find(entry => entry.scope === "ability")?.active, true)
  assert.equal((await files.saveUserMemory(modified, "")).code, "OK")
  assert.equal((await reopened.list()).find(entry => entry.entry_id === "language")?.active, false)
})

test("保存手改和恢复原句后，重启仍由用户维护该全局条目", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-global-correction-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const original = "# 我的正文\r\n保留末尾空格  \r\n\r\n- [课堂汇报](abilities/slides.md)\r\n"
  await files.saveUserMemory("", original)
  const initial = textEdit("first", null, "总结", "2026-11-01T09:00:00Z")
  assert.deepEqual(await memory.applyReview("review-original", [initial]), { code: "OK", changed_entries: 1 })
  const { markdown } = await files.readUserMemory()
  const modified = markdown.replace("- 总结", "- 待确认事项\n  保留术语全称")
  assert.deepEqual(await memory.saveUserMemory(markdown, modified), { code: "OK", markdown: modified })
  const reopened = new MemoryEntries(new Files(dot))
  const [edited] = await reopened.list()
  assert.deepEqual([edited.entry_id, edited.text, edited.active, edited.corrected_by_user],
    ["summary", "待确认事项\n保留术语全称", true, true])
  assert.deepEqual(edited.sources, initial.sources)
  assert.deepEqual(await reopened.saveUserMemory(modified, markdown), { code: "OK", markdown })
  const restart = new MemoryEntries(new Files(dot))
  const proposed = textEdit("newer", "总结", "自动整理的新结论", "2026-11-03T09:00:00Z")
  assert.deepEqual(await restart.applyReview("review-new", [proposed]), { code: "OK", changed_entries: 0 })
  assert.deepEqual(await restart.applyReview("review-new", [proposed]), { code: "OK", changed_entries: 0 })
  assert.equal((await files.readUserMemory()).markdown, markdown)
  assert.ok(markdown.startsWith(original))
  assert.equal((await restart.list())[0].corrected_by_user, true)
})

test("删除人工改过的全局条目后，重启不会用新 ID 加回用户最后删掉的值", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-global-delete-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const initial = textEdit("first", null, "总结", "2026-11-01T09:00:00Z")
  assert.deepEqual(await memory.applyReview("review-original", [initial]), { code: "OK", changed_entries: 1 })
  const { markdown } = await files.readUserMemory()
  const modified = markdown.replace("- 总结", "- 列出待确认事项")
  assert.equal((await memory.saveUserMemory(markdown, modified)).code, "OK")
  assert.equal((await memory.saveUserMemory(modified, "")).code, "OK")

  const reopened = new MemoryEntries(new Files(dot))
  const [deleted] = await reopened.list()
  assert.deepEqual([deleted.entry_id, deleted.text, deleted.previous_text, deleted.active, deleted.corrected_by_user],
    ["summary", "列出待确认事项", "总结", false, true])
  const duplicate = { ...textEdit("repeat", null, "列出待确认事项", "2026-11-03T09:00:00Z"), entry_id: "new-summary" }
  assert.deepEqual(await reopened.applyReview("review-repeat", [duplicate]), { code: "OK", changed_entries: 0 })
  assert.equal((await files.readUserMemory()).markdown, "")
})

test("正文已发布但记录暂不可写时，回读对应来源并保留自动维护状态", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-global-source-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const initial = textEdit("first", null, "总结", "2026-11-01T09:00:00Z")
  assert.deepEqual(await memory.applyReview("review-original", [initial]), { code: "OK", changed_entries: 1 })
  const newer = textEdit("newer", "总结", "待确认事项", "2026-11-03T09:00:00Z")
  const putRecord = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, key: string, value: object) => {
    if (kind === "memory-entry") throw new Error("条目记录暂不可写")
    return putRecord(kind, key, value)
  })
  assert.deepEqual(await memory.applyReview("review-publish", [newer]), { code: "STORE_UNAVAILABLE" })
  const reopened = new MemoryEntries(new Files(dot))
  const [entry] = await reopened.list()
  assert.equal(entry.text, "待确认事项")
  assert.equal(entry.corrected_by_user, false)
  assert.deepEqual(entry.sources, [...initial.sources, ...newer.sources])
})

test("Dreamer 已保存计划时，直接编辑顶层文件仍优先于计划正文", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-global-disk-edit-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const initial = textEdit("first", null, "总结", "2026-11-01T09:00:00Z")
  assert.deepEqual(await memory.applyReview("review-original", [initial]), { code: "OK", changed_entries: 1 })
  const { markdown } = await files.readUserMemory()
  const manual = "# 我的正文\r\n\r\n" + markdown.replace("- 总结", "- 留出讨论时间").replaceAll("\n", "\r\n")
  const id = "review-pending"
  const putRecord = files.putRecord.bind(files)
  const editOnDisk = t.mock.method(files, "putRecord", async (kind: string, key: string, value: object) => {
    await putRecord(kind, key, value)
    if (kind === "memory-entry-review" && key === id) {
      editOnDisk.mock.restore()
      await fs.writeFile(resolve(dot, "memory", "MEMORY.md"), manual)
    }
  })
  const edits = [textEdit("newer", "总结", "待确认事项", "2026-11-03T09:00:00Z"),
    { ...textEdit("language", null, "用中文", "2026-11-03T09:00:00Z"), entry_id: "language" }]
  assert.deepEqual(await memory.applyReview(id, edits), { code: "OK", changed_entries: 1 })
  const result = (await files.readUserMemory()).markdown
  assert.ok(result.startsWith(manual))
  assert.match(result, /用中文/)
  assert.doesNotMatch(result, /待确认事项/)
  const view = (await new MemoryEntries(new Files(dot)).list()).find(entry => entry.entry_id === "summary")
  assert.deepEqual([view?.text, view?.active, view?.corrected_by_user], ["留出讨论时间", true, true])
})

test("工作台只改例外正文时，场景、规则引用和原依据仍可回读", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-scoped-correction-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const time = "2026-11-01T09:00:00Z"
  const general = { ...textEdit("first", null, "待确认事项", time), entry_id: "closing" }
  assert.deepEqual(await memory.applyReview("review-base", [general]), { code: "OK", changed_entries: 1 })
  const exception = { applies_when: "毕业答辩", rule: { scope: "global" as const, entry_id: "closing" } }
  const scoped = { ...textEdit("defense", null, "致谢", time), entry_id: "defense-closing", exception }
  const ability = { ...scoped, scope: "ability" as const, ability_id: "slides", ability_title: "汇报演示" }
  assert.deepEqual(await memory.applyReview("review-exceptions", [scoped, ability]), { code: "OK", changed_entries: 2 })

  const { markdown } = await files.readUserMemory()
  const scopedBlock = /(<!-- memory-entry:defense-closing[^\n]* -->\n)[\s\S]*?(<!-- \/memory-entry:defense-closing -->)/
  const edited = markdown.replace(scopedBlock, "$1- 鸣谢\n  注明合作者\n$2")
  assert.equal((await memory.saveUserMemory(markdown, edited)).code, "OK")
  assert.equal((await memory.correctAbilityEntry("slides", scoped.entry_id, "致谢", "鸣谢\n注明合作者")).code, "OK")
  assert.match(edited, /"applies_when":"毕业答辩","rule":"global:closing"} -->\n- 鸣谢/)
  const reopened = new MemoryEntries(new Files(dot))
  const views = await reopened.list()
  assert.equal(views.find(entry => entry.entry_id === general.entry_id)?.text, "待确认事项")
  const exceptions = views.filter(entry => entry.entry_id === scoped.entry_id)
  assert.equal(exceptions.length, 2)
  for (const entry of exceptions) {
    assert.equal(entry.text, "鸣谢\n注明合作者")
    assert.equal(entry.corrected_by_user, true)
    assert.deepEqual(entry.exception, exception)
    assert.deepEqual(entry.sources, scoped.sources)
  }
  assert.equal((await memory.saveUserMemory(edited, edited.replace(scopedBlock, ""))).code, "OK")
  const repeated = { ...scoped, entry_id: "defense-renamed", exception: { ...exception, applies_when: "毕业论文答辩" } }
  assert.deepEqual(await reopened.applyReview("review-repeat", [repeated]), { code: "OK", changed_entries: 0 })
  assert.equal((await reopened.list({ scope: "global" })).find(entry => entry.entry_id === scoped.entry_id)?.active, false)
  assert.doesNotMatch((await files.readUserMemory()).markdown, /defense-renamed|致谢|鸣谢/)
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

test("正文发布后进度暂不可写，恢复不会加回用户删除的条目", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-entries-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const id = "review-document-checkpoint"
  const edits = [textEdit("closing", null, "待确认事项", "2026-11-03T09:00:00Z")]
  const putRecord = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, key: string, value: object) => {
    if (kind === "memory-entry-review" && "documents" in value && Array.isArray(value.documents) && value.documents.length === 0)
      throw new Error("正文发布后的进度暂不可写")
    return putRecord(kind, key, value)
  })
  assert.deepEqual(await new MemoryEntries(files).applyReview(id, edits), { code: "STORE_UNAVAILABLE" })
  const { markdown } = await files.readUserMemory()
  assert.match(markdown, /- 待确认事项/)
  const reopened = new Files(dot)
  const edited = "# 用户手写正文\n"
  assert.equal((await reopened.saveUserMemory(markdown, edited)).code, "OK")

  const resumed = new MemoryEntries(reopened)
  assert.deepEqual(await resumed.applyReview(id, edits), { code: "OK", changed_entries: 1 })
  assert.deepEqual((await resumed.list()).map(entry => [entry.text, entry.active]), [["待确认事项", false]])
  assert.equal((await reopened.readUserMemory()).markdown, edited)
})

test("局部能力正文已发布，恢复时补顶层索引并保留用户改过的条目", async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-entries-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const prior = textEdit("prior", null, "总结", "2026-11-02T09:00:00Z")
  const format = { ...textEdit("prior-format", null, "每段一行", "2026-11-02T09:00:00Z"), entry_id: "format" }
  assert.equal((await memory.applyReview("prior", [prior, format])).code, "OK")
  const { markdown: before } = await files.readUserMemory()
  const edit = textEdit("closing", "总结", "待确认事项", "2026-11-03T09:00:00Z")
  const ability: VerifiedMemoryEdit = { ...textEdit("wording", null, "用短句", "2026-11-03T09:00:00Z"),
    scope: "ability", ability_id: "slides", ability_title: "课堂汇报", entry_id: "wording" }
  const extra = { ...textEdit("language", null, "用中文", "2026-11-03T09:00:00Z"), entry_id: "language" }
  const sourceOnly = { ...textEdit("same-format", "每段一行", "每段一行", "2026-11-03T09:00:00Z"), entry_id: "format" }
  const oldSourceAsNewEntry = { ...prior, entry_id: "renamed-summary", text: "文末加小结" }
  const rename = fs.rename.bind(fs)
  const fail = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === resolve(dot, "memory", "MEMORY.md")) throw new Error("顶层正文暂不可写")
    return rename(...args)
  })
  const id = "review-before-top"
  const edits = [edit, ability, extra, sourceOnly, oldSourceAsNewEntry]
  assert.deepEqual(await memory.applyReview(id, edits), { code: "STORE_UNAVAILABLE" })
  fail.mock.restore()
  const abilityMarkdown = await files.readMemoryAbility("slides")
  assert.match(abilityMarkdown, /用短句/)
  assert.equal((await files.readUserMemory()).markdown, before)

  const reopened = new Files(dot)
  const edited = "# 用户手写正文\n\n" + before.replace("总结", "待确认事项").replace("每段一行", "保留小标题")
  await fs.writeFile(resolve(dot, "memory", "MEMORY.md"), edited)
  const resumed = new MemoryEntries(reopened)
  assert.deepEqual(await resumed.applyReview(id, edits), { code: "OK", changed_entries: 2 })
  const { markdown } = await reopened.readUserMemory()
  assert.ok(markdown.startsWith(edited))
  assert.match(markdown, /\[课堂汇报\]\(abilities\/slides\.md\)/)
  assert.match(markdown, /- 用中文/)
  assert.doesNotMatch(markdown, /文末加小结/)
  assert.equal(await reopened.readMemoryAbility("slides"), abilityMarkdown)
  const entries = await resumed.list()
  assert.deepEqual(entries.filter(entry => entry.active).map(entry => entry.text), ["用短句", "保留小标题", "用中文", "待确认事项"])
  assert.deepEqual(entries.filter(entry => entry.corrected_by_user).map(entry => entry.entry_id), ["format", "summary"])
  assert.deepEqual(entries.find(entry => entry.entry_id === "format")?.sources, format.sources)
})

for (const phase of ["正文", "条目记录"] as const) test(`能力${phase}写入中断后，恢复只更新未经人工纠正的条目`, async t => {
  const dot = await mkdtemp(resolve(tmpdir(), "hnu-memory-entries-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const memory = new MemoryEntries(files)
  const slides = { scope: "ability", ability_id: "slides", ability_title: "课堂汇报" } as const
  const wording = { ...textEdit("wording", null, "用短句", "2026-11-01T09:00:00Z"), ...slides, entry_id: "wording" }
  const closing = { ...textEdit("closing", null, "总结", "2026-11-01T09:00:00Z"), ...slides, entry_id: "closing" }
  assert.deepEqual(await memory.applyReview("initial", [wording, closing]), { code: "OK", changed_entries: 2 })

  const id = "review-ability"
  const edits = [
    { ...textEdit("wording-new", "用短句", "列出每句的主语", "2026-11-03T09:00:00Z"), ...slides, entry_id: "wording" },
    { ...textEdit("closing-new", "总结", "待确认事项", "2026-11-03T09:00:00Z"), ...slides, entry_id: "closing" },
  ]
  const putRecord = files.putRecord.bind(files)
  const fail = phase === "正文"
    ? t.mock.method(files, "saveMemoryAbility", async () => { throw new Error("能力正文暂不可写") })
    : t.mock.method(files, "putRecord", async (kind: string, key: string, value: object) => {
      if (kind === "memory-entry") throw new Error("条目记录暂不可写")
      return putRecord(kind, key, value)
    })
  assert.deepEqual(await memory.applyReview(id, edits), { code: "STORE_UNAVAILABLE" })
  fail.mock.restore()

  const reopened = new Files(dot)
  const resumed = new MemoryEntries(reopened)
  const published = phase === "条目记录"
  const expected = published ? "列出每句的主语" : "用短句"
  const sources = published ? [...wording.sources, ...edits[0].sources] : wording.sources
  const beforeCorrection = (await resumed.list()).find(entry => entry.entry_id === "wording")
  assert.equal(beforeCorrection?.text, expected)
  assert.deepEqual(beforeCorrection?.sources, sources)
  assert.equal((await resumed.correctAbilityEntry("slides", "wording", expected, "保留术语全称")).code, "OK")
  const result = { code: "OK", changed_entries: published ? 2 : 1 }
  assert.deepEqual(await resumed.applyReview(id, edits), result)
  assert.deepEqual(await resumed.applyReview(id, edits), result)
  const entries = await resumed.list()
  assert.deepEqual(entries.map(entry => [entry.entry_id, entry.text, entry.corrected_by_user]), [
    ["closing", "待确认事项", false], ["wording", "保留术语全称", true],
  ])
  assert.deepEqual(entries.find(entry => entry.entry_id === "wording")?.sources, sources)
  const markdown = await reopened.readMemoryAbility("slides")
  assert.match(markdown, /- 待确认事项/)
  assert.match(markdown, /- 保留术语全称/)
  assert.doesNotMatch(markdown, /列出每句的主语/)
})
