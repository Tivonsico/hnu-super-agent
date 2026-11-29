import { randomUUID } from "node:crypto"
import { loadRoleTemplate } from "../../execution-layer/exe-part/hnu-execution/src/prompts.ts"
import type { Orchestrator } from "../../execution-layer/exe-part/hnu-execution/src/orchestrator.ts"
import type { AgentLoop, AgentSpec } from "../../execution-layer/exe-part/hnu-execution/src/ports.ts"

export async function runDreamer(o: Orchestrator, loop: AgentLoop, notificationId: string): Promise<void> {
  const batch = { notification_id: notificationId }
  const review = await o.memory.readMemoryReview(batch)
  if (review.code !== "OK") throw new Error(review.code)
  if (review.state !== "confirmed") return

  const noteIds = new Set(review.note_ids)
  const readNotes = new Set<string>()
  let readFailure: string | undefined
  const [prompt, entries, { markdown }] = await Promise.all([
    loadRoleTemplate("dreamer"), o.memory.listEntries(), o.readUserMemory(),
  ])
  const current = entries.map(({ note_ids: _notes, sources, ...entry }) => entry.scope === "global"
    ? { ...entry, source_refs: sources.map(({ kind, id }) => ({ kind, id })) } : entry)
  const spec: AgentSpec = {
    role: "dreamer", sessionId: `dreamer-${notificationId}`, cwd: process.cwd(), prompt,
    tools: [{
      name: "readReviewNote",
      description: "读取这批已确认的 Note 及其原件。每份 Note 都要读取。",
      parameters: { type: "object", properties: { note_id: { type: "string" } }, required: ["note_id"], additionalProperties: false },
      async execute(args) {
        if (!args || typeof args !== "object" || !("note_id" in args) || typeof args.note_id !== "string")
          return { code: "INVALID_INPUT" }
        if (!noteIds.has(args.note_id)) return { code: "REF_NOT_FOUND" }
        const result = await o.memory.readReviewNote({ ...batch, note_id: args.note_id })
        if (result.code === "OK") readNotes.add(args.note_id)
        else readFailure ??= result.code
        return result
      },
    }],
  }
  const agent = await (await loop.exists(spec.sessionId) ? loop.resume(spec) : loop.create(spec))
  let edits: unknown[]
  try {
    await agent.send(randomUUID(), JSON.stringify({
      ...batch, note_ids: review.note_ids, entries: current, top_level_bytes: Buffer.byteLength(markdown, "utf8"),
    }), "queue")
    const turn = await agent.idle()
    if (readFailure) throw new Error(readFailure)
    if (!turn.ok) throw new Error("Dreamer 整理未完成")
    if (readNotes.size !== noteIds.size) throw new Error("Dreamer 未审阅全部笔记")
    edits = parseEdits(turn.text)
  } finally { await agent.dispose() }

  const result = await o.memory.finishMemoryReview({ ...batch, edits })
  if (result.code !== "OK" && result.code !== "REPLAYED") throw new Error(result.code)
}

function parseEdits(text: string): unknown[] {
  let result: unknown
  try { result = JSON.parse(text) }
  catch { throw new Error("Dreamer 未返回有效的 JSON 提案") }
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    throw new Error("Dreamer 提案缺少 edits 数组")
  return result.edits
}
