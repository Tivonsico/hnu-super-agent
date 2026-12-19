import type { Context } from "@deepseek-ai/cordis"

export const ROLE_PRESETS = {
  router: "hnu-router",
  worker: "hnu-worker",
  dreamer: "hnu-dreamer",
  note: "hnu-worker",
} as const

type PresetPlugin = {
  id?: string
  name: string
  group?: boolean
  isolate?: Record<string, boolean>
  config?: object | PresetPlugin[]
}
type Preset = { id: string; name: string; plugins: PresetPlugin[] }
type Presets = {
  register(preset: Preset): Promise<() => Promise<void>>
  mount(ctx: Context, id: string): Promise<unknown>
}

export const agentPresets = (ctx: Context): Presets | undefined => ctx.get("agentPresets")

export async function installPresets(ctx: Context): Promise<void> {
  const presets = agentPresets(ctx)
  if (!presets) return
  const compaction = (): PresetPlugin => ({ id: "compaction", name: "cordis:group", group: true, isolate: { compaction: true, toolResultPruner: true }, config: [
    { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
    { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
    { id: "tool-result-pruner", name: "@deepseek-ai/dsh-compaction-tool-result-pruner",
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
  ] })
  const definitions: Preset[] = [
    { id: ROLE_PRESETS.router, name: "HNU Router", plugins: [
      { id: "tool-fs", name: "@deepseek-ai/dsh-tool-fs", config: { readImage: false, write: false, edit: false, applyPatch: false } },
      compaction(),
    ] },
    { id: ROLE_PRESETS.worker, name: "HNU Worker", plugins: [
      { id: "tool-fs", name: "@deepseek-ai/dsh-tool-fs", config: { applyPatch: false } },
      { id: "tool-fs-search", name: "@deepseek-ai/dsh-tool-fs-search", config: { sampleOverCapGlobResults: false } },
      { id: "tool-bash", name: "@deepseek-ai/dsh-tool-bash" },
      { id: "tool-jobs", name: "@deepseek-ai/dsh-tool-jobs" },
      compaction(),
    ] },
    { id: ROLE_PRESETS.dreamer, name: "HNU Dreamer", plugins: [] },
  ]
  for (const definition of definitions) {
    const remove = await presets.register(definition)
    ctx.effect(() => remove)
  }
}
