import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Tickets } from "../src/tickets.ts"
import { Notifications } from "../src/notifications.ts"
import { MessageTools } from "../src/message-tools.ts"
import { routerTools, workerTools, NATIVE_TOOLS } from "../src/tools.ts"
import { routerBashGuard } from "../src/dsh/router-bash-guard.ts"
import type { MessageStore, Tool } from "../src/ports.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
  download: async id => `/dl/${id}`,
}
const setup = async (context?: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "hnu-"))
  context?.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(join(root, "superdot"))
  let t = 0
  const tickets = new Tickets(files, () => `2026-11-17T20:30:${String(t++).padStart(2, "0")}+08:00`)
  const notices = new Notifications(files, { router: async () => ({ code: "OK" }), worker: async () => ({ code: "OK" }) })
  return { files, tickets, notices, msg: new MessageTools(store), workspace: join(root, "work", "B") }
}
type S = Awaited<ReturnType<typeof setup>>
const router = (s: S) => routerTools({ ...s, packageId: "pkg-017", routerSessionId: "r-017", newTicketId: "B", searched: { value: false } })
const worker = (s: S, workspace = s.workspace, allow = true) =>
  workerTools({ ...s, ticketId: "B", workspace, superdot: s.files.superdot, noteId: "n-017", sessionId: "worker-B",
    authorizeDownload: () => allow, readNoteWithEvidence: async () => ({ code: "REF_NOT_FOUND" }) })
const byName = (tools: Tool[], name: string): Tool => tools.find(t => t.name === name)!
const make = (s: S) => s.tickets.create({ package_id: "pkg-017", ticket_id: "B", title: "标题", description: "简述。", requirement: "要求。" }, "r-017")

test("Router 工具集与 06 contract.agentTools 一致（HNU 自有工具）", async () => {
  assert.deepEqual(router(await setup()).map(t => t.name), ["readPackage", "readRawInBatch", "readCandidateTickets", "createTicket", "recordNotification"])
})

test("Router 可从相近候选回查上一条消息包并核对发送人、时间与原文", async t => {
  const s = await setup(t)
  await make(s)
  const result = await byName(router(s), "readCandidateTickets").execute({})
  assert.deepEqual((result as { latest_package_ref: unknown }[])[0].latest_package_ref, { id: "pkg-017" })
})

test("Worker 工具集与 06 contract.agentTools 一致（HNU 自有工具）", async () => {
  assert.deepEqual(worker(await setup()).map(t => t.name), ["readPackage", "readRawInBatch", "readNoteWithEvidence", "askDownloadFile", "appendTicketNote", "mergeTickets", "recordNotification"])
})

test("createTicket：先查候选再建单，带 Router Session 引用；未查候选或号不符回 INVALID_INPUT", async () => {
  const s = await setup()
  const tools = router(s)
  const args = { package_id: "pkg-017", ticket_id: "B", title: "标题", description: "简述。", requirement: "要求。" }
  assert.deepEqual(await byName(tools, "createTicket").execute(args), { code: "INVALID_INPUT" })
  await byName(tools, "readCandidateTickets").execute({})
  assert.deepEqual(await byName(tools, "createTicket").execute({ ...args, ticket_id: "X" }), { code: "INVALID_INPUT" })
  assert.deepEqual(await byName(tools, "createTicket").execute(args), { code: "OK", ticket_id: "B" })
  assert.ok((await s.tickets.ticket("B"))!.nodes[0].refs.some(r => r.kind === "session" && r.id === "r-017"))
})

test("appendTicketNote：别单号、自造 ref、缺包引用的 input 回 INVALID_INPUT", async () => {
  const s = await setup()
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const node = (n: object) => ({ ticket_id: "B", node: { node_id: "B/2", kind: "result", text: "x", refs: [], ...n } })
  assert.equal((await append.execute({ ...node({}), ticket_id: "C" }) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await append.execute(node({ refs: [{ kind: "file", path: "a.svg" }] })) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await append.execute(node({ kind: "input", refs: [{ kind: "message", id: "m-1" }] })) as { code: string }).code, "INVALID_INPUT")
  assert.deepEqual(await append.execute(node({ kind: "input", refs: [{ kind: "package", id: "pkg-021" }] })), { code: "OK" })
})

test("appendTicketNote：成果须在 workspace/artifacts", async t => {
  const s = await setup(t)
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const result = { ticket_id: "B", node: { node_id: "B/3", kind: "result", text: "v1", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }
  assert.equal((await append.execute(result) as { code: string }).code, "REF_NOT_FOUND")
  await mkdir(join(s.workspace, "artifacts"), { recursive: true })
  await writeFile(join(s.workspace, "artifacts", "v1.svg"), "<svg/>")
  assert.deepEqual(await append.execute(result), { code: "OK" })
})

const note = {
  note_id: "n-017", ticket_id: "B", session_id: "worker-B", created_at: "2026-11-17T20:34:01+08:00",
  content: "要求来自工单首节点。", evidence_refs: [{ kind: "node", id: "B/1" }, { kind: "package", id: "pkg-017" }],
}
const noteRequest = { ticket_id: "B", node: { node_id: "B/4", kind: "note", text: "已保存。", refs: [{ kind: "note", id: note.note_id }] } }

test("appendTicketNote：按工单引用读正式 Note，重投保留唯一节点和首次时间", async t => {
  const s = await setup(t)
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const draft = join(s.workspace, "notes", note.note_id + ".json")
  assert.equal((await append.execute(noteRequest) as { code: string }).code, "REF_NOT_FOUND")
  await mkdir(join(s.workspace, "notes"), { recursive: true })
  await writeFile(draft, JSON.stringify(note))
  assert.deepEqual(await append.execute(noteRequest), { code: "OK" })

  const ticket = await s.tickets.ticket("B")
  const saved = ticket?.nodes.find(n => n.kind === "note" && n.node_id === noteRequest.node.node_id)
  assert.ok(saved)
  const ref = saved.refs.find(r => r.kind === "note")
  assert.ok(ref)
  const published = join(s.files.superdot, "memory", "notes", ref.id + ".json")
  assert.deepEqual(JSON.parse(await readFile(published, "utf8")), note)
  assert.deepEqual(await s.files.readCommittedNote({ note_id: ref.id }), { code: "OK", note })

  assert.deepEqual(await append.execute(noteRequest), { code: "REPLAYED" })
  await writeFile(draft, JSON.stringify({ ...note, content: "已改写。" }))
  assert.equal((await append.execute(noteRequest) as { code: string }).code, "CONFLICT")
  await rm(draft)
  assert.deepEqual(await append.execute(noteRequest), { code: "REPLAYED" })

  const reopened = new Files(s.files.superdot)
  assert.deepEqual(await reopened.readCommittedNote({ note_id: ref.id }), { code: "OK", note })
  const lines = (await readFile(reopened.ticketPath("B"), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(lines.filter(row => row.node_id === saved.node_id), [saved])
})

test("appendTicketNote：发布文件后中断，补交节点前读不到正式 Note", async t => {
  const s = await setup(t)
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const draft = join(s.workspace, "notes", note.note_id + ".json")
  await mkdir(join(s.workspace, "notes"), { recursive: true })
  await writeFile(draft, JSON.stringify(note))
  await mkdir(join(s.files.superdot, "memory", "notes"), { recursive: true })
  await copyFile(draft, s.files.notePath(note.note_id))
  assert.deepEqual(await s.files.readCommittedNote({ note_id: note.note_id }), { code: "REF_NOT_FOUND" })
  assert.deepEqual(await append.execute(noteRequest), { code: "OK" })
  assert.deepEqual(await s.files.readCommittedNote({ note_id: note.note_id }), { code: "OK", note })
})

test("mergeTickets：只有目标单 Worker 能调用，参数须与原操作一致", async () => {
  const s = await setup()
  await make(s)
  await s.tickets.create({ package_id: "pkg-001", ticket_id: "A", title: "旧单", description: "旧。", requirement: "旧。" }, "r-001")
  await s.files.saveOperation({ operation: "merge", operation_id: "u-024", source_ticket_id: "A", target_ticket_id: "B" })
  const merge = byName(worker(s), "mergeTickets")
  assert.equal((await merge.execute({ source_ticket_id: "B", target_ticket_id: "A", operation_id: "u-024" }) as { code: string }).code, "INVALID_INPUT")
  assert.deepEqual(await merge.execute({ source_ticket_id: "A", target_ticket_id: "B", operation_id: "u-024" }), { code: "OK", ticket_id: "B" })
})

test("recordNotification 自动补 origin=worker 并落盘", async () => {
  const s = await setup()
  await make(s)
  await s.tickets.append({ ticket_id: "B", node: { kind: "result", node_id: "B/result", text: "好了。", refs: [] } }, "/w")
  await byName(worker(s), "recordNotification").execute(
    { notification_id: "notice-1", code: "RESULT_READY", content: "好了。", occurred_at: "2026-11-17T20:34:00+08:00", ticket_id: "B", node_id: "B/result" })
  const [item] = await s.notices.list()
  assert.equal(item.origin, "worker")
  assert.equal(item.id, "notice-1")
})

test("askDownloadFile 未授权返回 AUTHORIZATION_REQUIRED，授权后返回路径", async () => {
  const s = await setup()
  assert.deepEqual(await byName(worker(s, "/w", false), "askDownloadFile").execute({ raw_id: "raw-020" }), { code: "AUTHORIZATION_REQUIRED" })
  assert.equal(await byName(worker(s), "askDownloadFile").execute({ raw_id: "raw-020" }), "/dl/raw-020")
})

test("Worker 可用平台的 shell 工具；Router 的 bash 拒绝写入", () => {
  assert.deepEqual([...NATIVE_TOOLS.router], ["read", "skill", "bash", "job_output"])
  assert.deepEqual([...NATIVE_TOOLS.worker], ["read", "glob", "grep", "skill", "write", "edit", "bash", "pwsh", "job_output", "present"])
  assert.equal(routerBashGuard({ name: "bash", arguments: { command: "cat /dot/tickets/B.jsonl" } }), undefined)
  assert.ok(routerBashGuard({ name: "bash", arguments: { command: "echo x >> /dot/tickets/B.jsonl" } }))
})
