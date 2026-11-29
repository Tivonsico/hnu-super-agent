type MemoryScope = { scope: "global" } | { scope: "ability"; ability_id: string; ability_title?: string }

export type MemoryEntryRef =
  | { scope: "global"; entry_id: string }
  | { scope: "ability"; ability_id: string; entry_id: string }

export type MemoryException = { applies_when: string; rule: MemoryEntryRef }

export type EvidenceSelection = { note_id: string; kind: "message" | "operation"; id: string }

export type MemoryEdit = MemoryScope & {
  entry_id: string
  expected_text: string | null
  text: string
  note_ids: string[]
  evidence: EvidenceSelection[]
  history?: EvidenceSelection[]
  distinct_from?: string[]
  exception?: MemoryException
}

export type MemorySource = EvidenceSelection & { text: string; occurred_at: string | null; sender?: string }

export type VerifiedMemoryEdit = MemoryEdit & { sources: MemorySource[]; history_sources?: MemorySource[] }

export type MemoryEntry = MemoryScope & {
  entry_id: string
  text: string
  previous_text?: string
  note_ids: string[]
  sources: MemorySource[]
  corrected_by_user: boolean
  active: boolean
  exception?: MemoryException
}
