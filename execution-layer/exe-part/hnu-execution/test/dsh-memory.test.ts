import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { loadRolePrompt } from "../src/prompts.ts"

class InHistoryAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...await super.resolveModel(provider, model), systemPromptUpdate: "in-history" }
  }

  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text: "完成" }
    yield { type: "block-end", index: 0, block: { type: "text", text: "完成" } }
    yield { type: "finish", reason: { kind: "stop" } }
  }
}

test("DSH 恢复会话后，发送给模型的系统消息移除已清空的记忆", async t => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dsh-memory-"))
  const files = new Files(dot)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await mountAgentLoopTestHarness(ctx)
  const adapter = new InHistoryAdapter()
  ctx.llm.registerAdapter(["offline"], adapter)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  const memory = "清空后应消失的旧偏好"
  const roles = ["router", "worker"] as const
  const spec = async (role: typeof roles[number]) => ({
    sessionId: `${role}-memory`, role, cwd: dot, prompt: await loadRolePrompt(files, role),
    tools: [{ name: "fixture", description: "Fixture tool", parameters: {}, execute: async () => ({}) }],
  })
  const systems = () => adapter.requests.at(-1)?.messages.filter(message => message.role === "system")
  assert.equal((await files.saveUserMemory("", memory)).code, "OK")
  for (const role of roles) {
    const agent = await loop.create(await spec(role))
    await agent.send(`${role}-first`, "开始", "queue")
    assert.equal((await agent.idle()).text, "完成")
    await agent.dispose()
    assert.ok(JSON.stringify(systems()).includes(memory))
  }
  assert.equal((await files.saveUserMemory(memory, "")).code, "OK")
  for (const role of roles) {
    const agent = await loop.resume(await spec(role))
    await agent.send(`${role}-second`, "继续", "queue")
    assert.equal((await agent.idle()).text, "完成")
    const withoutMemory = systems()
    assert.ok(JSON.stringify(withoutMemory).includes(role === "router" ? "readCandidateTickets" : "appendTicketNote"))
    assert.ok(!JSON.stringify(withoutMemory).includes(memory), `${role} 的模型请求仍含旧记忆`)

    const updated = "新偏好"
    assert.equal((await files.saveUserMemory("", updated)).code, "OK")
    const live = await loop.resume(await spec(role))
    await live.send(`${role}-third`, "再次继续", "queue")
    assert.equal((await live.idle()).text, "完成")
    const withNewMemory = systems()
    assert.ok(JSON.stringify(withNewMemory).includes(updated))
    assert.ok(!JSON.stringify(withNewMemory).includes(memory))

    await live.send(`${role}-fourth`, "继续同一会话", "queue")
    assert.equal((await live.idle()).text, "完成")
    assert.deepEqual(systems(), withNewMemory)
    assert.equal((await files.saveUserMemory(updated, "")).code, "OK")
    await agent.dispose()
  }
  assert.equal(adapter.requests.length, 8)
})
