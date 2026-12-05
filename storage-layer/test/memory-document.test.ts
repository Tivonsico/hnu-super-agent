import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { Files } from "../../execution-layer/core/src/files.ts"
import { Notifications } from "../../execution-layer/core/src/notifications.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import { MemoryReviews } from "../src/memory-review.ts"
import type { VerifiedMemoryTextEdit } from "../src/memory-types.ts"

const first = "2026-11-01T09:00:00Z"
const later = "2026-11-02T09:00:00Z"

async function fixture(t: TestContext) {
  const local = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(local, { recursive: true })
  const root = await mkdtemp(join(local, "memory-document-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(root)
  const path = join(root, "memory", "MEMORY.md")
  const reviews = new MemoryReviews(files, new Notifications(files), () => later, async note_id => ({
    code: "OK", note: { note_id, ticket_id: "ticket", session_id: "worker", created_at: later,
      content: "用户希望今后先看例子。", evidence_refs: [{ kind: "operation", id: note_id }] },
    records: [], missing_refs: [], operations: [{ first_received_at: later,
      operation: { operation_id: note_id, operation: "feedback", text: "今后请先举例。" } }],
  }))
  return { files, reviews, path }
}

function edit(entry_id: string, expected_text: string | null, text: string, at = first): VerifiedMemoryTextEdit {
  const ref = { note_id: "note-" + entry_id, kind: "operation" as const, id: "note-" + entry_id }
  return { scope: "global", entry_id, expected_text, text, note_ids: [ref.note_id],
    evidence: [ref], sources: [{ ...ref, text, occurred_at: at }] }
}

test("首次启动把旧能力页上生效的全文和适用场景并入 MEMORY.md，删除后重启不会加回", async t => {
  const { files, reviews, path } = await fixture(t)
  const manual = "# 我的记忆\r\n\r\n手写段落，保留行尾空格。  \r\n参见[我的示例](examples.md)。\r\n"
  await files.saveUserMemory("", manual + "\r\n- [课堂汇报](abilities/slides.md)\r\n")
  const ability = { scope: "ability", ability_id: "slides", ability_title: "课堂汇报", entry_id: "format",
    text: "使用长句。", active: true, supported_at: first, corrected_by_user: false, sources: [], note_ids: ["old"] }
  await files.putRecord("memory-entry", "ability:slides:format", ability)
  await files.putRecord("memory-entry", "ability:slides:cover", { ...ability, entry_id: "cover", text: "封面配图。", active: false })
  const oldPage = "# 课堂汇报\n\n<!-- memory-entry:format -->\n<!-- corrected-by-user -->\n- 使用短句。\n  每页一个结论。\n  - 来源 [old](../notes/old.json)\n<!-- /memory-entry:format -->\n\n<!-- memory-entry:cover inactive -->\n<!-- /memory-entry:cover -->\n"
  await files.saveMemoryAbility("slides", "", oldPage)
  await reviews.start()
  await reviews.stop()
  const disk = await readFile(path, "utf8")
  assert.ok(disk.startsWith(manual))
  assert.match(disk, /课堂汇报：使用短句。\r\n  每页一个结论。/)
  assert.doesNotMatch(disk, /使用长句|封面配图|来源|notes\/old|abilities\/slides/)
  assert.equal((await reviews.readGlobalMemory()).markdown, disk)
  assert.equal((await reviews.listEntries()).find(entry => entry.entry_id === "format")?.text, "使用短句。\n每页一个结论。")
  await writeFile(path, manual)
  const reopened = new MemoryEntries(new Files(files.superdot))
  assert.equal((await reopened.readGlobalMemory()).markdown, manual)
  assert.equal((await reopened.list()).filter(entry => entry.active).length, 0)
})

test("逐字读取用户的增改删，整理可原位改写手写偏好，用户也可改写整理结果", async t => {
  const { files, reviews, path } = await fixture(t)
  const manual = "# 我的记忆\r\n\r\n先讲定义。\r\n"
  assert.deepEqual(await reviews.saveUserMemory("", manual), { code: "OK", markdown: manual })
  const added = manual + "\r\n回复用中文。  "
  for (const text of [added, added.replace("中文", "简体中文"), manual]) {
    await writeFile(path, text)
    assert.equal((await reviews.readGlobalMemory()).markdown, await readFile(path, "utf8"))
    assert.equal((await reviews.readGlobalMemory()).markdown, text)
  }
  const notification_id = "review-handwritten"
  const { sources: _sources, ...proposal } = edit("teaching", "先讲定义。", "先举一个具体例子。")
  await files.putRecord("memory-review", notification_id, { notification_id, state: "confirmed", note_ids: proposal.note_ids,
    occurred_at: later, result: null, remind_after: null })
  const result = await reviews.finishMemoryReview({ notification_id, edits: [proposal] })
  assert.deepEqual(result, { code: "OK", notification_id, state: "completed", result: { reviewed_count: 1, changed_entries: 1 } })
  const published = (await reviews.readGlobalMemory()).markdown
  assert.equal(published, await readFile(path, "utf8"))
  assert.match(published, /先举一个具体例子。/)
  assert.doesNotMatch(published, /先讲定义|note-teaching/)

  const user = published.replace("先举一个具体例子。", "先举生活中的例子。")
  assert.deepEqual(await reviews.saveUserMemory(published, user), { code: "OK", markdown: user })
  assert.deepEqual(await reviews.saveUserMemory(published, manual), { code: "CONFLICT" })
  assert.equal((await reviews.readGlobalMemory()).markdown, user)
  const entries = new MemoryEntries(files)
  const revised = edit("teaching", "先举生活中的例子。", "先举一个日常例子，再解释概念。", "2026-11-03T09:00:00Z")
  assert.deepEqual(await entries.applyReview("revise-again", [revised]), { code: "OK", changed_entries: 1 })
  const final = await readFile(path, "utf8")
  assert.equal((await reviews.readGlobalMemory()).markdown, final)
  assert.match(final, /先举一个日常例子，再解释概念。/)
  assert.doesNotMatch(final, /先举生活中的例子/)

  await writeFile(path, "# 我的记忆\n\n先讲我的例子。\n")
  const plain = edit("teaching", "先讲我的例子。", "先讲我的例子，再画图。", "2026-11-04T09:00:00Z")
  assert.deepEqual(await entries.applyReview("revise-plain", [plain]), { code: "OK", changed_entries: 1 })
  assert.equal((await reviews.listEntries())[0].text, plain.text)
  assert.match((await reviews.readGlobalMemory()).markdown, /先讲我的例子，再画图。/)
})

test("暂存期间可读上一版；用户此时新增段落，整批基于最新正文发布", async t => {
  const { files, reviews, path } = await fixture(t)
  const manual = "# 我的记忆\n\n先讲定义。\n"
  await reviews.saveUserMemory("", manual)
  const staged = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const putRecord = files.putRecord.bind(files)
  const hook = t.mock.method(files, "putRecord", async (kind: string, key: string, value: object) => {
    await putRecord(kind, key, value)
    if (kind === "memory-entry-review" && key === "batch") {
      hook.mock.restore()
      staged.resolve()
      await resume.promise
    }
  })
  const edits = [edit("teaching", "先讲定义。", "先看例子。"),
    { ...edit("format", null, "用短句。"), scope: "ability" as const, ability_id: "slides", ability_title: "课堂汇报" }]
  const entries = new MemoryEntries(files)
  const publishing = entries.applyReview("batch", edits)
  const user = manual + "\n用户刚写的无关段落。  \n"
  try {
    await staged.promise
    assert.equal((await reviews.readGlobalMemory()).markdown, manual)
    await writeFile(path, user)
    assert.equal((await reviews.readGlobalMemory()).markdown, user)
  } finally { resume.resolve() }
  const done = { code: "OK", changed_entries: 2 }
  assert.deepEqual(await publishing, done)
  const final = await readFile(path, "utf8")
  assert.equal((await reviews.readGlobalMemory()).markdown, final)
  assert.ok(final.includes("用户刚写的无关段落。  \n"))
  assert.match(final, /先看例子。/)
  assert.match(final, /课堂汇报：用短句。/)
  assert.doesNotMatch(final, /先讲定义|来源|\.json/)
  assert.equal(await files.readMemoryAbility("slides"), "")
  assert.deepEqual(await new MemoryEntries(new Files(files.superdot)).applyReview("batch", edits), done)
  assert.equal(await readFile(path, "utf8"), final)
})

test("多个作用域可使用同一条目 ID，工作台修改的是主文件中的对应偏好", async t => {
  const { files, reviews, path } = await fixture(t)
  const entries = new MemoryEntries(files)
  const global = edit("style", null, "回复用中文。")
  const slides = { ...global, scope: "ability" as const, ability_id: "slides", ability_title: "课堂汇报", text: "每页一个结论。" }
  const report = { ...slides, ability_id: "report", ability_title: "周报", text: "列出风险。" }
  assert.deepEqual(await entries.applyReview("scopes", [global, slides, report]), { code: "OK", changed_entries: 3 })
  assert.equal((await reviews.correctAbilityEntry("slides", "style", slides.text, "每页一句。")).code, "OK")
  assert.equal((await reviews.correctAbilityEntry("slides", "style", slides.text, "每页一句。")).code, "REPLAYED")
  const disk = await readFile(path, "utf8")
  assert.match(disk, /回复用中文。/)
  assert.match(disk, /课堂汇报：每页一句。/)
  assert.match(disk, /周报：列出风险。/)
  assert.doesNotMatch(disk, /每页一个结论|note-style/)
  assert.equal((await reviews.listEntries({ scope: "ability", ability_id: "slides" }))[0].text, "每页一句。")
  assert.equal((await reviews.readGlobalMemory()).markdown, disk)
})

test("手写原文有两处时返回冲突，整份正文保持原样", async t => {
  const { files, reviews, path } = await fixture(t)
  const original = "# 课堂\n\n先看例子。\n\n# 周报\n\n先看例子。"
  await reviews.saveUserMemory("", original)
  const outcome = await new MemoryEntries(files).applyReview("ambiguous", [edit("example", "先看例子。", "先看图。")])
  assert.equal(outcome.code, "CONFLICT")
  assert.equal(await readFile(path, "utf8"), original)
})

test("原来只有根目录的 MEMORY.md 时，首次读取和保存也使用同一份完整正文", async t => {
  const { files, reviews, path } = await fixture(t)
  const original = "手写偏好。  \r\n\r\n[我的笔记](notes/mine.json)"
  await writeFile(join(files.superdot, "MEMORY.md"), original)
  assert.equal((await reviews.readGlobalMemory()).markdown, original)
  assert.equal(await readFile(path, "utf8"), original)
  const user = original + "\r\n换行后再写一段。"
  assert.deepEqual(await reviews.saveUserMemory(original, user), { code: "OK", markdown: user })
  const proposal = edit("source", null, "习惯先看例子。[工单](../notes/n-1.json)")
  assert.deepEqual(await new MemoryEntries(files).applyReview("with-source", [proposal]), { code: "INVALID_INPUT", prepared: false })
  assert.equal((await reviews.readGlobalMemory()).markdown, user)
  assert.equal(await readFile(path, "utf8"), user)
})

test("旧能力例外尚未写完的手工停用落在主文件，原操作可重投", async t => {
  const { files, reviews, path } = await fixture(t)
  const target = { scope: "ability" as const, ability_id: "report", entry_id: "defense" }
  const rule = { ...target, entry_id: "closing" }
  const entry = { ...target, ability_title: "汇报", text: "致谢", active: true, supported_at: first,
    corrected_by_user: false, sources: [], note_ids: ["note"], exception: { applies_when: "答辩", rule } }
  const { exception: _exception, ...general } = entry
  await files.putRecord("memory-entry", "ability:report:closing", { ...general, ...rule, text: "列出待办" })
  const before = '<!-- memory-entry:defense exception={"applies_when":"答辩","rule":"ability:report:closing"} -->\n- 致谢\n  - 来源 [note](../notes/note.json)\n<!-- /memory-entry:defense -->'
  await files.putRecord("memory-entry", "ability:report:defense", entry)
  await files.saveMemoryAbility("report", "", "<!-- memory-entry:closing -->\n- 列出待办\n  - 来源 [note](../notes/note.json)\n<!-- /memory-entry:closing -->\n\n" + before + "\n")
  const operation = { action: "deactivate" as const, operation_id: "disable", expected_text: "致谢" }
  await files.putRecord("memory-exception-operation", "$pending", { target, operation, before, entry: {
    ...entry, active: false, corrected_by_user: true, user_operations: [{ action: operation.action, operation_id: "disable", occurred_at: later }],
  } })
  const receipt = await reviews.setExceptionState(target, operation)
  assert.equal(receipt.code, "REPLAYED")
  assert.ok("entry" in receipt && !receipt.entry.active)
  const markdown = await readFile(path, "utf8")
  assert.match(markdown, /列出待办/)
  assert.doesNotMatch(markdown, /致谢|来源/)
})

for (const published of [false, true]) test(`旧批次在主文件${published ? "发布后" : "发布前"}中断，接续后能力偏好只出现一次`, async t => {
  const { files, reviews, path } = await fixture(t)
  const manual = "# 手写记忆\n"
  await files.saveUserMemory("", manual)
  const indexed = manual + "\n- [周报](abilities/report.md)\n"
  const proposal = { ...edit("format", null, "列出待办。"), scope: "ability" as const, ability_id: "report", ability_title: "周报" }
  const { expected_text: _expected, evidence: _evidence, ...details } = proposal
  const entry = { ...details, active: true, corrected_by_user: false, supported_at: first }
  const page = "# 周报\n\n<!-- memory-entry:format -->\n- 列出待办。\n  - 来源 [note-format](../notes/note-format.json)\n<!-- /memory-entry:format -->\n"
  const plan = { edits: [proposal], entries: [entry], changed_entries: 1, applied: false, documents: [
    { ability_id: "report", expected: "", markdown: page }, { expected: manual, markdown: indexed, uses_staging: true },
  ] }
  const save = files.saveReviewMemory("old", manual, indexed, async () => {
    await files.putRecord("memory-entry-review", "old", plan)
    await files.saveMemoryAbility("report", "", page)
    if (!published) throw new Error("模拟发布前退出")
  })
  if (published) assert.equal((await save).code, "OK")
  else await assert.rejects(save, /模拟发布前退出/)

  const snapshot = (await reviews.readGlobalMemory()).markdown
  assert.equal(snapshot.includes(proposal.text), published)
  assert.equal(snapshot, await readFile(path, "utf8"))
  await writeFile(path, snapshot + "\n保留刚写的段落。")
  const resumed = new MemoryEntries(new Files(files.superdot))
  const done = { code: "OK", changed_entries: 1 }
  assert.deepEqual(await resumed.applyReview("old", [proposal]), done)
  assert.deepEqual(await resumed.applyReview("old", [proposal]), done)
  const final = (await resumed.readGlobalMemory()).markdown
  assert.equal(final, await readFile(path, "utf8"))
  assert.equal(final.split(proposal.text).length - 1, 1)
  assert.match(final, /保留刚写的段落。/)
  assert.doesNotMatch(final, /来源|\.json|abilities\//)
  assert.deepEqual((await resumed.list())[0].sources, proposal.sources)
})
