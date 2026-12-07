import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { reviewDelay, type MemoryPolicy } from "../../../storage-layer/src/memory-policy.ts"
import { KeyedSerial } from "./serial.ts"
import { DurableQueue } from "./durable-queue.ts"
import type { Files } from "./files.ts"
import { compareTimestamps, type MessageTools } from "./message-tools.ts"
import { key, workerSessionId } from "./ids.ts"
import { loadRoleTemplate } from "./prompts.ts"
import type { Tool } from "./ports.ts"
import type { Note } from "./types.ts"

export type Confirmation = {
  ticket_id: string
  operation_id: string
  result_node_id: string
  confirm_node_id?: string
  read_at?: string
}

export type NoteSteer = Omit<Confirmation, "ticket_id"> & {
  note_id: string; title: string; user_words: { text: string; sent_at: string | null }[]; confirmed_result?: string
}

export const CONFIRMED_NOTE_TOOL = {
  name: "publishConfirmedNote",
  description: "仅在宿主下发的 Note 筛选回合调用，提交筛选后的长期笔记。",
  parameters: {
    type: "object", additionalProperties: false, required: ["content"],
    properties: { content: { type: "string", description: "按本轮 Note 说明筛选后的正文；无内容可留时传空字符串。" } },
  },
}

type SourceRef = { kind: "message" | "operation"; id: string }
type NoteDraft = { text: string; created_at?: string; sources?: SourceRef[] }

const noteId = (job: Confirmation) => "n-confirm-" + key(job.ticket_id, job.confirm_node_id ?? job.result_node_id)

export class ConfirmedNotes {
  private schedule = new KeyedSerial()
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private policy: () => Promise<MemoryPolicy>
  private clock: () => string
  private queue: DurableQueue<Confirmation>
  private files: Files
  private steer: (ticketId: string, input: NoteSteer, tool: Tool, prompt: string, attempt: number) => Promise<void>
  private workspace: (ticketId: string) => string
  private messages: MessageTools
  private onPublished: () => Promise<void>

  constructor(
    files: Files,
    steer: ConfirmedNotes["steer"],
    workspace: (ticketId: string) => string,
    messages: MessageTools,
    onPublished: () => Promise<void>,
    policy: () => Promise<MemoryPolicy>,
    clock: () => string,
    onPaused: (id: string, job: Confirmation, error: unknown) => Promise<string | void>,
  ) {
    this.files = files
    this.policy = policy
    this.clock = clock
    this.steer = steer
    this.workspace = workspace
    this.messages = messages
    this.onPublished = onPublished
    this.queue = new DurableQueue(files, "confirmed-note", "confirmed-note-done",
      (id, job) => this.summarize(id, job), { paused: onPaused })
  }

  // 首次阅读固定证据节点和时间；确认同一成果也复用这条记录。
  async read(job: Confirmation, at: string) {
    await this.schedule.run("read", async () => {
      await this.remember(job, at)
      await this.flush()
    })
  }

  private async remember(job: Confirmation, at: string) {
    const id = key(job.ticket_id, job.result_node_id)
    const previous = await this.files.getRecord<{ job?: Confirmation }>("result-read", id)
    if (!previous?.job) await this.files.putRecord("result-read", id, { read: true, job: { ...job, read_at: at } })
  }

  refresh = () => this.schedule.run("read", () => this.flush())

  private wakeAfter(ms: number) {
    this.timer = setTimeout(() => {
      this.refresh().catch(error => console.warn("Note scheduling failed", error))
    }, Math.min(ms, 2_147_483_647))
    this.timer.unref()
  }

  private async flush() {
    clearTimeout(this.timer)
    if (this.stopped) return
    try {
      await this.dispatchDue()
    } catch (error) {
      // 用户保存设置或标记已读也可能碰上暂时的磁盘错误；已经持久接收的批次要自行接续。
      if (!this.stopped) this.wakeAfter(3000)
      throw error
    }
  }

  private async dispatchDue() {
    // 先固定达标批次，重启时补齐同一批，即使尚未派发的余数已低于门槛。
    const release = async (jobs: Confirmation[]) => {
      for (const job of jobs) await this.queue.accept(noteId(job), job)
      await this.files.putRecord("read-note-batch", "active", { jobs: [] })
    }
    const batch = await this.files.getRecord<{ jobs: Confirmation[] }>("read-note-batch", "active")
    if (batch?.jobs.length) await release(batch.jobs)
    const waiting: Confirmation[] = []
    for (const { job } of await this.files.listRecords<{ job?: Confirmation }>("result-read")) {
      if (job?.read_at && !await this.files.getRecord("confirmed-note", noteId(job))) waiting.push(job)
    }
    if (!waiting.length) return
    const oldest = waiting.reduce((min, job) => Math.min(min, Date.parse(job.read_at!)), Infinity)
    const delay = reviewDelay(await this.policy(), waiting.length, oldest, Date.parse(this.clock()))
    if (delay === undefined) return
    if (delay > 0) return this.wakeAfter(delay)
    await this.files.putRecord("read-note-batch", "active", { jobs: waiting })
    await release(waiting)
  }

  async resume() {
    // 旧版已持久接受的确认任务照常接续。
    await this.queue.resume(async job => Boolean(await this.context(job)))
    await this.schedule.run("read", async () => {
      // 原确认任务和旧的已读标记可能早于新格式，也可能在确认节点落盘后进程就退出了。
      for (const ticketId of await this.files.ticketIds()) {
        const ticket = await this.files.ticket(ticketId)
        const nodes = ticket?.nodes ?? []
        for (const node of nodes.filter(n => n.kind === "confirm")) {
          const result = node.refs.find(ref => ref.kind === "node")
          const operation = node.refs.find(ref => ref.kind === "operation")
          if (result && operation) await this.remember({
            ticket_id: ticketId, result_node_id: result.id, confirm_node_id: node.node_id, operation_id: operation.id,
          }, node.created_at)
        }
        for (const result of nodes.filter(n => n.kind === "result")) {
          const id = key(ticketId, result.node_id)
          const old = await this.files.getRecord<{ read?: boolean; job?: Confirmation }>("result-read", id)
          if (old?.read && !old.job) await this.remember({
            ticket_id: ticketId, result_node_id: result.node_id, operation_id: "read-" + id,
          }, this.clock())
        }
      }
      await this.flush()
    })
  }
  async stop() {
    this.stopped = true
    await this.schedule.idle()
    clearTimeout(this.timer)
    await this.queue.stop()
  }
  canRetry = (id: string, noticeId: string) => this.queue.canRetry(id, noticeId)
  retry = (id: string, noticeId: string) => this.queue.retry(id, noticeId)
  status = async (job: Confirmation) => {
    const read = await this.files.getRecord<{ job?: Confirmation }>("result-read", key(job.ticket_id, job.result_node_id))
    const id = noteId(read?.job ?? job)
    if ((await this.files.readCommittedNote({ note_id: id })).code === "OK") return { state: "saved" as const, note_id: id }
    const draft = await this.files.getRecord<NoteDraft>("confirmed-note-content", id)
    return { state: draft?.text === "" ? "empty" as const : "pending" as const }
  }
  idle = () => this.queue.idle()

  private async context(job: Confirmation) {
    const ticket = await this.files.ticket(job.ticket_id)
    const idx = ticket?.nodes.findIndex(node => node.node_id === (job.confirm_node_id ?? job.result_node_id)) ?? -1
    if (!ticket || idx < 0) return
    const confirm = ticket.nodes[idx]
    if (job.confirm_node_id ? confirm.kind !== "confirm" || !confirm.refs.some(ref => ref.kind === "node" && ref.id === job.result_node_id) : confirm.kind !== "result") return
    const nodes = ticket.nodes.slice(0, idx + 1).filter(node =>
      node.node_id === job.result_node_id || ["requirement", "input", "feedback", "blocked", "unblocked", "merge_in", "confirm"].includes(node.kind))
    return { ticket, confirm, nodes }
  }

  private async summarize(id: string, job: Confirmation): Promise<void> {
    const context = await this.context(job)
    if (!context) return
    const { ticket, confirm, nodes } = context
    const existing = await this.files.readCommittedNote({ note_id: id })
    if (existing.code === "OK") { await this.onPublished(); return }

    const workspace = this.workspace(ticket.ticket_id)
    const worker = workerSessionId(ticket.ticket_id)
    const publish = async ({ text: content, sources = [], created_at = confirm.created_at }: NoteDraft) => {
      if (!content) return { code: "OK" }
      const draft: Note = {
        note_id: id, ticket_id: ticket.ticket_id, session_id: worker,
        created_at, content,
        evidence_refs: [...nodes.map(node => ({ kind: "node" as const, id: node.node_id })), ...sources],
      }
      const path = join(workspace, "notes")
      await mkdir(path, { recursive: true })
      await writeFile(join(path, id + ".json"), JSON.stringify(draft))
      return this.files.appendTicketNode({
        ticket_id: ticket.ticket_id, workspace,
        node: { node_id: ticket.ticket_id + "/" + id, kind: "note", text: content,
          created_at, refs: [{ kind: "note", id }] },
      })
    }
    const previous = await this.files.getRecord<NoteDraft>("confirmed-note-content", id)
    if (previous?.text === "") return
    if (previous) await publish(previous)
    else {
      const refs = nodes.flatMap(node => node.refs)
      const ids = (kind: string) => [...new Set(refs.filter(ref => ref.kind === kind).map(ref => ref.id))]
      const [operations, packages, batch] = await Promise.all([
        Promise.all(ids("operation").map(id => this.files.operationEvidence(id))),
        Promise.all(ids("package").map(id => this.messages.readPackage({ package_id: id }))),
        this.messages.readRawInBatch({ raw_ids: ids("message") }),
      ])
      if ([...packages, batch].some(result => result.code === "STORE_UNAVAILABLE"))
        throw new Error("confirmed Note evidence unavailable")
      const originals = [...new Map([...packages, batch].flatMap(result => result.code === "OK" ? result.records : [])
        .filter(record => record.type === "text" && record.package_role !== "history" && record.sender_is_confirmed_user === true
          && compareTimestamps(record.sent_at, job.read_at ?? confirm.created_at) <= 0)
        .map(record => [record.ref.id, { kind: "message" as const, id: record.ref.id, text: record.content, sent_at: record.sent_at }])).values()]
      const userOperations = operations.flatMap(evidence => {
        const operation = evidence?.operation
        if ((operation?.operation !== "supplement" && operation?.operation !== "feedback") ||
            typeof operation.operation_id !== "string" || typeof operation.text !== "string") return []
        return [{ kind: "operation" as const, id: operation.operation_id, text: operation.text, sent_at: evidence?.first_received_at ?? null }]
      })
      const userWords = [...originals, ...userOperations].sort((a, b) =>
        a.sent_at && b.sent_at ? compareTimestamps(a.sent_at, b.sent_at) : Number(!a.sent_at) - Number(!b.sent_at))
      const publishedAt = this.clock()
      const tool: Tool = {
        ...CONFIRMED_NOTE_TOOL,
        execute: async args => {
          if (typeof args !== "object" || !args || !("content" in args) || typeof args.content !== "string")
            return { code: "INVALID_INPUT" }
          const draft = { created_at: publishedAt, text: args.content.trim(), sources: userWords.map(({ kind, id }) => ({ kind, id })) }
          const saved = await this.files.saveRecord("confirmed-note-content", id, draft)
          if (saved.state === "conflict") return { code: "CONFLICT" }
          return publish(draft)
        },
      }
      const attempt = (await this.files.getRecord<{ n: number }>("confirmed-note-attempt", id))?.n ?? 0
      await this.files.putRecord("confirmed-note-attempt", id, { n: attempt + 1 })
      const { ticket_id, ...confirmation } = job
      await this.steer(ticket_id, {
        ...confirmation, note_id: id, title: ticket.title,
        user_words: userWords.map(({ text, sent_at }) => ({ text, sent_at })),
        confirmed_result: nodes.find(node => node.node_id === job.result_node_id)?.text,
      }, tool, await loadRoleTemplate("note"), attempt)
    }
    if ((await this.files.getRecord<{ text: string }>("confirmed-note-content", id))?.text === "") return
    if ((await this.files.readCommittedNote({ note_id: id })).code !== "OK") throw new Error("confirmed Note was not published")
    await this.onPublished()
  }
}
