// 静态基准测试集、差分场景族、执行流轨迹与运行报告的类型定义。
import type { Note } from "../src/types.ts"

export type BenchModule =
  | "router"
  | "worker"
  | "actions"
  | "notices-dl"
  | "timing"
  | "boundary"
  | "dsh-stack"
  | "router-stress"

export type BenchFocus =
  | "happy-path"
  | "timing-conflict"
  | "outlandish"
  | "boundary-input"
  | "security-guard"
  | "fault-recovery"

export type BenchEngine = "core" | "dsh"
export type RunMode = "offline" | "live"

export type TraceActor = "watchdog" | "user" | "host" | "router" | "worker" | "note" | "dreamer" | "store" | "system"
export type TraceKind =
  | "http"
  | "session"
  | "delivery"
  | "tool"
  | "turn_end"
  | "cancel"
  | "store"
  | "note"
  | "assert"

export type TraceEvent = {
  seq: number
  atMs: number
  actor: TraceActor
  target?: TraceActor
  kind: TraceKind
  title: string
  summary?: string
  detail?: unknown
  ok?: boolean
  durationMs?: number
}

export type AssertionResult = {
  label: string
  passed: boolean
  detail?: string
}

export type BenchRecord = {
  id: string
  type: "text" | "file"
  source?: string
  sender_id?: string
  sender_is_confirmed_user?: boolean
  conversation_id?: string
  content: string
  sent_at?: string
  download_state?: "NOT_DOWNLOADED" | "DOWNLOADED" | "UNAVAILABLE"
  file_content?: string
  download_error?: "REF_NOT_FOUND" | "CONFLICT" | "STORE_UNAVAILABLE"
  download_fail_once?: "STORE_UNAVAILABLE"
}

export type BenchCase = {
  id: string
  family: string
  title: string
  module: BenchModule
  focus: BenchFocus
  engine: BenchEngine
  liveReady: boolean
  tags: string[]
  description: string
  scenario: string
  input: {
    packages?: Record<string, string[]>
    records?: BenchRecord[]
    memory?: string
    rootMemory?: string
    templates?: Record<string, string>
    superdotFiles?: Record<string, string>
    skills?: { name: string; description: string; content: string }[]
    params?: Record<string, unknown>
  }
  expectedSummary: string[]
}

export type BenchDataset = {
  version: string
  updated_at: string
  modules: { id: BenchModule; label: string }[]
  focuses: { id: BenchFocus; label: string }[]
  cases: BenchCase[]
}

export type FilterOptions = {
  modules?: BenchModule[]
  focuses?: BenchFocus[]
  families?: string[]
  engines?: BenchEngine[]
  tags?: string[]
  ids?: string[]
  search?: string
  liveOnly?: boolean
  offset?: number
  limit?: number
}

export type NoteOutcome = { ticket_id: string; confirm_node_id: string; state: "saved" | "empty" | "pending"; note_id?: string }

export type CaseResult = {
  case: BenchCase
  mode: RunMode
  passed: boolean
  skipped?: boolean
  skipReason?: string
  durationMs: number
  assertions: AssertionResult[]
  trace: TraceEvent[]
  snapshot?: {
    tickets: unknown[]
    notifications: unknown[]
    notes?: Note[]
    note_outcomes?: NoteOutcome[]
  }
  error?: string
}

export type SuiteReport = {
  generated_at: string
  model?: string
  mode: RunMode
  total: number
  passed: number
  failed: number
  skipped: number
  durationMs: number
  results: CaseResult[]
}
