import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit"
import { LlmAdapter, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm"
import * as Jsonl from "@deepseek-ai/dsh-session-persistence-jsonl"
import * as ToolFs from "@deepseek-ai/dsh-tool-fs"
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

async function openLoop(t: TestContext, adapter: LlmAdapter) {
  const dot = await mkdtemp(join(tmpdir(), "hnu-dsh-memory-"))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dot, { recursive: true, force: true })
  })
  await ctx.plugin(Jsonl, { root: join(dot, "sessions"), compression: "none" })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ToolFs, {})
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(["offline"], adapter)
  const loop = new DshAgentLoop(ctx, { provider: "offline", model: "fixture" })
  return { dot, loop, files: new Files(dot) }
}

test("DSH 新建会话加载整理后的完整记忆，清空后恢复会话也不读旧文件", async t => {
  const adapter = new InHistoryAdapter()
  const { dot, loop, files } = await openLoop(t, adapter)
  const legacyPath = join(dot, "MEMORY.md")
  const legacy = "旧路径独有的偏好"
  const memory = "# 用户记忆\n\n" + "这是用户写入的完整正文。\n".repeat(1000) + "自定义要求保留尾部空格  \n"
  assert.ok(Buffer.byteLength(memory, "utf8") > 15 * 1024)
  await writeFile(legacyPath, legacy)
  assert.equal((await files.saveUserMemory(legacy, memory)).code, "OK")
  const preference = "末页用待确认事项。"
  const defense = "末页用致谢。"
  const evidence = { note_id: "note-closing", kind: "operation" as const, id: "op-closing" }
  const defenseEvidence = { note_id: "note-defense", kind: "operation" as const, id: "op-defense" }
  const rule = { scope: "global" as const, entry_id: "closing" }
  assert.deepEqual(await new MemoryEntries(files).applyReview("review-closing", [{
    ...rule, expected_text: null, text: preference,
    note_ids: [evidence.note_id], evidence: [evidence],
    sources: [{ ...evidence, text: "以后汇报末页都用待确认事项。", occurred_at: "2026-11-28T09:00:00+08:00" }],
  }, {
    scope: "global", entry_id: "defense-closing", expected_text: null, text: defense,
    exception: { applies_when: "毕业答辩", rule },
    note_ids: [defenseEvidence.note_id], evidence: [defenseEvidence],
    sources: [{ ...defenseEvidence, text: "只有毕业答辩的末页用致谢。", occurred_at: "2026-11-29T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 2 })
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
    if (role === "worker") {
      assert.ok(systemIncludes(`exception={"applies_when":"毕业答辩","rule":"global:closing"} -->\n- ${defense}`))
      assert.ok(systemIncludes("场景明确匹配时"))
      assert.ok(systemIncludes("场景不匹配或无法确认时，采用适用于本单的一般规则"))
    }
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

test("新 Worker 读取能力现行规则，撤回例外后回到最新的一般规则", async t => {
  class AbilityReader extends InHistoryAdapter {
    async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (request.messages.some(message => message.role === "tool")) {
        yield* super.stream(request)
        return
      }
      this.requests.push(request)
      const system = request.messages.filter(message => message.role === "system")
        .flatMap(message => message.content).map(part => part.type === "text" ? part.text : "").join("\n")
      const base = /以 `([^`]+)` 为基准/.exec(system)
      const link = /\]\((abilities\/slides\.md)\)/.exec(system)
      assert.ok(base && link)
      const id = ToolCallId("read-slides")
      const name = "read"
      const args = JSON.stringify({ file_path: join(base[1], link[1]) })
      yield { type: "block-start", index: 0, blockType: "tool-call" }
      yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: args }
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: args } }
      yield { type: "finish", reason: { kind: "tool-calls" } }
    }
  }
  const adapter = new AbilityReader()
  const { dot, loop, files } = await openLoop(t, adapter)
  const rule = { scope: "ability" as const, ability_id: "slides", entry_id: "closing" }
  const closing = { note_id: "note-closing", kind: "operation" as const, id: "op-closing" }
  const defense = { note_id: "note-defense", kind: "operation" as const, id: "op-defense" }
  const memory = new MemoryEntries(files)
  assert.deepEqual(await memory.applyReview("review-slides", [{
    ...rule, ability_title: "课堂汇报", expected_text: null, text: "末页用待确认事项",
    note_ids: [closing.note_id], evidence: [closing],
    sources: [{ ...closing, text: "以后课堂汇报 PPT 的末页用待确认事项。", occurred_at: "2026-11-28T09:00:00+08:00" }],
  }, {
    ...rule, entry_id: "defense-closing", expected_text: null, text: "末页用致谢",
    note_ids: [defense.note_id], evidence: [defense],
    exception: { applies_when: "毕业答辩", rule },
    sources: [{ ...defense, text: "只有毕业答辩的 PPT 末页用致谢。", occurred_at: "2026-11-29T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 2 })

  const readAsWorker = async (sessionId: string, task: string) => {
    const agent = await loop.create({ sessionId, role: "worker", cwd: dot, prompt: await loadRolePrompt(files, "worker"), tools: [] })
    try {
      await agent.send(sessionId, task, "queue")
      assert.deepEqual(await agent.idle(), { ok: true, text: "完成" })
    } finally { await agent.dispose() }
    const request = adapter.requests.at(-1)
    assert.ok(request)
    assert.ok(request.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(task)))
    return request.messages.filter(message => message.role === "tool").flatMap(message => message.content)
      .map(part => part.type === "text" ? part.text : "").join("\n")
  }
  const defenseTask = "做一份毕业答辩 PPT"
  for (const [sessionId, task] of [["worker-classroom", "做一份课堂汇报 PPT"], ["worker-defense", defenseTask]]) {
    const result = await readAsWorker(sessionId, task)
    assert.match(result, /memory-entry:closing[\s\S]*末页用待确认事项/)
    assert.match(result, /memory-entry:defense-closing[\s\S]*毕业答辩[\s\S]*ability:slides:closing[\s\S]*末页用致谢/)
    assert.match(result, /\[note-closing\]\(\.\.\/notes\/note-closing\.json\)/)
    assert.match(result, /\[note-defense\]\(\.\.\/notes\/note-defense\.json\)/)
  }

  const withdrawal = { note_id: "note-withdrawal", kind: "operation" as const, id: "op-withdrawal" }
  const change = { note_id: "note-next", kind: "operation" as const, id: "op-next" }
  assert.deepEqual(await memory.applyReview("review-withdrawal", [
    {
      ...rule, entry_id: "defense-closing", action: "deactivate", expected_text: "末页用致谢",
      note_ids: [withdrawal.note_id], evidence: [withdrawal],
      sources: [{ ...withdrawal, text: "以后毕业答辩也按一般规则。", occurred_at: "2026-11-30T09:00:00+08:00" }],
    },
    {
      ...rule, expected_text: "末页用待确认事项", text: "末页用下一步",
      note_ids: [change.note_id], evidence: [change],
      sources: [{ ...change, text: "以后汇报的一般规则改为末页用下一步。", occurred_at: "2026-11-30T10:00:00+08:00" }],
    },
  ]), { code: "OK", changed_entries: 2 })
  const withdrawn = await readAsWorker("worker-withdrawn", defenseTask)
  assert.match(withdrawn, /memory-entry:closing[\s\S]*末页用下一步/)
  assert.doesNotMatch(withdrawn, /末页用待确认事项|末页用致谢|applies_when|note-defense/)

  const restoration = { note_id: "note-restoration", kind: "operation" as const, id: "op-restoration" }
  assert.deepEqual(await memory.applyReview("review-restoration", [{
    ...rule, entry_id: "defense-closing", action: "reactivate", expected_text: "末页用致谢",
    note_ids: [restoration.note_id], evidence: [restoration],
    sources: [{ ...restoration, text: "毕业答辩末页恢复用致谢。", occurred_at: "2026-12-01T09:00:00+08:00" }],
  }]), { code: "OK", changed_entries: 1 })
  const restored = await readAsWorker("worker-restored", defenseTask)
  assert.match(restored, /memory-entry:closing[\s\S]*末页用下一步/)
  assert.match(restored, /memory-entry:defense-closing[\s\S]*毕业答辩[\s\S]*ability:slides:closing[\s\S]*末页用致谢/)
  assert.equal(adapter.requests.length, 8)
})
