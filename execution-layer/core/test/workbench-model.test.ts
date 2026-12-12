import { test } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { bootMockDsh, textReply } from "./trace.ts"
import type { Agent } from "../src/ports.ts"
import { HttpMessageStore } from "../src/http-message-store.ts"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { workbenchModel } from "../src/dsh/workbench-model.ts"

test("独立 DSH 逐次读取工作台模型，停用或读取失败不建会话，恢复沿用原模型", async t => {
  const calls: string[] = []
  const { ctx, root, superdot, dispose } = await bootMockDsh(async function* ({ provider, model }) {
    calls.push(`${provider}/${model}`)
    yield* textReply("完成")
  })
  t.after(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
  const origin = "https://workbench.test"
  const llm = { enabled: true, active: true, provider: "deepseek", model: "A" }
  const meta = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, origin + "/api/meta")
    assert.equal(options.redirect, "error")
    assert.equal(new Headers(options.headers).get("X-Token"), "web-test")
    return Response.json({ llm })
  })
  const store = new HttpMessageStore(origin, "", "web-test")
  const loop = new DshAgentLoop(ctx, () => workbenchModel(ctx, store))
  const spec = { sessionId: "r-first", cwd: superdot, role: "router" as const, prompt: "测试", tools: [] }
  async function run(agent: Agent, id: string) {
    try {
      await agent.send(id, "测试", "queue")
      assert.equal((await agent.idle()).ok, true)
    } finally { await agent.dispose() }
  }
  await run(await loop.create(spec), "one")
  llm.provider = "mock"
  llm.model = "B"
  llm.active = false // 独立主机持有凭证，工作台不持有。
  await run(await loop.create({ ...spec, sessionId: "r-second" }), "two")
  await run(await loop.resume(spec), "again")
  llm.enabled = false
  const blocked = { ...spec, sessionId: "r-blocked" }
  await assert.rejects(loop.create(blocked), /停用/)
  meta.mock.mockImplementationOnce(async () => new Response(null, { status: 403 }))
  await assert.rejects(loop.create(blocked), /工作台/)
  assert.equal(await loop.exists(blocked.sessionId), false)
  assert.equal(meta.mock.callCount(), 4)
  assert.deepEqual(calls, ["deepseek-official/A", "mock/B", "deepseek-official/A"])
})
