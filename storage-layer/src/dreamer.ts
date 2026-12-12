import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { Orchestrator } from "../../execution-layer/core/src/orchestrator.ts"
import type { AgentLoop, AgentSpec } from "../../execution-layer/core/src/ports.ts"
import { DreamerFailure, type ReviewFailureCode } from "./memory-review.ts"
import type { NoteWithEvidence } from "./note-evidence.ts"

const promptPath = new URL("./dreamer-prompt.md", import.meta.url)
let cachedPrompt: Promise<string> | undefined

function loadDreamerPrompt(): Promise<string> {
  return cachedPrompt ??= readFile(promptPath, "utf8").then(text => text.trim())
}

const reviewGuidance = `markdown 是本轮开始时完整的顶层 MEMORY.md（含全局偏好与能力索引行），entries 提供全部全局与能力条目的标识、纯正文 text 和状态。
先用 readReviewNote 逐份读取 note_ids 中的所有笔记。工具返回的 confirmed_user_messages 和 user_operations 为可引用证据，other_context_messages 仅作背景参考、严禁作为偏好或写入 evidence。
更新已有条目时，expected_text 必须逐字等于 entries[].text（不含列表符号、能力标题或场景前缀）。
若输入包含 previous_failure，先核对失败原因和最新快照再修正提案。
完成全部工具调用后，只输出一个以 { 开头、以 } 结尾的纯 JSON 对象 {"edits":[...]}，不加说明文字与代码围栏；无需改动时输出 {"edits":[]}。`

function formatReviewNoteForDreamer(result: NoteWithEvidence) {
  const confirmed_user_messages = []
  const other_context_messages = []
  for (const raw of result.records) {
    if (raw.type === "text" && raw.sender_is_confirmed_user === true && raw.content.trim()) {
      confirmed_user_messages.push({
        id: raw.ref.id,
        sent_at: raw.sent_at,
        sender_id: raw.sender_id,
        content: raw.content,
      })
    } else {
      other_context_messages.push({
        id: raw.ref.id,
        type: raw.type,
        sent_at: raw.sent_at,
        sender_id: raw.sender_id,
        sender_is_confirmed_user: raw.sender_is_confirmed_user === true,
        content: raw.content,
      })
    }
  }
  const user_operations = result.operations.flatMap(({ operation, first_received_at }) => {
    if (typeof operation.operation_id !== "string" ||
        (operation.operation !== "supplement" && operation.operation !== "feedback") ||
        typeof operation.text !== "string" || !operation.text.trim()) return []
    return [{
      id: operation.operation_id,
      operation: operation.operation,
      occurred_at: first_received_at,
      text: operation.text,
    }]
  })
  return {
    code: "OK" as const,
    note: result.note,
    confirmed_user_messages,
    user_operations,
    other_context_messages,
    missing_refs: result.missing_refs,
  }
}

export async function runDreamer(o: Orchestrator, loop: AgentLoop, notificationId: string): Promise<void> {
  const batch = { notification_id: notificationId }
  const review = await o.memory.readMemoryReview(batch)
  if (review.code !== "OK") {
    throw new DreamerFailure(
      review.code === "STORE_UNAVAILABLE" ? "STORE_UNAVAILABLE" : "INVALID_INPUT",
      review.code === "STORE_UNAVAILABLE" ? "transient" : "deterministic",
      `读取整理批次 ${notificationId} 失败：${review.code}`,
    )
  }
  if (review.state !== "confirmed") return

  const noteIds = new Set(review.note_ids)
  const readNotes = new Set<string>()
  let readFailure: string | undefined
  const [prompt, snapshot] = await Promise.all([
    loadDreamerPrompt(),
    o.memory.readReviewSnapshot(),
  ])
  const { markdown, entries } = snapshot
  const current = entries.map(({ note_ids: _notes, sources, ...entry }) => entry.scope === "global"
    ? { ...entry, source_refs: sources.map(({ kind, id }) => ({ kind, id })) } : entry)
  const attempt = "attempt" in review && typeof review.attempt === "number" ? review.attempt : 0
  const sessionId = attempt > 0 ? `dreamer-${notificationId}-r${attempt}` : `dreamer-${notificationId}`
  const previousFailure = "failure_reason" in review && review.failure_reason
    ? { code: "last_failure" in review ? review.last_failure : undefined, reason: review.failure_reason }
    : undefined

  const spec: AgentSpec = {
    role: "dreamer", sessionId, cwd: process.cwd(),
    prompt,
    guidance: reviewGuidance,
    tools: [{
      name: "readReviewNote",
      description: "读取本批的一份笔记及其核实后的本人发言、用户操作与其他上下文消息。",
      parameters: { type: "object", properties: { note_id: { type: "string" } }, required: ["note_id"], additionalProperties: false },
      async execute(args) {
        if (!args || typeof args !== "object" || !("note_id" in args) || typeof args.note_id !== "string")
          return { code: "INVALID_INPUT" }
        if (!noteIds.has(args.note_id)) return { code: "REF_NOT_FOUND" }
        const result = await o.memory.readReviewNote({ ...batch, note_id: args.note_id })
        if (result.code === "OK") {
          readNotes.add(args.note_id)
          return formatReviewNoteForDreamer(result)
        }
        readFailure ??= result.code
        return result
      },
    }],
  }
  const agent = await (await loop.exists(spec.sessionId) ? loop.resume(spec) : loop.create(spec))
  let edits: unknown[]
  try {
    await agent.send(randomUUID(), JSON.stringify({
      ...batch,
      note_ids: review.note_ids,
      markdown,
      entries: current,
      ...(previousFailure ? { previous_failure: previousFailure } : {}),
    }), "queue")
    const turn = await agent.idle()
    if (readFailure) {
      throw new DreamerFailure(
        readFailure === "STORE_UNAVAILABLE" ? "STORE_UNAVAILABLE" : "INVALID_INPUT",
        readFailure === "STORE_UNAVAILABLE" ? "transient" : "deterministic",
        `读取笔记原件失败：${readFailure}`,
      )
    }
    if (!turn.ok) {
      throw new DreamerFailure("MODEL_ERROR", "transient", turn.error?.message || "Dreamer 整理未完成")
    }
    if (readNotes.size !== noteIds.size) {
      const missing = [...noteIds].filter(id => !readNotes.has(id))
      throw new DreamerFailure("INCOMPLETE_REVIEW", "deterministic", `Dreamer 未审阅全部笔记，缺少：${missing.join("、")}`)
    }
    edits = parseEdits(turn.text)
  } finally { await agent.dispose() }

  const result = await o.memory.finishMemoryReview({ ...batch, edits })
  if (result.code !== "OK" && result.code !== "REPLAYED") {
    const detail = o.memory.consumeRejection(notificationId)
    const code: ReviewFailureCode = detail?.code ?? (result.code as ReviewFailureCode)
    const reason = detail?.reason ?? result.code
    const message = reason.includes(code) ? reason : `${code}: ${reason}`
    const kind = code === "MEMORY_TOO_LARGE" ? "terminal"
      : code === "STORE_UNAVAILABLE" ? "transient" : "deterministic"
    throw new DreamerFailure(code, kind, message)
  }
}

function parseEdits(text: string): unknown[] {
  let result: unknown
  try { result = JSON.parse(text) }
  catch { throw new DreamerFailure("INVALID_JSON", "deterministic", "Dreamer 未返回有效的 JSON 提案（必须仅输出纯 JSON 对象，不要包含说明文字或代码围栏）") }
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    throw new DreamerFailure("INVALID_JSON", "deterministic", "Dreamer 提案缺少 edits 数组（顶层必须为 {\"edits\":[...]}）")
  return result.edits
}
