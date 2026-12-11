import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Conflict, Files, view } from "../../src/files.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import { Tickets } from "../../src/tickets.ts"
import type { Node, Ticket, TicketHeader } from "../../src/types.ts"
import { bootLiveEnv, tracedHttp } from "../trace.ts"
import { pkgKeys, resultText, matchPattern, makeCoreEnv, createTurn, type ScenarioFn, snapOf } from "./scenario.ts"

export const timing: Record<string, ScenarioFn> = {
  async tm_concurrent_steer_reuse(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    let entered!: () => void, release!: () => void
    const pIn = new Promise<void>(r => { entered = r }), pGo = new Promise<void>(r => { release = r })
    const notes: string[] = []
    const { o, http, rawLoop, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "辩论赛海报")],
      [workerSessionId(tid)]: [
        async ({ binding }) => { notes.push(binding.note_id); entered(); await pGo },
        async ({ binding }) => { notes.push(binding.note_id); t.check("并发 steer 收到补充 u-steer", binding.input.operation_id === "u-steer") },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await pIn
      const rPromise = tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-steer", ticket_id: tid, text: "加赞助商 logo。" })
      await new Promise(r => setTimeout(r, 20))
      release()
      const r = await rPromise
      await o.waitForPackageWork()
      t.check("队列串行交付且同轮沿用独立稳定 note_id", r.status === 202 && rawLoop.deliveries.filter(d => d.sessionId === workerSessionId(tid)).length === 2 && notes.length === 2 && notes[0] !== notes[1])
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_burst_three_way_steer(c, t) {
    const [p1, p2] = pkgKeys(c), tid = newTicketId(p1)
    let entered!: () => void, release!: () => void
    const pIn = new Promise<void>(r => { entered = r }), pGo = new Promise<void>(r => { release = r })
    const seen: string[] = []
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(p1)]: [createTurn(tid, "社团换届流程")],
      [routerSessionId(p2)]: [async () => ({ text: JSON.stringify({ ticket_id: tid, package_ref: { id: p2 } }) })],
      [workerSessionId(tid)]: [
        async ({ binding }) => { seen.push(binding.input.kind); entered(); await pGo },
        async ({ binding, tool }) => {
          seen.push(binding.input.kind)
          if (binding.input.kind === "package")
            await tool("appendTicketNote", { ticket_id: tid, node: { node_id: binding.input.input_node_id, kind: "input", text: "加财务交接。", refs: [{ kind: "package", id: p2 }] } })
        },
        async ({ binding, tool }) => {
          seen.push(binding.input.kind)
          if (binding.input.kind === "package")
            await tool("appendTicketNote", { ticket_id: tid, node: { node_id: binding.input.input_node_id, kind: "input", text: "加财务交接。", refs: [{ kind: "package", id: p2 }] } })
        },
        async ({ binding, tool }) => {
          seen.push(binding.input.kind)
          if (binding.input.kind === "package")
            await tool("appendTicketNote", { ticket_id: tid, node: { node_id: binding.input.input_node_id, kind: "input", text: "加财务交接。", refs: [{ kind: "package", id: p2 }] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await pIn
      const burst = Promise.all([
        tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } }),
        tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-b1", ticket_id: tid, text: "补1" }),
        tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-b2", ticket_id: tid, text: "补2" }),
      ])
      await new Promise(r => setTimeout(r, 30))
      release()
      await burst
      await o.waitForPackageWork()
      t.check("3 路并发输入零丢失、归入包成功写 input",
        seen.length === 4 && (await o.getTicket(tid))!.package_refs.some(r => r.id === p2))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_live_midrun_steer(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const sup = String(c.input.params?.supplement ?? "岳麓山下共成长")
    const must = String(c.input.params?.mustContain ?? "岳麓山下共成长")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        let tk: Ticket | undefined
        for (let i = 0; i < 120; i++) {
          tk = (await env.o.listTickets())[0]
          if (tk && tk.nodes.some(n => n.kind === "session")) break
          await new Promise(r => setTimeout(r, 500))
        }
        t.check("Router 完成建单并派发 Worker", Boolean(tk))
        if (tk) {
          const r = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-live-st", ticket_id: tk.ticket_id, text: sup })
          await env.o.waitForPackageWork()
          const fin = (await env.o.getTicket(tk.ticket_id))!
          t.check("运行态并发 steer 成功并落地新口号", r.status === 202 && matchPattern(resultText(fin), must), resultText(fin).slice(0, 140))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let entered!: () => void, release!: () => void
    const pIn = new Promise<void>(r => { entered = r }), pGo = new Promise<void>(r => { release = r })
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "社团纳新文案")],
      [workerSessionId(tid)]: [
        async () => { entered(); await pGo },
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `纳新文案，${must}。`, refs: [] } }) },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await pIn
      const rPromise = tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-live-st", ticket_id: tid, text: sup })
      await new Promise(r => setTimeout(r, 20))
      release()
      const r = await rPromise
      await o.waitForPackageWork()
      t.check("运行态 steer 成功且最终成果包含补充口号", r.status === 202 && matchPattern(resultText(await o.getTicket(tid)), must))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_stop_freeze_late_write(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        let tk: Ticket | undefined
        for (let i = 0; i < 120; i++) {
          tk = (await env.o.listTickets())[0]
          if (tk && tk.nodes.some(n => n.kind === "session")) break
          await new Promise(r => setTimeout(r, 500))
        }
        t.check("建单启动 Worker 后立即发送运行态 stop", Boolean(tk))
        if (tk) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-live-stop", ticket_id: tk.ticket_id })
          await env.o.waitForPackageWork()
          const stopped = (await env.o.getTicket(tk.ticket_id))!
          t.check("活跃 Worker 平稳取消、工单隐藏且不误写 interrupted", stopped.description.visible === 0 && !stopped.nodes.some(n => n.kind === "interrupted"))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let entered!: () => void, aborted = false
    const pIn = new Promise<void>(r => { entered = r })
    const { o, http, rawLoop, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "低碳出行调研")],
      [workerSessionId(tid)]: [async ({ signal }) => {
        entered()
        await new Promise<void>(r => signal.addEventListener("abort", () => { aborted = true; r() }, { once: true }))
        return { ok: true, text: "" }
      }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await pIn
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-stop", ticket_id: tid })
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("取消活跃句柄、工单隐藏且无 interrupted", aborted && rawLoop.cancelled.includes(workerSessionId(tid)) && tk.description.visible === 0 && !tk.nodes.some(n => n.kind === "interrupted"))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_merge_lock_and_early_exit(c, t) {
    const [p1, p2] = pkgKeys(c), a = newTicketId(p1), b = newTicketId(p2)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(p1)]: [createTurn(a, "班会物资")], [routerSessionId(p2)]: [createTurn(b, "班会策划")],
      [workerSessionId(a)]: [async () => {}],
      [workerSessionId(b)]: [
        async () => {},
        async () => { /* 目标 Worker 早退未调 mergeTickets */ },
        async ({ binding, tool }) => { await tool("mergeTickets", { source_ticket_id: a, target_ticket_id: b, operation_id: binding.input.operation_id }) },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      const early = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m1", source_ticket_id: a, target_ticket_id: b })
      await o.waitForPackageWork()
      const notice = (await o.listNotifications("pending")).find(item => item.code === "MERGE_INCOMPLETE")
      t.check("合并先返回 202，未提交时源单仍可用并有通知", early.status === 202
        && (await o.getTicket(a))!.description.visible === 1 && notice?.ticket_id === b && !notice.options)
      const retry = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "merge", operation_id: "u-m1", source_ticket_id: a, target_ticket_id: b })
      await o.waitForPackageWork()
      t.check("同操作号重投补齐合并成功", retry.status === 202 && (await o.getTicket(a))!.description.visible === 0 && (await o.getTicket(b))!.nodes.some(n => n.kind === "merge_in"))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_parallel_two_packages(c, t, mode) {
    const [p1, p2] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        const [r1, r2] = await Promise.all([
          tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } }),
          tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } }),
        ])
        await env.o.waitForPackageWork()
        const tickets = await env.o.listTickets()
        t.check("并发两包均立刻 200 且独立建出 2 张工单不串包", r1.status === 200 && r2.status === 200 && tickets.length === 2)
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const t1 = newTicketId(p1), t2 = newTicketId(p2)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(p1)]: [createTurn(t1, "校车提醒")], [routerSessionId(p2)]: [createTurn(t2, "篮球赛通知")],
      [workerSessionId(t1)]: [async () => {}], [workerSessionId(t2)]: [async () => {}],
    })
    try {
      const [r1, r2] = await Promise.all([
        tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } }),
        tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } }),
      ])
      await o.waitForPackageWork()
      t.check("并发两包均 200 且各自独立建单", r1.status === 200 && r2.status === 200 && (await o.listTickets()).length === 2)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_parallel_jsonl_append(c, t) {
    const n = Number(c.input.params?.concurrency ?? 10)
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    try {
      const f = new Files(root)
      const header: TicketHeader = { ticket_id: "B", title: "并发单", description: { text: "测试并发追加。" }, created_at: "2026-11-26T10:00:00+08:00" }
      const first: Node = { node_id: "B/1", created_at: "2026-11-26T10:00:00+08:00", kind: "requirement", text: "原文。", refs: [{ kind: "package", id: "pkg-1" }] }
      await f.create(header, first)
      const prefix = await readFile(f.ticketPath("B"))
      await Promise.all(Array.from({ length: n }, (_, i) => f.append("B", { node_id: `B/n${i}`, created_at: "2026-11-26T10:00:01+08:00", kind: "result", text: `r${i}`, refs: [] })))
      const after = await readFile(f.ticketPath("B"))
      const tk = (await f.ticket("B"))!
      let threw = false
      try { await f.append("B", { ...tk.nodes[1], text: "tampered" }) } catch (e) { threw = e instanceof Conflict }
      t.check(`${n} 路并发追加零丢行且原字节前缀逐字节不变`, tk.nodes.length === n + 1 && after.subarray(0, prefix.length).equals(prefix))
      t.check("重放建单/追加 false，异内容抛 Conflict，视图可见性正确",
        (await f.create(header, first)) === false && (await f.append("B", tk.nodes[1])) === false && threw
        && view([header, first, { ...first, node_id: "B/2", kind: "stop" }]).description.visible === 0)
      return { tickets: [tk], notifications: [] }
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async tm_crash_recover_pending(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const initial = Promise.withResolvers<void>()
    const env1 = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [async () => {
      initial.resolve()
      return { ok: false }
    }] })
    try {
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await initial.promise
      await env1.o.stopPackages()
      const tk = new Tickets(env1.files, () => "2026-11-26T21:00:00+08:00")
      await tk.create({ package_id: "pA", ticket_id: "SA", title: "源单", description: "源。", requirement: "源。" }, "rA")
      await tk.create({ package_id: "pB", ticket_id: "TB", title: "目标单", description: "目标。", requirement: "目标。" }, "rB")
      const mergeOp = { operation: "merge", operation_id: "u-half", source_ticket_id: "SA", target_ticket_id: "TB" }
      await env1.files.saveOperation(mergeOp)
      await env1.files.append("TB", { node_id: "TB/operation-u-half", created_at: "2026-11-26T21:01:00+08:00", kind: "merge_in", text: "已并入工单 SA，原要求和材料见来源工单。", refs: [{ kind: "operation", id: "u-half" }, { kind: "ticket", id: "SA" }] })
      const env2 = await makeCoreEnv(c, t, { [routerSessionId(pkg)]: [createTurn(tid, "值班表")], [workerSessionId(tid)]: [async () => {}] }, { root: env1.root, dot: env1.dot })
      await env2.o.resumePackages()
      await env2.o.waitForPackageWork()
      const complete = await tracedHttp(env2.http, t, "user", "POST", "/tickets/actions", mergeOp)
      const replay = await tracedHttp(env2.http, t, "user", "POST", "/tickets/actions", mergeOp)
      t.check("重启自动补齐源单 merge_out，原操作重放返回 200 REPLAYED", complete.status === 200 && (await env2.o.getTicket("SA"))!.nodes.some(n => n.kind === "merge_out") && replay.status === 200 && (replay.body as any).code === "REPLAYED")
      t.check("resumePackages 续跑未完成接管完成建单并写 package-done", Boolean(await env2.o.getTicket(tid)) && Boolean(await env2.files.getRecord("package-done", pkg)))
      await env2.o.stopPackages()
      return await snapOf(env2.o)
    } finally { await env1.o.stopPackages(); await rm(env1.root, { recursive: true, force: true }) }
  },

  async tm_crash_recover_worker_and_receipt(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const env1 = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "补投任务")],
      [workerSessionId(tid)]: [async ({ tool }) => {
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "缺附件。", refs: [{ kind: "attachment", id: "raw-rw-f" }] } })
        await tool("recordNotification", { notification_id: "n-rw", code: "INPUT_NEEDED", content: "下载？", occurred_at: "2026-11-26T21:11:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "否" }] })
      }],
    })
    try {
      await tracedHttp(env1.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await env1.o.waitForPackageWork()
      const accepted = await tracedHttp(env1.http, t, "user", "POST", "/notifications/n-rw/handle", { answer: "allow" })
      await env1.o.stopPackages()
      t.check("重启前已持久接收答复，下载待办尚未完成", accepted.status === 202
        && Boolean(await env1.files.getRecord("notice-answer", "n-rw")) && !await env1.files.getRecord("worker-reply-done", "n-rw"))

      const env2 = await makeCoreEnv(c, t, {
        [workerSessionId(tid)]: [async ({ binding, tool }) => {
          if (binding.input.kind === "download")
            await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "unblocked", text: "重启补投下载成功。", refs: [{ kind: "node", id: `${tid}/2` }] } })
        }],
      }, { root: env1.root, dot: env1.dot, store: { readPackage: async () => ({ code: "OK", records: [], missing_refs: [] }), readRawInBatch: async () => ({ code: "OK", records: [], missing_refs: [] }), download: async () => join(env1.root, "downloads", "raw-rw-f-补投附件.txt") } })
      await env2.o.resumePackages()
      await env2.o.waitForPackageWork()
      const count1 = (await env2.o.getTicket(tid))!.nodes.length
      const h2 = await tracedHttp(env2.http, t, "user", "POST", "/notifications/n-rw/handle", { answer: "allow" })
      t.check("重启后补投完成 unblocked 且二次 handle 幂等 REPLAYED 无重复节点",
        h2.status === 200 && (h2.body as any).code === "REPLAYED"
        && (await env2.o.getTicket(tid))!.nodes.some(n => n.kind === "unblocked")
        && Boolean(await env2.files.getRecord("notice-delivered", "n-rw"))
        && (await env2.o.getTicket(tid))!.nodes.length === count1)
      return await snapOf(env2.o)
    } finally { await rm(env1.root, { recursive: true, force: true }) }
  },
}
