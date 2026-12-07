import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { promises as fs } from "node:fs"
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Tickets } from "../src/tickets.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { Http, route } from "../src/http.ts"
import { MessageTools } from "../src/message-tools.ts"
import type { NoticeItem } from "../src/io.ts"
import type { MemoryEntry } from "../src/memory-types.ts"
import type { Note, RawRecord } from "../src/types.ts"
import { FakeLoop } from "./fake-loop.ts"

const start = "2026-11-02T09:00:00.000Z"

async function fixture(t: TestContext) {
  const dot = await mkdtemp(join(tmpdir(), "hnu-memory-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  let time = start
  const clock = () => time
  const tickets = new Tickets(files, clock)
  const workspace = join(dot, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  async function create(id: string) {
    const r = await tickets.create({ ticket_id: id, package_id: "pkg-" + id,
      title: id, description: "课程", requirement: "整理材料" }, "router-" + id)
    assert.equal(r.code, "OK")
  }
  async function note(ticket_id: string, note_id: string, node_id = ticket_id + "/" + note_id, details?: Pick<Note, "content" | "evidence_refs">) {
    await writeFile(join(workspace, "notes", note_id + ".json"), JSON.stringify({
      ticket_id, note_id, session_id: "worker-" + ticket_id, created_at: "2025-01-01T00:00:00Z",
      content: "课程材料", evidence_refs: [{ kind: "node", id: ticket_id + "/1" }],
      ...details,
    }))
    return tickets.append({ ticket_id, node: { node_id, kind: "note", text: "记录材料",
      refs: [{ kind: "note", id: note_id }] } }, workspace)
  }
  return { dot, files, tickets, clock, create, note, setTime: (at: string) => { time = at } }
}

function openHost(s: Awaited<ReturnType<typeof fixture>>, files = new Files(s.dot), loop = new FakeLoop(), records?: RawRecord[]) {
  const offline = async () => { throw new Error("本用例不读取外部消息") }
  const readRawInBatch = records ? async (ids: string[]) => ({ code: "OK" as const,
    records: records.filter(r => ids.includes(r.ref.id)), missing_refs: ids.filter(id => !records.some(r => r.ref.id === id)).map(id => ({ id })) }) : offline
  const host = new Orchestrator({ superdot: s.dot, files, clock: s.clock,
    loop, store: new MessageTools({ readPackage: async () => ({ code: "REF_NOT_FOUND" }), readRawInBatch, download: offline }),
    prompts: { router: "", worker: "" } })
  const http = new Http(host)
  async function pending(): Promise<NoticeItem[]> {
    const reply = await route(http, "GET", ["notifications"], { state: "pending" }, () => ({}))
    assert.equal(reply?.status, 200)
    return (reply.body as { items: NoticeItem[] }).items
  }
  const answer = (id: string, value: string) =>
    route(http, "POST", ["notifications", id, "handle"], {}, () => ({ answer: value }))!
  return { host, http, pending, answer }
}

test("记忆设置持久化，按时间策略等待后才邀请整理", async t => {
  const s = await fixture(t)
  const { host, http, pending } = openHost(s)
  const settings = (method: string, policy?: unknown) =>
    route(http, method, ["memory", "settings"], {}, () => policy)!
  const defaults = (await settings("GET")).body as { policy: Awaited<ReturnType<typeof host.memory.policy>> }
  assert.equal(defaults.policy.note_delay_minutes, 0)
  assert.equal(defaults.policy.review_count, 10)
  const policy = { ...defaults.policy, review_strategy: "time", review_days: 2, review_count: 1,
    note_delay_minutes: 5, habits: "实验报告先写结论。" }
  assert.equal((await settings("POST", { ...policy, review_days: 0 })).status, 400)
  assert.deepEqual((await settings("POST", policy)).body, { code: "OK", policy })
  assert.deepEqual(await openHost(s).host.memory.policy(), policy)
  await s.create("A")
  assert.equal((await s.note("A", "n")).code, "OK")
  s.setTime("2026-11-03T09:00:00Z")
  assert.deepEqual(await host.memory.requestMemoryReview({ notification_id: "early" }),
    { code: "OK", notification_id: null })
  s.setTime("2026-11-04T09:00:00Z")
  assert.equal((await host.memory.requestMemoryReview({ notification_id: "due" })).notification_id, "due")
  assert.equal((await pending()).find(item => item.id === "due")?.code, "MEMORY_REVIEW")
})

test("确认后只提交有本人原话的条目，工作台回读正式 Note 和 2/1 的完成统计", async t => {
  const s = await fixture(t)
  await s.create("A")
  const original = { ref: { id: "once" }, type: "text", source: "qq", account_id: "receiver", conversation_id: "class",
    message_id: "1", sender_id: "self", sender_is_confirmed_user: true, sent_at: "2026-11-01T10:00:00+08:00",
    reply_to_message_id: null, content: "这次限三行。" } as const
  const teacher = { ...original, ref: { id: "teacher" }, message_id: "2", sender_id: "teacher", sender_is_confirmed_user: false,
    content: "以后汇报都用学校模板。" }
  const longTerm = { ...original, ref: { id: "durable" }, message_id: "3", sent_at: "2026-11-01T12:30:00+08:00",
    content: "今后课堂汇报用短句。" }
  await s.note("A", "n-once", undefined, { content: "以后都限三行。老师建议使用学校模板。",
    evidence_refs: [{ kind: "message", id: "once" }, { kind: "message", id: "teacher" }] })
  await s.note("A", "n-durable", undefined, { content: "课堂汇报用短句。\n保留笔记原文。",
    evidence_refs: [{ kind: "message", id: "durable" }] })
  const { host, answer } = openHost(s, s.files, new FakeLoop(), [original, teacher, longTerm])
  const notification_id = "review-evidence"
  s.setTime("2026-11-09T09:00:00.000Z")
  assert.equal((await host.memory.requestMemoryReview({ notification_id })).code, "OK")
  const edit = { scope: "ability", ability_id: "slides", ability_title: "课堂汇报", entry_id: "wording", expected_text: null,
    text: "课堂汇报用短句。", note_ids: ["n-durable"], evidence: [{ note_id: "n-durable", kind: "message", id: "durable" }] }
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [edit] }), { code: "CONFLICT" })
  assert.equal((await answer(notification_id, "allow")).status, 200)
  const teacherEdit = { ...edit, entry_id: "template", text: teacher.content, note_ids: ["n-once"],
    evidence: [{ note_id: "n-once", kind: "message", id: "teacher" }] }
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [teacherEdit] }), { code: "INVALID_INPUT" })
  const unlinked = { ...edit, note_ids: ["n-once"], evidence: [{ note_id: "n-once", kind: "message", id: "durable" }] }
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [unlinked] }), { code: "INVALID_INPUT" })
  const { ability_title, ...withoutTitle } = edit
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [withoutTitle] }), { code: "CONFLICT" })

  const putRecord = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", async (kind: string, id: string, data: object) => {
    if (kind === "memory-review" && "state" in data && data.state === "completed") throw new Error("完成回执暂不可写")
    return putRecord(kind, id, data)
  })
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [edit] }), { code: "STORE_UNAVAILABLE" })
  assert.deepEqual(await host.memory.readMemoryReview({ notification_id }), {
    code: "OK", notification_id, state: "confirmed", note_ids: ["n-once", "n-durable"], remind_after: null, result: null,
  })

  const reopened = openHost(s)
  const result = { reviewed_count: 2, changed_entries: 1 }
  assert.deepEqual(await reopened.host.memory.finishMemoryReview({ notification_id, edits: [edit] }), {
    code: "OK", notification_id, state: "completed", result,
  })
  assert.deepEqual(await reopened.host.memory.finishMemoryReview({ notification_id, edits: [edit] }), {
    code: "REPLAYED", notification_id, state: "completed", result,
  })
  assert.deepEqual(await reopened.host.memory.finishMemoryReview({ notification_id, edits: [] }), { code: "CONFLICT" })
  const call = (...segments: string[]) => route(reopened.http, "GET", segments, { state: "handled" }, () => ({}))!
  const notices = (await call("notifications")).body as { items: { memory_review: unknown }[] }
  assert.deepEqual(notices.items[0]?.memory_review, { state: "completed", result })
  assert.deepEqual(await call("memory", "abilities"), { status: 200, body: { code: "OK", items: [{ ability_id: "slides", title: "课堂汇报" }] } })
  const reply = (await call("memory", "abilities", "slides")).body as { entries: { text: string; sources: unknown[] }[] }
  assert.deepEqual(reply.entries.map(entry => entry.text), [edit.text])
  assert.deepEqual(reply.entries[0].sources, [{ note_id: "n-durable", kind: "message", id: "durable", text: longTerm.content,
    sender: "self", occurred_at: longTerm.sent_at }])
  const note = (await call("memory", "notes", "n-once")).body as { note: Note }
  assert.equal(note.note.content, "以后都限三行。老师建议使用学校模板。")
})

test("场景例外引用同批或既有的一般规则，后续更改只更新例外", async t => {
  const s = await fixture(t)
  await s.create("A")
  const originals = [
    { id: "initial", content: "默认以待确认事项收尾，毕业答辩固定用致谢。", sent_at: start },
    { id: "update", content: "以后毕业答辩末页改成鸣谢。", sent_at: "2026-11-10T09:00:00Z" },
    { id: "global", content: "默认用中文，英文求职材料用英文。", sent_at: "2026-11-10T10:00:00Z" },
  ].map(({ id, ...message }): RawRecord => ({
    ...message, ref: { id }, type: "text", source: "qq", account_id: "self", conversation_id: "class",
    message_id: id, sender_id: "self", sender_is_confirmed_user: true, reply_to_message_id: null,
  }))
  async function submitNote(id: string) {
    const note_id = "n-" + id
    const refs = [{ kind: "message" as const, id }]
    assert.equal((await s.note("A", note_id, undefined, { content: "用户的长期要求", evidence_refs: refs })).code, "OK")
    return { note_ids: [note_id], evidence: refs.map(ref => ({ ...ref, note_id })) }
  }
  const initial = await submitNote("initial")
  const { host, answer } = openHost(s, s.files, new FakeLoop(), originals)
  const ability = { scope: "ability" as const, ability_id: "slides", ability_title: "演示文稿" }
  const general = { ...ability, entry_id: "closing", expected_text: null, text: "待确认事项", ...initial }
  const rule = { scope: "ability", ability_id: "slides", entry_id: "closing" } as const
  const exception = { applies_when: "毕业答辩", rule }
  const scoped = { scope: ability.scope, ability_id: ability.ability_id, entry_id: "defense-closing",
    expected_text: null, text: "致谢", exception, ...initial }
  s.setTime("2026-11-09T09:00:00Z")
  const first = { notification_id: "review-scoped-1" }
  assert.equal((await host.memory.requestMemoryReview(first)).code, "OK")
  assert.equal((await answer(first.notification_id, "allow")).status, 200)
  const finish = (notification_id: string, edits: unknown[]) => host.memory.finishMemoryReview({ notification_id, edits })
  assert.deepEqual(await finish(first.notification_id, [{ ...scoped, exception: { ...exception, applies_when: " " } }, general]),
    { code: "INVALID_INPUT" })
  assert.deepEqual(await finish(first.notification_id, [{ ...scoped, exception: { ...exception, rule: { ...rule, scope: "global" } } }, general]),
    { code: "INVALID_INPUT" })
  assert.deepEqual(await finish(first.notification_id, [scoped]), { code: "CONFLICT" })
  assert.deepEqual(await finish(first.notification_id, [scoped, general]), {
    code: "OK", ...first, state: "completed", result: { reviewed_count: 1, changed_entries: 2 },
  })

  const { http } = openHost(s)
  const readSlides = async () => (await http.abilities("slides")).body as { entries: MemoryEntry[] }
  const before = (await readSlides()).entries.find(entry => entry.entry_id === "closing")
  assert.equal(before?.text, "待确认事项")
  assert.equal(before.sources[0].text, originals[0].content)
  assert.match(await s.files.readMemoryAbility("slides"), /"applies_when":"毕业答辩","rule":"ability:slides:closing"} -->\n- 致谢/)

  s.setTime("2026-11-10T11:00:00Z")
  const update = await submitNote("update")
  const globalEvidence = await submitNote("global")
  s.setTime("2026-11-17T11:00:00Z")
  const second = { notification_id: "review-scoped-2" }
  assert.equal((await host.memory.requestMemoryReview(second)).code, "OK")
  assert.equal((await answer(second.notification_id, "allow")).status, 200)
  const generalGlobal = { scope: "global", entry_id: "language", expected_text: null, text: "使用中文", ...globalEvidence }
  const globalException = { applies_when: "英文求职材料", rule: { scope: "global", entry_id: "language" } }
  const scopedGlobal = { ...generalGlobal, entry_id: "job-language", text: "使用英文", exception: globalException }
  const edits = [
    { ...ability, entry_id: "defense-closing", expected_text: "致谢", text: "鸣谢", ...update },
    { ...ability, entry_id: "defense-speaker", expected_text: null, text: "以作者身份致谢", ...update,
      exception: { ...exception, rule: { ...rule, entry_id: "defense-closing" } } },
  ]
  assert.deepEqual(await finish(second.notification_id, edits), { code: "CONFLICT" })
  assert.deepEqual(await finish(second.notification_id, [{ ...scoped, ...update, entry_id: "duplicate-defense" }]),
    { code: "CONFLICT" })
  assert.deepEqual(await finish(second.notification_id, [edits[0], generalGlobal, scopedGlobal]), {
    code: "OK", ...second, state: "completed", result: { reviewed_count: 2, changed_entries: 3 },
  })
  const after = (await readSlides()).entries
  assert.deepEqual(after.find(entry => entry.entry_id === "closing"), before)
  const updated = after.find(entry => entry.entry_id === "defense-closing")
  assert.equal(updated?.text, "鸣谢")
  assert.deepEqual(updated.exception, exception)
  assert.deepEqual(updated.sources.map(source => source.text), originals.slice(0, 2).map(message => message.content))
  const { items } = (await http.memoryEntries()).body as { items: MemoryEntry[] }
  assert.deepEqual(items.filter(entry => entry.exception).map(entry => [entry.entry_id, entry.exception]), [["job-language", globalException]])
  const { markdown } = await host.readUserMemory()
  assert.match(markdown, /"applies_when":"英文求职材料","rule":"global:language"} -->\n- 使用英文/)
})

test("Dreamer 按本人原话时间撤回和恢复同一个例外", async t => {
  const s = await fixture(t)
  await s.create("A")
  const raw = (id: string, content: string, sent_at: string, sender_is_confirmed_user = true): RawRecord => ({
    ref: { id }, type: "text", source: "qq", account_id: "self", conversation_id: "class",
    message_id: id, sender_id: sender_is_confirmed_user ? "self" : "teacher", sender_is_confirmed_user,
    sent_at, reply_to_message_id: null, content,
  })
  const initial = raw("initial-exception", "课堂汇报末页用待确认事项，毕业答辩用致谢。", start)
  const withdrawn = raw("withdrawn", "以后毕业答辩也按一般规则。", "2026-11-05T09:00:00Z")
  const earlier = raw("earlier", "毕业答辩末页恢复用致谢。", "2026-11-04T09:00:00Z")
  const unrelated = raw("unrelated", "今后用学校模板。", "2026-11-06T09:00:00Z")
  const equal = raw("equal", "毕业答辩末页恢复用致谢。", "2026-11-05T17:00:00+08:00")
  const untimed = raw("untimed", "毕业答辩末页恢复用致谢。", "2026-11-06T09:00:00")
  const teacher = raw("teacher-restores", "毕业答辩末页恢复用致谢。", "2026-11-06T18:00:00Z", false)
  const restored = raw("restored", "今后毕业答辩末页恢复用致谢。", "2026-11-07T09:00:00Z")
  const laterWithdrawal = raw("later-withdrawal", "今后答辩不再使用例外，末页按一般规则。", "2026-11-08T09:00:00Z")
  const sameBatchRestore = raw("same-batch-restore", "毕业答辩末页还是恢复用致谢。", "2026-11-09T09:00:00Z")
  const { host, answer } = openHost(s, s.files, new FakeLoop(),
    [initial, withdrawn, earlier, unrelated, equal, untimed, teacher, restored, laterWithdrawal, sameBatchRestore])
  async function confirm(id: string, day: number, ...records: RawRecord[]) {
    const note_id = "n-" + id
    s.setTime(`2026-11-${day}T09:00:00Z`)
    assert.equal((await s.note("A", note_id, undefined, { content: "工单笔记", evidence_refs: records.map(record =>
      ({ kind: "message", id: record.ref.id })) })).code, "OK")
    s.setTime(`2026-11-${day + 7}T09:00:00Z`)
    assert.equal((await host.memory.requestMemoryReview({ notification_id: id })).code, "OK")
    assert.equal((await answer(id, "allow")).status, 200)
    return note_id
  }
  const finish = (id: string, edits: unknown[]) => host.memory.finishMemoryReview({ notification_id: id, edits })
  const completed = (id: string, changed_entries: number, code = "OK") => ({
    code, notification_id: id, state: "completed", result: { reviewed_count: 1, changed_entries },
  })
  const initialNote = await confirm("establish", 10, initial)
  const general = { scope: "ability", ability_id: "slides", ability_title: "演示文稿", entry_id: "closing",
    text: "待确认事项", expected_text: null, note_ids: [initialNote],
    evidence: [{ note_id: initialNote, kind: "message", id: initial.ref.id }] }
  const exception = { applies_when: "毕业答辩", rule: { scope: "ability", ability_id: "slides", entry_id: "closing" } }
  assert.deepEqual(await finish("establish", [general, { ...general, entry_id: "defense", text: "致谢", exception }]),
    completed("establish", 2))
  const state = (action: string, note_id: string) =>
    ({ scope: "ability", ability_id: "slides", entry_id: "defense", expected_text: "致谢", action, note_ids: [note_id] })
  const readException = async () => (await host.memory.listEntries()).find(entry => entry.entry_id === "defense")
  const withdrawal = state("deactivate", await confirm("withdraw", 12, withdrawn))
  assert.deepEqual(await finish("withdraw", [{ ...withdrawal, text: "待确认事项" }]), { code: "INVALID_INPUT" })
  assert.deepEqual(await finish("withdraw", [{ ...withdrawal, entry_id: "closing", expected_text: "待确认事项" }]),
    { code: "INVALID_INPUT" })
  assert.deepEqual(await finish("withdraw", [withdrawal]), completed("withdraw", 1))
  assert.equal((await readException())?.active, false)
  assert.match(await s.files.readMemoryAbility("slides"), /待确认事项/)
  assert.doesNotMatch(await s.files.readMemoryAbility("slides"), /致谢/)

  const earlierNote = await confirm("restore-earlier", 14, earlier, unrelated)
  const earlierEdit = state("reactivate", earlierNote)
  assert.deepEqual(await finish("restore-earlier", [earlierEdit]), { code: "INVALID_INPUT" })
  assert.deepEqual(await finish("restore-earlier", [{ ...earlierEdit,
    evidence: [{ note_id: earlierNote, kind: "message", id: earlier.ref.id }] }]), completed("restore-earlier", 0))
  for (const [id, day, record] of [["restore-equal", 16, equal], ["restore-untimed", 18, untimed]] as const) {
    assert.deepEqual(await finish(id, [state("reactivate", await confirm(id, day, record))]), completed(id, 0))
    assert.equal((await readException())?.active, false)
  }

  const latestNote = await confirm("restore", 20, teacher, restored)
  const latest = state("reactivate", latestNote)
  assert.deepEqual(await finish("restore", [{ ...latest,
    evidence: [{ note_id: latestNote, kind: "message", id: teacher.ref.id }] }]), { code: "INVALID_INPUT" })
  assert.deepEqual(await finish("restore", [latest]), completed("restore", 1))
  assert.deepEqual(await finish("withdraw", [withdrawal]), completed("withdraw", 1, "REPLAYED"))
  const current = await readException()
  assert.equal(current?.active, true)
  assert.equal(current.text, "致谢")
  assert.deepEqual(current.exception, exception)
  assert.ok([initial, withdrawn, restored].every(record => current.sources.some(source =>
    source.id === record.ref.id && source.text === record.content && source.occurred_at === record.sent_at)))
  assert.match(await s.files.readMemoryAbility("slides"), /致谢/)

  const recentNote = await confirm("same-batch", 22, laterWithdrawal, sameBatchRestore)
  const sameBatchEdit = { ...state("reactivate", recentNote),
    evidence: [{ note_id: recentNote, kind: "message", id: sameBatchRestore.ref.id }],
    history: [{ note_id: recentNote, kind: "message", id: laterWithdrawal.ref.id }] }
  assert.deepEqual(await finish("same-batch", [sameBatchEdit]), completed("same-batch", 0))
  assert.deepEqual(await finish("same-batch", [sameBatchEdit]), completed("same-batch", 0, "REPLAYED"))
  const reaffirmed = await readException()
  assert.equal(reaffirmed?.active, true)
  assert.ok(reaffirmed.sources.some(source => source.id === laterWithdrawal.ref.id))
  assert.ok(reaffirmed.sources.some(source => source.id === sameBatchRestore.ref.id))
  const prepared = state("deactivate", await confirm("user-correction", 23, laterWithdrawal))
  assert.equal((await host.memory.correctAbilityEntry("slides", "defense", "致谢", "鸣谢")).code, "OK")
  assert.deepEqual(await finish("user-correction", [prepared]), { code: "CONFLICT" })
  assert.deepEqual(await finish("user-correction", []), completed("user-correction", 0))
  const corrected = await readException()
  assert.deepEqual([corrected?.text, corrected?.active, corrected?.corrected_by_user], ["鸣谢", true, true])
})

test("宿主重启后只补未写入的条目，保留新保存的顶层正文和原统计", async t => {
  const s = await fixture(t)
  await s.create("A")
  const original = (id: string, content: string): RawRecord => ({
    ref: { id }, type: "text", source: "qq", account_id: "self", conversation_id: "class",
    message_id: id, sender_id: "self", sender_is_confirmed_user: true, sent_at: start,
    reply_to_message_id: null, content,
  })
  const originals = [original("language", "今后默认使用中文。"), original("style", "今后回答用短句。")]
  assert.equal((await s.note("A", "n-fixed", undefined, {
    content: "记录两项长期偏好。", evidence_refs: originals.map(record => ({ kind: "message", id: record.ref.id })),
  })).code, "OK")
  const first = openHost(s, s.files, new FakeLoop(), originals)
  const batch = { notification_id: "review-resume-writes" }
  s.setTime("2026-11-09T09:00:00.000Z")
  assert.equal((await first.host.memory.requestMemoryReview(batch)).code, "OK")
  assert.equal((await first.answer(batch.notification_id, "allow")).status, 200)
  assert.equal((await s.note("A", "n-next")).code, "OK")

  const edits = originals.map(({ ref, content }) => ({ scope: "global", entry_id: ref.id, expected_text: null,
    text: content, note_ids: ["n-fixed"], evidence: [{ note_id: "n-fixed", kind: "message", id: ref.id }] }))
  const request = { ...batch, edits }
  const putRecord = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "memory-entry" && id === "global:style") throw new Error("第二条暂不可写")
    return putRecord(kind, id, record)
  })
  assert.deepEqual(await first.host.memory.finishMemoryReview(request), { code: "STORE_UNAVAILABLE" })
  assert.deepEqual(await first.host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "confirmed", note_ids: ["n-fixed"], result: null, remind_after: null })
  assert.deepEqual((await first.host.memory.listEntries()).map(entry => entry.entry_id), ["language"])
  assert.deepEqual(await first.host.memory.finishMemoryReview({ ...batch, edits: [] }), { code: "CONFLICT" })

  const { markdown } = await first.host.readUserMemory()
  assert.match(markdown, /今后默认使用中文。/)
  assert.match(markdown, /今后回答用短句。/)
  const edited = "# 用户手写正文\n\n" + markdown
  assert.equal((await first.http.saveMemory({ expected_markdown: markdown, markdown: edited })).status, 200)

  const files = new Files(s.dot)
  const writes: string[] = []
  const write = files.putRecord.bind(files)
  t.mock.method(files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "memory-entry") writes.push(id)
    return write(kind, id, record)
  })
  const reopened = openHost(s, files)
  let dreamerRuns = 0
  await reopened.host.memory.start(async () => { dreamerRuns++ })
  await reopened.host.memory.stop()

  const result = { reviewed_count: 1, changed_entries: 2 }
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), { code: "OK", ...batch,
    state: "completed", note_ids: ["n-fixed"], result, remind_after: null })
  assert.equal(dreamerRuns, 0)
  assert.deepEqual(writes, ["global:style"])
  assert.equal((await reopened.host.readUserMemory()).markdown, edited)
  assert.deepEqual((await reopened.host.memory.listEntries()).map(entry => entry.text), originals.map(record => record.content))
  assert.deepEqual(await reopened.host.memory.finishMemoryReview(request), { code: "REPLAYED", ...batch, state: "completed", result })
  assert.deepEqual(await reopened.host.memory.finishMemoryReview({ ...batch, edits: [] }), { code: "CONFLICT" })
  assert.deepEqual(writes, ["global:style"])
})

test("工作台本人长期采纳老师意见时，来源保留首次接收的原话和时间", async t => {
  const s = await fixture(t)
  await s.create("A")
  const { host, answer } = openHost(s, s.files)
  const text = "以后我的课堂汇报都按老师的模板做。"
  const originalTime = "2026-11-02T18:05:00+08:00"
  const firstTime = "2026-11-02T16:00:00+08:00"
  const firstText = "以后我的课堂汇报都用通用模板。"
  s.setTime(firstTime)
  assert.equal((await host.action({ operation: "supplement", ticket_id: "A", operation_id: "first-template", text: firstText })).code, "ACCEPTED")
  const operation = { operation: "supplement", ticket_id: "A", operation_id: "user-template", text } as const
  s.setTime(originalTime)
  assert.equal((await host.action(operation)).code, "ACCEPTED")
  s.setTime("2026-11-10T09:00:00.000Z")
  assert.equal((await host.action(operation)).code, "REPLAYED")
  await s.note("A", "n-adoption", undefined, { content: "用户长期采纳学校模板。",
    evidence_refs: [{ kind: "operation", id: "first-template" }, { kind: "operation", id: "user-template" }] })
  const notification_id = "review-adoption"
  s.setTime("2026-11-17T09:00:00.000Z")
  assert.equal((await host.memory.requestMemoryReview({ notification_id })).code, "OK")
  assert.equal((await answer(notification_id, "allow")).status, 200)
  const ref = { note_id: "n-adoption", kind: "operation", id: "user-template" }
  const previous = { ...ref, id: "first-template" }
  assert.equal((await host.memory.finishMemoryReview({ notification_id, edits: [{ scope: "ability", ability_id: "slides",
    ability_title: "课堂汇报", entry_id: "template", expected_text: null, text: "课堂汇报用学校模板。",
    note_ids: [ref.note_id], evidence: [ref], history: [previous] }] })).code, "OK")
  assert.deepEqual((await host.memory.listEntries())[0]?.sources, [
    { ...ref, text, occurred_at: originalTime }, { ...previous, text: firstText, occurred_at: firstTime },
  ])
})

test("无长期偏好的确认批次以零变更完成，清单中的 Note 不再待整理", async t => {
  const s = await fixture(t)
  await s.create("A")
  assert.equal((await s.note("A", "n-only-once")).code, "OK")
  const { host, answer } = openHost(s)
  const notification_id = "review-no-edits"
  s.setTime("2026-11-09T09:00:00.000Z")
  assert.equal((await host.memory.requestMemoryReview({ notification_id })).code, "OK")
  assert.equal((await answer(notification_id, "allow")).status, 200)
  assert.deepEqual(await host.memory.finishMemoryReview({ notification_id, edits: [] }), {
    code: "OK", notification_id, state: "completed", result: { reviewed_count: 1, changed_entries: 0 },
  })
  assert.deepEqual(await host.memory.requestMemoryReview({ notification_id: "later-review" }), { code: "OK", notification_id: null })
})

test("从各工单的正式 note 节点按首次提交时间取数，含终止、并出及同单多轮", async t => {
  const s = await fixture(t)
  await s.create("A")
  await s.create("B")
  await s.create("C")
  assert.equal((await s.note("A", "n1")).code, "OK")
  s.setTime("2026-11-03T09:00:00.000Z")
  assert.equal((await s.note("A", "n1")).code, "REPLAYED")
  assert.equal((await s.note("A", "n1", "A/again")).code, "OK")
  assert.equal((await s.note("A", "n2")).code, "OK")
  assert.equal((await s.note("B", "n3")).code, "OK")
  await s.files.append("A", { node_id: "A/stop", kind: "stop", text: "终止",
    refs: [], created_at: s.clock() })
  await s.tickets.merge({ source_ticket_id: "B", target_ticket_id: "C", operation_id: "join" })
  await writeFile(s.files.notePath("orphan"), JSON.stringify({ note_id: "orphan" }))
  await s.files.append("C", { node_id: "C/input", kind: "input", text: "参考资料",
    refs: [{ kind: "note", id: "orphan" }], created_at: s.clock() })
  const reopened = new Files(s.dot)
  assert.deepEqual(await reopened.listCommittedNotes({}), { code: "OK", items: [
    { note_id: "n1", ticket_id: "A", node_id: "A/n1", committed_at: start },
    { note_id: "n2", ticket_id: "A", node_id: "A/n2", committed_at: "2026-11-03T09:00:00.000Z" },
    { note_id: "n3", ticket_id: "B", node_id: "B/n3", committed_at: "2026-11-03T09:00:00.000Z" },
  ] })
})

test("空集合与九份不提醒，第十份只产生一条带同意、稍后选项的工作台待办", async t => {
  const s = await fixture(t)
  const { host, pending } = openHost(s)
  const request = (notification_id: string) => host.memory.requestMemoryReview({ notification_id })
  assert.deepEqual(await request("empty"), { code: "OK", notification_id: null })
  await s.create("A")
  for (let i = 1; i <= 9; i++) assert.equal((await s.note("A", "n" + i)).code, "OK")
  assert.deepEqual(await request("nine"), { code: "OK", notification_id: null })
  assert.deepEqual(await pending(), [])
  assert.equal((await s.note("A", "n10")).code, "OK")
  assert.deepEqual(await Promise.all([request("review-1"), request("review-2")]), [
    { code: "OK", notification_id: "review-1" }, { code: "REPLAYED", notification_id: "review-1" },
  ])
  const items = await pending()
  assert.equal(items.length, 1)
  assert.equal(items[0].id, "review-1")
  assert.equal(items[0].origin, "Dreamer")
  assert.deepEqual(items[0].options, [{ value: "allow", label: "同意" }, { value: "later", label: "稍后" }])
  assert.deepEqual(await host.memory.readMemoryReview({ notification_id: "review-1" }), {
    code: "OK", notification_id: "review-1", state: "pending", note_ids: [], result: null, remind_after: null,
  })
})

test("运行中在首次正式提交满 168 小时唤醒；关机期间到期则在启动时补发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const s = await fixture(t)
  await s.create("A")
  assert.equal((await s.note("A", "n1")).code, "OK")
  const first = openHost(s)
  s.setTime("2026-11-09T08:59:59.999Z")
  await first.host.memory.start()
  assert.deepEqual(await first.pending(), [])
  s.setTime("2026-11-09T09:00:00.000Z")
  t.mock.timers.tick(1)
  await first.host.memory.stop()
  const [invite] = await first.pending()
  assert.ok(invite)

  const reopened = openHost(s)
  await reopened.host.memory.start()
  assert.deepEqual((await reopened.pending()).map(n => n.id), [invite.id])
  await reopened.host.memory.stop()

  const offline = await fixture(t)
  await offline.create("B")
  assert.equal((await offline.note("B", "older")).code, "OK")
  offline.setTime("2026-11-10T12:00:00.000Z")
  const afterDowntime = openHost(offline)
  await afterDowntime.host.memory.start()
  assert.equal((await afterDowntime.pending()).length, 1)
  await afterDowntime.host.memory.stop()
})

test("同意时固定清单；工作台写 handled 中断后，重启和答复重投保留原批次", async t => {
  const s = await fixture(t)
  await s.create("A")
  await s.note("A", "n1")
  s.setTime("2026-11-09T09:00:00.000Z")
  const first = openHost(s, s.files)
  await first.host.memory.start()
  const [invite] = await first.pending()
  await s.note("A", "n2")
  const original = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "notice" && "state" in record && record.state === "handled") throw new Error("模拟通知回执中断")
    return original(kind, id, record)
  })
  await assert.rejects(first.answer(invite.id, "allow"), /模拟通知回执中断/)
  await first.host.memory.stop()
  const reopened = openHost(s)
  const batch = { notification_id: invite.id }
  const confirmed = { code: "OK", ...batch, state: "confirmed", note_ids: ["n1", "n2"], result: null, remind_after: null }
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), confirmed)
  await s.note("A", "n3")
  await reopened.host.memory.start()
  assert.deepEqual(await reopened.pending(), [])
  assert.equal((await reopened.answer(invite.id, "later")).status, 409)
  const handled = { id: invite.id, state: "handled" }
  assert.deepEqual(await reopened.answer(invite.id, "allow"), { status: 200, body: { code: "REPLAYED", ...handled } })
  assert.deepEqual(await reopened.host.memory.receiveNotificationReceipt({ ...batch, state: "handled", answer: "allow" }), { code: "REPLAYED" })
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), confirmed)
  assert.deepEqual(await reopened.host.memory.requestMemoryReview({ notification_id: "next" }), { code: "REPLAYED", ...batch })
  assert.deepEqual(await reopened.pending(), [])
  await reopened.host.memory.stop()
})

test("稍后从首次答复起满 24 小时才重新邀请，重启、重投及新增 Note 均保留到期时刻", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const s = await fixture(t)
  await s.create("A")
  for (let i = 1; i <= 10; i++) await s.note("A", "n" + i)
  const first = openHost(s)
  await first.host.memory.start()
  const [invite] = await first.pending()
  const batch = { notification_id: invite.id }
  s.setTime("2026-11-02T11:00:00.000Z")
  assert.deepEqual(await first.answer(invite.id, "later"), {
    status: 200, body: { code: "OK", id: invite.id, state: "handled" },
  })
  await first.host.memory.stop()
  s.setTime("2026-11-03T10:59:59.999Z")
  const reopened = openHost(s)
  await reopened.host.memory.start()
  await s.note("A", "extra")
  assert.deepEqual(await reopened.host.memory.requestMemoryReview({ notification_id: "early" }), { code: "OK", notification_id: null })
  assert.deepEqual(await reopened.answer(invite.id, "later"), {
    status: 200, body: { code: "REPLAYED", id: invite.id, state: "handled" },
  })
  assert.deepEqual(await reopened.host.memory.receiveNotificationReceipt({ ...batch, state: "handled", answer: "later" }), { code: "REPLAYED" })
  assert.deepEqual(await reopened.host.memory.readMemoryReview(batch), {
    code: "OK", ...batch, state: "deferred", note_ids: [], result: null, remind_after: "2026-11-03T11:00:00.000Z",
  })
  assert.deepEqual(await reopened.pending(), [])
  s.setTime("2026-11-03T11:00:00.000Z")
  t.mock.timers.tick(1)
  await reopened.host.memory.stop()
  const next = await reopened.pending()
  assert.equal(next.length, 1)
  assert.notEqual(next[0].id, invite.id)
  assert.equal((await reopened.answer(next[0].id, "allow")).status, 200)
  const confirmed = await reopened.host.memory.readMemoryReview({ notification_id: next[0].id })
  assert.equal(confirmed.code, "OK")
  assert.deepEqual(confirmed.note_ids, ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8", "n9", "n10", "extra"])
})

test("确认后发布第十份 Note 时，运行中的宿主即时发出整理邀请", async t => {
  const s = await fixture(t)
  await s.create("A")
  for (let i = 1; i <= 9; i++) await s.note("A", "n" + i)
  await s.files.append("A", { node_id: "A/result", kind: "result", text: "课程材料已整理。", refs: [], created_at: start })
  const loop = new FakeLoop({ note: [async ({ binding, tool }) => {
    assert.equal(binding.result_node_id, "A/result")
    assert.deepEqual(await tool("publishConfirmedNote", { content: "课程材料已整理并获确认。" }), { code: "OK" })
  }] })
  const { host, pending } = openHost(s, s.files, loop)
  await host.memory.start()
  t.after(async () => {
    await host.stopConfirmedNotes()
    await host.memory.stop()
  })
  const invitations = async () => (await pending()).filter(notice => notice.code === "MEMORY_REVIEW")
  assert.deepEqual(await invitations(), [])
  assert.equal((await host.confirm({ operation: "confirm", operation_id: "done", ticket_id: "A", node_id: "A/result" })).code, "OK")
  await host.waitForConfirmedNotes()
  assert.equal((await invitations()).length, 1)
})

test("延期已保存但工作台回执中断，启动时收起旧待办；到期后恢复的数据不足十份须继续等待", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const s = await fixture(t)
  await s.create("A")
  await s.create("B")
  for (let i = 1; i <= 9; i++) await s.note("A", "n" + i)
  await s.note("B", "n10")
  const first = openHost(s, s.files)
  await first.host.memory.start()
  const [invite] = await first.pending()
  const write = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", async (kind: string, id: string, record: object) => {
    if (kind === "notice") throw new Error("模拟通知回执中断")
    return write(kind, id, record)
  })
  await assert.rejects(first.answer(invite.id, "later"), /模拟通知回执中断/)
  await first.host.memory.stop()
  // 用仅有 A 的工单副本恢复宿主，覆盖到期时待整理集合已变化的情况。
  await rename(s.files.ticketPath("B"), join(s.dot, "B.jsonl"))
  s.setTime("2026-11-03T08:59:59.999Z")
  const recovered = openHost(s)
  await recovered.host.memory.start()
  assert.deepEqual(await recovered.pending(), [])
  assert.equal((await recovered.answer(invite.id, "later")).status, 200)
  s.setTime("2026-11-03T09:00:00.000Z")
  t.mock.timers.tick(1)
  await recovered.host.memory.stop()
  assert.deepEqual(await recovered.pending(), [])
})

test("首次延期时批次暂不可写，异答复冲突，跨进程原样重投仍从首次答复计时", async t => {
  const s = await fixture(t)
  await s.create("A")
  await s.note("A", "n1")
  s.setTime("2026-11-09T09:00:00.000Z")
  const first = openHost(s, s.files)
  await first.host.memory.start()
  const [invite] = await first.pending()
  const write = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", (kind: string, id: string, record: object) => {
    if (kind === "memory-review") throw new Error("模拟批次存储不可写")
    return write(kind, id, record)
  })
  await assert.rejects(first.answer(invite.id, "later"), /模拟批次存储不可写/)
  await first.host.memory.stop()
  const retry = openHost(s)
  s.setTime("2026-11-09T12:00:00.000Z")
  assert.equal((await retry.answer(invite.id, "allow")).status, 409)
  const outcome = { notification_id: invite.id, state: "handled" as const }
  await assert.rejects(retry.host.memory.receiveNotificationReceipt({ ...outcome, answer: "allow" }), /CONFLICT/)
  assert.deepEqual(await retry.host.memory.receiveNotificationReceipt({ ...outcome, answer: "later" }), { code: "OK" })
  assert.equal((await retry.answer(invite.id, "later")).status, 200)
  const saved = await retry.host.memory.readMemoryReview({ notification_id: invite.id })
  assert.equal(saved.code, "OK")
  assert.equal(saved.remind_after, "2026-11-10T09:00:00.000Z")
})

test("工作台完成回执写入失败后持续运行，到期列表中只有新邀请", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const s = await fixture(t)
  await s.create("A")
  await s.note("A", "n1")
  s.setTime("2026-11-09T09:00:00.000Z")
  const app = openHost(s, s.files)
  await app.host.memory.start()
  const [old] = await app.pending()
  const write = s.files.putRecord.bind(s.files)
  const fault = t.mock.method(s.files, "putRecord", (kind: string, id: string, record: object) => {
    if (kind === "notice") throw new Error("模拟通知回执中断")
    return write(kind, id, record)
  })
  await assert.rejects(app.answer(old.id, "later"), /模拟通知回执中断/)
  fault.mock.restore()
  assert.deepEqual(await app.pending(), [])
  s.setTime("2026-11-10T09:00:00.000Z")
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  await app.host.memory.stop()
  const items = await app.pending()
  assert.equal(items.length, 1)
  assert.notEqual(items[0].id, old.id)
})

test("两张工单交错发布 Note 时，清单对应同一次正式提交边界", async t => {
  const s = await fixture(t)
  await s.create("A")
  await s.create("B")
  const writes = new EventEmitter()
  const publishingA = once(writes, "publishing A")
  const releaseA = once(writes, "release A")
  const publishedFileB = once(writes, "published B file")
  const renameFile = fs.rename.bind(fs)
  t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === s.files.ticketPath("A")) {
      writes.emit("publishing A")
      await releaseA
    }
    await renameFile(...args)
    if (args[1] === s.files.notePath("b")) writes.emit("published B file")
  })
  const a = s.note("A", "a")
  await publishingA
  const snapshot = s.files.listCommittedNotes()
  const b = s.note("B", "b")
  await publishedFileB
  writes.emit("release A")
  const result = await snapshot
  assert.deepEqual((await Promise.all([a, b])).map(r => r.code), ["OK", "OK"])
  assert.equal(result.code, "OK")
  assert.deepEqual(result.items.map(r => r.note_id), ["a"])
})

test("工作台和来源回执共用首次同意的固定清单，异答复不会占用原答复", async t => {
  const s = await fixture(t)
  await s.create("A")
  await s.note("A", "n1")
  s.setTime("2026-11-09T09:00:00.000Z")
  const app = openHost(s, s.files)
  await app.host.memory.start()
  const [invite] = await app.pending()
  const batch = { notification_id: invite.id }
  const allow = { ...batch, state: "handled" as const, answer: "allow" }
  const write = s.files.putRecord.bind(s.files)
  t.mock.method(s.files, "putRecord", (kind: string, id: string, record: object) => {
    if (kind === "memory-review") throw new Error("模拟清单写入中断")
    return write(kind, id, record)
  })
  await assert.rejects(app.host.memory.receiveNotificationReceipt(allow), /模拟清单写入中断/)
  await app.host.memory.stop()
  await s.note("A", "n2")
  const reopened = openHost(s)
  assert.equal((await reopened.answer(invite.id, "later")).status, 409)
  assert.equal((await reopened.answer(invite.id, "allow")).status, 200)
  const confirmed = await reopened.host.memory.readMemoryReview(batch)
  assert.equal(confirmed.code, "OK")
  assert.deepEqual(confirmed.note_ids, ["n1"])
})
