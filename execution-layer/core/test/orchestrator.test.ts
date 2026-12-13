import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Http } from "../src/http.ts"
import { MessageTools } from "../src/message-tools.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { deliveryRequestId, downloadOperationId, key, newTicketId, routerSessionId, workerSessionId } from "../src/ids.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"
import type { MessageStore } from "../src/ports.ts"

const store: MessageStore = {
  readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }),
  readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }),
  download: async raw => `/dl/${raw}/f`,
}
let tick = 0
const setup = (script: Record<string, Turn[]> = {}, messages = store) => {
  tick = 0
  return mkdtemp(join(tmpdir(), "hnu-")).then(dot => {
    const files = new Files(dot)
    const loop = new FakeLoop(script)
    const o = new Orchestrator({
      superdot: dot, files, loop, store: new MessageTools(messages),
      prompts: { router: "R", worker: "W" }, clock: () => `2026-11-17T20:30:${String(tick++).padStart(2, "0")}+08:00`,
    })
    return { dot, files, loop, o }
  })
}
// Router 脚本：建新单
const createTurn = (ticketId: string): Turn => async ({ binding, tool }) => {
  await tool("readCandidateTickets", {})
  await tool("createTicket", { package_id: binding.package_id, ticket_id: ticketId, title: "志愿活动 PPT", description: "按学校模板。", requirement: "做 PPT。" })
}

test("notify 新建工单：接管、建单、启动 Worker（session 节点 + package 交付）", async () => {
  const pkg = "pkg-017", ticketId = newTicketId(pkg)
  const { o, loop } = await setup({ [routerSessionId(pkg)]: [createTurn(ticketId)], [workerSessionId(ticketId)]: [async () => {}] })
  assert.deepEqual(await o.notify({ id: pkg }), { code: "OK", package_ref: { id: pkg } })
  await o.waitForPackageWork()
  const t = (await o.getTicket(ticketId))!
  assert.equal(t.nodes[0].kind, "requirement")
  assert.equal(t.nodes[1].kind, "session")
  const workerDelivery = loop.deliveries.find(d => d.sessionId === workerSessionId(ticketId))!
  assert.equal(JSON.parse(workerDelivery.text).input.kind, "package")
  assert.equal(JSON.parse(workerDelivery.text).note_id, `n-${ticketId}-${pkg}`)
  assert.equal(workerDelivery.mode, "queue")
})

test("并发到达的两份同主题消息包归到同一张工单", async t => {
  const first = "same-work", next = "same-work-update"
  const ticketId = newTicketId(first)
  const route: Turn = async turn => {
    const { binding, tool } = turn
    const candidates = await tool("readCandidateTickets", {}) as { ticket_id: string }[]
    if (candidates.length) {
      await tool("attachToTicket", { ticket_id: candidates[0].ticket_id })
    } else {
      await createTurn(binding.new_ticket_id)(turn)
    }
  }
  const { o, dot } = await setup({ [routerSessionId(first)]: [route], [routerSessionId(next)]: [route] })
  t.after(async () => { await o.stopPackages(); await rm(dot, { recursive: true, force: true }) })
  await Promise.all([o.notify({ id: first }), o.notify({ id: next })])
  await o.waitForPackageWork()
  const [ticket, ...others] = await o.listTickets()
  assert.equal(ticket.ticket_id, ticketId)
  assert.equal(others.length, 0)
  assert.deepEqual(ticket.package_refs.map(ref => ref.id), [first, next])
})

test("同一宿主新建和恢复 Router、Worker 时都注入刚保存的完整记忆", async () => {
  const original = "memory-original", related = "memory-related", tid = newTicketId(original)
  const prompts: Record<string, string> = {}
  const ask: Turn = async ({ spec, tool }) => {
    prompts.originalRouter = spec.resources ?? ""
    await tool("recordNotification", {
      notification_id: "clarify-memory", code: "ROUTE_REVIEW", content: "要新建工单吗？",
      occurred_at: "2026-11-17T20:30:00+08:00", package_ref: { id: original },
    })
  }
  const { dot, o } = await setup({
    [routerSessionId(original)]: [ask, async turn => {
      prompts.resumedRouter = turn.spec.resources ?? ""
      await createTurn(tid)(turn)
    }],
    [routerSessionId(related)]: [async ({ spec }) => {
      prompts.newRouter = spec.resources ?? ""
      return { text: JSON.stringify({ ticket_id: tid, package_ref: { id: related } }) }
    }],
    [workerSessionId(tid)]: [async ({ spec }) => { prompts.newWorker = spec.resources ?? "" },
      async ({ spec }) => { prompts.resumedWorker = spec.resources ?? "" }],
  })
  const legacy = "旧偏好"
  await writeFile(join(dot, "MEMORY.md"), legacy)
  assert.equal((await o.notify({ id: original })).code, "OK")
  await o.waitForPackageWork()

  const memoryDir = join(dot, "memory")
  await mkdir(join(memoryDir, "abilities"), { recursive: true })
  await writeFile(join(memoryDir, "abilities", "slides.md"), "# 幻灯片规则\n")
  const markdown = `\n[幻灯片](abilities/slides.md)\n\n${"请保留标题。\n".repeat(1000)}\n末段要求。  \n`
  assert.ok(Buffer.byteLength(markdown) > 15 * 1024)
  const http = new Http(o)
  assert.deepEqual(await http.saveMemory({ expected_markdown: legacy, markdown }), { status: 200, body: { code: "OK", markdown } })

  assert.equal((await o.handleNotification("clarify-memory", "新建")).code, "OK")
  assert.equal((await o.notify({ id: related })).code, "OK")
  await o.waitForPackageWork()

  assert.ok(prompts.originalRouter.endsWith(legacy))
  for (const turn of ["resumedRouter", "newWorker", "newRouter", "resumedWorker"]) {
    const prompt = prompts[turn]
    assert.ok(prompt.includes(memoryDir), `${turn} 的相对链接基于记忆目录`)
    assert.ok(prompt.endsWith(markdown), `${turn} 保留记忆全文`)
    assert.ok(!prompt.includes(legacy), `${turn} 采用正式文件`)
  }
})

test("notify 去重：同包第二次返回 REPLAYED，不再启动 Router", async () => {
  const pkg = "pkg-017", ticketId = newTicketId(pkg)
  const { o, loop } = await setup({ [routerSessionId(pkg)]: [createTurn(ticketId)], [workerSessionId(ticketId)]: [async () => {}] })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const before = loop.deliveries.length
  assert.deepEqual(await o.notify({ id: pkg }), { code: "REPLAYED", package_ref: { id: pkg } })
  await o.waitForPackageWork()
  assert.equal(loop.deliveries.length, before)
})

test("notify 归入：Router 选择目标工单，宿主把包以 steer 交付目标 Worker", async () => {
  const pkg1 = "pkg-017", tid = newTicketId(pkg1), pkg2 = "pkg-021"
  const attachTurn: Turn = async ({ tool }) => {
    assert.deepEqual(await tool("attachToTicket", { ticket_id: tid }), { code: "INVALID_INPUT" })
    await tool("readCandidateTickets", {})
    assert.deepEqual(await tool("attachToTicket", { ticket_id: tid }), { code: "OK" })
  }
  const { o, files, loop } = await setup({
    [routerSessionId(pkg1)]: [createTurn(tid)],
    [routerSessionId(pkg2)]: [attachTurn],
    [workerSessionId(tid)]: [async () => {}, async ({ binding, tool }) => {
      const input = (await files.ticket(tid))?.nodes.find(node => node.node_id === binding.input.input_node_id)
      assert.ok(input?.refs.some(ref => ref.kind === "package" && ref.id === pkg2))
      assert.deepEqual(await tool("appendTicketNote", { ticket_id: tid, node: { node_id: input.node_id, kind: "input",
        text: "旧会话补充摘要。", refs: [{ kind: "package", id: pkg2 }] } }), { code: "REPLAYED" })
      assert.equal((await tool("publishResult", { node_id: tid + "/2", content: "新版成果" })).code, "OK")
    }],
  })
  await o.notify({ id: pkg1 })
  await o.waitForPackageWork()
  await o.notify({ id: pkg2 })
  await o.waitForPackageWork()
  const t = (await o.getTicket(tid))!
  const input = t.nodes.find(n => n.node_id === `${tid}/package-${pkg2}`)!
  assert.equal(input.kind, "input")
  assert.equal(t.nodes.at(-1)?.kind, "result")
  assert.deepEqual(t.package_refs, [{ id: pkg1 }, { id: pkg2 }])
  assert.equal(loop.deliveries.find(d => d.text.includes(`package-${pkg2}`))!.mode, "steer")
})

test("用户选定仍可见的归入目标，宿主直接投递，通知重放不重复登记", async () => {
  const base = "explicit-route-base", pkg = "explicit-route-followup", tid = newTicketId(base)
  const answer = "attach:" + tid
  const { o, loop } = await setup({
    [routerSessionId(base)]: [createTurn(tid)],
    [routerSessionId(pkg)]: [async ({ tool }) => {
      await tool("recordNotification", {
        notification_id: "choose-route", code: "ROUTE_REVIEW", content: "归入这份工单吗？",
        occurred_at: "2026-11-17T20:30:00+08:00", package_ref: { id: pkg }, options: [{ value: answer, label: "归入" }],
      })
    }],
  })
  for (const id of [base, pkg]) {
    await o.notify({ id })
    await o.waitForPackageWork()
  }
  assert.equal((await o.handleNotification("choose-route", answer)).code, "OK")
  assert.equal((await o.handleNotification("choose-route", answer)).code, "REPLAYED")
  await o.waitForPackageWork()
  assert.equal(loop.deliveries.filter(delivery => delivery.sessionId === routerSessionId(pkg)).length, 1)
  assert.equal((await o.getTicket(tid))?.nodes.filter(node => node.kind === "input").length, 1)
})

test("补充在原话和待办落盘后返回 202，同操作重投无需等待 Worker", { timeout: 3000 }, async t => {
  const ticketId = newTicketId("pending-action")
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { o, files, loop, dot } = await setup({
    router: [createTurn(ticketId)],
    worker: [async () => {}, async () => { entered.resolve(); await release.promise }],
  })
  const http = new Http(o)
  t.after(async () => {
    release.resolve()
    await o.stopPackages()
    await rm(dot, { recursive: true, force: true })
  })
  await o.notify({ id: "pending-action" })
  await o.waitForPackageWork()
  const request = { operation: "supplement", operation_id: "pending-1", ticket_id: ticketId, text: "增加截止日期。" }
  const receipt = http.actions(request)
  await entered.promise
  assert.equal((await receipt).status, 202)
  assert.deepEqual(await files.operation(request.operation_id), request)
  assert.ok((await o.getTicket(ticketId))?.nodes.some(node => node.node_id === ticketId + "/operation-pending-1"))
  assert.equal((await http.actions(request)).status, 200)
  assert.equal((await http.actions({ ...request, text: "修改原话。" })).status, 409)
  release.resolve()
  await o.waitForPackageWork()
  assert.equal(loop.deliveries.filter(delivery => JSON.parse(delivery.text).input?.operation_id === request.operation_id).length, 1)
})

test("用户 supplement：写 input 节点并 steer 交付；去重返回 REPLAYED", async () => {
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const { o, loop } = await setup({ [routerSessionId(pkg)]: [createTurn(tid)], [workerSessionId(tid)]: [async () => {}, async () => {}] })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  const r = await o.action({ operation: "supplement", operation_id: "u-019", ticket_id: tid, text: "补一张路线图。" })
  assert.deepEqual(r, { code: "ACCEPTED", operation_id: "u-019", ticket_id: tid })
  const node = (await o.getTicket(tid))!.nodes.find(n => n.node_id === `${tid}/operation-u-019`)!
  assert.equal(node.kind, "input")
  await o.waitForPackageWork()
  const steer = loop.deliveries.find(d => d.text.includes("u-019") && d.mode === "steer")
  assert.ok(steer, "operation 应以 steer 交付")
  assert.deepEqual(await o.action({ operation: "supplement", operation_id: "u-019", ticket_id: tid, text: "补一张路线图。" }), { code: "REPLAYED", operation_id: "u-019", ticket_id: tid })
})

test("原操作号含分隔符时，Worker 收到合法 Note ID，重投不重复交付", async () => {
  const sourceId = "class:1/反馈", tid = newTicketId(sourceId)
  const sessionId = workerSessionId(tid)
  const { o, loop } = await setup({
    [routerSessionId(sourceId)]: [createTurn(tid)],
    [sessionId]: [async () => {}, async () => {}],
  })
  await o.notify({ id: sourceId })
  await o.waitForPackageWork()
  const operation = { operation: "supplement" as const, operation_id: sourceId, ticket_id: tid, text: "补充展示日期。" }
  assert.equal((await o.action(operation)).code, "ACCEPTED")
  assert.equal((await o.action(operation)).code, "REPLAYED")
  await o.waitForPackageWork()

  assert.equal(loop.deliveries.filter(delivery => delivery.sessionId === sessionId).length, 2)
  const [pkg, first] = loop.deliveries.filter(d => d.sessionId === sessionId).map(d => JSON.parse(d.text))
  assert.equal(pkg.input.package_ref.id, sourceId)
  assert.equal(first.input.operation_id, sourceId)
  assert.match(first.note_id, /^[A-Za-z0-9][A-Za-z0-9_-]*$/)
  assert.match(pkg.note_id, /^[A-Za-z0-9][A-Za-z0-9_-]*$/)
  assert.notEqual(first.note_id, pkg.note_id)
})

test("用户 stop：顶层记忆无法读取时仍取消 Worker 并隐藏工单", async () => {
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const { dot, o, loop } = await setup({ [routerSessionId(pkg)]: [createTurn(tid)], [workerSessionId(tid)]: [async () => {}, async () => {}] })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await mkdir(join(dot, "memory", "MEMORY.md"), { recursive: true })
  assert.equal((await o.action({ operation: "stop", operation_id: "u-021", ticket_id: tid })).code, "ACCEPTED")
  const t = (await o.getTicket(tid))!
  assert.equal(t.description.visible, 0)
  assert.equal(t.nodes.at(-1)!.kind, "stop")
  assert.ok(loop.cancelled.includes(workerSessionId(tid)))
})

test("确认先保存成果回执，Note 未发布时重启后只补交一份", async t => {
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const first = { ref: { id: "original" }, type: "text" as const, source: "frontend", account_id: "local",
    conversation_id: "global-input", message_id: "original", sender_id: "user", sent_at: "2026-11-17T20:29:00+08:00",
    reply_to_message_id: null, content: "以后志愿活动的 PPT 用学校模板。" }
  const history = { ...first, ref: { id: "history" }, package_role: "history" as const, content: "过去的历史要求。" }
  const later = { ...first, ref: { id: "future" }, sent_at: "2026-11-17T20:31:00+08:00", content: "确认后收到的新偏好。" }
  const unverified = { ...first, ref: { id: "other" }, source: "qq", sender_id: "other", content: "群里其他人的建议。" }
  const messages: MessageStore = { ...store,
    readPackage: async () => ({ code: "OK", records: [first, history, later, unverified], missing_refs: [] }),
    readRawInBatch: async ids => ({ code: "OK", records: [first, history, later, unverified].filter(record => ids.includes(record.ref.id)), missing_refs: [] }),
  }
  const { o, files, loop, dot } = await setup({
    [routerSessionId(pkg)]: [createTurn(tid)], [workerSessionId(tid)]: [async () => {}],
    note: [async () => ({ ok: false })],
  }, messages)
  t.after(() => o.stopConfirmedNotes())
  const at = "2026-11-17T20:30:00+08:00"
  const result = tid + "/result"
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await files.append(tid, { node_id: result, kind: "result", text: "成果", refs: [], created_at: at })
  const request = { operation: "confirm", operation_id: "u-026", ticket_id: tid, node_id: result } as const
  const nodeId = `${tid}/operation-${request.operation_id}`
  assert.deepEqual(await o.confirm(request), { code: "OK", operation_id: request.operation_id, ticket_id: tid, node_id: nodeId })
  await o.stopConfirmedNotes()
  assert.equal(loop.deliveries.filter(d => d.sessionId === workerSessionId(tid) && d.mode === "steer" && JSON.parse(d.text).kind === "confirm").length, 1)
  assert.deepEqual((await o.getTicket(tid))?.note_refs, [])
  assert.equal((await o.getTicket(tid))?.nodes.at(-1)?.kind, "confirm")

  await files.append(tid, { node_id: tid + "/later", kind: "input", text: "确认后收到的新输入", refs: [{ kind: "package", id: "later-package" }], created_at: at })
  const recoveryLoop = new FakeLoop({ note: [async ({ binding, tool }) => {
    assert.equal(binding.result_node_id, result)
    assert.equal(binding.confirm_node_id, nodeId)
    assert.equal(binding.confirmed_result, "成果")
    assert.deepEqual(binding.user_words, [{ text: first.content, sent_at: first.sent_at }])
    assert.deepEqual(await tool("publishConfirmedNote", { content: "志愿活动 PPT 用学校模板。" }), { code: "OK" })
  }] })
  const recovered = new Orchestrator({ superdot: dot, files: new Files(dot), loop: recoveryLoop, store: new MessageTools(messages) })
  t.after(() => recovered.stopConfirmedNotes())
  await recovered.resumeConfirmedNotes()
  await recovered.waitForConfirmedNotes()
  assert.deepEqual(await recovered.confirm(request), { code: "REPLAYED", operation_id: request.operation_id, ticket_id: tid, node_id: nodeId })
  await recovered.resumeConfirmedNotes()
  await recovered.waitForConfirmedNotes()
  const references = (await recovered.getTicket(tid))?.note_refs ?? []
  assert.equal(references.length, 1)
  assert.equal(recoveryLoop.deliveries.filter(d => d.sessionId === workerSessionId(tid) && d.mode === "steer" && JSON.parse(d.text).kind === "confirm").length, 1)
  const note = await recovered.readCommittedNote({ note_id: references[0].id })
  assert.equal(note.code, "OK")
  assert.ok(note.note.evidence_refs.some(ref => ref.kind === "node" && ref.id === result))
  assert.ok(!note.note.evidence_refs.some(ref => ref.kind === "node" && ref.id === tid + "/later"))
  messages.readPackage = async () => ({ code: "STORE_UNAVAILABLE" })
  const evidence = await recovered.readNoteEvidence({ note_id: references[0].id })
  assert.equal(evidence.code, "OK")
  assert.deepEqual(evidence.records.map(record => [record.ref.id, record.sender_is_confirmed_user]), [["original", true]])
})

test("Note 鉴权失败时保留待办，重启后处理通知可重新筛选", async t => {
  const packageId = "pkg-note-auth"
  const ticketId = newTicketId(packageId)
  const nodeId = ticketId + "/result"
  const { o, dot, files, loop } = await setup({
    router: [createTurn(ticketId)],
    note: [async () => ({ ok: false, error: { status: 402, message: "额度不足" } })],
  })
  t.after(async () => { await o.stopPackages(); await o.stopConfirmedNotes(); await rm(dot, { recursive: true, force: true }) })
  await o.notify({ id: packageId })
  await o.waitForPackageWork()
  await files.append(ticketId, { node_id: nodeId, kind: "result", text: "成果", refs: [], created_at: "2026-11-17T20:30:00+08:00" })
  assert.equal((await o.confirm({ operation: "confirm", operation_id: "note-auth", ticket_id: ticketId, node_id: nodeId })).code, "OK")
  await o.waitForConfirmedNotes()
  assert.equal(loop.deliveries.filter(delivery => JSON.parse(delivery.text).kind === "confirm").length, 1)
  const notice = (await o.listNotifications("pending")).find(item => item.code === "ERROR")
  assert.equal(notice?.ticket_id, ticketId)
  await o.stopConfirmedNotes()

  const recovered = new Orchestrator({ superdot: dot, files, store: new MessageTools(store),
    loop: new FakeLoop({ note: [async ({ tool }) => {
      assert.deepEqual(await tool("publishConfirmedNote", { content: "以后使用学校模板。" }), { code: "OK" })
    }] }),
  })
  t.after(() => recovered.stopConfirmedNotes())
  await recovered.resumeConfirmedNotes()
  await recovered.waitForConfirmedNotes()
  assert.deepEqual((await recovered.getTicket(ticketId))?.note_refs, [])
  assert.equal((await recovered.handleNotification(notice!.id)).code, "OK")
  await recovered.waitForConfirmedNotes()
  assert.equal((await recovered.handleNotification(notice!.id)).code, "REPLAYED")
  assert.equal((await recovered.getTicket(ticketId))?.note_refs.length, 1)
})

test("Note 按时序读取跨渠道原话，无可复用内容时不发布或重复筛选", async t => {
  const pkg = "pkg-empty-note", tid = newTicketId(pkg), result = tid + "/result"
  const old = "这次把活动图放首页。", next = "这次把活动图移到最后一页。"
  const message = { ...store, readPackage: async () => ({ code: "OK" as const, missing_refs: [], records: [{
    ref: { id: "chat-reply" }, type: "text" as const, source: "frontend", sent_at: "2026-11-17T20:30:03+08:00",
    account_id: "local", conversation_id: "global-input", message_id: "chat-reply", sender_id: "user",
    reply_to_message_id: null, content: next,
  }] }) }
  const { o, files, loop, dot } = await setup({
    [routerSessionId(pkg)]: [createTurn(tid)],
    note: [async ({ binding, tool }) => {
      assert.deepEqual(binding.user_words.map((word: { text: string }) => word.text), [old, next])
      assert.ok(binding.user_words.every((word: { sent_at: string }) => Number.isFinite(Date.parse(word.sent_at))))
      assert.deepEqual(await tool("publishConfirmedNote", { content: "" }), { code: "OK" })
    }],
  }, message)
  t.after(() => o.stopConfirmedNotes())
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  assert.equal((await o.action({ operation: "supplement", operation_id: "u-before-message", ticket_id: tid, text: old })).code, "ACCEPTED")
  await files.append(tid, { node_id: result, kind: "result", text: "课程材料", refs: [], created_at: "2026-11-17T20:32:00+08:00" })
  const request = { operation: "confirm", operation_id: "u-empty-note", ticket_id: tid, node_id: result } as const
  assert.equal((await o.confirm(request)).code, "OK")
  await o.waitForConfirmedNotes()
  await o.stopConfirmedNotes()
  const reopened = new Orchestrator({ superdot: dot, files: new Files(dot), loop, store: new MessageTools(store) })
  t.after(() => reopened.stopConfirmedNotes())
  assert.equal((await reopened.confirm(request)).code, "REPLAYED")
  await reopened.resumeConfirmedNotes()
  await reopened.waitForConfirmedNotes()
  assert.deepEqual((await reopened.getTicket(tid))?.note_refs, [])
  assert.equal(loop.deliveries.filter(d => d.sessionId === workerSessionId(tid) && d.mode === "steer" && JSON.parse(d.text).kind === "confirm").length, 1)
})

test("用户 merge：暂停源单、交目标 Worker 调 mergeTickets，源单移出候选", async () => {
  const pkgA = "pkg-001", a = newTicketId(pkgA), pkgB = "pkg-017", b = newTicketId(pkgB)
  const create = (tid: string): Turn => async ({ binding, tool }) => {
    await tool("readCandidateTickets", {})
    await tool("createTicket", { package_id: binding.package_id, ticket_id: tid, title: "单" + tid, description: "简述。", requirement: "要求。" })
  }
  const { o, loop } = await setup({
    [routerSessionId(pkgA)]: [create(a)], [routerSessionId(pkgB)]: [create(b)],
    [workerSessionId(a)]: [async () => {}],
    [workerSessionId(b)]: [async () => {}, async ({ binding, tool }) => {
      assert.equal(binding.input.operation_id, "u-024")
      await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: "u-024" })
    }],
  })
  await o.notify({ id: pkgA })
  await o.waitForPackageWork()
  await o.notify({ id: pkgB })
  await o.waitForPackageWork()
  loop.sessions.add(workerSessionId(a))
  const r = await o.action({ operation: "merge", operation_id: "u-024", source_ticket_id: a, target_ticket_id: b })
  assert.deepEqual(r, { code: "ACCEPTED", operation_id: "u-024", ticket_id: b })
  await o.waitForPackageWork()
  assert.ok(loop.cancelled.includes(workerSessionId(a)), "合并前应取消源单 Worker")
  assert.equal((await o.getTicket(a))!.description.visible, 0)
  assert.deepEqual((await o.listTickets()).filter(t => t.description.visible === 1).map(t => t.ticket_id), [b])
})

test("下载授权流程：blocked→通知→allow→下载→download 输入交付 Worker", async () => {
  const pkg = "pkg-017", tid = newTicketId(pkg)
  const workerTurns: Turn[] = [
    // 首轮：建卡点节点 + 登记 INPUT_NEEDED 通知
    async ({ tool }) => {
      await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "blocked", text: "需要名单。", refs: [{ kind: "attachment", id: "raw-020" }] } })
      await tool("recordNotification", { notification_id: "notice-dl", code: "INPUT_NEEDED", content: "允许下载吗？", occurred_at: "2026-11-17T20:55:00+08:00", ticket_id: tid, node_id: `${tid}/3`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "不" }] })
    },
    // 第二轮：收到 download 输入后解除卡点
    async ({ binding, tool }) => {
      assert.equal(binding.input.kind, "download")
      await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/5`, kind: "unblocked", text: "名单可用。", refs: [{ kind: "node", id: `${tid}/3` }] } })
    },
  ]
  const { o, loop } = await setup({ [routerSessionId(pkg)]: [createTurn(tid)], [workerSessionId(tid)]: workerTurns }, {
    ...store,
    readPackage: async () => ({ code: "OK", records: [{
      ref: { id: "raw-020" }, type: "file", download_state: "NOT_DOWNLOADED", source: "qq",
      account_id: "a", conversation_id: "g", message_id: "file", sender_id: "s",
      sent_at: "2026-11-17T20:30:00+08:00", reply_to_message_id: null, content: "名单.csv",
    }], missing_refs: [] }),
  })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  await o.handleNotification("notice-dl", "allow")
  await o.waitForPackageWork()
  const t = (await o.getTicket(tid))!
  const dl = loop.deliveries.find(d => { try { return JSON.parse(d.text).input?.kind === "download" } catch { return false } })!
  assert.equal(dl.requestId, deliveryRequestId(workerSessionId(tid), "download", downloadOperationId("notice-dl")))
  assert.equal(JSON.parse(dl.text).input.file_path, "/dl/raw-020/f")
  assert.ok(t.nodes.some(n => n.kind === "unblocked"))
})

test("重启后原归单目标失效，Router 只用新投递键重判一次", async t => {
  const pkg = "qq-conflict", session = routerSessionId(pkg), tid = newTicketId(pkg)
  const { o, files, loop, dot } = await setup({ router: [createTurn(tid)] })
  t.after(async () => { await o.stopPackages(); await rm(dot, { recursive: true, force: true }) })
  const id = deliveryRequestId(session, "package", pkg)
  await files.putRecord("router-decision", id, { ticket_id: "gone" })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  assert.deepEqual(loop.deliveries.filter(d => d.sessionId === session).map(d => d.requestId), [id + "-1"])
  assert.deepEqual(await o.packageStatus([pkg]), { [pkg]: "linked" })
})

test("持久接管立即回执，重复唤醒只派一次，失败后重启继续处理", async () => {
  const pkg = "pkg-resume"
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const { o, files, dot, loop } = await setup({
    router: [async () => { await slow; return { ok: false } }, createTurn(newTicketId(pkg))],
  })
  const receipts = await Promise.all([o.notify({ id: pkg }), o.notify({ id: pkg })])
  assert.deepEqual(receipts.map(r => r.code), ["OK", "REPLAYED"])
  assert.equal(await files.getRecord("package-done", pkg), undefined)
  while (!loop.deliveries.length) await new Promise(resolve => setTimeout(resolve, 5))
  const stopped = o.stopPackages()
  release()
  await stopped
  assert.equal(loop.deliveries.length, 1)
  const resumed = new Orchestrator({ superdot: dot, files, loop, store: new MessageTools(store), prompts: { router: "R", worker: "W" } })
  await resumed.resumePackages()
  await resumed.waitForPackageWork()
  assert.deepEqual(await files.getRecord("package-done", pkg), { package_id: pkg })
  assert.equal(loop.deliveries.length, 3)
  assert.notEqual(loop.deliveries[0].requestId, loop.deliveries[1].requestId)
  await resumed.resumePackages()
  await resumed.waitForPackageWork()
  assert.equal(loop.deliveries.length, 3)
})

test("拒绝归入已隐藏的工单，也拒绝交付与当次唤醒不符的包号", async () => {
  const tid = newTicketId("base")
  const attach = (pkg: string): Turn => async () => ({ text: JSON.stringify({ ticket_id: tid, package_ref: { id: pkg } }) })
  const { o, files, loop } = await setup({
    [routerSessionId("base")]: [createTurn(tid)],
    [routerSessionId("mismatch")]: Array(4).fill(attach("another-package")),
    [routerSessionId("hidden")]: Array(4).fill(attach("hidden")),
  })
  await o.notify({ id: "base" })
  await o.waitForPackageWork()
  await o.notify({ id: "mismatch" })
  await o.waitForPackageWork()
  await o.action({ operation_id: "stop-1", operation: "stop", ticket_id: tid })
  await o.notify({ id: "hidden" })
  await o.waitForPackageWork()
  await o.stopPackages()
  assert.equal(await files.getRecord("package-done", "mismatch"), undefined)
  assert.equal(await files.getRecord("package-done", "hidden"), undefined)
  assert.equal(loop.deliveries.filter(d => d.sessionId === workerSessionId(tid)).length, 1)
})

test("恢复时未完成的旧忽略决定不代替用户答复", async t => {
  const pkg = "qq-self", session = routerSessionId(pkg)
  const { o, files, dot } = await setup({ router: [createTurn(newTicketId(pkg))] })
  t.after(async () => { await o.stopPackages(); await rm(dot, { recursive: true, force: true }) })
  await files.putRecord("router-decision", deliveryRequestId(session, "package", pkg), { ignore: true })
  assert.deepEqual(await o.packageStatus([pkg]), { [pkg]: "pending" })
  await o.notify({ id: pkg })
  await o.waitForPackageWork()
  assert.deepEqual(await o.packageStatus([pkg]), { [pkg]: "linked" })
})

test("Router 输出 ignore 不会丢弃消息包，宿主重试后正常派工", async t => {
  const { o, dot, loop } = await setup({
    router: [async () => ({ text: "ignore" }), createTurn(newTicketId("retry"))],
  })
  t.after(async () => { await o.stopPackages(); await rm(dot, { recursive: true, force: true }) })
  assert.equal((await o.notify({ id: "retry" })).code, "OK")
  await o.waitForPackageWork()
  assert.deepEqual(await o.packageStatus(["retry"]), { retry: "linked" })
  assert.equal(loop.deliveries.length, 3)
})

test("同一成果已读仍待审；确认、反馈、后续材料只关闭当时的成果", async () => {
  const { files, o } = await setup()
  const tid = "Review"
  await files.create({ ticket_id: tid, title: "周报", description: { text: "汇总" }, created_at: "2026-11-01T00:00:00Z" },
    { node_id: "Review/1", kind: "requirement", text: "汇总", created_at: "2026-11-01T00:00:00Z", refs: [] })
  const result = (n: number) => files.append(tid, { node_id: tid + "/" + n, kind: "result", text: "版本" + n,
    created_at: "2026-11-01T00:00:00Z", refs: [] })
  const confirm = (n: number) => o.confirm({ operation: "confirm", operation_id: "confirm-" + n, ticket_id: tid, node_id: tid + "/" + n })
  await result(2)
  const [first] = await o.listNotifications("pending")
  assert.equal(first.node_id, "Review/2")
  assert.deepEqual(await o.handleNotification(first.id), { code: "OK", id: first.id, state: "pending", read: true })
  assert.equal((await o.listNotifications("pending"))[0].read, true)
  await result(3)
  assert.deepEqual(await confirm(2), { code: "CONFLICT" })
  assert.deepEqual(await o.handleNotification(first.id), { code: "CONFLICT" })
  assert.equal((await confirm(3)).code, "OK")
  assert.equal((await confirm(3)).code, "REPLAYED")
  assert.equal((await o.listNotifications("pending")).length, 0)
  await result(4)
  await o.action({ operation: "feedback", operation_id: "feedback", ticket_id: tid, node_id: "Review/4", text: "请修订" })
  assert.equal((await o.getTicket(tid))?.review.result_node_id, null)
  assert.equal((await o.listNotifications("handled")).find(n => n.node_id === "Review/4")?.resolution, "feedback")
  await result(5)
  await o.action({ operation: "supplement", operation_id: "extra", ticket_id: tid, text: "新数据" })
  assert.equal((await confirm(5)).code, "CONFLICT")
})

test("历史成果已读回到待审，精确解除一个卡点后另一个审批仍然可答", async () => {
  const { files, o } = await setup()
  const at = "2026-11-01T00:00:00Z"
  const base = { occurred_at: at, ticket_id: "B", content: "请检查", origin: "worker" }
  await files.create({ ticket_id: "B", title: "物料", description: { text: "清点" }, created_at: at },
    { node_id: "B/res", kind: "result", text: "物料清单", created_at: at, refs: [] })
  await files.putRecord("notice", "legacy", { ...base, id: "legacy", code: "RESULT_READY", state: "handled" })
  for (const name of ["first", "second"]) {
    await files.append("B", { node_id: "B/" + name, kind: "blocked", text: name, created_at: at, refs: [] })
    await o.notices.record({ ...base, code: "INPUT_NEEDED", notification_id: name, node_id: "B/" + name })
  }
  await files.append("B", { node_id: "B/clear", kind: "unblocked", text: "已补齐一项", created_at: at, refs: [{ kind: "node", id: "B/first" }] })
  const pending = await o.listNotifications("pending")
  assert.deepEqual(pending.map(n => n.id).sort(), ["legacy", "second"])
  assert.equal(pending.find(n => n.id === "legacy")?.read, true)
  assert.equal((await o.handleNotification("first", "迟到的答复")).code, "CONFLICT")
  assert.equal((await o.getTicket("B"))?.review.blocked_node_ids.join(), "B/second")
})

test("同一工单的归入包依次执行，其他工单可以同时交付", { timeout: 3000 }, async () => {
  const original = "original", other = "independent"
  const tid = newTicketId(original), otherId = newTicketId(other)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finishedOther = Promise.withResolvers<void>()
  const packages = ["extra-a", "extra-b", "extra-c", "extra-d"]
  const attach: Turn = async ({ binding }) => ({
    text: JSON.stringify({ ticket_id: tid, package_ref: { id: binding.package_id } }),
  })
  const { o, files, loop } = await setup({
    [routerSessionId(original)]: [createTurn(tid)],
    [routerSessionId(other)]: [createTurn(otherId)],
    [workerSessionId(tid)]: [async () => { entered.resolve(); await release.promise }],
    [workerSessionId(otherId)]: [async () => { finishedOther.resolve() }],
    router: [attach],
  })
  await o.notify({ id: original })
  await entered.promise
  for (const id of [...packages, other]) await o.notify({ id })
  try {
    await finishedOther.promise
    assert.ok(await files.getRecord("package-done", original))
    assert.equal(await files.getRecord("worker-package-done", key(tid, original)), undefined)
    assert.equal(loop.deliveries.filter(d => d.sessionId === workerSessionId(tid)).length, 1)
  } finally {
    release.resolve()
  }
  await o.waitForPackageWork()
  assert.equal(loop.deliveries.filter(d => d.sessionId === workerSessionId(tid)).length, 5)
})
