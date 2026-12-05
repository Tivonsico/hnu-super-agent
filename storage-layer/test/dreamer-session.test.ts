import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { FakeLoop } from "../../execution-layer/core/test/fake-loop.ts"
import { runDreamer } from "../src/dreamer.ts"
import { dreamerFixture } from "./dreamer-fixture.ts"

const first = { notification_id: "review-AB" }
const second = { notification_id: "review-C" }
const original = "理解新概念时，先读定义。"
const initialMarkdown = "# 手写记忆\r\n\r\n回复用中文。  \r\n\r\n" + original + "\r\n"
const temporary = "这次讲解只用投影仪。"
const quoteA = "学新概念时，我习惯先看一个具体例子。"
const edit = { scope: "global", entry_id: "concept-example", expected_text: original,
  text: "理解新概念时，习惯先看具体例子。", note_ids: ["A", "B"],
  evidence: ["A", "B"].map(note_id => ({ note_id, kind: "message", id: "msg-" + note_id })) }

async function fixture(t: TestContext, loop: FakeLoop) {
  const open = await dreamerFixture(t)
  const { host, commit } = open(loop)
  await commit("A", "用户习惯从例子入手。" + temporary, quoteA)
  await commit("B", "用户再次要求先举例。", "和上次一样，请先用一个例子解释新概念。")
  assert.equal((await host.saveUserMemory("", initialMarkdown)).code, "OK")
  assert.deepEqual(await host.memory.requestMemoryReview(first), { code: "OK", ...first })
  return { host, commit }
}

test("两批各收当轮完整正文，首批核对原话后改写偏好，次批无改动也完成", async t => {
  const loop = new FakeLoop({ dreamer: [async ({ binding, spec, tool }) => {
    assert.match(spec.prompt, /反复表现出的偏好和沟通习惯/)
    assert.match(spec.guidance ?? "", /\{"edits":\[\]\}/)
    if (binding.notification_id === first.notification_id) {
      assert.deepEqual(await tool("readReviewNote", { note_id: "C" }), { code: "REF_NOT_FOUND" })
      assert.partialDeepStrictEqual(await tool("readReviewNote", { note_id: "A" }), { code: "OK",
        note: { note_id: "A", content: "用户习惯从例子入手。" + temporary }, records: [{ ref: { id: "msg-A" }, content: quoteA }] })
      assert.partialDeepStrictEqual(await tool("readReviewNote", { note_id: "B" }), { code: "OK", note: { note_id: "B" } })
      return { text: JSON.stringify({ edits: [edit] }) }
    }
    assert.ok(!JSON.stringify([spec, binding]).includes(temporary))
    assert.partialDeepStrictEqual(await tool("readReviewNote", { note_id: "C" }), { code: "OK", note: { note_id: "C" } })
    return { text: '{"edits":[]}' }
  }] })
  const { host, commit } = await fixture(t, loop)
  await commit("C", "工单已完成。", "这次的结果可以了。")
  await runDreamer(host, loop, first.notification_id)
  assert.partialDeepStrictEqual(await host.memory.readMemoryReview(first), { state: "completed",
    note_ids: ["A", "B"], result: { reviewed_count: 2, changed_entries: 1 } })
  const { markdown } = await host.readUserMemory()
  assert.ok(markdown.includes(edit.text))
  assert.ok(!markdown.includes(original))

  const nextMarkdown = markdown + "\r\n用户补写的段落。  "
  assert.equal((await host.saveUserMemory(markdown, nextMarkdown)).code, "OK")
  assert.deepEqual(await host.memory.requestMemoryReview(second), { code: "OK", ...second })
  await runDreamer(host, loop, second.notification_id)
  assert.partialDeepStrictEqual(await host.memory.readMemoryReview(second), { state: "completed",
    note_ids: ["C"], result: { reviewed_count: 1, changed_entries: 0 } })
  assert.equal((await host.readUserMemory()).markdown, nextMarkdown)

  const inputs = loop.deliveries.map(delivery => JSON.parse(delivery.text))
  assert.deepEqual(inputs.map(({ notification_id, note_ids, markdown }) => [notification_id, note_ids, markdown]), [
    [first.notification_id, ["A", "B"], initialMarkdown], [second.notification_id, ["C"], nextMarkdown],
  ])
  assert.notEqual(loop.deliveries[0].sessionId, loop.deliveries[1].sessionId)
})

test("模型调用失败后保留原批，重试只读 A 或回复裸数组也不能完成", async t => {
  const loop = new FakeLoop({ dreamer: [
    async ({ tool }) => {
      for (const id of ["A", "B"]) await tool("readReviewNote", { note_id: id })
      return { ok: false, text: JSON.stringify({ edits: [edit] }) }
    },
    async ({ spec, tool }) => {
      assert.match(spec.guidance ?? "", /\{"edits":\[\]\}/)
      await tool("readReviewNote", { note_id: "A" })
      return { text: '{"edits":[]}' }
    },
    async ({ tool }) => {
      for (const id of ["A", "B"]) await tool("readReviewNote", { note_id: id })
      return { text: "[]" }
    },
  ] })
  const { host } = await fixture(t, loop)
  for (const error of [/整理未完成/, /未审阅全部笔记/, /缺少 edits 数组/]) {
    await assert.rejects(runDreamer(host, loop, first.notification_id), error)
    assert.partialDeepStrictEqual(await host.memory.readMemoryReview(first), {
      state: "confirmed", note_ids: ["A", "B"], result: null,
    })
    assert.equal((await host.readUserMemory()).markdown, initialMarkdown)
  }
  assert.equal(loop.sessions.size, 1)
})
