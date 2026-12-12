import type { IncomingMessage, ServerResponse } from "node:http"
import { route, type Http, type Reply } from "../http.ts"
import { authorizedExecution } from "./execution-auth.mjs"

const defaultBodyLimit = 2 * 1024 * 1024
// 消息层为记忆编辑请求中的原文和新稿分别留出 8 MiB。
const memoryBodyLimit = 16 * 1024 * 1024
const invalid = { status: 400, body: { code: "INVALID_INPUT" } }
const unauthorized = { status: 403, body: { code: "AUTHORIZATION_REQUIRED" } }
const missing = { status: 404, body: { code: "REF_NOT_FOUND" } }
const unavailable = { status: 503, body: { code: "STORE_UNAVAILABLE" } }
class BodyTooLarge extends Error {}

export function serveExecutionApi(http: Http, executionToken?: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = await respond(http, req, executionToken)
    if (!req.readableEnded) req.resume()
    res.writeHead(reply.status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    res.end(JSON.stringify(reply.body))
  }
}

async function respond(http: Http, req: IncomingMessage, executionToken?: string): Promise<Reply> {
  if (!authorizedExecution(req.headers.authorization, executionToken)) return unauthorized
  const method = req.method ?? "GET"
  const { origin, host } = req.headers
  if (method === "POST" && origin !== undefined && origin !== "http://" + host && origin !== "https://" + host)
    return unauthorized

  let segments: string[]
  let query: Record<string, string>
  let body: unknown
  try {
    const url = new URL(req.url ?? "/", "http://localhost")
    const [, prefix, ...path] = url.pathname.split("/")
    if (prefix !== "api") return missing
    segments = path.map(decodeURIComponent)
    if (segments.length === 1 && ["tickets", "notifications"].includes(segments[0]) &&
        ["state", "offset", "limit"].some(key => url.searchParams.getAll(key).length > 1))
      return invalid
    query = Object.fromEntries(url.searchParams)
    if (method === "POST") {
      const limit = segments[0] === "memory" && (segments.length === 1 ||
        (segments.length === 5 && segments[1] === "abilities" && segments[3] === "entries"))
        ? memoryBodyLimit : defaultBodyLimit
      body = await readBody(req, limit)
    }
  } catch (error) {
    return error instanceof BodyTooLarge ? { ...invalid, status: 413 } : invalid
  }

  try { return await route(http, method, segments, query, () => body) ?? missing }
  catch { return unavailable }
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  if (Number(req.headers["content-length"]) > limit) throw new BodyTooLarge()
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > limit) throw new BodyTooLarge()
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  return text ? JSON.parse(text) : {}
}
