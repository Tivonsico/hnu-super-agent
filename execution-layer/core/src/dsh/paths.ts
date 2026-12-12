import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { AgentSpec } from "../ports.ts"

const FILE_TOOLS = new Set(["read", "read_image", "write", "edit", "glob", "grep", "bash"])
const SECRET = /^(?:\.env(?:\..*)?|(?:execution|callback)\.token|API[_-]?KEY(?:\..*)?)$/i
const DENIED = "此路径不在当前工单获准访问的范围内。"

function inside(root: string, path: string): boolean {
  const part = relative(root, path)
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part)
}

// Resolve existing links, including parents of a file that has yet to be created.
function canonical(path: string): string {
  try { return realpathSync.native(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    const parent = dirname(path)
    if (parent === path) throw error
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info?.isSymbolicLink()) throw error
    return join(canonical(parent), basename(path))
  }
}

export function checkNativePath(
  spec: AgentSpec, tool: string, args: unknown, cwd: string, additionalReads: ReadonlySet<string>,
): string | undefined {
  if (!FILE_TOOLS.has(tool)) return
  const input = args as { file_path?: string; path?: string; workdir?: string } | null
  const search = tool === "glob" || tool === "grep"
  const shell = tool === "bash"
  const raw = shell ? input?.workdir ?? "." : search ? input?.path ?? "." : input?.file_path
  if (typeof raw !== "string" || !raw || raw.includes("\0")) return DENIED
  try {
    const path = !shell && !search && (raw === "~" || raw.startsWith("~/")) ? homedir() + raw.slice(1) : raw
    const requested = isAbsolute(path) ? path : cwd + sep + path
    const target = canonical(requested)
    if ([requested, target].some(path => path.split(sep).some(part => SECRET.test(part)))) return DENIED
    if (spec.role === "worker" && inside(canonical(resolve(spec.cwd)), target)) return
    if (shell || tool === "write" || tool === "edit") return DENIED
    const access = spec.paths
    if (!search && access?.readDirectories?.some(path => inside(canonical(resolve(path)), target))) return
    if ((!search || tool === "grep") &&
        [...access?.readFiles ?? [], ...additionalReads].some(path => canonical(resolve(path)) === target)) return
  } catch {
    return DENIED
  }
  return DENIED
}
