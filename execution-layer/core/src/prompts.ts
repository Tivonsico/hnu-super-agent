// 分层提示词文件系统加载器：共用背景、角色手册与回合指令懒加载。
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ContextMap } from "./context.ts"
import { Files } from "./files.ts"
import type { Prompts } from "./orchestrator.ts"
import type { AgentSpec } from "./ports.ts"
import { loadSkillIndex } from "./skills.ts"

const here = dirname(fileURLToPath(import.meta.url))
const promptsDir = join(here, "..", "prompts")
const SHARED_FILES = ["world.md", "protocol.md", "style.md"] as const

export type TurnKind =
  | "route" | "route-review" | "route-finish"
  | "package" | "attach" | "supplement" | "feedback"
  | "resume" | "recover" | "merge" | "download" | "notification" | "native" | "worker-finish"
  | "dreamer-review"

const TURN_PATHS: Record<TurnKind, string> = {
  route: "router/route.md",
  "route-review": "router/route-review.md",
  "route-finish": "router/finish.md",
  package: "worker/package.md",
  attach: "worker/attach.md",
  supplement: "worker/supplement.md",
  feedback: "worker/feedback.md",
  resume: "worker/resume.md",
  recover: "worker/recover.md",
  merge: "worker/merge.md",
  download: "worker/download.md",
  notification: "worker/notification.md",
  native: "worker/native.md",
  "worker-finish": "worker/finish.md",
  "dreamer-review": "dreamer/review.md",
}

const read = async (path: string): Promise<string> => {
  try { return (await readFile(path, "utf8")).trim() } catch { return "" }
}

export const loadSharedPrompt = async (): Promise<string> =>
  (await Promise.all(SHARED_FILES.map(file => read(join(promptsDir, "shared", file))))).filter(Boolean).join("\n\n")

export const loadRoleTemplate = async (role: AgentSpec["role"]): Promise<string> =>
  (await readFile(join(promptsDir, "roles", `${role}.md`), "utf8")).trim()

function memoryContext({ markdown, path }: { markdown: string; path: string }): string {
  if (!markdown) return ""
  return `## 用户记忆（MEMORY.md）\n用 \`read\` 读取相关文档时，以 \`${dirname(path)}\` 为基准。\n\n${markdown}`
}

export async function loadRolePrompt(
  files: Files,
  role: keyof Prompts,
  template?: string,
): Promise<Pick<AgentSpec, "prompt" | "context" | "resources">> {
  const resources = join(files.superdot, "resources")
  const [shared, base, ticket, skills, memory] = await Promise.all([
    template === undefined ? loadSharedPrompt() : "",
    template ?? read(join(resources, "templates", `${role}.md`)).then(text => text || loadRoleTemplate(role)),
    role === "worker" ? read(join(resources, "templates", "ticket.md")) : "",
    loadSkillIndex(files.superdot),
    files.readUserMemory(),
  ])
  const memoryText = memoryContext(memory)
  const context: ContextMap = {}
  if (ticket) context.template = ticket
  if (skills) context.skills = skills
  if (memoryText) context.memory = memoryText
  return {
    prompt: [shared, base].filter(Boolean).join("\n\n---\n\n"),
    context,
    resources: [ticket, skills, memoryText].filter(Boolean).join("\n\n---\n\n"),
  }
}

export async function loadTurnGuidance(kind: TurnKind): Promise<string> {
  const rel = TURN_PATHS[kind]
  if (!rel) throw new Error("missing guidance: " + kind)
  return (await readFile(join(promptsDir, "turns", rel), "utf8")).trim()
}

export async function loadPrompts(superdot: string): Promise<Prompts> {
  const files = new Files(superdot)
  const [router, worker] = await Promise.all([loadRolePrompt(files, "router"), loadRolePrompt(files, "worker")])
  const text = ({ prompt, resources }: typeof router) => [prompt, resources].filter(Boolean).join("\n\n")
  return { router: text(router), worker: text(worker) }
}
