// 执行层数据类型。字段与 06 图 contract.schema.$defs 及两份接口文档一致。

export type Ref = { id: string }
export type StoreError<Code extends string = StoreCode> = { code: Code }
export type StoreCode =
  | "INVALID_INPUT" | "REF_NOT_FOUND" | "CONFLICT"
  | "STORE_UNAVAILABLE" | "AUTHORIZATION_REQUIRED" | "TICKET_HIDDEN"

// —— 原始消息记录（消息层存储，执行层按引用读取）——
export type RawRecord = {
  ref: Ref
  package_role?: "trigger" | "followup" | "history"  // 封包内的角色，旧版服务与原件批读可省略
  source: string
  account_id: string
  conversation_id: string
  message_id: string
  sender_id: string
  sender_is_confirmed_user?: boolean
  sent_at: string                // 带时区 ISO 8601
  reply_to_message_id: string | null
  content: string                // 文字为原话，文件为文件名
} & (
  | { type: "text" }
  | { type: "file"; download_state: "NOT_DOWNLOADED" | "DOWNLOADED" | "UNAVAILABLE" }
)
export type RawBatch = { code: "OK"; records: RawRecord[]; missing_refs: Ref[]; degraded_refs?: Ref[]; context_package_refs?: string[] }

// —— 证据引用 ——
export type MessageRef = { kind: "message"; id: string }
export type EvidenceRef =
  | MessageRef
  | { kind: "package" | "attachment" | "artifact" | "ticket" | "node" | "note" | "operation"; id: string }
  | { kind: "session"; id: string; role: "router" | "worker" }

// —— 工单 ——
export type NodeKind =
  | "requirement" | "session" | "input" | "feedback" | "result" | "blocked" | "unblocked"
  | "stop" | "resume" | "recover" | "merge_in" | "merge_out" | "confirm" | "note" | "interrupted"

export type TicketHeader = {
  ticket_id: string
  title: string
  description: { text: string }
  created_at: string
}
export type Node = {
  node_id: string
  created_at: string
  kind: NodeKind
  text: string
  summary?: string
  refs: EvidenceRef[]
}
export type Ticket = TicketHeader & {
  review: { result_node_id: string | null; blocked_node_ids: string[] }
  description: { text: string; visible: 0 | 1 }
  package_refs: Ref[]
  note_refs: Ref[]
  nodes: Node[]
}
export type Candidate = {
  ticket_id: string
  title: string
  description: { text: string; visible: 1 }
  latest_package_ref: Ref | null
  awaiting_result_confirmation: boolean
}

export type Note = {
  note_id: string
  ticket_id: string
  session_id: string
  created_at: string
  content: string
  evidence_refs: EvidenceRef[]
}
