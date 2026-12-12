import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Http } from "../src/http.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Tickets } from "../src/tickets.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"

const fixture = async () => join(await mkdtemp(join(tmpdir(), "hnu-merge-")), "superdot")
function start(dot: string, script: Record<string, Turn[]>, clock?: () => string) {
  const loop = new FakeLoop(script)
  const o = new Orchestrator({
    superdot: dot, files: new Files(dot), loop, clock, prompts: { router: "R", worker: "W" },
    store: new MessageTools({
      readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
      readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
      download: async () => ({ code: "REF_NOT_FOUND" }),
    }),
  })
  return { o, loop, http: new Http(o) }
}

test("Router 收到建单回执后退出，重启直接交付已保存的原输入", async () => {
  const dot = await fixture()
  const pkg = "sealed-1", tid = newTicketId(pkg)
  const replies: unknown[] = []
  const interrupted = Promise.withResolvers<void>()
  const first = start(dot, { router: [async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    const args = { package_id: pkg, ticket_id: binding.new_ticket_id, title: "讲义", description: "汇总", requirement: "保留原文。" }
    replies.push(await tool("createTicket", args), await tool("createTicket", args))
    interrupted.resolve()
    throw new Error("宿主在派工前退出")
  }] })
  await first.http.notify({ package_ref: { id: pkg } })
  await interrupted.promise
  await first.o.stopPackages()
  assert.deepEqual(replies, [{ code: "OK", ticket_id: tid }, { code: "REPLAYED", ticket_id: tid }])

  const restarted = start(dot, {})
  await restarted.o.resumePackages()
  await restarted.o.waitForPackageWork()
  assert.deepEqual(restarted.loop.deliveries.map(d => d.sessionId), [workerSessionId(tid)])
  assert.deepEqual(JSON.parse(restarted.loop.deliveries[0].text).input, {
    kind: "package", package_ref: { id: pkg }, input_node_id: tid + "/1",
  })
  const ticket = await restarted.o.getTicket(tid)
  assert.equal(ticket?.title, "讲义")
  assert.equal(ticket.nodes[0].text, "保留原文。")
  assert.deepEqual(ticket.package_refs, [{ id: pkg }])
})

for (const stage of ["前", "后"]) test(`Router 发布待确认通知${stage}中断，重启仍等待原答复`, async t => {
  const dot = await fixture()
  t.after(() => fs.rm(dot, { recursive: true, force: true }))
  const sent = Promise.withResolvers<void>()
  const first = start(dot, { router: [async ({ tool }) => {
    await tool("recordNotification", { notification_id: "check", code: "ROUTE_REVIEW", content: "要接下这项任务吗？",
      occurred_at: "2026-12-08T10:00:00Z", package_ref: { id: "qq" } })
    sent.resolve()
    throw new Error("中断")
  }] })
  await first.o.notify({ id: "qq" })
  await sent.promise
  await first.o.stopPackages()
  if (stage === "前") await fs.rm(join(dot, "host", "notice", "check.json"))
  const { o, loop } = start(dot, {})
  await o.resumePackages()
  await o.waitForPackageWork()
  assert.equal(loop.deliveries.length, 0)
  assert.deepEqual(await o.packageStatus(["qq"]), { qq: "pending" })
  assert.deepEqual((await o.listNotifications("pending")).map(n => n.id), ["check"])
  await o.handleNotification("check", "ignore")
  assert.deepEqual(await o.packageStatus(["qq"]), { qq: "ignored" })
})

test("待派工输入未落盘时 Router 收到失败，原建单可重试", async t => {
  const dot = await fixture()
  const pkg = "sealed-2", tid = newTicketId(pkg)
  const replies: unknown[] = []
  const rename = fs.rename
  const host = start(dot, { router: [async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    const args = { package_id: pkg, ticket_id: binding.new_ticket_id, title: "讲义", description: "汇总", requirement: "保留原文。" }
    const fault = t.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to.startsWith(join(dot, "host") + "/")) throw new Error("待派工输入写入失败")
      return rename(from, to)
    })
    try { replies.push(await tool("createTicket", args)) }
    finally { fault.mock.restore() }
    replies.push(await tool("createTicket", args), await tool("createTicket", args))
  }] })
  await host.http.notify({ package_ref: { id: pkg } })
  await host.o.waitForPackageWork()
  assert.deepEqual(replies, [{ code: "STORE_UNAVAILABLE" }, { code: "OK", ticket_id: tid }, { code: "REPLAYED", ticket_id: tid }])
  assert.deepEqual((await host.o.getTicket(tid))?.nodes.map(n => n.kind), ["requirement", "session"])
})

test("并发建同一工单只能保存一份需求，异内容返回冲突", async () => {
  const dot = await fixture()
  const pkg = "sealed-3", tid = newTicketId(pkg)
  const replies: unknown[] = []
  const host = start(dot, { router: [async ({ tool }) => {
    await tool("readCandidateTickets", {})
    const args = { package_id: pkg, ticket_id: tid, title: "讲义", description: "汇总", requirement: "保留原文。" }
    replies.push(...await Promise.all([tool("createTicket", args), tool("createTicket", { ...args, requirement: "改写。" })]))
  }] })
  await host.http.notify({ package_ref: { id: pkg } })
  await host.o.waitForPackageWork()
  assert.deepEqual(replies, [{ code: "OK", ticket_id: tid }, { code: "CONFLICT" }])
  assert.equal((await host.o.getTicket(tid))?.nodes[0].text, "保留原文。")
})

test("补充包号含分隔符时，Worker 登记一次，可沿节点回查原包", async () => {
  const dot = await fixture()
  const pkg = "original", extra = "class:1/反馈", tid = newTicketId(pkg)
  const replies: unknown[] = []
  const host = start(dot, {
    [routerSessionId(pkg)]: [async ({ tool }) => {
      await tool("readCandidateTickets", {})
      await tool("createTicket", { package_id: pkg, ticket_id: tid, title: "讲义", description: "汇总", requirement: "保留原文。" })
    }],
    [routerSessionId(extra)]: [async () => ({ text: JSON.stringify({ ticket_id: tid, package_ref: { id: extra } }) })],
    [workerSessionId(tid)]: [async () => {}, async ({ binding, tool }) => {
      const input = binding.input
      replies.push(await tool("appendTicketNote", { ticket_id: tid, node: { node_id: input.input_node_id, kind: "input",
        text: "补充讲义。", refs: [{ kind: "package", id: input.package_ref.id }] } }))
    }],
  })
  for (const id of [pkg, extra]) {
    await host.http.notify({ package_ref: { id } })
    await host.o.waitForPackageWork()
  }
  assert.deepEqual(replies, [{ code: "REPLAYED" }])
  assert.equal((await host.http.notify({ package_ref: { id: extra } })).status, 200)
  await host.o.waitForPackageWork()
  const ticket = await host.o.getTicket(tid)
  const supplements = ticket?.nodes.filter(n => n.kind === "input")
  assert.equal(supplements?.length, 1)
  const supplement = supplements?.[0]
  assert.deepEqual(supplement?.refs, [{ kind: "package", id: extra }])
  assert.deepEqual(ticket?.package_refs, [{ id: pkg }, { id: extra }])
})

test("归入后 Worker 未收到投递，重启沿用 Router 决定且不重复登记", async () => {
  const dot = await fixture()
  const pkg = "initial", extra = "follow-up", tid = newTicketId(pkg)
  const interrupted = Promise.withResolvers<void>()
  const first = start(dot, {
    [routerSessionId(pkg)]: [async ({ binding, tool }) => {
      await tool("readCandidateTickets", {})
      await tool("createTicket", { package_id: pkg, ticket_id: binding.new_ticket_id, title: "讲义", description: "汇总", requirement: "保留原文。" })
    }],
    [routerSessionId(extra)]: [async ({ tool }) => {
      await tool("readCandidateTickets", {})
      assert.deepEqual(await tool("attachToTicket", { ticket_id: tid }), { code: "OK" })
    }],
    [workerSessionId(tid)]: [async () => {}, async () => {
      interrupted.resolve()
      throw new Error("Worker 投递中断")
    }],
  })
  await first.o.notify({ id: pkg })
  await first.o.waitForPackageWork()
  await first.o.notify({ id: extra })
  await interrupted.promise
  await first.o.stopPackages()
  assert.equal((await first.o.getTicket(tid))?.nodes.filter(n => n.kind === "input").length, 1)
  const restarted = start(dot, {})
  await restarted.o.resumePackages()
  await restarted.o.waitForPackageWork()
  assert.deepEqual(restarted.loop.deliveries.map(delivery => delivery.sessionId), [workerSessionId(tid)])
  assert.equal((await restarted.o.getTicket(tid))?.nodes.filter(n => n.kind === "input").length, 1)
  assert.ok(await new Files(dot).getRecord("package-done", extra))
})

test("并单先返回 202，写完目标后中断可恢复源单", { timeout: 3000 }, async t => {
  const dot = await fixture()
  const source = newTicketId("source"), target = newTicketId("target")
  const operation = { operation: "merge" as const, operation_id: "merge-2", source_ticket_id: source, target_ticket_id: target }
  const create: Turn = async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    assert.deepEqual(await tool("createTicket", { ticket_id: binding.new_ticket_id, package_id: binding.package_id,
      title: binding.package_id, description: "工单", requirement: "保留原话" }), { code: "OK", ticket_id: binding.new_ticket_id })
  }
  let workerReply: unknown
  const release = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const first = start(dot, { router: [create], [workerSessionId(target)]: [async () => {}, async ({ tool }) => {
    await release.promise
    workerReply = await tool("mergeTickets", operation)
  }] }, () => "2026-11-20T09:00:00Z")
  for (const id of ["source", "target"]) {
    await first.http.notify({ package_ref: { id } })
    await first.o.waitForPackageWork()
  }
  const rename = fs.rename
  const sourceWrite = Promise.withResolvers<void>()
  const fault = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to === join(dot, "tickets", source + ".jsonl")) {
      sourceWrite.resolve()
      throw new Error("源单磁盘暂不可写")
    }
    return rename(from, to)
  })
  const interrupted = await first.http.actions(operation)
  assert.equal(interrupted.status, 202)
  assert.equal((await first.http.actions(operation)).body.code, "REPLAYED")
  release.resolve()
  await sourceWrite.promise
  await first.o.stopPackages()
  fault.mock.restore()
  assert.deepEqual(workerReply, { code: "STORE_UNAVAILABLE" })
  const into = (await first.o.getTicket(target))?.nodes.filter(n => n.kind === "merge_in")
  assert.equal(into?.length, 1)
  assert.equal((await first.o.getTicket(source))?.description.visible, 1)

  const restarted = start(dot, {}, () => "2026-11-21T18:00:00Z")
  await restarted.o.resumePackages()
  await restarted.o.waitForPackageWork()
  assert.deepEqual(await restarted.http.actions(operation), {
    status: 200, body: { code: "REPLAYED", operation_id: "merge-2", ticket_id: target },
  })
  const worker = await restarted.o.nativeWorkerSpec(workerSessionId(target))
  const merge = worker?.tools.find(t => t.name === "mergeTickets")
  assert.deepEqual(await merge?.execute(operation), { code: "REPLAYED", ticket_id: target })
  const original = await restarted.o.getTicket(source)
  assert.equal(original?.description.visible, 0)
  assert.deepEqual(original.nodes.filter(n => n.kind === "merge_out").map(n => n.created_at), ["2026-11-20T09:00:00Z"])
  assert.deepEqual((await restarted.o.getTicket(target))?.nodes.filter(n => n.kind === "merge_in"), into)
})

test("同一源单并发归并时只写入一个目标，另一请求返回冲突", async () => {
  const files = new Files(await fixture())
  const tickets = new Tickets(files, () => "2026-11-20T09:00:00Z")
  for (const id of ["Source", "First", "Second"]) {
    await tickets.create({ ticket_id: id, package_id: id, title: id, description: "讲义", requirement: "保留原文。" }, "router-" + id)
  }
  const replies = await Promise.all(["First", "Second"].map(target =>
    tickets.merge({ source_ticket_id: "Source", target_ticket_id: target, operation_id: "merge-" + target })))
  assert.deepEqual(replies.map(reply => reply.code).sort(), ["CONFLICT", "OK"])
  const saved = replies.find(reply => reply.code === "OK")
  assert.ok(saved && "ticket_id" in saved)
  for (const id of ["First", "Second"]) {
    assert.equal((await tickets.ticket(id))?.nodes.filter(n => n.kind === "merge_in").length, Number(id === saved.ticket_id))
  }
  assert.equal((await tickets.ticket("Source"))?.nodes.filter(n => n.kind === "merge_out").length, 1)
})

test("重启恢复已接收的前端操作，为未完成的执行留下可接续节点", async t => {
  const dot = await fixture()
  t.after(() => fs.rm(join(dot, ".."), { recursive: true, force: true }))
  const files = new Files(dot)
  const ticketId = "Restart"
  const at = "2026-11-20T09:00:00Z"
  await new Tickets(files, () => at).create({
    ticket_id: ticketId, package_id: "original", title: "表格", description: "制作表格", requirement: "先做表格",
  }, "router-original")
  const pending = { operation: "supplement", operation_id: "pending", ticket_id: ticketId, text: "新增一列" } as const
  await files.saveOperation(pending, at)
  await files.saveRecord("accepted-operation", pending.operation_id, { ticket_id: ticketId })
  const next = start(dot, { worker: [async ({ binding }) => {
    assert.equal(binding.input.operation_id, "recover")
  }] }, () => at)
  await next.o.resumePackages()
  await next.o.resumePackages()
  assert.equal(next.loop.deliveries.length, 0)
  assert.equal((await next.http.actions(pending)).status, 200)
  const ticket = (await next.o.getTicket(ticketId))!
  assert.equal(ticket.nodes.filter(node => node.node_id === "Restart/operation-pending").length, 1)
  const interruptions = ticket.nodes.filter(node => node.kind === "interrupted")
  assert.equal(interruptions.length, 1)
  assert.deepEqual(await next.o.action({
    operation: "recover", operation_id: "recover", ticket_id: ticketId, node_id: interruptions[0].node_id,
  }), { code: "ACCEPTED", operation_id: "recover", ticket_id: ticketId })
  await next.o.waitForPackageWork()
  assert.equal(next.loop.deliveries.length, 1)
})

test("重启发现合并只登记了源单占用时，释放占用并允许合并到另一张工单", async t => {
  const dot = await fixture()
  t.after(() => fs.rm(join(dot, ".."), { recursive: true, force: true }))
  const files = new Files(dot)
  const tickets = new Tickets(files, () => "2026-12-05T09:00:00Z")
  for (const ticketId of ["Source", "First", "Second"]) {
    await tickets.create({ ticket_id: ticketId, package_id: ticketId, title: "讲义", description: "汇总", requirement: "保留原文" }, "router-" + ticketId)
  }
  const abandoned = { operation: "merge" as const, operation_id: "abandoned", source_ticket_id: "Source", target_ticket_id: "First" }
  await files.saveOperation(abandoned)
  await files.putRecord("pending-merge", "Source", { operation_id: abandoned.operation_id, node_id: "Source/operation-abandoned" })
  await files.putRecord("merge-attempt", abandoned.operation_id, { n: 1 })

  const next = start(dot, { worker: [async ({ tool }) => {
    await tool("mergeTickets", { operation_id: "new-merge", source_ticket_id: "Source", target_ticket_id: "Second" })
  }] })
  t.after(() => next.o.stopPackages())
  await next.o.resumePackages()
  assert.equal((await next.o.getTicket("Source"))?.description.visible, 1)
  assert.equal((await next.o.listNotifications("pending")).find(item => item.code === "MERGE_INCOMPLETE")?.ticket_id, "First")
  assert.equal((await next.http.actions({ ...abandoned, operation_id: "new-merge", target_ticket_id: "Second" })).status, 202)
  await next.o.waitForPackageWork()
  assert.equal((await next.o.getTicket("Source"))?.description.visible, 0)
})

test("重启补发未开始的操作，执行过的操作保留中断节点，终止前的操作不再派发", async t => {
  const dot = await fixture()
  t.after(() => fs.rm(join(dot, ".."), { recursive: true, force: true }))
  const files = new Files(dot)
  const ticketId = "Restart"
  const at = "2026-11-20T09:00:00Z"
  await new Tickets(files, () => at).create({
    ticket_id: ticketId, package_id: "original", title: "表格", description: "制作表格", requirement: "先做表格",
  }, "router-original")
  const operation = async (id: string, enqueue = true) => {
    const request = { operation: "supplement", operation_id: id, ticket_id: ticketId, text: id } as const
    await files.saveOperation(request, at)
    if (enqueue) await files.saveRecord("worker-operation", id, { ticket_id: ticketId,
      input: { kind: "operation", operation_id: id, input_node_id: ticketId + "/operation-" + id } }, true)
    return request
  }
  const append = (id: string, kind: "input" | "stop" | "resume") => files.append(ticketId, {
    node_id: ticketId + "/operation-" + id, created_at: at, kind, text: id, refs: [{ kind: "operation", id }],
  })
  await operation("before-stop")
  await append("before-stop", "input")
  await operation("request-only", false)
  await append("stop", "stop")
  await append("resume", "resume")
  await operation("in-flight")
  await append("in-flight", "input")
  await files.saveRecord("started-operation-turn", "in-flight", { request_id: "sent" })
  const queued = await operation("before-queue", false)
  await append(queued.operation_id, "input")

  const next = start(dot, {})
  await next.o.resumePackages()
  await next.o.waitForPackageWork()
  await next.o.resumePackages()
  await next.o.waitForPackageWork()
  assert.deepEqual(next.loop.deliveries.map(delivery => JSON.parse(delivery.text).input.operation_id), [queued.operation_id])
  assert.equal((await next.http.actions(queued)).status, 200)
  const nodes = (await next.o.getTicket(ticketId))!.nodes
  assert.equal(nodes.filter(node => node.node_id === ticketId + "/operation-" + queued.operation_id).length, 1)
  assert.ok(!nodes.some(node => node.node_id === ticketId + "/operation-request-only"))
  assert.deepEqual(nodes.filter(node => node.kind === "interrupted").flatMap(node => node.refs.filter(ref => ref.kind === "operation").map(ref => ref.id)), ["in-flight"])
})
