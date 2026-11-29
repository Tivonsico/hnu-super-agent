import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { Http, route } from "../src/http.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Tickets } from "../src/tickets.ts"
import type { Note, RawRecord } from "../src/types.ts"
import { FakeLoop } from "./fake-loop.ts"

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
