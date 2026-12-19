import { rm } from "node:fs/promises"
import type { Reply } from "../../src/http.ts"
import { SessionId } from "@deepseek-ai/dsh-session"
import { key, newTicketId, routerSessionId } from "../../src/ids.ts"
import { bootLiveEnv, tracedHttp } from "../trace.ts"
import type { BenchCase, BenchRecord } from "../types.ts"
import { attachTurn, createTurn, readBatch, type Turn } from "../fake-loop.ts"
import { lastResultText, makeCoreEnv, snapOf, type ScenarioFn } from "./scenario.ts"

// 输入按固定顺序生成，包号不编码目标工单。每轮换序，始终同时保留两组相近任务。
function workload(c: BenchCase) {
  const topics = c.input.params!.topics as string[]
  const names = topics.flatMap(topic => ["甲班", "乙班"].map(group => `${topic}（${group}）`))
  const records: BenchRecord[] = [], packages: Record<string, string[]> = {}
  const message = (content: string) => {
    const id = key("long-router", records.length)
    packages[id] = ["m-" + id]
    records.push({ id: "m-" + id, type: "text", content, sender_id: "course-office",
      sent_at: new Date(Date.UTC(2026, 8, 1, 1, records.length * 10)).toISOString() })
    return id
  }
  const review = [message("转发：校园自然摄影展自愿报名，有兴趣的同学可以关注。"),
    message("转发：校友读书会开放自愿报名，感兴趣的同学可自行参加。")]
  const waves = Array.from({ length: 5 }, (_, round) => names.map((_, i) => {
    const target = (i * 5 + round * 7) % names.length
    const room = `H${round + 1}${String(target + 1).padStart(2, "0")}`
    const subject = names[target]
    const refs = [message(round === 0
      ? `请为${subject}单独写一句集合通知，周五下午三点在${room}教室集合，带学生证。只交付正文。各班各活动独立发布。`
      : `请只修改之前的${subject}集合通知，集合教室改为${room}，保留时间和证件要求，只交付最新的一句话。`)]
    if (round % 2 === 0) refs.push(message(`${subject}的这版集合通知再加一句提醒：请准时到场。与集合安排合写，仍只需一句话。`))
    return { target, room, refs }
  }))
  const extra = message("补充转发：校园自然摄影展自愿报名，每人最多提交三张照片。")
  return { fixture: { ...c, input: { packages, records } }, names, waves, review, extra }
}

type Live = Awaited<ReturnType<typeof bootLiveEnv>>
async function compact({ ctx, superdot }: Live, n: number) {
  const id = SessionId(routerSessionId(superdot))
  const handle = await ctx.agents.resume({ resumeSessionId: id })
  try {
    const agent = handle.agent
    const before = agent.session.surface.nodes.length
    const result = await ctx.compaction.compactNow(agent, AbortSignal.timeout(120_000))
    await ctx.sessionPersistence.flush()
    const events = agent.session.snapshotEvents()
    const summaries = events.filter(e => e.type === "compaction/summary").length
    const end = events.findLast(e => e.type === "compaction/end")
    const after = agent.session.surface.nodes.length
    return { before, after, summaries, ok: !!result && summaries >= n && !!end && !end.data.error && after < before }
  } finally { await handle.dispose() }
}

const code = ({ body }: Reply) => (body as { code?: string }).code

const longRouter: ScenarioFn = async (c, t, mode) => {
  const { fixture, names, waves, review, extra } = workload(c)
  const initial = names.map((_, i) => waves[0].find(b => b.target === i)!.refs[0])
  // 离线仅检查派发、引用与回执，不模拟压缩或对模型判断打分。
  const ask: Turn = async ctx => {
    await readBatch(ctx)
    for (const id of review) await ctx.tool("recordNotification", { package_ids: [id], content: "是否跟进？",
      options: [{ value: "create", label: "建单" }, { value: "ignore", label: "忽略" }] })
  }
  const extend: Turn = async ctx => {
    await readBatch(ctx)
    await ctx.tool("readPackage", { package_id: review[0] })
    const card = ctx.binding.pending_reviews.find((n: any) => n.package_refs[0].id === review[0])
    await ctx.tool("extendReview", { notification_id: card.notification_id, package_ids: [extra] })
  }
  const script = [ask, ...waves.flatMap((wave, r) => wave.map(({ target }) => r
    ? attachTurn(newTicketId(initial[target])) : createTurn(newTicketId(initial[target]), names[target]))),
    extend, createTurn(newTicketId(review[0]), "校园自然摄影展")]
  const env = mode === "live" ? await bootLiveEnv(fixture, t) : await makeCoreEnv(fixture, t, { router: script })
  const { o, http } = env
  const expected = names.map(() => [] as string[])
  const order: string[][] = []
  const deliveries = (role: string) => t.events.filter(e => e.kind === "delivery" && e.target === role)
    .map(e => e.detail as { sessionId: string; mode: string; binding: { package_refs: { id: string }[] } })
  const post = async (batch_id: string, ids: string[], replay = false) => {
    const body = { batch_id, package_refs: ids.map(id => ({ id })) }
    const res = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", body)
    if (res.status !== 200 || code(res) !== (replay ? "REPLAYED" : "OK")) throw new Error(`接管异常：${batch_id}`)
  }
  const pending = async () => (await o.listNotifications("pending")).filter(n => n.code === "ROUTE_REVIEW")
  try {
    order.push(review)
    await post("interest", review)
    await o.waitForPackageWork()
    const cards = await pending()
    const [a, b] = review.map(id => cards.find(n => n.package_ref?.id === id))
    t.check("两个自愿活动分别询问，不擅自办理", !!a && !!b && cards.length === 2 && !(await o.listTickets()).length)
    if (!a || !b) return await snapOf(o)
    for (const [r, wave] of waves.entries()) {
      for (const [i, { target, refs }] of wave.entries()) {
        expected[target].push(...refs)
        order.push(refs)
        await post(`wave-${r}-${i}`, r && !i ? [initial[0], ...refs] : refs)
      }
      await o.waitForPackageWork()
      const tickets = await o.listTickets()
      const wrong: string[] = [], stale: string[] = []
      for (const { target, room } of wave) {
        const tk = tickets.find(ticket => ticket.ticket_id === newTicketId(initial[target]))
        const nodes = tk?.nodes.filter(n => n.kind === "input" || n.kind === "requirement") ?? []
        if (!tk || nodes.length !== r + 1 || JSON.stringify(tk.package_refs.map(p => p.id)) !== JSON.stringify(expected[target]) ||
          nodes.some((node, j) => JSON.stringify(node.refs.filter(ref => ref.kind === "package").map(ref => ref.id)) !==
            JSON.stringify(waves[j].find(v => v.target === target)!.refs))) wrong.push(names[target])
        if (mode === "live") {
          const text = lastResultText(tk)
          if (tk?.nodes.filter(n => n.kind === "result").length !== r + 1 || !text.includes(room) || !text.includes("学生证") ||
            !/周五|星期五/.test(text) || !/三点|3点|15[:：时]|3[:：]00/.test(text) ||
            (text.match(/H\d{3}/g) ?? []).some(code => code !== room)) stale.push(`${names[target]} → ${text}`)
        }
      }
      t.check(`第 ${r + 1} 轮：12 单逐包核对归属，每组仅登记一次`, tickets.length === names.length && !wrong.length, wrong.join("、"))
      if (mode === "live") t.check(`第 ${r + 1} 轮：新教室、原时间与证件均正确，无过期教室`, !stale.length, stale.join("；"))
      if (r < waves.length - 1 && "ctx" in env) {
        const checkpoint = await compact(env, r + 1)
        t.note(`第 ${r + 1} 次 DSH 原生压缩`, `上下文节点 ${checkpoint.before} → ${checkpoint.after}`, checkpoint)
        t.check(`第 ${r + 1} 次压缩已写入摘要并缩短上下文`, checkpoint.ok)
      }
    }
    await post("wave-0-0", waves[0][0].refs, true)
    order.push([extra])
    await post("more", [extra])
    await o.waitForPackageWork()
    const open = await pending()
    const extended = open.find(n => n.id === a.id)
    t.check("跨轮补包仍共用原卡，不增加重复提问", open.length === 2 && extended?.package_refs?.map(ref => ref.id).join() === [review[0], extra].join())
    const reply = (id: string, answer: string) => tracedHttp(http, t, "user", "POST", `/notifications/${id}/handle`, { answer })
    const ignored = await reply(b.id, "ignore")
    order.push([review[0], extra])
    const accepted = await reply(a.id, "create")
    await o.waitForPackageWork()
    const again = await reply(a.id, "create")
    await o.waitForPackageWork()
    const created = await o.getTicket(newTicketId(review[0]))
    const state = await o.packageStatus([...review, extra])
    t.check("选择忽略仅影响读书会；摄影展整组建单，重复答复不重复办理", code(ignored) === "OK" && code(accepted) === "OK" &&
      code(again) === "REPLAYED" && state[review[1]] === "ignored" && created?.package_refs.map(ref => ref.id).join() === [review[0], extra].join() &&
      (await o.listTickets()).length === names.length + 1 && !(await pending()).length)
    const router = deliveries("router")
    const sid = routerSessionId("superdot" in env ? env.superdot : env.dot)
    t.check("一个固定 Router，63 次 queue 投递顺序与逐批引用完全一致", router.length === order.length && router.every((d, i) =>
      d.mode === "queue" && d.sessionId === sid && d.binding.package_refs.map(ref => ref.id).join() === order[i].join()))
    const workers = deliveries("worker")
    const ends = t.events.filter(e => e.kind === "turn_end")
    t.check("61 次 Worker 派发，全部回合正常结束，无后台挂起错误", workers.length === 61 && ends.length === router.length + workers.length &&
      ends.every(e => e.ok) && !(await o.listNotifications()).some(n => n.code === "ERROR"))
    return await snapOf(o)
  } finally {
    if ("dispose" in env) await env.dispose()
    else { await o.stopPackages(); await rm(env.root, { recursive: true, force: true }) }
  }
}

export const stress: Record<string, ScenarioFn> = { longRouter }
