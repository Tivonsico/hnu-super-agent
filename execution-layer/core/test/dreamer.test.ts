import { loadTurnGuidance } from "../src/prompts.ts"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from "@deepseek-ai/dsh-llm"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import type {} from "@deepseek-ai/dsh-tools"
import { runDreamer } from "../src/dreamer.ts"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { Http, route } from "../src/http.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import type { MessageStore } from "../src/ports.ts"
import { Tickets } from "../src/tickets.ts"
import type { Note, RawRecord } from "../src/types.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"

const batch = { notification_id: "review-dreamer" }
const original = (id: string, content: string): RawRecord => ({
  ref: { id }, type: "text", source: "qq", account_id: "me", conversation_id: "course",
  message_id: id, sender_id: "me", sender_is_confirmed_user: true, sent_at: "2026-11-02T09:00:00+08:00",
  reply_to_message_id: null, content,
})
const temporary = original("m1", "这次限三行")
const lasting = original("m2", "今后课堂汇报用短句")

const readRaw = (...records: RawRecord[]): MessageStore["readRawInBatch"] => async ids => ({
  code: "OK", records: records.filter(r => ids.includes(r.ref.id)),
  missing_refs: [],
})

async function setup(t: TestContext, turn: Turn, {
  firstNote = { content: "以后都限三行。", evidence_refs: [{ kind: "message", id: "m1" }] },
  readRawInBatch = readRaw(temporary, lasting),
}: { firstNote?: Pick<Note, "content" | "evidence_refs">; readRawInBatch?: MessageStore["readRawInBatch"] } = {}) {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dreamer-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const tickets = new Tickets(files, () => "2026-11-02T09:00:00+08:00")
  const workspace = join(dot, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  assert.equal((await tickets.create({ ticket_id: "A", package_id: "pkg-A", title: "课堂汇报",
    description: "课程材料", requirement: "写课堂汇报" }, "router-A")).code, "OK")
  const notes: Note[] = [
    { note_id: "n1", ticket_id: "A", session_id: "worker-A", created_at: "2026-11-02T09:00:00+08:00",
      ...firstNote },
    { note_id: "n2", ticket_id: "A", session_id: "worker-A", created_at: "2026-11-02T09:00:00+08:00",
      content: "课堂汇报用短句。", evidence_refs: [{ kind: "message", id: "m2" }] },
  ]
  for (const note of notes) {
    const { note_id, ticket_id } = note
    await writeFile(join(workspace, "notes", note_id + ".json"), JSON.stringify(note))
    assert.equal((await tickets.append({ ticket_id, node: { node_id: "A/" + note_id, kind: "note",
      text: "已记录", refs: [{ kind: "note", id: note_id }] } }, workspace)).code, "OK")
  }
  const openHost = (nextTurn: Turn) => {
    const loop = new FakeLoop({ dreamer: [nextTurn] })
    const host = new Orchestrator({ superdot: dot, files: new Files(dot), loop, clock: () => "2026-11-10T09:00:00+08:00",
      store: new MessageTools({
        readPackage: async () => ({ code: "REF_NOT_FOUND" }),
        readRawInBatch,
        download: async () => ({ code: "REF_NOT_FOUND" }),
      }),
    })
    return { host, loop }
  }
  const { host, loop } = openHost(turn)
  assert.deepEqual(await host.memory.requestMemoryReview(batch), { code: "OK", ...batch })
  return { host, loop, notes, openHost, files }
}

test("Dreamer 审阅固定清单的原话，将长期课堂汇报偏好提交到能力条目", async t => {
  const userMarkdown = "用户正文\n"
  const { host, loop, notes } = await setup(t, async ({ binding, tool, spec }) => {
    assert.deepEqual(binding, { ...batch, note_ids: ["n1", "n2"], entries: [], top_level_bytes: 13 })
    assert.match(spec.prompt, /本人原话/)
    assert.match(spec.prompt, /工单确认只接受本次结果/)
    assert.match(await loadTurnGuidance("dreamer-review"), /旧版本原话放入 `history`/)
    assert.deepEqual(await tool("readReviewNote", { note_id: "outside" }), { code: "REF_NOT_FOUND" })
    assert.deepEqual(await tool("readReviewNote", { note_id: "n1" }),
      { code: "OK", note: notes[0], records: [temporary], operations: [], missing_refs: [] })
    assert.deepEqual(await tool("readReviewNote", { note_id: "n2" }),
      { code: "OK", note: notes[1], records: [lasting], operations: [], missing_refs: [] })
    return { text: JSON.stringify({ edits: [{ scope: "ability", ability_id: "slides", ability_title: "课堂汇报",
      entry_id: "wording", text: "课堂汇报用短句", expected_text: null, note_ids: ["n2"],
      evidence: [{ note_id: "n2", kind: "message", id: "m2" }] }] }) }
  })
  assert.equal((await host.saveUserMemory("", userMarkdown)).code, "OK")
  await runDreamer(host, loop, batch.notification_id)
  assert.deepEqual(loop.deliveries, [])
  await host.memory.start(id => runDreamer(host, loop, id))
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await host.memory.stop()
  assert.deepEqual(await host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "completed", note_ids: ["n1", "n2"], result: { reviewed_count: 2, changed_entries: 1 }, remind_after: null })
  const { markdown } = await host.readUserMemory()
  assert.ok(markdown.startsWith(userMarkdown))
  assert.match(markdown, /\]\(abilities\/slides\.md\)/)
  assert.deepEqual(await host.readCommittedNote({ note_id: "n1" }), { code: "OK", note: notes[0] })
})

test("Dreamer 将同批明确限定场景的原话整理为独立例外", async t => {
  const closing = original("m-closing", "以后课堂汇报 PPT 的末页都叫『待确认事项』。")
  const defense = original("m-defense", "只有毕业答辩的 PPT 末页叫『致谢』。")
  const rule = { scope: "ability" as const, ability_id: "slides", entry_id: "closing" }
  const exception = { applies_when: "毕业答辩", rule }
  const confirmedEdit = (record: RawRecord) => ({ expected_text: null, ability_title: "汇报 PPT", note_ids: ["n1"],
    evidence: [{ note_id: "n1", kind: "message" as const, id: record.ref.id }] })
  const edits = [
    { ...rule, ...confirmedEdit(defense), entry_id: "defense-closing", text: "末页用致谢", exception },
    { ...rule, ...confirmedEdit(closing), text: "末页用待确认事项" },
  ]
  const { host, loop, notes } = await setup(t, async ({ spec, tool }) => {
    assert.match(await loadTurnGuidance("dreamer-review"), /一般规则可以在同一批创建/)
    assert.match(await loadTurnGuidance("dreamer-review"), /例外原范围的更新沿用原 ID/)
    assert.deepEqual(await tool("readReviewNote", { note_id: "n1" }), {
      code: "OK", note: notes[0], records: [closing, defense], operations: [], missing_refs: [],
    })
    await tool("readReviewNote", { note_id: "n2" })
    return { text: JSON.stringify({ edits }) }
  }, {
    firstNote: { content: "汇报 PPT 的一般末页和毕业答辩末页。", evidence_refs: [closing, defense]
      .map(record => ({ kind: "message", id: record.ref.id })) },
    readRawInBatch: readRaw(closing, defense, lasting),
  })
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await runDreamer(host, loop, batch.notification_id)

  assert.deepEqual(await host.memory.finishMemoryReview({ ...batch, edits }), {
    code: "REPLAYED", ...batch, state: "completed", result: { reviewed_count: 2, changed_entries: 2 },
  })
  const entries = await host.memory.listEntries()
  assert.deepEqual(entries.map(entry => [entry.entry_id, entry.text, entry.exception, entry.sources.map(source => source.text)]), [
    ["closing", "末页用待确认事项", undefined, [closing.content]],
    ["defense-closing", "末页用致谢", exception, [defense.content]],
  ])
})

test("Dreamer 分析时用户纠正一条能力结论，写回只提交同能力下另一条提案", async t => {
  const slides = { scope: "ability", ability_id: "slides", ability_title: "课堂汇报" } as const
  const revision = { ...original("revision", "今后课堂汇报每句都写明主语。"), sent_at: "2026-11-03T09:00:00+08:00" }
  const closing = original("closing", "今后课堂汇报末页用待确认事项。")
  const evidence = (note_id: string, id: string) => ({ note_id, kind: "message" as const, id })
  const initial = { ...slides, entry_id: "wording", text: "用短句", expected_text: null, note_ids: ["n2"],
    evidence: [evidence("n2", lasting.ref.id)] }
  const edits = [
    { ...initial, text: "每句写明主语", expected_text: initial.text, note_ids: ["n1"], evidence: [evidence("n1", revision.ref.id)] },
    { ...slides, entry_id: "closing", text: "末页用待确认事项", expected_text: null,
      note_ids: ["n1"], evidence: [evidence("n1", closing.ref.id)] },
  ]
  const { host, loop, notes, files } = await setup(t, async ({ binding, tool }) => {
    assert.deepEqual(binding.entries, [{ ...slides, entry_id: "wording", text: "用短句", active: true, corrected_by_user: false }])
    await tool("readReviewNote", { note_id: "n1" })
    await tool("readReviewNote", { note_id: "n2" })
    const correction = await route(new Http(host), "POST", ["memory", "abilities", "slides", "entries", "wording"], {},
      () => ({ expected_text: "用短句", text: "保留术语全称" }))
    assert.equal(correction?.status, 200)
    return { text: JSON.stringify({ edits }) }
  }, {
    firstNote: { content: "课堂汇报的两条要求。", evidence_refs: [
      { kind: "message", id: revision.ref.id }, { kind: "message", id: closing.ref.id },
    ] },
    readRawInBatch: readRaw(revision, closing, lasting),
  })
  const source = { ...initial.evidence[0], text: lasting.content, sender: lasting.sender_id, occurred_at: lasting.sent_at }
  assert.deepEqual(await new MemoryEntries(files).applyReview("prior", [{ ...initial, sources: [source] }]), {
    code: "OK", changed_entries: 1,
  })
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await runDreamer(host, loop, batch.notification_id)

  const result = { reviewed_count: 2, changed_entries: 1 }
  assert.deepEqual(await host.memory.finishMemoryReview({ ...batch, edits }), { code: "REPLAYED", ...batch, state: "completed", result })
  const entries = await host.memory.listEntries()
  assert.deepEqual(entries.map(entry => [entry.entry_id, entry.text, entry.corrected_by_user]), [
    ["closing", "末页用待确认事项", false], ["wording", "保留术语全称", true],
  ])
  assert.deepEqual(entries.find(entry => entry.entry_id === "wording")?.sources, [source])
  assert.deepEqual(await host.readCommittedNote({ note_id: "n2" }), { code: "OK", note: notes[1] })
})

test("旧原话出现在另一份 Note 时，只整理其中独立于已删除偏好的要求", async t => {
  const old = original("short-replies", "今后所有回复都用短句，并使用简体中文。")
  const repeated = original("repeated", "以后回答时用简短的句子。")
  const evidence = (note_id: string, id: string) => ({ note_id, kind: "message" as const, id })
  const published = { scope: "global" as const, entry_id: "short-replies", text: "所有回复都用短句。",
    expected_text: null, note_ids: ["previous"], evidence: [evidence("previous", old.ref.id)] }
  const edits = [
    { scope: "global", entry_id: "brief-style", text: "答复一律采用简短句子。", expected_text: null,
      note_ids: ["n1"], evidence: [evidence("n1", old.ref.id), evidence("n1", repeated.ref.id)] },
    { scope: "global", entry_id: "language", text: "用简体中文回复。", expected_text: null,
      note_ids: ["n1"], evidence: [evidence("n1", old.ref.id)], distinct_from: [published.entry_id] },
  ]
  const turn: Turn = async ({ binding, tool, spec }) => {
    assert.deepEqual(binding.entries, [{ scope: "global", entry_id: published.entry_id, text: published.text,
      active: false, corrected_by_user: true, source_refs: [{ kind: "message", id: old.ref.id }] }])
    assert.match(await loadTurnGuidance("dreamer-review"), /已删除的全局偏好.*换措辞.*换新 ID/)
    await tool("readReviewNote", { note_id: "n1" })
    await tool("readReviewNote", { note_id: "n2" })
    return { text: JSON.stringify({ edits }) }
  }
  const { host, files, openHost } = await setup(t, turn, {
    firstNote: { content: "记录两条回复偏好。", evidence_refs: [
      { kind: "message", id: old.ref.id }, { kind: "message", id: repeated.ref.id },
    ] },
    readRawInBatch: readRaw(old, repeated, lasting),
  })
  const source = { ...published.evidence[0], text: old.content, sender: old.sender_id, occurred_at: old.sent_at }
  const freeText = "# 我的记忆\n\n这段正文由我维护。\n"
  assert.equal((await host.saveUserMemory("", freeText)).code, "OK")
  assert.deepEqual(await new MemoryEntries(files).applyReview("previous", [{ ...published, sources: [source] }]), {
    code: "OK", changed_entries: 1,
  })
  assert.equal((await host.saveUserMemory((await host.readUserMemory()).markdown, freeText)).code, "OK")
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")

  const reopened = openHost(turn)
  await runDreamer(reopened.host, reopened.loop, batch.notification_id)
  assert.deepEqual(await reopened.host.memory.finishMemoryReview({ ...batch, edits }), {
    code: "REPLAYED", ...batch, state: "completed", result: { reviewed_count: 2, changed_entries: 1 },
  })
  const { markdown } = await reopened.host.readUserMemory()
  assert.ok(markdown.startsWith(freeText))
  assert.match(markdown, /用简体中文回复/)
  assert.doesNotMatch(markdown, /短句|简短句子/)
})

test("Dreamer 漏读确认清单中的 Note 时保留 confirmed", async t => {
  const { host, loop } = await setup(t, async ({ tool }) => {
    await tool("readReviewNote", { note_id: "n1" })
    return { text: '{"edits":[]}' }
  })
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await assert.rejects(runDreamer(host, loop, batch.notification_id), /未审阅全部笔记/)
  assert.deepEqual(await host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "confirmed", note_ids: ["n1", "n2"], result: null, remind_after: null })
})

test("原件明确缺失时，Dreamer 仍提交同一 Note 和同批其他 Note 中有依据的偏好", async t => {
  const missing = { kind: "message", id: "gone" } as const
  const closing = original("m3", "以后课堂汇报末页都用待确认事项。")
  const edits = [
    { entry_id: "closing", text: "课堂汇报末页用待确认事项。", note_id: "n1", id: closing.ref.id },
    { entry_id: "wording", text: "课堂汇报用短句。", note_id: "n2", id: lasting.ref.id },
  ]
  const { host, loop, notes } = await setup(t, async ({ tool }) => {
    assert.deepEqual(await tool("readReviewNote", { note_id: "n1" }), {
      code: "OK", note: notes[0], records: [closing], operations: [], missing_refs: [missing],
    })
    assert.deepEqual(await tool("readReviewNote", { note_id: "n2" }), {
      code: "OK", note: notes[1], records: [lasting], operations: [], missing_refs: [],
    })
    return { text: JSON.stringify({ edits: edits.map(({ note_id, id, ...edit }) => ({
      ...edit, scope: "ability", ability_id: "slides", ability_title: "课堂汇报", expected_text: null,
      note_ids: [note_id], evidence: [{ note_id, kind: "message", id }],
    })) }) }
  }, {
    firstNote: { content: "课堂汇报用学校模板，末页用待确认事项。", evidence_refs: [missing, { kind: "message", id: closing.ref.id }] },
    readRawInBatch: readRaw(closing, lasting),
  })
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await runDreamer(host, loop, batch.notification_id)
  assert.deepEqual(await host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "completed", note_ids: ["n1", "n2"], result: { reviewed_count: 2, changed_entries: 2 }, remind_after: null })
  assert.deepEqual((await host.memory.listEntries()).map(entry => entry.text), edits.map(edit => edit.text))
})

test("重读 Note 时原件查询故障会保留原批，宿主重启后继续", async t => {
  let available = true
  let repeatedRead: unknown
  const readAvailable = readRaw(temporary, lasting)
  const { host, loop, openHost } = await setup(t, async ({ tool }) => {
    await tool("readReviewNote", { note_id: "n1" })
    await tool("readReviewNote", { note_id: "n2" })
    available = false
    repeatedRead = await tool("readReviewNote", { note_id: "n1" })
    available = true
    await tool("readReviewNote", { note_id: "n1" })
    return { text: '{"edits":[]}' }
  }, { readRawInBatch: async ids => available ? readAvailable(ids) : { code: "STORE_UNAVAILABLE" } })

  await host.memory.start(id => runDreamer(host, loop, id))
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  await host.memory.stop()
  assert.deepEqual(repeatedRead, { code: "STORE_UNAVAILABLE" })
  assert.deepEqual(await host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "confirmed", note_ids: ["n1", "n2"], result: null, remind_after: null, last_failure: "RETRYING" })

  const reopened = openHost(async ({ binding, tool }) => {
    assert.equal(binding.notification_id, batch.notification_id)
    assert.deepEqual(binding.note_ids, ["n1", "n2"])
    await tool("readReviewNote", { note_id: "n1" })
    await tool("readReviewNote", { note_id: "n2" })
    return { text: '{"edits":[]}' }
  })
  await reopened.host.memory.start(id => runDreamer(reopened.host, reopened.loop, id))
  await reopened.host.memory.stop()
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "completed", note_ids: ["n1", "n2"], result: { reviewed_count: 2, changed_entries: 0 }, remind_after: null })
})

test("正式 Note 无法读取时保留原批，恢复文件后沿用原清单", async t => {
  const reads: unknown[] = []
  const readBoth: Turn = async ({ tool }) => {
    await tool("readReviewNote", { note_id: "n1" })
    reads.push(await tool("readReviewNote", { note_id: "n2" }))
    return { text: '{"edits":[]}' }
  }
  const { host, loop, openHost, files } = await setup(t, readBoth)
  assert.equal((await host.handleNotification(batch.notification_id, "allow")).code, "OK")
  const path = files.notePath("n2")
  await rename(path, path + ".backup")
  await assert.rejects(runDreamer(host, loop, batch.notification_id), /REF_NOT_FOUND/)
  assert.deepEqual(reads[0], { code: "REF_NOT_FOUND" })
  assert.deepEqual(await host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "confirmed", note_ids: ["n1", "n2"], result: null, remind_after: null })

  await rename(path + ".backup", path)
  const reopened = openHost(readBoth)
  await reopened.host.memory.start(id => runDreamer(reopened.host, reopened.loop, id))
  await reopened.host.memory.stop()
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "completed", note_ids: ["n1", "n2"], result: { reviewed_count: 2, changed_entries: 0 }, remind_after: null })
})

test("DSH Dreamer 仅向模型提供当前批次的读笔记工具", async t => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dreamer-dsh-"))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dot, { recursive: true, force: true })
  })
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await mountAgentLoopTestHarness(ctx)
  ctx.tools.register({ name: "globalFixture", description: "全局工具", parameters: {},
    output: { schema: {}, render: () => [] }, execute: async () => ({}) })

  class OfflineModel extends LlmAdapter {
    requests: GenerateOptions[] = []

    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      this.requests.push(request)
      if (this.requests.length === 1) {
        const id = ToolCallId("read-n1")
        const name = "readReviewNote"
        const args = '{"note_id":"n1"}'
        yield { type: "block-start", index: 0, blockType: "tool-call" }
        yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: args }
        yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: args } }
        yield { type: "finish", reason: { kind: "tool-calls" } }
      } else {
        const text = '{"edits":[]}'
        yield { type: "block-start", index: 0, blockType: "text" }
        yield { type: "text-delta", index: 0, text }
        yield { type: "block-end", index: 0, block: { type: "text", text } }
        yield { type: "finish", reason: { kind: "stop" } }
      }
    }
  }
  const model = new OfflineModel()
  ctx.llm.registerAdapter(["offline"], model)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  const agent = await loop.create({ role: "dreamer", sessionId: "dreamer-probe", cwd: dot, prompt: "审阅本人原话",
    tools: [{ name: "readReviewNote", description: "读取批次 Note", parameters: { type: "object" },
      execute: async () => ({ quote: "今后课堂汇报用短句" }) }],
  })
  try {
    await agent.send("review-probe", "审阅 n1", "queue")
    assert.deepEqual(await agent.idle(), { ok: true, text: '{"edits":[]}' })
  } finally { await agent.dispose() }
  assert.equal(model.requests.length, 2)
  assert.deepEqual(model.requests[0].tools?.map(tool => tool.name), ["readReviewNote"])
  assert.match(JSON.stringify(model.requests[0].messages), /审阅本人原话/)
  assert.match(JSON.stringify(model.requests[0].messages), /旧版本原话放入/)
  assert.match(JSON.stringify(model.requests[1].messages), /今后课堂汇报用短句/)
})
