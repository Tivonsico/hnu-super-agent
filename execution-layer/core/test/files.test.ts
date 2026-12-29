import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Files, view, Conflict } from "../src/files.ts"
import type { Node, TicketHeader } from "../src/types.ts"

const dot = () => mkdtemp(join(tmpdir(), "hnu-"))
const header: TicketHeader = { ticket_id: "B", title: "志愿活动 PPT", description: { text: "按学校模板制作活动说明。" }, created_at: "2026-11-17T20:30:02+08:00" }
const node = (o: Partial<Node> & Pick<Node, "node_id" | "kind">): Node =>
  ({ created_at: "2026-11-17T20:30:02+08:00", text: "x", refs: [], ...o })

test("建单后按原字节前缀追加节点", async () => {
  const f = new Files(await dot())
  assert.equal(await f.create(header, node({ node_id: "B/1", kind: "requirement", refs: [{ kind: "package", id: "pkg-017" }] })), true)
  await f.append("B", node({ node_id: "B/2", kind: "session", refs: [{ kind: "session", id: "worker-B", role: "worker" }] }))
  const raw = (await readFile(f.ticketPath("B"), "utf8")).split("\n").filter(Boolean)
  assert.equal(raw.length, 3)
  assert.equal(JSON.parse(raw[0]).ticket_id, "B")
  assert.equal(JSON.parse(raw[2]).node_id, "B/2")
})

test("重放：同内容建单/追加返回 false，异内容抛 Conflict", async () => {
  const f = new Files(await dot())
  const first = node({ node_id: "B/1", kind: "requirement", refs: [{ kind: "package", id: "pkg-017" }] })
  await f.create(header, first)
  assert.equal(await f.create(header, first), false)
  await assert.rejects(f.create({ ...header, title: "别的" }, first), Conflict)
  await f.append("B", node({ node_id: "B/3", kind: "result", text: "v1" }))
  assert.equal(await f.append("B", node({ node_id: "B/3", kind: "result", text: "v1" })), false)
  await assert.rejects(f.append("B", node({ node_id: "B/3", kind: "result", text: "v2" })), Conflict)
})

test("视图：可见性随 stop/resume/merge_out 变化，索引按首次引用去重", () => {
  const nodes: Node[] = [
    node({ node_id: "B/1", kind: "requirement", refs: [{ kind: "package", id: "pkg-017" }] }),
    node({ node_id: "B/3", kind: "result", refs: [{ kind: "artifact", id: "B/v1" }] }),
    node({ node_id: "B/4", kind: "note", refs: [{ kind: "note", id: "n-017" }] }),
    node({ node_id: "B/5", kind: "stop", refs: [{ kind: "operation", id: "u-021" }] }),
  ]
  assert.equal(view([header, ...nodes]).description.visible, 0)
  assert.equal(view([header, ...nodes, node({ node_id: "B/6", kind: "resume", refs: [] })]).description.visible, 1)
  const t = view([header, ...nodes])
  assert.deepEqual(t.package_refs, [{ id: "pkg-017" }])
  assert.deepEqual(t.note_refs, [{ id: "n-017" }])
})

test("宿主记录：幂等保存与冲突", async () => {
  const f = new Files(await dot())
  assert.equal((await f.saveRecord("takeover", "pkg-1", { a: 1 })).state, "fresh")
  assert.equal((await f.saveRecord("takeover", "pkg-1", { a: 1 })).state, "replay")
  assert.equal((await f.saveRecord("takeover", "pkg-1", { a: 2 })).state, "conflict")
  assert.deepEqual(await f.getRecord("takeover", "pkg-1"), { a: 1 })
})

test("待办恢复按首次保存顺序，同一批提交和重放保留位置", async t => {
  const root = await dot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(root)
  const queue = "pending"
  await files.saveRecord(queue, "legacy", { legacy: true })
  await Promise.all(["z", "c/1", "a"].map(id => files.saveRecord(queue, id, { id }, true)))
  assert.equal((await files.saveRecord(queue, "z", { id: "z" }, true)).state, "replay")
  assert.deepEqual(await new Files(root).recordIds(queue, true), ["legacy", "z", "c/1", "a"])
})

test("并发更新宿主记录和会话链接时，后提交的目标生效", async t => {
  const root = await dot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(root)
  const first = join(root, "first.jsonl")
  const last = join(root, "last.jsonl")
  await writeFile(first, "")
  await writeFile(last, "")
  const [, saved] = await Promise.all([
    files.putRecord("notice", "n1", { state: "handled" }),
    files.saveRecord("notice", "n1", { state: "pending" }),
    files.link("worker-B", first),
    files.link("worker-B", last),
  ])
  assert.equal(saved.state, "conflict")
  assert.deepEqual(await files.getRecord("notice", "n1"), { state: "handled" })
  const linked = await readlink(files.sessionPath("worker-B")).catch(() => undefined)
  if (linked !== undefined) {
    assert.equal(linked, last)
  } else {
    await writeFile(last, "latest")
    assert.equal(await readFile(files.sessionPath("worker-B"), "utf8"), "latest")
  }
})

test("超过保留期的终止工单归档草稿，恢复后原文件可继续使用", async t => {
  const root = await dot()
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Files(join(root, "superdot"))
  const workspace = files.workspacePath("B")
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, "draft.txt"), "草稿")
  await files.create(header, node({ node_id: "B/1", kind: "requirement" }))
  const cutoff = Date.parse(header.created_at)
  assert.equal(await files.archiveWorkspace("B", cutoff), false)
  await files.append("B", node({ node_id: "B/2", kind: "stop" }))
  assert.equal(await files.archiveWorkspace("B", cutoff - 1), false)
  assert.equal(await files.archiveWorkspace("B", cutoff), true)
  assert.equal(await files.archiveWorkspace("B", cutoff), false)
  await assert.rejects(readFile(join(workspace, "draft.txt")), { code: "ENOENT" })
  await files.append("B", node({ node_id: "B/3", kind: "resume" }))
  assert.equal(await new Files(files.superdot).restoreWorkspace("B"), true)
  assert.equal(await readFile(join(workspace, "draft.txt"), "utf8"), "草稿")
  assert.equal(await files.archiveWorkspace("B", cutoff), false)
  await rm(workspace, { recursive: true })
  await symlink(root, workspace, process.platform === "win32" ? "junction" : undefined)
  await files.append("B", node({ node_id: "B/4", kind: "stop" }))
  assert.equal(await files.archiveWorkspace("B", cutoff), false)
})
