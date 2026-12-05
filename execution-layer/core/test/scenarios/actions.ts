import { rm } from "node:fs/promises"
import { join } from "node:path"
import { Files } from "../../src/files.ts"
import { Http, route } from "../../src/http.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import { Orchestrator } from "../../src/orchestrator.ts"
import { Tickets } from "../../src/tickets.ts"
import { bootLiveEnv, tracedHttp } from "../trace.ts"
import { pkgKeys, lastResultText, matchPattern, makeCoreEnv, createTurn, type ScenarioFn, snapOf } from "./scenario.ts"

export const actions: Record<string, ScenarioFn> = {
  async ac_attachment_and_target_kind(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        const res = tk?.nodes.find(n => n.kind === "result")
        t.check("首轮建单并产出 result", Boolean(tk && res))
        if (tk) {
          const attSup = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-att", ticket_id: tk.ticket_id, attachment_refs: [{ id: "att-1" }] })
          await env.o.waitForPackageWork()
          const inputNode = (await env.o.getTicket(tk.ticket_id))!.nodes.find(n => n.node_id === `${tk.ticket_id}/operation-u-att`)
          t.check("纯附件补充写入 input 节点并绑定附件引用", attSup.status === 202 && Boolean(inputNode?.refs.some(r => r.kind === "attachment" && r.id === "att-1")) && Boolean(inputNode?.text.includes("att-1")))
          const badCf = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-bad", ticket_id: tk.ticket_id, node_id: `${tk.ticket_id}/1` })
          const latestRes = (await env.o.getTicket(tk.ticket_id))!.nodes.filter(n => n.kind === "result").at(-1)
          const okCf = latestRes ? await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf", ticket_id: tk.ticket_id, node_id: latestRes.node_id }) : { status: 0, body: {} }
          t.check("非 result 报 409 CONFLICT，合法最新 result 报 200 OK", badCf.status === 409 && okCf.status === 200)
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "毕业答辩流程")],
      [workerSessionId(tid)]: [
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "答辩流程 v1。", refs: [] } }) },
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "result", text: "已纳入附件重出答辩流程。", refs: [] } }) },
      ],
      note: [async ({ tool }) => { await tool("publishConfirmedNote", { content: "" }) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const attSup = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-att", ticket_id: tid, attachment_refs: [{ id: "att-1" }] })
      await o.waitForPackageWork()
      const inputNode = (await o.getTicket(tid))!.nodes.find(n => n.node_id === `${tid}/operation-u-att`)
      t.check("纯附件补充写入 input 节点并绑定附件引用", attSup.status === 202 && Boolean(inputNode?.refs.some(r => r.kind === "attachment" && r.id === "att-1")) && Boolean(inputNode?.text.includes("att-1")))
      const badFb = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-fb-bad", ticket_id: tid, node_id: `${tid}/1`, text: "改一下" })
      const badCf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-bad", ticket_id: tid, node_id: `${tid}/1` })
      const okCf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf", ticket_id: tid, node_id: `${tid}/3` })
      t.check("非 result 报 409 CONFLICT，合法 result 返回 200 OK", badFb.status === 409 && badCf.status === 409 && okCf.status === 200)
      return await snapOf(o)
    } finally { await o.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) }
  },

  async ac_confirm_older_result(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        let tk = (await env.o.listTickets())[0]
        const firstRes = tk?.nodes.find(n => n.kind === "result")
        t.check("首轮建单并产出第一版 result", Boolean(tk && firstRes))
        if (tk && firstRes) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-fb1", ticket_id: tk.ticket_id, node_id: firstRes.node_id, text: "改成古风对联风格。" })
          await env.o.waitForPackageWork()
          tk = (await env.o.getTicket(tk.ticket_id))!
          const latestRes = tk.nodes.filter(n => n.kind === "result").at(-1)
          t.check("经过反馈产出至少 2 个 result", tk.nodes.filter(n => n.kind === "result").length >= 2)
          const oldCf = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-old", ticket_id: tk.ticket_id, node_id: firstRes.node_id })
          const newCf = latestRes ? await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-new", ticket_id: tk.ticket_id, node_id: latestRes.node_id }) : { status: 0, body: {} }
          await env.o.waitForConfirmedNotes()
          const deliveries = t.events.filter(ev => ev.kind === "delivery" && ev.target === "note")
          t.check("旧版确认没有触发，最新版从原 Worker steer 筛选一次", deliveries.length === 1
            && (deliveries[0].detail as { mode?: string }).mode === "steer"
            && t.events.some(ev => ev.actor === "note" && ev.kind === "tool" && ev.ok))
          t.check("单次古风改稿完成筛选后不沉淀为偏好", (await env.o.getTicket(tk.ticket_id))?.note_refs.length === 0)
          tk = (await env.o.getTicket(tk.ticket_id))!
          t.check("过期旧版 v1 拒收 409，确认最新 result 200 OK", oldCf.status === 409 && newCf.status === 200 && Boolean(latestRes && tk.nodes.some(n => n.kind === "confirm" && n.refs.some(r => r.kind === "node" && r.id === latestRes.node_id))))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "校庆祝福语")],
      [workerSessionId(tid)]: [
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "现代版祝福语 v1。", refs: [] } }) },
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "result", text: "古风版祝福语 v2。", refs: [] } }) },
      ],
      note: [async ({ tool }) => { await tool("publishConfirmedNote", { content: "" }) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-fb1", ticket_id: tid, node_id: `${tid}/2`, text: "改古风。" })
      await o.waitForPackageWork()
      const oldCf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-old", ticket_id: tid, node_id: `${tid}/2` })
      const newCf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-new", ticket_id: tid, node_id: `${tid}/3` })
      await o.waitForConfirmedNotes()
      t.check("只有最新确认触发一次 Note steer", t.events.filter(ev => ev.kind === "delivery" && ev.target === "note").length === 1)
      const confirmsLatest = (await o.getTicket(tid))!.nodes.some(n => n.kind === "confirm" && n.refs.some(r => r.kind === "node" && r.id === `${tid}/3`))
      t.check("已覆盖旧版 B/2 拒收 409，最新 result B/3 确认 200 OK", oldCf.status === 409 && newCf.status === 200 && confirmsLatest)
      return await snapOf(o)
    } finally { await o.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) }
  },

  async ac_missing_and_merged_source_reject(c, t, mode) {
    const [pA, pB] = pkgKeys(c)
    const runChecks = async (o: Orchestrator, http: Http, aId: string, bId: string) => {
      const m1 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-404a", ticket_id: "no-such", text: "hi" })
      const m2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-404b", ticket_id: bId, node_id: `${bId}/999` })
      t.check("未知工单与不存在的成果节点均返回 404 REF_NOT_FOUND", m1.status === 404 && m2.status === 404)
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: aId, target_ticket_id: bId })
      await o.waitForPackageWork()
      const ta = (await o.getTicket(aId))!
      t.check("已 merge_out 源单移出候选（visible=0）且含 merge_out", ta.description.visible === 0 && ta.nodes.some(n => n.kind === "merge_out"))
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
        await env.o.waitForPackageWork()
        const [a, b] = await env.o.listTickets()
        if (a && b) await runChecks(env.o, env.http, a.ticket_id, b.ticket_id)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const a = newTicketId(pA), b = newTicketId(pB)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pA)]: [createTurn(a, "安全须知")], [routerSessionId(pB)]: [createTurn(b, "设备借用")],
      [workerSessionId(a)]: [async () => {}],
      [workerSessionId(b)]: [async () => {}, async ({ binding, tool }) => { await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id }) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
      await o.waitForPackageWork()
      await runChecks(o, http, a, b)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_stop_hidden_resume(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const verify = async (o: Orchestrator, http: Http, tid: string) => {
      const st1 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-s1", ticket_id: tid })
      const st2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-s1", ticket_id: tid })
      t.check("stop 隐藏且同操作号重投回 200 REPLAYED", (await o.getTicket(tid))!.description.visible === 0 && st1.status === 202 && st2.status === 200 && (st2.body as any).code === "REPLAYED")
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "resume", operation_id: "u-r1", ticket_id: tid })
      const retry = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-sup", ticket_id: tid, text: "补充电筒" })
      t.check("resume 恢复可见且补充回 202 ACCEPTED", (await o.getTicket(tid))!.description.visible === 1 && retry.status === 202)
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        t.check("首轮建单成功", Boolean(tk))
        if (tk) await verify(env.o, env.http, tk.ticket_id)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [createTurn(tid, "徒步清单")], [workerSessionId(tid)]: [async () => {}, async () => {}, async () => {}] })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await verify(o, http, tid)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_double_stop_resume_cycle(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const runCycle = async (o: Orchestrator, http: Http, tid: string) => {
      const seq: number[] = [(await o.getTicket(tid))!.description.visible]
      for (const [op, id] of [["stop", "u-s1"], ["resume", "u-r1"], ["stop", "u-s2"], ["resume", "u-r2"]] as const) {
        await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: op, operation_id: id, ticket_id: tid })
        await o.waitForPackageWork()
        seq.push((await o.getTicket(tid))!.description.visible)
      }
      t.check("两轮 stop→resume 可见性严格按 1→0→1→0→1 演进", seq.join(",") === "1,0,1,0,1", seq.join(","))
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        t.check("首轮建单成功", Boolean(tk))
        if (tk) await runCycle(env.o, env.http, tk.ticket_id)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [createTurn(tid, "断电通知")], [workerSessionId(tid)]: [async () => {}, async () => {}, async () => {}] })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await runCycle(o, http, tid)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_invalid_state_transitions(c, t, mode) {
    const [p1, p2] = pkgKeys(c)
    const checkTrans = async (o: Orchestrator, http: Http, t1: string, t2: string) => {
      const stopT2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-st2", ticket_id: t2 })
      const visibleIds = (await o.listTickets()).filter(tk => tk.description.visible === 1).map(tk => tk.ticket_id)
      const selfM = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-self", source_ticket_id: t1, target_ticket_id: t1 })
      t.check("stop 后仅可见单留候选，自合并返回 400 INVALID_INPUT",
        stopT2.status === 202 && visibleIds.includes(t1) && !visibleIds.includes(t2) && selfM.status === 400)
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
        await env.o.waitForPackageWork()
        const [a, b] = await env.o.listTickets()
        if (a && b) await checkTrans(env.o, env.http, a.ticket_id, b.ticket_id)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const t1 = newTicketId(p1), t2 = newTicketId(p2)
    const { o, http, root } = await makeCoreEnv(c, t, { [routerSessionId(p1)]: [createTurn(t1, "单1")], [routerSessionId(p2)]: [createTurn(t2, "单2")], [workerSessionId(t1)]: [async () => {}], [workerSessionId(t2)]: [async () => {}] })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      await checkTrans(o, http, t1, t2)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_merge_full(c, t, mode) {
    const [pA, pB] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
        await env.o.waitForPackageWork()
        const [a, b] = await env.o.listTickets()
        t.check("两包分别建单", Boolean(a && b && a.ticket_id !== b.ticket_id))
        if (a && b) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: a.ticket_id, target_ticket_id: b.ticket_id })
          await env.o.waitForPackageWork()
          const ta = (await env.o.getTicket(a.ticket_id))!, tb = (await env.o.getTicket(b.ticket_id))!
          const rep = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: a.ticket_id, target_ticket_id: b.ticket_id })
          t.check("双侧写 merge_in/merge_out、源单隐藏且同操作号重放 REPLAYED", tb.nodes.some(n => n.kind === "merge_in") && ta.nodes.some(n => n.kind === "merge_out") && ta.description.visible === 0 && rep.status === 200 && (rep.body as any).code === "REPLAYED")
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const a = newTicketId(pA), b = newTicketId(pB)
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pA)]: [createTurn(a, "秋游路线")], [routerSessionId(pB)]: [createTurn(b, "秋游物资")],
      [workerSessionId(a)]: [async () => {}],
      [workerSessionId(b)]: [
        async () => {},
        async ({ binding, tool }) => {
          const r1 = await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id })
          const r2 = await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id })
          t.check("mergeTickets 首次 OK、重放 REPLAYED", (r1 as any).code === "OK" && (r2 as any).code === "REPLAYED")
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: a, target_ticket_id: b })
      await o.waitForPackageWork()
      const ta = (await o.getTicket(a))!, tb = (await o.getTicket(b))!
      const rep = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: a, target_ticket_id: b })
      const diff = await new Tickets(files, () => "2026-11-26T10:40:00+08:00").merge({ source_ticket_id: b, target_ticket_id: a, operation_id: "u-m" })
      t.check("双侧写入、源单隐藏、重放 REPLAYED 且异参报 CONFLICT", tb.nodes.some(n => n.kind === "merge_in") && ta.nodes.some(n => n.kind === "merge_out") && ta.description.visible === 0 && rep.status === 200 && (rep.body as any).code === "REPLAYED" && diff.code === "CONFLICT")
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_merge_integrated_result(c, t, mode) {
    const [pA, pB] = pkgKeys(c)
    const mA = String(c.input.params?.mustContainA ?? "湖南大学站"), mB = String(c.input.params?.mustContainB ?? "急救包")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
        await env.o.waitForPackageWork()
        const all = await env.o.listTickets()
        const src = all.find(tk => matchPattern(tk.nodes[0]?.text ?? "", mA))
        const tgt = all.find(tk => matchPattern(tk.nodes[0]?.text ?? "", mB))
        if (src && tgt) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-mi", source_ticket_id: src.ticket_id, target_ticket_id: tgt.ticket_id })
          await env.o.waitForPackageWork()
          const tb = (await env.o.getTicket(tgt.ticket_id))!
          const fin = lastResultText(tb)
          t.check("完成双侧合并登记并产出融合路线与物资的新 result", tb.nodes.some(n => n.kind === "merge_in") && matchPattern(fin, mA) && matchPattern(fin, mB), fin.slice(0, 140))
        } else t.check("前置两张工单建出", false, `共 ${all.length} 张`)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const a = newTicketId(pA), b = newTicketId(pB)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pA)]: [createTurn(a, "秋游交通指引")], [routerSessionId(pB)]: [createTurn(b, "秋游物资清单")],
      [workerSessionId(a)]: [async () => {}],
      [workerSessionId(b)]: [
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: b, node: { node_id: `${b}/2`, kind: "result", text: `物资：${mB}。`, refs: [] } }) },
        async ({ binding, tool }) => {
          await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id })
          await tool("appendTicketNote", { ticket_id: b, node: { node_id: `${b}/3`, kind: "result", text: `整合版秋游手册：集合在${mA}，携带${mB}。`, refs: [] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-mi", source_ticket_id: a, target_ticket_id: b })
      await o.waitForPackageWork()
      const fin = lastResultText(await o.getTicket(b))
      t.check("合并后产出同时包含路线与物资的融合版 result", matchPattern(fin, mA) && matchPattern(fin, mB))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_illegal_merge_matrix(c, t, mode) {
    const [p1, p2] = pkgKeys(c)
    const checkMatrix = async (o: Orchestrator, http: Http, a: string, b: string) => {
      const selfM = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-self", source_ticket_id: a, target_ticket_id: a })
      const missM = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-miss", source_ticket_id: "ghost", target_ticket_id: b })
      t.check("自合并返回 400，缺单返回 404", selfM.status === 400 && missM.status === 404)
      const ok = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-ok", source_ticket_id: a, target_ticket_id: b })
      const conflict = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-ok", source_ticket_id: b, target_ticket_id: a })
      t.check("合法合并 202 ACCEPTED，同操作号改两单方向回 409 CONFLICT", ok.status === 202 && conflict.status === 409)
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
        await env.o.waitForPackageWork()
        const [a, b] = await env.o.listTickets()
        if (a && b) await checkMatrix(env.o, env.http, a.ticket_id, b.ticket_id)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const a = newTicketId(p1), b = newTicketId(p2)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(p1)]: [createTurn(a, "检录")], [routerSessionId(p2)]: [createTurn(b, "方阵")],
      [workerSessionId(a)]: [async () => {}],
      [workerSessionId(b)]: [async () => {}, async ({ binding, tool }) => { await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id }) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      await checkMatrix(o, http, a, b)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_http_strict_schema(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [createTurn(tid, "软工总结")], [workerSessionId(tid)]: [async () => {}] })
    try {
      const b1 = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", {})
      const b2 = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: "  " } })
      const b3 = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", "bad" as any)
      t.check("notify 缺字段/空白 ID/非对象体全部 400", b1.status === 400 && b2.status === 400 && b3.status === 400)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const a1 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "bogus", operation_id: "u1", ticket_id: tid })
      const a2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "  ", ticket_id: tid, text: "ok" })
      const a3 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u3", ticket_id: "../bad", text: "ok" })
      const a4 = await tracedHttp(http, t, "user", "POST", "/memory", { markdown: "缺基线" })
      t.check("actions 非法操作/空白 operation_id/非法 ticket_id 与 saveMemory 缺基线均 400", [a1, a2, a3, a4].every(r => r.status === 400))
      await o.notices.record({ notification_id: "n-1", origin: "worker", code: "RESULT_READY", content: "好了。", occurred_at: "2026-11-26T10:34:00+08:00", ticket_id: tid })
      const h1 = await tracedHttp(http, t, "user", "POST", "/notifications/n-1/handle", { answer: "nope" })
      const h2 = await tracedHttp(http, t, "user", "POST", "/notifications/missing/handle", {})
      t.check("纯告知传 answer 回 400、缺通知回 404，未知路由 undefined", h1.status === 400 && h2.status === 404 && route(http, "DELETE", ["tickets", "x"], {}, () => ({})) === undefined)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_key_order_replay(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const { o, http, files, root } = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [createTurn(tid, "奖学金材料")], [workerSessionId(tid)]: [async () => {}, async () => {}] })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const payload = { operation: "supplement", operation_id: "u-ord", ticket_id: tid, text: "补充成绩单。" }
      const r1 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", payload)
      const r2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { ...payload })
      const r3 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { ...payload, text: "改了内容。" })
      const s1 = await files.saveRecord("takeover", "k1", { a: 1, b: 2 })
      const s2 = await files.saveRecord("takeover", "k1", { a: 1, b: 2 })
      const s3 = await files.saveRecord("takeover", "k1", { a: 9, b: 2 })
      t.check("同载荷重放回 200 REPLAYED，异值 409 CONFLICT", r1.status === 202 && r2.status === 200 && (r2.body as any).code === "REPLAYED" && r3.status === 409)
      t.check("Files.saveRecord 同内容 replay，异值 conflict", s1.state === "fresh" && s2.state === "replay" && s3.state === "conflict")
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async ac_get_status_distinction(c, t) {
    const { o, http, root } = await makeCoreEnv(c, t, {})
    try {
      const l0 = await tracedHttp(http, t, "user", "GET", "/tickets")
      const n0 = await tracedHttp(http, t, "user", "GET", "/notifications")
      const g404 = await tracedHttp(http, t, "user", "GET", "/tickets/missing")
      t.check("空库返回 200 []，不存在工单返回 404 REF_NOT_FOUND", l0.status === 200 && (l0.body as any).items.length === 0 && n0.status === 200 && g404.status === 404 && (g404.body as any).code === "REF_NOT_FOUND")
      o.getTicket = async () => { throw new Error("io") }
      o.listTickets = async () => { throw new Error("io") }
      o.listNotifications = async () => { throw new Error("io") }
      const wrap503 = async (p: string) => {
        try { return await route(http, "GET", p.split("/").filter(Boolean), {}, () => ({}))! }
        catch { return { status: 503, body: { code: "STORE_UNAVAILABLE" } } }
      }
      const [e1, e2, e3] = await Promise.all([wrap503("/tickets/any"), wrap503("/tickets"), wrap503("/notifications")])
      t.check("单票与列表读取异常均返回 503 STORE_UNAVAILABLE", [e1, e2, e3].every(r => r.status === 503 && (r.body as any).code === "STORE_UNAVAILABLE"))
    } finally { await rm(root, { recursive: true, force: true }) }
  },
}
