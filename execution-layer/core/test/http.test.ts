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
import { newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"
import type { MessageStore } from "../src/ports.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
  download: async r => `/dl/${r}`,
}
let tick = 0
const setup = async (t: TestContext) => {
  tick = 0
  const root = await mkdtemp(join(tmpdir(), "hnu-"))
  const dot = join(root, "superdot")
  await mkdir(dot)
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const create: Turn = async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    await tool("createTicket", { package_id: binding.package_id, ticket_id: tid, title: "标题", description: "简述。", requirement: "要求。" })
  }
  const loop = new FakeLoop({ [routerSessionId(pkg)]: [create], [workerSessionId(tid)]: [async () => {}, async () => {}] })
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

test("工作台保存自动整理条件，错误阈值不会覆盖已保存的设置", async t => {
  const { http } = await setup(t)
  const policy = { review_strategy: "either", review_count: 3, review_days: 2, habits: "先列结论" }
  const ok = { status: 200, body: { code: "OK", policy } }
  assert.deepEqual(await call(http, "POST", "/memory/settings", policy), ok)
  assert.equal((await call(http, "POST", "/memory/settings", { ...policy, review_count: 0 })).status, 400)
  assert.deepEqual(await call(http, "GET", "/memory/settings"), ok)
})
