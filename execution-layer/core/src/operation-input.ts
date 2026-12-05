import { ID } from "./ids.ts"
import type { ConfirmRequest, SteerRequest } from "./io.ts"
import type { Ref } from "./types.ts"

export const nonBlank = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim())

export function inputObject(value: unknown, fields?: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (!fields || Object.keys(value).every(key => fields.includes(key)))
}

export const isRef = (value: unknown): value is Ref => inputObject(value, ["id"]) && nonBlank(value.id)

const ticketId = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const fields = ["operation", "operation_id"]

export function isOperationRequest(value: unknown): value is SteerRequest | ConfirmRequest {
  if (!inputObject(value) || !nonBlank(value.operation_id)) return false
  if (value.operation === "merge") {
    return ticketId(value.source_ticket_id) && ticketId(value.target_ticket_id) &&
      value.source_ticket_id !== value.target_ticket_id &&
      inputObject(value, [...fields, "source_ticket_id", "target_ticket_id"])
  }
  if (!ticketId(value.ticket_id)) return false
  const ticketFields = [...fields, "ticket_id"]
  switch (value.operation) {
    case "confirm":
    case "recover":
      return nonBlank(value.node_id) && inputObject(value, [...ticketFields, "node_id"])
    case "stop":
    case "resume":
      return inputObject(value, ticketFields)
    case "feedback":
    case "supplement": {
      if (value.operation === "feedback") {
        if (!nonBlank(value.node_id)) return false
        ticketFields.push("node_id")
      }
      return inputObject(value, [...ticketFields, "text", "attachment_refs"]) &&
        (!Object.hasOwn(value, "text") || nonBlank(value.text)) &&
        (!Object.hasOwn(value, "attachment_refs") ||
          (Array.isArray(value.attachment_refs) && value.attachment_refs.length > 0 && value.attachment_refs.every(isRef))) &&
        (Object.hasOwn(value, "text") || Object.hasOwn(value, "attachment_refs"))
    }
    default:
      return false
  }
}
