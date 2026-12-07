import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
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
  confirm_node_id: string
  ready_at?: number
}

export type NoteSteer = Omit<Confirmation, "ticket_id" | "ready_at"> & {
  note_id: string; title: string; user_words: { text: string; sent_at: string | null }[]; confirmed_result?: string
}

export const CONFIRMED_NOTE_TOOL = {
  name: "publishConfirmedNote",
  description: "只在宿主下发成果确认后的 Note 任务时调用。提交 Dreamer 在今后独立任务中可以使用的信息。",
  parameters: {
    type: "object", additionalProperties: false, required: ["content"],
    properties: { content: { type: "string", description: "可直接供下个工单使用的正文。只交长期事实、现行规则和适用条件。提交前删掉旧规则、对照和举例、当次具体值以及筛选过程。没有可复用的信息时提交空字符串。" } },
  },
}

type SourceRef = { kind: "message" | "operation"; id: string }
type NoteDraft = { text: string; sources?: SourceRef[] }

const noteId = (job: Confirmation) => "n-confirm-" + key(job.ticket_id, job.confirm_node_id)

export class ConfirmedNotes {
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
  ) {
    this.files = files
    this.steer = steer
    this.workspace = workspace
    this.messages = messages
    this.onPublished = onPublished
    this.queue = new DurableQueue(files, "confirmed-note", "confirmed-note-done", (id, job) => this.summarize(id, job), job => job.ready_at ?? 0)
  }

  async prepare(job: Confirmation, delayMinutes: number): Promise<Confirmation> {
    const id = noteId(job)
    const saved = await this.files.getRecord<Confirmation>("confirmed-note", id)
    if (saved) return saved
    const scheduled = delayMinutes ? { ...job, ready_at: Date.now() + delayMinutes * 60_000 } : job
    await this.queue.prepare(id, scheduled)
    return scheduled
  }
  enqueue = (job: Confirmation) => this.queue.accept(noteId(job), job)
  resume = () => this.queue.resume(async job => Boolean(await this.context(job)))
  stop = () => this.queue.stop()
  status = async (job: Confirmation) => {
    const id = noteId(job)
    if ((await this.files.readCommittedNote({ note_id: id })).code === "OK") return { state: "saved" as const, note_id: id }
    const draft = await this.files.getRecord<NoteDraft>("confirmed-note-content", id)
    return { state: draft?.text === "" ? "empty" as const : "pending" as const }
  }
  idle = () => this.queue.idle()

  private async context(job: Confirmation) {
    const ticket = await this.files.ticket(job.ticket_id)
    const idx = ticket?.nodes.findIndex(node => node.node_id === job.confirm_node_id) ?? -1
    if (!ticket || idx < 0) return
    const confirm = ticket.nodes[idx]
    if (confirm.kind !== "confirm" || !confirm.refs.some(ref => ref.kind === "node" && ref.id === job.result_node_id)) return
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
    const publish = async ({ text: content, sources = [] }: NoteDraft) => {
      if (!content) return { code: "OK" }
      const draft: Note = {
        note_id: id, ticket_id: ticket.ticket_id, session_id: worker,
        created_at: confirm.created_at, content,
        evidence_refs: [...nodes.map(node => ({ kind: "node" as const, id: node.node_id })), ...sources],
      }
      const path = join(workspace, "notes")
      await mkdir(path, { recursive: true })
      await writeFile(join(path, id + ".json"), JSON.stringify(draft))
      return this.files.appendTicketNode({
        ticket_id: ticket.ticket_id, workspace,
        node: { node_id: ticket.ticket_id + "/" + id, kind: "note", text: content,
          created_at: confirm.created_at, refs: [{ kind: "note", id }] },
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
          && compareTimestamps(record.sent_at, confirm.created_at) <= 0)
        .map(record => [record.ref.id, { kind: "message" as const, id: record.ref.id, text: record.content, sent_at: record.sent_at }])).values()]
      const userOperations = operations.flatMap(evidence => {
        const operation = evidence?.operation
        if ((operation?.operation !== "supplement" && operation?.operation !== "feedback") ||
            typeof operation.operation_id !== "string" || typeof operation.text !== "string") return []
        return [{ kind: "operation" as const, id: operation.operation_id, text: operation.text, sent_at: evidence?.first_received_at ?? null }]
      })
      const userWords = [...originals, ...userOperations].sort((a, b) =>
        a.sent_at && b.sent_at ? compareTimestamps(a.sent_at, b.sent_at) : Number(!a.sent_at) - Number(!b.sent_at))
      const tool: Tool = {
        ...CONFIRMED_NOTE_TOOL,
        execute: async args => {
          if (typeof args !== "object" || !args || !("content" in args) || typeof args.content !== "string")
            return { code: "INVALID_INPUT" }
          const draft = { text: args.content.trim(), sources: userWords.map(({ kind, id }) => ({ kind, id })) }
          const saved = await this.files.saveRecord("confirmed-note-content", id, draft)
          if (saved.state === "conflict") return { code: "CONFLICT" }
          return publish(draft)
        },
      }
      const attempt = (await this.files.getRecord<{ n: number }>("confirmed-note-attempt", id))?.n ?? 0
      await this.files.putRecord("confirmed-note-attempt", id, { n: attempt + 1 })
      const { ticket_id, operation_id, result_node_id, confirm_node_id } = job
      await this.steer(ticket_id, {
        operation_id, result_node_id, confirm_node_id, note_id: id, title: ticket.title,
        user_words: userWords.map(({ text, sent_at }) => ({ text, sent_at })),
        confirmed_result: nodes.find(node => node.node_id === job.result_node_id)?.text,
      }, tool, await loadRoleTemplate("note"), attempt)
    }
    if ((await this.files.getRecord<{ text: string }>("confirmed-note-content", id))?.text === "") return
    if ((await this.files.readCommittedNote({ note_id: id })).code !== "OK") throw new Error("confirmed Note was not published")
    await this.onPublished()
  }
}
