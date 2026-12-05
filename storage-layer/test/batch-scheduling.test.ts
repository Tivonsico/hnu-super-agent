import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { Files } from "../../execution-layer/core/src/files.ts"
import { Notifications } from "../../execution-layer/core/src/notifications.ts"
import { Tickets } from "../../execution-layer/core/src/tickets.ts"
import { MemoryReviews } from "../src/memory-review.ts"

const now = "2026-12-05T09:00:00.000Z"
type Batch = { notification_id: string; note_ids: readonly string[] }

async function fixture(t: TestContext) {
  const local = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(local, { recursive: true })
  const root = await mkdtemp(join(local, "batch-scheduling-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(root)
  const notices = new Notifications(files)
  const tickets = new Tickets(files, () => now)
  const reviews = new MemoryReviews(files, notices, () => now, async note_id => {
    const read = await files.readCommittedNote({ note_id })
    return read.code === "OK" ? { ...read, records: [], operations: [], missing_refs: [] } : read
  })
  const workspace = join(root, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  async function commit(note_id: string) {
    const ticket_id = "ticket-" + note_id
    const created = await tickets.create({ ticket_id, package_id: "pkg-" + note_id,
      title: note_id, description: "课程", requirement: "整理笔记" }, "router")
    assert.equal(created.code, "OK")
    const note = { note_id, ticket_id, session_id: "worker-" + ticket_id, created_at: now,
      content: "工单已完成。", evidence_refs: [{ kind: "node", id: ticket_id + "/1" }] }
    await writeFile(join(workspace, "notes", note_id + ".json"), JSON.stringify(note))
    const saved = await tickets.append({ ticket_id, node: { node_id: ticket_id + "/note",
      kind: "note", text: note.content, refs: [{ kind: "note", id: note_id }] } }, workspace)
    assert.equal(saved.code, "OK")
  }
  return { files, notices, reviews, commit }
}

test("空库启动零回调，提交一份笔记后自动开批", async t => {
  const { files, notices, reviews, commit } = await fixture(t)
  const batches: Batch[] = []
  await reviews.start(async (notification_id, note_ids) => {
    batches.push({ notification_id, note_ids })
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  try {
    assert.deepEqual(batches, [])
    assert.deepEqual(await files.recordIds("memory-review"), [])
    await commit("A")
    await Promise.all([reviews.check(), reviews.check()])
  } finally { await reviews.stop() }
  assert.deepEqual(batches.map(batch => batch.note_ids), [["A"]])
  const [batch] = batches
  const saved = await reviews.readMemoryReview(batch)
  assert.equal(saved.code, "OK")
  assert.equal(saved.state, "completed")
  assert.deepEqual(saved.result, { reviewed_count: 1, changed_entries: 0 })
  assert.deepEqual(await notices.list(), [])
})

test("首批固定 A、B，并发唤醒只运行一个回调，完成后自动处理 C", async t => {
  const { files, reviews, commit } = await fixture(t)
  await commit("old")
  await files.putRecord("memory-review", "previous", { notification_id: "previous", occurred_at: now,
    state: "completed", note_ids: ["old"], submission: [], result: { reviewed_count: 1, changed_entries: 0 }, remind_after: null })
  await commit("A")
  await reviews.check()
  await commit("B")

  const batches: Batch[] = []
  const firstRead = Promise.withResolvers<Awaited<ReturnType<MemoryReviews["readMemoryReview"]>>>()
  const resume = Promise.withResolvers<void>()
  const secondDone = Promise.withResolvers<void>()
  let running = 0
  let peak = 0
  await reviews.start(async (notification_id, note_ids) => {
    batches.push({ notification_id, note_ids })
    peak = Math.max(peak, ++running)
    const first = batches.length === 1
    try {
      if (first) {
        firstRead.resolve(await reviews.readMemoryReview({ notification_id }))
        await resume.promise
      }
      await reviews.finishMemoryReview({ notification_id, edits: [] })
      if (!first) secondDone.resolve()
    } finally { running-- }
  })
  try {
    const saved = await firstRead.promise
    assert.equal(saved.code, "OK")
    assert.equal(saved.state, "confirmed")
    const [first] = batches
    assert.equal(saved.notification_id, first.notification_id)
    assert.deepEqual(saved.note_ids, ["A", "B"])
    await commit("C")
    await Promise.all([reviews.check(), reviews.check()])
    assert.deepEqual(batches.map(batch => batch.note_ids), [["A", "B"]])
    assert.equal((await reviews.readReviewNote({ ...first, note_id: "A" })).code, "OK")
    assert.deepEqual(await reviews.readReviewNote({ ...first, note_id: "C" }), { code: "REF_NOT_FOUND" })
    const edit = { scope: "global", entry_id: "style", expected_text: null, text: "用短句。",
      note_ids: ["C"], evidence: [{ note_id: "C", kind: "message", id: "msg" }] }
    assert.deepEqual(await reviews.finishMemoryReview({ ...first, edits: [edit] }), { code: "INVALID_INPUT" })
    assert.deepEqual(await reviews.readMemoryReview(first), saved)
    assert.equal((await files.recordIds("memory-review")).length, 2)
    resume.resolve()
    await secondDone.promise
  } finally { resume.resolve(); await reviews.stop() }
  assert.equal(peak, 1)
  assert.deepEqual(batches.map(batch => batch.note_ids), [["A", "B"], ["C"]])
  assert.notEqual(batches[0].notification_id, batches[1].notification_id)
  for (const batch of batches) {
    const saved = await reviews.readMemoryReview(batch)
    assert.equal(saved.code, "OK")
    assert.deepEqual(saved.note_ids, batch.note_ids)
    assert.equal(saved.state, "completed")
    assert.deepEqual(saved.result, { reviewed_count: batch.note_ids.length, changed_entries: 0 })
  }
  const after = t.mock.fn(async () => {})
  await reviews.start(after)
  await reviews.stop()
  assert.equal(after.mock.callCount(), 0)
})

for (const state of ["confirmed", "pending"]) test(`已有固定清单时启动只接续原批次（${state}）`, async t => {
  const { files, reviews, commit } = await fixture(t)
  await commit("A")
  await files.putRecord("memory-review", "existing", { notification_id: "existing", occurred_at: now,
    state, note_ids: state === "confirmed" ? ["A"] : [], result: null, remind_after: null })
  if (state === "pending")
    await files.putRecord("memory-answer", "existing", { answer: "allow", received_at: now, note_ids: ["A"] })
  await commit("B")
  const batches: Batch[] = []
  await reviews.start(async (notification_id, note_ids) => {
    batches.push({ notification_id, note_ids })
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  await reviews.stop()
  assert.deepEqual(batches, [{ notification_id: "existing", note_ids: ["A"] }])
  const saved = await reviews.readMemoryReview({ notification_id: "existing" })
  assert.equal(saved.code, "OK")
  assert.equal(saved.state, "completed")
})

test("旧邀请已选稍后，启动时仍立即整理待处理笔记", async t => {
  const { files, reviews, commit } = await fixture(t)
  await commit("A")
  await files.putRecord("memory-review", "invitation", { notification_id: "invitation", occurred_at: now,
    state: "pending", note_ids: [], result: null, remind_after: null })
  await files.putRecord("memory-answer", "invitation", { answer: "later", received_at: now, note_ids: [] })
  const batches: Batch[] = []
  await reviews.start(async (notification_id, note_ids) => {
    batches.push({ notification_id, note_ids })
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  await reviews.stop()
  assert.deepEqual(batches.map(batch => batch.note_ids), [["A"]])
  assert.notEqual(batches[0].notification_id, "invitation")
  const previous = await reviews.readMemoryReview({ notification_id: "invitation" })
  assert.equal(previous.code, "OK")
  assert.equal(previous.state, "deferred")
})
