import { ID, type Files, type OperationEvidence } from "../../execution-layer/exe-part/hnu-execution/src/files.ts"
import { orderBatch, type MessageTools } from "../../execution-layer/exe-part/hnu-execution/src/message-tools.ts"
import type { AgentLoop } from "../../execution-layer/exe-part/hnu-execution/src/ports.ts"
import type { EvidenceRef, Note, RawRecord, StoreError } from "../../execution-layer/exe-part/hnu-execution/src/types.ts"

type NoteEvidence = { code: "OK"; records: RawRecord[]; operations: OperationEvidence[]; missing_refs: EvidenceRef[] }
type ReadError = StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">
export type NoteWithEvidence = NoteEvidence & { note: Note }

export async function readNoteEvidence(noteId: string, files: Files, messages: MessageTools, loop: AgentLoop): Promise<NoteEvidence | ReadError> {
  const result = await readNoteWithEvidence(noteId, files, messages, loop)
  if (result.code !== "OK") return result
  const { note, ...evidence } = result
  return evidence
}

export async function readNoteWithEvidence(noteId: string, files: Files, messages: MessageTools, loop: AgentLoop): Promise<NoteWithEvidence | ReadError> {
  const committed = await files.readCommittedNote({ note_id: noteId })
  if (committed.code !== "OK") return committed

  const operations: OperationEvidence[] = []
  const missing: EvidenceRef[] = []
  const visited = new Set<string>()
  const raw = new Map<string, EvidenceRef>()
  const records = new Map<string, RawRecord>()
  const addRaw = (ref: EvidenceRef) => { if (!raw.has(ref.id)) raw.set(ref.id, ref) }
  const queue: { ref: EvidenceRef; noteId: string }[] = []
  const enqueue = (refs: EvidenceRef[], noteId: string) => queue.push(...refs.map(ref => ({ ref, noteId })))
  enqueue(committed.note.evidence_refs, noteId)

  try {
    for (const { ref, noteId } of queue) {
      const key = ref.kind === "session" || ref.kind === "node" ? `${ref.kind}:${noteId}:${ref.id}` : `${ref.kind}:${ref.id}`
      if (visited.has(key)) continue
      visited.add(key)

      switch (ref.kind) {
        case "message":
        case "attachment":
          addRaw(ref)
          break
        case "operation": {
          const op = await files.operationEvidence(ref.id)
          if (op) operations.push(op)
          else missing.push(ref)
          break
        }
        case "package": {
          const result = await messages.readPackage({ package_id: ref.id })
          if (result.code === "REF_NOT_FOUND") { missing.push(ref); break }
          if (result.code !== "OK") return result
          for (const { package_role: _role, ...record } of result.records) {
            records.set(record.ref.id, record)
            addRaw({ kind: "message", id: record.ref.id })
          }
          for (const { id } of result.missing_refs) addRaw({ kind: "message", id })
          break
        }
        case "node": {
          const ticketId = ref.id.split("/", 1)[0]
          const ticket = ID.test(ticketId) ? await files.ticket(ticketId) : undefined
          const node = ticket?.nodes.find(node => node.node_id === ref.id)
          if (!node) { missing.push(ref); break }
          // 有原件引用的节点同时可能附有会话地址。优先沿节点的原件引用读取。
          const sources = node.refs.filter(ref => ref.kind !== "ticket" && ref.kind !== "artifact" && ref.kind !== "session")
          enqueue(sources.length ? sources : node.refs.filter(ref => ref.kind === "session"), noteId)
          break
        }
        case "note": {
          const related = await files.readCommittedNote({ note_id: ref.id })
          if (related.code === "REF_NOT_FOUND") { missing.push(ref); break }
          if (related.code !== "OK") return related
          enqueue(related.note.evidence_refs, related.note.note_id)
          break
        }
        case "session": {
          const refs = await loop.readRelayRefs(ref.id, noteId)
          if (refs.length) enqueue(refs, noteId)
          else missing.push(ref)
          break
        }
      }
    }

    const remaining = [...raw.keys()].filter(id => !records.has(id))
    const result = await messages.readRawInBatch({ raw_ids: remaining })
    if (result.code !== "OK") return result
    for (const record of result.records) records.set(record.ref.id, record)
    const batch = orderBatch([...records.values()], [...raw.keys()])
    for (const ref of raw.values()) if (!records.has(ref.id)) missing.push(ref)
    return { code: "OK", note: committed.note, records: batch.records, operations, missing_refs: missing }
  } catch {
    return { code: "STORE_UNAVAILABLE" }
  }
}
