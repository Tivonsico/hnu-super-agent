import { rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { SessionId } from "@deepseek-ai/dsh-session"
import { deliveryRequestId, newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import type { RawBatch } from "../../src/types.ts"
import { bootLiveEnv, tracedHttp } from "../trace.ts"
import { pkgKeys, resultText, lastResultText, matchPattern, makeCoreEnv, createTurn, type ScenarioFn, snapOf } from "./scenario.ts"

export const router: Record<string, ScenarioFn> = {
  async rt_new_ticket_async(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const must = String(c.input.params?.mustContain ?? "")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        const r = await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        t.check("notify 立刻返回 200 OK", r.status === 200 && (r.body as any).code === "OK")
        await env.o.waitForPackageWork()
        const tickets = await env.o.listTickets()
        t.check("新建 1 张工单", tickets.length === 1, `共 ${tickets.length} 张`)
        if (tickets[0]) {
          t.check("首节点为 requirement 且保留关键需求", tickets[0].nodes[0]?.kind === "requirement" && (!must || matchPattern(tickets[0].nodes[0].text, must)), tickets[0].nodes[0]?.text)
          t.check("自动创建持久化 Worker 会话", Boolean(await env.ctx.sessionPersistence.stat(SessionId(workerSessionId(tickets[0].ticket_id)))))
        }
        const rep = await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        t.check("同包重投返回 200 REPLAYED", rep.status === 200 && (rep.body as any).code === "REPLAYED")
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const { o, http, rawLoop, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [async ctx => { await gate; await createTurn(tid, String(c.input.params?.title ?? "新工单"), "新任务简述。")(ctx) }],
      [workerSessionId(tid)]: [async ({ tool }) => {
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `已完成：${must || "任务"}。`, refs: [] } })
      }],
    })
    try {
      const r = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      t.check("notify 立刻回 200 OK 不阻塞等慢 Router", r.status === 200 && (r.body as any).code === "OK" && !(await o.getTicket(tid)))
      release()
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("首节点为 requirement 且含核心关键词", tk?.nodes[0]?.kind === "requirement" && (!must || matchPattern(tk.nodes[0].text, must)))
      t.check("宿主追加 session 节点并以 queue 交付 Worker", tk?.nodes[1]?.kind === "session" && rawLoop.deliveries.find(d => d.sessionId === workerSessionId(tid))?.mode === "queue")
      const before = rawLoop.deliveries.length
      const rep = await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      t.check("同包重投回 200 REPLAYED 且不重复投递", rep.status === 200 && (rep.body as any).code === "REPLAYED" && rawLoop.deliveries.length === before)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_two_packages_separate(c, t, mode) {
    const [pkg1, pkg2] = pkgKeys(c)
    const must2 = String(c.input.params?.mustContain2 ?? "")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
        await env.o.waitForPackageWork()
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
        await env.o.waitForPackageWork()
        const tickets = await env.o.listTickets()
        t.check("同课不同实验建出 2 张独立工单（未误归入）", tickets.length === 2, `共 ${tickets.length} 张`)
        t.check("第二单保留实验二原文要求", tickets.some(tk => !must2 || matchPattern(tk.nodes[0]?.text ?? "", must2)))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid1 = newTicketId(pkg1), tid2 = newTicketId(pkg2)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg1)]: [createTurn(tid1, String(c.input.params?.title1 ?? "单1"), "实验一。")],
      [routerSessionId(pkg2)]: [createTurn(tid2, String(c.input.params?.title2 ?? "单2"), "实验二。")],
      [workerSessionId(tid1)]: [async () => {}],
      [workerSessionId(tid2)]: [async () => {}],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
      await o.waitForPackageWork()
      const tickets = await o.listTickets()
      t.check("建出 2 张独立工单，不误归入实验一", tickets.length === 2 && tid1 !== tid2)
      t.check("第二单首节点保留实验二原文", matchPattern((await o.getTicket(tid2))!.nodes[0].text, must2))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_attach_steer(c, t, mode) {
    const [pkg1, pkg2] = pkgKeys(c)
    const expectMatch = String(c.input.params?.expectResultMatch ?? "")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
        await env.o.waitForPackageWork()
        const before = (await env.o.listTickets()).length
        t.check("首包已建立唯一待补充工单", before === 1)
        if (before !== 1) return await snapOf(env.o)
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
        await env.o.waitForPackageWork()
        const tickets = await env.o.listTickets()
        t.check("未新建第二张工单（归入原单）", tickets.length === before && before === 1, `建单前 ${before}，现 ${tickets.length}`)
        const tk = tickets[0]
        t.check("第二包登记为 input 节点并进 package_refs", Boolean(tk?.nodes.some(n => n.kind === "input" && n.refs.some(r => r.kind === "package" && r.id === pkg2))))
        if (expectMatch && tk) t.check("更新版成果落实新包要求", matchPattern(lastResultText(tk) || resultText(tk), expectMatch), lastResultText(tk).slice(0, 120))
        if (c.id === "RT-04") {
          const results = tk?.nodes.filter(n => n.kind === "result") ?? []
          const files = results.map(node => node.refs.filter(ref => ref.kind === "artifact"))
          const replies = t.events.filter(e => e.actor === "worker" && e.kind === "turn_end" && e.ok)
            .map(e => (e.detail as { text: string }).text)
          t.check("两版分别交付一份海报，回复能找到新版文件", results.length === 2
            && files.every(refs => refs.length === 1) && files[0][0].id !== files[1][0].id
            && replies.length === 2 && replies[1].length <= 130
            && replies[1].includes(basename(files[1][0].id)), replies.join("\n"))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg1)
    const { o, http, rawLoop, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg1)]: [createTurn(tid, String(c.input.params?.title ?? "工单"))],
      [routerSessionId(pkg2)]: [async ({ tool }) => {
        await tool("readPackage", { package_id: pkg2 })
        await tool("readCandidateTickets", {})
        return { text: JSON.stringify({ ticket_id: tid, package_ref: { id: pkg2 } }) }
      }],
      [workerSessionId(tid)]: [
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "第一版初稿。", refs: [] } }) },
        async ({ binding, tool }) => {
          const batch = await tool("readPackage", { package_id: pkg2 }) as RawBatch
          const txt = batch.records.map(r => r.content).join(" ")
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: binding.input.input_node_id, kind: "input", text: txt, refs: [{ kind: "package", id: pkg2 }] } })
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "result", text: `已按更新要求修订：${txt}`, refs: [] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("不新建第二单且以 steer 交付归入包", (await o.listTickets()).length === 1 && rawLoop.deliveries.find(d => d.text.includes(`package-${pkg2}`))?.mode === "steer")
      t.check("登记 input 节点、package_refs 含两包且成果包含新要求",
        tk.nodes.some(n => n.node_id === `${tid}/package-${pkg2}` && n.kind === "input")
        && tk.package_refs.map(p => p.id).join(",") === `${pkg1},${pkg2}`
        && (!expectMatch || matchPattern(lastResultText(tk), expectMatch)))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_ignore_chatter(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        t.check("Router 正常完成判断且清除待办", t.events.some(e => e.actor === "router" && e.kind === "turn_end" && e.ok === true) && Boolean(await env.files.getRecord("package-done", pkg)))
        t.check("未建工单", (await env.o.listTickets()).length === 0)
        t.check("未发前端打扰通知", (await env.o.listNotifications()).length === 0)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [async ({ tool }) => { await tool("readPackage", { package_id: pkg }); await tool("readCandidateTickets", {}); await tool("ignorePackage", {}) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      t.check("Router 正常结束且待办清除、零建单、零通知", Boolean(await files.getRecord("package-done", pkg)) && (await o.listTickets()).length === 0 && (await o.listNotifications()).length === 0)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_ignore_confirmed_reminder(c, t, mode) {
    const [pkg1, pkg2] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        const res = tk?.nodes.filter(n => n.kind === "result").at(-1)
        t.check("原工单已交付成果并完成 confirm", Boolean(res))
        if (tk && res) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-1", ticket_id: tk.ticket_id, node_id: res.node_id })
          await env.o.waitForConfirmedNotes()
          const beforeNodes = (await env.o.getTicket(tk.ticket_id))!.nodes.length
          await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
          await env.o.waitForPackageWork()
          const after = await env.o.listTickets()
          t.check("常规催交未建新单且未重复归入", after.length === 1 && after[0].nodes.length === beforeNodes)
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg1)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg1)]: [createTurn(tid, "英语演讲稿")],
      [routerSessionId(pkg2)]: [async ({ tool }) => { await tool("readPackage", { package_id: pkg2 }); await tool("readCandidateTickets", {}); return { text: "ignore" } }],
      [workerSessionId(tid)]: [async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "Yuelu Academy speech...", refs: [] } }) }],
      note: [async ({ tool }) => { await tool("publishConfirmedNote", { content: "岳麓书院英语演讲稿已确认。" }) }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg1 } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-cf-1", ticket_id: tid, node_id: `${tid}/2` })
      await o.waitForConfirmedNotes()
      const before = (await o.getTicket(tid))!.nodes.length
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg2 } })
      await o.waitForPackageWork()
      t.check("已确认工单收到泛化催交静默忽略（单数与节点数不变）", (await o.listTickets()).length === 1 && (await o.getTicket(tid))!.nodes.length === before)
      return await snapOf(o)
    } finally { await o.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) }
  },

  async rt_route_review(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const wantAnswer = String(c.input.params?.answer ?? "create")
    const expectTickets = Number(c.input.params?.expectTickets ?? 1)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const rr = (await env.o.listNotifications("pending")).find(n => n.code === "ROUTE_REVIEW")
        t.check("首轮发出 ROUTE_REVIEW 通知", Boolean(rr))
        if (rr) {
          const opt = rr.options?.find(x => new RegExp(wantAnswer, "i").test(x.value))?.value
          t.check("通知包含可提交的 " + wantAnswer + " 选项", Boolean(opt))
          if (!opt) return await snapOf(env.o)
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${rr.id}/handle`, { answer: opt })
          await env.o.waitForPackageWork()
          t.check(`用户答复 ${opt} 后工单数为 ${expectTickets}`, (await env.o.listTickets()).length === expectTickets, `实际 ${(await env.o.listTickets()).length}`)
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, rawLoop, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [
        async ({ binding, tool }) => {
          await tool("readPackage", { package_id: pkg })
          await tool("readCandidateTickets", {})
          await tool("recordNotification", {
            notification_id: `notice-${pkg}`, code: "ROUTE_REVIEW", content: "这条自愿活动转发要单独建工单吗？",
            occurred_at: "2026-11-26T14:01:00+08:00", package_ref: { id: binding.package_id },
            options: [{ value: "create", label: "建单" }, { value: "ignore", label: "忽略" }],
          })
        },
        async ({ binding, tool }) => {
          t.check(`复判收到 answer=${wantAnswer}`, binding.notification?.answer === wantAnswer)
          if (wantAnswer === "create") await createTurn(tid, "竞赛/活动报名")({ binding, tool, spec: {} as any, signal: new AbortController().signal })
          else return { text: "ignore" }
        },
      ],
      [workerSessionId(tid)]: [async () => {}],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      t.check("首轮不建单且发出 ROUTE_REVIEW", (await o.listTickets()).length === 0 && (await o.listNotifications("pending")).some(n => n.code === "ROUTE_REVIEW"))
      const receipt = await tracedHttp(http, t, "user", "POST", `/notifications/notice-${pkg}/handle`, { answer: wantAnswer })
      await o.waitForPackageWork()
      const dels = rawLoop.deliveries.filter(d => d.sessionId === routerSessionId(pkg))
      const count = (await o.listTickets()).length
      if (wantAnswer === "ignore")
        t.check("用户明确忽略后回执成功，关闭通知且不再唤醒 Router", receipt.status === 200 && count === 0 && dels.length === 1
          && (await o.listNotifications("handled")).some(n => n.id === `notice-${pkg}` && n.answer === "ignore"))
      else
        t.check(`独立 notification 键复判后工单数为 ${expectTickets}`, receipt.status === 200 && count === expectTickets
          && dels.length === 2 && dels[1].requestId === deliveryRequestId(routerSessionId(pkg), "notification", `notice-${pkg}`))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_route_review_disambiguate(c, t, mode) {
    const [p1, p2, pAmb] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
        await env.o.waitForPackageWork()
        const dig = (await env.o.listTickets()).find(tk => /数电/.test(tk.title + tk.nodes[0]?.text))
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pAmb } })
        await env.o.waitForPackageWork()
        const rr = (await env.o.listNotifications("pending")).find(n => n.code === "ROUTE_REVIEW")
        t.check("归属模糊时先发 ROUTE_REVIEW 询问", Boolean(rr))
        if (rr && dig) {
          const ans = rr.options?.find(o => o.value.includes(dig.ticket_id) || /数电/.test(o.label))?.value ?? `归入数电实验工单 ${dig.ticket_id}`
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${rr.id}/handle`, { answer: ans })
          await env.o.waitForPackageWork()
          const updated = (await env.o.getTicket(dig.ticket_id))!
          t.check("复判后准确归入数电工单且不建第三单", (await env.o.listTickets()).length === 2 && updated.package_refs.some(r => r.id === pAmb))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const t1 = newTicketId(p1), t2 = newTicketId(p2)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(p1)]: [createTurn(t1, "大物实验数据表")],
      [routerSessionId(p2)]: [createTurn(t2, "数电实验数据表")],
      [routerSessionId(pAmb)]: [
        async ({ binding, tool }) => {
          await tool("readPackage", { package_id: pAmb })
          await tool("readCandidateTickets", {})
          await tool("recordNotification", {
            notification_id: "n-amb", code: "ROUTE_REVIEW", content: "要归入大物实验还是数电实验数据表？",
            occurred_at: "2026-11-26T11:01:00+08:00", package_ref: { id: binding.package_id },
          })
        },
        async () => ({ text: JSON.stringify({ ticket_id: t2, package_ref: { id: pAmb } }) }),
      ],
      [workerSessionId(t1)]: [async () => {}],
      [workerSessionId(t2)]: [
        async () => {},
        async ({ binding, tool }) => { await tool("appendTicketNote", { ticket_id: t2, node: { node_id: binding.input.input_node_id, kind: "input", text: "补平均值与误差说明。", refs: [{ kind: "package", id: pAmb }] } }) },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pAmb } })
      await o.waitForPackageWork()
      t.check("归属模糊发开放式 ROUTE_REVIEW", (await o.listNotifications("pending")).some(n => n.id === "n-amb"))
      await tracedHttp(http, t, "user", "POST", "/notifications/n-amb/handle", { answer: `归入数电实验工单 ${t2}` })
      await o.waitForPackageWork()
      t.check("复判准确归入数电工单且总单数保持 2", (await o.listTickets()).length === 2 && (await o.getTicket(t2))!.package_refs.some(r => r.id === pAmb))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async rt_recheck_hidden_target(c, t) {
    const [pA, pB] = pkgKeys(c), tA = newTicketId(pA), tB = newTicketId(pB)
    let recheckBinding: Record<string, unknown> | undefined
    const env1 = await makeCoreEnv(c, t, {
      [routerSessionId(pA)]: [createTurn(tA, "校运会志愿者名单")],
      [routerSessionId(pB)]: [async () => ({ text: JSON.stringify({ ticket_id: tA, package_ref: { id: pB } }) }), ...Array(3).fill(async () => ({ text: JSON.stringify({ ticket_id: tA, package_ref: { id: pB } }) }))],
      [workerSessionId(tA)]: [async () => {}],
    })
    let env2: Awaited<ReturnType<typeof makeCoreEnv>> | undefined
    try {
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
      await env1.o.waitForPackageWork()
      await tracedHttp(env1.http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-hide", ticket_id: tA })
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
      await env1.o.waitForPackageWork()
      await env1.o.stopPackages()
      const rejectedHidden = !(await env1.o.getTicket(tA))!.package_refs.some(r => r.id === pB)
      env2 = await makeCoreEnv(c, t, {
        [routerSessionId(pB)]: [
          async ({ binding, tool }) => { recheckBinding = binding; await createTurn(tB, "校运会后勤组名单")({ binding, tool, spec: {} as any, signal: new AbortController().signal }) },
        ],
        [workerSessionId(tB)]: [async () => {}],
      }, { root: env1.root, dot: env1.dot })
      await env2.o.resumePackages()
      const paused = (await env2.o.listNotifications("pending")).find(item => item.code === "ERROR")
      if (paused) await env2.o.retryNotification(paused.id)
      await env2.o.waitForPackageWork()
      t.check("重派时仍严格传标准 4 字段 RouterBinding", Boolean(recheckBinding) && Object.keys(recheckBinding!).sort().join(",") === "new_ticket_id,package_id,session_id,superdot")
      t.check("已 stop 单拒绝归入，重试后改建新单 B", rejectedHidden && Boolean(await env2.o.getTicket(tB)))
      return await snapOf(env2.o)
    } finally {
      await env1.o.stopPackages()
      if (env2) await env2.o.stopPackages()
      await rm(env1.root, { recursive: true, force: true })
    }
  },

  async rt_recheck_merged_target(c, t) {
    const [pA, pB, pC] = pkgKeys(c), tA = newTicketId(pA), tB = newTicketId(pB)
    const env1 = await makeCoreEnv(c, t, {
      [routerSessionId(pA)]: [createTurn(tA, "秋游路线")],
      [routerSessionId(pB)]: [createTurn(tB, "秋游总策划")],
      [routerSessionId(pC)]: [async () => ({ text: JSON.stringify({ ticket_id: tA, package_ref: { id: pC } }) }), ...Array(3).fill(async () => ({ text: JSON.stringify({ ticket_id: tA, package_ref: { id: pC } }) }))],
      [workerSessionId(tA)]: [async () => {}],
      [workerSessionId(tB)]: [
        async () => {},
        async ({ binding, tool }) => { await tool("mergeTickets", { source_ticket_id: tA, target_ticket_id: tB, operation_id: binding.input.operation_id }) },
      ],
    })
    let env2: Awaited<ReturnType<typeof makeCoreEnv>> | undefined
    try {
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pA } })
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pB } })
      await env1.o.waitForPackageWork()
      await tracedHttp(env1.http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m", source_ticket_id: tA, target_ticket_id: tB })
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pC } })
      await env1.o.waitForPackageWork()
      await env1.o.stopPackages()
      const blockedSrc = !(await env1.o.getTicket(tA))!.package_refs.some(r => r.id === pC)
      env2 = await makeCoreEnv(c, t, {
        [routerSessionId(pC)]: [async () => ({ text: JSON.stringify({ ticket_id: tB, package_ref: { id: pC } }) })],
        [workerSessionId(tB)]: [
          async ({ binding, tool }) => { await tool("appendTicketNote", { ticket_id: tB, node: { node_id: binding.input.input_node_id, kind: "input", text: "索道备用方案。", refs: [{ kind: "package", id: pC }] } }) },
        ],
      }, { root: env1.root, dot: env1.dot })
      await env2.o.resumePackages()
      const paused = (await env2.o.listNotifications("pending")).find(item => item.code === "ERROR")
      if (paused) await env2.o.retryNotification(paused.id)
      await env2.o.waitForPackageWork()
      t.check("已 merge_out 源单 A 被归入拦截，重试改归入合并目标单 B", blockedSrc && (await env2.o.getTicket(tB))!.package_refs.some(r => r.id === pC))
      return await snapOf(env2.o)
    } finally {
      await env1.o.stopPackages()
      if (env2) await env2.o.stopPackages()
      await rm(env1.root, { recursive: true, force: true })
    }
  },

  async rt_403_multi_attempt(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const env1 = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [async () => ({ ok: false, error: { message: "模型额度不足", status: 403 } })],
    })
    let env2: Awaited<ReturnType<typeof makeCoreEnv>> | undefined
    let env3: Awaited<ReturnType<typeof makeCoreEnv>> | undefined
    try {
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await env1.o.waitForPackageWork()
      await env1.o.stopPackages()
      t.check("首次失败留存接管且推进 attempt=1", !(await env1.files.getRecord("package-done", pkg)) && (await env1.files.getRecord<{ n: number }>("router-attempt-package", pkg))?.n === 1)
      env2 = await makeCoreEnv(c, t, {
        [routerSessionId(pkg)]: [async () => ({ ok: false, error: { message: "模型额度不足", status: 403 } })],
      }, { root: env1.root, dot: env1.dot })
      await env2.o.resumePackages()
      const errorNotice = (await env2.o.listNotifications("pending")).find(item => item.code === "ERROR")
      if (errorNotice) {
        await env2.o.handleNotification(errorNotice.id)
        await env2.o.waitForPackageWork()
        t.check("已读不重新运行 Router", (await env2.files.getRecord<{ n: number }>("router-attempt-package", pkg))?.n === 1)
        await env2.o.retryNotification(errorNotice.id)
      }
      await env2.o.waitForPackageWork()
      await env2.o.stopPackages()
      t.check("二次仍失败继续留盘且 attempt=2", !(await env2.files.getRecord("package-done", pkg)) && (await env2.files.getRecord<{ n: number }>("router-attempt-package", pkg))?.n === 2)
      env3 = await makeCoreEnv(c, t, {
        [routerSessionId(pkg)]: [createTurn(tid, "计院学术讲座纪要")],
        [workerSessionId(tid)]: [async () => {}],
      }, { root: env1.root, dot: env1.dot })
      await env3.o.resumePackages()
      const recoveryNotice = (await env3.o.listNotifications("pending")).find(item => item.code === "ERROR")
      if (errorNotice) {
        const duplicate = await env3.o.retryNotification(errorNotice.id)
        await env3.o.waitForPackageWork()
        t.check("旧通知的重试重放不会唤醒新一轮失败", duplicate.code === "REPLAYED" && !(await env3.o.getTicket(tid)))
      }
      if (recoveryNotice) await env3.o.retryNotification(recoveryNotice.id)
      await env3.o.waitForPackageWork()
      t.check("三次恢复后建单并关闭 package-done", Boolean(await env3.o.getTicket(tid)) && Boolean(await env3.files.getRecord("package-done", pkg)))
      return await snapOf(env3.o)
    } finally {
      await env1.o.stopPackages()
      if (env2) await env2.o.stopPackages()
      if (env3) await env3.o.stopPackages()
      await rm(env1.root, { recursive: true, force: true })
    }
  },
}
