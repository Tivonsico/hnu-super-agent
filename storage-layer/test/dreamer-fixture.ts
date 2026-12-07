import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_MEMORY_POLICY } from "../src/memory-policy.ts"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { Files } from "../../execution-layer/core/src/files.ts"
import { MessageTools } from "../../execution-layer/core/src/message-tools.ts"
import { Orchestrator } from "../../execution-layer/core/src/orchestrator.ts"
import type { AgentLoop } from "../../execution-layer/core/src/ports.ts"
import { Tickets } from "../../execution-layer/core/src/tickets.ts"
import type { Note, RawRecord } from "../../execution-layer/core/src/types.ts"

const now = "2026-12-05T09:00:00.000Z"

export async function dreamerFixture(t: TestContext) {
  const local = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(local, { recursive: true })
  const root = await mkdtemp(join(local, "dreamer-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await new Files(root).putRecord("memory-settings", "preferences", { ...DEFAULT_MEMORY_POLICY, review_count: 1 })
  const messages: RawRecord[] = []
  const store = new MessageTools({
    readRawInBatch: async ids => ({ code: "OK", records: messages.filter(m => ids.includes(m.ref.id)), missing_refs: [] }),
    readPackage: async () => ({ code: "REF_NOT_FOUND" }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  const workspace = join(root, "work")
  await mkdir(join(workspace, "notes"), { recursive: true })
  return function open(loop: AgentLoop) {
    const files = new Files(root)
    const host = new Orchestrator({ superdot: root, files, loop, store, clock: () => now })
    const tickets = new Tickets(files, () => now)
    async function commit(note_id: string, content: string, quote: string) {
      const ticket_id = "ticket-" + note_id
      const message_id = "msg-" + note_id
      messages.push({ ref: { id: message_id }, type: "text", source: "qq", account_id: "me", conversation_id: ticket_id,
        message_id, sender_id: "me", sender_is_confirmed_user: true, sent_at: now, reply_to_message_id: null, content: quote })
      const created = await tickets.create({ ticket_id, package_id: "pkg-" + note_id,
        title: note_id, description: "课程", requirement: "讲解概念" }, "router")
      assert.equal(created.code, "OK")
      const note: Note = { note_id, ticket_id, session_id: "worker-" + ticket_id, created_at: now,
        content, evidence_refs: [{ kind: "message", id: message_id }] }
      await writeFile(join(workspace, "notes", note_id + ".json"), JSON.stringify(note))
      const saved = await tickets.append({ ticket_id, node: { node_id: ticket_id + "/note", kind: "note",
        text: content, refs: [{ kind: "note", id: note_id }] } }, workspace)
      assert.equal(saved.code, "OK")
    }
    return { host, files, commit }
  }
}
