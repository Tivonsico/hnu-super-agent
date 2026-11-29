// 角色模板 + 顶层记忆。会议定：每次启动前加载角色模板和 MEMORY.md。
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Files } from "./files.ts"
import type { Prompts } from "./orchestrator.ts"
import type { AgentSpec } from "./ports.ts"

const here = dirname(fileURLToPath(import.meta.url))
const promptsDir = join(here, "..", "prompts")

export const loadRoleTemplate = async (role: AgentSpec["role"]): Promise<string> =>
  (await readFile(join(promptsDir, `${role}.md`), "utf8")).trim()

function withMemory(template: string, { markdown, path }: { markdown: string; path: string }): string {
  if (!markdown) return template
  return `${template}\n\n## 用户记忆（MEMORY.md）\n用 \`read\` 读取相对链接时，以 \`${dirname(path)}\` 为基准。\n\n${markdown}`
}

export async function loadRolePrompt(files: Files, role: keyof Prompts, template?: string): Promise<string> {
  const [base, memory] = await Promise.all([template ?? loadRoleTemplate(role), files.readUserMemory()])
  return withMemory(base, memory)
}

export async function loadPrompts(superdot: string): Promise<Prompts> {
  const [router, worker, memory] = await Promise.all([
    loadRoleTemplate("router"),
    loadRoleTemplate("worker"),
    new Files(superdot).readUserMemory(),
  ])
  return { router: withMemory(router, memory), worker: withMemory(worker, memory) }
}
