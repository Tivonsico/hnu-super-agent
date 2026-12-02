import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import * as ToolFs from "@deepseek-ai/dsh-tool-fs"
import * as ToolFsSearch from "@deepseek-ai/dsh-tool-fs-search"
import * as ToolPresent from "@deepseek-ai/dsh-tool-present"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { installPresets, ROLE_PRESETS } from "../src/dsh/presets.ts"
import { Files } from "../src/files.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import { loadRolePrompt, loadRoleTemplate, loadTurnGuidance } from "../src/prompts.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { skillTool } from "../src/skills.ts"
import { Tickets } from "../src/tickets.ts"
import { routerTools, workerTools } from "../src/tools.ts"

class InHistoryAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...await super.resolveModel(provider, model), systemPromptUpdate: "in-history" }
  }

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text: "完成" }
    yield { type: "block-end", index: 0, block: { type: "text", text: "完成" } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
}

const messageText = (message: GenerateOptions["messages"][number]) =>
  message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

function assertAppendOnly(previous: GenerateOptions, current: GenerateOptions) {
  assert.deepEqual(current.messages.slice(0, previous.messages.length), previous.messages)
  assert.deepEqual(current.tools, previous.tools)
}

async function openLoop(t: TestContext, adapter: LlmAdapter) {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dsh-memory-"))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dot, { recursive: true, force: true })
  })
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ToolFs, {})
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(["offline"], adapter)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  return { dot, loop, ctx, files: new Files(dot) }
}

test("DSH 新建会话加载整理后的完整记忆，清空后恢复会话也不读旧文件", async t => {
  const adapter = new InHistoryAdapter()
  const { dot, loop, files } = await openLoop(t, adapter)
  const legacyPath = join(dot, "MEMORY.md")
  const legacy = "旧路径独有的偏好"
  const memory = "# 用户记忆\n\n" + "这是用户写入的完整正文。\n".repeat(1000) + "自定义要求保留尾部空格  \n"
  assert.ok(Buffer.byteLength(memory, "utf8") > 15 * 1024)
  await writeFile(legacyPath, legacy)
  assert.equal((await files.saveUserMemory(legacy, memory)).code, "OK")
  const preference = "末页用待确认事项。"
  const defense = "末页用致谢。"
  const evidence = { note_id: "note-closing", kind: "operation" as const, id: "op-closing" }
  const defenseEvidence = { note_id: "note-defense", kind: "operation" as const, id: "op-defense" }
  const rule = { scope: "global" as const, entry_id: "closing" }
  assert.deepEqual(await new MemoryEntries(files).applyReview("review-closing", [{
    ...rule, expected_text: null, text: preference,
    note_ids: [evidence.note_id], evidence: [evidence],
    sources: [{ ...evidence, text: "以后汇报末页都用待确认事项。", occurred_at: "2026-11-28T09:00:00+08:00" }],
  }, {
    scope: "global", entry_id: "defense-closing", expected_text: null, text: defense,
    exception: { applies_when: "毕业答辩", rule },
    note_ids: [defenseEvidence.note_id], evidence: [defenseEvidence],
    sources: [{ ...defenseEvidence, text: "只有毕业答辩的末页用致谢。", occurred_at: "2026-11-29T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 2 })
  const published = (await files.readUserMemory()).markdown
  const roles = ["router", "worker"] as const
  const spec = async (role: typeof roles[number]) => ({
    sessionId: `${role}-memory`, role, cwd: dot, ...await loadRolePrompt(files, role),
    tools: [{ name: "fixture", description: "Fixture tool", parameters: {}, execute: async () => ({}) }],
  })
  const latest = () => adapter.requests.at(-1)!
  const resources = () => latest().messages.filter(message => message.role === "user"
    && message.source.kind === "hnu-exec" && message.source.form === "context").map(messageText)
  const initial = new Map<string, GenerateOptions>()
  for (const role of roles) {
    const agent = await loop.create(await spec(role))
    await agent.send(`${role}-first`, "开始", "queue")
    assert.equal((await agent.idle()).text, "完成")
    await agent.dispose()
    initial.set(role, latest())
    const [active] = resources()
    assert.ok(active.includes(`<hnu-context slot="memory">`))
    assert.ok(active.includes(memory), `${role} 的模型请求未加载用户全文`)
    assert.ok(active.includes(preference), `${role} 的模型请求未加载新整理的偏好`)
    assert.ok(!active.includes(legacy), `${role} 的模型请求读入旧路径的正文`)
    if (role === "worker") {
      assert.ok(active.includes(`exception={"applies_when":"毕业答辩","rule":"global:closing"} -->\n- ${defense}`))
      const sys = messageText(latest().messages[0]!)
      assert.ok(sys.includes("明确匹配 `applies_when`"))
      assert.ok(sys.includes("场景不匹配或无法确认时"))
    }
  }
  assert.equal((await files.saveUserMemory(published, "")).code, "OK")
  assert.equal(await readFile(legacyPath, "utf8"), legacy)
  for (const role of roles) {
    const agent = await loop.resume(await spec(role))
    await agent.send(`${role}-second`, "继续", "queue")
    assert.equal((await agent.idle()).text, "完成")
    const cleared = latest()
    assertAppendOnly(initial.get(role)!, cleared)
    assert.match(resources().at(-1)!, /<hnu-context slot="memory" state="cleared">.*已清空/)

    const updated = "新偏好"
    assert.equal((await files.saveUserMemory("", updated)).code, "OK")
    const live = await loop.resume(await spec(role))
    await live.send(`${role}-third`, "再次继续", "queue")
    assert.equal((await live.idle()).text, "完成")
    const withNewMemory = latest()
    assertAppendOnly(cleared, withNewMemory)
    const snapshots = resources()
    assert.equal(snapshots.length, 3)
    assert.ok(snapshots.at(-1)!.includes(updated))
    assert.ok(!snapshots.at(-1)!.includes(preference))

    await live.send(`${role}-fourth`, "继续同一会话", "queue")
    assert.equal((await live.idle()).text, "完成")
    assertAppendOnly(withNewMemory, latest())
    assert.deepEqual(resources(), snapshots)
    assert.equal((await files.saveUserMemory(updated, "")).code, "OK")
    await agent.dispose()
  }
  assert.equal(adapter.requests.length, 8)
})

test("新 Worker 读取能力现行规则，撤回例外后回到最新的一般规则", async t => {
  class AbilityReader extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (request.messages.some(message => message.role === "tool")) {
        yield* super.stream(request)
        return
      }
      this.requests.push(request)
      const memory = request.messages.map(messageText).join("\n")
      const base = /以 `([^`]+)` 为基准/.exec(memory)
      const link = /\]\((abilities\/slides\.md)\)/.exec(memory)
      assert.ok(base && link)
      const id = ToolCallId("read-slides")
      const name = "read"
      const args = JSON.stringify({ file_path: join(base[1], link[1]) })
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: args }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: args } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new AbilityReader()
  const { dot, loop, files } = await openLoop(t, adapter)
  const rule = { scope: "ability" as const, ability_id: "slides", entry_id: "closing" }
  const closing = { note_id: "note-closing", kind: "operation" as const, id: "op-closing" }
  const defense = { note_id: "note-defense", kind: "operation" as const, id: "op-defense" }
  const memory = new MemoryEntries(files)
  assert.deepEqual(await memory.applyReview("review-slides", [{
    ...rule, ability_title: "课堂汇报", expected_text: null, text: "末页用待确认事项",
    note_ids: [closing.note_id], evidence: [closing],
    sources: [{ ...closing, text: "以后课堂汇报 PPT 的末页用待确认事项。", occurred_at: "2026-11-28T09:00:00+08:00" }],
  }, {
    ...rule, entry_id: "defense-closing", expected_text: null, text: "末页用致谢",
    note_ids: [defense.note_id], evidence: [defense],
    exception: { applies_when: "毕业答辩", rule },
    sources: [{ ...defense, text: "只有毕业答辩的 PPT 末页用致谢。", occurred_at: "2026-11-29T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 2 })

  const readAsWorker = async (sessionId: string, task: string) => {
    const agent = await loop.create({ sessionId, role: "worker", cwd: dot, ...await loadRolePrompt(files, "worker"), tools: [] })
    try {
      await agent.send(sessionId, task, "queue")
      assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
    } finally { await agent.dispose() }
    const request = adapter.requests.at(-1)
    assert.ok(request)
    assert.ok(request.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(task)))
    return request.messages.filter(message => message.role === "tool").flatMap(message => message.content)
      .map(part => part.type === "text" ? part.text : "").join("\n")
  }
  const defenseTask = "做一份毕业答辩 PPT"
  for (const [sessionId, task] of [["worker-classroom", "做一份课堂汇报 PPT"], ["worker-defense", defenseTask]]) {
    const result = await readAsWorker(sessionId, task)
    assert.match(result, /memory-entry:closing[\s\S]*末页用待确认事项/)
    assert.match(result, /memory-entry:defense-closing[\s\S]*毕业答辩[\s\S]*ability:slides:closing[\s\S]*末页用致谢/)
    assert.match(result, /\[note-closing\]\(\.\.\/notes\/note-closing\.json\)/)
    assert.match(result, /\[note-defense\]\(\.\.\/notes\/note-defense\.json\)/)
  }

  const withdrawal = { note_id: "note-withdrawal", kind: "operation" as const, id: "op-withdrawal" }
  const change = { note_id: "note-next", kind: "operation" as const, id: "op-next" }
  assert.deepEqual(await memory.applyReview("review-withdrawal", [
    {
      ...rule, entry_id: "defense-closing", action: "deactivate", expected_text: "末页用致谢",
      note_ids: [withdrawal.note_id], evidence: [withdrawal],
      sources: [{ ...withdrawal, text: "以后毕业答辩也按一般规则。", occurred_at: "2026-11-30T09:00:00+08:00" }],
    },
    {
      ...rule, expected_text: "末页用待确认事项", text: "末页用下一步",
      note_ids: [change.note_id], evidence: [change],
      sources: [{ ...change, text: "以后汇报的一般规则改为末页用下一步。", occurred_at: "2026-11-30T10:00:00+08:00" }],
    },
  ]), { code: "OK", changed_entries: 2 })
  const withdrawn = await readAsWorker("worker-withdrawn", defenseTask)
  assert.match(withdrawn, /memory-entry:closing[\s\S]*末页用下一步/)
  assert.doesNotMatch(withdrawn, /末页用待确认事项|末页用致谢|applies_when|note-defense/)

  const restoration = { note_id: "note-restoration", kind: "operation" as const, id: "op-restoration" }
  assert.deepEqual(await memory.applyReview("review-restoration", [{
    ...rule, entry_id: "defense-closing", action: "reactivate", expected_text: "末页用致谢",
    note_ids: [restoration.note_id], evidence: [restoration],
    sources: [{ ...restoration, text: "毕业答辩末页恢复用致谢。", occurred_at: "2026-12-01T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 1 })
  const restored = await readAsWorker("worker-restored", defenseTask)
  assert.match(restored, /memory-entry:closing[\s\S]*末页用下一步/)
  assert.match(restored, /memory-entry:defense-closing[\s\S]*毕业答辩[\s\S]*ability:slides:closing[\s\S]*末页用致谢/)
  assert.equal(adapter.requests.length, 8)
})

test("DSH 续用会话时追加本轮说明，保持模型前缀", async t => {
  const adapter = new InHistoryAdapter()
  const { dot, loop, files } = await openLoop(t, adapter)
  const prompt = await loadRolePrompt(files, "worker")
  for (const [index, guidance] of ["首包说明", "附件交付说明", undefined].entries()) {
    const spec = {
      sessionId: "worker-guidance", role: "worker" as const, cwd: dot, ...prompt, guidance,
      tools: [{ name: "fixture", description: "Fixture", parameters: {}, execute: async () => ({}) }],
    }
    const agent = index === 0 ? await loop.create(spec) : await loop.resume(spec)
    try {
      await agent.send("input-" + index, "继续", "queue")
      assert.equal((await agent.idle()).ok, true)
    } finally { await agent.dispose() }
    const current = adapter.requests[index]
    if (index > 0) assertAppendOnly(adapter.requests[index - 1], current)
    const input = current.messages.findLast(message => message.role === "user" && message.source.kind === "hnu-exec")
    assert.ok(input)
    assert.equal(messageText(input).includes("首包说明"), index === 0)
    assert.equal(messageText(input).includes("附件交付说明"), index === 1)
  }
})

test("活跃 Worker 为直接输入追加本轮说明", async t => {
  const adapter = new InHistoryAdapter()
  const { ctx, dot, loop, files } = await openLoop(t, adapter)
  const id = "worker-native-fixture"
  const prompt = await loadRolePrompt(files, "worker")
  const marker = "仅适用于上一条下载回执的说明"
  const handle = await loop.create({
    sessionId: id, role: "worker", cwd: dot, ...prompt, guidance: marker, tools: [],
  })
  const agent = ctx.agents.get(id)
  assert.ok(agent)
  await handle.send("hnu-input", "附件已下载", "queue")
  assert.equal((await handle.idle()).ok, true)
  assert.ok(adapter.requests[0].messages.some(message => messageText(message).includes(marker)))
  agent.followup(createUserMessage({ content: [{ type: "text", text: "继续按我的新要求做" }], source: { kind: "user" } }))
  assert.equal((await handle.idle()).ok, true)
  const [prior, next] = adapter.requests
  assertAppendOnly(prior, next)
  const added = next.messages.slice(prior.messages.length).map(messageText).join("\n")
  assert.doesNotMatch(added, new RegExp(marker))
  assert.match(added, /直接发来的内容/)
  await handle.dispose()
})

test("DSH 直接采用已交付回执并结束当前回合", async t => {
  class DeliveryAdapter extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length !== 0) { yield* super.stream(request); return }
      this.requests.push(request)
      const id = ToolCallId("record-fixture")
      const name = "publishResult"
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: "{}" }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: "{}" } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new DeliveryAdapter()
  const { dot, loop } = await openLoop(t, adapter)
  const agent = await loop.create({ sessionId: "worker-finish", role: "worker", cwd: dot, prompt: "处理工单",
    tools: [{ name: "publishResult", description: "发布成果", parameters: {}, execute: async () => ({ code: "OK", delivery: "已在工单交付新版活动通知。" }) }],
  })
  try {
    await agent.send("result", "提交成果", "queue")
    assert.deepEqual(await agent.idle(), { ok: true, text: "已在工单交付新版活动通知。" })
    assert.equal(adapter.requests.length, 1)
    await agent.send("new-input", "新的材料", "queue")
    assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
    assert.equal(adapter.requests.length, 2)
  } finally { await agent.dispose() }
})

test("DSH 在通知回执中追加收尾说明，新输入继续同一请求前缀", async t => {
  class DeliveryAdapter extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length !== 0) { yield* super.stream(request); return }
      this.requests.push(request)
      const id = ToolCallId("record-fixture")
      const name = "recordNotification"
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: "{}" }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: "{}" } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new DeliveryAdapter()
  const { dot, loop } = await openLoop(t, adapter)
  const agent = await loop.create({ sessionId: "worker-finish", role: "worker", cwd: dot, prompt: "处理工单",
    tools: [{ name: "recordNotification", description: "保存通知", parameters: {}, execute: async () => ({ code: "OK" }) }],
  })
  try {
    await agent.send("result", "提交成果", "queue")
    assert.ok((await agent.idle()).ok)
    await agent.send("new-input", "新的材料", "queue")
    assert.ok((await agent.idle()).ok)
  } finally { await agent.dispose() }
  const [first, closing, next] = adapter.requests
  assertAppendOnly(first, closing)
  assertAppendOnly(closing, next)
  const added = closing.messages.slice(first.messages.length)
  assert.ok(added.some(message => message.role === "tool" && messageText(message).includes("本轮通知已经发给用户")))
  assert.ok(!next.messages.slice(closing.messages.length).some(message => messageText(message).includes("本轮通知已经发给用户")))
})


test("DSH 已收件但未提交的合并可按原操作重投", async t => {
  const request = { operation: "merge", operation_id: "u-merge", source_ticket_id: "A", target_ticket_id: "B" } as const
  class MergeAdapter extends InHistoryAdapter {
    async *stream(input: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length !== 1) { yield* super.stream(input); return }
      this.requests.push(input)
      assert.match(JSON.stringify(input.messages), /用 mergeTickets 登记用户已决定的合并/)
      const id = ToolCallId("submit-merge"), name = "mergeTickets"
      const { operation_id, source_ticket_id, target_ticket_id } = request
      const args = JSON.stringify({ operation_id, source_ticket_id, target_ticket_id })
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: args }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: args } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new MergeAdapter()
  const { dot, files, loop } = await openLoop(t, adapter)
  const store = new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => "",
  })
  const tickets = new Tickets(files, () => "2026-11-30T10:00:00+08:00")
  for (const id of ["A", "B"]) await tickets.create({ ticket_id: id, package_id: "pkg-" + id,
    title: id, description: "活动材料", requirement: "准备活动材料。" }, "router-" + id)
  const host = () => new Orchestrator({ superdot: dot, files, loop, store })
  assert.deepEqual(await host().action(request), { code: "STORE_UNAVAILABLE" })
  assert.equal((await tickets.ticket("A"))?.description.visible, 1)
  const reopened = host()
  assert.equal((await reopened.action(request)).code, "ACCEPTED")
  assert.equal((await tickets.ticket("A"))?.description.visible, 0)
  assert.equal((await tickets.ticket("B"))?.nodes.filter(node => node.kind === "merge_in").length, 1)
  assert.equal((await reopened.action(request)).code, "REPLAYED")
  assert.equal(adapter.requests.length, 3)
})

test("确认从原 Worker 的 steer 追加 Note 指令并限制实际工具调用", async t => {
  class NoteAdapter extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      const input = request.messages.findLast(message => message.role === "user" && message.source.kind === "hnu-exec")
      if (!input || !messageText(input).includes("成果确认后的笔记")) {
        yield* super.stream(request)
        return
      }
      this.requests.push(request)
      const calls = [
        { name: "appendTicketNote", input: { ticket_id: "Confirm", node: { kind: "blocked", node_id: "Confirm/blocked", text: "工单外的写入", refs: [] } } },
        { name: "publishConfirmedNote", input: { content: "" } },
      ]
      for (const [index, { name, input }] of calls.entries()) {
        const id = ToolCallId("confirm-note-" + index)
        const args = JSON.stringify(input)
        yield { type: "block-start", index, blockType: "tool-call" }
        yield { type: "tool-call-delta", index, id, name, argumentsDelta: args }
        yield { type: "block-end", index, block: { type: "tool-call", id, name, arguments: args } }
      }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new NoteAdapter()
  const { dot, files, loop, ctx } = await openLoop(t, adapter)
  const ticketId = "Confirm"
  const sessionId = "worker-" + ticketId
  const resultId = ticketId + "/2"
  const now = "2026-11-30T12:00:00+08:00"
  await files.create({ ticket_id: ticketId, title: "校园通知", description: { text: "发布通知" }, created_at: now },
    { node_id: ticketId + "/1", kind: "requirement", text: "写一份通知。", refs: [], created_at: now })
  await files.append(ticketId, { node_id: ticketId + "/session", kind: "session", text: "准备处理。", created_at: now,
    refs: [{ kind: "session", role: "worker", id: sessionId }] })
  const host = new Orchestrator({ files, loop, superdot: dot, store: new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  }), clock: () => now })
  t.after(() => host.stopConfirmedNotes())
  const spec = await host.nativeWorkerSpec(sessionId)
  assert.ok(spec)
  await mkdir(spec.cwd, { recursive: true })
  const handle = await loop.create(spec)
  try {
    await handle.send("initial", "写通知", "queue")
    const run = await handle.idle()
    assert.equal(run.ok, true, JSON.stringify(run))
    await files.append(ticketId, { node_id: resultId, kind: "result", text: "第一版通知。", created_at: now, refs: [] })
    assert.equal((await host.confirm({ operation: "confirm", operation_id: "confirmed", ticket_id: ticketId, node_id: resultId })).code, "OK")
    await host.waitForConfirmedNotes()
    const note = adapter.requests[1]
    assert.equal(note.sessionId, sessionId)
    assertAppendOnly(adapter.requests[0], note)
    const events = ctx.agents.list()[0].session.snapshotEvents()
    const steer = events.find(event => event.type === "user/message"
      && String(event.data.id).startsWith("hnu-exec:note-"))
    assert.ok(steer?.type === "user/message" && steer.data.content[0]?.type === "text")
    assert.equal(JSON.parse(steer.data.content[0].text).confirm_node_id, ticketId + "/operation-confirmed")
    assert.ok(messageText(steer.data).includes(await loadRoleTemplate("note")))
    assert.ok(!adapter.requests[0].messages.some(message => messageText(message).includes("成果确认后的笔记")))
    assert.ok(events.some(event => event.type === "tool/result" && JSON.stringify(event.data).includes("本轮只筛选并提交 Note")))
    assert.ok(!(await files.ticket(ticketId))?.nodes.some(node => node.node_id === "Confirm/blocked"))
    assert.equal((await host.action({ operation: "supplement", operation_id: "after-confirm", ticket_id: ticketId, text: "更新报名时间。" })).code, "ACCEPTED")
    assert.equal(adapter.requests.length, 3)
    assertAppendOnly(note, adapter.requests[2])
    const confirm = (await files.ticket(ticketId))?.nodes.find(node => node.kind === "confirm")
    assert.ok(confirm)
    assert.deepEqual(await host.confirmedNoteStatus(ticketId, confirm), { state: "empty" })
  } finally { await handle.dispose() }
})

test("DSH 原生上下文剥离、按角色工具筛选与预设注册", async t => {
  const registered: { id: string; plugins: { name: string }[] }[] = []
  let removed = 0
  const presetCtx = new Context()
  presetCtx.provide("agentPresets" as never, {
    async register(def: { id: string; plugins: { name: string }[] }) {
      registered.push(def)
      return async () => { removed++ }
    },
    async mount() {},
  } as never)
  await installPresets(presetCtx)
  assert.deepEqual(registered.map(p => p.id), [ROLE_PRESETS.router, ROLE_PRESETS.worker, ROLE_PRESETS.dreamer])
  assert.deepEqual(registered[0].plugins.map(p => p.name), ["@deepseek-ai/dsh-tool-fs"])
  assert.ok(registered[1].plugins.some(p => p.name === "@deepseek-ai/dsh-tool-bash"))
  assert.ok(registered[1].plugins.some(p => p.name === "cordis:group"))
  assert.deepEqual(registered[2].plugins, [])
  await presetCtx.fiber.dispose()
  assert.equal(removed, 3)

  const adapter = new InHistoryAdapter()
  const { dot, ctx, loop, files } = await openLoop(t, adapter)
  await ctx.plugin(ToolFsSearch, {})
  await ctx.plugin(ToolPresent, {})
  ctx.systemPrompt.section({ name: "tool:bash", order: 1000, text: "Check the [exit code: N] marker" })
  ctx.systemPrompt.context({ name: "subagent:identity", order: 120, required: true, text: "subagent-secret" })
  ctx.tools.register({
    name: "bash", description: "run bash", parameters: { type: "object", properties: {} },
    output: { schema: {}, render: () => [] }, execute: async () => ({}),
  })
  const store = new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => "/dl/x",
  })
  const tickets = new Tickets(files)
  const notices = { record: async () => ({ code: "OK" as const }), list: async () => [], get: async () => undefined, handle: async () => ({ code: "OK" as const, id: "n", state: "handled" as const }) } as never
  const rTools = [...routerTools({ msg: store, tickets, notices, packageId: "p1", routerSessionId: "r-1", newTicketId: "T1", searched: { value: false } }), skillTool(dot)]
  const wTools = [...workerTools({ msg: store, tickets, notices, ticketId: "T1", workspace: dot, superdot: dot, noteId: "n1", sessionId: "worker-T1", authorizeDownload: () => false, readNoteWithEvidence: async () => ({ code: "REF_NOT_FOUND" }) }), skillTool(dot)]
  const dTools = [{ name: "readReviewNote", description: "read note", parameters: { type: "object", properties: {} }, execute: async () => ({ code: "OK" }) }]

  const runOne = async (sessionId: string, role: "router" | "worker" | "dreamer", prompt: string, resources: string | undefined, tools: typeof dTools) => {
    const agent = await loop.create({ sessionId, role, cwd: dot, prompt, resources, tools })
    try { await agent.send(sessionId, "输入", "queue"); assert.equal((await agent.idle()).ok, true) }
    finally { await agent.dispose() }
    return adapter.requests.at(-1)!
  }

  const rReq = await runOne("r-strip", "router", "R-PROMPT", (await loadRolePrompt(files, "router")).resources, rTools)
  const wReq = await runOne("w-strip", "worker", "W-PROMPT", (await loadRolePrompt(files, "worker")).resources, wTools)
  const dReq = await runOne("d-strip", "dreamer", "D-PROMPT", undefined, dTools)

  const dPrompt = ["D-PROMPT", await loadTurnGuidance("dreamer-review")].join("\n\n")
  for (const [label, req, expectedPrompt] of [["router", rReq, "R-PROMPT"], ["worker", wReq, "W-PROMPT"], ["dreamer", dReq, dPrompt]] as const) {
    assert.equal(req.messages[0]?.role, "system")
    assert.equal(messageText(req.messages[0]!), expectedPrompt, `${label} 应只保留唯一 HNU 系统提示词`)
    const all = req.messages.map(messageText).join("\n")
    assert.doesNotMatch(all, /DeepSeek Harness|Use the read tool|exit code|Current working directory|subagent-secret/)
  }
  assert.ok(!dReq.messages.some(m => messageText(m).includes("<hnu-context")), "Dreamer 不注入上下文槽位")
  const names = (req: GenerateOptions) => (req.tools ?? []).map(tool => tool.name).sort()
  assert.deepEqual(names(rReq), ["attachToTicket", "createTicket", "ignorePackage", "read", "readCandidateTickets", "readPackage", "readRawInBatch", "recordNotification", "skill"].sort())
  assert.ok(names(wReq).includes("bash") && names(wReq).includes("write") && names(wReq).includes("publishConfirmedNote"))
  const noteSchema = JSON.stringify((wReq.tools ?? []).find(tool => tool.name === "publishConfirmedNote"))
  assert.doesNotMatch(noteSchema, /当次具体值|筛选过程|旧规则|对照/)
  assert.ok(!names(wReq).includes("present"))
  assert.deepEqual(names(dReq), ["readReviewNote"])
})

test("按槽位增量追加、空资料零占位、压缩后自愈及 Note 回合最小暴露", async t => {
  const adapter = new InHistoryAdapter()
  const { dot, ctx, loop, files } = await openLoop(t, adapter)
  const emptySpec = await loadRolePrompt(files, "worker")
  const emptyAgent = await loop.create({ sessionId: "worker-empty", role: "worker", cwd: dot, ...emptySpec, tools: [] })
  try {
    await emptyAgent.send("e1", "第一轮无资料", "queue")
    assert.equal((await emptyAgent.idle()).ok, true)
    await emptyAgent.send("e2", "第二轮仍无资料", "queue")
    assert.equal((await emptyAgent.idle()).ok, true)
  } finally { await emptyAgent.dispose() }
  assert.equal(adapter.requests.length, 2)
  assertAppendOnly(adapter.requests[0], adapter.requests[1])
  for (const req of adapter.requests) {
    assert.ok(!req.messages.some(m => m.role !== "system" && messageText(m).includes("<hnu-context")), "空资料会话不应注入空占位上下文")
  }

  const bigMemory = "# 记忆\n\n" + "固定偏好条目。\n".repeat(400)
  await files.saveUserMemory("", bigMemory)
  await mkdir(join(dot, "resources", "skills", "doc-style"), { recursive: true })
  await writeFile(join(dot, "resources", "skills", "doc-style", "SKILL.md"), "---\nname: doc-style\ndescription: 公文格式\n---\n正文。")
  const sid = "worker-slots"
  const s1 = await loop.create({ sessionId: sid, role: "worker", cwd: dot, ...await loadRolePrompt(files, "worker"), tools: [] })
  await s1.send("k1", "首次请求", "queue")
  assert.equal((await s1.idle()).ok, true)
  await s1.dispose()
  const req1 = adapter.requests.at(-1)!

  await mkdir(join(dot, "resources", "skills", "table-check"), { recursive: true })
  await writeFile(join(dot, "resources", "skills", "table-check", "SKILL.md"), "---\nname: table-check\ndescription: 表格核对\n---\n正文。")
  const s2 = await loop.resume({ sessionId: sid, role: "worker", cwd: dot, ...await loadRolePrompt(files, "worker"), tools: [] })
  await s2.send("k2", "仅技能变更", "queue")
  assert.equal((await s2.idle()).ok, true)
  const req2 = adapter.requests.at(-1)!
  assertAppendOnly(req1, req2)
  const added2 = req2.messages.slice(req1.messages.length).map(messageText).join("\n")
  assert.ok(added2.includes(`<hnu-context slot="skills">`) && added2.includes("table-check"))
  assert.ok(!added2.includes("固定偏好条目"), "未变更的 15KB memory 槽位不应被重发")

  // 模拟压缩清除了存活表面上的旧上下文消息后，下一轮自动补回仍有效槽位
  const liveAgent = ctx.agents.get(sid)!
  const contextSeqs = liveAgent.session.surface.nodes.filter(seq => {
    const ev = liveAgent.session.eventAt(seq)
    return ev?.type === "user/message" && ev.data.source.kind === "hnu-exec" && ev.data.source.form === "context"
  })
  assert.ok(contextSeqs.length >= 2)
  for (const seq of contextSeqs) {
    liveAgent.session.append("user/message", createUserMessage({ content: [], source: { kind: "hnu-exec", form: "instructions" } }),
      { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  }
  await s2.send("k3", "压缩后继续", "queue")
  assert.equal((await s2.idle()).ok, true)
  await s2.dispose()
  const req3 = adapter.requests.at(-1)!
  const added3 = req3.messages.slice(req2.messages.length).map(messageText).join("\n")
  assert.ok(added3.includes(`<hnu-context slot="memory">`) && added3.includes("固定偏好条目"))
  assert.ok(added3.includes(`<hnu-context slot="skills">`) && added3.includes("table-check"))

  // nativeWorkerSpec 两次恢复同一工单时，env 槽位不含随机 note_id，不会重复注入上下文
  const ticketId = "NativeEnv"
  const now = "2026-12-02T10:00:00+08:00"
  await files.create({ ticket_id: ticketId, title: "原生会话", description: { text: "测试" }, created_at: now },
    { node_id: ticketId + "/1", kind: "requirement", text: "测试", refs: [], created_at: now })
  await files.append(ticketId, { node_id: ticketId + "/session", kind: "session", text: "准备", created_at: now,
    refs: [{ kind: "session", role: "worker", id: "worker-" + ticketId }] })
  const orch = new Orchestrator({
    files, loop, superdot: dot,
    store: new MessageTools({ readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }), readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }), download: async () => ({ code: "REF_NOT_FOUND" }) }),
  })
  const nSpec1 = await orch.nativeWorkerSpec("worker-" + ticketId)
  const nSpec2 = await orch.nativeWorkerSpec("worker-" + ticketId)
  assert.ok(nSpec1?.context?.env && nSpec1.context.env === nSpec2?.context?.env)
  assert.ok(!nSpec1.context.env.includes("note_id"))
})

test("Skill 渐进式披露按需写入 append-only 轨迹且前缀字节稳定", async t => {
  class SkillCaller extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length === 1) {
        yield* super.stream(request)
        return
      }
      this.requests.push(request)
      const id = ToolCallId("load-skill")
      const args = JSON.stringify({ name: "hnu-notice" })
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name: "skill", argumentsDelta: args }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name: "skill", arguments: args } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new SkillCaller()
  const { dot, loop, files } = await openLoop(t, adapter)
  await mkdir(join(dot, "resources", "skills", "hnu-notice"), { recursive: true })
  await writeFile(join(dot, "resources", "skills", "hnu-notice", "SKILL.md"), "---\nname: hnu-notice\ndescription: 校园公文规范\n---\n末尾标注 HNU-DOC-2026。")
  const spec = { sessionId: "worker-skill-kv", role: "worker" as const, cwd: dot, ...await loadRolePrompt(files, "worker"), tools: [skillTool(dot)] }
  const agent = await loop.create(spec)
  try {
    await agent.send("sk-1", "按公文规范写通知", "queue")
    assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
  } finally { await agent.dispose() }
  assert.equal(adapter.requests.length, 2)
  const [first, second] = adapter.requests
  assertAppendOnly(first, second)
  const firstAll = first.messages.map(messageText).join("\n")
  assert.ok(firstAll.includes("hnu-notice") && firstAll.includes("校园公文规范"))
  assert.ok(!firstAll.includes("HNU-DOC-2026"))
  const toolResult = second.messages.find(m => m.role === "tool")
  assert.ok(toolResult && JSON.stringify(toolResult.content).includes("HNU-DOC-2026"))
})
