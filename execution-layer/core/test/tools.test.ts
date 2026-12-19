import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Tickets } from "../src/tickets.ts"
import { Notifications } from "../src/notifications.ts"
import { MessageTools } from "../src/message-tools.ts"
import { newTicketId, routerSessionId } from "../src/ids.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { FakeLoop, attachTurn, createTurn, readBatch, type Turn } from "./fake-loop.ts"
import { workerTools, NATIVE_TOOLS } from "../src/tools.ts"
import { loadSkillIndex, skillTool } from "../src/skills.ts"
import type { MessageStore, Tool } from "../src/ports.ts"
import type { RawBatch, RawRecord } from "../src/types.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async ids => ({ code: "OK", missing_refs: [], records: ids.map(id => ({
    ref: { id }, type: "file", download_state: "NOT_DOWNLOADED", source: "qq",
    account_id: "a", conversation_id: "g", message_id: id, sender_id: "s",
    sent_at: "2026-11-17T20:30:00+08:00", reply_to_message_id: null, content: "附件.csv",
  })) }),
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
const worker = (s: S, workspace = s.workspace, allow = true) =>
  workerTools({ ...s, ticketId: "B", workspace, superdot: s.files.superdot, noteId: "n-017", sessionId: "worker-B",
    authorizeDownload: () => allow, readNoteWithEvidence: async () => ({ code: "REF_NOT_FOUND" }) })
const byName = (tools: Tool[], name: string): Tool => tools.find(t => t.name === name)!
const make = (s: S) => s.tickets.create({ package_id: "pkg-017", ticket_id: "B", title: "标题", description: "简述。", requirement: "要求。" }, "r-017")

// 使用实际宿主生成每轮工具；工具断言如果抛出，被宿主转为重试后仍需让单测失败。
async function exercise(t: TestContext, s: S, router: Turn, work?: Turn, id = "pkg-017") {
  const failures: unknown[] = []
  const checked = (turn: Turn): Turn => async ctx => {
    try { return await turn(ctx) } catch (error) { failures.push(error); throw error }
  }
  const loop = new FakeLoop({ router: [checked(router)], worker: work ? [checked(work)] : [] }, { autoFuse: !work })
  const o = new Orchestrator({ superdot: s.files.superdot, files: s.files, loop, store: s.msg, prompts: { router: "R", worker: "W" } })
  t.after(() => o.stopPackages())
  await o.notify({ id })
  await o.waitForPackageWork()
  if (failures.length) throw failures[0]
  assert.equal(loop.deliveries.length, 2)
  return o
}

const pkg = "pkg-017", tid = newTicketId(pkg)
test("Router 和 Worker 仅暴露各自的业务工具，融合只在 Worker 执行", async t => {
  const s = await setup(t)
  const names = (tools: Tool[]) => tools.map(tool => tool.name).filter(name => name !== "skill").sort()
  await exercise(t, s, async ctx => {
    assert.deepEqual(names(ctx.spec.tools), ["readPackage", "readRawInBatch", "readCandidateTickets", "createTicket", "attachToTicket", "recordNotification", "extendReview"].sort())
    await createTurn(tid)(ctx)
  }, async ({ spec, tool }) => {
    assert.deepEqual(names(spec.tools), ["readPackage", "readRawInBatch", "readNoteWithEvidence", "askDownloadFile", "appendTicketNote", "publishResult", "mergeTickets", "recordNotification", "fusePackages"].sort())
    assert.equal(await s.tickets.ticket(tid), undefined)
    await tool("readPackage", { package_id: pkg })
    assert.equal((await tool("fusePackages", { title: "标题", description: "简述", requirement: "要求" }) as any).code, "OK")
  })
})

test("Router 可从相近候选回查上一条消息包并核对发送人、时间与原文", async t => {
  const s = await setup(t)
  await make(s)
  const raw = chaoxing("old", "实验一报告")
  s.msg = new MessageTools({ ...store, readPackage: async id => ({ code: "OK", records: id === pkg ? [raw] : [], missing_refs: [] }) })
  await exercise(t, s, async ctx => {
    const [candidate] = await readBatch(ctx)
    assert.deepEqual(candidate.latest_package_ref, { id: pkg })
    assert.deepEqual((await ctx.tool("readPackage", { package_id: pkg }) as RawBatch).records, [raw])
    await attachTurn("B")(ctx)
  }, undefined, "next")
})

test("createTicket：先读包查候选，禁止越批和指定工单号；Worker 首需求保存 Router 会话", async t => {
  const s = await setup(t)
  await exercise(t, s, async ({ spec, tool }) => {
    const create = async (package_ids: string[], extra = {}) => (await tool("createTicket", { package_ids, ...extra }) as any).code
    await tool("readPackage", { package_id: pkg })
    assert.equal(await create([pkg]), "INVALID_INPUT")
    await tool("readCandidateTickets", {})
    for (const ids of [[], ["other"], [pkg, pkg]]) assert.equal(await create(ids), "INVALID_INPUT")
    const schema = byName(spec.tools, "createTicket").parameters
    assert.deepEqual(Object.keys(schema.properties as object), ["package_ids"])
    assert.equal(schema.additionalProperties, false)
    assert.equal(await create([pkg]), "OK")
  })
  const ticket = await s.tickets.ticket(tid)
  assert.ok(ticket?.nodes[0].refs.some(r => r.kind === "session" && r.id === routerSessionId(s.files.superdot)))
})

const chaoxing = (id: string, content: string): RawRecord => ({ ref: { id }, type: "text", source: "chaoxing", account_id: "a",
  conversation_id: "c", message_id: id, sender_id: "teacher", sent_at: "2026-12-12T10:00:00+08:00", reply_to_message_id: null, content })

test("学习通正文不全时保留原件引用，Router 和 Worker 可按同一 ID 重读补齐的正文", async t => {
  const s = await setup(t)
  const raw = chaoxing("raw-1", "实验报告\n学习通作业正文暂未读取。")
  const partial: RawBatch = { code: "OK", records: [raw], missing_refs: [], degraded_refs: [raw.ref] }
  const complete: RawBatch = { code: "OK", records: [{ ...raw, content: "实验报告需附原始数据。" }], missing_refs: [] }
  let current = partial
  s.msg = new MessageTools({ ...store, readPackage: async id => id === "pkg-017" ? current : complete,
    readRawInBatch: async ids => { assert.deepEqual(ids, [raw.ref.id]); return current } })
  const query = { raw_ids: [raw.ref.id] }
  const args = { title: "实验报告", description: "提交实验报告", requirement: "提交实验报告" }
  await exercise(t, s, async ctx => {
    assert.deepEqual(await ctx.tool("readPackage", { package_id: pkg }), partial)
    assert.deepEqual(await ctx.tool("readRawInBatch", query), partial)
    current = complete
    assert.deepEqual(await ctx.tool("readRawInBatch", query), complete)
    current = partial
    await createTurn(tid)(ctx)
  }, async ({ tool }) => {
    assert.deepEqual(await tool("readPackage", { package_id: pkg }), partial)
    assert.equal((await tool("fusePackages", { ...args, requirement: raw.content }) as any).code, "INVALID_INPUT")
    assert.equal((await tool("fusePackages", args) as any).code, "OK")
    assert.deepEqual(await tool("readRawInBatch", query), partial)
    current = complete
    assert.deepEqual(await tool("readRawInBatch", query), complete)
  })
  const requirement = (await s.tickets.ticket(tid))!.nodes[0]
  assert.equal(requirement.text, args.requirement)
  assert.ok(requirement.refs.some(ref => ref.kind === "message" && ref.id === raw.ref.id))
})

test("Worker 融合前重读同一包补齐正文，旧占位提示仍不能写入需求", async t => {
  const s = await setup(t)
  const raw = chaoxing("raw-1", "学习通作业正文暂未读取。")
  const full = chaoxing(raw.ref.id, "实验报告需附原始数据。")
  let batch: RawBatch = { code: "OK", records: [raw], missing_refs: [], degraded_refs: [raw.ref] }
  s.msg = new MessageTools({ ...store, readPackage: async () => batch })
  await exercise(t, s, createTurn(tid), async ({ tool }) => {
    const read = () => tool("readPackage", { package_id: pkg })
    assert.deepEqual(await read(), batch)
    batch = { code: "OK", records: [full], missing_refs: [] }
    assert.deepEqual(await read(), batch)
    const fuse = async (requirement: string) => (await tool("fusePackages", { title: "实验报告", description: "提交实验报告", requirement }) as any).code
    assert.equal(await fuse(raw.content), "INVALID_INPUT")
    assert.equal(await fuse(full.content), "OK")
  })
  const requirement = (await s.tickets.ticket(tid))!.nodes[0]
  assert.equal(requirement.text, full.content)
  assert.deepEqual(requirement.refs.filter(ref => ref.kind === "message"), [{ kind: "message", id: raw.ref.id }])
})

test("归入工单时只登记完整的新消息，附件正文不全的原件按引用保留", async t => {
  const s = await setup(t)
  await make(s)
  s.msg = new MessageTools({ ...store, readPackage: async () => ({ code: "OK", missing_refs: [],
    records: [{ ...chaoxing("old", "历史消息"), package_role: "history" }, chaoxing("a", "附件正文暂未读取。"), chaoxing("b", "周五前提交。")],
    degraded_refs: [{ id: "old" }, { id: "a" }] }) })
  await exercise(t, s, attachTurn("B"), undefined, "next")
  const input = (await s.tickets.ticket("B"))!.nodes.find(node => node.kind === "input")!
  assert.equal(input.text, "周五前提交。")
  assert.deepEqual(input.refs, [{ kind: "package", id: "next" }, { kind: "message", id: "a" }])
})

test("appendTicketNote：别单号、自造 ref、缺包引用的 input 回 INVALID_INPUT", async () => {
  const s = await setup()
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const node = (n: object) => ({ ticket_id: "B", node: { node_id: "B/2", kind: "result", text: "x", refs: [], ...n } })
  assert.equal((await append.execute({ ...node({}), ticket_id: "C" }) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await append.execute(node({ refs: [{ kind: "file", path: "a.svg" }] })) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await append.execute(node({ kind: "input", refs: [{ kind: "message", id: "m-1" }] })) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await append.execute(node({ kind: "input", refs: [{ kind: "package", id: "pkg-021" }] })) as { code: string }).code, "INVALID_INPUT")
})

test("appendTicketNote：成果须在 workspace/artifacts", async t => {
  const s = await setup(t)
  await make(s)
  const append = byName(worker(s), "appendTicketNote")
  const result = { ticket_id: "B", node: { node_id: "B/3", kind: "result", text: "v1", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }
  assert.equal((await append.execute(result) as { code: string }).code, "REF_NOT_FOUND")
  await mkdir(join(s.workspace, "artifacts"), { recursive: true })
  await mkdir(join(s.workspace, "artifacts", "drafts"))
  await writeFile(join(s.workspace, "artifacts", "drafts", "v1.svg"), "<svg/>")
  const invalidRef = { ...result.node, refs: [{ kind: "artifact" as const, id: "B/drafts/v1.svg" }] }
  assert.equal((await append.execute({ ...result, node: invalidRef }) as { code: string }).code, "INVALID_INPUT")
  assert.deepEqual(await s.files.appendTicketNode({ ticket_id: "B", workspace: s.workspace,
    node: { ...invalidRef, kind: "result", created_at: "2026-11-17T20:30:01+08:00" } }), { code: "INVALID_INPUT" })
  await writeFile(join(s.workspace, "artifacts", "v1.svg"), "<svg/>")
  assert.deepEqual(await append.execute(result), { code: "OK" })
  const tools = worker(s)
  const deliver = byName(tools, "publishResult")
  const resultArgs = { node_id: "B/4", content: "可查看 v1.svg", receipt: "在工单中查看新版图片。", artifacts: ["v1.svg"] }
  const receipt = { node_id: "B/4", delivery: resultArgs.receipt, content: resultArgs.content,
    files: [{ path: s.files.artifactPath("B/v1.svg") }] }
  assert.deepEqual(await deliver.execute(resultArgs), { code: "OK", ...receipt })
  assert.deepEqual(await deliver.execute(resultArgs), { code: "REPLAYED", ...receipt })
  assert.deepEqual(await byName(tools, "recordNotification").execute({
    notification_id: "duplicate", code: "RESULT_READY", content: "额外通知", node_id: "B/4",
  }), { code: "REPLAYED" })
  assert.equal((await s.tickets.ticket("B"))?.nodes.at(-1)?.text, "可查看 v1.svg")
  assert.deepEqual((await s.notices.list("pending")).map(n => n.content), ["在工单中查看新版图片。"])
  const content = "按有效名单统计。".repeat(10) + "报名人数为 3 人。"
  assert.equal((await deliver.execute({ node_id: "B/5", content }) as { code: string }).code, "INVALID_INPUT")
  assert.deepEqual(await deliver.execute({ node_id: "B/5", content, receipt: "3 人" }), { code: "OK", node_id: "B/5", delivery: "3 人", content })
  const published = (await s.tickets.ticket("B"))?.nodes.at(-1)
  assert.equal(published?.summary, "3 人")
  assert.equal(published?.text, content)
  assert.deepEqual((await s.notices.list("pending")).map(n => n.content), ["3 人"])
  assert.deepEqual(await deliver.execute({ node_id: "B/6", value: 0, receipt: "旧回执" }),
    { code: "OK", node_id: "B/6", delivery: "0" })
  assert.deepEqual((await s.notices.list("pending")).map(n => n.content), ["0"])
  await append.execute({ ticket_id: "B", node: { node_id: "B/need", kind: "blocked", text: "缺少原始数据",
    refs: [{ kind: "package", id: "pkg-017" }] } })
  assert.deepEqual(await append.execute({ ticket_id: "B", node: { node_id: "B/repeated", kind: "blocked", text: "缺少原始数据。", refs: [] } }),
    { code: "REPLAYED", node_id: "B/need" })
  assert.deepEqual((await s.tickets.ticket("B"))?.review.blocked_node_ids, ["B/need"])
  assert.equal((await append.execute({ ticket_id: "B", node: { node_id: "B/ask", kind: "blocked",
    text: "已读背景。".repeat(15) + "你负责哪道题？", refs: [] } }) as { code: string }).code, "INVALID_INPUT")
  assert.equal((await deliver.execute({ node_id: "B/7", content: "待填" }) as { code: string }).code, "CONFLICT")
  await append.execute({ ticket_id: "B", node: { node_id: "B/unblocked", kind: "unblocked",
    text: "已取得数据", refs: [{ kind: "node", id: "B/need" }] } })
  assert.equal((await deliver.execute({ node_id: "B/7", value: 2 }) as { code: string }).code, "OK")
  assert.deepEqual(await deliver.execute({ node_id: "B/8", content: "这一段是工单里可直接取用的稿件。" }),
    { code: "OK", node_id: "B/8", delivery: "在工单中查看《标题》。", content: "这一段是工单里可直接取用的稿件。" })
  assert.deepEqual((await s.notices.list("pending")).map(n => n.content), ["在工单中查看《标题》。"])
})

test("相同下载问题可以分别等待两个不同的 QQ 附件", async t => {
  const s = await setup(t)
  await make(s)
  await s.files.append("B", { kind: "input", node_id: "B/files", text: "收到两个 QQ 附件",
    created_at: "2026-11-17T20:31:00+08:00", refs: ["file-a", "file-b"].map(id => ({ kind: "attachment", id })) })
  const append = byName(worker(s), "appendTicketNote")
  for (const id of ["file-a", "file-b"])
    assert.deepEqual(await append.execute({ ticket_id: "B", node: { node_id: "B/" + id, kind: "blocked",
      text: "请允许下载附件", refs: [{ kind: "attachment", id }] } }), { code: "OK" })
  assert.deepEqual((await s.tickets.ticket("B"))?.review.blocked_node_ids, ["B/file-a", "B/file-b"])
})

test("Worker 重放补充时沿用宿主输入，保留待确认成果", async t => {
  const s = await setup(t)
  await make(s)
  const refs = [{ kind: "operation", id: "supplement-1" }] as const
  await s.files.append("B", { kind: "input", node_id: "B/operation-supplement-1", refs: [...refs],
    text: "用户给出的补充", created_at: "2026-11-17T20:31:00+08:00" })
  const tools = worker(s)
  await byName(tools, "publishResult").execute({ node_id: "B/result", content: "新版成果" })
  const append = byName(tools, "appendTicketNote")
  for (const node_id of ["B/operation-supplement-1", "B/input2"]) {
    assert.deepEqual(await append.execute({ ticket_id: "B", node: {
      node_id, kind: "input", text: "补充摘要", refs,
    } }), { code: "REPLAYED" })
  }
  const ticket = await s.tickets.ticket("B")
  assert.equal(ticket?.review.result_node_id, "B/result")
  assert.equal(ticket?.nodes.filter(n => n.kind === "input").length, 1)
})

const note = {
  note_id: "n-017", ticket_id: "B", session_id: "worker-B", created_at: "2026-11-17T20:34:01+08:00",
  content: "要求来自工单首节点。", evidence_refs: [{ kind: "node", id: "B/1" }, { kind: "package", id: "pkg-017" }],
}
const noteRequest = { ticket_id: "B", node: { node_id: "B/4", kind: "note", text: "已保存。", refs: [{ kind: "note", id: note.note_id }] } } as const

test("存储：按工单引用读正式 Note，重投保留唯一节点和首次时间", async t => {
  const s = await setup(t)
  await make(s)
  const publish = () => s.files.appendTicketNode({ ...noteRequest, workspace: s.workspace,
    node: { ...noteRequest.node, refs: [...noteRequest.node.refs], created_at: note.created_at } })
  const draft = join(s.workspace, "notes", note.note_id + ".json")
  assert.equal((await publish() as { code: string }).code, "REF_NOT_FOUND")
  await mkdir(join(s.workspace, "notes"), { recursive: true })
  await writeFile(draft, JSON.stringify(note))
  const result = { ticket_id: "B", node: { node_id: "B/5", kind: "result", text: "见笔记。", refs: [...noteRequest.node.refs] } }
  const append = byName(worker(s, s.workspace), "appendTicketNote")
  assert.equal((await append.execute(result) as { code: string }).code, "REF_NOT_FOUND")
  assert.deepEqual(await publish(), { code: "OK" })
  assert.deepEqual(await append.execute(result), { code: "OK" })

  const ticket = await s.tickets.ticket("B")
  const saved = ticket?.nodes.find(n => n.kind === "note" && n.node_id === noteRequest.node.node_id)
  assert.ok(saved)
  const ref = saved.refs.find(r => r.kind === "note")
  assert.ok(ref)
  const published = join(s.files.superdot, "memory", "notes", ref.id + ".json")
  assert.deepEqual(JSON.parse(await readFile(published, "utf8")), note)
  assert.deepEqual(await s.files.readCommittedNote({ note_id: ref.id }), { code: "OK", note })

  assert.deepEqual(await publish(), { code: "REPLAYED" })
  await writeFile(draft, JSON.stringify({ ...note, content: "已改写。" }))
  assert.equal((await publish() as { code: string }).code, "CONFLICT")
  await rm(draft)
  assert.deepEqual(await publish(), { code: "REPLAYED" })

  const reopened = new Files(s.files.superdot)
  assert.deepEqual(await reopened.readCommittedNote({ note_id: ref.id }), { code: "OK", note })
  const lines = (await readFile(reopened.ticketPath("B"), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(lines.filter(row => row.node_id === saved.node_id), [saved])
})

test("存储：发布文件后中断，补交节点前读不到正式 Note", async t => {
  const s = await setup(t)
  await make(s)
  const publish = () => s.files.appendTicketNode({ ...noteRequest, workspace: s.workspace,
    node: { ...noteRequest.node, refs: [...noteRequest.node.refs], created_at: note.created_at } })
  const draft = join(s.workspace, "notes", note.note_id + ".json")
  await mkdir(join(s.workspace, "notes"), { recursive: true })
  await writeFile(draft, JSON.stringify(note))
  await mkdir(join(s.files.superdot, "memory", "notes"), { recursive: true })
  await copyFile(draft, s.files.notePath(note.note_id))
  assert.deepEqual(await s.files.readCommittedNote({ note_id: note.note_id }), { code: "REF_NOT_FOUND" })
  assert.deepEqual(await publish(), { code: "OK" })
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

test("askDownloadFile 区分授权下载和仅取缓存", async t => {
  const s = await setup(t)
  await make(s)
  await s.files.append("B", { kind: "input", node_id: "B/attachment", text: "附件",
    refs: [{ kind: "attachment", id: "raw-020" }], created_at: note.created_at })
  assert.deepEqual(await byName(worker(s, "/w", false), "askDownloadFile").execute({ raw_id: "raw-020" }), { code: "AUTHORIZATION_REQUIRED" })
  assert.equal(await byName(worker(s), "askDownloadFile").execute({ raw_id: "raw-020" }), "/dl/raw-020")
  const cached = new MessageTools({
    ...store,
    async readRawInBatch(ids) {
      const batch = await store.readRawInBatch(ids)
      if (batch.code !== "OK") return batch
      return { ...batch, records: batch.records.map(record => record.type === "file"
        ? { ...record, download_state: "DOWNLOADED" as const } : record) }
    },
    async download(id, authorized) {
      assert.equal(authorized, false)
      return "/cache/" + id
    },
  })
  assert.equal(await byName(worker({ ...s, msg: cached }, "/w", false), "askDownloadFile")
    .execute({ raw_id: "raw-020" }), "/cache/raw-020")
  const tools = worker({ ...s, msg: cached })
  assert.deepEqual(await byName(tools, "readPackage").execute({ package_id: "other-ticket" }), { code: "AUTHORIZATION_REQUIRED" })
  assert.deepEqual(await byName(tools, "readRawInBatch").execute({ raw_ids: ["raw-020", "other-file"] }), { code: "AUTHORIZATION_REQUIRED" })
  assert.deepEqual(await byName(tools, "askDownloadFile").execute({ raw_id: "other-file" }), { code: "AUTHORIZATION_REQUIRED" })
})

test("各角色原生工具白名单按最小权限划分", () => {
  assert.deepEqual([...NATIVE_TOOLS.router], ["read"])
  assert.deepEqual([...NATIVE_TOOLS.worker], ["read", "read_image", "glob", "grep", "write", "edit", "bash", "job_output"])
  assert.deepEqual([...NATIVE_TOOLS.dreamer], [])
  assert.deepEqual([...NATIVE_TOOLS.note], [])
})

test("Skill 索引只列名称简述，skill 工具按需读取正文与目录", async t => {
  const s = await setup(t)
  const dir = join(s.files.superdot, "resources", "skills")
  await mkdir(join(dir, "b-skill"), { recursive: true })
  await mkdir(join(dir, "a-skill"), { recursive: true })
  await mkdir(join(dir, "Bad_Name"), { recursive: true })
  await writeFile(join(dir, "b-skill", "SKILL.md"), "---\nname: b-skill\ndescription: 第二个技能\n---\nB 正文内容")
  await writeFile(join(dir, "a-skill", "SKILL.md"), "---\nname: a-skill\ndescription: 第一个技能\n---\nA 正文内容")
  await writeFile(join(dir, "Bad_Name", "SKILL.md"), "---\ndescription: 忽略非法目录\n---\nBAD")

  const index = await loadSkillIndex(s.files.superdot)
  assert.equal(index, "## 本地技能索引\n\n- `a-skill`：第一个技能\n- `b-skill`：第二个技能")
  assert.ok(!index.includes("正文内容"))

  const tool = skillTool(s.files.superdot)
  assert.deepEqual(await tool.execute({ name: "a-skill" }), {
    name: "a-skill",
    provider: "hnu",
    resourceBase: { kind: "directory", path: join(dir, "a-skill") },
    content: "A 正文内容",
  })
  assert.deepEqual(await tool.execute({ name: "missing" }), { code: "REF_NOT_FOUND" })
  assert.deepEqual(await tool.execute({ name: "../a-skill" }), { code: "INVALID_INPUT" })
})
