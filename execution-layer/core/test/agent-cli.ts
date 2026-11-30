#!/usr/bin/env node
// 【封装程序 1 — Agent / 开发者专用 CLI】
// 支持按模块、侧重点、引擎、标签、ID、数量自定义抽样运行，支持 trace 排错、JSON 报告、基线比对与 live 真模型模式。
import { readFileSync, writeFileSync } from "node:fs"
import { filterCases, loadDataset, runSuite } from "./runner.ts"
import type { BenchEngine, BenchFocus, BenchModule, CaseResult, FilterOptions, RunMode, SuiteReport } from "./types.ts"

const HELP = `HNU 执行层 Benchmark 工具（Agent / 开发者 CLI）

用法:
  node --experimental-strip-types test/agent-cli.ts [选项]

查询与统计:
  --list                    列出筛选后的静态测试用例（不执行）
  --stats                   打印「模块 × 侧重点」覆盖矩阵统计

筛选与抽样:
  -m, --module <list>       按模块筛选（逗号分隔）：router,worker,actions,notices-dl,timing,boundary,dsh-stack
  -f, --focus <list>        按侧重点筛选：happy-path,timing-conflict,outlandish,boundary-input,security-guard,fault-recovery
  --family <list>           按差分场景族或前缀筛选（如 R2,B1,N1）
  -e, --engine <list>       按引擎筛选：core,dsh
  -t, --tag <list>          按标签筛选（命中任一标签）
  --id <list>               按用例 ID 或前缀筛选（如 RT-01,TM-）
  -q, --search <keyword>    按标题/描述/标签关键字搜索
  --live-only               仅保留支持真实 DeepSeek 模型的用例
  --offset <M>              跳过前 M 条
  -n, --limit <N>           最多运行 N 条

执行与输出:
  --live                    使用真实 DeepSeek 模型与真实 DSH 栈运行（仅跑 liveReady 用例）
  --fail-fast               遇首条失败即停并打印完整轨迹
  --trace                   打印每条用例的角色行动轨迹
  --json [file]             输出结构化 JSON 报告（未指定文件则写到 stdout）
  --save-baseline <file>    将本次结果保存为基线 JSON
  --baseline <file>         与历史基线比对回归与耗时变化
  -h, --help                显示本帮助
`

const splitCsv = (v: string | undefined): string[] | undefined =>
  v ? v.split(",").map(s => s.trim()).filter(Boolean) : undefined

function parseArgs(argv: string[]) {
  const filter: FilterOptions = {}
  let list = false, stats = false, failFast = false, trace = false
  let mode: RunMode = "offline"
  let jsonOut: string | true | undefined
  let saveBaseline: string | undefined
  let baseline: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === "-h" || a === "--help") { console.log(HELP); process.exit(0) }
    else if (a === "--list") list = true
    else if (a === "--stats") stats = true
    else if (a === "--live") { mode = "live"; filter.liveOnly = true }
    else if (a === "--live-only") filter.liveOnly = true
    else if (a === "--fail-fast") failFast = true
    else if (a === "--trace") trace = true
    else if (a === "-m" || a === "--module") filter.modules = splitCsv(next()) as BenchModule[]
    else if (a === "-f" || a === "--focus") filter.focuses = splitCsv(next()) as BenchFocus[]
    else if (a === "--family") filter.families = splitCsv(next())
    else if (a === "-e" || a === "--engine") filter.engines = splitCsv(next()) as BenchEngine[]
    else if (a === "-t" || a === "--tag") filter.tags = splitCsv(next())
    else if (a === "--id") filter.ids = splitCsv(next())
    else if (a === "-q" || a === "--search") filter.search = next()
    else if (a === "--offset") filter.offset = Number(next())
    else if (a === "-n" || a === "--limit") filter.limit = Number(next())
    else if (a === "--save-baseline") saveBaseline = next()
    else if (a === "--baseline") baseline = next()
    else if (a === "--json") {
      const peek = argv[i + 1]
      if (peek && !peek.startsWith("-")) jsonOut = next()
      else jsonOut = true
    } else {
      console.error(`未知参数: ${a}\n使用 --help 查看帮助。`)
      process.exit(2)
    }
  }
  return { filter, list, stats, failFast, trace, mode, jsonOut, saveBaseline, baseline }
}

const pad = (s: string, w: number): string => s + " ".repeat(Math.max(1, w - s.length))

function printTrace(r: CaseResult): void {
  for (const ev of r.trace) {
    const arrow = ev.target ? `${ev.actor} -> ${ev.target}` : ev.actor
    const flag = ev.ok === false ? " [ERR]" : ""
    const dt = ev.durationMs !== undefined ? ` (${ev.durationMs}ms)` : ""
    console.log(`    #${String(ev.seq).padStart(2, "0")} [${String(ev.atMs).padStart(6, " ")}ms] ${pad(arrow, 18)} ${ev.title}${ev.summary ? ` | ${ev.summary}` : ""}${flag}${dt}`)
  }
}

function compareBaseline(report: SuiteReport, file: string): void {
  const prev = JSON.parse(readFileSync(file, "utf8")) as SuiteReport
  const prevMap = new Map(prev.results.map(r => [r.case.id, r]))
  const regressions: string[] = []
  const fixed: string[] = []
  for (const r of report.results) {
    const p = prevMap.get(r.case.id)
    if (!p) continue
    if (p.passed && !r.passed) regressions.push(r.case.id)
    if (!p.passed && r.passed) fixed.push(r.case.id)
  }
  console.log(`\n基线对比 (${file}): 回归 ${regressions.length} 条${regressions.length ? ` [${regressions.join(", ")}]` : ""} | 新修复 ${fixed.length} 条${fixed.length ? ` [${fixed.join(", ")}]` : ""} | 总耗时 ${prev.durationMs}ms -> ${report.durationMs}ms`)
}

const args = parseArgs(process.argv.slice(2))
const ds = loadDataset()

if (args.stats) {
  const liveCount = ds.cases.filter(c => c.liveReady).length
  const pct = ((liveCount / ds.cases.length) * 100).toFixed(1)
  const families = new Set(ds.cases.map(c => c.family))
  console.log(`Benchmark v${ds.version} (更新于 ${ds.updated_at}) — 共 ${ds.cases.length} 条静态用例 / ${families.size} 个差分场景族，其中 ${liveCount} 条支持 --live 真模型 (${pct}%)\n`)
  const header = pad("模块 \\ 侧重点", 14) + ds.focuses.map(f => pad(f.id, 17)).join("") + pad("LIVE/总计", 12)
  console.log(header)
  console.log("-".repeat(header.length + 2))
  for (const m of ds.modules) {
    const mc = ds.cases.filter(c => c.module === m.id)
    const row = ds.focuses.map(f => mc.filter(c => c.focus === f.id).length)
    const ml = mc.filter(c => c.liveReady).length
    console.log(pad(m.id, 14) + row.map(n => pad(String(n), 17)).join("") + `${ml}/${mc.length}`)
  }
  process.exit(0)
}

const selected = filterCases(ds.cases, args.filter)

if (args.list) {
  console.log(`命中 ${selected.length} / ${ds.cases.length} 条用例:\n`)
  for (const c of selected) {
    const live = c.liveReady ? "LIVE" : "    "
    console.log(`  ${pad(c.id, 7)} ${pad(c.family, 18)} ${pad(c.module, 11)} ${pad(c.focus, 16)} ${live}  ${c.title}`)
  }
  process.exit(0)
}

if (selected.length === 0) {
  console.error("没有匹配筛选条件的测试用例。")
  process.exit(2)
}

const quietStdout = args.jsonOut === true
const report = await runSuite(args.filter, {
  mode: args.mode,
  failFast: args.failFast,
  onProgress(r, idx, total) {
    if (quietStdout) return
    const mark = r.skipped ? "SKIP" : r.passed ? "PASS" : "FAIL"
    console.log(`[${String(idx).padStart(2, "0")}/${String(total).padStart(2, "0")}] ${mark} ${pad(r.case.id, 7)} (${String(r.durationMs).padStart(5, " ")}ms) ${r.case.title}`)
    if (!r.passed) {
      for (const a of r.assertions.filter(x => !x.passed)) console.log(`    ✗ 断言失败: ${a.label}${a.detail ? ` — ${a.detail}` : ""}`)
      if (r.error) console.log(`    ✗ 异常: ${r.error.split("\n")[0]}`)
      printTrace(r)
    } else if (args.trace) {
      printTrace(r)
    }
  },
})

if (args.saveBaseline) {
  writeFileSync(args.saveBaseline, JSON.stringify(report, null, 2), "utf8")
  if (!quietStdout) console.log(`\n已保存基线到: ${args.saveBaseline}`)
}

if (args.jsonOut === true) {
  console.log(JSON.stringify(report, null, 2))
} else {
  if (typeof args.jsonOut === "string") {
    writeFileSync(args.jsonOut, JSON.stringify(report, null, 2), "utf8")
    console.log(`\n已写入 JSON 报告: ${args.jsonOut}`)
  }
  console.log(`\n汇总 [${report.mode}]: 共 ${report.total} 条 | 通过 ${report.passed} | 失败 ${report.failed} | 跳过 ${report.skipped} | 总耗时 ${report.durationMs}ms`)
  if (args.baseline) compareBaseline(report, args.baseline)
}

process.exit(report.failed > 0 ? 1 : 0)
