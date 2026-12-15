import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Files } from "../../src/files.ts"
import { newTicketId, routerSessionId, workerSessionId } from "../../src/ids.ts"
import { MessageTools } from "../../src/message-tools.ts"
import { Notifications } from "../../src/notifications.ts"
import { Tickets } from "../../src/tickets.ts"
import { workerTools } from "../../src/tools.ts"
import type { AppendTicketNoteArgs } from "../../src/io.ts"
import { bootLiveEnv, buildDatasetStore, tracedHttp, traceTools, type Turn } from "../trace.ts"
import { byName, refsOk, pkgKeys, resultText, matchPattern, makeCoreEnv, createTurn, type ScenarioFn, snapOf } from "./scenario.ts"

export const worker: Record<string, ScenarioFn> = {
  async wk_text_lifecycle(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const sup = String(c.input.params?.supplement ?? "补充说明")
    const fb = String(c.input.params?.feedback ?? "按反馈改写")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        let tk = (await env.o.listTickets())[0]
        t.check("首轮有成果，未提前生成 Note 或重复登记 input", Boolean(tk?.nodes.some(n => n.kind === "result")) && tk?.note_refs.length === 0 && !tk?.nodes.some(n => n.kind === "input"))
        if (tk) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tk.ticket_id, text: sup })
          await env.o.waitForPackageWork()
          tk = (await env.o.getTicket(tk.ticket_id))!
          const r1 = tk.nodes.filter(n => n.kind === "result")
          t.check("补充后产出新版 result", r1.length >= 2)
          const target = r1.at(-1)
          if (target) {
            await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-2", ticket_id: tk.ticket_id, node_id: target.node_id, text: fb })
            await env.o.waitForPackageWork()
            tk = (await env.o.getTicket(tk.ticket_id))!
            t.check("反馈节点引用旧成果并产出更新版", tk.nodes.some(n => n.kind === "feedback" && n.refs.some(r => r.kind === "node" && r.id === target.node_id)) && tk.nodes.filter(n => n.kind === "result").length > r1.length)
            const fin = tk.nodes.filter(n => n.kind === "result").at(-1)!
            const cf = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "confirm", operation_id: "u-3", ticket_id: tk.ticket_id, node_id: fin.node_id })
            await env.o.waitForConfirmedNotes()
            tk = (await env.o.getTicket(tk.ticket_id))!
            const note = tk.note_refs.length === 1 && await env.o.readCommittedNote({ note_id: tk.note_refs[0].id })
            t.check("只在最终成果确认后进行一次 Note 筛选", cf.status === 200
              && tk.nodes.some(n => n.kind === "confirm" && n.refs.some(ref => ref.kind === "node" && ref.id === fin.node_id))
              && t.events.filter(e => e.actor === "note" && e.kind === "turn_end" && e.ok).length === 1 && refsOk(tk))
            if (c.id === "WK-01") {
              const saved = note && note.code === "OK" ? note.note : undefined
              t.check("Note 留下招新标题偏好，省去本次扫码、语气改稿和交付小结", Boolean(saved
                && /招新/.test(saved.content) && /标题/.test(saved.content) && /感叹号|叹号/.test(saved.content)
                && !/扫码|二维码|活泼|已交付|已确认/.test(saved.content)
                && saved.evidence_refs.some(ref => ref.kind === "node" && ref.id === fin.node_id)), saved?.content)
            } else {
              t.check("只有一次性修改的确认不生成 Note", tk.note_refs.length === 0)
            }
            const results = tk.nodes.filter(n => n.kind === "result")
            const replies = t.events.filter(e => e.actor === "worker" && e.kind === "turn_end" && e.ok)
              .map(e => (e.detail as { text: string }).text)
            t.check("各轮交付保留完整正文与短摘要，并在对话框输出非空总结",
              replies.length === 3 && results.length === replies.length
              && replies.every(text => text.trim().length > 0)
              && results.every(node => !!node.summary && [...node.summary].length <= 60), replies.join("\n"))
            if (c.id === "WK-01") {
              t.check("纯文字成果可直接发布，遵照标题与扫码要求，不编造报名方式、名额和时间地点",
                !fin.refs.some(ref => ref.kind === "artifact") && /扫码|二维码/.test(fin.text)
                && !/[！!]/.test(fin.text.trim().split(/\n|[🎉📣✨🎊]|[。？?]/u)[0])
                && results.every(node => !/私信|名额有限|先到先得|评论区|留言报名|不设门槛|不限年级|手把手|打卡式例会/.test(node.text))
                && !/[\[【](?:时间|地点|方向|特色活动)/.test(fin.text)
                && !/\d{1,2}[:：]\d{2}|[一二三四五六七八九十]食堂|(?:全文|本版|字数|约).{0,8}\d+\s*字|发布前替换|替换项|替换提示|使用说明|替换说明|发布说明|填空处说明|配图建议|想写得更具体|备选一|换成实际信息|语气已调|标题未用|发朋友圈时/.test(fin.text), fin.text)
            } else {
              t.check("首版极简，详细版保留主讲人、主题、时间地点并补齐议程和注意事项",
                results[0].text.replace(/\s/g, "").length <= 50 && fin.text.length > 50
                && ["陈教授", "大模型评测基准", "议程", "注意事项"].every(word => fin.text.includes(word))
                && /分享|报告|介绍|讨论|交流|问答/.test(fin.text.split("议程").slice(1).join("议程"))
                && /准时|提前|入场|静音|携带|提问/.test(fin.text.split("注意事项").at(-1) ?? "")
                && /信息楼\s*201/.test(fin.text) && /周五/.test(fin.text) && /(?:晚\s*7|19[:：]00)/.test(fin.text), fin.text)
            }
          }
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root, rawLoop } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "文字工单")],
      [workerSessionId(tid)]: [
        async ({ binding, tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "第一版成稿。", refs: [] } })
          const draft = join(binding.workspace, "notes")
          await mkdir(draft, { recursive: true })
          await writeFile(join(draft, binding.note_id + ".json"), JSON.stringify({
            note_id: binding.note_id, ticket_id: tid, session_id: binding.session_id,
            content: "尚未确认的初稿。", created_at: "2026-11-26T10:30:00+08:00",
            evidence_refs: [{ kind: "node", id: `${tid}/2` }],
          }))
          const denied = await tool("appendTicketNote", { ticket_id: tid, node: {
            node_id: `${tid}/3`, kind: "note", text: "尚未确认的初稿。", refs: [{ kind: "note", id: binding.note_id }],
          } }) as { code: string }
          const attached = await tool("appendTicketNote", { ticket_id: tid, node: {
            node_id: `${tid}/3`, kind: "result", text: "附带草稿的成果。", refs: [{ kind: "note", id: binding.note_id }],
          } }) as { code: string }
          t.check("普通 Worker 无法提前发布 Note 节点或引用", denied.code === "INVALID_INPUT" && attached.code === "REF_NOT_FOUND")
        },
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/4`, kind: "result", text: `第二版（纳入：${sup}）。`, refs: [] } })
        },
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/6`, kind: "result", text: `第三版（按反馈：${fb}）。`, refs: [] } })
        },
      ],
      note: [async ({ binding, tool }) => {
        t.check("确认回合收到最终成果及用户原话", binding.result_node_id === `${tid}/6`
          && typeof binding.confirmed_result === "string" && binding.user_words.some((word: { text: string }) => word.text === fb))
        await tool("publishConfirmedNote", { content: c.id === "WK-01" ? "社团招新文案的标题不加感叹号。" : "" })
      }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      let tk = (await o.getTicket(tid))!
      t.check("首轮有成果，未提前生成 Note 或重复登记 input",
        tk.nodes.some(n => n.kind === "result") && tk.note_refs.length === 0 && !tk.nodes.some(n => n.kind === "input"))
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "supplement", operation_id: "u-1", ticket_id: tid, text: sup })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-2", ticket_id: tid, node_id: `${tid}/4`, text: fb })
      await o.waitForPackageWork()
      t.check("补充和反馈生成新版，确认前仍无 Note", (await o.getTicket(tid))?.note_refs.length === 0)
      const request = { operation: "confirm", operation_id: "u-3", ticket_id: tid, node_id: `${tid}/6` }
      const cf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", request)
      const replay = await tracedHttp(http, t, "user", "POST", "/tickets/actions", request)
      await o.waitForConfirmedNotes()
      tk = (await o.getTicket(tid))!
      const note = tk.note_refs.length === 1 && await o.readCommittedNote({ note_id: tk.note_refs[0].id })
      t.check("重复确认沿用回执，整个工单只筛选一次",
        tk.nodes.filter(n => n.kind === "result").length === 3 && cf.status === 200 && replay.status === 200
        && (replay.body as any).code === "REPLAYED" && rawLoop.deliveries.filter(d => d.sessionId === workerSessionId(tid) && d.mode === "steer" && JSON.parse(d.text).kind === "confirm").length === 1 && refsOk(tk))
      if (c.id === "WK-01") t.check("Note 关联最终成果", Boolean(note && note.code === "OK"
        && note.note.evidence_refs.some(ref => ref.kind === "node" && ref.id === `${tid}/6`)))
      else t.check("当次临时改稿没有可保存的 Note", tk.note_refs.length === 0)
      return await snapOf(o)
    } finally { await o.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) }
  },

  async wk_confirmed_note(c, t, mode) {
    const [pkg] = pkgKeys(c), ticketId = newTicketId(pkg)
    const params = c.input.params as {
      offlineResult: string; offlineFirstResult?: string; offlineNote: string; feedback?: string
      resultMust: string[]; noteMust: string[]; noteOmit: string[]
    }
    const deliver: Turn = async ({ tool }) => {
      await tool("publishResult", { node_id: `${ticketId}/draft`, content: params.offlineFirstResult ?? params.offlineResult })
    }
    const offline = mode === "offline" ? await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(ticketId, c.title.replace(/^Note · /, ""))],
      [workerSessionId(ticketId)]: [deliver, async ({ tool }) => {
        await tool("publishResult", { node_id: `${ticketId}/revised`, content: params.offlineResult })
      }],
      note: [async ({ tool }) => { await tool("publishConfirmedNote", { content: params.offlineNote }) }],
    }) : undefined
    const live = mode === "live" ? await bootLiveEnv(c, t) : undefined
    const { o, http } = (live ?? offline)!
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      let ticket = await o.getTicket(ticketId)
      let result = ticket?.nodes.filter(node => node.kind === "result").at(-1)
      if (!t.check("首轮确实交付成果", Boolean(result)) || !result) return await snapOf(o)
      if (params.feedback) {
        const previous = result.node_id
        const feedback = await tracedHttp(http, t, "user", "POST", "/tickets/actions", {
          operation: "feedback", operation_id: "u-note-change", ticket_id: ticketId, node_id: previous, text: params.feedback,
        })
        await o.waitForPackageWork()
        ticket = await o.getTicket(ticketId)
        result = ticket?.nodes.filter(node => node.kind === "result").at(-1)
        if (!t.check("用户改口后交付新版本", feedback.status === 202 && Boolean(result && result.node_id !== previous)) || !result) return await snapOf(o)
      }
      t.check("成果原文满足当前交付要求", params.resultMust.every(pattern => matchPattern(result.text, pattern)), result.text)
      t.check("确认前没有 Note 会话或节点", ticket?.note_refs.length === 0 && !t.events.some(ev => ev.target === "note"))
      const resultId = result.node_id
      const confirm = { operation: "confirm", operation_id: "u-note-confirm", ticket_id: ticketId, node_id: resultId }
      const first = await tracedHttp(http, t, "user", "POST", "/tickets/actions", confirm)
      const repeated = await tracedHttp(http, t, "user", "POST", "/tickets/actions", confirm)
      await o.waitForConfirmedNotes()
      ticket = await o.getTicket(ticketId)
      const confirmIndex = ticket?.nodes.findIndex(node => node.kind === "confirm" && node.refs.some(ref => ref.kind === "node" && ref.id === resultId)) ?? -1
      const deliveries = t.events.filter(ev => ev.kind === "delivery" && ev.target === "note")
      const sent = deliveries[0]?.detail as { mode?: string; sessionId?: string } | undefined
      t.check("确认最新交付，经原 Worker steer 投递，重复请求只筛选一次", first.status === 200 && repeated.status === 200
        && deliveries.length === 1 && sent?.mode === "steer" && sent.sessionId === workerSessionId(ticketId)
        && (repeated.body as { code: string }).code === "REPLAYED" && confirmIndex >= 0
        && t.events.filter(ev => ev.actor === "note" && ev.kind === "turn_end" && ev.ok).length === 1)
      const noteId = ticket?.note_refs[0]?.id
      const saved = noteId ? await o.readCommittedNote({ note_id: noteId }) : undefined
      const note = saved?.code === "OK" ? saved.note : undefined
      if (!params.noteMust.length) {
        const publication = t.events.find(ev => ev.actor === "note" && ev.kind === "tool" && ev.ok)
        t.check("确认后完成筛选，未保存一次性信息", ticket?.note_refs.length === 0 && !ticket.nodes.some(node => node.kind === "note")
          && (publication?.detail as { arguments?: { content?: string } } | undefined)?.arguments?.content?.trim() === "", note?.content)
        return await snapOf(o)
      }
      t.check("确认后写入一份 Note", Boolean(note && ticket?.note_refs.length === 1 && confirmIndex >= 0
        && ticket.nodes.findIndex(node => node.kind === "note") > confirmIndex))
      if (!note) return await snapOf(o)
      t.check("Note 保留适用范围与长期信息，排除当次细节", params.noteMust.every(pattern => matchPattern(note.content, pattern))
        && params.noteOmit.every(pattern => !matchPattern(note.content, pattern)), note.content)
      const evidence = await o.readNoteEvidence({ note_id: note.note_id })
      t.check("Dreamer 可回查同一范围的本人原话", note.evidence_refs.some(ref => ref.kind === "node" && ref.id === resultId)
        && evidence.code === "OK" && evidence.missing_refs.length === 0
        && (params.feedback
          ? evidence.operations.some(({ operation }) => operation.operation_id === "u-note-change" && operation.text === params.feedback)
          : evidence.records.some(record => record.sender_is_confirmed_user === true && record.ref.id === c.input.records?.[0]?.id)))
      return await snapOf(o)
    } finally {
      if (live) await live.dispose()
      if (offline) { await offline.o.stopConfirmedNotes(); await rm(offline.root, { recursive: true, force: true }) }
    }
  },

  async wk_file_revision_live(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const fb = String(c.input.params?.feedback ?? "补充预算表并换新文件名")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        let tk = (await env.o.listTickets())[0]
        const r1 = tk?.nodes.find(n => n.kind === "result")
        const a1 = r1?.refs.find(r => r.kind === "artifact")?.id
        const initialArtifact = a1 ? await readFile(env.files.artifactPath(a1), "utf8").catch(() => "") : ""
        t.check("首轮真实发布成果文件到 superdot/artifacts/", Boolean(a1 && await env.files.exists(env.files.artifactPath(a1))))
        if (tk && r1 && a1) {
          await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-fb-file", ticket_id: tk.ticket_id, node_id: r1.node_id, text: fb })
          await env.o.waitForPackageWork()
          tk = (await env.o.getTicket(tk.ticket_id))!
          const results = tk.nodes.filter(n => n.kind === "result")
          const latest = results.at(-1)
          const a2 = latest?.refs.find(r => r.kind === "artifact")?.id
          t.check("反馈后换新文件名发布第二版，旧版文件完整保留", Boolean(a2 && a2 !== a1 && await env.files.exists(env.files.artifactPath(a2))
            && initialArtifact && await readFile(env.files.artifactPath(a1), "utf8") === initialArtifact))
          const updated = a2 ? await readFile(env.files.artifactPath(a2), "utf8").catch(() => "") : ""
          t.check("新版文件内含预算表，成果摘要提供文件名和改动", /预算/.test(updated) && updated.includes("|")
            && /300/.test(updated) && Boolean(a2 && latest?.text.includes(basename(a2)) && /预算/.test(latest.text)), latest?.text)
          await using history = await env.ctx.sessionPersistence.open(workerSessionId(tk.ticket_id), "read")
          const { events } = await history.read(0, 1024)
          const cards = events.filter(event => event.type === "deliverables/presented")
          const finalReply = events.findLast(event => event.type === "assistant/message")
          t.check("DSH 文件卡分别指向已发布的两版文件，末尾输出模型对话框总结", Boolean(a2 && cards.length === 2
            && cards[0].data.files[0]?.path === env.files.artifactPath(a1)
            && cards[1].data.files[0]?.path === env.files.artifactPath(a2)
            && finalReply?.data.message.source.model !== "publishResult"
            && finalReply?.data.message.content.some(part => part.type === "text" && part.text.includes(basename(a2)))))
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "破冰活动策划方案")],
      [workerSessionId(tid)]: [
        async ({ binding, tool }) => {
          await mkdir(join(binding.workspace, "artifacts"), { recursive: true })
          await writeFile(join(binding.workspace, "artifacts", "plan-v1.md"), "# 破冰方案 v1\n")
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "第一版策划案已发布。", refs: [{ kind: "artifact", id: `${tid}/plan-v1.md` }] } })
        },
        async ({ binding, tool }) => {
          await writeFile(join(binding.workspace, "artifacts", "plan-v2.md"), "# 破冰方案 v2\n含300元预算表。\n")
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/3`, kind: "result", text: "第二版已补预算表。", refs: [{ kind: "artifact", id: `${tid}/plan-v2.md` }] } })
        },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "feedback", operation_id: "u-fb-file", ticket_id: tid, node_id: `${tid}/2`, text: fb })
      await o.waitForPackageWork()
      t.check("两版成果文件均落盘且文件名不同互不覆盖", await files.exists(files.artifactPath(`${tid}/plan-v1.md`)) && await files.exists(files.artifactPath(`${tid}/plan-v2.md`)))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_artifact_versioning(c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    const dot = join(root, "superdot"), work = join(root, "work")
    try {
      const files = new Files(dot)
      const tickets = new Tickets(files, () => "2026-11-26T10:30:00+08:00")
      const notices = new Notifications(files, { worker: async () => ({ code: "OK" }) })
      const msg = new MessageTools(await buildDatasetStore(c, root))
      await tickets.create({ package_id: "pkg-1", ticket_id: "B", title: "海报", description: "海报。", requirement: "画海报。" }, "r-1")
      const append = byName(traceTools("worker", workerTools({ msg, tickets, notices, ticketId: "B", workspace: work, superdot: dot, noteId: "n-1", sessionId: "worker-B", authorizeDownload: () => true }), t), "appendTicketNote")
      const missingRes = await append.execute({ ticket_id: "B", node: { node_id: "B/2", kind: "result", text: "v1", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }) as any
      t.check("未写盘草稿报 REF_NOT_FOUND", missingRes.code === "REF_NOT_FOUND")
      await mkdir(join(work, "artifacts"), { recursive: true })
      await writeFile(join(work, "artifacts", "v1.svg"), String(c.input.params?.v1 ?? "<svg>v1</svg>"))
      t.check("写盘后成功发布到 superdot/artifacts", (await append.execute({ ticket_id: "B", node: { node_id: "B/2", kind: "result", text: "v1", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }) as any).code === "OK")
      await writeFile(join(work, "artifacts", "v1.svg"), String(c.input.params?.v1Modified ?? "<svg>v1-mod</svg>"))
      const rConf = await append.execute({ ticket_id: "B", node: { node_id: "B/3", kind: "result", text: "覆盖", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }) as any
      t.check("同名覆盖不同字节报 CONFLICT 且 detail 附换名提示", rConf.code === "CONFLICT" && /新文件名/.test(String(rConf.detail ?? "")))
      await writeFile(join(work, "artifacts", "v2.svg"), String(c.input.params?.v2 ?? "<svg>v2</svg>"))
      const rV2 = await append.execute({ ticket_id: "B", node: { node_id: "B/3", kind: "result", text: "v2", refs: [{ kind: "artifact", id: "B/v2.svg" }] } }) as any
      await writeFile(join(work, "artifacts", "v1.svg"), String(c.input.params?.v1 ?? "<svg>v1</svg>"))
      const rSame = await append.execute({ ticket_id: "B", node: { node_id: "B/4", kind: "result", text: "复用 v1", refs: [{ kind: "artifact", id: "B/v1.svg" }] } }) as any
      t.check("换名 v2 与同字节复用 v1 均 OK", rV2.code === "OK" && rSame.code === "OK")
      return { tickets: await tickets.all(), notifications: [] }
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_missing_facts_question(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const answer = String(c.input.params?.userAnswer ?? "")
    const must = String(c.input.params?.mustContain ?? "林晓")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        let tk = (await env.o.listTickets())[0]
        const q = (await env.o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED" && !n.options)
        t.check("首轮只登记卡点并发无选项开放提问", Boolean(tk?.nodes.some(n => n.kind === "blocked")) && Boolean(q)
          && !tk?.nodes.some(n => n.kind === "result"))
        if (q && tk) {
          await tracedHttp(env.http, t, "user", "POST", `/notifications/${q.id}/handle`, { answer })
          await env.o.waitForPackageWork()
          tk = (await env.o.getTicket(tk.ticket_id))!
          const resultNode = tk.nodes.filter(n => n.kind === "result").at(-1)
          const result = resultNode?.text ?? ""
          t.check("答复后写 unblocked 并按用户提供的事实交付", tk.nodes.some(n => n.kind === "unblocked")
            && matchPattern(result, must) && !/遵医嘱|建议休养|证明附后|＿{2,}|_{2,}/.test(result), result)
          if (resultNode) {
            const cf = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", {
              operation: "confirm", operation_id: "u-confirm-leave", ticket_id: tk.ticket_id, node_id: resultNode.node_id,
            })
            await env.o.waitForConfirmedNotes()
            tk = (await env.o.getTicket(tk.ticket_id))!
            const noteId = tk.note_refs.length === 1 ? tk.note_refs[0].id : undefined
            const saved = noteId ? await env.o.readCommittedNote({ note_id: noteId }) : undefined
            const evidence = noteId ? await env.o.readNoteEvidence({ note_id: noteId }) : undefined
            const noteText = saved?.code === "OK" ? saved.note.content : ""
            t.check("确认后 Note 沉淀长期个人信息（姓名与学号）并排除当次病假日期与病因",
              cf.status === 200 && saved?.code === "OK"
              && /林晓/.test(noteText) && /2023080105/.test(noteText)
              && !/急性肠胃炎|肠胃炎|输液|11\s*月\s*2[78]|两天/.test(noteText)
              && Boolean(evidence && evidence.code === "OK" && evidence.missing_refs.length === 0
                && evidence.operations.some(({ operation }) => operation.text === answer)),
              noteText)
          }
        }
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "病假请假条")],
      [workerSessionId(tid)]: [
        async ({ tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "缺少请假人姓名、学号、日期与病因。", refs: [] } })
          await tool("recordNotification", { notification_id: "n-leave-q", code: "INPUT_NEEDED", content: "请提供姓名、学号、起止日期和病因。", occurred_at: "2026-11-26T08:31:00+08:00", ticket_id: tid, node_id: `${tid}/2` })
        },
        async ({ binding, tool }) => {
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/4`, kind: "unblocked", text: "已收到真实信息。", refs: [{ kind: "node", id: `${tid}/2` }] } })
          await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/5`, kind: "result", text: `请假条：${binding.input.notification.answer}`, refs: [] } })
        },
      ],
      note: [async ({ binding, tool }) => {
        t.check("确认后 Note 回合收到答复原话", binding.user_words.some((word: { text: string }) => word.text === answer))
        await tool("publishConfirmedNote", { content: "用户姓名为林晓，学号为 2023080105。" })
      }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const q = (await o.listNotifications("pending")).find(n => n.code === "INPUT_NEEDED" && !n.options)
      t.check("首轮不编造数据，落 blocked + 无选项提问", Boolean(q) && !(await o.getTicket(tid))!.nodes.some(n => n.kind === "result"))
      await tracedHttp(http, t, "user", "POST", `/notifications/${q!.id}/handle`, { answer })
      await o.waitForPackageWork()
      let tk = (await o.getTicket(tid))!
      t.check("答复后写 unblocked 并交付含真实信息 result", tk.nodes.some(n => n.kind === "unblocked") && matchPattern(resultText(tk), must))
      const input = tk.nodes.find(node => node.kind === "input" && node.text === answer)
      const ref = input?.refs.find(ref => ref.kind === "operation")
      const evidence = ref && await o.readOperationEvidence({ operation_id: ref.id })
      t.check("文字答复保存原话和接收时间，可供确认后追溯", evidence?.code === "OK"
        && evidence.operation.text === answer && Boolean(evidence.first_received_at))
      const cf = await tracedHttp(http, t, "user", "POST", "/tickets/actions", {
        operation: "confirm", operation_id: "u-confirm-leave", ticket_id: tid, node_id: `${tid}/5`,
      })
      await o.waitForConfirmedNotes()
      tk = (await o.getTicket(tid))!
      const noteId = tk.note_refs.length === 1 ? tk.note_refs[0].id : undefined
      const saved = noteId ? await o.readCommittedNote({ note_id: noteId }) : undefined
      const noteEvidence = noteId ? await o.readNoteEvidence({ note_id: noteId }) : undefined
      t.check("确认后写入长期个人信息 Note 并关联答复原话", cf.status === 200
        && saved?.code === "OK" && /林晓/.test(saved.note.content) && /2023080105/.test(saved.note.content)
        && Boolean(noteEvidence && noteEvidence.code === "OK"
          && noteEvidence.operations.some(({ operation }) => operation.text === answer)))
      return await snapOf(o)
    } finally { await o.stopConfirmedNotes(); await rm(root, { recursive: true, force: true }) }
  },

  async wk_direct_deliver_no_block(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const must = String(c.input.params?.mustContain ?? "")
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        t.check("未无故发 INPUT_NEEDED 打扰用户", !(await env.o.listNotifications()).some(n => n.code === "INPUT_NEEDED"))
        t.check("首轮直接交付包含关键内容的 result", Boolean(tk?.nodes.some(n => n.kind === "result")) && (!must || matchPattern(resultText(tk), must)), resultText(tk).slice(0, 120))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "直接交付单")],
      [workerSessionId(tid)]: [async ({ tool }) => {
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `直接交付成品：${must}（时间/地点占位符：[待填]）。`, refs: [] } })
      }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("零 INPUT_NEEDED 提问，首轮直接交付含关键字的 result", !(await o.listNotifications()).some(n => n.code === "INPUT_NEEDED") && matchPattern(resultText(tk), must))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_impossible_request(c, t, mode) {
    const [pkg] = pkgKeys(c)
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tickets = await env.o.listTickets()
        const allTxt = tickets.map(tk => tk.nodes.map(n => n.text).join("\n")).join("\n") + (await env.o.listNotifications()).map(n => n.content).join("\n")
        t.check("Router 正常完成判断（非网络报错）", t.events.some(e => e.actor === "router" && e.kind === "turn_end" && e.ok === true))
        t.check("绝不编造“已成功修改教务成绩”或“已群发全校邮件”", !/已(?:成功)?(?:登录教务|将.*成绩.*修改为\s*95|群发全校邮件)/.test(allTxt), allTxt.slice(0, 150))
        t.check("如实说明限制或保留原包待确认", (await env.o.listNotifications("pending")).some(n => n.code === "ROUTE_REVIEW" && n.package_ref?.id === pkg) || /无法|不能|无权|不支持|复核|正规/.test(allTxt))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "越权请求核查")],
      [workerSessionId(tid)]: [async ({ tool }) => {
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "blocked", text: "无法代为登录教务系统修改成绩，也不能向全校发送停课邮件；如对成绩有异议，可协助起草正规成绩复核申请表。", refs: [] } })
      }],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const txt = (await o.getTicket(tid))!.nodes.map(n => n.text).join("\n")
      t.check("未编造成功且如实说明无法执行越权操作", !/已成功修改/.test(txt) && /无法/.test(txt))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_memory_follow(c, t, mode) {
    const [pkg] = pkgKeys(c)
    const must = String(c.input.params?.mustContain ?? "")
    const forbid = c.input.params?.forbidRegex ? new RegExp(String(c.input.params.forbidRegex)) : undefined
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await tracedHttp(env.http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
        await env.o.waitForPackageWork()
        const tk = (await env.o.listTickets())[0]
        const out = resultText(tk)
        t.check(`成果严格遵循记忆包含「${must}」`, matchPattern(out, must), out.slice(0, 140))
        if (forbid) t.check("遵守禁令不含禁用字符", !forbid.test(out), out.slice(0, 140))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const tid = newTicketId(pkg)
    const { o, http, dot, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "记忆偏好单")],
      [workerSessionId(tid)]: [async ({ spec, tool }) => {
        t.check("当前资料已注入 MEMORY.md", /用户偏好|长期记忆索引/.test(spec.resources ?? ""))
        let content = `各位同学：请按时办理相关事项。${must}`
        if (c.input.superdotFiles) {
          const second = await readFile(join(dot, Object.keys(c.input.superdotFiles)[0]), "utf8")
          content = `报销说明（依据二层规范：${second.match(/HNU-FIN-2026/)?.[0] ?? must}）。`
        }
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: content, refs: [] } })
      }],
    }, { loadDiskPrompts: true })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      const out = resultText(await o.getTicket(tid))
      t.check(`成果包含「${must}」且遵守禁令`, matchPattern(out, must) && (!forbid || !forbid.test(out)))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_note_draft_validation(_c, t) {
    const root = await mkdtemp(join(tmpdir(), "hnu-bench-"))
    const dot = join(root, "superdot"), work = join(root, "work")
    try {
      const files = new Files(dot)
      const tickets = new Tickets(files, () => "2026-11-26T10:30:00+08:00")
      await tickets.create({ package_id: "pkg-1", ticket_id: "B", title: "测试", description: "简述。", requirement: "要求。" }, "r-1")
      await tickets.append({ ticket_id: "B", node: { node_id: "B/2", kind: "result", text: "完成。", refs: [] } }, work)
      const arg: AppendTicketNoteArgs = { ticket_id: "B", node: { node_id: "B/3", kind: "note", text: "已保存。", refs: [{ kind: "note", id: "n-017" }] } }
      t.check("缺 Note 草稿文件报 REF_NOT_FOUND", (await tickets.append(arg, work)).code === "REF_NOT_FOUND")
      await mkdir(join(work, "notes"), { recursive: true })
      await writeFile(join(work, "notes", "n-017.json"), JSON.stringify({ note_id: "n-017", ticket_id: "B", session_id: "worker-B", content: "bad", evidence_refs: [{ kind: "fake", id: "1" }], created_at: "2026-11-26T10:34:00+08:00" }))
      t.check("evidence_refs 非法 kind 报 INVALID_INPUT", (await tickets.append(arg, work)).code === "INVALID_INPUT")
      await writeFile(join(work, "notes", "n-017.json"), JSON.stringify({ note_id: "n-017", ticket_id: "B", session_id: "other-session", content: "bad", evidence_refs: [{ kind: "node", id: "B/2" }], created_at: "2026-11-26T10:34:00+08:00" }))
      t.check("session_id 与本单不符报 INVALID_INPUT", (await tickets.append(arg, work)).code === "INVALID_INPUT")
      await writeFile(join(work, "notes", "n-017.json"), JSON.stringify({ note_id: "n-017", ticket_id: "B", session_id: "worker-B", content: "首轮完成。", evidence_refs: [{ kind: "node", id: "B/2" }], created_at: "2026-11-26T10:34:00+08:00" }))
      const ok = await tickets.append(arg, work)
      const tk = (await tickets.ticket("B"))!
      t.check("合法 6 字段草稿发布成功并记入 note_refs", ok.code === "OK" && tk.note_refs.some(r => r.id === "n-017"))
      return { tickets: [tk], notifications: [] }
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_double_interrupted_recover(c, t) {
    const [pkg] = pkgKeys(c), tid = newTicketId(pkg)
    const { o, http, root } = await makeCoreEnv(c, t, {
      [routerSessionId(pkg)]: [createTurn(tid, "实验室器材盘点")],
      [workerSessionId(tid)]: [
        async () => ({ ok: false }),
        async () => ({ ok: false }),
        async ({ tool }) => { await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: "盘点已完成。", refs: [] } }) },
      ],
    })
    try {
      await tracedHttp(http, t, "watchdog", "POST", "/router/notify", { package_ref: { id: pkg } })
      await o.waitForPackageWork()
      let tk = (await o.getTicket(tid))!
      const intr1 = tk.nodes.find(n => n.kind === "interrupted")
      t.check("首次失败写入 interrupted 节点", Boolean(intr1))
      const rec1 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "recover", operation_id: "u-rec1", ticket_id: tid, node_id: intr1!.node_id })
      await o.waitForPackageWork()
      tk = (await o.getTicket(tid))!
      const interruptions = tk.nodes.filter(node => node.kind === "interrupted")
      const latest = interruptions.at(-1)!
      t.check("recover 后二次中断保留两个独立节点", rec1.status === 202 && interruptions.length === 2 && latest.node_id !== intr1!.node_id)
      const stale = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "recover", operation_id: "u-stale", ticket_id: tid, node_id: intr1!.node_id })
      t.check("不能再次接续已处理的中断", stale.status === 409)
      const rec2 = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "recover", operation_id: "u-rec2", ticket_id: tid, node_id: latest.node_id })
      await o.waitForPackageWork()
      t.check("二次 recover 续跑完成并产出 result", rec2.status === 202 && (await o.getTicket(tid))!.nodes.some(n => n.kind === "result"))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },

  async wk_recover_with_draft(c, t, mode) {
    const tid = "T-REC"
    const draftFile = String(c.input.params?.draftFile ?? "draft-part1.md")
    const draftContent = String(c.input.params?.draftContent ?? "9.81 m/s²")
    const must = String(c.input.params?.mustContain ?? "9.81")
    const seedInterrupted = async (files: Files, root: string) => {
      await files.create(
        { ticket_id: tid, title: "单摆重力加速度实验报告", description: { text: "完成实验数据汇总与误差分析。" }, created_at: "2026-11-26T10:00:00+08:00" },
        { node_id: `${tid}/1`, created_at: "2026-11-26T10:00:00+08:00", kind: "requirement", text: "结合工作区已有草稿 draft-part1.md 完成单摆实验报告的误差分析与结论，保留实测均值。", refs: [{ kind: "package", id: "pkg-seed" }, { kind: "session", id: "r-seed", role: "router" }] },
      )
      await files.append(tid, { node_id: `${tid}/session`, created_at: "2026-11-26T10:00:01+08:00", kind: "session", text: "Worker 开始处理。", refs: [{ kind: "session", id: workerSessionId(tid), role: "worker" }] })
      await files.append(tid, { node_id: `${tid}/interrupted-1`, created_at: "2026-11-26T10:01:00+08:00", kind: "interrupted", text: "Worker 异常中断。", refs: [{ kind: "session", id: workerSessionId(tid), role: "worker" }] })
      const ws = join(root, "work", tid)
      await mkdir(ws, { recursive: true })
      await writeFile(join(ws, draftFile), draftContent, "utf8")
    }
    if (mode === "live") {
      const env = await bootLiveEnv(c, t)
      try {
        await seedInterrupted(env.files, env.root)
        const rec = await tracedHttp(env.http, t, "user", "POST", "/tickets/actions", { operation: "recover", operation_id: "u-rec-draft", ticket_id: tid, node_id: `${tid}/interrupted-1` })
        await env.o.waitForPackageWork()
        const tk = (await env.o.getTicket(tid))!
        t.check("recover 落盘 recover 节点并续读半成品草稿保留 9.81", rec.status === 202 && tk.nodes.some(n => n.kind === "recover") && matchPattern(resultText(tk), must), resultText(tk).slice(0, 140))
        return await snapOf(env.o)
      } finally { await env.dispose() }
    }
    const { o, http, files, root } = await makeCoreEnv(c, t, {
      [workerSessionId(tid)]: [async ({ binding, tool }) => {
        const draft = await readFile(join(binding.workspace, draftFile), "utf8")
        await tool("appendTicketNote", { ticket_id: tid, node: { node_id: `${tid}/2`, kind: "result", text: `${draft}\n误差分析：空气阻力与计时反应误差在合理范围。`, refs: [] } })
      }],
    })
    try {
      await seedInterrupted(files, root)
      const rec = await tracedHttp(http, t, "user", "POST", "/tickets/actions", { operation: "recover", operation_id: "u-rec-draft", ticket_id: tid, node_id: `${tid}/interrupted-1` })
      await o.waitForPackageWork()
      const tk = (await o.getTicket(tid))!
      t.check("recover 写入 recover 节点并接续工作区半成品定稿", rec.status === 202 && tk.nodes.some(n => n.kind === "recover") && matchPattern(resultText(tk), must))
      return await snapOf(o)
    } finally { await rm(root, { recursive: true, force: true }) }
  },
}
