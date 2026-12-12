import assert from "node:assert/strict"
import { Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { desiredContextSlots, planContextDelta } from "../../execution-layer/core/src/context.ts"
import { serveExecutionApi } from "../../execution-layer/core/src/dsh/web-api.ts"
import { Http } from "../../execution-layer/core/src/http.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../../execution-layer/core/src/ids.ts"
import { FakeLoop } from "../../execution-layer/core/test/fake-loop.ts"
import { runDreamer } from "../src/dreamer.ts"
import { dreamerFixture } from "./dreamer-fixture.ts"

const manual = "# 我的记忆\r\n\r\n回复用中文。  \r\n"
const edit = { scope: "global", entry_id: "concept-example", expected_text: null,
  text: "理解新概念时，习惯先看具体例子。", note_ids: ["A", "B"],
  evidence: ["A", "B"].map(note_id => ({ note_id, kind: "message", id: "msg-" + note_id })) }
const completedAB = { state: "completed", note_ids: ["A", "B"], result: { reviewed_count: 2, changed_entries: 1 } }
const completedC = { state: "completed", note_ids: ["C"], result: { reviewed_count: 1, changed_entries: 0 } }

async function fixture(t: TestContext, notes: string[]) {
  const open = await dreamerFixture(t)
  function reopen() {
    const loop = new FakeLoop({ dreamer: [async ({ binding, tool }) => {
      for (const note_id of binding.note_ids) await tool("readReviewNote", { note_id })
      return { text: JSON.stringify({ edits: binding.note_ids.includes("A") ? [edit] : [] }) }
    }] })
    const { host, files, commit } = open(loop)
    return {
      memory: host.memory, files, loop,
      run: (id: string) => runDreamer(host, loop, id),
      commit: (id: string) => id === "C"
        ? commit(id, "工单已完成。", "这次的结果可以了。")
        : commit(id, "用户要求先举例。", "学新概念时，请先举一个例子。"),
    }
  }
  const first = reopen()
  for (const id of notes) await first.commit(id)
  assert.equal((await first.memory.saveUserMemory("", manual)).code, "OK")
  return { first, reopen }
}

function inputs(loop: FakeLoop): { notification_id: string; note_ids: string[]; markdown: string }[] {
  return loop.deliveries.map(delivery => JSON.parse(delivery.text))
}

test("C 无改动时直接登记完成，重启后待处理笔记和新会话均为零", async t => {
  const { first, reopen } = await fixture(t, ["C"])
  await first.memory.start(first.run)
  await first.memory.stop()
  const [batch] = inputs(first.loop)
  assert.deepEqual(batch.note_ids, ["C"])
  assert.equal((await first.files.readUserMemory()).markdown, manual)
  assert.deepEqual(await first.files.recordIds("memory-entry-review"), [])

  const next = reopen()
  assert.partialDeepStrictEqual(await next.memory.readMemoryReview(batch), completedC)
  await next.memory.start(next.run)
  try {
    assert.deepEqual(await next.memory.requestMemoryReview({ notification_id: "check" }), { code: "OK", notification_id: null })
  } finally { await next.memory.stop() }
  assert.deepEqual(await next.files.recordIds("memory-review"), [batch.notification_id])
  assert.equal(next.loop.sessions.size, 0)
  assert.equal((await next.files.readUserMemory()).markdown, manual)
})

test("A、B 发布失败后重启，先恢复同一批的提交，再为 C 开会话", async t => {
  const { first, reopen } = await fixture(t, ["A", "B"])
  const publish = first.files.saveReviewMemory.bind(first.files)
  t.mock.method(first.files, "saveReviewMemory", (id: string, expected: string, markdown: string, savePlan: () => Promise<void>) =>
    publish(id, expected, markdown, async () => {
      await savePlan()
      throw new Error("模拟 MEMORY.md 暂存后发布失败")
    }))
  const attempted = Promise.withResolvers<void>()
  await first.memory.start(async id => {
    await first.commit("C")
    await first.memory.check()
    const run = first.run(id)
    attempted.resolve(run)
    await run
  })
  try { await assert.rejects(attempted.promise, /STORE_UNAVAILABLE/) } finally { await first.memory.stop() }
  const [batch] = inputs(first.loop)
  assert.deepEqual(batch.note_ids, ["A", "B"])
  assert.deepEqual(await first.files.recordIds("memory-review"), [batch.notification_id])
  assert.partialDeepStrictEqual(await first.files.getRecord("memory-review", batch.notification_id), {
    state: "confirmed", note_ids: ["A", "B"], submission: [edit], result: null,
  })
  assert.equal(await first.files.hasStagedUserMemory(batch.notification_id), true)
  assert.equal((await first.files.readUserMemory()).markdown, manual)

  const next = reopen()
  const atNextStart = Promise.withResolvers<Awaited<ReturnType<typeof next.memory.readMemoryReview>>>()
  await next.memory.start(async id => {
    atNextStart.resolve(next.memory.readMemoryReview(batch))
    await next.run(id)
  })
  try { assert.partialDeepStrictEqual(await atNextStart.promise, completedAB) } finally { await next.memory.stop() }
  const batches = inputs(next.loop)
  assert.deepEqual(batches.map(b => b.note_ids), [["C"]])
  assert.notEqual(batches[0].notification_id, batch.notification_id)
  assert.equal(batches[0].markdown.split(edit.text).length - 1, 1)
  assert.equal((await next.files.readUserMemory()).markdown, batches[0].markdown)
  assert.partialDeepStrictEqual(await next.memory.readMemoryReview(batches[0]), completedC)
})

for (const missing of ["条目记录", "完成记录"]) test(`正文已发布但缺少${missing}，重启只补进度，偏好只计一次`, async t => {
  const { first, reopen } = await fixture(t, ["A", "B"])
  const write = first.files.putRecord.bind(first.files)
  t.mock.method(first.files, "putRecord", (kind: string, id: string, record: object) => {
    const fail = missing === "条目记录" ? kind === "memory-entry"
      : kind === "memory-review" && "state" in record && record.state === "completed"
    if (fail) throw new Error("模拟中断")
    return write(kind, id, record)
  })
  await first.memory.start(first.run)
  await first.memory.stop()
  const [batch] = inputs(first.loop)
  assert.partialDeepStrictEqual(await first.memory.readMemoryReview(batch), { state: "confirmed", result: null })
  const { markdown } = await first.files.readUserMemory()
  assert.equal(markdown.split(edit.text).length - 1, 1)

  const next = reopen()
  const publish = t.mock.method(next.files, "saveReviewMemory")
  await next.memory.start(missing === "条目记录" ? undefined : next.run)
  await next.memory.stop()
  assert.partialDeepStrictEqual(await next.memory.readMemoryReview(batch), completedAB)
  assert.deepEqual(await next.memory.finishMemoryReview({ ...batch, edits: [edit] }), {
    code: "REPLAYED", notification_id: batch.notification_id, state: "completed", result: completedAB.result,
  })
  assert.deepEqual((await next.memory.listEntries()).map(entry => entry.text), [edit.text])
  assert.equal((await next.files.readUserMemory()).markdown, markdown)
  assert.equal(publish.mock.callCount(), 0)
  assert.equal(next.loop.sessions.size, 0)
})

test("A、B 完成后停机，C 留给下一次启动的第一批", async t => {
  const { first, reopen } = await fixture(t, ["A", "B"])
  const completed = Promise.withResolvers<void>()
  const leave = Promise.withResolvers<void>()
  await first.memory.start(async id => {
    await first.commit("C")
    await first.memory.check()
    completed.resolve(first.run(id))
    await completed.promise
    await leave.promise
  })
  try { await completed.promise } finally {
    const stopping = first.memory.stop()
    leave.resolve()
    await stopping
  }
  const [batch] = inputs(first.loop)
  assert.partialDeepStrictEqual(await first.memory.readMemoryReview(batch), completedAB)
  await first.memory.check()
  assert.deepEqual(await first.memory.requestMemoryReview({ notification_id: "late" }), { code: "OK", notification_id: null })
  assert.deepEqual(await first.files.recordIds("memory-review"), [batch.notification_id])

  const next = reopen()
  await next.memory.start(next.run)
  await next.memory.stop()
  const batches = inputs(next.loop)
  assert.deepEqual(batches.map(batch => batch.note_ids), [["C"]])
  assert.partialDeepStrictEqual(await next.memory.readMemoryReview(batches[0]), completedC)
})

test("启动还在准备正文时停机，也不会在停机后开批", async t => {
  const open = await dreamerFixture(t)
  const loop = new FakeLoop()
  const { host, files, commit } = open(loop)
  await commit("C", "工单已完成。", "这次的结果可以了。")
  const preparing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const put = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, id: string, value: object) => {
    if (kind === "memory-document") {
      preparing.resolve()
      await resume.promise
    }
    return put(kind, id, value)
  })
  const starting = host.memory.start(id => runDreamer(host, loop, id))
  await preparing.promise
  const stopping = host.memory.stop()
  resume.resolve()
  await Promise.all([starting, stopping])
  assert.deepEqual(await files.recordIds("memory-review"), [])
  assert.equal(loop.sessions.size, 0)
})

test("端到端闭环：Bearer 鉴权确认成果 → 累积正式 Note → 达标触发 Dreamer → 新 Worker 在 <hnu-context slot=\"memory\"> 读到最新索引", async t => {
  const open = await dreamerFixture(t)
  let workerMemoryContext = ""
  const newPkg = "pkg-next"
  const newTid = newTicketId(newPkg)
  const loop = new FakeLoop({
    note: [async ({ tool }) => {
      await tool("publishConfirmedNote", { content: "汇报每页只保留一个核心结论。" })
    }],
    dreamer: [async ({ binding, tool }) => {
      for (const note_id of binding.note_ids) await tool("readReviewNote", { note_id })
      const note = await tool("readReviewNote", { note_id: binding.note_ids[0] }) as {
        confirmed_user_messages: { id: string }[]
        user_operations: { id: string }[]
      }
      const ev = note.confirmed_user_messages[0]
        ? { note_id: binding.note_ids[0], kind: "message", id: note.confirmed_user_messages[0].id }
        : { note_id: binding.note_ids[0], kind: "operation", id: note.user_operations[0].id }
      return {
        text: JSON.stringify({
          edits: [{
            scope: "ability", ability_id: "slides", ability_title: "课堂汇报", ability_summary: "准备课堂汇报 PPT 时先读",
            entry_id: "one-point", expected_text: null, text: "每页只保留一个核心结论。",
            note_ids: [binding.note_ids[0]], evidence: [ev],
          }],
        }),
      }
    }],
    [routerSessionId(newPkg)]: [async ({ tool }) => {
      await tool("readCandidateTickets", {})
      await tool("createTicket", {
        package_id: newPkg, ticket_id: newTid, title: "新汇报", description: "做汇报", requirement: "做一份 PPT",
      })
    }],
    [workerSessionId(newTid)]: [async ({ spec }) => {
      const delta = planContextDelta(desiredContextSlots(spec), {})
      workerMemoryContext = delta?.blocks.find(block => block.includes('<hnu-context slot="memory">')) ?? ""
    }],
  })
  const { host, files } = open(loop)
  const handler = serveExecutionApi(new Http(host), "test-token-123")
  const dispatch = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const raw = body === undefined ? undefined : JSON.stringify(body)
    const req = Object.assign(Readable.from(raw === undefined ? [] : [Buffer.from(raw)]), { method, url, headers })
    let status = 200
    let out = ""
    const res = {
      writeHead(code: number) { status = code },
      end(chunk?: string) { if (chunk) out += chunk },
    }
    await handler(req as never, res as never)
    return { status, body: JSON.parse(out) }
  }

  // 未带令牌与错令牌均被拒，正确 Bearer 令牌放行
  assert.equal((await dispatch("GET", "/api/memory/settings")).status, 403)
  assert.equal((await dispatch("GET", "/api/memory/settings", undefined, { authorization: "Bearer wrong" })).status, 403)
  const auth = { authorization: "Bearer test-token-123" }
  assert.equal((await dispatch("POST", "/api/memory/settings", {
    note_delay_minutes: 0, review_strategy: "count", review_days: 7, review_count: 1, habits: "",
  }, auth)).status, 200)

  // 建单并写入待确认成果和用户补充原话，走真实 confirm 流程
  await host.tickets.create({ ticket_id: "T1", package_id: "pkg-T1", title: "汇报", description: "汇报", requirement: "写汇报" }, "router")
  await files.saveOperation({ operation: "supplement", operation_id: "sup-1", ticket_id: "T1", text: "以后课堂汇报每页只保留一个核心结论。" }, "2026-12-05T09:00:00.000Z")
  await files.append("T1", { node_id: "T1/operation-sup-1", kind: "input", text: "以后课堂汇报每页只保留一个核心结论。", refs: [{ kind: "operation", id: "sup-1" }], created_at: "2026-12-05T09:00:00.000Z" })
  await files.append("T1", { node_id: "T1/result", kind: "result", text: "第一版汇报。", refs: [], created_at: "2026-12-05T09:00:00.000Z" })

  await host.startMemory(id => runDreamer(host, loop, id))
  try {
    const confirmReply = await dispatch("POST", "/api/tickets/actions", {
      operation: "confirm", operation_id: "confirm-T1", ticket_id: "T1", node_id: "T1/result",
    }, auth)
    assert.equal(confirmReply.status, 200)
    await host.waitForConfirmedNotes()
    const until = Date.now() + 5000
    while (Date.now() < until) {
      const reviews = await files.listRecords<{ state: string }>("memory-review")
      if (reviews.some(r => r.state === "completed")) break
      await sleep(10)
    }
    const reviews = await files.listRecords<{ state: string }>("memory-review")
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].state, "completed")

    // 新建工单唤醒新 Worker，核对 <hnu-context slot="memory"> 包含精简索引，二层文档含完整规则
    assert.equal((await dispatch("POST", "/api/router/notify", { package_ref: { id: newPkg } }, auth)).status, 200)
    await host.waitForPackageWork()
    const match = /<hnu-context slot="memory">\n([\s\S]*?)\n<\/hnu-context>/.exec(workerMemoryContext)
    assert.ok(match, "新 Worker 应收到 <hnu-context slot=\"memory\"> 槽位")
    assert.match(match[1], /- \[课堂汇报\]\(abilities\/slides\.md\) — 准备课堂汇报 PPT 时先读/)
    assert.doesNotMatch(match[1], /每页只保留一个核心结论。/)
    assert.match(await files.readMemoryAbility("slides"), /每页只保留一个核心结论。/)
  } finally {
    await host.stopPackages()
    await host.stopConfirmedNotes()
    await host.stopMemory()
  }
})
