import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Tool } from "./ports.ts"

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const skillPath = (root: string, name: string) => join(root, "resources", "skills", name, "SKILL.md")
const readSkill = (path: string) => readFile(path, "utf8").catch(() => "")
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

export async function loadSkillIndex(root: string): Promise<string> {
  const entries = await readdir(join(root, "resources", "skills"), { withFileTypes: true }).catch(() => [])
  const lines = await Promise.all(entries.filter(entry => entry.isDirectory() && SKILL_NAME.test(entry.name))
    .map(entry => entry.name).sort().map(async name => {
      const raw = await readSkill(skillPath(root, name))
      if (!raw.trim()) return ""
      const description = /^description:[ \t]*(.+)$/m.exec(frontmatter.exec(raw)?.[1] ?? "")?.[1].trim()
      return description ? `- \`${name}\`：${description}` : `- \`${name}\``
    }))
  const listed = lines.filter(Boolean)
  return listed.length ? "## 本地技能索引\n\n" + listed.join("\n") : ""
}

export const skillTool = (root: string): Tool => ({
  name: "skill",
  description: "读取当前 HNU 技能索引中的一项完整说明，返回正文及相对资源的目录。",
  parameters: { type: "object", additionalProperties: false, required: ["name"],
    properties: { name: { type: "string", pattern: SKILL_NAME.source } } },
  async execute(args) {
    const name = (args as { name?: string } | null)?.name
    if (typeof name !== "string" || !SKILL_NAME.test(name)) return { code: "INVALID_INPUT" }
    const path = skillPath(root, name)
    const content = (await readSkill(path)).replace(frontmatter, "").trim()
    if (!content) return { code: "REF_NOT_FOUND" }
    return { name, provider: "hnu", resourceBase: { kind: "directory", path: dirname(path) }, content }
  },
})
