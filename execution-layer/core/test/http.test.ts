import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Http, route } from "../src/http.ts"
import { serveExecutionApi } from "../src/dsh/web-api.ts"
import { key, newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"
import type { MessageStore } from "../src/ports.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
  download: async r => `/dl/${r}`,
}
let tick = 0
const setup = async (t: TestContext, followup: Turn = async () => {}) => {
  tick = 0
  const root = await mkdtemp(join(tmpdir(), "hnu-"))
  const dot = join(root, "superdot")
  await mkdir(dot)
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const create: Turn = async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    await tool("createTicket", { package_id: binding.package_id, ticket_id: tid, title: "标题", description: "简述。", requirement: "要求。" })
  }
  const loop = new FakeLoop({ [routerSessionId(pkg)]: [create], [workerSessionId(tid)]: [async () => {}, followup] })
  const files = new Files(dot)
  const o = new Orchestrator({ superdot: dot, files, loop, store: new MessageTools(store), prompts: { router: "R", worker: "W" }, clock: () => `2026-11-17T20:30:${String(tick++).padStart(2, "0")}+08:00` })
  t.after(async () => {
    await o.stopPackages()
    await o.stopConfirmedNotes()
    await rm(root, { recursive: true, force: true })
  })
  return { o, files, http: new Http(o), pkg, tid }
}
const call = (http: Http, method: string, path: string, body: unknown = {}, query: Record<string, string> = {}) =>
  route(http, method, path.split("/").filter(Boolean), query, () => body)!

test("记忆设置默认值、按数量保存、无效输入和重启回读", async t => {
  const { files, http } = await setup(t)
  assert.deepEqual(await call(http, "GET", "/memory/abilities"), { status: 200, body: { code: "OK", items: [] } })
  const read = await call(http, "GET", "/memory/settings")
  assert.equal(read?.status, 200)
  const policy = { ...read.body.policy, note_delay_minutes: 1, review_strategy: "count", review_count: 2, habits: "既有偏好" }
  assert.deepEqual(await call(http, "POST", "/memory/settings", policy), { status: 200, body: { code: "OK", policy } })
  assert.equal((await call(http, "POST", "/memory/settings", { ...policy, review_count: 0 })).status, 400)
  const restarted = new Http(new Orchestrator({ superdot: files.superdot, files: new Files(files.superdot),
    loop: new FakeLoop({}), store: new MessageTools(store) }))
  assert.deepEqual(await call(restarted, "GET", "/memory/settings"), { status: 200, body: { code: "OK", policy } })
})

test("Dreamer 挂起批次的笔记不计入新批次的数量和等待时间", async t => {
  const { o, files } = await setup(t)
  t.after(() => o.stopMemory())
  const settings = o.memorySettings
  await settings.save({ ...await settings.read(), review_strategy: "either", review_count: 2 })
  await files.putRecord("memory-review", "held", { state: "failed", note_ids: ["old"] })
  const note = (id: string, date: string) => ({ note_id: id, ticket_id: id, node_id: `${id}/note`, committed_at: `${date}T20:30:00+08:00` })
  const old = note("old", "2026-11-01"), first = note("first", "2026-11-17"), second = note("second", "2026-11-17")
  assert.deepEqual(await settings.selectNotes([old]), [])
  assert.deepEqual(await settings.selectNotes([old, first]), [])
  assert.deepEqual(await settings.selectNotes([old, first, second]), [first, second])
})

test("确认延迟在重启后生效，Dreamer 按正式 Note 的数量和等待时间开批", async t => {
  const root = await mkdtemp(join(tmpdir(), "hnu-memory-settings-"))
  const files = new Files(join(root, "superdot"))
  const hosts: Orchestrator[] = []
  t.after(async () => {
    for (const o of hosts) {
      await o.stopConfirmedNotes()
      await o.stopMemory()
    }
    await rm(root, { recursive: true, force: true })
  })
  let now = Date.parse("2026-11-17T20:30:00+08:00")
  const batches: string[][] = []
  const start = async () => {
    const writeNote: Turn = async ({ tool }) => { await tool("publishConfirmedNote", { content: "保留用户偏好。" }) }
    const loop = new FakeLoop({ note: [writeNote, async ({ tool }) => { await tool("publishConfirmedNote", { content: "" }) }, writeNote, writeNote] })
    const o = new Orchestrator({ superdot: files.superdot, files, loop, store: new MessageTools(store), clock: () => new Date(now).toISOString() })
    hosts.push(o)
    await o.memory.start(async (notification_id, ids) => {
      batches.push([...ids])
      await o.memory.finishMemoryReview({ notification_id, edits: [] })
    })
    return { o, http: new Http(o) }
  }
  const prepare = async (o: Orchestrator, ticket_id: string) => {
    await o.tickets.create({ ticket_id, package_id: ticket_id, title: ticket_id, description: "简述", requirement: "要求" }, "router")
    const node_id = ticket_id + "/result"
    await files.append(ticket_id, { node_id, kind: "result", text: "成果", refs: [], created_at: new Date(now).toISOString() })
    return { operation: "confirm", operation_id: "confirm-" + ticket_id, ticket_id, node_id }
  }
  const first = await start()
  const policy = { note_delay_minutes: 1, review_strategy: "count", review_days: 7, review_count: 2, habits: "" }
  assert.equal((await call(first.http, "POST", "/memory/settings", policy)).status, 200)
  const confirm = await prepare(first.o, "A")
  await call(first.http, "GET", "/tickets/A")
  const feedback = { ...await prepare(first.o, "Redo"), operation: "feedback", operation_id: "redo", text: "请修改" }
  assert.equal((await call(first.http, "POST", "/tickets/actions", feedback)).status, 202)
  await first.o.waitForPackageWork()
  assert.deepEqual(await files.recordIds("confirmed-note"), [])
  assert.equal((await call(first.http, "POST", "/tickets/actions", confirm)).status, 200)
  await first.o.waitForConfirmedNotes()
  assert.deepEqual((await first.o.getTicket("A"))?.note_refs, [])
  assert.equal((await call(first.http, "POST", "/memory/settings", { ...policy, note_delay_minutes: 60 })).status, 200)
  await first.o.stopConfirmedNotes()
  await first.o.stopMemory()

  // 旧邀请还没有固定清单，不能让第一条正式 Note 提前开批。
  await files.putRecord("memory-review", "old", { notification_id: "old", occurred_at: new Date(now).toISOString(),
    state: "pending", note_ids: [], result: null, remind_after: null })
  now += 60_000
  const next = await start()
  await next.o.resumeConfirmedNotes()
  await next.o.waitForConfirmedNotes()
  const [firstNote] = (await next.o.getTicket("A"))!.note_refs
  assert.ok(firstNote)
  assert.equal((await call(next.http, "POST", "/tickets/actions", confirm)).body.code, "REPLAYED")
  assert.deepEqual(batches, [])
  assert.equal((await call(next.http, "POST", "/memory/settings", { ...policy, note_delay_minutes: 0 })).status, 200)
  for (const id of ["Empty", "B"]) {
    assert.equal((await call(next.http, "POST", "/tickets/actions", await prepare(next.o, id))).status, 200)
    await next.o.waitForConfirmedNotes()
    if (id === "Empty") assert.deepEqual(batches, [])
  }
  const [secondNote] = (await next.o.getTicket("B"))!.note_refs
  assert.deepEqual(batches, [[firstNote.id, secondNote.id]])
  assert.equal((await call(next.http, "POST", "/memory/settings", {
    ...policy, note_delay_minutes: 0, review_strategy: "time", review_days: 1,
  })).status, 200)
  assert.equal((await call(next.http, "POST", "/tickets/actions", await prepare(next.o, "C"))).status, 200)
  await next.o.waitForConfirmedNotes()
  assert.equal(batches.length, 1)
  now += 86_400_000
  await next.o.memory.check()
  const [thirdNote] = (await next.o.getTicket("C"))!.note_refs
  assert.deepEqual(batches, [[firstNote.id, secondNote.id], [thirdNote.id]])
})

test("工作台保存和回读完整的顶层 Markdown，过期草稿返回 409", async t => {
  const { http } = await setup(t)
  const markdown = "  # 工作偏好\r\n\r\n" + "保留原文。\r\n".repeat(1500) + "\r\n末段  \r\n"
  assert.ok(Buffer.byteLength(markdown) > 15 * 1024)
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown: "", exceptions: [] } })
  const draft = { expected_markdown: "", markdown }
  assert.deepEqual(await call(http, "POST", "/memory", draft), { status: 200, body: { code: "OK", markdown } })
  assert.deepEqual(await call(http, "POST", "/memory", draft), { status: 200, body: { code: "REPLAYED", markdown } })
  assert.deepEqual(await call(http, "POST", "/memory", { expected_markdown: "", markdown: "另一份草稿" }), {
    status: 409, body: { code: "CONFLICT" },
  })
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown, exceptions: [] } })
})

test("清空顶层记忆后，工作台读到空正文，保留旧文件", async t => {
  const { http, files } = await setup(t)
  const legacy = join(files.superdot, "MEMORY.md")
  await writeFile(legacy, "旧偏好\n")
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown: "旧偏好\n", exceptions: [] } })
  assert.deepEqual(await call(http, "POST", "/memory", { expected_markdown: "旧偏好\n", markdown: "" }), {
    status: 200, body: { code: "OK", markdown: "" },
  })
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown: "", exceptions: [] } })
  assert.equal(await readFile(join(files.superdot, "memory", "MEMORY.md"), "utf8"), "")
  assert.equal(await readFile(legacy, "utf8"), "旧偏好\n")
})

test("同一基线并发保存不同草稿，只发布一份", async t => {
  const { http } = await setup(t)
  const responses = await Promise.all(["草稿一", "草稿二"].map(markdown =>
    call(http, "POST", "/memory", { expected_markdown: "", markdown })))
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409])
  const markdown = responses[0].status === 200 ? "草稿一" : "草稿二"
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown, exceptions: [] } })
  assert.deepEqual(await call(http, "POST", "/memory", { markdown: "缺少编辑基线" }), {
    status: 400, body: { code: "INVALID_INPUT" },
  })
})

test("notify 200 OK，重投 200 REPLAYED", async t => {
  const { http, pkg } = await setup(t)
  assert.deepEqual(await call(http, "POST", "/router/notify", { package_ref: { id: pkg } }), { status: 200, body: { code: "OK", package_ref: { id: pkg } } })
  assert.equal((await call(http, "POST", "/router/notify", { package_ref: { id: pkg } })).body.code, "REPLAYED")
})

test("notify 缺字段 400", async t => {
  const { http } = await setup(t)
  assert.equal((await call(http, "POST", "/router/notify", {})).status, 400)
})

test("批量查看已归入、忽略、失败和待判消息包", async t => {
  const { http, o, pkg, files } = await setup(t)
  await o.notify({ id: pkg })
  await files.putRecord("package-ignored", "ignore", { ignored: true })
  await o.waitForPackageWork()
  await files.putRecord("worker-package", "stalled", { input: { package_ref: { id: "qq-supplement" } } })
  await files.putRecord("worker-package-paused", "stalled", { paused: true })
  assert.deepEqual((await http.packageStatus({ ids: ["qq-supplement"] })).body.states, { "qq-supplement": "failed" })
  await files.putRecord("takeover-paused", "failed", { paused: true })
  await files.putRecord("takeover", "receipt-1", { package_id: "qq-recheck" })
  await files.putRecord("takeover-paused", "receipt-1", { paused: true })
  assert.deepEqual(await call(http, "POST", "/router/package-status", { ids: [pkg, "ignore", "failed", "unknown"] }), {
    status: 200, body: { code: "OK", states: { [pkg]: "linked", ignore: "ignored", failed: "failed", unknown: "pending" } },
  })
  assert.equal((await call(http, "POST", "/router/package-status", { ids: [" "] })).status, 400)
  assert.deepEqual((await call(http, "POST", "/router/package-status", { ids: ["qq-recheck"] })).body.states,
    { "qq-recheck": "failed" })
  await files.putRecord("takeover-paused", "receipt-1", { paused: false })
  assert.deepEqual((await call(http, "POST", "/router/package-status", { ids: ["qq-recheck"] })).body.states,
    { "qq-recheck": "pending" })
  await files.putRecord("takeover-paused", "receipt-1", { paused: true })
  await files.putRecord("package-ignored", "qq-recheck", { ignored: true })
  assert.deepEqual((await call(http, "POST", "/router/package-status", { ids: ["qq-recheck"] })).body.states,
    { "qq-recheck": "ignored" })
})

test("actions supplement 首次 202，重投 200 REPLAYED，异内容 409", async t => {
  const { http, o, pkg, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const first = await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "补充。" })
  assert.equal(first.status, 202)
  assert.equal(first.body.code, "ACCEPTED")
  assert.equal((await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "补充。" })).status, 200)
  assert.equal((await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "改了。" })).status, 409)
})

test("actions confirm 走同一入口，返回 200 与新 node_id", async t => {
  const { http, o, files, pkg, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await files.append(tid, { node_id: tid + "/result", kind: "result", text: "成果", refs: [], created_at: new Date().toISOString() })
  const r = await call(http, "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-9", ticket_id: tid, node_id: `${tid}/result` })
  assert.equal(r.status, 200)
  assert.equal(r.body.code, "OK")
  assert.equal(r.body.node_id, `${tid}/operation-u-9`)
})

test("GET 单工单 / 列表 / 未知工单 404", async t => {
  const { http, o, pkg, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const one = await call(http, "GET", `/tickets/${tid}`)
  assert.equal(one.status, 200)
  assert.equal(one.body.ticket.ticket_id, tid)
  assert.equal((await call(http, "GET", "/tickets")).body.items.length, 1)
  assert.equal((await call(http, "GET", "/tickets/none")).status, 404)
})

test("工单和通知可分页，状态过滤在分页之前，默认仍返回全文", async t => {
  const { http, files, o } = await setup(t)
  const created_at = "2026-12-08T12:00:00Z"
  for (const id of ["A", "B", "C"]) {
    await files.create({ ticket_id: id, title: id, description: { text: id }, created_at },
      { node_id: id + "/1", kind: "requirement", text: "正文" + id, refs: [], created_at })
    await o.notices.record({ notification_id: id, origin: "worker", code: "ERROR", content: id, occurred_at: created_at })
  }
  await http.handle("A", {})
  const page = { limit: "1", offset: "1" }
  const tickets = await call(http, "GET", "/tickets", {}, page)
  assert.deepEqual(tickets.body.items.map(({ ticket }) => ticket.ticket_id), ["B"])
  assert.equal(tickets.body.next_offset, 2)
  const pending = await call(http, "GET", "/notifications", {}, { ...page, state: "pending" })
  assert.deepEqual(pending.body.items.map(notice => notice.id), ["C"])
  assert.equal(pending.body.next_offset, null)
  assert.equal((await http.tickets()).body.items[2].ticket.nodes[0].text, "正文C")
  assert.equal((await call(http, "GET", "/tickets", {}, { limit: "0" })).status, 400)
})

test("列表隔离坏工单及坏评审，旧工单末尾缺换行时仍可追加", async t => {
  const { http, o, pkg, files, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await writeFile(files.ticketPath("bad-ticket"), "{")
  const valid = await readFile(files.ticketPath(tid), "utf8")
  const [header, first] = valid.trimEnd().split("\n").map(line => JSON.parse(line))
  await writeFile(files.ticketPath("bad-summary"), [JSON.stringify({ ...header, ticket_id: "bad-summary" }),
    JSON.stringify({ ...first, node_id: "bad-summary/1", summary: {} })].join("\n"))
  const { text: _text, ...brokenNode } = first
  await writeFile(files.ticketPath("bad-node"), [
    JSON.stringify({ ...header, ticket_id: "bad-node" }),
    JSON.stringify({ ...brokenNode, node_id: "bad-node/1" }),
  ].join("\n"))
  await writeFile(files.ticketPath(tid), valid.trimEnd())
  await o.notices.record({ notification_id: "bad-review", origin: "Dreamer", code: "MEMORY_REVIEW",
    content: "记忆整理", occurred_at: "2026-11-17T20:30:00+08:00" })
  await files.putRecord("memory-review", "bad-review", {})
  await writeFile(join(files.superdot, "host", "memory-review", "bad-review.json"), "{")
  await writeFile(join(files.superdot, "host", "notice", "bad-shape.json"), "null")
  await files.putRecord("notice", "bad-options", { id: "bad-options", origin: "worker", code: "INPUT_NEEDED",
    occurred_at: "2026-11-17T20:30:00+08:00", state: "pending", content: "坏通知", options: [{}] })
  await files.append(tid, { node_id: tid + "/res", kind: "result", text: "成果", refs: [], created_at: "2026-11-17T20:30:00+08:00" })
  await files.putRecord("result-read", key(tid, tid + "/res"), {})
  await writeFile(join(files.superdot, "host", "result-read", encodeURIComponent(key(tid, tid + "/res")) + ".json"), "{")
  const before = await http.notifications("pending")
  assert.deepEqual(before.body.items.map(item => item.code).sort(), ["MEMORY_REVIEW", "RESULT_READY"])
  assert.equal(before.body.items.find(item => item.code === "RESULT_READY").read, false)
  const action = await http.actions({ operation: "supplement", operation_id: "extra", ticket_id: tid, text: "补充材料" })
  assert.equal(action.status, 202)
  await o.waitForPackageWork()
  assert.deepEqual((await http.tickets()).body.items.map(({ ticket }) => ticket.ticket_id), [tid])
  assert.equal((await http.ticket("bad-ticket")).status, 503)
  assert.equal((await http.notifications()).status, 200)
  assert.match(await readFile(files.ticketPath(tid), "utf8"), /\n\{[^\n]+"补充材料"/)
})

test("通知列表按 state 过滤，handle 投递回执", async t => {
  const { http, o, pkg, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await o.notices.record({ notification_id: "n-1", origin: "worker", code: "RESULT_READY", content: "好了。", occurred_at: "2026-11-17T20:34:00+08:00", ticket_id: tid })
  assert.equal((await call(http, "GET", "/notifications", {}, { state: "pending" })).body.items.length, 1)
  const h = await call(http, "POST", "/notifications/n-1/handle", {})
  assert.deepEqual(h, { status: 200, body: { code: "OK", id: "n-1", state: "handled" } })
  assert.equal((await call(http, "GET", "/notifications", {}, { state: "pending" })).body.items.length, 0)
})

test("通知答复落盘后先返回 202，Worker 未完成时同答复可重投", { timeout: 3000 }, async t => {
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const { http, o, pkg, tid, files } = await setup(t, async () => {
    entered.resolve()
    await release.promise
  })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const node_id = tid + "/blocked"
  const occurred_at = "2026-11-17T20:34:00+08:00"
  await files.append(tid, { node_id, kind: "blocked", text: "请确认交件日期。", refs: [], created_at: occurred_at })
  await o.notices.record({ notification_id: "n-answer", origin: "worker", code: "INPUT_NEEDED",
    content: "请确认交件日期。", occurred_at, ticket_id: tid, node_id })
  const reply = async (answer: string) => call(http, "POST", "/notifications/n-answer/handle", { answer })
  const receipt = reply("下周三")
  await entered.promise
  assert.equal((await receipt).status, 202)
  assert.ok(await files.getRecord("worker-reply", "n-answer"))
  assert.equal((await reply("下周三")).body.code, "REPLAYED")
  assert.equal((await reply("下周五")).status, 409)
  release.resolve()
})

test("未知路由返回 undefined", async t => {
  const { http } = await setup(t)
  assert.equal(route(http, "DELETE", ["tickets", "x"], {}, () => ({})), undefined)
})

test("失败的补充和确认操作重复提交仍返回 404", async t => {
  const { http } = await setup(t)
  for (const operation of ["supplement", "confirm"]) {
    const body = { operation, operation_id: operation, ticket_id: "missing",
      ...(operation === "confirm" ? { node_id: "missing/1" } : { text: "补充" }) }
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await call(http, "POST", "/tickets/actions", body)).status, 404)
  }
})

test("并发确认保留每个节点，同一操作只确认一次", async t => {
  const { http, o, files, pkg, tid } = await setup(t)
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await files.append(tid, { node_id: tid + "/result", kind: "result", text: "成果", refs: [], created_at: new Date().toISOString() })
  const ids = ["a", "b", "a", "c"]
  const replies = await Promise.all(ids.map(operation_id => call(http, "POST", "/tickets/actions", {
    operation: "confirm", operation_id, ticket_id: tid, node_id: tid + "/result",
  })))
  assert.equal(replies.filter(r => r.body.code === "OK").length, 1)
  assert.ok(replies.every(r => ["OK", "REPLAYED", "CONFLICT"].includes(r.body.code)))
  const nodes = (await o.getTicket(tid)).nodes.filter(n => n.kind === "confirm")
  assert.equal(nodes.length, 1)
})

test("HTTP 严格校验操作、引用及通知参数，并区分磁盘错误", async t => {
  const { http, files, tid } = await setup(t)
  const supplement = { operation: "supplement", operation_id: "validate", ticket_id: tid }
  const invalid = { status: 400, body: { code: "INVALID_INPUT" } }
  for (const fields of [
    {}, { text: "  " }, { text: "补充", attachment_refs: [] },
    { attachment_refs: [{ id: "raw", filename: "多余" }] }, { text: "补充", extra: true },
  ]) {
    assert.deepEqual(await call(http, "POST", "/tickets/actions", { ...supplement, ...fields }), invalid)
  }
  assert.deepEqual(await call(http, "POST", "/router/notify", { package_ref: { id: "pkg", extra: 1 } }), invalid)
  assert.deepEqual(await call(http, "POST", "/notifications/n-1/handle", { extra: 1 }), invalid)
  assert.deepEqual(await call(http, "GET", "/notifications", {}, { state: "done" }), invalid)
  assert.deepEqual(await call(http, "POST", "/memory", { expected_markdown: "", markdown: "", extra: 1 }), invalid)

  await writeFile(join(files.superdot, "tickets"), "此路径应为目录")
  assert.deepEqual(await call(http, "GET", "/tickets/" + tid), { status: 503, body: { code: "STORE_UNAVAILABLE" } })
})

test("直连执行接口验证令牌、来源、解码及流式请求上限", async t => {
  const { http } = await setup(t)
  const server = createServer(serveExecutionApi(http, "fixture"))
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  const auth = { authorization: "Bearer fixture" }
  const notify = "/api/router/notify"
  const request = async (path: string, init?: RequestInit) => {
    const reply = await fetch(base + path, init)
    return [reply.status, (await reply.json()).code]
  }
  for (const headers of [{}, { authorization: "Bearer unknown" }]) {
    assert.deepEqual(await request("/api/tickets", { headers }), [403, "AUTHORIZATION_REQUIRED"])
  }
  assert.deepEqual(await request("/api/tickets", { headers: auth }), [200, "OK"])
  assert.deepEqual(await request(notify, { method: "POST", headers: { ...auth, origin: "https://elsewhere.example" } }),
    [403, "AUTHORIZATION_REQUIRED"])
  assert.deepEqual(await request(notify, { method: "POST", headers: { ...auth, origin: base }, body: "{" }),
    [400, "INVALID_INPUT"])
  assert.deepEqual(await request("/api/tickets/%ZZ", { headers: auth }), [400, "INVALID_INPUT"])
  assert.deepEqual(await request("/api/notifications?state=pending&state=handled", { headers: auth }), [400, "INVALID_INPUT"])
  const payload = JSON.stringify({ package_ref: { id: "x".repeat(2 * 1024 * 1024) } })
  assert.deepEqual(await request(notify, { method: "POST", headers: auth, body: payload }), [413, "INVALID_INPUT"])
  const chunks = (async function* () {
    yield payload.slice(0, 1024 * 1024)
    yield payload.slice(1024 * 1024)
  })()
  assert.deepEqual(await request(notify, { method: "POST", headers: auth, body: chunks, duplex: "half" } as RequestInit),
    [413, "INVALID_INPUT"])
})
