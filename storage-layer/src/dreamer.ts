import { randomUUID } from "node:crypto"
import { loadRoleTemplate } from "../../execution-layer/core/src/prompts.ts"
import type { Orchestrator } from "../../execution-layer/core/src/orchestrator.ts"
import type { AgentLoop, AgentSpec } from "../../execution-layer/core/src/ports.ts"

const reviewGuidance = `markdown 是本轮开始时完整的 MEMORY.md，手写段落和已有条目一起审阅。entries 提供条目标识和状态。
用 readReviewNote 逐份读取 note_ids 中的笔记。需要核对原话时，查看工具沿笔记引用取回的 records 和 operations。

每项正文修改填写 scope、entry_id、expected_text、text、note_ids 和 evidence。scope 取 global 或 ability，能力条目填 ability_id，新建能力填 ability_title。
新增条目时自拟一个明确的 entry_id，例如 report-language，以字母或数字开头，仅含英文字母、数字、短横线或下划线。此时 expected_text 填 null。更新已有条目时沿用原 ID，expected_text 填当前原文。更新手写段落时填待替换的原文。
text 用自然语言直接写出偏好或沟通习惯和适用场景。引用填在 evidence 中，每项给出本批的 note_id、kind（message 或 operation）和原件 id。
完成工具调用后，宿主直接对整条最终消息执行 JSON.parse。只输出一个以 { 开头、以 } 结尾的 JSON 对象，其中 edits 是数组。省去说明文字和 Markdown 围栏。全批无需改动时输出 {"edits":[]}。`

export async function runDreamer(o: Orchestrator, loop: AgentLoop, notificationId: string): Promise<void> {
  const batch = { notification_id: notificationId }
  const review = await o.memory.readMemoryReview(batch)
  if (review.code !== "OK") throw new Error(review.code)
  if (review.state !== "confirmed") return

  const noteIds = new Set(review.note_ids)
  const readNotes = new Set<string>()
  let readFailure: string | undefined
  const [prompt, entries, { markdown }] = await Promise.all([
    loadRoleTemplate("dreamer"), o.memory.listEntries(), o.memory.readGlobalMemory(),
  ])
  const current = entries.map(({ note_ids: _notes, sources, ...entry }) => entry.scope === "global"
    ? { ...entry, source_refs: sources.map(({ kind, id }) => ({ kind, id })) } : entry)
  const spec: AgentSpec = {
    role: "dreamer", sessionId: `dreamer-${notificationId}`, cwd: process.cwd(),
    prompt: `${prompt}\n\n本批只整理用户反复表现出的偏好和沟通习惯。一次性要求和临时观察留在本批会话。`,
    guidance: reviewGuidance,
    tools: [{
      name: "readReviewNote",
      description: "读取本批的一份笔记，以及这份笔记引用的原件。",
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
      ...batch, note_ids: review.note_ids, markdown, entries: current,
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
