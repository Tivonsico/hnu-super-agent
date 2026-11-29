import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files } from "../src/files.ts"
import { Orchestrator } from "../src/orchestrator.ts"
import { MessageTools } from "../src/message-tools.ts"
import { FakeLoop, type Turn } from "./fake-loop.ts"

const monday = "2026-11-23T09:00:00+08:00"
const friday = "2026-11-27T10:00:00+08:00"
const supplement = { operation: "supplement", operation_id: "supplement-1", ticket_id: "A", text: "末页用待确认事项。" } as const
const offline = async () => ({ code: "STORE_UNAVAILABLE" } as const)

function start(files: Files, clock: () => string, worker: Turn[] = []) {
  return new Orchestrator({
    superdot: files.superdot, files, clock,
    loop: new FakeLoop({ worker }), prompts: { router: "", worker: "" },
    store: new MessageTools({ readPackage: offline, readRawInBatch: offline, download: offline }),
  })
}

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const dot = await mkdtemp(join(tmpdir(), "hnu-operation-"))
  t.after(() => rm(dot, { recursive: true, force: true }))
  const files = new Files(dot)
  assert.equal((await files.createTicketRecord({
    header: { ticket_id: "A", title: "汇报", description: { text: "课堂汇报" }, created_at: monday },
    first_node: { node_id: "A/1", kind: "requirement", text: "做课堂汇报。", created_at: monday,
      refs: [{ kind: "package", id: "p1" }, { kind: "session", id: "router-A", role: "router" }] },
  })).code, "OK")
  return files
}

test("宿主按 ID 回读原话及首次接收时间，投递中断、重启与重投均不改时间", async t => {
  const files = await fixture(t)
  const first = start(files, () => monday, [async () => { throw new Error("投递中断") }])
  assert.equal((await first.action(supplement)).code, "STORE_UNAVAILABLE")
  const evidence = { code: "OK", operation: supplement, first_received_at: monday }
  assert.deepEqual(await first.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)

  let original: unknown
  const restarted = start(new Files(files.superdot), () => friday, [async ({ binding }) => {
    const operationPath = join(binding.superdot, "operations", encodeURIComponent(binding.input.operation_id) + ".json")
    original = JSON.parse(await readFile(operationPath, "utf8"))
  }])
  assert.equal((await restarted.action(supplement)).code, "ACCEPTED")
  assert.deepEqual(original, supplement)
  assert.equal((await restarted.action(supplement)).code, "REPLAYED")
  assert.equal((await restarted.action({ ...supplement, text: "请改用总结。" })).code, "CONFLICT")
  assert.deepEqual(await restarted.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)
})

test("重启可补发尚未发布给 Worker 的原操作，不覆盖已持久保存的首次收件", async t => {
  const files = await fixture(t)
  class InterruptedFiles extends Files {
    override async putRecord(kind: string, id: string, value: object) {
      await super.putRecord(kind, id, value)
      throw new Error("宿主写盘后中断")
    }
  }
  const interrupted = start(new InterruptedFiles(files.superdot), () => monday)
  assert.equal((await interrupted.action(supplement)).code, "STORE_UNAVAILABLE")
  const restarted = start(new Files(files.superdot), () => friday)
  const evidence = { code: "OK", operation: supplement, first_received_at: monday }
  assert.deepEqual(await restarted.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)
  assert.equal((await restarted.action({ ...supplement, text: "改口。" })).code, "CONFLICT")
  assert.equal((await restarted.action(supplement)).code, "ACCEPTED")
  assert.deepEqual(await restarted.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)
})

test("旧原操作可读，重投不将未知接收时间改为现在", async t => {
  const files = await fixture(t)
  await files.saveOperation(supplement)
  const host = start(new Files(files.superdot), () => friday)
  const evidence = { code: "OK", operation: supplement, first_received_at: null }
  assert.deepEqual(await host.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)
  assert.equal((await host.action(supplement)).code, "ACCEPTED")
  assert.equal((await host.action(supplement)).code, "REPLAYED")
  assert.deepEqual(await host.readOperationEvidence({ operation_id: supplement.operation_id }), evidence)
  assert.deepEqual(await host.readOperationEvidence({ operation_id: "absent" }), { code: "REF_NOT_FOUND" })
  assert.deepEqual(await host.readOperationEvidence({ operation_id: " " }), { code: "INVALID_INPUT" })
})
