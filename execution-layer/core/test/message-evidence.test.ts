import { test } from "node:test"
import assert from "node:assert/strict"
import { MessageTools } from "../src/message-tools.ts"
import type { RawRecord } from "../src/types.ts"

const record = (id: string, sent_at: string, confirmed?: boolean): RawRecord => ({
  ref: { id }, type: "text", source: "qq", account_id: "receiver", conversation_id: "class",
  message_id: id, sender_id: "speaker", sent_at, reply_to_message_id: null, content: id,
  ...(confirmed === undefined ? {} : { sender_is_confirmed_user: confirmed }),
})

test("原件按绝对发送时刻排序，不丢时区、归属、稳定同序或缺失引用", async () => {
  const later = record("later", "2026-11-17T11:31:00Z", false)
  const sameB = record("same-b", "2026-11-17T11:30:00.123456+00:00", true)
  const sameA = record("same-a", "2026-11-17T19:30:00.123456+08:00", true)
  const earlier = record("earlier", "2026-11-17T19:30:00.123123+08:00")
  const tools = new MessageTools({
    readPackage: async () => ({ code: "REF_NOT_FOUND" }),
    readRawInBatch: async () => ({ code: "OK", records: [sameA, later, earlier, sameB], missing_refs: [{ id: "missing" }] }),
    download: async () => ({ code: "REF_NOT_FOUND" }),
  })
  assert.deepEqual(await tools.readRawInBatch({ raw_ids: ["later", "same-b", "missing", "same-a", "earlier", "same-b"] }), {
    code: "OK", records: [earlier, sameB, sameA, later], missing_refs: [{ id: "missing" }],
  })
})
