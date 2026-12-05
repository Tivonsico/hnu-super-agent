// DSH Web 的 session/prompt 为真人消息设置 source.kind=user 和稳定的 rpcId。
import type { Context } from "@deepseek-ai/cordis"
import type { UserMessage } from "@deepseek-ai/dsh-llm"
import { ID, key } from "../ids.ts"
import { Files } from "../files.ts"
import { KeyedSerial } from "../serial.ts"

export function installNativeInput(ctx: Context, files: Files) {
  const pending = new KeyedSerial()
  async function record(sessionId: string, message: UserMessage) {
    const ticketId = sessionId.slice("worker-".length)
    const ticket = await files.ticket(ticketId)
    if (!ticket?.description.visible || !ticket.nodes.some(n => n.kind === "session" &&
        n.refs.some(r => r.kind === "session" && r.role === "worker" && r.id === sessionId))) return
    const source = message.source
    if (!("rpcId" in source) || typeof source.rpcId !== "string") return
    const parts: string[] = []
    for (const part of message.content) {
      if (part.type === "text" && part.text.trim()) parts.push(part.text)
      if (part.type === "file") parts.push("附件：" + part.attachment.name)
      if (part.type === "image") parts.push("附图")
    }
    if (!parts.length) return
    const operationId = "dsh-" + key(sessionId, source.rpcId)
    const text = parts.join("\n")
    const at = new Date().toISOString()
    const saved = await files.saveOperation({ operation: "supplement", operation_id: operationId, ticket_id: ticketId, text }, at)
    if (saved.state === "conflict") return
    await files.append(ticketId, { node_id: ticketId + "/" + operationId, kind: "input", text, created_at: (await files.operationEvidence(operationId))?.first_received_at ?? at,
      refs: [{ kind: "operation", id: operationId }, { kind: "session", id: sessionId, role: "worker" }] })
  }

  function submit(sessionId: string, message: UserMessage) {
    if (!sessionId.startsWith("worker-") || !ID.test(sessionId.slice(7)) ||
        message.source.kind !== "user" || !("rpcId" in message.source) || !message.source.rpcId) return
    // 队列和 pre-step 事件可能先后看到同一条消息，节点号由 RPC 派生，重试仍只写一次。
    return pending.run(sessionId, () => record(sessionId, message))
  }

  ctx.on("agent/inbox/inserted", ({ agent, message }) => {
    void submit(agent.session.id, message)?.catch(error => console.error("无法登记 DSH 工单补充", error.message))
  })
  ctx.on("agent/pre-step", async ({ agent, messages }, next) => {
    if (agent.id.startsWith("worker-") && messages.some(message => message.source.kind === "user")) {
      const ticket = await files.ticket(agent.id.slice("worker-".length))
      if (ticket && !ticket.description.visible) return { kind: "reject" }
    }
    for (const message of messages) await submit(agent.session.id, message)
    return next()
  })
  return { idle: (sessionId: string) => pending.idle(sessionId) }
}
