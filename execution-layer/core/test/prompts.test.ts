import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadPrompts, loadRoleTemplate, loadTurnGuidance } from "../src/prompts.ts"

test("加载角色模板，命名真实工具与节点", async () => {
  const p = await loadPrompts(await mkdtemp(join(tmpdir(), "hnu-")))
  assert.match(p.router, /Router.*归入/)
  assert.match(p.worker, /Worker.*交付/)
  assert.ok(!p.router.includes("## 用户记忆（MEMORY.md）"), "无 MEMORY.md 时不加记忆段")
})

test("有 MEMORY.md 时注入到两个角色", async () => {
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
})
