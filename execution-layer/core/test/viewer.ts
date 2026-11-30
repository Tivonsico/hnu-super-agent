#!/usr/bin/env node
// 【封装程序 2 — 用户可视化执行流工作台】
// 零第三方前端依赖：提供本机交互式 Web 可视化界面，直观筛选用例并全程查看每条消息的泳道流向、
// 各角色（看门狗/用户/宿主/Router/Worker/消息层）的逐步行动、工具调用、工单终态与通知流转。
// 同时支持 --export <file.html> 导出单文件自包含可视化报告。
import { createServer } from "node:http"
import { readFileSync, writeFileSync } from "node:fs"
import { exec } from "node:child_process"
import { filterCases, loadDataset, runCase, runSuite } from "./runner.ts"
import type { BenchFocus, BenchModule, CaseResult, FilterOptions, RunMode, SuiteReport } from "./types.ts"

const HELP = `HNU 执行层可视化 Benchmark 工作台（用户版）

用法:
  npm run bench:ui -- [选项]

选项:
  --port <port>        Web 端口，默认 4173
  --open               启动后自动用默认浏览器打开
  --export <file.html> 跑完筛选用例后导出单文件离线 HTML 可视化报告并退出
  --module <list>      与 --export 联用：按模块筛选
  --focus <list>       与 --export 联用：按侧重点筛选
  --family <list>      与 --export 联用：按差分场景族筛选（如 R2,B1）
  --id <list>          与 --export 联用：按用例 ID 筛选
  --live               与 --export 联用：以真实 DeepSeek 模型模式导出
  --report <file.json> 与 --export 联用：回放已有的 bench --json 结果
  -h, --help           显示本帮助
`

function parseArgs(argv: string[]) {
  let port = 4173, open = false, exportFile: string | undefined, reportFile: string | undefined, mode: RunMode = "offline"
  const filter: FilterOptions = {}
  const csv = (v: string | undefined) => v ? v.split(",").map(s => s.trim()).filter(Boolean) : undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "-h" || a === "--help") { console.log(HELP); process.exit(0) }
    else if (a === "--port") port = Number(argv[++i])
    else if (a === "--open") open = true
    else if (a === "--export") exportFile = argv[++i]
    else if (a === "--report") reportFile = argv[++i]
    else if (a === "--live") { mode = "live"; filter.liveOnly = true }
    else if (a === "--module") filter.modules = csv(argv[++i]) as BenchModule[]
    else if (a === "--focus") filter.focuses = csv(argv[++i]) as BenchFocus[]
    else if (a === "--family") filter.families = csv(argv[++i])
    else if (a === "--id") filter.ids = csv(argv[++i])
  }
  return { port, open, exportFile, reportFile, mode, filter }
}

const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c")

export function renderHtml(initialData: { dataset: ReturnType<typeof loadDataset>; results?: CaseResult[]; staticMode?: boolean; report?: Pick<SuiteReport, "mode" | "model" | "generated_at"> }): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>HNU Super Agent 执行层 · 可视化 Benchmark</title>
<style>
  :root {
    --bg: #f6f8fb; --panel: #ffffff; --border: #e2e8f0; --text: #1e293b; --muted: #64748b;
    --accent: #2563eb; --ok: #16a34a; --fail: #dc2626; --warn: #d97706;
    --c-watchdog: #7c3aed; --c-user: #0284c7; --c-host: #334155; --c-router: #d97706;
    --c-worker: #059669; --c-store: #4f46e5; --c-system: #64748b;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
  header { background: var(--panel); border-bottom: 1px solid var(--border); padding: 14px 20px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; position: sticky; top: 0; z-index: 20; }
  h1 { margin: 0; font-size: 17px; display: flex; align-items: center; gap: 8px; }
  .tag { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; background: #eff6ff; color: var(--accent); font-weight: 600; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  select, input[type="search"], button { font: inherit; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; background: #fff; color: var(--text); }
  button { cursor: pointer; font-weight: 500; transition: all .15s; }
  button:hover { border-color: var(--accent); color: var(--accent); }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.primary:hover { background: #1d4ed8; color: #fff; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  .layout { display: grid; grid-template-columns: 330px 1fr; height: calc(100vh - 61px); }
  .sidebar { background: var(--panel); border-right: 1px solid var(--border); overflow-y: auto; display: flex; flex-direction: column; }
  .sidebar-head { padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; background: #f8fafc; }
  .case-item { padding: 10px 14px; border-bottom: 1px solid #f1f5f9; cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
  .case-item:hover { background: #f8fafc; }
  .case-item.active { background: #eff6ff; border-left: 3px solid var(--accent); padding-left: 11px; }
  .case-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .case-id { font-family: ui-monospace, monospace; font-weight: 700; font-size: 12px; }
  .case-title { font-size: 13px; font-weight: 500; color: var(--text); }
  .case-meta { display: flex; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--muted); }
  .pill { padding: 1px 6px; border-radius: 6px; background: #f1f5f9; color: #475569; }
  .pill.live { background: #fef3c7; color: #b45309; }
  .status-dot { font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 999px; }
  .st-pass { background: #dcfce7; color: var(--ok); }
  .st-fail { background: #fee2e2; color: var(--fail); }
  .st-run { background: #dbeafe; color: var(--accent); }
  .st-idle { background: #f1f5f9; color: var(--muted); }
  .main { overflow-y: auto; padding: 18px 22px; display: flex; flex-direction: column; gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; }
  .card h2 { margin: 0 0 10px; font-size: 15px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .desc { color: #334155; margin: 4px 0 10px; }
  .msg-box { background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 8px; padding: 10px 12px; margin-top: 8px; font-size: 13px; }
  .flow-strip { display: flex; align-items: center; gap: 6px; overflow-x: auto; padding: 8px 2px; }
  .flow-node { flex: 0 0 auto; border: 1px solid var(--border); border-radius: 10px; padding: 7px 10px; background: #fff; cursor: pointer; min-width: 112px; max-width: 170px; transition: transform .12s, box-shadow .12s; }
  .flow-node:hover { transform: translateY(-1px); box-shadow: 0 4px 10px rgba(15,23,42,.06); }
  .flow-node.current { outline: 2px solid var(--accent); background: #eff6ff; }
  .flow-node.err { border-color: #fca5a5; background: #fef2f2; }
  .flow-arrow { color: #94a3b8; font-weight: 700; user-select: none; }
  .actor-badge { display: inline-block; font-size: 11px; font-weight: 700; color: #fff; padding: 1px 7px; border-radius: 999px; }
  .a-watchdog { background: var(--c-watchdog); } .a-user { background: var(--c-user); }
  .a-host { background: var(--c-host); } .a-router { background: var(--c-router); }
  .a-worker { background: var(--c-worker); } .a-store { background: var(--c-store); }
  .a-note, .a-dreamer { background: var(--c-system); }
  .a-system { background: var(--c-system); }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  .role-filters { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
  .role-chip { font-size: 12px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--border); background: #fff; cursor: pointer; opacity: .45; }
  .role-chip.on { opacity: 1; border-color: #94a3b8; font-weight: 600; }
  .timeline { display: flex; flex-direction: column; gap: 8px; }
  .step { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: #fff; cursor: pointer; }
  .step.current { border-color: var(--accent); background: #f8fbff; box-shadow: 0 0 0 2px rgba(37,99,235,.12); }
  .step.err { border-color: #fca5a5; background: #fff7f7; }
  .step-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .step-seq { font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted); min-width: 28px; }
  .step-title { font-weight: 600; }
  .step-sum { color: #475569; font-size: 13px; margin-top: 4px; }
  .step-time { margin-left: auto; font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; }
  pre { margin: 8px 0 0; background: #0f172a; color: #e2e8f0; padding: 10px 12px; border-radius: 8px; overflow-x: auto; font: 12px/1.45 ui-monospace, monospace; max-height: 300px; }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 980px) { .layout { grid-template-columns: 1fr; height: auto; } .grid-2 { grid-template-columns: 1fr; } }
  .ticket-card { border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 10px; background: #fcfdff; }
  .node-chain { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; padding-left: 10px; border-left: 2px solid #cbd5e1; }
  .node-text { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; color: #334155; }
  .node-item { font-size: 12.5px; background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 6px 10px; }
  .kind-tag { font-family: ui-monospace, monospace; font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: #e2e8f0; color: #1e293b; margin-right: 6px; }
  .k-requirement { background: #dbeafe; color: #1d4ed8; } .k-result { background: #dcfce7; color: #15803d; }
  .k-blocked, .k-interrupted, .k-stop { background: #fee2e2; color: #b91c1c; }
  .k-unblocked, .k-resume, .k-confirm { background: #d1fae5; color: #047857; }
  .k-note { background: #f3e8ff; color: #6d28d9; } .k-merge_in, .k-merge_out { background: #fef3c7; color: #b45309; }
  .assert-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .assert-list li { padding: 6px 10px; border-radius: 8px; font-size: 13px; display: flex; align-items: baseline; gap: 8px; }
  .assert-list li.ok { background: #f0fdf4; color: #166534; }
  .assert-list li.bad { background: #fef2f2; color: #991b1b; }
  .empty { text-align: center; padding: 48px 20px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <h1>HNU 执行层 Benchmark 可视化台 <span class="tag" id="verTag"></span></h1>
  <p id="reportSource" style="margin:0;color:var(--muted)" hidden></p>
  <div class="toolbar">
    <select id="modSel"><option value="">全部模块</option></select>
    <select id="famSel"><option value="">全部差分场景族</option></select>
    <select id="focSel"><option value="">全部侧重点</option></select>
    <input id="searchBox" type="search" placeholder="搜索 ID / 场景 / 标签..." />
    <select id="modeSel" title="离线模式秒出且涵盖全部故障时序；真实模型模式跑全部支持 LIVE 的真实消息场景">
      <option value="offline" id="optOff">离线确定性模式</option>
      <option value="live" id="optLive">真实 DeepSeek 模型模式</option>
    </select>
    <button class="primary" id="runAllBtn">运行当前筛选</button>
  </div>
</header>

<div class="layout">
  <aside class="sidebar">
    <div class="sidebar-head">
      <span id="countText">0 条用例</span>
      <span id="summaryText">未运行</span>
    </div>
    <div id="caseList"></div>
  </aside>
  <main class="main" id="mainPane"></main>
</div>

<script>
const INIT = ${safeJson(initialData)};
const ACTOR_LABEL = { watchdog: "看门狗", user: "用户/前端", host: "执行宿主", router: "Router", worker: "Worker", note: "Note", dreamer: "Dreamer", store: "消息层", system: "系统" };
const MOD_LABEL = Object.fromEntries(INIT.dataset.modules.map(m => [m.id, m.label]));
const FOC_LABEL = Object.fromEntries(INIT.dataset.focuses.map(f => [f.id, f.label]));

const state = {
  results: new Map((INIT.results || []).map(r => [r.case.id, r])),
  running: new Set(),
  selectedId: INIT.dataset.cases[0]?.id || null,
  activeStep: 0,
  expanded: new Set(),
  playTimer: null,
  rolesOn: new Set(["watchdog","user","host","router","worker","note","dreamer","store","system"]),
};

const reportMode = INIT.report?.mode ?? INIT.results?.[0]?.mode;
if (INIT.staticMode) {
  const label = document.getElementById("reportSource");
  const time = INIT.report?.generated_at ? " · " + new Date(INIT.report.generated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "";
  label.textContent = (reportMode === "live" ? "真实模型输出" + (INIT.report?.model ? " · " + INIT.report.model : "") : "离线测试 · 成果与 Note 使用预设测试数据") + time;
  label.hidden = false;
}
const liveTotal = INIT.dataset.cases.filter(c => c.liveReady).length;
document.getElementById("verTag").textContent = "v" + INIT.dataset.version + " · " + INIT.dataset.cases.length + " 条 / LIVE " + Math.round(liveTotal * 100 / INIT.dataset.cases.length) + "%" + (INIT.staticMode ? (reportMode === "live" ? " · 真模型报告" : " · 离线报告") : "");
document.getElementById("optOff").textContent = "离线确定性模式（全 " + INIT.dataset.cases.length + " 条）";
document.getElementById("optLive").textContent = "真实 DeepSeek 模式（" + liveTotal + " 条 LIVE）";
const modSel = document.getElementById("modSel");
for (const m of INIT.dataset.modules) modSel.innerHTML += '<option value="'+m.id+'">'+m.label+' ('+m.id+')</option>';
const famSel = document.getElementById("famSel");
for (const fam of [...new Set(INIT.dataset.cases.map(c => c.family))]) famSel.innerHTML += '<option value="'+fam+'">'+fam+'</option>';
const focSel = document.getElementById("focSel");
for (const f of INIT.dataset.focuses) focSel.innerHTML += '<option value="'+f.id+'">'+f.label+'</option>';
const searchBox = document.getElementById("searchBox");
const modeSel = document.getElementById("modeSel");
const runAllBtn = document.getElementById("runAllBtn");
if (INIT.staticMode) { modeSel.value = reportMode || "offline"; modeSel.disabled = true; runAllBtn.style.display = "none"; }

const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));

function filteredCases() {
  const m = modSel.value, fam = famSel.value, f = focSel.value, q = searchBox.value.trim().toLowerCase(), live = modeSel.value === "live";
  return INIT.dataset.cases.filter(c => {
    if (m && c.module !== m) return false;
    if (fam && c.family !== fam) return false;
    if (f && c.focus !== f) return false;
    if (live && !c.liveReady) return false;
    if (q && !(c.id + " " + c.family + " " + c.title + " " + c.description + " " + c.tags.join(" ")).toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderList() {
  const list = filteredCases();
  document.getElementById("countText").textContent = list.length + " / " + INIT.dataset.cases.length + " 条用例";
  let pass = 0, fail = 0;
  for (const c of list) { const r = state.results.get(c.id); if (r && !r.skipped) { if (r.passed) pass++; else fail++; } }
  document.getElementById("summaryText").textContent = (pass + fail) ? ("通过 " + pass + " · 失败 " + fail) : "待运行";
  if (list.length && !list.some(c => c.id === state.selectedId)) state.selectedId = list[0].id;
  document.getElementById("caseList").innerHTML = list.map(c => {
    const r = state.results.get(c.id);
    const isRun = state.running.has(c.id);
    const badge = isRun ? '<span class="status-dot st-run">运行中</span>'
      : !r ? '<span class="status-dot st-idle">未跑</span>'
      : r.passed ? '<span class="status-dot st-pass">通过 ' + r.durationMs + 'ms</span>'
      : '<span class="status-dot st-fail">失败</span>';
    return '<div class="case-item' + (c.id === state.selectedId ? ' active' : '') + '" data-id="' + c.id + '">'
      + '<div class="case-row"><span class="case-id">' + c.id + '</span>' + badge + '</div>'
      + '<div class="case-title">' + esc(c.title) + '</div>'
      + '<div class="case-meta"><span class="pill">' + esc(c.family) + '</span>'
      + '<span class="pill">' + esc(FOC_LABEL[c.focus]) + '</span>'
      + (c.liveReady ? '<span class="pill live">LIVE</span>' : '') + '</div></div>';
  }).join("") || '<div class="empty">没有匹配的用例</div>';
  document.querySelectorAll(".case-item").forEach(el => el.onclick = () => {
    stopPlay(); state.selectedId = el.dataset.id; state.activeStep = 0; state.expanded.clear(); renderAll();
  });
}

function stopPlay() { if (state.playTimer) { clearInterval(state.playTimer); state.playTimer = null; } }

function renderMain() {
  const pane = document.getElementById("mainPane");
  const c = INIT.dataset.cases.find(x => x.id === state.selectedId);
  if (!c) { pane.innerHTML = '<div class="empty">请从左侧选择一条测试用例</div>'; return; }
  const r = state.results.get(c.id);
  const isRun = state.running.has(c.id);

  const recHtml = (c.input.records || []).length
    ? '<div class="msg-box"><b>输入原始消息 / 附件：</b>' + c.input.records.map(rec =>
        '<div style="margin-top:4px"><code>' + esc(rec.id) + '</code> [' + (rec.type === "file" ? ("文件 · " + (rec.download_state || "NOT_DOWNLOADED")) : "文字") + '] ' + esc(rec.content) + '</div>'
      ).join("") + '</div>' : "";

  let html = '<section class="card"><h2><span><code>' + c.id + '</code> ' + esc(c.title) + '</span>'
    + (!INIT.staticMode ? '<button class="primary" id="runOneBtn"' + (isRun ? ' disabled' : '') + '>' + (isRun ? '执行中...' : (r ? '重新运行本条' : '运行本条')) + '</button>' : '')
    + '</h2>'
    + '<div class="case-meta" style="margin-bottom:8px">'
    + '<span class="pill">' + esc(MOD_LABEL[c.module]) + '</span>'
    + '<span class="pill">' + esc(FOC_LABEL[c.focus]) + '</span>'
    + '<span class="pill">引擎: ' + (c.engine === "dsh" ? "真实 DSH 栈" : "核心引擎") + '</span>'
    + c.tags.map(t => '<span class="pill">#' + esc(t) + '</span>').join("") + '</div>'
    + '<p class="desc">' + esc(c.description) + '</p>' + recHtml + '</section>';

  if (!r) {
    html += '<section class="card"><div class="empty">点击右上角 <b>「运行本条」</b> 或顶部 <b>「运行当前筛选」</b>，即可全程可视化查看该消息的执行流与各角色行动。</div></section>';
    pane.innerHTML = html;
    bindActions(c);
    return;
  }

  if (r.snapshot?.note_outcomes?.length || r.snapshot?.notes?.length) {
    const notes = r.snapshot.notes ?? [];
    const outcomes = r.snapshot.note_outcomes ?? [];
    html += '<section class="card"><h2>确认后的 Note <span class="tag">' + (r.mode === "live" ? '真模型输出' : '离线测试数据') + '</span></h2>'
      + outcomes.map(item => '<div class="node-text">' + esc(item.confirm_node_id)
        + ' · ' + ({saved: "已保存 Note", empty: "已完成筛选，无需留存", pending: "筛选或保存尚未完成"}[item.state]) + '</div>').join("")
      + notes.map(note => '<div class="node-text">' + esc(note.content) + '</div><details><summary>证据引用</summary><pre>'
        + esc(JSON.stringify(note.evidence_refs, null, 2)) + '</pre></details>').join("") + '</section>';
  }

  const visibleTrace = r.trace.filter(ev => state.rolesOn.has(ev.actor));
  if (state.activeStep >= visibleTrace.length) state.activeStep = Math.max(0, visibleTrace.length - 1);

  // 1. 横向角色流向泳道
  html += '<section class="card"><h2><span>全程角色流向图（共 ' + r.trace.length + ' 步 · 总耗时 ' + r.durationMs + 'ms）</span>'
    + '<span class="status-dot ' + (r.passed ? 'st-pass' : 'st-fail') + '">' + (r.passed ? '全部断言通过' : '存在失败') + '</span></h2>'
    + '<div class="flow-strip">' + visibleTrace.map((ev, idx) =>
        (idx > 0 ? '<span class="flow-arrow">→</span>' : '')
        + '<div class="flow-node' + (idx === state.activeStep ? ' current' : '') + (ev.ok === false ? ' err' : '') + '" data-step="' + idx + '">'
        + '<span class="actor-badge a-' + ev.actor + '">' + esc(ACTOR_LABEL[ev.actor] || ev.actor) + '</span>'
        + '<div style="font-size:12px;font-weight:600;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(ev.title) + '</div>'
        + '<div style="font-size:11px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(ev.summary || "") + '</div></div>'
      ).join("") + '</div></section>';

  // 2. 逐步时间线 + 角色筛选 + 播放器
  html += '<section class="card"><h2><span>执行流时间线（点击步骤展开完整 JSON 细节）</span></h2>'
    + '<div class="controls">'
    + '<button id="prevBtn">← 上一步</button><button id="nextBtn">下一步 →</button>'
    + '<button id="playBtn">' + (state.playTimer ? '暂停回放' : '▶ 自动逐步回放') + '</button>'
    + '<button id="expandAllBtn">展开/收起全部 JSON</button>'
    + '<div class="role-filters">' + Object.entries(ACTOR_LABEL).map(([k, lbl]) =>
        '<span class="role-chip' + (state.rolesOn.has(k) ? ' on' : '') + '" data-role="' + k + '"><span class="actor-badge a-' + k + '" style="margin-right:4px">●</span>' + lbl + '</span>'
      ).join("") + '</div></div>'
    + '<div class="timeline">' + (visibleTrace.map((ev, idx) => {
        const open = state.expanded.has(ev.seq) || idx === state.activeStep;
        return '<div class="step' + (idx === state.activeStep ? ' current' : '') + (ev.ok === false ? ' err' : '') + '" data-step="' + idx + '" data-seq="' + ev.seq + '">'
          + '<div class="step-head"><span class="step-seq">#' + String(ev.seq).padStart(2, "0") + '</span>'
          + '<span class="actor-badge a-' + ev.actor + '">' + esc(ACTOR_LABEL[ev.actor] || ev.actor) + '</span>'
          + (ev.target ? '<span style="color:#94a3b8">→</span><span class="actor-badge a-' + ev.target + '">' + esc(ACTOR_LABEL[ev.target] || ev.target) + '</span>' : '')
          + '<span class="step-title">' + esc(ev.title) + '</span>'
          + (ev.ok === false ? '<span class="status-dot st-fail">拦截/错误</span>' : '')
          + '<span class="step-time">+' + ev.atMs + 'ms' + (ev.durationMs !== undefined ? (' · 耗时 ' + ev.durationMs + 'ms') : '') + '</span></div>'
          + (ev.summary ? '<div class="step-sum">' + esc(ev.summary) + '</div>' : '')
          + (open && ev.detail !== undefined ? '<pre>' + esc(JSON.stringify(ev.detail, null, 2)) + '</pre>' : '')
          + '</div>';
      }).join("") || '<div class="empty">当前角色筛选下无事件</div>') + '</div></section>';

  // 3. 终态工单 & 通知 + 断言清单
  const tickets = r.snapshot?.tickets || [];
  const notices = r.snapshot?.notifications || [];
  html += '<div class="grid-2">'
    + '<section class="card"><h2>工单与通知终态（工单 ' + tickets.length + ' · 通知 ' + notices.length + '）</h2>'
    + (tickets.length ? tickets.map(tk =>
        '<div class="ticket-card"><div class="case-row"><b>' + esc(tk.title) + ' (<code>' + esc(tk.ticket_id) + '</code>)</b>'
        + '<span class="status-dot ' + (tk.description?.visible === 1 ? 'st-pass' : 'st-idle') + '">' + (tk.description?.visible === 1 ? '可见 visible=1' : '隐藏 visible=0') + '</span></div>'
        + '<div style="font-size:12px;color:#64748b;margin-top:2px">关联包: ' + (tk.package_refs || []).map(p => p.id).join(", ") + ' | Note: ' + ((tk.note_refs || []).map(n => n.id).join(", ") || "无") + '</div>'
        + '<div class="node-chain">' + (tk.nodes || []).map(nd =>
            '<div class="node-item"><span class="kind-tag k-' + esc(nd.kind) + '">' + esc(nd.kind) + '</span><code>' + esc(nd.node_id) + '</code><div class="node-text">' + esc(nd.text) + '</div></div>'
          ).join("") + '</div></div>'
      ).join("") : '<div style="color:#64748b;font-size:13px">本用例未保留落盘工单</div>')
    + (notices.length ? '<h3 style="font-size:13px;margin:12px 0 6px">通知列表</h3>' + notices.map(n =>
        '<div class="node-item" style="margin-bottom:6px"><span class="kind-tag">' + esc(n.code) + '</span><b>' + esc(n.origin) + '</b> · ' + esc(n.state) + (n.answer ? (' · 答复: <code>' + esc(n.answer) + '</code>') : '') + '<div style="margin-top:3px">' + esc(n.content) + '</div></div>'
      ).join("") : '')
    + '</section>'
    + '<section class="card"><h2>验收断言明细（' + r.assertions.filter(a => a.passed).length + ' / ' + r.assertions.length + '）</h2>'
    + (r.error ? '<pre style="margin-bottom:10px;background:#7f1d1d">' + esc(r.error) + '</pre>' : '')
    + '<ul class="assert-list">' + r.assertions.map(a =>
        '<li class="' + (a.passed ? 'ok' : 'bad') + '"><span>' + (a.passed ? '✓' : '✗') + '</span><span>' + esc(a.label) + (a.detail ? (' — ' + esc(a.detail)) : '') + '</span></li>'
      ).join("") + '</ul></section></div>';

  pane.innerHTML = html;
  bindActions(c, visibleTrace);
}

function bindActions(c, visibleTrace = []) {
  const runOne = document.getElementById("runOneBtn");
  if (runOne) runOne.onclick = () => runOneCase(c.id);
  document.querySelectorAll("[data-step]").forEach(el => el.onclick = () => {
    stopPlay();
    state.activeStep = Number(el.dataset.step);
    const seq = Number(el.dataset.seq);
    if (seq) { if (state.expanded.has(seq)) state.expanded.delete(seq); else state.expanded.add(seq); }
    renderMain();
  });
  document.querySelectorAll("[data-role]").forEach(el => el.onclick = () => {
    const role = el.dataset.role;
    if (state.rolesOn.has(role)) state.rolesOn.delete(role); else state.rolesOn.add(role);
    renderMain();
  });
  const prev = document.getElementById("prevBtn");
  const next = document.getElementById("nextBtn");
  const play = document.getElementById("playBtn");
  const expAll = document.getElementById("expandAllBtn");
  if (prev) prev.onclick = () => { stopPlay(); state.activeStep = Math.max(0, state.activeStep - 1); renderMain(); };
  if (next) next.onclick = () => { stopPlay(); state.activeStep = Math.min(Math.max(0, visibleTrace.length - 1), state.activeStep + 1); renderMain(); };
  if (play) play.onclick = () => {
    if (state.playTimer) { stopPlay(); renderMain(); return; }
    if (state.activeStep >= visibleTrace.length - 1) state.activeStep = 0;
    state.playTimer = setInterval(() => {
      if (state.activeStep < visibleTrace.length - 1) { state.activeStep++; renderMain(); }
      else { stopPlay(); renderMain(); }
    }, 900);
    renderMain();
  };
  if (expAll) expAll.onclick = () => {
    if (state.expanded.size > 0) state.expanded.clear();
    else visibleTrace.forEach(ev => state.expanded.add(ev.seq));
    renderMain();
  };
}

async function runOneCase(id) {
  stopPlay();
  state.running.add(id);
  renderAll();
  try {
    const res = await fetch("/api/run", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [id], mode: modeSel.value }),
    });
    const data = await res.json();
    for (const r of data.results || []) state.results.set(r.case.id, r);
    state.activeStep = 0;
  } finally {
    state.running.delete(id);
    renderAll();
  }
}

runAllBtn.onclick = async () => {
  stopPlay();
  const ids = filteredCases().map(c => c.id);
  if (!ids.length) return;
  runAllBtn.disabled = true;
  for (const id of ids) {
    state.selectedId = id;
    await runOneCase(id);
  }
  runAllBtn.disabled = false;
};

modSel.onchange = famSel.onchange = focSel.onchange = modeSel.onchange = searchBox.oninput = () => renderAll();
function renderAll() { renderList(); renderMain(); }
renderAll();
</script>
</body>
</html>`
}

const args = parseArgs(process.argv.slice(2))
const dataset = loadDataset()

if (args.exportFile) {
  const report = args.reportFile ? JSON.parse(readFileSync(args.reportFile, "utf8")) as SuiteReport : await runSuite(args.filter, {
    mode: args.mode,
    onProgress(r, i, n) {
      console.log(`[${String(i).padStart(2, "0")}/${String(n).padStart(2, "0")}] ${r.passed ? "PASS" : "FAIL"} ${r.case.id} (${r.durationMs}ms) ${r.case.title}`)
    },
  })
  const cases = report.results.map(result => result.case)
  const html = renderHtml({ dataset: { ...dataset, cases }, results: report.results, staticMode: true,
    report: { mode: report.mode, model: report.model, generated_at: report.generated_at } })
  writeFileSync(args.exportFile, html, "utf8")
  console.log(`\n已导出可视化报告: ${args.exportFile}（通过 ${report.passed}/${report.total}，耗时 ${report.durationMs}ms）`)
  process.exit(report.failed > 0 ? 1 : 0)
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(renderHtml({ dataset }))
    return
  }
  if (req.method === "GET" && url.pathname === "/api/dataset") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(dataset))
    return
  }
  if (req.method === "POST" && url.pathname === "/api/run") {
    const chunks: Buffer[] = []
    for await (const ch of req) chunks.push(ch as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { ids?: string[]; mode?: RunMode }
    const mode: RunMode = body.mode === "live" ? "live" : "offline"
    const targets = filterCases(dataset.cases, { ids: body.ids })
    const results: CaseResult[] = []
    for (const c of targets) results.push(await runCase(c, mode))
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify({ mode, results }))
    return
  }
  res.writeHead(404)
  res.end("Not Found")
})

server.listen(args.port, "127.0.0.1", () => {
  const addr = `http://127.0.0.1:${args.port}`
  console.log(`HNU 执行层 Benchmark 可视化工作台已启动: ${addr}`)
  console.log(`共加载 ${dataset.cases.length} 条静态用例（${dataset.cases.filter(c => c.liveReady).length} 条支持真实 DeepSeek 模型模式）。按 Ctrl+C 退出。`)
  if (args.open) {
    const cmd = process.platform === "darwin" ? `open "${addr}"` : process.platform === "win32" ? `start "${addr}"` : `xdg-open "${addr}"`
    exec(cmd)
  }
})
