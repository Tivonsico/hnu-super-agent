import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { Http, route } from "../src/http.ts"
import { newTicketId, workerSessionId } from "../src/ids.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Tickets } from "../src/tickets.ts"
import type { Note, RawRecord } from "../src/types.ts"
import { FakeLoop } from "./fake-loop.ts"

test("确认筛选时，成果直接引用的历史消息不因原件批读而成为本次证据", async t => {
  const root = await mkdtemp(join(tmpdir(), "hnu-note-history-"))
  const files = new Files(join(root, "superdot"))
  const clock = () => "2026-12-01T08:00:00Z"
  const tickets = new Tickets(files, clock)
  const old: RawRecord = { ref: { id: "old" }, type: "text", source: "qq", account_id: "me",
    conversation_id: "class", message_id: "1", sender_id: "me", sender_is_confirmed_user: true,
    sent_at: clock(), reply_to_message_id: null, content: "上次用旧模板。" }
  const store = new MessageTools({
    readPackage: async () => ({ code: "OK", records: [{ ...old, package_role: "history" }], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [old], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  const loop = new FakeLoop({ note: [async ({ tool }) => { await tool("publishConfirmedNote", { content: "" }) }] })
  const host = new Orchestrator({ superdot: files.superdot, files, clock, loop, store })
  t.after(async () => { await host.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) })
  await tickets.create({ ticket_id: "A", package_id: "p-A", title: "课堂汇报", description: "说明", requirement: "要求" }, "router")
  await tickets.appendHost("A", { node_id: "A/result", kind: "result", text: "成果", refs: [{ kind: "message", id: old.ref.id }] })
  assert.equal((await host.confirm({ operation: "confirm", operation_id: "confirm-A", ticket_id: "A", node_id: "A/result" })).code, "OK")
  await host.waitForConfirmedNotes()
  assert.deepEqual(JSON.parse(loop.deliveries[0].text).user_words, [])
})

test("新 Worker 能从另一工单的正式 Note 回查用户原话", async t => {
  const root = await mkdtemp(join(tmpdir(), "hnu-worker-note-evidence-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dot = join(root, "superdot")
  const files = new Files(dot)
  const clock = () => "2026-11-19T09:00:00+08:00"
  const tickets = new Tickets(files, clock)
  const record: RawRecord = { ref: { id: "raw-A" }, type: "text", source: "qq", account_id: "me",
    conversation_id: "class", message_id: "51", sender_id: "me", sender_is_confirmed_user: true,
    sent_at: clock(), reply_to_message_id: null, content: "以后课堂汇报 PPT 的末页都叫『待确认事项』" }
  const draft: Note = { note_id: "n-A", ticket_id: "A", session_id: "worker-A", created_at: clock(),
    content: "记下了课堂汇报末页的要求。", evidence_refs: [{ kind: "message", id: record.ref.id }] }
  const workspace = join(root, "work", "A")
  await mkdir(join(workspace, "notes"), { recursive: true })
  await writeFile(join(workspace, "notes", "n-A.json"), JSON.stringify(draft))
  assert.equal((await tickets.create({ ticket_id: "A", package_id: "p-A", title: "课堂汇报要求",
    description: "记录要求", requirement: record.content }, "router-A")).code, "OK")
  assert.equal((await tickets.append({ ticket_id: "A", node: { node_id: "A/2", kind: "note", text: "已记录要求",
    refs: [{ kind: "note", id: draft.note_id }] } }, workspace)).code, "OK")

  const package_id = "p-B"
  const ticket_id = newTicketId(package_id)
  const replies: unknown[] = []
  const loop = new FakeLoop({
    router: [async ({ tool }) => {
      await tool("readCandidateTickets", {})
      await tool("createTicket", { package_id, ticket_id, title: "课堂汇报 PPT", description: "制作课件", requirement: "做一份课堂汇报 PPT" })
    }],
    worker: [async ({ tool }) => {
      for (const note_id of [draft.note_id, "missing", "../n-A"]) replies.push(await tool("readNoteWithEvidence", { note_id }))
    }],
  })
  const host = new Orchestrator({ superdot: dot, files, clock, loop, store: new MessageTools({
    readPackage: async () => ({ code: "REF_NOT_FOUND" }),
    readRawInBatch: async ids => ({ code: "OK", records: ids.includes(record.ref.id) ? [record] : [], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  }) })
  t.after(() => host.stopPackages())
  assert.equal((await host.notify({ id: package_id })).code, "OK")
  await host.waitForPackageWork()

  assert.ok(loop.sessions.has(workerSessionId(ticket_id)))
  assert.deepEqual(replies, [
    { code: "OK", note: draft, records: [record], operations: [], missing_refs: [] },
    { code: "REF_NOT_FOUND" },
    { code: "INVALID_INPUT" },
  ])
})

test("工单的笔记引用只返回已提交的正式正文及证据引用", async t => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-note-evidence-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const clock = () => "2026-11-19T09:00:00+08:00"
  const tickets = new Tickets(files, clock)
  const offline = async () => { throw new Error("不读取外部消息") }
  const http = new Http(new Orchestrator({ superdot: dot, files, clock, loop: new FakeLoop(),
    store: new MessageTools({ readPackage: offline, readRawInBatch: offline, download: offline }),
    prompts: { router: "", worker: "" } }))
  const request = (...path: string[]) => route(http, "GET", path, {}, () => ({}))
  const note: Note = { note_id: "n04", ticket_id: "A", session_id: "worker-A", created_at: clock(),
    content: "笔记原文\n下一行", evidence_refs: [{ kind: "message", id: "raw-A" }, { kind: "operation", id: "reply-A" }] }
  const workspace = join(dot, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  await mkdir(join(dot, "memory", "notes"), { recursive: true })
  await writeFile(join(workspace, "notes", "n04.json"), JSON.stringify(note))
  await writeFile(join(dot, "memory", "notes", "orphan.json"), JSON.stringify({ ...note, note_id: "orphan" }))
  assert.equal((await tickets.create({ ticket_id: "A", package_id: "p-A", title: "工单 A",
    description: "说明", requirement: "要求" }, "router-A")).code, "OK")
  assert.equal((await tickets.append({ ticket_id: "A", node: { node_id: "A/n04", kind: "note",
    text: "节点摘要", refs: [{ kind: "note", id: note.note_id }] } }, workspace)).code, "OK")
  assert.deepEqual(await request("memory", "notes", note.note_id), { status: 200, body: { code: "OK", note } })
  assert.deepEqual(await request("memory", "notes", "orphan"), { status: 404, body: { code: "REF_NOT_FOUND" } })
  assert.deepEqual(await request("memory", "notes", "../n04"), { status: 400, body: { code: "INVALID_INPUT" } })
})

test("Dreamer 从正式 Note 追查 DSH 转发、工单节点和原件，区分缺失与故障", async t => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-note-evidence-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  const time = "2026-11-19T09:00:00+08:00"
  const clock = () => time
  const tickets = new Tickets(files, clock)
  const original: RawRecord = { ref: { id: "raw-A" }, type: "text", source: "qq", account_id: "receiver",
    conversation_id: "class", message_id: "51", sender_id: "teacher", sent_at: "2026-11-18T10:30:00+08:00",
    reply_to_message_id: null, content: "用学校模板。" }
  const attachment: RawRecord = { ...original, ref: { id: "raw-file" }, content: "学校模板.pptx",
    type: "file", download_state: "DOWNLOADED" }
  let available = true
  const store = new MessageTools({
    readPackage: async id => {
      assert.equal(id, "p-A")
      return { code: "OK", records: [{ ...original, package_role: "trigger" }], missing_refs: [] }
    },
    readRawInBatch: async ids => available ? { code: "OK", records: [original, attachment].filter(record => ids.includes(record.ref.id)),
      missing_refs: [{ id: "raw-missing" }] } : { code: "STORE_UNAVAILABLE" },
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  await tickets.create({ ticket_id: "A", package_id: "p-A", title: "工单 A",
    description: "说明", requirement: "校对课堂汇报" }, "router-A")
  const encoder = new FakeLoop()
  const writer = new Orchestrator({ superdot: dot, files, clock, loop: encoder, store, prompts: { router: "", worker: "" } })
  await tickets.append({ ticket_id: "A", node: { node_id: "A/result", kind: "result", text: "请审阅", refs: [] } }, dot)
  const feedback = { operation: "feedback", operation_id: "reply-A", ticket_id: "A", node_id: "A/result",
    text: "以后课堂汇报都用学校模板。" } as const
  assert.equal((await writer.action(feedback)).code, "ACCEPTED")
  await writer.waitForPackageWork()
  const operationDelivery = encoder.deliveries[0]
  const { note_id, session_id } = JSON.parse(operationDelivery.text)
  const otherRelay = JSON.stringify({ ...JSON.parse(operationDelivery.text), note_id: "other-note",
    input: { kind: "package", package_ref: { id: "other-package" } } })
  const native = JSON.stringify({ ...JSON.parse(otherRelay), note_id })
  const downloadRelay = JSON.stringify({ ...JSON.parse(operationDelivery.text), note_id: "n-file",
    input: { kind: "download", raw_id: "raw-file" } })
  const event = (text: string, source: object) => ({ type: "user/message", data: { source, content: [{ type: "text", text }] } })
  const relay = { kind: "hnu-exec", form: "relay" }
  const events = [event(otherRelay, relay), event(native, { kind: "user" }), event(operationDelivery.text, relay), event(downloadRelay, relay)]
  const loop = new DshAgentLoop({ sessionPersistence: { flush: async () => {}, stat: async () => ({}),
    open: async (id: string, mode: string) => {
      assert.equal(id, session_id)
      assert.equal(mode, "read")
      return { read: async (offset: number) => ({ events: events.slice(offset) }), [Symbol.asyncDispose]: async () => {} }
    } } } as unknown as Context)
  const host = new Orchestrator({ superdot: dot, files, clock, loop, store, prompts: { router: "", worker: "" } })
  const note: Note = { note_id, ticket_id: "A", session_id, created_at: time, content: "课件使用学校模板。",
    evidence_refs: [{ kind: "session", role: "worker", id: session_id }, { kind: "node", id: "A/1" },
      { kind: "node", id: "A/n-file" }, { kind: "message", id: "raw-A" }, { kind: "message", id: "raw-missing" },
      { kind: "operation", id: "unknown" }] }
  await mkdir(join(dot, "notes"), { recursive: true })
  const prior: Note = { ...note, note_id: "n-file", evidence_refs: [{ kind: "session", role: "worker", id: session_id }] }
  await writeFile(join(dot, "notes", "n-file.json"), JSON.stringify(prior))
  assert.equal((await tickets.append({ ticket_id: "A", node: { node_id: "A/n-file", kind: "note", text: "模板来源",
    refs: [{ kind: "note", id: "n-file" }] } }, dot)).code, "OK")
  await writeFile(join(dot, "notes", note_id + ".json"), JSON.stringify(note))
  assert.equal((await tickets.append({ ticket_id: "A", node: { node_id: "A/note", kind: "note", text: "摘要",
    refs: [{ kind: "note", id: note_id }] } }, dot)).code, "OK")
  assert.deepEqual(await host.readNoteEvidence({ note_id }), { code: "OK", records: [original, attachment],
    operations: [{ operation: feedback, first_received_at: time }],
    missing_refs: [{ kind: "operation", id: "unknown" }, { kind: "message", id: "raw-missing" }] })
  available = false
  assert.deepEqual(await host.readNoteEvidence({ note_id }), { code: "STORE_UNAVAILABLE" })
})
