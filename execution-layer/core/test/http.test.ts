import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { MessageTools } from "../src/message-tools.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
import type { MemoryEntry, VerifiedMemoryEdit } from "../src/memory-types.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Http, route } from "../src/http.ts"
import { deliveryRequestId, newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"
import type { MessageStore } from "../src/ports.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
  download: async r => `/dl/${r}`,
}
let tick = 0
const setup = async (otherTurns: Record<string, Turn[]> = {}) => {
  tick = 0
  const dot = await mkdtemp(join(tmpdir(), "hnu-"))
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const create: Turn = async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    await tool("createTicket", { package_id: binding.package_id, ticket_id: tid, title: "标题", description: "简述。", requirement: "要求。" })
  }
  const loop = new FakeLoop({ [routerSessionId(pkg)]: [create], [workerSessionId(tid)]: [async () => {}, async () => {}], ...otherTurns })
  const files = new Files(dot)
  const o = new Orchestrator({ superdot: dot, files, loop, store: new MessageTools(store), prompts: { router: "R", worker: "W" }, clock: () => `2026-11-17T20:30:${String(tick++).padStart(2, "0")}+08:00` })
  return { o, files, http: new Http(o), pkg, tid }
}
const call = (http: Http, method: string, path: string, body: unknown = {}, query: Record<string, string> = {}) =>
  route(http, method, path.split("/").filter(Boolean), query, () => body)!

test("工作台保存和回读完整的顶层 Markdown，过期草稿返回 409", async () => {
  const { http } = await setup()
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

test("清空顶层记忆后，工作台读到空正文，保留旧文件", async () => {
  const { http, files } = await setup()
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

test("同一基线并发保存不同草稿，只发布一份", async () => {
  const { http } = await setup()
  const responses = await Promise.all(["草稿一", "草稿二"].map(markdown =>
    call(http, "POST", "/memory", { expected_markdown: "", markdown })))
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409])
  const markdown = responses[0].status === 200 ? "草稿一" : "草稿二"
  assert.deepEqual(await call(http, "GET", "/memory"), { status: 200, body: { code: "OK", markdown, exceptions: [] } })
  assert.deepEqual(await call(http, "POST", "/memory", { markdown: "缺少编辑基线" }), {
    status: 400, body: { code: "INVALID_INPUT" },
  })
})

test("按条目保存人工纠正，保留来源并拒绝过期草稿", async t => {
  const { http, files } = await setup()
  t.after(() => rm(files.superdot, { recursive: true, force: true }))
  const evidence = { note_id: "n-slides", kind: "message" as const, id: "raw-slides" }
  const sources = [{ ...evidence, text: "今后课堂汇报用短句。", occurred_at: "2026-11-04T09:00:00+08:00" }]
  const wording: VerifiedMemoryEdit = { scope: "ability", ability_id: "slides", ability_title: "课堂汇报",
    entry_id: "wording", expected_text: null, text: "课堂汇报用短句。",
    note_ids: [evidence.note_id], evidence: [evidence], sources }
  const layout = { ...wording, entry_id: "layout", text: "每页保留小标题。" }
  const published = new MemoryEntries(files)
  assert.deepEqual(await published.applyReview("review-slides", [wording, layout]), { code: "OK", changed_entries: 2 })

  const path = "/memory/abilities/slides/entries/wording"
  const draft = { expected_text: wording.text, text: "课堂汇报用短句。\n术语保留全称。" }
  const { expected_text: _expected, evidence: _evidence, ...entry } = wording
  const corrected = { ...entry, text: draft.text, corrected_by_user: true, active: true }
  const saved = await Promise.all([
    call(http, "POST", path, draft),
    call(http, "POST", path, { ...draft, text: "另一位编辑者的草稿。" }),
  ])
  assert.deepEqual(saved, [
    { status: 200, body: { code: "OK", entry: corrected } },
    { status: 409, body: { code: "CONFLICT" } },
  ])
  assert.deepEqual(await call(http, "POST", path, draft), { status: 200, body: { code: "REPLAYED", entry: corrected } })
  assert.deepEqual(await call(http, "POST", path, { ...draft, text: " \n " }), { status: 400, body: { code: "INVALID_INPUT" } })
  assert.deepEqual(await call(http, "POST", "/memory/abilities/slides/entries/missing", draft), {
    status: 404, body: { code: "REF_NOT_FOUND" },
  })
  const other = { ...entry, entry_id: layout.entry_id, text: layout.text, corrected_by_user: false, active: true }
  assert.deepEqual(await call(http, "GET", "/memory/abilities/slides"), { status: 200, body: {
    code: "OK", ability_id: "slides", title: "课堂汇报", entries: [other, corrected],
  } })
  assert.match(await new Files(files.superdot).readMemoryAbility("slides"), /术语保留全称。\n  - 来源 \[n-slides\]/)
})

test("工作台按原 ID 启停两种范围的例外，重投旧操作返回当前状态", async t => {
  const { http, files } = await setup()
  t.after(() => rm(files.superdot, { recursive: true, force: true }))
  const evidence = { note_id: "n-slides", kind: "message" as const, id: "raw-slides" }
  const conclusion = {
    entry_id: "closing", expected_text: null, text: "末页列出待确认事项",
    note_ids: [evidence.note_id], evidence: [evidence],
    sources: [{ ...evidence, text: "汇报末页列出待确认事项，只有毕业答辩末页写致谢。", occurred_at: "2026-11-04T09:00:00+08:00" }],
  }
  const publication = new MemoryEntries(files)
  const initial: VerifiedMemoryEdit[] = []
  for (const rule of [
    { scope: "global", entry_id: "closing" },
    { scope: "ability", ability_id: "slides", entry_id: "closing" },
  ] as const) {
    initial.push({ ...conclusion, ...rule, ...(rule.scope === "ability" ? { ability_title: "汇报" } : {}) })
    initial.push({ ...conclusion, ...rule, entry_id: "defense", text: "末页写致谢",
      exception: { applies_when: "毕业答辩", rule } })
  }
  assert.deepEqual(await publication.applyReview("review-exceptions", initial), { code: "OK", changed_entries: 4 })

  for (const scope of ["global", "ability"] as const) {
    const path = scope === "global" ? "/memory" : "/memory/abilities/slides"
    const post = (body: Record<string, unknown>, entryId = "defense") => scope === "global"
      ? call(http, "POST", path, { ...body, entry_id: entryId })
      : call(http, "POST", `${path}/entries/${entryId}`, body)
    const read = async () => {
      const result = await call(http, "GET", path)
      assert.equal(result.status, 200)
      const entries = scope === "global"
        ? (result.body as { exceptions: MemoryEntry[] }).exceptions
        : (result.body as { entries: MemoryEntry[] }).entries
      const exception = entries.find(entry => entry.entry_id === "defense")
      assert.ok(exception)
      assert.equal(exception.scope, scope)
      return exception
    }
    const original = await read()
    assert.equal(original.active, true)
    const remove = { action: "deactivate", operation_id: `deactivate-${scope}`, expected_text: original.text }
    assert.deepEqual(await post({ ...remove, operation_id: `invalid-${scope}`, action: "remove" }), { status: 400, body: { code: "INVALID_INPUT" } })
    assert.deepEqual(await post({ ...remove, operation_id: "" }), { status: 400, body: { code: "INVALID_INPUT" } })
    assert.deepEqual(await post({ ...remove, operation_id: `stale-${scope}`, expected_text: "旧正文" }), { status: 409, body: { code: "CONFLICT" } })
    assert.deepEqual(await post({ ...remove, operation_id: `missing-${scope}` }, "missing"), { status: 404, body: { code: "REF_NOT_FOUND" } })
    assert.deepEqual(await post({ ...remove, operation_id: `general-${scope}`, expected_text: conclusion.text }, "closing"),
      { status: 400, body: { code: "INVALID_INPUT" } })
    if (scope === "ability") {
      assert.deepEqual(await post({ ...remove, operation_id: "deactivate-global" }), { status: 409, body: { code: "CONFLICT" } })
    }
    const removed = await post(remove)
    assert.equal(removed.status, 200)
    const inactive = await read()
    assert.deepEqual(removed.body, { code: "OK", entry: inactive })
    assert.equal(inactive.active, false)
    assert.equal(inactive.corrected_by_user, true)
    assert.equal(inactive.text, original.text)
    assert.deepEqual(inactive.exception, original.exception)
    if (scope === "global") {
      const { body } = await call(http, "GET", "/memory/entries")
      const listing = body as { items: MemoryEntry[]; inactive_exceptions: MemoryEntry[] }
      assert.deepEqual(listing.items.map(entry => entry.entry_id), ["closing"])
      assert.deepEqual(listing.inactive_exceptions, [inactive])
      const top = (await call(http, "GET", "/memory")).body as { markdown: string; exceptions: MemoryEntry[] }
      assert.match(top.markdown, /末页列出待确认事项/)
      assert.doesNotMatch(top.markdown, /末页写致谢|毕业答辩/)
      assert.deepEqual(top.exceptions, [inactive])
    }
    const restore = { ...remove, action: "reactivate", operation_id: `reactivate-${scope}` }
    assert.equal((await post(restore)).status, 200)
    const restored = await read()
    assert.equal(restored.active, true)
    assert.equal(restored.corrected_by_user, true)
    assert.deepEqual(restored.note_ids, original.note_ids)
    assert.deepEqual(restored.sources, original.sources)
    assert.deepEqual(restored.user_operations?.map(({ operation_id }) => operation_id), [remove.operation_id, restore.operation_id])
    assert.deepEqual(await post(remove), { status: 200, body: { code: "REPLAYED", entry: restored } })
    assert.deepEqual(await post({ ...remove, action: "reactivate" }), { status: 409, body: { code: "CONFLICT" } })
  }
})

test("notify 200 OK，重投 200 REPLAYED", async () => {
  const { http, pkg } = await setup()
  assert.deepEqual(await call(http, "POST", "/router/notify", { package_ref: { id: pkg } }), { status: 200, body: { code: "OK", package_ref: { id: pkg } } })
  assert.equal((await call(http, "POST", "/router/notify", { package_ref: { id: pkg } })).body.code, "REPLAYED")
})

test("收件箱能区分已关联工单、已忽略和处理失败", async () => {
  const { http, files, o, pkg } = await setup({
    [routerSessionId("retrying-package")]: [async () => { throw new Error("temporary outage") }],
  })
  try {
    const ignored = "ignored-package"
    await files.putRecord("package-done", ignored, { package_id: ignored })
    await files.putRecord("router-attempt-package", ignored, { n: 2 })
    const request = deliveryRequestId(routerSessionId(ignored), "package", ignored)
    await files.putRecord("router-decision", request + "-2", { ignore: true })
    await o.notify({ id: pkg })
    await o.waitForPackageWork()
    await o.notify({ id: "retrying-package" })
    await o.waitForPackageWork()
    const reply = await call(http, "POST", "/router/package-status", { ids: [pkg, ignored, "retrying-package", "unknown"] })
    assert.deepEqual(reply, {status: 200, body: {code: "OK", states: {
      [pkg]: "linked", [ignored]: "ignored", "retrying-package": "failed",
    }}})
    assert.equal((await call(http, "POST", "/router/package-status", { ids: [""] })).status, 400)
  } finally { await o.stopPackages() }
})

test("notify 缺字段 400", async () => {
  const { http } = await setup()
  assert.equal((await call(http, "POST", "/router/notify", {})).status, 400)
})

test("actions supplement 首次 202，重投 200 REPLAYED，异内容 409", async () => {
  const { http, o, pkg, tid } = await setup()
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const first = await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "补充。" })
  assert.equal(first.status, 202)
  assert.equal(first.body.code, "ACCEPTED")
  assert.equal((await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "补充。" })).status, 200)
  assert.equal((await call(http, "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: "改了。" })).status, 409)
})

test("actions confirm 走同一入口，返回 200 与新 node_id", async () => {
  const { http, o, files, pkg, tid } = await setup()
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await files.append(tid, { node_id: tid + "/result", kind: "result", text: "成果", refs: [], created_at: new Date().toISOString() })
  const r = await call(http, "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-9", ticket_id: tid, node_id: `${tid}/result` })
  assert.equal(r.status, 200)
  assert.equal(r.body.code, "OK")
  assert.equal(r.body.node_id, `${tid}/operation-u-9`)
})

test("GET 单工单 / 列表 / 未知工单 404", async () => {
  const { http, o, pkg, tid } = await setup()
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const one = await call(http, "GET", `/tickets/${tid}`)
  assert.equal(one.status, 200)
  assert.equal(one.body.ticket.ticket_id, tid)
  assert.equal((await call(http, "GET", "/tickets")).body.items.length, 1)
  assert.equal((await call(http, "GET", "/tickets/none")).status, 404)
})

test("通知列表按 state 过滤，handle 投递回执", async () => {
  const { http, o, pkg, tid } = await setup()
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await o.notices.record({ notification_id: "n-1", origin: "worker", code: "RESULT_READY", content: "好了。", occurred_at: "2026-11-17T20:34:00+08:00", ticket_id: tid })
  assert.equal((await call(http, "GET", "/notifications", {}, { state: "pending" })).body.items.length, 1)
  const h = await call(http, "POST", "/notifications/n-1/handle", {})
  assert.deepEqual(h, { status: 200, body: { code: "OK", id: "n-1", state: "handled" } })
  assert.equal((await call(http, "GET", "/notifications", {}, { state: "pending" })).body.items.length, 0)
})

test("未知路由返回 undefined", async () => {
  const { http } = await setup()
  assert.equal(route(http, "DELETE", ["tickets", "x"], {}, () => ({})), undefined)
})

test("失败的补充和确认操作重复提交仍返回 404", async () => {
  const { http } = await setup()
  for (const operation of ["supplement", "confirm"]) {
    const body = { operation, operation_id: operation, ticket_id: "missing", node_id: "missing/1", text: "补充" }
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await call(http, "POST", "/tickets/actions", body)).status, 404)
  }
})

test("并发确认保留每个节点，同一操作只确认一次", async () => {
  const { http, o, files, pkg, tid } = await setup()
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
