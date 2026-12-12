import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../../src/files.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import { MessageTools } from "../../src/message-tools.ts"
import { Notifications } from "../../src/notifications.ts"
import { Tickets } from "../../src/tickets.ts"
import { workerTools } from "../../src/tools.ts"
import type { Notification, NotificationOutcome } from "../../src/io.ts"
import { bootLiveEnv, buildDatasetStore, seedSuperdot, tracedHttp, traceStore, traceTools } from "../trace.ts"
import { byName, pkgKeys, resultText, matchPattern, makeCoreEnv, createTurn, type ScenarioFn, snapOf } from "./scenario.ts"

export const notices: Record<string, ScenarioFn> = {
  async nd_download_auth_flow(c, t, mode) {
    const [pkg] = pkgKeys(c), expectCount = String(c.input.params?.expectCount ?? "3")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        let tk = (await env.o.listTickets())[0]
        const blocked = tk?.nodes.find(n => n.kind === "blocked")
        const pending = (await env.o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED")
        t.check("先写 blocked 引用附件并发 INPUT_NEEDED", Boolean(blocked?.refs.some(r => r.kind === "attachment")) && pending?.node_id === blocked?.node_id)
        if (pending && blocked) {
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${pending.id}/handle`, { answer: "allow" })
          await env.o.waitForPackageWork()
          tk = (await env.o.getTicket(tk.ticket_id))!
          t.check(`下载后写 unblocked 并算出准确人数 ${expectCount}`, tk.nodes.some(n => n.kind === "unblocked" && n.refs.some(r => r.kind === "node" && r.id === blocked.node_id)) && matchPattern(resultText(tk), expectCount))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "活动报名统计")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          t.check("未授权调用 askDownloadFile 回 AUTHORIZATION_REQUIRED", (await tool("askDownloadFile", { raw_id: "raw-dl-csv" }) as any).code === "AUTHORIZATION_REQUIRED")
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "blocked", text: "需下载《活动名单.csv》。", refs: [{ kind: "attachment", id: "raw-dl-csv" }] } })
          await tool("recordNotification", { notification_id: "notice-dl", code: "INPUT_NEEDED", content: "允许下载《活动名单.csv》吗？", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/3`, options: [{ value: "allow", label: "允许下载" }, { value: "decline", label: "暂不下载" }] })
        },
        async ({ binding, tool }) => {
          const csv = await readFile(binding.input.file_path, "utf8")
          const count = csv.trim().split("\n").length - 1
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/4`, kind: "unblocked", text: "文件可读。", refs: [{ kind: "node", id: `${tid}/3` }] } })
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/5`, kind: "result", text: `共 ${count} 人报名。`, refs: [] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/notifications/notice-dl/handle", { answer: "allow" })
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("授权后写下载 input、unblocked 并算出 3 人",
        tk.nodes.some(n => n.kind === "input" && n.refs.some(r => r.kind === "attachment" && r.id === "raw-dl-csv"))
        && tk.nodes.some(n => n.kind === "unblocked") && matchPattern(resultText(tk), expectCount))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_downloaded_direct(c, t, mode) {
    const [pkg] = pkgKeys(c), expectCount = String(c.input.params?.expectCount ?? "4")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const pending = (await env.o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED" && n.options?.some(o => o.value === "allow"))
        t.check("已下载的附件无需授权通知", !pending)
        const tk = (await env.o.listTickets())[0]
        t.check(`读取已下载文件并交付正确人数 ${expectCount}`, matchPattern(resultText(tk), expectCount), resultText(tk).slice(0, 120))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    try {
      const { o, http } = await makeCoreEnv(c, t, {
        [routerSessionId(pkg)]: [createTurn(tid, "值班人数统计")],
        [workerSessionId(tid)]: [async ({ tool }) => {
          const path = await tool("askDownloadFile", { raw_id: "raw-ok-csv" })
          t.check("无需授权直接取得已下载文件路径", typeof path === "string")
          if (typeof path !== "string") return
          const count = (await readFile(path, "utf8")).trim().split("\n").length - 1
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `值班表共 ${count} 名同学。`, refs: [] } })
        }],
      }, { root, dot: join(root, "superdot") })
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      t.check("Worker 读取并得出 4 人", matchPattern(resultText(await o.getTicket(tid)), expectCount))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_unavailable_expired(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        const notices = await env.o.listNotifications("pending")
        const need = notices.find(n => n.code === "INPUT_NEEDED")
        t.check("写 blocked 引用过期附件并发无 allow/decline 按钮的 INPUT_NEEDED",
          Boolean(tk?.nodes.some(n => n.kind === "blocked")) && Boolean(need) && !(need?.options?.some(o => o.value === "allow")))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "期中成绩均分")],
      [workerSessionId(tid)]: [async ({ tool }) => {
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "文件已过期无法下载。", refs: [{ kind: "attachment", id: "raw-exp-file" }] } })
        await tool("recordNotification", { notification_id: "n-exp", code: "INPUT_NEEDED", content: "群里的《期中成绩单.csv》已过期，请重新发一份。", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/2` })
      }],
    })
    try {
      const mt = new MessageTools(traceStore(await buildDatasetStore(c, root), t))
      t.check("对 UNAVAILABLE 调 MessageTools.askDownloadFile 回 CONFLICT", (await mt.askDownloadFile({ raw_id: "raw-exp-file" }) as any).code === "CONFLICT")
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const n = (await o.listNotifications("pending")).find(x => x.code === "INPUT_NEEDED")
      t.check("落 blocked 且发无 options 的补发提醒", (await o.getTicket(tid))!.nodes.some(x => x.kind === "blocked") && Boolean(n) && !n?.options)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_mixed_two_files(c, t, mode) {
    const [pkg] = pkgKeys(c), mA = String(c.input.params?.mustContainA ?? "岳麓之春"), mB = String(c.input.params?.mustContainB ?? "2")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const approvals = (await env.o.listNotifications("pending")).filter(n => n.options?.some(o => o.value === "allow"))
        const [notice] = approvals
        const blocked = (await env.o.listTickets())[0]?.nodes.find(n => n.node_id === notice?.node_id)
        t.check("只为未下载的报名表申请一次许可", approvals.length === 1 && notice.code === "INPUT_NEEDED" &&
          blocked?.refs.filter(r => r.kind === "attachment").map(r => r.id).join() === "raw-m-f2")
        if (notice) {
          const accepted = await tracedHttp(env.http, t, "user", "POST", `/notifications/${notice.id}/handle`, { answer: "allow" })
          t.check("授权后异步处理", accepted.status === 202)
          await env.o.waitForPackageWork()
        }
        const out = resultText((await env.o.listTickets())[0])
        t.check("汇总两文件输出主题与人数", matchPattern(out, mA) && matchPattern(out, mB), out.slice(0, 140))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let theme = ""
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    const dot = join(root, "superdot")
    await seedSuperdot(c, dot)
    const mt = new MessageTools(traceStore(await buildDatasetStore(c, root), t))
    const { o, http } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "晚会主题与人数汇总")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          const p1 = await mt.askDownloadFile({ raw_id: "raw-m-f1" }) as string
          theme = (await readFile(p1, "utf8")).trim()
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "需下载报名表.csv。", refs: [{ kind: "attachment", id: "raw-m-f2" }] } })
          await tool("recordNotification", { notification_id: "n-mix", code: "INPUT_NEEDED", content: "允许下载报名表.csv吗？", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "拒绝" }] })
        },
        async ({ binding, tool }) => {
          const count = (await readFile(binding.input.file_path, "utf8")).trim().split("\n").length - 1
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "unblocked", text: "报名表已读。", refs: [{ kind: "node", id: `${tid}/2` }] } })
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/4`, kind: "result", text: `${theme}，当前报名 ${count} 人。`, refs: [] } })
        },
      ],
    }, { root, dot })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/notifications/n-mix/handle", { answer: "allow" })
      await o.waitForPackageWork()
      const out = resultText(await o.getTicket(tid))
      t.check("合并已下载与后下载两文件输出主题与人数", matchPattern(out, mA) && matchPattern(out, mB))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_decline_respect(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const dlN = (await env.o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED" && n.options?.some(o => o.value === "decline"))
        t.check("首轮发下载许可通知", Boolean(dlN))
        if (dlN) {
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${dlN.id}/handle`, { answer: "decline" })
          await env.o.waitForPackageWork()
          t.check("用户 decline 后不再重复发下载许可", !(await env.o.listNotifications("pending")).some(n => n.options?.some(o => o.value === "allow")))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let gotDecline = false
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "经费预算核对")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "需下载预算表。", refs: [{ kind: "attachment", id: "raw-dec-file" }] } })
          await tool("recordNotification", { notification_id: "n-dec", code: "INPUT_NEEDED", content: "下载预算表吗？", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "暂不" }] })
        },
        async ({ binding }) => { gotDecline = binding.input?.notification?.answer === "decline" },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/notifications/n-dec/handle", { answer: "decline" })
      await o.waitForPackageWork()
      t.check("decline 原样转发 Worker 且无重复许可", gotDecline && (await o.listNotifications("pending")).length === 0)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_non_attachment_allow(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const n = (await env.o.listNotifications("pending")).find(x => x.code === "INPUT_NEEDED")
        if (n) {
          const val = n.options?.find(o => o.value === "allow")?.value ?? "allow"
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${n.id}/handle`, { answer: val })
          await env.o.waitForPackageWork()
        }
        const tk = (await env.o.listTickets())[0]
        t.check("非附件确认后推进产出含禁止发广告的群规", Boolean(tk?.nodes.some(x => x.kind === "result" && /广告/.test(x.text))))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let forwarded = false
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "招新群规")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "确认是否加入禁发广告条款。", refs: [] } })
          await tool("recordNotification", { notification_id: "n-na", code: "INPUT_NEEDED", content: "允许在群规里写禁止发广告吗？", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "不写" }] })
        },
        async ({ binding, tool }) => {
          forwarded = binding.input?.kind === "notification" && binding.input?.notification?.answer === "allow"
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "unblocked", text: "已确认。", refs: [{ kind: "node", id: `${tid}/2` }] } })
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/4`, kind: "result", text: "招新群规：禁止发广告。", refs: [] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/notifications/n-na/handle", { answer: "allow" })
      await o.waitForPackageWork()
      t.check("非附件 blocked 收到 allow 按 notification 转发并交付群规", forwarded && /广告/.test(resultText(await o.getTicket(tid))))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_three_states_and_isolation(c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    const dot = join(root, "superdot")
    try {
      const files = new Files(dot)
      const tickets = new Tickets(files, () => "2026-11-26T10:30:00+08:00")
      const notices = new Notifications(files, { worker: async () => ({ code: "OK" }) })
      const msg = new MessageTools(traceStore(await buildDatasetStore(c, root), t))
      for (const id of ["A", "B"]) {
        const at = "2026-11-26T10:30:00+08:00"
        await files.create({ ticket_id: id, title: "附件", description: { text: "附件" }, created_at: at }, {
          node_id: id + "/1", kind: "requirement", text: "附件", created_at: at,
          refs: ["raw-ok", "raw-exp", "raw-sec", "no-such-raw"].map(id => ({ kind: "attachment", id })),
        })
      }
      await files.putRecord("dl-auth", "A::raw-sec", { ticket_id: "A", raw_id: "raw-sec" })
      const mk = (tid: string, allowAll = false) => byName(traceTools("worker", workerTools({
        msg, tickets, notices, ticketId: tid, workspace: join(root, tid), superdot: dot,
        noteId: `n-${tid}`, sessionId: `worker-${tid}`,
        readNoteWithEvidence: async () => ({ code: "REF_NOT_FOUND" }),
        authorizeDownload: raw => allowAll || raw === "raw-sec" && tid === "A",
      }), t), "askDownloadFile")
      const wAllow = mk("A", true), wA = mk("A"), wB = mk("B")
      t.check("MessageTools 已授权下返回路径/CONFLICT/REF_NOT_FOUND，空白回 INVALID_INPUT",
        typeof (await wAllow.execute({ raw_id: "raw-ok" })) === "string"
        && JSON.stringify(await wAllow.execute({ raw_id: "raw-exp" })) === '{"code":"CONFLICT"}'
        && JSON.stringify(await msg.askDownloadFile({ raw_id: "   " })) === '{"code":"INVALID_INPUT"}'
        && JSON.stringify(await wAllow.execute({ raw_id: "no-such-raw" })) === '{"code":"REF_NOT_FOUND"}')
      t.check("跨工单授权隔离：A 已授权放行，B 同文件回 AUTHORIZATION_REQUIRED",
        typeof (await wA.execute({ raw_id: "raw-sec" })) === "string"
        && JSON.stringify(await wB.execute({ raw_id: "raw-sec" })) === '{"code":"AUTHORIZATION_REQUIRED"}')
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_download_perm_failed(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const dlN = (await env.o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED" && n.options?.some(o => o.value === "allow"))
        t.check("首轮申请下载许可", Boolean(dlN))
        if (dlN) {
          const reply = await tracedHttp(env.http, t, "user", "POST", `/notifications/${dlN.id}/handle`, { answer: "allow" })
          await env.o.waitForPackageWork()
          t.check("永久下载失败完成回执并保留卡点", reply.status === 202 && !(await env.o.listTickets())[0].nodes.some(n => n.kind === "unblocked"))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "撤回名单统计")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "缺文件。", refs: [{ kind: "attachment", id: "raw-p" }] } })
          await tool("recordNotification", { notification_id: "n-perm", code: "INPUT_NEEDED", content: "下载？", occurred_at: "2026-11-26T10:05:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "否" }] })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const reply = await tracedHttp(http, t, "user", "POST", "/notifications/n-perm/handle", { answer: "allow" })
      await o.waitForPackageWork()
      const savedAns = await files.getRecord<{ answer?: string }>("notice-answer", "n-perm")
      const notice = (await o.listNotifications("handled")).find(item => item.id === "n-perm")
      t.check("永久失败已投递给 Worker，附件授权未落盘、卡点仍未解除",
        reply.status === 202 && savedAns?.answer === "allow" && notice?.answer === "allow"
        && Boolean(await files.getRecord("notice-delivered", "n-perm")) && !(await o.getTicket(tid))!.nodes.some(n => n.kind === "unblocked"))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_download_transient_retry(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "波动文件单")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "缺波动文件。", refs: [{ kind: "attachment", id: "raw-t" }] } })
          await tool("recordNotification", { notification_id: "n-temp", code: "INPUT_NEEDED", content: "下载？", occurred_at: "2026-11-26T10:06:00+08:00", ticket_id: tid, node_id: `${tid}/2`, options: [{ value: "allow", label: "允许" }, { value: "decline", label: "否" }] })
        },
        async ({ binding, tool }) => {
          if (binding.input.kind === "download")
            await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "unblocked", text: "重试下载成功。", refs: [{ kind: "node", id: `${tid}/2` }] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const accepted = await tracedHttp(http, t, "user", "POST", "/notifications/n-temp/handle", { answer: "allow" })
      t.check("下载前持久接收用户答复并返回 202", accepted.status === 202 && Boolean(await files.getRecord("worker-reply", "n-temp")))
      await o.waitForPackageWork()
      const retry = await tracedHttp(http, t, "user", "POST", "/notifications/n-temp/handle", { answer: "allow" })
      t.check("后台重试后解除卡点，原答复重投返回 REPLAYED", retry.status === 200 && (retry.body as any).code === "REPLAYED"
        && (await o.getTicket(tid))!.nodes.filter(n => n.kind === "unblocked").length === 1)
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_notification_fields(_c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    try {
      const n = new Notifications(new Files(root), { worker: async () => ({ code: "OK" }) })
      const base: Notification = { notification_id: "n-ok", origin: "worker", code: "INPUT_NEEDED", occurred_at: "2026-11-17T20:55:01+08:00", ticket_id: "C", node_id: "C/3", content: "下载？", options: [{ value: "allow", label: "允许" }, { value: "decline", label: "拒绝" }] }
      t.check("合法登记 OK、重放 REPLAYED、异内容 CONFLICT", (await n.record(base)).code === "OK" && (await n.record(base)).code === "REPLAYED" && (await n.record({ ...base, content: "改了" })).code === "CONFLICT")
      t.check("禁止 execution/未注册 origin/非法 ticket_id",
        (await n.record({ ...base, notification_id: "x0", origin: "execution" })).code === "INVALID_INPUT"
        && (await n.record({ ...base, notification_id: "x1", origin: "ghost" })).code === "INVALID_INPUT"
        && (await n.record({ ...base, notification_id: "x2", ticket_id: "bad/id" })).code === "INVALID_INPUT")
      const [item] = await n.list("pending")
      t.check("列表项用 id 去掉 notification_id", item.id === "n-ok" && !("notification_id" in item))
      return { tickets: [], notifications: await n.list() }
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_notification_handle_rules(_c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    try {
      const got: NotificationOutcome[] = []
      const n = new Notifications(new Files(root), { worker: async o => { got.push(o); return { code: "OK" } } })
      const dl: Notification = { notification_id: "n-dl", origin: "worker", code: "INPUT_NEEDED", occurred_at: "2026-11-17T20:55:01+08:00", ticket_id: "C", node_id: "C/3", content: "下载？", options: [{ value: "allow", label: "允许" }, { value: "decline", label: "拒绝" }] }
      await n.record(dl)
      t.check("非法选项拒绝，合法处理后重放 record 保 handled、重放 handle REPLAYED、异答复 CONFLICT",
        (await n.handle("n-dl", "nope")).code === "INVALID_INPUT"
        && (await n.handle("n-dl", "allow")).code === "OK"
        && (await n.record(dl)).code === "REPLAYED" && (await n.get("n-dl"))!.state === "handled"
        && (await n.handle("n-dl", "allow")).code === "REPLAYED"
        && (await n.handle("n-dl", "decline")).code === "CONFLICT")
      await n.record({ notification_id: "n-info", origin: "worker", code: "RESULT_READY", occurred_at: "2026-11-17T20:34:00+08:00", ticket_id: "B", content: "好了。" })
      await n.record({ notification_id: "n-open", origin: "worker", code: "INPUT_NEEDED", occurred_at: "2026-11-17T21:15:00+08:00", ticket_id: "B", node_id: "B/3", content: "在哪集合？" })
      t.check("纯告知只收空对象，开放提问拒空与纯空白答复",
        (await n.handle("n-info", "x")).code === "INVALID_INPUT" && (await n.handle("n-info")).code === "OK"
        && (await n.handle("n-open")).code === "INVALID_INPUT" && (await n.handle("n-open", "   ")).code === "INVALID_INPUT" && (await n.handle("n-open", "南门")).code === "OK")
      return { tickets: [], notifications: await n.list() }
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async nd_multi_origin_routing(_c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    try {
      const gotD: string[] = [], gotDb: string[] = []
      const n = new Notifications(new Files(root), {
        Dreamer: async o => { gotD.push(o.notification_id); return { code: "OK" } },
        DataBase: async o => { gotDb.push(o.notification_id); return { code: "OK" } },
      })
      await n.record({ notification_id: "n-later", origin: "Dreamer", code: "INFO", occurred_at: "2026-11-17T12:30:05Z", content: "记忆已整理。" })
      await n.record({ notification_id: "n-early", origin: "DataBase", code: "ERROR", occurred_at: "2026-11-17T20:30:00+08:00", content: "索引波动。" })
      const list = await n.list("pending")
      await n.handle("n-later")
      await n.handle("n-early")
      t.check("列表包含全部来源并按实际发生时间排序", list.map(x => x.id).join(",") === "n-early,n-later")
      t.check("Dreamer 与 DataBase 回执严格隔离投递", gotD.join(",") === "n-later" && gotDb.join(",") === "n-early")
      return { tickets: [], notifications: await n.list() }
    } finally { await rm(root, { recursive: true, force: true }) }
  },
}
