// 独立上下文装配与动态注入引擎：环境简报、按槽位增量差分、回合信封与压缩自愈。
import { createHash } from "node:crypto"
import { join } from "node:path"
import type { AgentSpec } from "./ports.ts"
import { loadTurnGuidance } from "./prompts.ts"

export type ContextSlot = "env" | "template" | "skills" | "memory" | "custom"
export type ContextMap = Partial<Record<ContextSlot, string>>
export type SlotDigests = Partial<Record<ContextSlot, string>>

export const CONTEXT_SLOTS: readonly ContextSlot[] = ["env", "template", "skills", "memory", "custom"]

const SLOT_LABEL: Record<ContextSlot, string> = {
  env: "环境信息",
  template: "工单模板",
  skills: "本地技能索引",
  memory: "用户记忆",
  custom: "附加资料",
}

const digestOf = (text: string): string =>
  text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : ""

export function formatRouterEnv(input: { superdot: string }): string {
  return [
    "## 运行环境（Router 只读）",
    `- 数据根目录：${input.superdot}`,
  ].join("\n")
}

export function formatWorkerEnv(input: {
  ticketId: string
  sessionId: string
  superdot: string
  ticketPath: string
  workspace: string
}): string {
  return [
    "## 当前工单环境",
    `- 工单号：${input.ticketId}`,
    `- 会话 ID：${input.sessionId}`,
    `- 工单文件：${input.ticketPath}`,
    `- 工作区目录：${input.workspace}`,
    `- 产物目录：${join(input.workspace, "artifacts")}`,
    `- 数据根目录：${input.superdot}`,
  ].join("\n")
}

export const formatContextBlock = (slot: ContextSlot, text: string): string =>
  `<hnu-context slot="${slot}">\n${escapeProtocolTags(text)}\n</hnu-context>`

export const escapeProtocolTags = (text: string): string =>
  text.replace(/<(\/?hnu-(?:context|turn)\b)/gi, "&lt;$1")

export const formatClearedContextBlock = (slot: ContextSlot): string =>
  `<hnu-context slot="${slot}" state="cleared">先前注入的${SLOT_LABEL[slot]}已清空，不再适用。</hnu-context>`

export function formatTurnEnvelope(input: {
  kind: string
  guidance: string
  acceptedAt: string
  meta?: string[]
}): string {
  const meta = (input.meta ?? []).filter(Boolean)
  const body = meta.length ? `${meta.join("\n")}\n\n${input.guidance}` : input.guidance
  return `<hnu-turn kind="${input.kind}" accepted_at="${input.acceptedAt}">\n${body}\n</hnu-turn>`
}

export const formatFinishEnvelope = (guidance: string): string =>
  `<hnu-turn kind="finish">\n${guidance}\n</hnu-turn>`

export function desiredContextSlots(input: { context?: ContextMap; resources?: string }): ContextMap {
  if (input.context) {
    const slots: ContextMap = {}
    for (const slot of CONTEXT_SLOTS) {
      const value = input.context[slot]
      if (value) slots[slot] = value
    }
    return slots
  }
  return input.resources ? { custom: input.resources } : {}
}

export function planContextDelta(
  desired: ContextMap,
  retained: SlotDigests,
): { blocks: string[]; digests: SlotDigests } | undefined {
  const blocks: string[] = []
  const digests: SlotDigests = {}
  for (const slot of CONTEXT_SLOTS) {
    const next = desired[slot] ?? ""
    const nextDigest = digestOf(next)
    const prevDigest = retained[slot]
    if (!nextDigest) {
      if (prevDigest) {
        blocks.push(formatClearedContextBlock(slot))
        digests[slot] = ""
      }
      continue
    }
    if (prevDigest !== nextDigest) {
      blocks.push(formatContextBlock(slot, next))
      digests[slot] = nextDigest
    }
  }
  return blocks.length ? { blocks, digests } : undefined
}

export function contextUpdate(spec: AgentSpec, retained: SlotDigests) {
  const delta = planContextDelta(desiredContextSlots(spec), retained)
  if (delta) return { text: delta.blocks.join("\n\n"), digests: delta.digests }
}

export function turnInstruction(kind: string, guidance: string, meta?: string[]) {
  return { type: "text" as const, text: formatTurnEnvelope({ kind, guidance, acceptedAt: new Date().toISOString(), meta }) }
}

export function turnParts(spec: AgentSpec, text: string) {
  const content = [{ type: "text" as const, text: escapeProtocolTags(text) }]
  const guidance = spec.worker ? spec.prompt : spec.guidance
  if (guidance) content.push(turnInstruction(
    spec.worker ? "confirm-note" : spec.guidanceKind ?? "turn", guidance, spec.worker ? undefined : spec.guidanceMeta,
  ))
  return content
}

export async function finishGuidance(role: AgentSpec["role"]) {
  const [nativeGuidance, finish, delivered] = await Promise.all([
    role === "worker" ? loadTurnGuidance("native") : undefined,
    role === "router" ? loadTurnGuidance("route-finish") : role === "worker" ? loadTurnGuidance("worker-finish") : undefined,
    role === "worker" ? loadTurnGuidance("worker-delivered") : undefined,
  ])
  return {
    nativeGuidance,
    finish: finish && formatFinishEnvelope(finish),
    delivered: delivered && formatFinishEnvelope(delivered),
  }
}

export function toolCompletion(name: string, value: unknown, finish?: string, delivered?: string) {
  const accepted = value && typeof value === "object" && "code" in value
    && (value.code === "OK" || value.code === "REPLAYED")
  return {
    terminal: accepted && name === "publishConfirmedNote",
    guidance: !accepted || ("remaining" in value && Array.isArray(value.remaining) && value.remaining.length > 0) ? undefined
      : name === "publishResult" ? delivered
      : ["recordNotification", "createTicket", "attachToTicket", "extendReview"].includes(name) ? finish
      : undefined,
  }
}
