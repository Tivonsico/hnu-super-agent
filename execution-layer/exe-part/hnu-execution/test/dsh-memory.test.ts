import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import { DshAgentLoop } from "../src/dsh/loop.ts"
import { Files } from "../src/files.ts"
import { MemoryEntries } from "../src/memory-entries.ts"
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

test("DSH 新建会话加载整理后的完整记忆，清空后恢复会话也不读旧文件", async t => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dsh-memory-"))
  const files = new Files(dot)
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dot, { recursive: true, force: true })
  })
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await mountAgentLoopTestHarness(ctx)
  const adapter = new InHistoryAdapter()
  ctx.llm.registerAdapter(["offline"], adapter)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  const legacyPath = join(dot, "MEMORY.md")
  const legacy = "旧路径独有的偏好"
  const memory = "# 用户记忆\n\n" + "这是用户写入的完整正文。\n".repeat(1000) + "自定义要求保留尾部空格  \n"
  assert.ok(Buffer.byteLength(memory, "utf8") > 15 * 1024)
  await writeFile(legacyPath, legacy)
  assert.equal((await files.saveUserMemory(legacy, memory)).code, "OK")
  const preference = "结论后注明数据日期。"
  const evidence = { note_id: "note-date", kind: "operation" as const, id: "op-date" }
  assert.deepEqual(await new MemoryEntries(files).applyReview("review-date", [{
    scope: "global", entry_id: "report-date", expected_text: null, text: preference,
    note_ids: [evidence.note_id], evidence: [evidence],
    sources: [{ ...evidence, text: "以后都请在结论后注明数据日期。", occurred_at: "2026-11-28T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 1 })
  const published = (await files.readUserMemory()).markdown
  const roles = ["router", "worker"] as const
  const spec = async (role: typeof roles[number]) => ({
    sessionId: `${role}-memory`, role, cwd: dot, prompt: await loadRolePrompt(files, role),
    tools: [{ name: "fixture", description: "Fixture tool", parameters: {}, execute: async () => ({}) }],
  })
  const systems = () => adapter.requests.at(-1)?.messages.filter(message => message.role === "system")
  const systemIncludes = (text: string) => systems()?.some(message =>
    message.content.some(part => part.type === "text" && part.text.includes(text)))
  for (const role of roles) {
    const agent = await loop.create(await spec(role))
    await agent.send(`${role}-first`, "开始", "queue")
    assert.equal((await agent.idle()).text, "完成")
    await agent.dispose()
    assert.ok(systemIncludes(memory), `${role} 的模型请求未加载用户全文`)
    assert.ok(systemIncludes(preference), `${role} 的模型请求未加载新整理的偏好`)
    assert.ok(!systemIncludes(legacy), `${role} 的模型请求读入旧路径的正文`)
  }
  assert.equal((await files.saveUserMemory(published, "")).code, "OK")
  assert.equal(await readFile(legacyPath, "utf8"), legacy)
  for (const role of roles) {
    const agent = await loop.resume(await spec(role))
    await agent.send(`${role}-second`, "继续", "queue")
    assert.equal((await agent.idle()).text, "完成")
    assert.ok(systemIncludes(role === "router" ? "readCandidateTickets" : "appendTicketNote"))
    assert.ok(!systemIncludes("## 用户记忆（MEMORY.md）"), `${role} 的模型请求仍含记忆段`)
    assert.ok(!systemIncludes(preference), `${role} 的模型请求仍含已清空的偏好`)
    assert.ok(!systemIncludes(legacy), `${role} 的模型请求回退到旧路径`)

    const updated = "新偏好"
    assert.equal((await files.saveUserMemory("", updated)).code, "OK")
    const live = await loop.resume(await spec(role))
    await live.send(`${role}-third`, "再次继续", "queue")
    assert.equal((await live.idle()).text, "完成")
    const withNewMemory = systems()
    assert.ok(systemIncludes(updated))
    assert.ok(!systemIncludes("自定义要求保留尾部空格"))
    assert.ok(!systemIncludes(preference))
    assert.ok(!systemIncludes(legacy))

    await live.send(`${role}-fourth`, "继续同一会话", "queue")
    assert.equal((await live.idle()).text, "完成")
    assert.deepEqual(systems(), withNewMemory)
    assert.equal((await files.saveUserMemory(updated, "")).code, "OK")
    await agent.dispose()
  }
  assert.equal(adapter.requests.length, 8)
})
