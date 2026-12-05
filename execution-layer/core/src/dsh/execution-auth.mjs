import { timingSafeEqual } from "node:crypto"

export function authorizedExecution(authorization, token) {
  if (!token || typeof authorization !== "string") return false
  const supplied = Buffer.from(authorization)
  const expected = Buffer.from("Bearer " + token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}
