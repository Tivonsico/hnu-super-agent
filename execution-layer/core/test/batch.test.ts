import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Http, route } from "../src/http.ts"
import { key, newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { FakeLoop, attachTurn, createTurn, packageIds, readBatch, type Turn } from "./fake-loop.ts"

const refs = (...ids: string[]) => ids.map(id => ({ id }))
const batch = (batch_id: string, ...ids: string[]) => ({ batch_id, package_refs: refs(...ids) })
const fixture = async (t: TestContext, router: Turn[], worker: Turn[] = [], autoFuse = true, root?: string) => {
  const dot = root ?? await mkdtemp(join(tmpdir(), "hnu-batches-"))
  const loop = new FakeLoop({ router, worker }, { autoFuse })
  const store = new MessageTools({
    readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
    readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  const o = new Orchestrator({ superdot: dot, files: new Files(dot), loop, store })
  const http = new Http(o)
  const post = (body: unknown) => route(http, "POST", ["router", "notify"], {}, () => body)!
  const sid = routerSessionId(dot)
  assert.equal(sid, "r-" + key("router", dot))
  const turns = () => loop.deliveries.filter(d => d.sessionId === sid)
  t.after(async () => {
    await o.stopPackages()
    if (!root) await rm(dot, { recursive: true, force: true })
  })
  return { o, loop, post, turns, dot }
}

test("整批接管：校验非空和唯一性，同号异序/换包 409；跨重启只派新包", async t => {
  const a = batch("first", "A", "B"), b = batch("next", "B", "C")
  const env = await fixture(t, [createTurn(newTicketId("A"))])
  for (const bad of [batch("empty"), batch("", "A"), batch("dup", "A", "A"), batch("bad", ""),
    { batch_id: "bad", package_refs: [null] }, { package_refs: refs("A") }, { batch_id: "bad" }]) {
    assert.equal((await env.post(bad)).status, 400, JSON.stringify(bad))
  }
  assert.deepEqual(await env.post(a), { status: 200, body: { code: "OK", ...a } })
  assert.deepEqual(await env.post(a), { status: 200, body: { code: "REPLAYED", ...a } })
  for (const change of [batch("first", "B", "A"), batch("first", "A", "C")]) {
    assert.equal((await env.post(change)).status, 409)
  }
  await env.o.waitForPackageWork()
  assert.equal(env.turns().length, 1)
  await env.o.stopPackages()
  const next = await fixture(t, [createTurn(newTicketId("C"))], [], true, env.dot)
  await next.o.resumePackages()
  assert.deepEqual(await next.post(b), { status: 200, body: { code: "OK", ...b } })
  assert.deepEqual(await next.post({ package_ref: { id: "C" } }), { status: 200, body: { code: "REPLAYED", package_ref: { id: "C" } } })
  assert.deepEqual(await next.post(batch("old", "B")), { status: 200, body: { code: "REPLAYED", ...batch("old", "B") } })
  await next.o.waitForPackageWork()
  assert.deepEqual(next.turns().map(d => JSON.parse(d.text).package_refs), [refs("C")])
  assert.deepEqual((await next.o.getTicket(newTicketId("A")))?.package_refs, a.package_refs)
  assert.deepEqual((await next.o.getTicket(newTicketId("C")))?.package_refs, refs("C"))
})

test("忙时批次独立排队，长期 Router 不串批；分组后每组只投递一次、追加只写一个 input", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const tid = newTicketId("A"), other = newTicketId("X")
  const steps: unknown[] = []
  const env = await fixture(t, [async ctx => {
    started.resolve()
    await resume.promise
    const { tool } = ctx
    await tool("readPackage", { package_id: "A" })
    steps.push((await tool("readCandidateTickets", {}) as any).code)
    await readBatch(ctx)
    steps.push(await tool("createTicket", { package_ids: ["A", "B"] }))
    steps.push((await tool("createTicket", { package_ids: ["B", "X"] }) as any).code)
    steps.push(await tool("createTicket", { package_ids: ["X"] }))
  }, attachTurn(tid), createTurn(newTicketId("Y"))])
  const first = batch("one", "A", "X", "B"), next = batch("two", "C", "D"), last = batch("three", "Y")
  try {
    await env.post(first)
    await started.promise
    for (const request of [next, last]) assert.deepEqual((await env.post(request)).body, { code: "OK", ...request })
    assert.equal(env.turns().length, 1)
  } finally { resume.resolve() }
  await env.o.waitForPackageWork()
  assert.deepEqual(steps, ["INVALID_INPUT", { code: "OK", remaining: ["X"], ticket_id: tid }, "INVALID_INPUT", { code: "OK", remaining: [], ticket_id: other }])
  const sid = routerSessionId(env.dot)
  assert.deepEqual(env.turns().map(d => JSON.parse(d.text)), [first, next, last].map(request => ({
    ...request, kind: "package_batch", session_id: sid, superdot: env.dot, pending_reviews: [],
  })))
  assert.equal(new Set(env.turns().map(d => d.requestId)).size, 3)
  const worker = env.loop.deliveries.filter(d => d.sessionId === workerSessionId(tid))
  assert.deepEqual(worker.map(d => d.mode), ["queue", "steer"])
  assert.deepEqual(worker.map(d => JSON.parse(d.text).input), [
    { kind: "package", package_ref: { id: "A" }, package_refs: refs("A", "B"), input_node_id: `${tid}/1` },
    { kind: "package", package_ref: { id: "C" }, package_refs: refs("C", "D"), input_node_id: `${tid}/package-C` },
  ])
  const ticket = (await env.o.getTicket(tid))!
  assert.deepEqual(ticket.package_refs, refs("A", "B", "C", "D"))
  assert.ok(ticket.nodes[0].refs.some(r => r.kind === "session" && r.id === sid))
  assert.deepEqual(ticket.nodes.filter(n => ["requirement", "input"].includes(n.kind)).map(n =>
    n.refs.filter(r => r.kind === "package").map(r => r.id)), [["A", "B"], ["C", "D"]])
  assert.deepEqual((await env.o.getTicket(other))?.package_refs, refs("X"))
  assert.deepEqual((await env.o.getTicket(newTicketId("Y")))?.package_refs, refs("Y"))
})

for (const answer of ["ignore", "create", "attach"] as const) test(`分组询问不阻塞，同事项跨批延伸后整组 ${answer} 只处理一次`, async t => {
  const base = newTicketId("unrelated"), group = newTicketId("A")
  const value = answer === "attach" ? `attach:${base}` : answer
  const seen: unknown[] = []
  const env = await fixture(t, [createTurn(base), async ctx => {
    await readBatch(ctx)
    seen.push(await ctx.tool("recordNotification", { package_ids: ["A", "B"], content: "是否报名？", options: [
      { value: "create", label: "新建" }, { value: `attach:${base}`, label: "追加" }, { value: "ignore", label: "忽略" },
    ] }))
    await ctx.tool("createTicket", { package_ids: ["other"] })
  }, async ctx => {
    const [review] = ctx.binding.pending_reviews
    seen.push(review)
    await readBatch(ctx)
    const args = { package_ids: ["C"], notification_id: review.notification_id }
    seen.push((await ctx.tool("extendReview", args) as any).code)
    for (const package_id of packageIds(review)) await ctx.tool("readPackage", { package_id })
    seen.push(await ctx.tool("extendReview", args))
  }, async ctx => {
    seen.push(ctx.binding.notification, ctx.binding.package_refs)
    await createTurn(group)(ctx)
  }])
  await env.post(batch("base", "unrelated"))
  await env.o.waitForPackageWork()
  await env.post(batch("ask", "A", "B", "other"))
  await env.o.waitForPackageWork()
  const [card] = await env.o.listNotifications("pending")
  assert.equal(card.code, "ROUTE_REVIEW")
  assert.deepEqual(card.package_ref, { id: "A" })
  assert.ok(await env.o.getTicket(newTicketId("other")))
  await env.post(batch("more", "C"))
  await env.o.waitForPackageWork()
  assert.deepEqual((await env.o.listNotifications("pending")).map(n => n.id), [card.id])
  assert.deepEqual(seen, [{ code: "OK", notification_id: card.id, remaining: ["other"] },
    { notification_id: card.id, package_refs: refs("A", "B"), content: card.content, options: card.options },
    "INVALID_INPUT", { code: "OK", remaining: [] }])
  assert.deepEqual(await env.o.packageStatus(["A", "B", "C"]), { A: "pending", B: "pending", C: "pending" })
  assert.equal((await env.o.handleNotification(card.id, value)).code, "OK")
  await env.o.waitForPackageWork()
  assert.equal((await env.o.handleNotification(card.id, value)).code, "REPLAYED")
  await env.o.waitForPackageWork()
  assert.equal(env.turns().length, answer === "create" ? 4 : 3)
  const status = answer === "ignore" ? "ignored" : "linked"
  assert.deepEqual(await env.o.packageStatus(["A", "B", "C"]), { A: status, B: status, C: status })
  if (answer === "create") assert.deepEqual(seen.slice(4), [
    { notification_id: card.id, code: card.code, content: card.content, answer: value }, refs("A", "B", "C"),
  ])
  const inputs = env.loop.deliveries.filter(d => d.sessionId.startsWith("worker-")).map(d => JSON.parse(d.text).input)
  assert.deepEqual(inputs.filter(i => i.package_ref.id === "A").map(i => i.package_refs), answer === "ignore" ? [] : [refs("A", "B", "C")])
  if (answer === "attach") assert.deepEqual((await env.o.getTicket(base))?.package_refs, refs("unrelated", "A", "B", "C"))
})

test("首次 Worker 不可跳过逐包读取或先发布成果；融合后才落单", async t => {
  const tid = newTicketId("first"), outcomes: string[] = []
  const env = await fixture(t, [createTurn(tid)], [async ({ tool }) => {
    const args = { title: "答辩", description: "课堂汇报", requirement: "按最新要求控制在 8 分钟。" }
    const run = async (name: string, args: object) => outcomes.push((await tool(name, args) as any).code)
    await tool("readPackage", { package_id: "first" })
    await run("fusePackages", args)
    await tool("readPackage", { package_id: "revision" })
    await run("publishResult", { node_id: `${tid}/2`, content: "越过融合" })
    await run("fusePackages", { requirement: args.requirement })
    await Promise.all([run("fusePackages", args), run("fusePackages", args)])
    await run("fusePackages", { ...args, requirement: "误写为十分钟" })
    await run("publishResult", { node_id: `${tid}/2`, content: "八分钟讲稿" })
  }], false)
  await env.post(batch("lecture", "first", "revision"))
  await env.o.waitForPackageWork()
  assert.deepEqual(outcomes, ["INVALID_INPUT", "INVALID_INPUT", "INVALID_INPUT", "OK", "REPLAYED", "CONFLICT", "OK"])
  const ticket = (await env.o.getTicket(tid))!
  assert.equal(ticket.title, "答辩")
  assert.deepEqual(ticket.nodes.map(n => n.kind), ["requirement", "session", "result"])
  assert.equal(ticket.nodes[0].text, "按最新要求控制在 8 分钟。")
})

test("部分批次失败只重判剩余包，不重复派发已经提交的组", async t => {
  const env = await fixture(t, [async ctx => {
    await readBatch(ctx)
    await ctx.tool("createTicket", { package_ids: ["a", "b"] })
    return { ok: false }
  }, createTurn(newTicketId("c"))])
  await env.post(batch("retry", "a", "b", "c"))
  await env.o.waitForPackageWork()
  assert.deepEqual(env.turns().map(d => JSON.parse(d.text).package_refs), [refs("a", "b", "c"), refs("c")])
  assert.notEqual(env.turns()[0].requestId, env.turns()[1].requestId)
  assert.equal(env.loop.deliveries.filter(d => d.sessionId === workerSessionId(newTicketId("a"))).length, 1)
  assert.deepEqual((await env.o.getTicket(newTicketId("c")))?.package_refs, refs("c"))
})

test("Worker 尚未落单时，候选只给包引用；Router 读齐这些原包后才可追加", { timeout: 5000 }, async t => {
  const tid = newTicketId("intro")
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const routed = Promise.withResolvers<void>()
  const observed: unknown[] = []
  const env = await fixture(t, [createTurn(tid), async ctx => {
    try {
      const [candidate] = await readBatch(ctx)
      observed.push(candidate)
      const attach = async () => (await ctx.tool("attachToTicket", { package_ids: ["extra"], ticket_id: tid }) as { code: string }).code
      observed.push(await attach())
      await ctx.tool("readPackage", { package_id: "intro" })
      observed.push(await attach())
      await ctx.tool("readPackage", { package_id: "template" })
      observed.push(await attach())
    } finally { routed.resolve() }
  }], [async ({ tool }) => {
    started.resolve()
    await release.promise
    for (const package_id of ["intro", "template"]) await tool("readPackage", { package_id })
    await tool("fusePackages", { title: "报告", description: "撰写报告", requirement: "使用学院模板。" })
  }, async ({ tool }) => {
    await tool("readPackage", { package_id: "extra" })
    await tool("fusePackages", { requirement: "补充原始数据。" })
  }], false)
  try {
    await env.post(batch("initial", "intro", "template"))
    await started.promise
    assert.equal(await env.o.getTicket(tid), undefined)
    await env.post(batch("additional", "extra"))
    await routed.promise
    assert.deepEqual(observed, [{ ticket_id: tid, pending: true, package_refs: refs("intro", "template") },
      "INVALID_INPUT", "INVALID_INPUT", "OK"])
    assert.equal(env.loop.deliveries.filter(d => d.sessionId === workerSessionId(tid)).length, 1)
  } finally { release.resolve() }
  await env.o.waitForPackageWork()
  const [ticket] = await env.o.listTickets()
  assert.deepEqual(ticket.package_refs, refs("intro", "template", "extra"))
  assert.deepEqual(ticket.nodes.filter(node => node.kind === "input").map(node => node.text), ["补充原始数据。"])
})

test("重启保留未决卡；答复新建只能整组落实，不能拆开", async t => {
  const before = await fixture(t, [async ctx => {
    await readBatch(ctx)
    await ctx.tool("recordNotification", { package_ids: ["a", "b"], content: "是否跟进？",
      options: [{ value: "create", label: "建单" }, { value: "ignore", label: "忽略" }] })
  }])
  await before.post(batch("contest", "a", "b"))
  await before.o.waitForPackageWork()
  const [card] = await before.o.listNotifications("pending")
  await before.o.stopPackages()
  const decisions: string[] = []
  const after = await fixture(t, [async ctx => {
    await readBatch(ctx)
    for (const package_ids of [["a"], ["a", "b"]]) {
      const result = await ctx.tool("createTicket", { package_ids }) as { code: string }
      decisions.push(result.code)
    }
  }], [], true, before.dot)
  await after.o.resumePackages()
  assert.equal((await after.o.handleNotification(card.id, "create")).code, "OK")
  await after.o.waitForPackageWork()
  assert.deepEqual(decisions, ["INVALID_INPUT", "OK"])
  assert.deepEqual((await after.o.listTickets()).map(t => t.package_refs), [refs("a", "b")])
})
