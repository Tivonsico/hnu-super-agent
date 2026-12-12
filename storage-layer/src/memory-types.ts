type MemoryScope =
  | { scope: "global" }
  | { scope: "ability"; ability_id: string; ability_title?: string; ability_summary?: string }

export type MemoryEntryRef =
  | { scope: "global"; entry_id: string }
  | { scope: "ability"; ability_id: string; entry_id: string }

export type MemoryException = { applies_when: string; rule: MemoryEntryRef }

export type EvidenceSelection = { note_id: string; kind: "message" | "operation"; id: string }

export type MemoryStateAction = "deactivate" | "reactivate"

export type MemoryStateOperation = { action: MemoryStateAction; operation_id: string; expected_text: string }

type MemoryEditTarget = MemoryScope & {
  entry_id: string
  note_ids: string[]
}

export type MemoryTextEdit = MemoryEditTarget & {
  expected_text: string | null
  text: string
  evidence: EvidenceSelection[]
  history?: EvidenceSelection[]
  distinct_from?: string[]
  exception?: MemoryException
}

export type MemoryStateEdit = MemoryEditTarget & {
  expected_text: string
  action: MemoryStateAction
  evidence?: EvidenceSelection[]
  history?: EvidenceSelection[]
}

export type MemoryEdit = MemoryTextEdit | MemoryStateEdit

export type MemorySource = EvidenceSelection & { text: string; occurred_at: string | null; sender?: string }

type VerifiedSources = { sources: MemorySource[]; history_sources?: MemorySource[] }
export type VerifiedMemoryTextEdit = MemoryTextEdit & VerifiedSources
export type VerifiedMemoryStateEdit = MemoryStateEdit & VerifiedSources
export type VerifiedMemoryEdit = VerifiedMemoryTextEdit | VerifiedMemoryStateEdit

export type MemoryEntry = MemoryScope & {
  entry_id: string
  text: string
  previous_text?: string
  note_ids: string[]
  sources: MemorySource[]
  corrected_by_user: boolean
  active: boolean
  exception?: MemoryException
  state_changed_at?: string
  user_operations?: { operation_id: string; action: MemoryStateAction; occurred_at: string }[]
}
