import { readNoteWithEvidence as readStoredEvidence, type NoteWithEvidence } from "../../../storage-layer/src/note-evidence.ts"
import type { Files } from "./files.ts"
import type { MessageTools } from "./message-tools.ts"
import type { AgentLoop } from "./ports.ts"
import type { EvidenceRef } from "./types.ts"

export type { NoteWithEvidence }

export async function readNoteWithEvidence(noteId: string, files: Files, messages: MessageTools, loop: AgentLoop) {
  try {
    const capture = noteId.startsWith("n-confirm-")
      ? await files.getRecord<{ sources?: EvidenceRef[] }>("confirmed-note-content", noteId) : undefined
    if (!capture?.sources) return readStoredEvidence(noteId, files, messages, loop)
    const committed = await files.readCommittedNote({ note_id: noteId })
    if (committed.code !== "OK") return committed
    const refs = committed.note.evidence_refs
    const operations = refs.filter(ref => ref.kind === "operation")
    const [batch, evidence] = await Promise.all([
      messages.readRawInBatch({ raw_ids: refs.filter(ref => ref.kind === "message").map(ref => ref.id) }),
      Promise.all(operations.map(ref => files.operationEvidence(ref.id))),
    ])
    if (batch.code !== "OK") return batch
    const missing = batch.missing_refs.map(({ id }): EvidenceRef => ({ kind: "message", id }))
    return { ...committed, records: batch.records, operations: evidence.filter(item => item !== undefined),
      missing_refs: [...missing, ...operations.filter((_, index) => evidence[index] === undefined)] }
  } catch { return { code: "STORE_UNAVAILABLE" } as const }
}

export async function readNoteEvidence(noteId: string, files: Files, messages: MessageTools, loop: AgentLoop) {
  const result = await readNoteWithEvidence(noteId, files, messages, loop)
  if (result.code !== "OK") return result
  const { note, ...evidence } = result
  return evidence
}
