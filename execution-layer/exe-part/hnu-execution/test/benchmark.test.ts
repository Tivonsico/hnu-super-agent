// node:test 桥接入口：保持 npm test 一键跑完全部 36 条离线静态 Benchmark 用例。
import { test } from "node:test"
import assert from "node:assert/strict"
import { loadDataset, runCase } from "./runner.ts"

const dataset = loadDataset()

for (const c of dataset.cases) {
  test(`[${c.id}] (${c.module}/${c.focus}) ${c.title}`, async () => {
    const r = await runCase(c, "offline")
    if (r.error) assert.fail(r.error)
    for (const a of r.assertions) {
      assert.equal(a.passed, true, `${a.label}${a.detail ? ` — ${a.detail}` : ""}`)
    }
    assert.ok(r.assertions.length > 0, "用例至少应包含一条验收断言")
  })
}
