import type { Context } from "@deepseek-ai/cordis"
import SandboxPolicy from "@deepseek-ai/dsh-sandbox-policy"
import LocalSandbox from "@deepseek-ai/dsh-sandbox-local"
import SandboxFs from "@deepseek-ai/dsh-fs-sandbox"
import WorkingDirectory from "@deepseek-ai/dsh-working-directory"
import LocalSubprocess from "@deepseek-ai/dsh-subprocess-local"
import SandboxBash from "@deepseek-ai/dsh-bash-sandbox"
import * as ShellEnv from "@deepseek-ai/dsh-shell-env"
import LocalJobs from "@deepseek-ai/dsh-jobs-local"
import TokenMeter from "@deepseek-ai/dsh-token-meter"
import BasicCompaction from "@deepseek-ai/dsh-compaction-basic"
import ToolResultPruner from "@deepseek-ai/dsh-compaction-tool-result-pruner"
import Commands from "@deepseek-ai/dsh-commands"
import * as CompactCommand from "@deepseek-ai/dsh-command-compact"
import * as Bash from "@deepseek-ai/dsh-tool-bash"
import * as Jobs from "@deepseek-ai/dsh-tool-jobs"
import * as Files from "@deepseek-ai/dsh-tool-fs"
import * as Search from "@deepseek-ai/dsh-tool-fs-search"
import { mountAgentLoopTestDependencies } from "@deepseek-ai/dsh-agent-loop-testkit"

export async function mountWorkerTools(ctx: Context, root: string) {
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SandboxPolicy, { mode: "workspace-write", workspaceRoot: root })
  await ctx.plugin(SandboxFs)
  await ctx.plugin(WorkingDirectory)
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(LocalSandbox)
  await ctx.plugin(SandboxBash)
  await ctx.plugin(ShellEnv)
  await ctx.plugin(LocalJobs)
  await ctx.plugin(Bash)
  await ctx.plugin(Jobs)
  await ctx.plugin(Files, { applyPatch: false })
  await ctx.plugin(Search, { sampleOverCapGlobResults: false })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolResultPruner, { thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
  await ctx.plugin(BasicCompaction)
  await ctx.plugin(Commands)
  await ctx.plugin(CompactCommand)
}
