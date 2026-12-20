import type { AgentSpec } from "../src/ports.ts"
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { mountWorkerTools } from "./dsh-stack.ts"
import { createSystemMessage, createUserMessage, freezeMessage, MessageId, LlmAdapter, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm"
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { installPresets, ROLE_PRESETS } from "../src/dsh/presets.ts"
import { Files } from "../src/files.ts"
import { loadRolePrompt, loadRoleTemplate } from "../src/prompts.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { deliveryRequestId, workerSessionId } from "../src/ids.ts"
import type { WorkerInput } from "../src/io.ts"
import { skillTool } from "../src/skills.ts"
import { Tickets } from "../src/tickets.ts"
import { FakeLoop, reviewTurn } from "./fake-loop.ts"
import { workerTools } from "../src/tools.ts"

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
  const root = await mkdtemp(join(tmpdir(), "hnu-dsh-memory-"))
  const dot = join(root, "superdot")
  await mkdir(dot)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountWorkerTools(ctx, dot)
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(["offline"], adapter)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  return { dot, loop, ctx, files: new Files(dot) }
}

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

test("DSH 恢复仅留在收件箱的中继时按原键唤醒一次", async t => {
  const adapter = new InHistoryAdapter()
  const { ctx, dot, loop } = await openLoop(t, adapter)
  for (const mode of ["queue", "steer"] as const) {
    const sessionId = SessionId("worker-pending-" + mode)
    const id = MessageId("hnu-exec:pending")
    const saved = await ctx.sessionPersistence.create(ctx.sessions.prepare(sessionId).header)
    await saved.append([{ seq: SessionSeq(0), time: Date.now(), type: "agent/inbox/spliced", data: {
      target: mode === "queue" ? "next-turn" : "next-step", start: 0,
      inserted: [freezeMessage({ id, role: "user", source: { kind: "hnu-exec", form: "relay" }, content: [{ type: "text", text: "待处理" }] })],
    } }])
    await saved.close()
    const agent = await loop.resume({ sessionId, role: "worker", cwd: dot, prompt: "处理工单", tools: [] })
    try {
      for (let i = 0; i < 2; i++) {
        await agent.send("pending", "待处理", mode)
        assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
      }
    } finally { await agent.dispose() }
  }
  assert.equal(adapter.requests.length, 2)
})

test("DSH 的首包、归入补包、通知答复和附件交付中断后都可从原工单接续", async t => {
  const adapter = new InHistoryAdapter()
  const { ctx, dot, loop, files } = await openLoop(t, adapter)
  const tickets = new Tickets(files, () => new Date().toISOString())
  const cases: { ticketId: string; original: string; input: WorkerInput }[] = [
    { ticketId: "first", original: "pkg-first", input: { kind: "package", package_ref: { id: "pkg-first" }, input_node_id: "first/1" } },
    { ticketId: "attach", original: "pkg-extra", input: { kind: "package", package_ref: { id: "pkg-extra" }, input_node_id: "attach/extra" } },
    { ticketId: "reply", original: "notice-reply", input: { kind: "notification", notification: {
      notification_id: "notice-reply", code: "INPUT_NEEDED", content: "请确认交件日期。", answer: "周三",
    } } },
    { ticketId: "download", original: "notice-download", input: { kind: "download", notification_id: "notice-download",
      operation_id: "download-file", input_node_id: "download/operation-download-file", blocked_node_id: "download/blocked",
      raw_id: "attachment", file_path: join(dot, "downloaded.txt"),
    } },
  ]
  for (const { ticketId, original, input } of cases) {
    const sessionId = workerSessionId(ticketId)
    const requestId = deliveryRequestId(sessionId, input.kind, original)
    await tickets.create({ ticket_id: ticketId, package_id: "pkg-" + ticketId,
      title: "任务", description: "任务", requirement: "完成任务" }, "router")
    if (input.kind === "download") {
      const created_at = new Date().toISOString()
      await writeFile(input.file_path, "附件正文")
      await files.saveRecord("download-input", original, input)
      await files.append(ticketId, { node_id: input.blocked_node_id, kind: "blocked", text: "等待附件",
        refs: [{ kind: "attachment", id: input.raw_id }], created_at })
      await files.append(ticketId, { node_id: input.input_node_id, kind: "input", text: "已下载所需文件。",
        refs: [{ kind: "operation", id: input.operation_id }, { kind: "attachment", id: input.raw_id }], created_at })
      await files.append(ticketId, { node_id: "download/unblocked", kind: "unblocked", text: "附件已读",
        refs: [{ kind: "node", id: input.blocked_node_id }], created_at })
      await files.saveRecord("worker-reply", original, { ticket_id: ticketId, download: true, notification: {
        notification_id: original, code: "INPUT_NEEDED", node_id: input.blocked_node_id, answer: "allow",
      } })
    } else if (input.kind === "notification")
      await files.saveRecord("worker-reply", original, { ticket_id: ticketId, notification: input.notification, download: false })
    else {
      // DSH 中断发生在融合落盘之后。故意保留旧投递单包格式，验证历史交付键兼容。
      if (ticketId === "attach") await files.append(ticketId, { node_id: input.input_node_id, kind: "input",
        text: "本次补充", refs: [{ kind: "package", id: original }], created_at: new Date().toISOString() })
      await files.saveRecord("worker-package", original, { ticket_id: ticketId, input, mode: ticketId === "first" ? "queue" : "steer" })
    }
    const handle = await ctx.agents.create({ sessionId, meta: { cwd: dot }, agentOptions: { provider: "offline", model: "fixture" } })
    handle.agent.session.append("turn/start", { turn: 1 })
    handle.agent.session.append("step/start", { turn: 1, step: 1 })
    handle.agent.session.append("system/message", { turn: 1, step: 1, message: createSystemMessage("处理工单") }, { surfaceOp: "append" })
    handle.agent.session.append("user/message", freezeMessage({
      id: MessageId("hnu-exec:" + requestId), role: "user", source: { kind: "hnu-exec", form: "relay" },
      content: [{ type: "text", text: JSON.stringify({ input }) }],
    }), { surfaceOp: "append" })
    await handle.dispose()
  }
  const o = new Orchestrator({ superdot: dot, files, loop, store: new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  }) })
  await o.resumePackages()
  await o.waitForPackageWork()
  assert.equal(adapter.requests.length, 0)
  for (const { ticketId } of cases) {
    const node = (await o.getTicket(ticketId))?.nodes.find(node => node.kind === "interrupted")
    assert.ok(node, ticketId)
    assert.equal((await o.action({ operation: "recover", operation_id: "retry-" + ticketId,
      ticket_id: ticketId, node_id: node.node_id })).code, "ACCEPTED")
    await o.waitForPackageWork()
    assert.equal((await o.getTicket(ticketId))?.nodes.filter(node => node.kind === "interrupted").length, 1, ticketId)
    await using history = await ctx.sessionPersistence.open(workerSessionId(ticketId), "read")
    const { events } = await history.read(0, 256)
    assert.deepEqual(events.filter(event => event.type === "turn/end").map(event => event.data.reason.kind),
      ["interrupted", "completed"], ticketId)
  }
  // 接续成功后再重放首包，仍应读到首包自己的中断，不能借用末轮成功。
  const sessionId = workerSessionId("first")
  const replay = await loop.resume({ sessionId, role: "worker", cwd: dot, prompt: "处理工单", tools: [] })
  try {
    await replay.send(deliveryRequestId(sessionId, "package", "pkg-first"), JSON.stringify({ input: cases[0].input }), "queue")
    assert.equal((await replay.idle()).ok, false)
  } finally { await replay.dispose() }
  assert.equal(adapter.requests.length, cases.length)
})

for (const cause of ["user", "disposed"] as const) test(
  cause === "user" ? "在 DSH 停止 Worker 回合后仍可从工单接续" : "宿主停机取消在途 Worker 后可从原工单接续", { timeout: 3000 }, async t => {
  const { promise: started, resolve: entered } = Promise.withResolvers<void>()
  class CancellableAdapter extends InHistoryAdapter {
    override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (!this.requests.length) {
        this.requests.push(request)
        entered()
        await new Promise<void>(resolve => request.signal!.addEventListener("abort", () => resolve(), { once: true }))
        return
      }
      yield* super.stream(request)
    }
  }
  const { ctx, dot, loop, files } = await openLoop(t, new CancellableAdapter())
  const tickets = new Tickets(files, () => new Date().toISOString())
  await tickets.create({ ticket_id: "cancel", package_id: "qq-task", title: "任务",
    description: "任务", requirement: "完成任务" }, "router")
  await files.saveRecord("worker-package", "qq-task", { ticket_id: "cancel", mode: "queue",
    input: { kind: "package", package_ref: { id: "qq-task" }, input_node_id: "cancel/1" } })
  const host = (loop: DshAgentLoop) => new Orchestrator({ superdot: dot, files, loop, store: new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  }) })
  let o = host(loop)
  await o.resumePackages()
  await started
  if (cause === "user") {
    ctx.agents.get(workerSessionId("cancel"))!.cancel({ kind: cause }, { keepInbox: false })
    await o.waitForPackageWork()
  } else {
    const stopped = o.stopPackages()
    loop.stop()
    await stopped
    o = host(new DshAgentLoop(ctx))
  }
  const ticket = await o.getTicket("cancel")
  assert.equal(ticket?.description.visible, 1)
  const interrupted = ticket.nodes.find(node => node.kind === "interrupted")
  assert.ok(interrupted)
  assert.equal((await o.action({ operation: "recover", operation_id: "retry", ticket_id: "cancel",
    node_id: interrupted.node_id })).code, "ACCEPTED")
  await o.waitForPackageWork()
  await using history = await ctx.sessionPersistence.open(workerSessionId("cancel"), "read")
  const { events } = await history.read(0, 256)
  assert.deepEqual(events.filter(event => event.type === "turn/end").map(event => event.data.reason),
    [{ kind: "aborted", reason: { kind: cause } }, { kind: "completed" }])
})

test("DSH 在 publishResult 后追加总结引导，由模型输出对话框总结并保留文件卡", async t => {
  class DeliveryAdapter extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length % 2 === 0 && this.requests.length / 2 < results.length) {
        this.requests.push(request)
        const idx = (this.requests.length + 1) / 2
        const id = ToolCallId("record-" + idx)
        const name = "publishResult"
        yield { type: "block-start", index: 0, blockType: "tool-call" }
        yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: "{}" }
        yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: "{}" } }
        yield { type: "finish", reason: { kind: "tool-calls" } }
        return
      }
      yield* super.stream(request)
    }
  }
  const adapter = new DeliveryAdapter()
  const { ctx, dot, files, loop } = await openLoop(t, adapter)
  const published = files.artifactPath("B/plan.txt")
  await mkdir(join(dot, "artifacts", "B"), { recursive: true })
  await writeFile(published, "本次交付的版本")
  const results = [
    { delivery: "45150" },
    { delivery: "新版活动通知", content: "这里是本次成果的完整说明。".repeat(8), files: [{ path: published }] },
  ]
  const agent = await loop.create({ sessionId: "worker-finish", role: "worker", cwd: dot, prompt: "处理工单",
    tools: [{ name: "publishResult", description: "发布成果", parameters: {}, execute: async () => ({
      code: "OK", ...results[Math.floor((adapter.requests.length - 1) / 2)],
    }) }],
  })
  try {
    for (const i of results.keys()) {
      await agent.send("result-" + i, "提交成果", "queue")
      assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
      assert.equal(adapter.requests.length, (i + 1) * 2)
    }
    const [firstCall, firstSummary, secondCall, secondSummary] = adapter.requests
    assertAppendOnly(firstCall, firstSummary)
    assertAppendOnly(firstSummary, secondCall)
    assertAppendOnly(secondCall, secondSummary)
    assert.ok(firstSummary.messages.slice(firstCall.messages.length).some(message =>
      message.role === "tool" && messageText(message).includes("不会写入工单")))
    await using history = await ctx.sessionPersistence.open("worker-finish", "read")
    const { events } = await history.read(0, 256)
    const synthetic = events.filter(event => event.type === "assistant/message" && event.data.message.source.model === "publishResult")
    assert.equal(synthetic.length, 1)
    const cards = events.filter(event => event.type === "deliverables/presented")
    assert.equal(cards.length, 1)
    assert.equal(await readFile(cards[0].data.files[0].path, "utf8"), "本次交付的版本")
    await agent.send("new-input", "新的材料", "queue")
    assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
    assert.equal(adapter.requests.length, results.length * 2 + 1)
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
  const original = host()
  assert.equal((await original.action(request)).code, "ACCEPTED")
  await original.waitForPackageWork()
  assert.equal((await tickets.ticket("A"))?.description.visible, 1)
  const reopened = host()
  assert.equal((await reopened.action(request)).code, "ACCEPTED")
  await reopened.waitForPackageWork()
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
    await host.waitForPackageWork()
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
  assert.deepEqual(registered[0].plugins.map(p => p.name), ["@deepseek-ai/dsh-tool-fs", "cordis:group"])
  for (const plugin of ["compaction-basic", "compaction-tool-result-pruner", "command-compact"]) {
    assert.ok(JSON.stringify(registered[0].plugins).includes(`@deepseek-ai/dsh-${plugin}`))
  }
  assert.ok(registered[1].plugins.some(p => p.name === "@deepseek-ai/dsh-tool-bash"))
  assert.ok(registered[1].plugins.some(p => p.name === "cordis:group"))
  assert.deepEqual(registered[2].plugins, [])
  await presetCtx.fiber.dispose()
  assert.equal(removed, 3)

  const adapter = new InHistoryAdapter()
  const { dot, ctx, loop, files } = await openLoop(t, adapter)
  ctx.systemPrompt.context({ name: "subagent:identity", order: 120, required: true, text: "subagent-secret" })
  const store = new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => "/dl/x",
  })
  const tickets = new Tickets(files, () => new Date().toISOString())
  const notices = { record: async () => ({ code: "OK" as const }), list: async () => [], get: async () => undefined, handle: async () => ({ code: "OK" as const, id: "n", state: "handled" as const }) } as never
  const rTools: AgentSpec["tools"] = []
  const capture = new FakeLoop({ router: [async ctx => {
    rTools.push(...ctx.spec.tools)
    await reviewTurn()(ctx)
  }] })
  const host = new Orchestrator({ superdot: dot, files, store, loop: capture, prompts: { router: "R", worker: "W" } })
  await host.notify({ id: "p1" })
  await host.waitForPackageWork()
  await host.stopPackages()
  assert.ok(rTools.some(tool => tool.name === "extendReview"))
  const wTools = [...workerTools({ msg: store, tickets, notices, ticketId: "T1", workspace: dot, superdot: dot, noteId: "n1", sessionId: "worker-T1", authorizeDownload: () => false, readNoteWithEvidence: async () => ({ code: "REF_NOT_FOUND" }) }), skillTool(dot)]
  const dTools = [{ name: "readReviewNote", description: "read note", parameters: { type: "object", properties: {} }, execute: async () => ({ code: "OK" }) }]

  const runOne = async (sessionId: string, role: "router" | "worker" | "dreamer", prompt: string, resources: string | undefined, tools: AgentSpec["tools"]) => {
    const agent = await loop.create({ sessionId, role, cwd: dot, prompt, resources, tools })
    try { await agent.send(sessionId, "输入", "queue"); assert.equal((await agent.idle()).ok, true) }
    finally { await agent.dispose() }
    return adapter.requests.at(-1)!
  }

  const rReq = await runOne("r-strip", "router", "R-PROMPT", (await loadRolePrompt(files, "router")).resources, rTools)
  const wReq = await runOne("w-strip", "worker", "W-PROMPT", (await loadRolePrompt(files, "worker")).resources, wTools)
  const dReq = await runOne("d-strip", "dreamer", "D-PROMPT", undefined, dTools)

  for (const [label, req, expectedPrompt] of [["router", rReq, "R-PROMPT"], ["worker", wReq, "W-PROMPT"], ["dreamer", dReq, "D-PROMPT"]] as const) {
    assert.equal(req.messages[0]?.role, "system")
    assert.equal(messageText(req.messages[0]!), expectedPrompt, `${label} 应只保留唯一 HNU 系统提示词`)
    const all = req.messages.map(messageText).join("\n")
    assert.doesNotMatch(all, /DeepSeek Harness|Use the read tool|exit code|Current working directory|subagent-secret/)
  }
  assert.ok(!dReq.messages.some(m => messageText(m).includes("<hnu-context")), "Dreamer 不注入上下文槽位")
  const names = (req: GenerateOptions) => (req.tools ?? []).map(tool => tool.name).sort()
  assert.deepEqual(names(rReq), ["attachToTicket", "createTicket", "extendReview", "read", "readCandidateTickets", "readPackage", "readRawInBatch", "recordNotification", "skill"].sort())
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

  await mkdir(join(dot, "resources", "templates"), { recursive: true })
  await writeFile(join(dot, "resources", "templates", "ticket.md"), "工单固定模板")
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

  const liveAgent = ctx.agents.get(sid)!
  const contextSeqs = liveAgent.session.surface.nodes.filter(seq => {
    const ev = liveAgent.session.eventAt(seq)
    return ev?.type === "user/message" && ev.data.source.kind === "hnu-exec" && ev.data.source.form === "context"
  })
  assert.ok(contextSeqs.length >= 2)
  assert.ok(await ctx.compaction.compactNow(liveAgent, AbortSignal.timeout(5000)))
  assert.ok(liveAgent.session.snapshotEvents().some(event => event.type === "compaction/end"))
  await s2.send("k3", "压缩后继续", "queue")
  assert.equal((await s2.idle()).ok, true)
  await s2.dispose()
  const req3 = adapter.requests.at(-1)!
  const added3 = req3.messages.filter(message => message.role === "user" &&
    message.source.kind === "hnu-exec" && message.source.form === "context").map(messageText).join("\n")
  assert.ok(added3.includes(`<hnu-context slot="memory">`) && added3.includes("固定偏好条目"))
  assert.ok(added3.includes(`<hnu-context slot="skills">`) && added3.includes("table-check"))
  assert.ok(added3.includes(`<hnu-context slot="template">`) && added3.includes("工单固定模板"))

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

test("Worker 只能从工作区和获准证据读取，且能收取后台 Bash 输出", async t => {
  const { dot, ctx, loop } = await openLoop(t, new InHistoryAdapter())
  const workspace = join(dot, "work", "T")
  const operation = join(dot, "operations", "current.json")
  const internal = join(dot, "host", "private.json")
  const token = join(dot, "execution.token")
  await Promise.all([workspace, join(dot, "operations"), join(dot, "host")].map(path => mkdir(path, { recursive: true })))
  await Promise.all([
    writeFile(operation, "approved operation"),
    writeFile(internal, "another ticket's data"),
    writeFile(token, "fixture token"),
    symlink(internal, join(workspace, "unrelated.json")),
  ])
  const handle = await loop.create({
    sessionId: "worker-T", role: "worker", cwd: workspace, prompt: "核对工单",
    paths: { readFiles: [operation] }, tools: [],
  })
  t.after(() => handle.dispose())
  const agent = ctx.agents.get("worker-T")!
  let index = 0
  const call = async (name: string, args: object) => {
    const { results } = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(5000), calls: [{
      type: "tool-call", id: ToolCallId("tools-" + index++), name, arguments: JSON.stringify(args),
    }] })
    return results[0].result
  }
  const accepted = await call("read", { file_path: operation })
  assert.equal(accepted.isError, false)
  assert.match(JSON.stringify(accepted.content), /approved operation/)
  for (const [name, args] of [
    ["read", { file_path: internal }],
    ["read", { file_path: token }],
    ["read", { file_path: "unrelated.json" }],
    ["grep", { pattern: "data", path: dot }],
    ["glob", { pattern: "**/*.json", path: "../.." }],
    ["write", { file_path: operation, content: "overwrite" }],
    ["bash", { command: "printf ignored", description: "Check work directory guard", workdir: dot }],
  ] as const) {
    const denied = await call(name, args)
    assert.equal(denied.isError, true, name)
    assert.match(JSON.stringify(denied.content), /获准访问/)
  }
  const bash = await call("bash", { command: "printf 'worker output'", description: "Produce expected job output", run_in_background: true })
  assert.equal(bash.isError, false, JSON.stringify(bash.content))
  const job = bash.value as { jobId: string }
  assert.ok(job.jobId)
  const output = await call("job_output", { job_id: job.jobId, wait: true })
  assert.equal(output.isError, false, JSON.stringify(output.content))
  assert.match(JSON.stringify(output.content), /worker output/)
})

test("同时恢复同一个原生 Worker 只安装一组工具和提示词", async t => {
  const adapter = new InHistoryAdapter()
  const { dot, ctx, loop } = await openLoop(t, adapter)
  const id = "worker-concurrent"
  let mounted = 0
  ctx.provide("agentPresets" as never, {
    async mount() {
      mounted++
      await new Promise(resolve => setImmediate(resolve))
    },
  } as never)
  const { agent, dispose } = await ctx.agents.create({ sessionId: id, meta: { cwd: dot } })
  t.after(dispose)
  const spec = {
    sessionId: id, role: "worker" as const, cwd: dot, prompt: "当前工单",
    tools: [{ name: "fixture", description: "测试并发安装", parameters: {}, execute: async () => ({ code: "OK" }) }],
  }
  const handles = await Promise.all([loop.resume(spec), loop.resume(spec), loop.resume(spec)])
  t.after(async () => { await Promise.all(handles.map(handle => handle.dispose())) })
  assert.equal(mounted, 1)
  assert.ok(ctx.tools.get("fixture", agent))
  await handles[0].send("one", "请继续", "queue")
  assert.equal((await handles[0].idle()).ok, true)
  assert.equal(messageText(adapter.requests[0].messages[0]), "当前工单")
})
