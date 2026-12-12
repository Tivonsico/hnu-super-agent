// HNU 执行层 Cordis 插件：把执行宿主挂到 DSH。消息层与数据库由外部注入或配置。
import type { Context } from "@deepseek-ai/cordis"
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http"
import { apply as installSessionLink } from "./session-link.mjs"
import { installSessionDirectory } from "./session-directory.mjs"
import { installNativeInput } from "./native-input.ts"
import { runDreamer } from "../../../../storage-layer/src/dreamer.ts"
import { Files } from "../files.ts"
import { HttpMessageStore } from "../http-message-store.ts"
import { MessageTools } from "../message-tools.ts"
import { Orchestrator } from "../orchestrator.ts"
import { Http } from "../http.ts"
import { serveExecutionApi } from "./web-api.ts"
import { DshAgentLoop } from "./loop.ts"
import { workbenchModel } from "./workbench-model.ts"
import { installPresets } from "./presets.ts"
import type { MessageStore } from "../ports.ts"
import type { Prompts } from "../orchestrator.ts"
import { ID } from "../ids.ts"

// prompts 可覆盖 prompts/ 下的角色模板。每次启动或恢复会话都加载 MEMORY.md。
export type HnuConfig = { superdot: string; store?: MessageStore; messageServiceUrl?: string; executionToken?: string; webToken?: string; prompts?: Prompts }

export const name = "hnu-execution"
export const inject = ["agents", "llm", "sessionPersistence", "tools", "systemPrompt", "webServer", "connection", "workspaceRegistry", "sessionTitle", "sessionProjectionCache"]

type ExecutionHost = Context & {
  webServer: { register(route: { kind: "exact" | "prefix"; path: string; handler: RequestListener }): () => void }
}

export async function apply(ctx: ExecutionHost, config: HnuConfig): Promise<void> {
  await installPresets(ctx)
  await installSessionDirectory(ctx, config.superdot)
  installSessionLink(ctx, config)
  const configuredUrl = config.messageServiceUrl ?? process.env.SUPERDOT_MESSAGE_SERVICE_URL
  const messageUrl = configuredUrl ?? "http://127.0.0.1:8766"
  const messageOrigin = new URL(messageUrl).origin
  ctx.effect(() => ctx.webServer.register({
    kind: "exact", path: "/superdot-workbench",
    handler(req: IncomingMessage, res: ServerResponse) {
      const ticket = new URL(req.url ?? "/", "http://localhost").searchParams.get("ticket") ?? ""
      const suffix = ID.test(ticket) ? "?ticket_id=" + encodeURIComponent(ticket) : ""
      res.writeHead(302, { location: messageOrigin + "/#tasks" + suffix, "cache-control": "no-store" })
      res.end()
    },
  }))
  const files = new Files(config.superdot)
  installNativeInput(ctx, files)
  const workbench = new HttpMessageStore(messageUrl, config.executionToken ?? process.env.NOTICEHUB_EXECUTION_TOKEN,
    config.webToken ?? process.env.NOTICEHUB_WEB_TOKEN, process.env.SUPERDOT_CALLBACK_TOKEN_FILE)
  // 受管宿主由消息层管理；仅注入本地 store 时不访问默认工作台。
  const model = process.env.HNU_EXECUTION_MODEL
  const loop = new DshAgentLoop(ctx, process.env.SUPERDOT_RUNTIME_ID || (config.store && !configuredUrl)
    ? (model ? { provider: "deepseek-official", model } : {})
    : () => workbenchModel(ctx, workbench))
  const o = new Orchestrator({
    superdot: config.superdot, files, loop,
    store: new MessageTools(config.store ?? workbench), prompts: config.prompts,
  })
  ctx.effect(() => async () => {
    const stopped = Promise.all([o.stopPackages(), o.stopConfirmedNotes(), o.stopMemory()])
    loop.stop()
    await stopped
  })
  await loop.restoreNativeWorkers(id => o.nativeWorkerSpec(id))
  await o.startMemory(id => runDreamer(o, loop, id))
  await o.resumePackages()
  await o.resumeConfirmedNotes()
  const archive = () => o.archiveClosedWorkspaces().catch(error => {
    console.warn("无法归档已关闭工单工作区", error.message)
  })
  await archive()
  ctx.effect(() => {
    const timer = setInterval(() => { void archive() }, 24 * 60 * 60 * 1000)
    timer.unref()
    return () => clearInterval(timer)
  })
  if (process.env.SUPERDOT_RUNTIME_ID) {
    ctx.effect(() => ctx.webServer.register({
      kind: "exact", path: "/superdot-runtime",
      handler(_req: IncomingMessage, res: ServerResponse) {
        json(res, 200, { id: process.env.SUPERDOT_RUNTIME_ID, messageServiceUrl: config.messageServiceUrl })
      },
    }))
  }
  const handler = serveExecutionApi(new Http(o), config.executionToken ?? process.env.NOTICEHUB_EXECUTION_TOKEN)
  for (const path of ["/api/tickets", "/api/notifications", "/api/router", "/api/memory"]) {
    ctx.effect(() => ctx.webServer.register({ kind: "prefix", path, handler }))
  }
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(text)
}
