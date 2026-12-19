import { mkdir, rm, writeFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { join } from "node:path"
import { LlmError } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import { Files } from "../../src/files.ts"
import { Http } from "../../src/http.ts"
import { key, newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import { MessageTools } from "../../src/message-tools.ts"
import { loadRolePrompt } from "../../src/prompts.ts"
import { Orchestrator } from "../../src/orchestrator.ts"
import { DshAgentLoop } from "../../src/dsh/loop.ts"
import * as HnuPlugin from "../../src/dsh/plugin.ts"
import { bootLiveEnv, bootMockDsh, buildDatasetStore, createFakeWebServer, seedSuperdot, textReply, toolReply, tracedHttp, traceLoop, traceStore } from "../trace.ts"
import { currentResources, pkgKeys, resultText, lastResultText, matchPattern, type ScenarioFn, snapOf } from "./scenario.ts"

// 真实 DSH 测试栈只替换模型输出。读包、分组、融合全部经注册工具执行。
function routeStep(step: number, pkg: string) {
  if (step === 1) return toolReply(`read-${pkg}`, "readPackage", { package_id: pkg })
  if (step === 2) return toolReply(`candidates-${pkg}`, "readCandidateTickets", {})
  if (step === 3) return toolReply(`create-${pkg}`, "createTicket", { package_ids: [pkg] })
  return textReply("已分组")
}
function fusionStep(step: number, pkg: string, title: string, description: string, requirement: string) {
  if (step === 1) return toolReply(`worker-read-${pkg}`, "readPackage", { package_id: pkg })
  return toolReply(`fuse-${pkg}`, "fusePackages", { title, description, requirement })
}

export const dsh: Record<string, ScenarioFn> = {
  async dsh_plugin_mount_and_guards(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    let step = 0, workerStep = 0
    const workerStarted = Promise.withResolvers<AbortSignal>()
    let workerAborted = false
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      if (String(opts.sessionId ?? "") === routerSessionId(superdot)) {
        step++
        yield* routeStep(step, pkg); return
      }
      if (opts.sessionId === workerSessionId(tid) && ++workerStep <= 2) {
        yield* fusionStep(workerStep, pkg, "迎新节目单", "简述。", "做一份迎新晚会节目单。"); return
      }
      if (opts.sessionId === workerSessionId(tid) && opts.signal) {
        workerStarted.resolve(opts.signal)
        try { await sleep(5000, undefined, { signal: opts.signal }) }
        finally { workerAborted = opts.signal.aborted }
      }
      yield* textReply("ok")
    })
    const prevModel = process.env.HNU_EXECUTION_MODEL
    process.env.HNU_EXECUTION_MODEL = "m1"
    try {
      await seedSuperdot(c, superdot)
      const webServer = createFakeWebServer()
      webServer.register({ kind: "prefix", path: "/api", handler: (_req: any, res: any) => { res.writeHead(200); res.end("dsh-rpc") } })
      const folder = { title: "router", sessionIds: [] as string[], async setTitle(s: string) { this.title = s }, async attachSession(id: string) { this.sessionIds.push(id) }, async insertSessionBefore(id: string) { this.sessionIds.push(id) } }
      ctx.provide("webServer" as never, webServer as never)
      ctx.provide("connection" as never, { authenticatedUrl: (u: string) => u + "/?token=t" } as never)
      ctx.provide("workspaceRegistry" as never, { create: async () => folder } as never)
      ctx.provide("sessionTitle" as never, { get: (s: any) => ({ title: s.title }), rename: (s: any, title: string) => { s.title = title } } as never)
      ctx.provide("sessionProjectionCache" as never, { cachedSnapshot: () => undefined, write: async () => {}, coldSnapshot: () => {} } as never)
      const files = new Files(superdot)
      const notesTicket = "timed-note"
      const at = new Date(Date.now() - 86_400_000 + 1200).toISOString()
      await files.create({ ticket_id: notesTicket, title: "已确认工单", description: { text: "纪要" }, created_at: at },
        { node_id: notesTicket + "/note", kind: "note", text: "纪要用学校模板。", refs: [{ kind: "note", id: "timed-note" }], created_at: at })
      await files.putRecord("memory-settings", "policy", {
        note_delay_minutes: 0, review_strategy: "time", review_days: 1, review_count: 10, habits: "",
      })
      await ctx.plugin(HnuPlugin, { superdot, executionToken: "bench-token", store: traceStore(await buildDatasetStore(c, root), t) })
      const send = async (actor: "watchdog" | "user", method: string, url: string, body?: string, headers?: Record<string, string>) => {
        const ev = t.emit(actor, "http", `${method} ${url}`, { target: "host" })
        const res = await webServer.dispatch(method, url, body, { authorization: "Bearer bench-token", ...headers })
        ev.summary = `HTTP ${res.status}`; ev.detail = { body, headers, response: res }; ev.ok = res.status >= 200 && res.status < 300
        return res
      }
      t.check("/api/rpc 与 HNU 子前缀共存", (await send("user", "GET", "/api/rpc")).body === "dsh-rpc")
      t.check("HTTP 400 无效包拦截生效", (await send("watchdog", "POST", "/api/router/notify", "{}")).status === 400)
      const okRes = await send("watchdog", "POST", "/api/router/notify", JSON.stringify({ package_ref: { id: pkg } }))
      const signal = await Promise.race([workerStarted.promise, sleep(3000, undefined, { ref: false })])
      const listed = JSON.parse((await send("user", "GET", "/api/tickets")).body).items ?? []
      t.check("建单、持久化 Worker 会话与目录挂载全部成功",
        okRes.status === 200 && !!signal && listed.some(({ ticket }) => ticket.ticket_id === tid) && folder.sessionIds.includes(routerSessionId(superdot))
        && Boolean(await ctx.sessionPersistence.stat(SessionId(workerSessionId(tid)))))
      let reviews: string[] = []
      for (let i = 0; i < 80 && !reviews.length; i++) {
        await sleep(25)
        reviews = await files.recordIds("memory-review")
      }
      t.check("装载插件后只按时间自动开批", reviews.length === 1)
      const notifications = JSON.parse((await send("user", "GET", "/api/notifications")).body).items ?? []
      await dispose()
      t.check("卸载取消在途模型并落盘中断节点", workerAborted &&
        Boolean((await files.ticket(tid))?.nodes.some(node => node.kind === "interrupted")))
      return { tickets: listed.map(x => x.ticket), notifications }
    } finally {
      if (prevModel === undefined) delete process.env.HNU_EXECUTION_MODEL
      else process.env.HNU_EXECUTION_MODEL = prevModel
      await dispose(); await rm(root, { recursive: true, force: true })
    }
  },

  async dsh_live_skill_loading(c, t, mode) {
    const [pkg] = pkgKeys(c), must = String(c.input.params?.mustContain ?? "HNU-DOC-2026")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const out = resultText((await env.o.listTickets())[0])
        t.check(`真实 DSH + 真模型加载本地 Skill 并落实「${must}」`, matchPattern(out, must), out.slice(0, 140))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let rStep = 0, wStep = 0, workerStep = 0, indexed = false
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? "")
      if (sid === routerSessionId(superdot)) {
        rStep++
        yield* routeStep(rStep, pkg); return
      }
      if (opts.sessionId === workerSessionId(tid) && ++workerStep <= 2) {
        yield* fusionStep(workerStep, pkg, "公文通知", "按规范。", "按 hnu-notice 写通知。"); return
      }
      if (sid === workerSessionId(tid)) {
        if (currentResources(opts).includes("hnu-notice")) indexed = true
        wStep++
        if (wStep === 1) { yield* toolReply("w1", "skill", { name: "hnu-notice" }); return }
        if (wStep === 2 && opts.messages.some(m => m.role === "tool" && JSON.stringify(m.content).includes(must))) {
          yield* toolReply("w2", "publishResult", { node_id: `${tid}/2`, content: `图书馆周末延长至 23 点。公文编号：${must}` }); return
        }
      }
      yield* textReply("ok")
    })
    try {
      await seedSuperdot(c, superdot)
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files: new Files(superdot), loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)) })
      await tracedHttp(new Http(o), t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      t.check("Worker 通过当前资料找到本地 Skill 并落实公文编号", indexed && matchPattern(resultText(await o.getTicket(tid)), must))
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },

  async dsh_retry_503_and_fatal_403(c, t) {
    const [p1, p2] = pkgKeys(c), t1 = newTicketId(p1), t2 = newTicketId(p2)
    const steps = new Map<string, number>()
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? ""), n = (steps.get(sid) ?? 0) + 1
      steps.set(sid, n)
      if (sid === routerSessionId(superdot)) {
        yield* routeStep(n <= 4 ? n : n - 4, n <= 4 ? p1 : p2); return
      }
      if (n <= 2 && (sid === workerSessionId(t1) || sid === workerSessionId(t2))) {
        const normal = sid === workerSessionId(t1)
        yield* fusionStep(n, normal ? p1 : p2, normal ? "正常单" : "403单", "简述。", "需求。"); return
      }
      if (sid === workerSessionId(t1)) { yield* textReply("ok"); return }
      if (sid === workerSessionId(t2)) throw new LlmError("insufficient balance", "AUTH", { status: 403 })
      yield* textReply("ok")
    })
    try {
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files: new Files(superdot), loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)), prompts: { router: "R", worker: "W" } })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await o.waitForPackageWork()
      t.check("真实 DSH 正常完成无 interrupted", !(await o.getTicket(t1))!.nodes.some(n => n.kind === "interrupted"))
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      t.check("真实 DSH 403 故障由宿主准确记录 interrupted", (await o.getTicket(t2))!.nodes.some(n => n.kind === "interrupted"))
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },

  async dsh_router_403_wake_dedup(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    let calls = 0, workerStep = 0
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      if (String(opts.sessionId ?? "") === routerSessionId(superdot)) {
        calls++
        if (calls === 1) throw new LlmError("insufficient balance", "AUTH", { status: 403 })
        yield* routeStep(calls - 1, pkg); return
      }
      if (opts.sessionId === workerSessionId(tid) && ++workerStep <= 2) {
        yield* fusionStep(workerStep, pkg, "续跑单", "简述。", "要求。"); return
      }
      yield* textReply("done")
    })
    let o2: Orchestrator | undefined
    try {
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const files = new Files(superdot)
      const store = new MessageTools(traceStore(await buildDatasetStore(c, root), t))
      const o = new Orchestrator({ superdot, files, loop, store, prompts: { router: "R", worker: "W" } })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await o.stopPackages()
      t.check("真实 DSH 首轮 403 未关闭 package-done 并记录 attempt",
        !(await files.getRecord("package-done", pkg)) && (await files.getRecord<{ n: number }>("router-attempt", pkg))?.n === 1)
      o2 = new Orchestrator({ superdot, files, loop, store, prompts: { router: "R", worker: "W" } })
      await o2.resumePackages()
      await o2.waitForPackageWork()
      const error = (await o2.listNotifications("pending")).find(item => item.code === "ERROR")
      t.check("重启保留鉴权失败待办和 ERROR 通知", error?.origin === "router" && calls === 1)
      if (error) await o2.handleNotification(error.id)
      await o2.waitForPackageWork()
      t.check("处理 ERROR 后用新 requestId 接续并建单", Boolean(await o2.getTicket(tid)))
      return await snapOf(o2)
    } finally {
      if (o2) await o2.stopPackages()
      await dispose(); await rm(root, { recursive: true, force: true })
    }
  },

  async dsh_concurrent_steer_and_guard(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    let inFlight!: () => void, release!: () => void
    const pIn = new Promise<void>(r => { inFlight = r }), pGo = new Promise<void>(r => { release = r })
    let rCalls = 0, wCalls = 0, workerStep = 0, bashDenied = false
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? "")
      if (sid === routerSessionId(superdot)) {
        rCalls++
        if (rCalls <= 2) { yield* routeStep(rCalls, pkg); return }
        if (rCalls === 3) { yield* toolReply("rr1", "recordNotification", { package_ids: [pkg], content: "建单？", options: [{ value: "create", label: "建单" }, { value: "ignore", label: "忽略" }] }); return }
        if (rCalls === 4) { yield* textReply("waiting"); return }
        if (rCalls === 5) {
          const exposed = new Set((opts.tools ?? []).map(tool => tool.name))
          if (["bash", "write", "edit", "glob", "grep", "present"].some(name => exposed.has(name))) return
          yield* toolReply("rr2", "write", { file_path: join(superdot, "tickets", "x.txt"), content: "x" }); return
        }
        if (rCalls === 6) {
          const last = opts.messages.at(-1)
          if (last?.role === "tool" && last.isError === true) bashDenied = true
          yield* toolReply("rr-read", "readPackage", { package_id: pkg }); return
        }
        if (rCalls === 7) { yield* toolReply("rr3", "readCandidateTickets", {}); return }
        if (rCalls === 8) { yield* toolReply("rr4", "createTicket", { package_ids: [pkg] }); return }
      }
      if (sid === workerSessionId(tid)) {
        if (++workerStep <= 2) { yield* fusionStep(workerStep, pkg, "并发单", "简述。", "要求。"); return }
        wCalls++
        if (wCalls === 1) { inFlight(); await pGo; yield* textReply("t1"); return }
      }
      yield* textReply("done")
    })
    try {
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files: new Files(superdot), loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)), prompts: { router: "R", worker: "W" } })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const handleP = tracedHttp(http, t, "user", "POST", `/notifications/${(await o.listNotifications("pending"))[0].id}/handle`, { answer: "create" })
      await pIn
      const actP = tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-live-steer", ticket_id: tid, text: "中途加一条。" })
      await new Promise(r => setTimeout(r, 30))
      release()
      const [, act] = await Promise.all([handleP, actP])
      await o.waitForPackageWork()
      t.check("ROUTE_REVIEW 复判 + routerBashGuard 实拦 + 并发补充零写锁异常", act.status === 202 && bashDenied && wCalls >= 2)
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },

  async dsh_stop_resume_memory_note(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    let entered!: () => void
    const pIn = new Promise<void>(r => { entered = r })
    let rStep = 0, wStep = 0, workerStep = 0
    const promptsSeen: string[] = []
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? "")
      if (sid === routerSessionId(superdot)) {
        rStep++
        yield* routeStep(rStep, pkg); return
      }
      if (opts.sessionId === workerSessionId(tid) && ++workerStep <= 2) {
        yield* fusionStep(workerStep, pkg, "强停单", "简述。", "要求。"); return
      }
      if (sid === workerSessionId(tid)) {
        promptsSeen.push(currentResources(opts))
        wStep++
        if (wStep === 1) { entered(); await new Promise<void>((_, rej) => { opts.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true }) }); return }
        if (wStep === 2) { yield* textReply("resumed"); return }
      }
      yield* textReply("ok")
    })
    try {
      await seedSuperdot(c, superdot)
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files: new Files(superdot), loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)) })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await pIn
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "stop", operation_id: "u-s1", ticket_id: tid })
      await o.waitForPackageWork()
      t.check("运行中强停隐藏", (await o.getTicket(tid))!.description.visible === 0)
      await writeFile(join(superdot, "memory", "MEMORY.md"), "记忆版本二：改为绿色。")
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "resume", operation_id: "u-r1", ticket_id: tid })
      await o.waitForPackageWork()
      t.check("resume 热加载新 MEMORY.md", (await o.getTicket(tid))!.description.visible === 1 && promptsSeen[0].includes("版本一") && promptsSeen.at(-1)!.includes("版本二") && wStep >= 2)
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },

  async dsh_live_session_continuity(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const sup = String(c.input.params?.supplement ?? "用上轮代号写邀请函")
    const must = String(c.input.params?.mustContain ?? "星火计划-HNU")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        t.check("首轮建单成功", Boolean(tk))
        if (tk) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-cont", ticket_id: tk.ticket_id, text: sup })
          await env.o.waitForPackageWork()
          const updated = (await env.o.getTicket(tk.ticket_id))!
          const fin = lastResultText(updated)
          const persisted = Boolean(await env.ctx.sessionPersistence.stat(SessionId(workerSessionId(tk.ticket_id))))
          t.check(`续用同一 Session 记住专属代号「${must}」且日志持久化`, matchPattern(fin, must) && persisted, fin.slice(0, 140))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    let rStep = 0, wStep = 0, workerStep = 0, remembered = false
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? "")
      if (sid === routerSessionId(superdot)) {
        rStep++
        yield* routeStep(rStep, pkg); return
      }
      if (opts.sessionId === workerSessionId(tid) && ++workerStep <= 2) {
        yield* fusionStep(workerStep, pkg, "科创备忘", "简述。", `项目代号${must}`); return
      }
      if (sid === workerSessionId(tid)) {
        wStep++
        if (wStep === 1) { yield* toolReply("w1", "appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `已确认代号：${must}`, refs: [] } }); return }
        if (wStep === 2) { yield* textReply("ok1"); return }
        if (wStep === 3) {
          remembered = JSON.stringify(opts.messages).includes(must)
          yield* toolReply("w2", "appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "result", text: `诚邀加入${must}！`, refs: [] } }); return
        }
      }
      yield* textReply("ok")
    })
    try {
      const files = new Files(superdot)
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files, loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)), prompts: { router: "R", worker: "W" } })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-cont", ticket_id: tid, text: sup })
      await o.waitForPackageWork()
      const persisted = Boolean(await ctx.sessionPersistence.stat(SessionId(workerSessionId(tid))))
      t.check("真实 DSH resume 保留首轮历史上下文且持久化可读", remembered && matchPattern(lastResultText(await o.getTicket(tid)), must) && persisted)
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },

  async dsh_live_memory_hot_reload(c, t, mode) {
    const [p1, p2] = pkgKeys(c)
    const memV2 = String(c.input.params?.memoryV2 ?? "落款-新版乙")
    const v1 = String(c.input.params?.mustV1 ?? "落款-旧版甲"), v2 = String(c.input.params?.mustV2 ?? "落款-新版乙")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
        await env.o.waitForPackageWork()
        const tk1 = (await env.o.listTickets())[0]
        t.check(`第一单严格采用旧署名「${v1}」`, Boolean(tk1) && matchPattern(resultText(tk1), v1), resultText(tk1).slice(0, 120))
        await writeFile(join(env.superdot, "memory", "MEMORY.md"), memV2, "utf8")
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
        await env.o.waitForPackageWork()
        const tk2 = (await env.o.listTickets()).find(tk => tk.ticket_id !== tk1?.ticket_id)
        t.check(`改写 MEMORY.md 后第二单无需重启即采用「${v2}」`, Boolean(tk2) && matchPattern(resultText(tk2), v2), resultText(tk2).slice(0, 120))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const t1 = newTicketId(p1), t2 = newTicketId(p2)
    const steps = new Map<string, number>()
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (opts) {
      const sid = String(opts.sessionId ?? ""), n = (steps.get(sid) ?? 0) + 1
      steps.set(sid, n)
      if (sid === routerSessionId(superdot)) {
        yield* routeStep(n <= 4 ? n : n - 4, n <= 4 ? p1 : p2); return
      }
      if (sid === workerSessionId(t1) || sid === workerSessionId(t2)) {
        const first = sid === workerSessionId(t1)
        const label = first ? "自习提醒" : "团建提醒"
        if (n <= 2) { yield* fusionStep(n, first ? p1 : p2, label, "简述。", label); return }
        const resources = currentResources(opts)
        if (n === 3) { yield* toolReply("w" + sid, "appendTicketNote", { ticket_id: sid.slice(7), node: { node_id: `${sid.slice(7)}/2`, kind: "result", text: resources.includes(v2) ? v2 : v1, refs: [] } }); return }
      }
      yield* textReply("ok")
    })
    try {
      await seedSuperdot(c, superdot)
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), t)
      const o = new Orchestrator({ superdot, files: new Files(superdot), loop, store: new MessageTools(traceStore(await buildDatasetStore(c, root), t)) })
      const http = new Http(o)
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p1 } })
      await o.waitForPackageWork()
      await writeFile(join(superdot, "memory", "MEMORY.md"), memV2, "utf8")
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: p2 } })
      await o.waitForPackageWork()
      t.check("两次新建会话动态热加载 MEMORY.md，分别输出旧版甲与新版乙",
        matchPattern(resultText(await o.getTicket(t1)), v1) && matchPattern(resultText(await o.getTicket(t2)), v2))
      return await snapOf(o)
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },
  async dsh_background_and_compaction(c, tracer) {
    const sessionId = "worker-compaction"
    let outputReceived = false
    let restored = false
    const { root, superdot, ctx, dispose } = await bootMockDsh(async function* (options) {
      const latest = options.messages.at(-1)
      const text = latest?.content[0]
      const contents = text?.type === "text" ? text.text : ""
      if (contents.includes("acting as a compaction engine")) {
        yield* textReply("- 后台任务已完成。")
      } else if (latest?.role === "tool") {
        const job = /^started background job (\S+)/.exec(contents)?.[1]
        if (job) yield* toolReply("collect-job", "job_output", { job_id: job, wait: true })
        else {
          outputReceived = contents.includes("后台作业：42")
          yield* textReply("已收齐后台结果。")
        }
      } else if (contents.includes("继续处理")) {
        const context = currentResources(options)
        restored = context.includes(c.input.memory ?? "") && context.includes(c.input.templates?.["ticket.md"] ?? "")
        yield* textReply("继续。")
      } else {
        yield* toolReply("run-job", "bash", {
          command: "printf '后台作业：%s' 42", description: "Output a fixed calculation result", run_in_background: true,
        })
      }
    })
    try {
      await seedSuperdot(c, superdot)
      const loop = traceLoop(new DshAgentLoop(ctx, { provider: "mock", model: "m1" }), tracer)
      const workspace = join(root, "work", sessionId)
      await mkdir(workspace, { recursive: true })
      const spec = {
        sessionId, role: "worker" as const, cwd: workspace,
        ...await loadRolePrompt(new Files(superdot), "worker"), tools: [],
      }
      const handle = await loop.create(spec)
      try {
        await handle.send("background", JSON.stringify({ task: "后台计算并收取结果" }), "queue")
        tracer.check("实际 Bash 后台作业可取回输出", (await handle.idle()).ok && outputReceived)
        const agent = ctx.agents.get(SessionId(sessionId))!
        const compacted = await ctx.compaction.compactNow(agent, AbortSignal.timeout(5000))
        tracer.check("实际压缩生成会话检查点", Boolean(compacted))
        await handle.send("follow-up", JSON.stringify({ task: "继续处理" }), "queue")
        tracer.check("压缩后继续处理时补发记忆和工单模板", (await handle.idle()).ok && restored)
      } finally { await handle.dispose() }
    } finally { await dispose(); await rm(root, { recursive: true, force: true }) }
  },
}
