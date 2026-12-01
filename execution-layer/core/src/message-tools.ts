// 消息层读取工具：readPackage、readRawInBatch、askDownloadFile。
// 批读按发送时刻升序，同时刻保持输入首次出现顺序，缺项单列。
import type { MessageStore } from "./ports.ts"
import type { RawBatch, RawRecord, Ref, StoreError } from "./types.ts"

const nonEmpty = (s: unknown): s is string => typeof s === "string" && /\S/.test(s)

// 消息层可返回微秒，Date.parse 只保留毫秒。
const secondFraction = (stamp: string): number => Number(stamp.match(/\.\d+/)?.[0] ?? 0)
export const compareTimestamps = (a: string, b: string): number =>
  Date.parse(a) - Date.parse(b) || secondFraction(a) - secondFraction(b)

export function orderBatch(records: RawRecord[], order: string[]): RawBatch {
  const seen = new Map<string, RawRecord>()
  for (const r of records) if (!seen.has(r.ref.id)) seen.set(r.ref.id, r)
  const found: RawRecord[] = []
  const missing: Ref[] = []
  const first = [...new Set(order)]
  for (const id of first) { const r = seen.get(id); if (r) found.push(r); else missing.push({ id }) }
  found.sort((a, b) => compareTimestamps(a.sent_at, b.sent_at))
  return { code: "OK", records: found, missing_refs: missing }
}

function confirmedFrontend(batch: RawBatch): RawBatch {
  return { ...batch, records: batch.records.map(record =>
    record.sender_is_confirmed_user === undefined && record.source === "frontend" &&
      record.account_id === "local" && record.conversation_id === "global-input" && record.sender_id === "user"
      ? { ...record, sender_is_confirmed_user: true } : record) }
}

export class MessageTools {
  private store: MessageStore
  constructor(store: MessageStore) { this.store = store }

  async readPackage(args: { package_id: string }): Promise<RawBatch | StoreError<"INVALID_INPUT" | "REF_NOT_FOUND" | "STORE_UNAVAILABLE">> {
    if (!nonEmpty(args.package_id)) return { code: "INVALID_INPUT" }
    const res = await this.store.readPackage(args.package_id)
    return res.code === "OK" ? confirmedFrontend(res) : res
  }

  async readRawInBatch(args: { raw_ids: string[] }): Promise<RawBatch | StoreError<"INVALID_INPUT" | "STORE_UNAVAILABLE">> {
    if (!Array.isArray(args.raw_ids) || !args.raw_ids.every(nonEmpty)) return { code: "INVALID_INPUT" }
    if (args.raw_ids.length === 0) return { code: "OK", records: [], missing_refs: [] }
    const res = await this.store.readRawInBatch(args.raw_ids)
    return res.code === "OK" ? orderBatch(confirmedFrontend(res).records, args.raw_ids) : res
  }

  // Worker/宿主下载：授权核验由上层（宿主）完成，这里仅转调消息层并归一化错误。
  async askDownloadFile(args: { raw_id: string }): Promise<string | StoreError<"INVALID_INPUT" | "AUTHORIZATION_REQUIRED" | "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE">> {
    if (!nonEmpty(args.raw_id)) return { code: "INVALID_INPUT" }
    return this.store.download(args.raw_id)
  }
}
