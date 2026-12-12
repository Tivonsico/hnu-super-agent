import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Files } from "../../execution-layer/core/src/files.ts"
import { key, newTicketId, workerSessionId } from "../../execution-layer/core/src/ids.ts"
import { Tickets } from "../../execution-layer/core/src/tickets.ts"
import { toolReply } from "../../execution-layer/core/test/trace.ts"
import { MemoryReviews } from "../src/memory-review.ts"
import { startHost } from "./host-runtime.mjs"

const now = "2026-12-01T09:00:00.000Z"
const quotes = {
  A: "我在学递归。理解新概念时，我习惯先看一个具体例子，再看定义。",
  B: "这次我在学熵。跟上次一样，先给我一个贴近日常的例子，我才容易理解新概念。",
  C: "清点已完成，数量无误。",
  during: "请新建独立工单，把 3 小时 15 分钟换算成分钟，直接回复结果。",
  manual: "请新建独立工单，为校园图书交换活动拟一个中文标题，直接回复标题。",
}
const summaries = { A: "学习递归时，用户想先看具体例子。", B: "学习熵时，用户再次要求从实例开始。", C: "这次清点已经完成。" }
const previous = "# 我的记忆\r\n\r\n请称呼我为小林。  \r\n\r\n模板里的 {{主题}} 保持原样。\r\n"
const noteC = "n-confirm-" + key("C", "C/operation-confirm-C")

function message(id) {
  const message_id = "msg-" + id
  return { ref: { id: message_id }, message_id, source: "qq", type: "text", account_id: "me",
    conversation_id: "chat-" + id, sender_id: "me", sender_is_confirmed_user: true, sent_at: now,
    reply_to_message_id: null, content: quotes[id] }
}
const originals = new Map(Object.keys(quotes).map(id => {
  const record = message(id)
  return [record.ref.id, record]
}))
const store = {
  readPackage: async id => Object.hasOwn(quotes, id)
    ? { code: "OK", records: [{ ...message(id), package_role: "trigger" }], missing_refs: [] } : { code: "REF_NOT_FOUND" },
  readRawInBatch: async ids => ({ code: "OK", records: ids.filter(id => originals.has(id)).map(id => originals.get(id)),
    missing_refs: ids.filter(id => !originals.has(id)).map(id => ({ id })) }),
  download: async () => ({ code: "REF_NOT_FOUND" }),
}

async function seed(files, root) {
  const tickets = new Tickets(files, () => now)
  for (const id of ["A", "B", "C"]) {
    const created = await tickets.create({ ticket_id: id, package_id: id, title: summaries[id],
      description: quotes[id], requirement: quotes[id] }, "router-" + id)
    assert.equal(created.code, "OK")
    if (id === "C") {
      await files.append(id, { node_id: "C/result", kind: "result", text: summaries.C, created_at: now, refs: [] })
      continue
    }
    const workspace = join(root, "work", id)
    const note = { note_id: id, ticket_id: id, session_id: workerSessionId(id), created_at: now,
      content: summaries[id], evidence_refs: [{ kind: "message", id: message(id).ref.id }] }
    await mkdir(join(workspace, "notes"), { recursive: true })
    await writeFile(join(workspace, "notes", id + ".json"), JSON.stringify(note))
    assert.equal((await tickets.append({ ticket_id: id, node: { node_id: id + "/note", kind: "note",
      text: note.content, refs: [{ kind: "note", id }] } }, workspace)).code, "OK")
  }
  assert.equal((await files.saveUserMemory("", previous)).code, "OK")
  await files.putRecord("memory-settings", "policy", {
    note_delay_minutes: 0, review_strategy: "count", review_days: 7, review_count: 1, habits: "",
  })
}

function workerMemory(request) {
  const heading = "## 用户记忆（MEMORY.md）\n"
  const blocks = request.messages
    .filter(m => m.role === "user" && m.source?.kind === "hnu-exec" && m.source?.form === "context")
    .flatMap(m => m.content)
    .filter(b => b.type === "text" && b.text.includes('<hnu-context slot="memory">'))
  assert.equal(blocks.length, 1, "新 Worker 首次请求应含一份用户记忆")
  const match = /<hnu-context slot="memory">\n([\s\S]*?)\n<\/hnu-context>/.exec(blocks[0].text)
  assert.ok(match, "新 Worker 记忆槽位应使用 <hnu-context slot=\"memory\"> 包裹")
  const text = match[1]
  const start = text.indexOf(heading)
  assert.notEqual(start, -1, "记忆槽位应含用户记忆标题")
  const boundary = text.indexOf("\n\n", start + heading.length)
  assert.notEqual(boundary, -1)
  return text.slice(boundary + 2)
}

async function verifyHost(t, stopAfterFirst) {
  const local = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(local, { recursive: true })
  const root = await mkdtemp(join(local, "ticket5-"))
  const files = new Files(join(root, "superdot"))
  await seed(files, root)
  const { path } = await files.readUserMemory()
  console.log("联调数据", root)
  const batches = []
  const requests = new Map()
  const models = new Set()
  const gate = Promise.withResolvers()
  const exitAfterPublish = Promise.withResolvers()
  let failure
  const start = MemoryReviews.prototype.start
  const startup = t.mock.method(MemoryReviews.prototype, "start", function (run) {
    assert.equal(typeof run, "function")
    return start.call(this, async (id, noteIds) => {
      const batch = { id, noteIds: [...noteIds] }
      batches.push(batch)
      try {
        if (batches.length === 1 && !await gate.promise) throw new Error("联调已结束")
        await run(id, noteIds)
        if (batches.length === 1) {
          batch.markdown = await readFile(path, "utf8")
          if (stopAfterFirst) await exitAfterPublish.promise
        }
      } catch (error) { failure = error; throw error }
    })
  })
  const wake = t.mock.method(MemoryReviews.prototype, "check")
  const stop = MemoryReviews.prototype.stop
  const shutdown = t.mock.method(MemoryReviews.prototype, "stop", function () {
    const stopping = stop.call(this)
    exitAfterPublish.resolve()
    return stopping
  })

  async function* observe(request, next) {
    if (request.sessionId === workerSessionId("C")) {
      // 将给定的 C 笔记送入真实确认工具，内容只记录本次完成。
      yield* toolReply("confirm-C", "publishConfirmedNote", { content: summaries.C })
      return
    }
    try {
      if (request.sessionId?.startsWith("dreamer-")) models.add(request.provider + "/" + request.model)
      if (request.sessionId?.startsWith("worker-") && !requests.has(request.sessionId))
        requests.set(request.sessionId, workerMemory(request))
      for await (const chunk of next()) {
        if (chunk.type === "finish" && chunk.reason.kind === "error")
          failure = new Error(`${request.sessionId}: ${chunk.reason.failure.code} ${chunk.reason.failure.message}`)
        yield chunk
      }
    } catch (error) { failure = error; throw error }
  }
  async function waitFor(label, read) {
    const until = Date.now() + 120_000
    do {
      if (failure) throw failure
      const value = await read()
      if (value) return value
      await delay(50)
    } while (Date.now() < until)
    throw new Error("等待超时：" + label)
  }
  async function newTicket(host, pkg) {
    const id = newTicketId(pkg)
    await host.post("router/notify", { package_ref: { id: pkg } })
    await waitFor("Router 完成 " + pkg, () => files.getRecord("package-done", pkg))
    assert.ok(await files.ticket(id), "Router 应从这份新消息建单：" + pkg)
    await waitFor("Worker 完成 " + pkg, () => files.getRecord("worker-package-done", key(id, pkg)))
    const body = requests.get(workerSessionId(id))
    assert.equal(typeof body, "string", "需要 Worker 的实际模型请求")
    return body
  }

  let host = await startHost(files.superdot, store, observe)
  try {
    const first = await waitFor("首批固定", () => batches[0])
    assert.deepEqual(first.noteIds, ["A", "B"])
    const saved = () => files.getRecord("memory-review", first.id)
    assert.deepEqual((await saved()).note_ids, first.noteIds)
    const checks = wake.mock.callCount()
    await host.post("tickets/actions", { ticket_id: "C", operation: "confirm", operation_id: "confirm-C", node_id: "C/result" })
    await waitFor("C 提交成功", () => files.getRecord("confirmed-note-done", noteC))
    const committedC = await files.readCommittedNote({ note_id: noteC })
    assert.equal(committedC.code, "OK")
    assert.equal(committedC.note.content, summaries.C)
    assert.equal(wake.mock.callCount(), checks + 1, "成功提交 C 唤醒整理")
    const during = await newTicket(host, "during")
    assert.equal(during, previous)
    assert.equal(during, await readFile(path, "utf8"))
    assert.equal((await saved()).state, "confirmed")
    assert.equal(batches.length, 1)
    gate.resolve(true)

    const sessions = []
    if (stopAfterFirst) {
      await waitFor("A、B 发布完成", () => first.markdown)
      await host.stop()
      sessions.push(...host.dreamers)
      host = undefined
      assert.deepEqual(sessions, ["dreamer-" + first.id])
      assert.deepEqual(await files.recordIds("memory-review"), [first.id])
      host = await startHost(files.superdot, store, observe)
    }
    const second = await waitFor("第二批固定", () => batches[1])
    const ab = await saved()
    assert.equal(ab.state, "completed")
    assert.deepEqual(ab.result, { reviewed_count: 2, changed_entries: 1 })
    assert.deepEqual(second.noteIds, [noteC])
    const c = await waitFor("C 整理完成", async () => {
      const review = await files.getRecord("memory-review", second.id)
      return review?.state === "completed" && review
    })
    assert.deepEqual(c.note_ids, [noteC])
    assert.deepEqual(c.result, { reviewed_count: 1, changed_entries: 0 })
    const published = await readFile(path, "utf8")
    assert.equal(published, first.markdown, "C 完成后应保留 A、B 发布的整份正文")
    const preferenceEdit = ab.submission.find(edit => typeof edit.text === "string")
    const preference = preferenceEdit?.text
    assert.ok(preference)
    if (preferenceEdit.scope === "ability") {
      assert.ok(published.includes(`](abilities/${preferenceEdit.ability_id}.md)`), "能力条目应在 MEMORY.md 中保留相对索引")
      assert.ok((await files.readMemoryAbility(preferenceEdit.ability_id)).includes(preference), "能力细则应落在二层能力文档")
    } else {
      assert.ok(published.includes(preference))
    }
    assert.deepEqual(c.submission, [])
    sessions.push(...host.dreamers)
    assert.deepEqual(sessions, [first, second].map(batch => "dreamer-" + batch.id))
    assert.deepEqual([...models], [host.selection.provider + "/" + host.selection.model])
    if (stopAfterFirst) assert.deepEqual(host.dreamers, ["dreamer-" + second.id])
    await host.stop()
    host = undefined
    assert.equal(shutdown.mock.callCount(), stopAfterFirst ? 2 : 1)

    host = await startHost(files.superdot, store, observe)
    assert.equal(startup.mock.callCount(), stopAfterFirst ? 3 : 2)
    const committed = await files.listCommittedNotes()
    assert.equal(committed.code, "OK")
    const reviews = await files.listRecords("memory-review")
    const done = new Set(reviews.filter(r => r.state === "completed").flatMap(r => r.note_ids))
    const pending = committed.items.filter(note => !done.has(note.note_id))
    assert.deepEqual(committed.items.map(n => n.note_id).sort(), ["A", "B", noteC].sort())
    assert.deepEqual(pending, [])
    assert.equal(reviews.length, 2)
    assert.equal(batches.length, 2)
    assert.deepEqual(host.dreamers, [])
    const manual = (published.includes(preference)
      ? published.replace(preference, "理解新概念时，我想先看一张示意图。")
      : published + "\r\n理解新概念时，我想先看一张示意图。") + "\r\n"
    await writeFile(path, manual)
    const edited = await newTicket(host, "manual")
    assert.equal(edited, await readFile(path, "utf8"))
    assert.equal(edited, manual)
    assert.deepEqual(host.dreamers, [])
    const evidence = { model: host.selection, stopAfterFirst, batches: [ab, c].map(({ notification_id, note_ids, state, result }) =>
      ({ notification_id, note_ids, state, result })), sessions, preference, published, during, edited,
      pendingAfterRestart: pending.length, dreamersAfterRestart: host.dreamers.length }
    await writeFile(join(root, "acceptance.json"), JSON.stringify(evidence, null, 2) + "\n")
    console.log("Dreamer 正文", preference)
    console.log("Worker 记忆逐字一致", Buffer.byteLength(during), Buffer.byteLength(edited), "bytes")
  } finally {
    gate.resolve(false)
    if (host) await host.stop()
  }
}

test("宿主连续整理两批，新工单加载旧版和手改后的完整正文", t => verifyHost(t, false))
test("宿主在 A、B 发布后退出，重启只开 C 的会话", t => verifyHost(t, true))
