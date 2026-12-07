// 基础角色、会话资料与当前阶段说明。
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Files } from "./files.ts"
import type { Prompts } from "./orchestrator.ts"
import type { AgentSpec } from "./ports.ts"
import { loadSkillIndex } from "./skills.ts"

const here = dirname(fileURLToPath(import.meta.url))
const promptsDir = join(here, "..", "prompts")

export const loadRoleTemplate = async (role: AgentSpec["role"]): Promise<string> =>
  (await readFile(join(promptsDir, `${role}.md`), "utf8")).trim()

function memoryContext({ markdown, path }: { markdown: string; path: string }): string {
  if (!markdown) return ""
  return `## 用户记忆（MEMORY.md）\n用 \`read\` 读取相关文档时，以 \`${dirname(path)}\` 为基准。例外条目的 applies_when 写适用条件，rule 指向一般规则。场景明确匹配时采用例外。场景不匹配或无法确认时，采用适用于本单的一般规则。\n\n${markdown}`
}

const read = async (path: string): Promise<string> => {
  try { return (await readFile(path, "utf8")).trim() } catch { return "" }
}

export async function loadRolePrompt(files: Files, role: keyof Prompts, template?: string): Promise<Pick<AgentSpec, "prompt" | "resources">> {
  const resources = join(files.superdot, "resources")
  const [shared, base, ticket, skills, memory, policy] = await Promise.all([
    template === undefined ? read(join(promptsDir, "shared.md")) : "",
    template ?? read(join(resources, "templates", role + ".md")).then(text => text || loadRoleTemplate(role)),
    role === "worker" ? read(join(resources, "templates", "ticket.md")) : "",
    loadSkillIndex(files.superdot),
    files.readUserMemory(),
    files.getRecord<{ habits: string }>("memory-settings", "preferences"),
  ])
  return { prompt: [shared, base].filter(Boolean).join("\n\n---\n\n"),
    resources: [ticket, skills, policy?.habits ? "## 用户自订习惯\n" + policy.habits : "", memoryContext(memory)].filter(Boolean).join("\n\n---\n\n") }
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
  const text = ({ prompt, resources }: typeof router) => [prompt, resources].filter(Boolean).join("\n\n")
  return { router: text(router), worker: text(worker) }
}
