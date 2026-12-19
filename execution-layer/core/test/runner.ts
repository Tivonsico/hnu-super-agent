import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Tracer } from "./trace.ts"
import { loadApiKey } from "./api-key.ts"
import type { BenchCase, BenchDataset, CaseResult, FilterOptions, RunMode, SuiteReport } from "./types.ts"
import { router } from "./scenarios/router.ts"
import { worker } from "./scenarios/worker.ts"
import { actions } from "./scenarios/actions.ts"
import { notices } from "./scenarios/notices.ts"
import { timing } from "./scenarios/timing.ts"
import { boundaries } from "./scenarios/boundaries.ts"
import { stress } from "./scenarios/stress.ts"
import { dsh } from "./scenarios/dsh.ts"

const DATASET_PATH = new URL("./dataset.json", import.meta.url)

export function loadDataset(): BenchDataset {
  return JSON.parse(readFileSync(DATASET_PATH, "utf8")) as BenchDataset
}

export function filterCases(cases: BenchCase[], f: FilterOptions = {}): BenchCase[] {
  let out = cases.filter(c => {
    if (f.modules?.length && !f.modules.includes(c.module)) return false
    if (f.focuses?.length && !f.focuses.includes(c.focus)) return false
    if (f.families?.length && !f.families.some(q => c.family === q || c.family.startsWith(q))) return false
    if (f.engines?.length && !f.engines.includes(c.engine)) return false
    if (f.liveOnly && !c.liveReady) return false
    if (f.tags?.length && !f.tags.some(t => c.tags.includes(t))) return false
    if (f.ids?.length && !f.ids.some(q => c.id === q || c.id.startsWith(q))) return false
    if (f.search) {
      const q = f.search.toLowerCase()
      const hay = `${c.id} ${c.family} ${c.title} ${c.description} ${c.tags.join(" ")}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  if (f.offset && f.offset > 0) out = out.slice(f.offset)
  if (f.limit && f.limit > 0) out = out.slice(0, f.limit)
  return out
}

const SCENARIOS = { ...router, ...worker, ...actions, ...notices, ...timing, ...boundaries, ...dsh, ...stress }

export async function runCase(c: BenchCase, mode: RunMode = "offline"): Promise<CaseResult> {
  const s = performance.now()
  if (mode === "live" && !c.liveReady) {
    return { case: c, mode, passed: true, skipped: true, skipReason: "该用例含确定性故障/时序注入，仅支持 offline 模式", durationMs: 0, assertions: [], trace: [] }
  }
  const fn = SCENARIOS[c.scenario]
  if (!fn) {
    return { case: c, mode, passed: false, durationMs: 0, assertions: [], trace: [], error: `未找到场景实现: ${c.scenario}` }
  }
  const tracer = new Tracer()
  try {
    const snapshot = (await fn(c, tracer, mode)) ?? undefined
    const passed = tracer.assertions.length > 0 && tracer.assertions.every(a => a.passed)
    return {
      case: c, mode, passed,
      durationMs: Math.round((performance.now() - s) * 10) / 10,
      assertions: tracer.assertions,
      trace: tracer.events,
      ...(snapshot ? { snapshot } : {}),
    }
  } catch (e) {
    return {
      case: c, mode, passed: false,
      durationMs: Math.round((performance.now() - s) * 10) / 10,
      assertions: tracer.assertions,
      trace: tracer.events,
      error: e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e),
    }
  }
}

export async function runSuite(
  filter: FilterOptions = {},
  opts: { mode?: RunMode; failFast?: boolean; onProgress?: (r: CaseResult, i: number, total: number) => void } = {},
): Promise<SuiteReport> {
  const mode = opts.mode ?? "offline"
  const ds = loadDataset()
  const selected = filterCases(ds.cases, filter)
  const s = performance.now()
  const results: CaseResult[] = []
  for (let i = 0; i < selected.length; i++) {
    const r = await runCase(selected[i], mode)
    results.push(r)
    opts.onProgress?.(r, i + 1, selected.length)
    if (opts.failFast && !r.passed && !r.skipped) break
  }
  return {
    generated_at: new Date().toISOString(),
    ...(mode === "live" ? { model: loadApiKey().model } : {}),
    mode,
    total: results.length,
    passed: results.filter(r => r.passed && !r.skipped).length,
    failed: results.filter(r => !r.passed).length,
    skipped: results.filter(r => r.skipped).length,
    durationMs: Math.round((performance.now() - s) * 10) / 10,
    results,
  }
}
