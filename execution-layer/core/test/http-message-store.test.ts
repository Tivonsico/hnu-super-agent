import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { HttpMessageStore } from "../src/http-message-store.ts"

test("消息层 HTTP 读取消息包、批读原文和授权下载", async t => {
  const calls: unknown[] = []
  const batch = { code: "OK", records: [], missing_refs: [{ id: "raw-1" }] }
  const original = { ref: { id: "raw-2" }, sent_at: "2026-11-27T08:01:00+08:00",
    type: "text", source: "qq", account_id: "1", conversation_id: "2", message_id: "3",
    sender_id: "4", reply_to_message_id: null, content: "交实验报告" }
  const partial = { ...batch, records: [original], degraded_refs: [original.ref] }
  const packageBatch = { ...partial, records: [{ ...original, package_role: "trigger" }], context_package_refs: ["previous-package"] }
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk.toString()
    calls.push([req.method, req.url, req.headers["x-token"], req.headers.authorization, body && JSON.parse(body)])
    res.setHeader("Content-Type", "application/json")
    if (req.url === "/api/packages/missing") {
      res.statusCode = 404
      res.end(JSON.stringify({ code: "REF_NOT_FOUND" }))
    } else if (req.url === "/api/packages/invalid") {
      res.end(JSON.stringify({ ...batch, degraded_refs: [{ id: 1 }] }))
    } else if (req.url === "/api/raw/batch") {
      res.end(JSON.stringify(partial))
    } else if (req.url?.startsWith("/api/packages/") && req.url !== "/api/packages/legacy") {
      res.end(JSON.stringify(packageBatch))
    } else {
      res.end(JSON.stringify(req.url === "/api/raw/download" ? { code: "OK", file_path: "/tmp/file" } : batch))
    }
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  const root = await mkdtemp(join(tmpdir(), "hnu-message-token-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tokenFile = join(root, "web-token")
  await writeFile(tokenFile, " fixture\r\n")
  const store = new HttpMessageStore(origin, "test-token", "", tokenFile)
  assert.deepEqual(await store.readPackage("中文包"), packageBatch)
  assert.deepEqual(await store.readPackage("legacy"), batch)
  assert.deepEqual(await store.readPackage("invalid"), { code: "STORE_UNAVAILABLE" })
  assert.deepEqual(await store.readRawInBatch(["raw-1", "raw-2"]), partial)
  assert.equal(await store.download("raw-1"), "/tmp/file")
  assert.equal(await store.download("cached", false), "/tmp/file")
  assert.deepEqual(await store.readPackage("missing"), { code: "REF_NOT_FOUND" })
  const cachedOnly = new HttpMessageStore(origin)
  assert.equal(await cachedOnly.download("cached"), "/tmp/file")
  assert.deepEqual(calls, [
    ["GET", "/api/packages/" + encodeURIComponent("中文包"), "fixture", undefined, ""],
    ["GET", "/api/packages/legacy", "fixture", undefined, ""],
    ["GET", "/api/packages/invalid", "fixture", undefined, ""],
    ["POST", "/api/raw/batch", "fixture", undefined, { raw_ids: ["raw-1", "raw-2"] }],
    ["POST", "/api/raw/download", "fixture", "Bearer test-token", { raw_id: "raw-1", authorized: true }],
    ["POST", "/api/raw/download", "fixture", "Bearer test-token", { raw_id: "cached", authorized: false }],
    ["GET", "/api/packages/missing", "fixture", undefined, ""],
    ["POST", "/api/raw/download", undefined, undefined, { raw_id: "cached", authorized: false }],
  ])
})
