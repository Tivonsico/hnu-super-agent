// 真实 DSH + 模型；12 个连续样本共用一个数据目录与 Router，消息原件使用虚构数据。
import assert from "node:assert/strict"
import { FakeStore, makeOrchestrator, MODEL, textRecord } from "./harness.mjs"
import { Http } from "../src/http.ts"
import { routerSessionId } from "../src/ids.ts"
import { Tracer, traceLoop } from "../test/trace.ts"

const trace = new Tracer()
const store = new FakeStore()
const { o, superdot, dispose } = await makeOrchestrator(store, (loop) => traceLoop(loop, trace))
const http = new Http(o)
const turns = (role) => trace.events.filter((e) => e.kind === "delivery" && e.target === role).map((e) => e.detail)
const ended = () => trace.events.filter((e) => e.kind === "turn_end")
let from = 0
let n = 0
const send = async (batch_id, messages, old = []) => {
  const added = Object.entries(messages).map(([id, content]) => {
    const raw = "raw-" + id
    store.packages[id] = [raw]
    store.records[raw] = textRecord(raw, content, new Date(Date.UTC(2026, 11, 19, 1, n++)).toISOString(), {
      account_id: "school",
      conversation_id: "course",
      message_id: raw,
      sender_id: "teacher",
      reply_to_message_id: null,
      package_role: "trigger",
    })
    return { id }
  })
  const package_refs = [...old.map((id) => ({ id })), ...added]
  const result = await http.notify({ batch_id, package_refs })
  assert.equal(result.body.code, "OK")
  return { batch_id, package_refs }
}
const tickets = () => o.listTickets()
const find = async (id) => (await tickets()).find((t) => t.package_refs.some((ref) => ref.id === id))
const refs = (t) => t?.package_refs.map((ref) => ref.id)
const result = (t) => t?.nodes.findLast((node) => node.kind === "result")?.text
const review = async (id) =>
  (await o.listNotifications("pending")).find((n) => n.code === "ROUTE_REVIEW" && n.package_ref.id === id)
const check = async (label, test) => {
  await o.waitForPackageWork()
  const errors = (await o.listNotifications("pending")).filter((n) => n.code === "ERROR")
  assert.deepEqual(errors, [])
  await test()
  const events = trace.events.slice(from)
  const steps = events
    .filter((e) => e.kind === "tool")
    .map((e) => [e.title.slice(3), e.detail.arguments, e.detail.result?.code, e.detail.result?.remaining])
  const replies = events.filter((e) => e.kind === "turn_end").map((e) => [e.actor, e.detail.text])
  assert.ok(
    ended().every((e) => e.ok),
    "存在异常结束的回合",
  )
  console.log("✓", JSON.stringify({ label, steps, replies }))
  from = trace.events.length
}
console.log("model", MODEL)
try {
  const first = await send("b01", {
    p01: "请写一条给新生的图书馆参观通知，周五下午三点在南门集合，带学生证。只交付通知正文。",
    p02: "更正：上述图书馆参观的集合地点改为北门，时间改为周五下午四点，其他要求不变。",
    p03: "请另外写一句实验室节电标语，提醒最后离开的人关灯。只要标语，不超过18字。",
  })
  await check("01 同批更正与独立事项", async () => {
    const a = await find("p01"),
      b = await find("p03")
    assert.deepEqual(refs(a), ["p01", "p02"])
    assert.deepEqual(refs(b), ["p03"])
    for (const text of [a.nodes[0].text, result(a)]) {
      assert.match(text, /北门/)
      assert.match(text, /四点|4点|16[:：时]|4[:：]00/)
      assert.match(text, /学生证/)
      assert.doesNotMatch(text, /南门/)
    }
    assert.match(result(b), /灯/)
  })
  await send("b02", {
    p04: "请另写一条给毕业班的图书馆参观通知，周一上午九点东门集合，需带校友卡。与新生参观分开发布。",
  })
  await check("02 近似主题独立验收", async () => {
    const t = await find("p04")
    assert.deepEqual(refs(t), ["p04"])
    assert.match(result(t), /东门/)
    assert.doesNotMatch(result(t), /北门|学生证/)
  })
  await send("b03", {
    p05: "请修改新生的图书馆参观通知，集合地点改为西门，其他要求不变。",
    p06: "新生图书馆参观还要带笔记本，请补进同一条通知。",
  })
  await check("03 跨批两包追加一次", async () => {
    const t = await find("p01")
    assert.doesNotMatch(ended().findLast(e => e.actor === "router").detail.text, /节电|标语|毕业班/)
    assert.deepEqual(refs(t), ["p01", "p02", "p05", "p06"])
    assert.equal(t.nodes.filter((n) => n.kind === "input").length, 1)
    assert.match(result(t), /西门/)
    assert.match(result(t), /笔记本/)
    assert.doesNotMatch(result(t), /北门|校友卡/)
  })
  await send("b04", {
    p07: "转发：校园摄影赛开放自愿报名，有兴趣的同学可以参加。",
    p08: "校园摄影赛的报名截止时间为下周二晚八点，自愿参加。",
    p09: "另请把会议室的 12 排座椅、每排 8 把换算成座椅总数，只回复数字。",
  })
  let card
  await check("04 先分组再问，未答不挡派工", async () => {
    card = await review("p07")
    assert.deepEqual(refs(card), ["p07", "p08"])
    assert.equal(result(await find("p09")), "96")
  })
  await send("b05", { p10: "补充转发校园摄影赛的投稿说明：每人最多交两张照片，仍为自愿参加。" })
  await check("05 新材料加入原卡", async () => {
    const item = await review("p07")
    assert.equal(item.id, card.id)
    assert.deepEqual(refs(item), ["p07", "p08", "p10"])
    assert.equal(await find("p10"), undefined)
  })
  assert.equal((await o.handleNotification(card.id, "create")).code, "OK")
  await check("06 答复后整组唤醒", async () => {
    const t = await find("p07")
    assert.deepEqual(refs(t), ["p07", "p08", "p10"])
    assert.match(t.nodes[0].text, /两张|2张|两幅|2幅/)
    assert.match(result(t), /两张|2张|两幅|2幅/)
    assert.match(result(t), /自愿|有兴趣/)
  })
  await send("b06", {
    p11: "转发：下月有一个自愿参加的诗歌朗诵会，有兴趣可以看看。",
    p12: "诗歌朗诵会只接受个人报名，参加与否完全自愿。",
  })
  await check("07 忽略仅由用户决定", async () => {
    const item = await review("p11")
    assert.deepEqual(refs(item), ["p11", "p12"])
    assert.equal((await o.handleNotification(item.id, "ignore")).code, "OK")
    assert.deepEqual(await o.packageStatus(["p11", "p12"]), { p11: "ignored", p12: "ignored" })
  })
  await send("b06a", {
    p17: "请写一份志愿者培训开场白，主题是为视障读者提供帮助，不超过80字。",
    p18: "志愿者培训开场白请用问句开头，并提醒大家先征求读者同意。",
  })
  await o.waitForPackageWork()
  const count = ended().length
  assert.equal((await http.notify(first)).body.code, "REPLAYED")
  await check("08 培训开场白融合与首批重投", async () => {
    assert.equal(ended().length, count)
    const t = await find("p17")
    assert.deepEqual(refs(t), ["p17", "p18"])
    assert.match(result(t), /^[^。！]*？/)
    assert.ok([...result(t)].length <= 80)
    assert.match(result(t), /同意|意愿|愿意|允许/)
  })
  await send("b07", { p13: "请编写计算机网络实验一的验收清单，内容是检查网线连通和记录丢包率，每项一句。" })
  await send("b08", {
    p14: "计算机网络实验二独立验收。请写一份验收清单，分别检查路由表和截取路径跟踪结果，各用一句。",
  })
  await check("09 忙时独立批次排队", async () => {
    assert.deepEqual(
      turns("router")
        .slice(-2)
        .map((t) => refs(t.binding)),
      [["p13"], ["p14"]],
    )
    for (const id of ["p13", "p14"]) {
      const text = result(await find(id))
      assert.equal(text.match(/[。！？]/g)?.length, 2, text)
    }
    assert.match(result(await find("p13")), /丢包/)
    assert.deepEqual(refs(await find("p14")), ["p14"])
    assert.match(result(await find("p14")), /路由表/)
  })
  await send("b09", { p15: "网络实验一刚才那份清单加一项：记录网卡型号，原有两项保留。" })
  await check("10 相似工单精确回指", async () => {
    const t = await find("p13")
    assert.deepEqual(refs(t), ["p13", "p15"])
    assert.match(result(t), /网卡/)
    assert.match(result(t), /丢包/)
    assert.match(result(t), /网线/)
    assert.doesNotMatch(result(t), /路由表/)
  })
  await send("b10", { p19: "请将之前的实验室节电标语改成两句押韵的短句，同时提醒关灯、关空调。" }, ["p13", "p14"])
  await check("11 新旧混合，只修改节电标语", async () => {
    assert.equal((await tickets()).length, 8)
    assert.deepEqual(refs(await find("p03")), ["p03", "p19"])
    assert.match(result(await find("p03")), /空调/)
    assert.equal((await o.handleNotification(card.id, "create")).code, "REPLAYED")
  })
  await send("b11", { p16: "请将毕业班的图书馆参观通知改成周一十点，保留原集合地点和证件要求。只交新版。" })
  await check("12 长会话不串入新生要求", async () => {
    const t = await find("p04")
    assert.deepEqual(refs(t), ["p04", "p16"])
    assert.match(result(t), /东门/)
    assert.match(result(t), /周一|星期一/)
    assert.match(result(t), /十点|10[点时:：]/)
    assert.match(result(t), /校友卡/)
    assert.doesNotMatch(result(t), /西门|笔记本|学生证/)
    assert.ok(turns("router").every((t) => t.sessionId === routerSessionId(superdot) && t.mode === "queue"))
    assert.equal(turns("worker").length, 12)
  })
  assert.equal(turns("router").filter((t) => !t.binding.notification).length, 12)
  assert.equal(turns("router").filter((t) => t.binding.notification).length, 1)
  assert.equal(ended().length, 25)
  assert.equal((await tickets()).flatMap((t) => t.nodes).filter((n) => n.kind === "result").length, 12)
  console.log("12/12")
} finally {
  await dispose()
}
