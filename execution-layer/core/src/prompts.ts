// 基础角色、会话资料与当前阶段说明。
import { readdir, readFile } from "node:fs/promises"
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
  return `${template}\n\n## 用户记忆（MEMORY.md）\n用 \`read\` 读取相关文档时，以 \`${dirname(path)}\` 为基准。例外条目的 applies_when 写适用条件，rule 指向一般规则。场景明确匹配时采用例外。场景不匹配或无法确认时，采用适用于本单的一般规则。\n\n${markdown}`
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const read = async (path: string): Promise<string> => {
  try { return (await readFile(path, "utf8")).trim() } catch { return "" }
}

// 扫描 <superdot>/resources/skills/<name>/SKILL.md，仅提供名称、简述与路径指针（按需读取，不预载正文）。
async function loadSkillIndex(superdot: string): Promise<string> {
  const dir = join(superdot, "resources", "skills")
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const lines: string[] = []
  for (const e of entries) {
    if (!e.isDirectory() || !SKILL_NAME.test(e.name)) continue
    const path = join(dir, e.name, "SKILL.md")
    const raw = await read(path)
    if (!raw) continue
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? ""
    const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim() || e.name
    const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim() || ""
    lines.push(`- \`${name}\`${desc ? `：${desc}` : ""}（\`${path}\`）`)
  }
  return lines.length
    ? `## 本地技能索引（按需读取）\n\n任务涉及以下技能时，优先用 \`skill\` 工具加载；若无 \`skill\` 工具，直接用 \`read\` 读取对应 \`SKILL.md\`，无关技能不要读：\n${lines.join("\n")}`
    : ""
}

export async function loadRolePrompt(files: Files, role: keyof Prompts, template?: string): Promise<string> {
  const memory = await files.readUserMemory()
  if (template !== undefined) return withMemory(template, memory)
  const resources = join(files.superdot, "resources")
  const [shared, base, ticket, skills] = await Promise.all([
    read(join(promptsDir, "shared.md")),
    read(join(resources, "templates", role + ".md")).then(text => text || loadRoleTemplate(role)),
    role === "worker" ? read(join(resources, "templates", "ticket.md")) : "",
    role === "worker" ? loadSkillIndex(files.superdot) : "",
  ])
  return withMemory([shared, base, ticket, skills].filter(Boolean).join("\n\n---\n\n"), memory)
}

type TurnKind = "route" | "route-review" | "package" | "attach" | "supplement" | "feedback"
  | "resume" | "recover" | "merge" | "download" | "notification" | "native" | "route-finish" | "worker-finish" | "dreamer-review"

export async function loadTurnGuidance(kind: TurnKind): Promise<string> {
  const guide = await readFile(join(promptsDir, "turns.md"), "utf8")
  const section = guide.split(/^## /m).find(line => line.startsWith(kind + "\n"))
  if (!section) throw new Error("missing guidance: " + kind)
  return section.slice(kind.length + 1).trim()
}

export async function loadPrompts(superdot: string): Promise<Prompts> {
  const files = new Files(superdot)
  const [router, worker] = await Promise.all([loadRolePrompt(files, "router"), loadRolePrompt(files, "worker")])
  return { router, worker }
}
