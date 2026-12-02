import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  desiredContextSlots, formatRouterEnv, formatTurnEnvelope, formatWorkerEnv, planContextDelta,
} from "../src/context.ts"
import { loadPrompts, loadRoleTemplate, loadSharedPrompt, loadTurnGuidance } from "../src/prompts.ts"

test("独立上下文引擎与分层提示词目录协同工作", async () => {
  const shared = await loadSharedPrompt()
  assert.match(shared, /远程团队/)
  assert.match(shared, /<hnu-context slot=/)
  assert.match(shared, /<hnu-turn kind=/)
  const routerEnv = formatRouterEnv({ superdot: "/tmp/s", newTicketId: "T1" })
  const workerEnv = formatWorkerEnv({ ticketId: "T1", sessionId: "worker-T1", superdot: "/tmp/s", ticketPath: "/tmp/s/tickets/T1.jsonl", workspace: "/tmp/work/T1" })
  assert.match(routerEnv, /拟建工单号：T1/)
  assert.match(workerEnv, /产物目录：\/tmp\/work\/T1\/artifacts/)
  assert.ok(!workerEnv.includes("note_id"))

  const first = planContextDelta(desiredContextSlots({ context: { env: workerEnv, memory: "M1" } }), {})
  assert.ok(first && first.blocks.length === 2 && first.digests.env && first.digests.memory)
  assert.equal(planContextDelta(desiredContextSlots({ context: { env: workerEnv, memory: "M1" } }), first.digests), undefined)
  const cleared = planContextDelta(desiredContextSlots({ context: { env: workerEnv } }), first.digests)
  assert.ok(cleared && cleared.blocks.length === 1 && cleared.blocks[0].includes('slot="memory" state="cleared"') && cleared.digests.memory === "")

  const envMsg = formatTurnEnvelope({ kind: "feedback", guidance: "按反馈改写", acceptedAt: "2026-12-02T10:00:00Z", meta: ["原操作文件：/tmp/op.json"] })
  assert.match(envMsg, /^<hnu-turn kind="feedback" accepted_at="2026-12-02T10:00:00Z">\n原操作文件：\/tmp\/op\.json\n\n按反馈改写\n<\/hnu-turn>$/)
})

test("加载角色模板，命名真实工具与节点", async () => {
  const p = await loadPrompts(await mkdtemp(join(tmpdir(), "hnu-")))
  assert.match(p.router, /Router.*归入/)
  assert.match(p.worker, /Worker.*交付/)
  assert.ok(!p.router.includes("## 用户记忆（MEMORY.md）"), "无 MEMORY.md 时不加记忆段")
})

test("有 MEMORY.md 时注入到两个角色且按槽位拆分", async () => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-"))
  await writeFile(join(dot, "MEMORY.md"), "用户偏好：回复简短。")
  const p = await loadPrompts(dot)
  assert.match(p.router, /回复简短/)
  assert.match(p.worker, /回复简短/)
})

test("正式记忆文件为空时不注入旧文件", async () => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-"))
  const templates = await loadPrompts(dot)
  await writeFile(join(dot, "MEMORY.md"), "旧偏好")
  await mkdir(join(dot, "memory"))
  await writeFile(join(dot, "memory", "MEMORY.md"), "")
  assert.deepEqual(await loadPrompts(dot), templates)
})

test("各输入按需取说明，Note 使用单独模板", async () => {
  const dot = await mkdtemp(join(tmpdir(), "hnu-"))
  const [feedback, recovery, review, native] = await Promise.all(
    (["feedback", "recover", "route-review", "native"] as const).map(loadTurnGuidance))
  assert.match(feedback, /指向的成果/)
  assert.match(recovery, /工作区材料/)
  assert.doesNotMatch(feedback, /工作区材料|publishConfirmedNote/)
  assert.match(review, /这次的回答/)
  assert.match(native, /直接发来的内容/)
  assert.doesNotMatch((await loadPrompts(dot)).worker, /publishConfirmedNote|反馈指向的成果/)
  const note = await loadRoleTemplate("note")
  assert.match(note, /Dreamer/)
  assert.match(note, /user_words/)
  for (const kind of ["route", "route-review", "route-finish", "package", "attach", "supplement", "feedback",
    "resume", "recover", "merge", "download", "notification", "native", "worker-finish", "dreamer-review"] as const) {
    assert.ok((await loadTurnGuidance(kind)).length > 0, `turn guidance ${kind} should be non-empty`)
  }
})
