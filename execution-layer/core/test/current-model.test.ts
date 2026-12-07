import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@deepseek-ai/cordis"
import { currentModel } from "../src/dsh/current-model.ts"
import { DshAgentLoop } from "../src/dsh/loop.ts"

test("Router and Worker share the selected model and see a later save without a host restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "model-choice-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, ".env")
  const keys = new Map<string, string>()
  const profiles: Record<string, { apiKeyEnv: string; baseURL: string }> = {}
  const context = {
    credentials: { set: (ref: string, key: string) => keys.set(ref, key) },
    settings: { update: (_ns: string, patch: { providers: typeof profiles }) => Object.assign(profiles, patch.providers) },
  }
  const select = currentModel(context as unknown as Context, file, {})
  const save = (model: string, key: string) => writeFile(file,
    `NOTICEHUB_LLM=1\nNOTICEHUB_LLM_ENDPOINT=https://example.test/v1/chat/completions\nNOTICEHUB_LLM_MODEL=${model}\nNOTICEHUB_LLM_API_KEY=${key}\n`)
  await save("first", "one")
  const [router, worker] = await Promise.all([select(), select()])
  assert.deepEqual(router, worker)
  await save("second", " t\tw o ")
  const next = await select()
  assert.equal(next.model, "second")
  assert.equal(profiles[next.provider!].baseURL, "https://example.test/v1")
  assert.equal(keys.get(profiles[next.provider!].apiKeyEnv), "two")
  assert.equal(keys.get(profiles[router.provider!].apiKeyEnv), "one")
  await save("second", "无效 Key")
  await assert.rejects(select(), /API Key 格式/)
  assert.equal(keys.get(profiles[next.provider!].apiKeyEnv), "two")

  await writeFile(file, '\uFEFF QQ_DIGEST_LLM_ENDPOINT = "https://example.test/v1"\n'
    + 'QQ_DIGEST_LLM_MODEL=legacy\nQQ_DIGEST_LLM_API_KEY="test-key"\n')
  const legacy = await select()
  assert.equal(legacy.model, "legacy")
  assert.equal(keys.get(profiles[legacy.provider!].apiKeyEnv), "test-key")
  await writeFile(file, "NOTICEHUB_LLM=0\n")
  await assert.rejects(select(), /停用/)
})

test("a resumed Router reads the current model before sending a retry", async () => {
  const calls: unknown[] = []
  const previous = { provider: "old", model: "model" }
  const active = {
    id: "router-retry", ctx: {}, inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => previous, select: (selection: unknown) => calls.push(selection) },
    followup: () => calls.push("sent"),
  }
  const ctx = {
    agents: { get: () => active },
    sessionPersistence: {
      flush: async () => {},
      open: async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }),
    },
  }
  const current = { provider: "new", model: "new-model" }
  const loop = new DshAgentLoop(ctx as unknown as Context, async () => current)
  const agent = await loop.resume({ sessionId: active.id, role: "router", cwd: "/tmp", prompt: "", tools: [] })
  await agent.send("retry", "等待处理", "queue")
  assert.deepEqual(calls, [current, "sent"])
})
