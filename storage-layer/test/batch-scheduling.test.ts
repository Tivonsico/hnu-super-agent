import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Files } from "../../execution-layer/core/src/files.ts"
import { MessageTools } from "../../execution-layer/core/src/message-tools.ts"
import { Notifications } from "../../execution-layer/core/src/notifications.ts"
import { Orchestrator } from "../../execution-layer/core/src/orchestrator.ts"
import { Tickets } from "../../execution-layer/core/src/tickets.ts"
import { FakeLoop } from "../../execution-layer/core/test/fake-loop.ts"
import { runDreamer } from "../src/dreamer.ts"
import { MemoryReviews, type MemoryReviewOptions } from "../src/memory-review.ts"

const now = "2026-12-05T09:00:00.000Z"
const expectedErrorOptions = [
  { value: "retry", label: "重试本批整理" },
  { value: "dismiss", label: "暂不重试，关闭提醒" },
]
type Batch = { notification_id: string; note_ids: readonly string[] }

async function fixture(t: TestContext, options?: MemoryReviewOptions) {
  const local = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(local, { recursive: true })
  const root = await mkdtemp(join(local, "batch-scheduling-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(root)
  const notices = new Notifications(files)
  const tickets = new Tickets(files, () => now)
  const reviews = new MemoryReviews(files, notices, () => now, async note_id => {
    const read = await files.readCommittedNote({ note_id })
    return read.code === "OK"
      ? {
          ...read,
          records: [{
            ref: { id: "msg-" + note_id }, type: "text", source: "qq", account_id: "me",
            conversation_id: "chat", message_id: "msg-" + note_id, sender_id: "me",
            sender_is_confirmed_user: true, sent_at: now, reply_to_message_id: null, content: "我偏好" + note_id,
          }],
          operations: [],
          missing_refs: [],
        }
      : read
  }, options)
  const workspace = join(root, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  async function commit(note_id: string) {
    const ticket_id = "ticket-" + note_id
    const created = await tickets.create({ ticket_id, package_id: "pkg-" + note_id,
      title: note_id, description: "课程", requirement: "整理笔记" }, "router")
    assert.equal(created.code, "OK")
    const note = { note_id, ticket_id, session_id: "worker-" + ticket_id, created_at: now,
      content: "工单已完成。", evidence_refs: [{ kind: "message" as const, id: "msg-" + note_id }] }
    await writeFile(join(workspace, "notes", note_id + ".json"), JSON.stringify(note))
    const saved = await tickets.append({ ticket_id, node: { node_id: ticket_id + "/note",
      kind: "note", text: note.content, refs: [{ kind: "note", id: note_id }] } }, workspace)
    assert.equal(saved.code, "OK")
  }
  return { root, files, notices, reviews, commit }
}

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await check()) return
    await sleep(10)
  }
  throw new Error("等待状态超时")
}

function assertReopened(review: Awaited<ReturnType<MemoryReviews["readMemoryReview"]>>) {
  assert.equal(review.code, "OK")
  assert.equal(review.state, "confirmed")
  assert.equal(review.attempt, 0)
  assert.equal(review.last_failure, undefined)
  assert.equal(review.failure_reason, undefined)
  assert.equal(review.dismissed, undefined)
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
    state: "completed", note_ids: ["old"], submission: [], result: { reviewed_count: 1, changed_entries: 0 } })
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

test("已有 confirmed 固定清单时启动只接续原批次；历史 pending/deferred 旧邀请被忽略且不被覆写", async t => {
  const { files, reviews, commit } = await fixture(t)
  await commit("A")
  await files.putRecord("memory-review", "existing", { notification_id: "existing", occurred_at: now,
    state: "confirmed", note_ids: ["A"], result: null })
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

  // 遗留的 pending / deferred 旧邀请不覆写原 ID，新笔记用新批次 ID 自动整理
  await files.putRecord("memory-review", "legacy-pending", { notification_id: "legacy-pending", occurred_at: now,
    state: "pending", note_ids: [], result: null, remind_after: null })
  await files.putRecord("memory-review", "legacy-deferred", { notification_id: "legacy-deferred", occurred_at: now,
    state: "deferred", note_ids: [], result: null, remind_after: "2026-12-06T09:00:00.000Z" })
  await commit("C")
  const nextBatches: Batch[] = []
  await reviews.start(async (notification_id, note_ids) => {
    nextBatches.push({ notification_id, note_ids })
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  await reviews.stop()
  assert.deepEqual(nextBatches.map(b => b.note_ids), [["B", "C"]])
  assert.notEqual(nextBatches[0].notification_id, "legacy-pending")
  assert.notEqual(nextBatches[0].notification_id, "legacy-deferred")
  assert.partialDeepStrictEqual(await reviews.readMemoryReview({ notification_id: "legacy-pending" }), { state: "pending" })
  assert.partialDeepStrictEqual(await reviews.readMemoryReview({ notification_id: "legacy-deferred" }), { state: "deferred" })
})

test("Dreamer 返回非法 JSON 达重试上限后挂起、每次重试开新会话且不阻塞后续新批次", async t => {
  const fastDelays = { retryDelays: { deterministic: [10, 20], transient: [10, 20, 30] } }
  const { root, files, notices, commit } = await fixture(t)
  const messages = new Map<string, { ref: { id: string }; type: "text"; source: "qq"; account_id: "me"; conversation_id: string; message_id: string; sender_id: "me"; sender_is_confirmed_user: true; sent_at: string; reply_to_message_id: null; content: string }>()
  for (const id of ["A", "B"]) {
    messages.set("msg-" + id, {
      ref: { id: "msg-" + id }, type: "text", source: "qq", account_id: "me", conversation_id: "chat",
      message_id: "msg-" + id, sender_id: "me", sender_is_confirmed_user: true, sent_at: now,
      reply_to_message_id: null, content: "偏好 " + id,
    })
  }
  const seenSessions: string[] = []
  const seenFailures: unknown[] = []
  const badReplies = ["这不是 JSON 提案", "```json\n{\"edits\":[]}\n```", "still bad"]
  let badCalls = 0
  const loop = new FakeLoop({
    dreamer: [async ({ binding, spec, tool }) => {
      seenSessions.push(spec.sessionId)
      seenFailures.push(binding.previous_failure)
      for (const id of binding.note_ids) await tool("readReviewNote", { note_id: id })
      if (binding.note_ids.includes("A")) return { text: badReplies[badCalls++] ?? "bad" }
      return { text: '{"edits":[]}' }
    }],
  })
  const store = new MessageTools({
    readRawInBatch: async ids => ({ code: "OK", records: ids.map(id => messages.get(id)).filter((m): m is NonNullable<typeof m> => Boolean(m)), missing_refs: [] }),
    readPackage: async () => ({ code: "REF_NOT_FOUND" }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  const host = new Orchestrator({ superdot: root, files, loop, store, clock: () => now })
  // 使用带快速退避的 MemoryReviews 验证完整 runDreamer 闭环
  const reviews = new MemoryReviews(files, notices, () => now, noteId => host.memory.readReviewNote({ notification_id: "unused", note_id: noteId }).then(() => ({
    code: "OK" as const,
    note: { note_id: noteId, ticket_id: "ticket-" + noteId, session_id: "worker-ticket-" + noteId, created_at: now, content: "笔记", evidence_refs: [{ kind: "message", id: "msg-" + noteId }] },
    records: [messages.get("msg-" + noteId)!],
    operations: [],
    missing_refs: [],
  })), fastDelays)
  const fakeHost = { memory: reviews } as unknown as Orchestrator

  await commit("A")
  await reviews.start(id => runDreamer(fakeHost, loop, id))
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "failed"))
    // 1 次首次 + 2 次确定性重试 = 3 次，且每次为独立新会话
    assert.equal(seenSessions.length, 3)
    assert.equal(new Set(seenSessions).size, 3)
    assert.equal(seenFailures[0], undefined)
    assert.match(String((seenFailures[1] as { reason?: string })?.reason), /有效的 JSON/)
    assert.match(String((seenFailures[2] as { reason?: string })?.reason), /有效的 JSON/)

    const [failedReview] = await files.listRecords<{ notification_id: string; state: string; last_failure?: string }>("memory-review")
    assert.equal(failedReview.state, "failed")
    assert.equal(failedReview.last_failure, "INVALID_JSON")
    const pendingNotices = await notices.list("pending")
    assert.equal(pendingNotices.length, 1)
    assert.equal(pendingNotices[0].origin, "Dreamer")
    assert.equal(pendingNotices[0].code, "ERROR")
    assert.deepEqual(pendingNotices[0].options, expectedErrorOptions)
    assert.match(pendingNotices[0].content, /INVALID_JSON/)
    assert.match(pendingNotices[0].content, /重试本批整理/)
    assert.match(pendingNotices[0].content, /暂不重试，关闭提醒/)
    assert.deepEqual(await notices.handle(pendingNotices[0].id), { code: "INVALID_INPUT" })
    assert.deepEqual(await notices.handle(pendingNotices[0].id, ""), { code: "INVALID_INPUT" })
    assert.deepEqual(await notices.handle(pendingNotices[0].id, "invalid"), { code: "INVALID_INPUT" })
    assert.equal((await notices.list("pending")).length, 1)

    // 确认达到上限后不会继续死循环烧 Token
    await sleep(60)
    assert.equal(seenSessions.length, 3)

    // 后续提交新笔记 B，不会被挂起的 A 阻塞，立即正常开批并完成
    await commit("B")
    await reviews.check()
    await waitUntil(async () => (await files.listRecords<{ state: string; note_ids: string[] }>("memory-review"))
      .some(r => r.state === "completed" && r.note_ids.includes("B")))
    assert.equal(seenSessions.length, 4)

    // 通过通知栏人工选择「重试本批整理」，重置原失败批次 A 并重新运行完成
    const retryLoop = new FakeLoop({
      dreamer: [async ({ binding, tool }) => {
        for (const id of binding.note_ids) await tool("readReviewNote", { note_id: id })
        return { text: '{"edits":[]}' }
      }],
    })
    await reviews.stop()
    const handled = await notices.handle(pendingNotices[0].id, "retry")
    assert.deepEqual(handled, { code: "OK", id: pendingNotices[0].id, state: "handled", accepted: true })
    assertReopened(await reviews.readMemoryReview({ notification_id: failedReview.notification_id }))
    await reviews.start(id => runDreamer(fakeHost, retryLoop, id))
    await waitUntil(async () => (await reviews.readMemoryReview({ notification_id: failedReview.notification_id })).state === "completed")
    assert.deepEqual(await notices.list("pending"), [])
    const handledNotices = await notices.list("handled")
    assert.equal(handledNotices.length, 1)
    assert.equal(handledNotices[0].id, pendingNotices[0].id)
    assert.equal(handledNotices[0].answer, "retry")
  } finally {
    await reviews.stop()
  }
})

test("Dreamer 遇 CONFLICT 时重拉最新快照并携带错误原因重试后一次修复", async t => {
  const { root, files, notices, commit } = await fixture(t)
  const fastDelays = { retryDelays: { deterministic: [10, 20], transient: [10, 20] } }
  const messages = new Map([["msg-A", {
    ref: { id: "msg-A" }, type: "text" as const, source: "qq", account_id: "me", conversation_id: "chat",
    message_id: "msg-A", sender_id: "me", sender_is_confirmed_user: true, sent_at: "2026-12-06T09:00:00.000Z",
    reply_to_message_id: null, content: "以后改用英文汇报。",
  }]])
  const reviews = new MemoryReviews(files, notices, () => now, async noteId => ({
    code: "OK",
    note: { note_id: noteId, ticket_id: "ticket-" + noteId, session_id: "worker", created_at: now, content: "改用英文", evidence_refs: [{ kind: "message", id: "msg-A" }] },
    records: [messages.get("msg-A")!],
    operations: [],
    missing_refs: [],
  }), fastDelays)
  const fakeHost = { memory: reviews } as unknown as Orchestrator

  // 预先写入旧条目
  await reviews.saveUserMemory("", "<!-- memory-entry:lang -->\n- 汇报用中文。\n<!-- /memory-entry:lang -->\n")
  await files.putRecord("memory-entry", "global:lang", {
    scope: "global", entry_id: "lang", text: "汇报用中文。", note_ids: ["old"],
    sources: [{ note_id: "old", kind: "message", id: "msg-old", text: "用中文", occurred_at: "2026-12-01T09:00:00.000Z" }],
    corrected_by_user: false, active: true, supported_at: "2026-12-01T09:00:00.000Z",
  })

  const attempts: { sessionId: string; previousFailure: unknown }[] = []
  const loop = new FakeLoop({
    dreamer: [async ({ binding, spec, tool }) => {
      const round = attempts.length
      attempts.push({ sessionId: spec.sessionId, previousFailure: binding.previous_failure })
      await tool("readReviewNote", { note_id: "A" })
      if (round === 0) {
        // 第 1 次故意给错 expected_text 触发 CONFLICT
        return {
          text: JSON.stringify({
            edits: [{
              scope: "global", entry_id: "lang", expected_text: "错误的旧文本", text: "汇报改用英文。",
              note_ids: ["A"], evidence: [{ note_id: "A", kind: "message", id: "msg-A" }],
            }],
          }),
        }
      }
      // 第 2 次看到 previous_failure 后用最新 entries[].text 修正并成功
      const current = binding.entries.find((e: { entry_id: string }) => e.entry_id === "lang")
      return {
        text: JSON.stringify({
          edits: [{
            scope: "global", entry_id: "lang", expected_text: current.text, text: "汇报改用英文。",
            note_ids: ["A"], evidence: [{ note_id: "A", kind: "message", id: "msg-A" }],
          }],
        }),
      }
    }],
  })

  await commit("A")
  await reviews.start(id => runDreamer(fakeHost, loop, id))
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "completed"))
    assert.equal(attempts.length, 2)
    assert.notEqual(attempts[0].sessionId, attempts[1].sessionId)
    assert.match(String((attempts[1].previousFailure as { reason?: string })?.reason), /expected_text/)
    assert.match((await reviews.readGlobalMemory()).markdown, /汇报改用英文。/)
  } finally {
    await reviews.stop()
  }
})

test("MEMORY_TOO_LARGE 立即挂起不重跑模型、不阻塞后续批次；缩短 MEMORY.md 后零模型调用恢复完成", async t => {
  const { files, notices, reviews, commit } = await fixture(t, { retryDelays: { deterministic: [10], transient: [10] } })
  const bigPadding = "A".repeat(8 * 1024 * 1024 - 1100)
  assert.equal((await reviews.saveUserMemory("", bigPadding)).code, "OK")
  await commit("A")

  let dreamerCalls = 0
  await reviews.start(async (notification_id, note_ids) => {
    dreamerCalls++
    const res = await reviews.finishMemoryReview({
      notification_id,
      edits: note_ids.includes("A")
        ? [{
            scope: "global", entry_id: "too-big", expected_text: null, text: "这条新偏好会把总大小撑爆上限".repeat(20),
            note_ids: ["A"], evidence: [{ note_id: "A", kind: "message", id: "msg-A" }],
          }]
        : [],
    })
    if (res.code !== "OK" && res.code !== "REPLAYED") throw new Error(res.code)
  })
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "failed"))
    // 不应重跑 Dreamer，只调用 1 次即挂起
    await sleep(50)
    assert.equal(dreamerCalls, 1)
    const [failedA] = await files.listRecords<{ notification_id: string; state: string; last_failure?: string }>("memory-review")
    assert.equal(failedA.state, "failed")
    assert.equal(failedA.last_failure, "MEMORY_TOO_LARGE")
    const oversizedNotices = await notices.list("pending")
    assert.equal(oversizedNotices.length, 1)
    assert.deepEqual(oversizedNotices[0].options, expectedErrorOptions)
    assert.match(oversizedNotices[0].content, /记忆管理/)
    assert.doesNotMatch(oversizedNotices[0].content, /用户记忆/)
    assert.match(oversizedNotices[0].content, /重试本批整理/)
    assert.match(oversizedNotices[0].content, /暂不重试，关闭提醒/)

    // 后续新笔记 B（无需改正文）不受阻塞正常完成
    await commit("B")
    await reviews.check()
    await waitUntil(async () => (await files.listRecords<{ state: string; note_ids: string[] }>("memory-review"))
      .some(r => r.state === "completed" && r.note_ids.includes("B")))
    assert.equal(dreamerCalls, 2)

    // 用户缩短 MEMORY.md 后，自动重放已保存的 submission 完成 A，且不再调用 Dreamer 模型（dreamerCalls 保持为 2）
    assert.equal((await reviews.saveUserMemory(bigPadding, "# 精简后的记忆\n")).code, "OK")
    await waitUntil(async () => (await reviews.readMemoryReview({ notification_id: failedA.notification_id })).state === "completed")
    assert.equal(dreamerCalls, 2)
    assert.match((await reviews.readGlobalMemory()).markdown, /这条新偏好会把总大小撑爆上限/)
    assert.deepEqual(await notices.handle(oversizedNotices[0].id, "retry"), {
      code: "OK", id: oversizedNotices[0].id, state: "handled",
    })
  } finally {
    await reviews.stop()
  }
})

test("临时故障按指数退避重试 3 次后挂起，处理通知可手动重试恢复", async t => {
  const { files, notices, reviews, commit } = await fixture(t, { retryDelays: { deterministic: [10], transient: [15, 30, 60] } })
  await commit("A")
  const timestamps: number[] = []
  let shouldFail = true
  await reviews.start(async notification_id => {
    timestamps.push(Date.now())
    if (shouldFail) throw new Error("STORE_UNAVAILABLE")
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "failed"))
    // 1 次首次 + 3 次指数退避重试 = 4 次
    assert.equal(timestamps.length, 4)
    assert.ok(timestamps[3] - timestamps[0] >= 80, "应经过多轮退避等待后再挂起")
    const [failed] = await files.listRecords<{ notification_id: string; state: string; last_failure?: string }>("memory-review")
    assert.equal(failed.state, "failed")
    assert.equal(failed.last_failure, "STORE_UNAVAILABLE")

    const [notice] = await notices.list("pending")
    assert.ok(notice && notice.origin === "Dreamer" && notice.code === "ERROR")
    assert.deepEqual(notice.options, expectedErrorOptions)
    assert.deepEqual(await notices.handle(notice.id), { code: "INVALID_INPUT" })
    shouldFail = false
    assert.deepEqual(await notices.handle(notice.id, "retry"), {
      code: "OK", id: notice.id, state: "handled", accepted: true,
    })
    await waitUntil(async () => (await reviews.readMemoryReview({ notification_id: failed.notification_id })).state === "completed")
    assert.equal(timestamps.length, 5)
  } finally {
    await reviews.stop()
  }
})

test("失败通知选择 dismiss 后关闭提醒并持久化放弃标记，不自动重跑也不阻塞新笔记；显式重试清除放弃标记并完成", async t => {
  const fastDelays = { retryDelays: { deterministic: [10], transient: [10] } }
  const { files, notices, reviews, commit } = await fixture(t, fastDelays)
  await commit("A")
  const calls: string[][] = []
  let failA = true
  const run = async (target: MemoryReviews, notification_id: string, note_ids: readonly string[]) => {
    calls.push([...note_ids])
    if (failA && note_ids.includes("A")) throw new Error("STORE_UNAVAILABLE")
    await target.finishMemoryReview({ notification_id, edits: [] })
  }

  await reviews.start((id, noteIds) => run(reviews, id, noteIds))
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "failed"))
    const [failedA] = await files.listRecords<{ notification_id: string; state: string }>("memory-review")
    const [notice] = await notices.list("pending")
    assert.ok(notice)
    assert.deepEqual(notice.options, expectedErrorOptions)

    const handled = await notices.handle(notice.id, "dismiss")
    assert.deepEqual(handled, { code: "OK", id: notice.id, state: "handled" })
    assert.deepEqual(await notices.list("pending"), [])
    const handledNotices = await notices.list("handled")
    assert.equal(handledNotices.length, 1)
    assert.equal(handledNotices[0].id, notice.id)
    assert.equal(handledNotices[0].answer, "dismiss")

    const afterDismiss = await reviews.readMemoryReview({ notification_id: failedA.notification_id })
    assert.equal(afterDismiss.code, "OK")
    assert.equal(afterDismiss.state, "failed")
    assert.equal(afterDismiss.last_failure, "STORE_UNAVAILABLE")
    assert.equal(afterDismiss.dismissed, true)
  } finally {
    await reviews.stop()
  }

  // 重启新实例后仍保持 failed + dismissed，不会自动重跑 A，且不阻塞后续新笔记 B
  const callsBeforeRestart = calls.length
  const restarted = new MemoryReviews(files, notices, () => now, note_id => files.readCommittedNote({ note_id }).then(read => read.code === "OK"
    ? { ...read, records: [], operations: [], missing_refs: [] } : read), fastDelays)
  await restarted.start((id, noteIds) => run(restarted, id, noteIds))
  try {
    await restarted.check()
    await sleep(40)
    assert.equal(calls.length, callsBeforeRestart)

    const [failedA] = await files.listRecords<{ notification_id: string; state: string }>("memory-review")
    const persisted = await restarted.readMemoryReview({ notification_id: failedA.notification_id })
    assert.equal(persisted.code, "OK")
    assert.equal(persisted.state, "failed")
    assert.equal(persisted.dismissed, true)

    await commit("B")
    await restarted.check()
    await waitUntil(async () => (await files.listRecords<{ state: string; note_ids: string[] }>("memory-review"))
      .some(r => r.state === "completed" && r.note_ids.includes("B")))
    assert.deepEqual(calls.slice(callsBeforeRestart), [["B"]])

    // 显式重试会清除 dismissed 与失败信息并恢复完成
    await restarted.stop()
    assert.deepEqual(await restarted.retryMemoryReview({ notification_id: failedA.notification_id }), { code: "OK" })
    assertReopened(await restarted.readMemoryReview({ notification_id: failedA.notification_id }))

    failA = false
    await restarted.start((id, noteIds) => run(restarted, id, noteIds))
    await waitUntil(async () => (await restarted.readMemoryReview({ notification_id: failedA.notification_id })).state === "completed")
  } finally {
    await restarted.stop()
  }
})

test("MEMORY_TOO_LARGE 挂起后选择 dismiss，缩短并保存 MEMORY.md 不会静默重放该批次", async t => {
  const { files, notices, reviews, commit } = await fixture(t, { retryDelays: { deterministic: [10], transient: [10] } })
  const bigPadding = "A".repeat(8 * 1024 * 1024 - 1100)
  assert.equal((await reviews.saveUserMemory("", bigPadding)).code, "OK")
  await commit("A")

  let dreamerCalls = 0
  await reviews.start(async (notification_id, note_ids) => {
    dreamerCalls++
    const res = await reviews.finishMemoryReview({
      notification_id,
      edits: note_ids.includes("A")
        ? [{
            scope: "global", entry_id: "too-big-dismissed", expected_text: null, text: "已放弃的大条目".repeat(40),
            note_ids: ["A"], evidence: [{ note_id: "A", kind: "message", id: "msg-A" }],
          }]
        : [],
    })
    if (res.code !== "OK" && res.code !== "REPLAYED") throw new Error(res.code)
  })
  try {
    await waitUntil(async () => (await files.listRecords<{ state: string }>("memory-review")).some(r => r.state === "failed"))
    const [failedA] = await files.listRecords<{ notification_id: string; state: string }>("memory-review")
    const [notice] = await notices.list("pending")
    assert.ok(notice)
    assert.deepEqual(await notices.handle(notice.id, "dismiss"), { code: "OK", id: notice.id, state: "handled" })

    assert.equal((await reviews.saveUserMemory(bigPadding, "# 精简后的记忆\n")).code, "OK")
    await reviews.check()
    await sleep(50)

    const afterSave = await reviews.readMemoryReview({ notification_id: failedA.notification_id })
    assert.equal(afterSave.code, "OK")
    assert.equal(afterSave.state, "failed")
    assert.equal(afterSave.last_failure, "MEMORY_TOO_LARGE")
    assert.equal(afterSave.dismissed, true)
    assert.equal((await reviews.readGlobalMemory()).markdown, "# 精简后的记忆\n")
    assert.equal(dreamerCalls, 1)

    await commit("B")
    await reviews.check()
    await waitUntil(async () => (await files.listRecords<{ state: string; note_ids: string[] }>("memory-review"))
      .some(r => r.state === "completed" && r.note_ids.includes("B")))
    assert.equal((await reviews.readMemoryReview({ notification_id: failedA.notification_id })).state, "failed")
    assert.equal((await reviews.readGlobalMemory()).markdown, "# 精简后的记忆\n")
  } finally {
    await reviews.stop()
  }
})

test("升级前遗留的无选项 Dreamer 失败通知不带答复处理时仍能重开对应失败批次", async t => {
  const { files, notices, reviews, commit } = await fixture(t)
  await commit("A")
  const legacyReviewId = "legacy-failed-review"
  const legacyNoticeId = `dreamer-error-${legacyReviewId}-1`
  await files.putRecord("memory-review", legacyReviewId, {
    notification_id: legacyReviewId,
    occurred_at: now,
    state: "failed",
    note_ids: ["A"],
    result: null,
    attempt: 3,
    last_failure: "MODEL_ERROR",
    failure_reason: "网络超时",
    error_notice_count: 1,
  })
  await files.putRecord("dreamer-error-review", legacyNoticeId, { review_id: legacyReviewId })
  const recorded = await notices.record({
    notification_id: legacyNoticeId,
    origin: "Dreamer",
    code: "ERROR",
    content: "长期记忆整理多次失败已暂停（MODEL_ERROR：网络超时）。处理本通知可手动重试本批整理。",
    occurred_at: now,
  })
  assert.equal(recorded.code, "OK")

  const [pending] = await notices.list("pending")
  assert.ok(pending)
  assert.equal(pending.id, legacyNoticeId)
  assert.equal(pending.options, undefined)

  const batches: Batch[] = []
  const handled = await notices.handle(legacyNoticeId)
  assert.deepEqual(handled, { code: "OK", id: legacyNoticeId, state: "handled", accepted: true })
  assertReopened(await reviews.readMemoryReview({ notification_id: legacyReviewId }))

  await reviews.start(async (notification_id, note_ids) => {
    batches.push({ notification_id, note_ids })
    await reviews.finishMemoryReview({ notification_id, edits: [] })
  })
  try {
    await waitUntil(async () => (await reviews.readMemoryReview({ notification_id: legacyReviewId })).state === "completed")
    assert.deepEqual(batches, [{ notification_id: legacyReviewId, note_ids: ["A"] }])
    assert.deepEqual(await notices.list("pending"), [])
    const handledNotices = await notices.list("handled")
    assert.equal(handledNotices.length, 1)
    assert.equal(handledNotices[0].id, legacyNoticeId)
  } finally {
    await reviews.stop()
  }
})
