// superdot 下的文件存储：工单 JSONL、原操作、成果与 Note 的发布。
// 写入一律先写同目录临时文件并同步，再 rename 发布并同步父目录。
import { promises as fs } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { ID, workerSessionId } from "./ids.ts"
import type { CommitAck, MergeTicketsArgs } from "./io.ts"
import { KeyedSerial } from "./serial.ts"
import { questionText, reviewNodes, ticketVisibility } from "./tickets.ts"
import type { Node, Note, StoreError, Ticket, TicketHeader } from "./types.ts"
import { artifactName, evidenceRef, isNote, validTimestamp } from "./validate.ts"

export { ID } from "./ids.ts"

export class Conflict extends Error {}
class CorruptTicket extends Error {}

export type CommittedNote = { note_id: string; ticket_id: string; node_id: string; committed_at: string }
const noteCommits = "memory/notes"
const attachmentIds = (node: Node) => new Set(node.refs.filter(ref => ref.kind === "attachment").map(ref => ref.id))

export type Saved = { state: "fresh" | "replay"; saved: unknown } | { state: "conflict" }
type UserMemory = { markdown: string; path: string }
export type SavedMemoryMarkdown = { code: "OK" | "REPLAYED"; markdown: string } | StoreError<"CONFLICT">
type AppendTicketNodeArgs = { ticket_id: string; node: Node; workspace?: string; requireUnblocked?: boolean; requireVisible?: boolean }
type WriteError = StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE"> & { blocked_node_ids?: string[] }

async function publish(path: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  const file = await fs.open(temp, "wx")
  try {
    try { await file.writeFile(data); await file.sync() } finally { await file.close() }
    await publishStaged(temp, path)
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
}

async function publishStaged(staged: string, path: string): Promise<void> {
  await fs.rename(staged, path)
  await syncParent(path)
}

async function syncParent(path: string): Promise<void> {
  if (process.platform === "win32") return
  const dir = await fs.open(dirname(path), "r")
  try { await dir.sync() } finally { await dir.close() }
}

const read = (path: string): Promise<Buffer | undefined> =>
  fs.readFile(path).catch(e => { if (e.code === "ENOENT") return undefined; throw e })

const lstat = (path: string) =>
  fs.lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error })

function decodeNote(data: Buffer): Note | undefined {
  try {
    const value: unknown = JSON.parse(data.toString("utf8"))
    return isNote(value) ? value : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

// 节点比较不含 created_at：重试同一节点对象沿用首次保存的时间
const same = (a: Omit<Node, "created_at">, b: Omit<Node, "created_at">): boolean =>
  a.node_id === b.node_id && a.kind === b.kind && a.text === b.text && isDeepStrictEqual(a.refs, b.refs)

export class Files {
  readonly superdot: string
  constructor(superdot: string) { this.superdot = superdot }
  forMemoryReview(select: (notes: CommittedNote[]) => Promise<CommittedNote[]>): Files {
    const view = Object.create(this) as Files
    view.listCommittedNotes = async () => {
      const result = await this.listCommittedNotes()
      if (result.code !== "OK") return result
      try { return { code: "OK", items: await select(result.items) } }
      catch { return { code: "STORE_UNAVAILABLE" } }
    }
    return view
  }

  ticketPath = (id: string): string => join(this.superdot, "tickets", `${id}.jsonl`)
  workspacePath = (id: string): string => join(this.superdot, "..", "work", id)
  operationPath = (id: string): string => join(this.superdot, "operations", `${encodeURIComponent(id)}.json`)
  artifactPath = (id: string): string => join(this.superdot, "artifacts", id)
  notePath = (id: string): string => join(this.superdot, "memory", "notes", `${id}.json`)
  sessionPath = (id: string): string => join(this.superdot, "sessions", `${encodeURIComponent(id)}.jsonl`)

  private archivePath = (id: string): string => join(this.superdot, "..", "work-archive", id)

  async archiveWorkspace(id: string, beforeMs: number): Promise<boolean> {
    if (!ID.test(id)) return false
    return this.writes.run(id, async () => {
      const ticket = await this.ticket(id)
      if (!ticket || ticket.description.visible) return false
      const closed = ticket.nodes.findLast(node => node.kind === "stop" || node.kind === "merge_out")
      if (!closed || !(Date.parse(closed.created_at) <= beforeMs)) return false
      return this.moveWorkspace(this.workspacePath(id), this.archivePath(id))
    })
  }

  async restoreWorkspace(id: string): Promise<boolean> {
    if (!ID.test(id)) return false
    return this.writes.run(id, () => this.moveWorkspace(this.archivePath(id), this.workspacePath(id)))
  }

  private async moveWorkspace(from: string, to: string): Promise<boolean> {
    if (!(await lstat(dirname(from)))?.isDirectory() || !(await lstat(from))?.isDirectory()) return false
    const destination = await lstat(dirname(to))
    if (destination && !destination.isDirectory() || await lstat(to)) return false
    await fs.mkdir(dirname(to), { recursive: true })
    await publishStaged(from, to)
    await syncParent(from)
    return true
  }

  private userMemoryPath = (): string => resolve(this.superdot, "memory", "MEMORY.md")
  private stagedUserMemoryPath = (id: string): string => this.userMemoryPath() + "." + encodeURIComponent(id) + ".pending"
  private memoryAbilityPath = (id: string): string => resolve(this.superdot, "memory", "abilities", `${id}.md`)

  private async readMemoryMarkdown(path: string): Promise<UserMemory | undefined> {
    const data = await read(path)
    if (data !== undefined) return { markdown: data.toString("utf8"), path }
  }

  private async findUserMemory(): Promise<UserMemory | undefined> {
    for (const path of [this.userMemoryPath(), resolve(this.superdot, "MEMORY.md")]) {
      const document = await this.readMemoryMarkdown(path)
      if (document) return document
    }
  }

  async readUserMemory(): Promise<UserMemory> {
    return await this.findUserMemory() ?? { markdown: "", path: this.userMemoryPath() }
  }

  saveUserMemory(expectedMarkdown: string, markdown: string): Promise<SavedMemoryMarkdown> {
    return this.saveMemoryMarkdown(this.userMemoryPath(), expectedMarkdown, markdown, () => this.findUserMemory())
  }

  saveReviewMemory(id: string, expected: string, markdown: string, beforePublish: () => Promise<void>): Promise<SavedMemoryMarkdown> {
    return this.saveMemoryMarkdown(this.userMemoryPath(), expected, markdown, () => this.findUserMemory(),
      beforePublish, this.stagedUserMemoryPath(id))
  }

  async hasStagedUserMemory(id: string): Promise<boolean> {
    try {
      await fs.access(this.stagedUserMemoryPath(id))
      return true
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false
      throw error
    }
  }

  async readMemoryAbility(id: string): Promise<string> {
    const document = await this.readMemoryMarkdown(this.memoryAbilityPath(id))
    return document?.markdown ?? ""
  }

  serializeMemoryEntries<T>(action: () => Promise<T>): Promise<T> {
    return this.writes.run(dirname(this.userMemoryPath()), action)
  }

  saveMemoryAbility(id: string, expectedMarkdown: string, markdown: string): Promise<SavedMemoryMarkdown> {
    const path = this.memoryAbilityPath(id)
    return this.saveMemoryMarkdown(path, expectedMarkdown, markdown, () => this.readMemoryMarkdown(path))
  }

  private saveMemoryMarkdown(path: string, expectedMarkdown: string, markdown: string,
    readCurrent: () => Promise<UserMemory | undefined>, beforePublish?: () => Promise<void>, staged?: string): Promise<SavedMemoryMarkdown> {
    return this.writes.run(path, async () => {
      const current = await readCurrent()
      const replay = current?.path === path && current.markdown === markdown
      if (!replay && (current?.markdown ?? "") !== expectedMarkdown) return { code: "CONFLICT" }
      // rename 同时发布正文并消耗该批的待写文件。
      if (staged && !replay) await publish(staged, markdown)
      await beforePublish?.()
      if (staged && (await readCurrent())?.markdown !== current?.markdown) return { code: "CONFLICT" }
      if (replay) {
        if (staged) {
          await fs.rm(staged, { force: true })
          await syncParent(staged)
        }
        return { code: "REPLAYED", markdown }
      }
      if (staged) await publishStaged(staged, path)
      else await publish(path, markdown)
      return { code: "OK", markdown }
    })
  }

  async lines(id: string): Promise<[TicketHeader, ...Node[]] | undefined> {
    const data = await read(this.ticketPath(id))
    if (!data) return undefined
    try {
      const lines = data.toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      const [header, ...nodes] = lines
      if (header?.ticket_id !== id || typeof header.title !== "string" || typeof header.description?.text !== "string" ||
          !validTimestamp(header.created_at) ||
          nodes.some(node => !node || typeof node.node_id !== "string" || typeof node.kind !== "string" ||
            typeof node.text !== "string" || !validTimestamp(node.created_at) || !Array.isArray(node.refs) ||
            (node.summary !== undefined && typeof node.summary !== "string") || node.refs.some((ref: unknown) => !evidenceRef(ref))))
        throw new CorruptTicket(id)
      return lines as [TicketHeader, ...Node[]]
    } catch (error) {
      if (error instanceof SyntaxError) throw new CorruptTicket(id, { cause: error })
      throw error
    }
  }

  // 建单：写固定头与首节点。已存在时内容一致则返回 false（重放），否则冲突。
  create(header: TicketHeader, first: Node): Promise<boolean> {
    return this.writes.run(header.ticket_id, () => this.createRecord(header, first))
  }

  private async createRecord(header: TicketHeader, first: Node): Promise<boolean> {
    const old = await this.lines(header.ticket_id)
    if (old) {
      const [h, n] = old
      if (h.title === header.title && h.description.text === header.description.text && n && same(n, first)) return false
      throw new Conflict()
    }
    await publish(this.ticketPath(header.ticket_id), `${JSON.stringify(header)}\n${JSON.stringify(first)}\n`)
    return true
  }

  async createTicketRecord({ header, first_node }: { header: TicketHeader; first_node: Node }) {
    if (!ID.test(header.ticket_id) || first_node.kind !== "requirement" ||
        !first_node.node_id.startsWith(header.ticket_id + "/") ||
        !first_node.refs.some(r => r.kind === "package") ||
        !first_node.refs.some(r => r.kind === "session" && r.role === "router"))
      return { code: "INVALID_INPUT" } as const
    try {
      const fresh = await this.create(header, first_node)
      return { code: fresh ? "OK" as const : "REPLAYED" as const, ticket_id: header.ticket_id }
    } catch (error) {
      return { code: error instanceof Conflict ? "CONFLICT" as const : "STORE_UNAVAILABLE" as const }
    }
  }

  // 宿主内部写入沿用布尔回值和 Conflict 异常。
  async append(ticketId: string, node: Node): Promise<boolean> {
    const ack = await this.appendTicketNode({ ticket_id: ticketId, node })
    if (ack.code === "OK") return true
    if (ack.code === "REPLAYED") return false
    if (ack.code === "CONFLICT") throw new Conflict()
    throw new Error(ack.code)
  }

  // 同一工单内先判重、发布引用文件，再写节点。两者均可读后才回执。
  async appendTicketNode(args: AppendTicketNodeArgs): Promise<CommitAck | WriteError> {
    const { ticket_id, node } = args
    if (typeof ticket_id !== "string" || !ID.test(ticket_id) || typeof node?.node_id !== "string" ||
        !node.node_id.startsWith(ticket_id + "/") || typeof node.text !== "string" || !node.text.trim() || !Array.isArray(node.refs) ||
        node.refs.some(ref => !evidenceRef(ref)) ||
        (node.summary !== undefined && (typeof node.summary !== "string" || !node.summary.trim() || [...node.summary].length > 60)))
      return { code: "INVALID_INPUT" }
    try { return await this.writes.run(ticket_id, () => this.appendNode(args)) }
    catch (err) {
      if (err instanceof Conflict) return { code: "CONFLICT" }
      if (err instanceof Error && (err.message === "REF_NOT_FOUND" || err.message === "INVALID_INPUT"))
        return { code: err.message }
      return { code: "STORE_UNAVAILABLE" }
    }
  }

  private writes = new KeyedSerial()

  private async appendNode({ ticket_id: ticketId, node, workspace, requireUnblocked, requireVisible }: AppendTicketNodeArgs): Promise<CommitAck | WriteError> {
    const path = this.ticketPath(ticketId)
    const data = await read(path)
    if (!data) return { code: "REF_NOT_FOUND" }
    const old = data.toString("utf8").split("\n").filter(Boolean).slice(1).map(l => JSON.parse(l) as Node)
    const hit = old.find(n => n.node_id === node.node_id)
    if (requireVisible && !ticketVisibility(old)) return { code: "CONFLICT" }
    if (workspace && node.kind === "input" && (!hit || hit.kind === "input" || hit.kind === "feedback") &&
        node.refs.some(ref => ref.kind === "operation" && old.some(saved =>
          (saved.kind === "input" || saved.kind === "feedback") &&
          saved.refs.some(item => item.kind === "operation" && item.id === ref.id))))
      return { code: "REPLAYED" }
    if (hit && !same(hit, node)) return { code: "CONFLICT" }
    if (!hit && node.kind === "blocked") {
      const { blocked_node_ids } = reviewNodes(old)
      const attachments = attachmentIds(node)
      const previous = old.find(previous => blocked_node_ids.includes(previous.node_id) &&
        questionText(previous.text) === questionText(node.text) && isDeepStrictEqual(attachmentIds(previous), attachments))
      if (previous) return { code: "REPLAYED", node_id: previous.node_id }
    }
    if (!hit && requireUnblocked) {
      const { blocked_node_ids } = reviewNodes(old)
      if (blocked_node_ids.length) return { code: "CONFLICT", blocked_node_ids }
    }
    if (!hit && (node.kind === "confirm" || node.kind === "feedback")) {
      const current = reviewNodes(old).result_node_id
      if (!current || !node.refs.some(ref => ref.kind === "node" && ref.id === current)) throw new Conflict()
    }
    if (!hit && node.kind === "unblocked") {
      const targets = node.refs.filter(ref => ref.kind === "node").map(ref => ref.id)
      if (!targets.length || targets.some(id => !old.some(n => n.node_id === id && n.kind === "blocked")))
        throw new Conflict()
      if (old.some(n => n.kind === "unblocked" && n.refs.some(ref => ref.kind === "node" && targets.includes(ref.id))))
        throw new Conflict()
    }
    if (node.kind === "note" && !node.refs.some(ref => ref.kind === "note")) return { code: "INVALID_INPUT" }
    if (node.refs.some(ref => ref.kind === "artifact" && !artifactName(ticketId, ref.id))) return { code: "INVALID_INPUT" }
    for (const ref of node.refs) {
      if (ref.kind === "note" && (node.kind === "note" || workspace)) {
        if (!ID.test(ref.id)) return { code: "INVALID_INPUT" }
        const staged = workspace && join(workspace, "notes", ref.id + ".json")
        const target = this.notePath(ref.id)
        const valid = (bytes: Buffer) => {
          const note = decodeNote(bytes)
          return !!note && note.note_id === ref.id && note.ticket_id === ticketId && note.session_id === workerSessionId(ticketId)
        }
        if (node.kind === "note") await this.publishFile(staged, target, valid)
        else {
          const committed = await this.readCommittedNote({ note_id: ref.id })
          if (committed.code !== "OK") return { code: committed.code }
          if (committed.note.ticket_id !== ticketId) return { code: "INVALID_INPUT" }
        }
      }
      if (node.kind === "result" && ref.kind === "artifact") {
        const name = artifactName(ticketId, ref.id)!
        await this.publishFile(workspace && join(workspace, "artifacts", name), this.artifactPath(ref.id))
      }
    }
    if (hit) return { code: "REPLAYED" }
    const separator = data.at(-1) === 10 ? "" : "\n"
    const writeNode = () => publish(path, Buffer.concat([data, Buffer.from(`${separator}${JSON.stringify(node)}\n`)]))
    if (node.kind === "note") await this.writes.run(noteCommits, writeNode)
    else await writeNode()
    return { code: "OK" }
  }

  async readCommittedNote({ note_id }: { note_id: string }): Promise<{ code: "OK"; note: Note } | StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">> {
    if (typeof note_id !== "string" || !ID.test(note_id)) return { code: "INVALID_INPUT" }
    try {
      const data = await read(this.notePath(note_id))
      if (!data) return { code: "REF_NOT_FOUND" }
      const note = decodeNote(data)
      if (!note || note.note_id !== note_id) return { code: "STORE_UNAVAILABLE" }
      const ticket = await this.ticket(note.ticket_id)
      const committed = ticket?.nodes.some(n => n.kind === "note" && n.refs.some(ref => ref.kind === "note" && ref.id === note_id))
      return committed ? { code: "OK", note } : { code: "REF_NOT_FOUND" }
    } catch { return { code: "STORE_UNAVAILABLE" } }
  }

  async commitTicketMerge(args: MergeTicketsArgs & { merge_in: Node; merge_out: Node }) {
    const { operation_id: op, source_ticket_id: source, target_ticket_id: target, merge_in, merge_out } = args
    const matches = (n: Node, id: string, kind: "merge_in" | "merge_out", peer: string) =>
      n.kind === kind && n.node_id.startsWith(id + "/") &&
      n.refs.some(r => r.kind === "operation" && r.id === op) && n.refs.some(r => r.kind === "ticket" && r.id === peer)
    if (!ID.test(source) || !ID.test(target) || source === target || !op?.trim() ||
        !matches(merge_in, target, "merge_in", source) || !matches(merge_out, source, "merge_out", target))
      return { code: "INVALID_INPUT" } as const
    try {
      return await this.withMergeTickets(source, target, async () => {
        const from = await this.ticket(source)
        const to = await this.ticket(target)
        if (!from || !to) return { code: "REF_NOT_FOUND" } as const
        const into = to.nodes.find(node => node.node_id === merge_in.node_id)
        const out = from.nodes.find(node => node.node_id === merge_out.node_id)
        if (into && !same(into, merge_in) || out && !same(out, merge_out)) return { code: "CONFLICT" } as const
        if (into && out) return { code: "REPLAYED", ticket_id: target } as const

        const pending = async (ticket: Ticket) => {
          const plan = await this.getRecord<{ operation_id: string; node_id: string }>("pending-merge", ticket.ticket_id)
          if (plan && !ticket.nodes.some(node => node.kind === "merge_out" && node.node_id === plan.node_id)) return plan
        }
        const claim = await pending(from)
        if ((claim && claim.operation_id !== op) || (!claim && !into &&
            (!from.description.visible || !to.description.visible || await pending(to))))
          return { code: "CONFLICT" } as const
        if (!claim) await this.putRecord("pending-merge", source, { operation_id: op, node_id: merge_out.node_id })

        const saved = await this.appendNode({ ticket_id: target, node: merge_in })
        if (saved.code !== "OK" && saved.code !== "REPLAYED") return saved
        const closed = await this.appendNode({ ticket_id: source, node: merge_out })
        if (closed.code !== "OK" && closed.code !== "REPLAYED") return closed
        return { code: "OK", ticket_id: target } as const
      })
    } catch (error) {
      return { code: error instanceof Conflict ? "CONFLICT" as const : "STORE_UNAVAILABLE" as const }
    }
  }

  async releaseUncommittedMerge({ source_ticket_id: source, target_ticket_id: target, operation_id: id }: MergeTicketsArgs): Promise<void> {
    await this.withMergeTickets(source, target, async () => {
      const ticket = await this.ticket(target)
      if (ticket?.nodes.some(node => node.kind === "merge_in" && node.node_id === `${target}/operation-${id}`)) return
      const path = this.recordPath("pending-merge", source)
      await this.writes.run(path, async () => {
        const claim = await this.getRecord<{ operation_id: string }>("pending-merge", source)
        if (claim?.operation_id !== id) return
        await fs.unlink(path)
        await syncParent(path)
      })
    })
  }

  private withMergeTickets<T>(source: string, target: string, action: () => Promise<T>): Promise<T> {
    const [first, second] = [source, target].sort()
    return this.writes.run(first, () => this.writes.run(second, action))
  }

  async ticket(id: string): Promise<Ticket | undefined> {
    if (!ID.test(id)) return undefined
    const lines = await this.lines(id)
    return lines && view(lines)
  }

  async ticketIds(): Promise<string[]> {
    const names = await fs.readdir(join(this.superdot, "tickets")).catch(e => { if (e.code === "ENOENT") return []; throw e })
    return names.filter(n => n.endsWith(".jsonl")).map(n => n.slice(0, -6)).sort()
  }

  async *readableTickets(): AsyncGenerator<Ticket> {
    for (const id of await this.ticketIds()) {
      try {
        const ticket = await this.ticket(id)
        if (ticket) yield ticket
      } catch (error) {
        if (!(error instanceof CorruptTicket)) throw error
        console.warn("工单记录无法读取", id)
      }
    }
  }

  async listCommittedNotes(_args: Record<string, never> = {}): Promise<
    { code: "OK"; items: CommittedNote[] } | { code: "STORE_UNAVAILABLE" }
  > {
    // 枚举与 note 引用的发布共用写队列，固定多张工单在同一时点的清单。
    try { return { code: "OK", items: await this.writes.run(noteCommits, () => this.readNoteRefs()) } }
    catch { return { code: "STORE_UNAVAILABLE" } }
  }

  private async readNoteRefs(): Promise<CommittedNote[]> {
    const notes = new Map<string, CommittedNote>()
    for (const ticket_id of await this.ticketIds()) {
      const lines = await this.lines(ticket_id)
      if (!lines) throw new Error("工单不可读：" + ticket_id)
      const [, ...nodes] = lines
      for (const node of nodes) {
        if (node.kind !== "note") continue
        for (const ref of node.refs) {
          if (ref.kind !== "note") continue
          const first = notes.get(ref.id)
          if (!first || Date.parse(node.created_at) < Date.parse(first.committed_at))
            notes.set(ref.id, { note_id: ref.id, ticket_id, node_id: node.node_id, committed_at: node.created_at })
        }
      }
    }
    return [...notes.values()].sort((a, b) => Date.parse(a.committed_at) - Date.parse(b.committed_at))
  }

  // 先持久保存宿主证据，再发布 Worker 读取的原请求。旧原件不补接收时间。
  async saveOperation<T extends { operation_id: string }>(op: T, firstReceivedAt?: string): Promise<Saved> {
    const id = op.operation_id
    const path = this.operationPath(id)
    return this.orderedWrite(path, id, async () => {
      if (firstReceivedAt !== undefined && !(await read(path))) {
        const previous = await this.getRecord<OperationEvidence>("operation-evidence", id)
        if (previous && JSON.stringify(previous.operation) !== JSON.stringify(op)) return { state: "conflict" }
        if (!previous) await this.putRecord("operation-evidence", id, { operation: op, first_received_at: firstReceivedAt })
      }
      return this.saveJson(path, op)
    })
  }

  async operation(id: string): Promise<Record<string, unknown> | undefined> {
    const data = await read(this.operationPath(id))
    return data && JSON.parse(data.toString("utf8"))
  }

  operationIds(): Promise<string[]> {
    return this.jsonIds(join(this.superdot, "operations"), true)
  }

  async operationEvidence(id: string): Promise<OperationEvidence | undefined> {
    const operation = await this.operation(id)
    const evidence = await this.getRecord<OperationEvidence>("operation-evidence", id)
    return evidence ?? (operation && { operation, first_received_at: null })
  }

  // 宿主私有状态（接管、待投递、通知）。按 kind/id 幂等保存，不供 Agent 读取。
  private recordPath = (kind: string, id: string): string =>
    join(this.superdot, "host", kind, `${encodeURIComponent(id)}.json`)

  saveRecord(kind: string, id: string, value: object, ordered = false): Promise<Saved> {
    const path = this.recordPath(kind, id)
    const write = () => this.saveJson(path, value)
    return ordered ? this.orderedWrite(path, id, write) : this.writes.run(path, write)
  }

  private orderedWrite(path: string, id: string, write: () => Promise<Saved>): Promise<Saved> {
    const orderPath = join(dirname(path), ".order")
    return this.writes.run(orderPath, () => this.writes.run(path, async () => {
      if (!await read(path)) {
        await fs.mkdir(dirname(orderPath), { recursive: true })
        const journal = await fs.open(orderPath, "a")
        // 先记下顺序。恢复时仅保留已经发布的记录。
        try { await journal.writeFile("\n" + encodeURIComponent(id)); await journal.sync() }
        finally { await journal.close() }
      }
      return write()
    }))
  }

  async getRecord<T>(kind: string, id: string): Promise<T | undefined> {
    const data = await read(this.recordPath(kind, id))
    return data && (JSON.parse(data.toString("utf8")) as T)
  }

  putRecord(kind: string, id: string, value: object): Promise<void> {
    const path = this.recordPath(kind, id)
    return this.writes.run(path, () => publish(path, `${JSON.stringify(value)}\n`))
  }

  async listRecords<T>(kind: string, valid?: (record: unknown, id: string) => record is T): Promise<T[]> {
    const out: T[] = []
    for (const id of await this.recordIds(kind)) {
      try {
        const record = await this.getRecord<T>(kind, id)
        if (record === undefined) continue
        if (!valid || valid(record, id)) out.push(record)
        else console.warn("记录无法读取", kind, id)
      } catch (error) {
        if (!valid || !(error instanceof SyntaxError)) throw error
        console.warn("记录无法读取", kind, id)
      }
    }
    return out
  }

  recordIds(kind: string, inWriteOrder = false): Promise<string[]> {
    return this.jsonIds(join(this.superdot, "host", kind), inWriteOrder)
  }

  private async jsonIds(dir: string, inWriteOrder: boolean): Promise<string[]> {
    const names = await fs.readdir(dir).catch(e => { if (e.code === "ENOENT") return []; throw e })
    const records = names.filter(name => name.endsWith(".json")).sort()
    if (inWriteOrder) {
      const available = new Set(records.map(name => name.slice(0, -5)))
      const order = (await read(join(dir, ".order")))?.toString("utf8").split("\n") ?? []
      const saved = order.reverse().filter(id => available.delete(id)).reverse()
      const legacy = await Promise.all([...available].map(async id => {
        const stats = await fs.stat(join(dir, id + ".json"), { bigint: true })
        return { id, birth: stats.birthtimeNs, modified: stats.mtimeNs }
      }))
      const compare = (left: bigint, right: bigint) => left < right ? -1 : left > right ? 1 : 0
      legacy.sort((a, b) => compare(a.birth, b.birth) || compare(a.modified, b.modified))
      return [...legacy.map(({ id }) => id), ...saved].map(decodeURIComponent)
    }
    return records.map(name => decodeURIComponent(name.slice(0, -5)))
  }

  // 幂等写入：首次写盘返回 fresh；已存同内容返回 replay；不同内容记 conflict。
  private async saveJson(path: string, value: object): Promise<Saved> {
    const line = `${JSON.stringify(value)}\n`
    const old = await read(path)
    if (old) return old.toString("utf8") === line ? { state: "replay", saved: JSON.parse(old.toString("utf8")) } : { state: "conflict" }
    await publish(path, line)
    return { state: "fresh", saved: value }
  }

  publishFile(staged: string | undefined, target: string, valid?: (bytes: Buffer) => boolean): Promise<string> {
    return this.writes.run(target, async () => {
      let draft: Buffer | undefined
      if (staged) {
        const directory = await lstat(dirname(staged))
        if (directory && !directory.isDirectory()) throw new Error("INVALID_INPUT")
        const item = await lstat(staged)
        if (item && !item.isFile()) throw new Error("INVALID_INPUT")
        if (item) draft = await read(staged)
      }
      const published = await read(target)
      const bytes = draft ?? published
      if (!bytes) throw new Error("REF_NOT_FOUND")
      if (draft && published && !draft.equals(published)) throw new Conflict()
      if (valid && !valid(bytes)) throw new Error(draft ? "INVALID_INPUT" : "STORE_UNAVAILABLE")
      if (!published) await publish(target, bytes)
      return target
    })
  }

  exists = (path: string): Promise<boolean> => fs.access(path).then(() => true, () => false)

  // 把 superdot/sessions 下的链接指向 DSH 实际日志
  link(sessionId: string, log: string): Promise<void> {
    const path = this.sessionPath(sessionId)
    return this.writes.run(path, async () => {
      if (!(await this.exists(log))) return
      await fs.mkdir(dirname(path), { recursive: true })
      if ((await fs.readlink(path).catch(() => undefined)) === log) return
      const staged = `${path}.${randomUUID()}.tmp`
      try {
        await fs.symlink(log, staged)
      } catch (e: any) {
        if (process.platform === "win32" && e?.code === "EPERM") {
          try { await fs.link(log, staged) }
          catch (linkErr: any) {
            if (linkErr?.code === "EXDEV") await fs.copyFile(log, staged)
            else throw linkErr
          }
        } else {
          throw e
        }
      }
      try { await publishStaged(staged, path) }
      finally { await fs.rm(staged, { force: true }) }
    })
  }
}

export type OperationEvidence = { operation: Record<string, unknown>; first_received_at: string | null }

export function view([header, ...nodes]: [TicketHeader, ...Node[]]): Ticket {
  const packages: string[] = []
  const notes: string[] = []
  for (const node of nodes) {
    for (const ref of node.refs) {
      if (ref.kind === "package" && !packages.includes(ref.id)) packages.push(ref.id)
      if (ref.kind === "note" && !notes.includes(ref.id)) notes.push(ref.id)
    }
  }
  const { result_node_id, blocked_node_ids } = reviewNodes(nodes)
  return {
    review: { result_node_id, blocked_node_ids },
    ticket_id: header.ticket_id,
    title: header.title,
    description: { text: header.description.text, visible: ticketVisibility(nodes) },
    created_at: header.created_at,
    package_refs: packages.map(id => ({ id })),
    note_refs: notes.map(id => ({ id })),
    nodes,
  }
}
