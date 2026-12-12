import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import * as hostPlugin from "../../execution-layer/core/src/dsh/plugin.ts"
import { loadApiKey } from "../../execution-layer/core/test/api-key.ts"
import { createFakeWebServer } from "../../execution-layer/core/test/trace.ts"

const core = createRequire(new URL("../../execution-layer/core/package.json", import.meta.url))
const load = name => import(pathToFileURL(core.resolve("@deepseek-ai/" + name)).href)
const api = process.env.DEEPSEEK_API_KEY || existsSync(new URL("../../execution-layer/API_KEY.txt", import.meta.url))
  ? loadApiKey() : undefined

async function mountModel(ctx) {
  if (api) {
    const { key, url, model } = api
    assert.ok(key, "执行层未配置 DeepSeek API key")
    process.env.DEEPSEEK_API_KEY = key
    await ctx.plugin(await load("dsh-llm-deepseek-api-key"), { baseURL: url, retryPolicy: { mode: "normal", maxRetries: 0 } })
    return { provider: "deepseek-official", model: process.env.HNU_EXECUTION_MODEL || model }
  }
  // 桌面版按账号服务的登录状态调用已配置的 DeepSeek 模型。
  await ctx.plugin((await load("dsh-credentials-local")).default, { watch: false })
  await ctx.plugin((await load("dsh-authorization")).default)
  await ctx.plugin((await load("dsh-deepseek-account")).default, {})
  assert.equal((await ctx.deepseekAccount.getState()).status, "credential-stored", "需要 DeepSeek 登录或 DEEPSEEK_API_KEY")
  await ctx.plugin(await load("dsh-llm-deepseek-account"), { retryPolicy: { mode: "normal", maxRetries: 0 } })
  return { provider: "deepseek-account", model: process.env.DEEPSEEK_MODEL || "deepseek-flash" }
}

// HTTP 请求直接投给插件登记的处理函数。目录和标题仅供桌面视图使用。
function mountWorkbench(ctx, webServer) {
  const folders = new Map()
  const titles = new WeakMap()
  ctx.provide("webServer", webServer)
  ctx.provide("connection", { authenticatedUrl: url => url })
  ctx.provide("workspaceRegistry", { async create(path, title) {
    if (!folders.has(path)) folders.set(path, {
      title, sessionIds: [], setTitle(value) { this.title = value },
      attachSession(id) { this.sessionIds.push(id) },
      insertSessionBefore(id, before) {
        this.sessionIds = this.sessionIds.filter(item => item !== id)
        this.sessionIds.splice(before ? this.sessionIds.indexOf(before) : this.sessionIds.length, 0, id)
      },
    })
    return folders.get(path)
  } })
  ctx.provide("sessionTitle", { get: s => ({ title: titles.get(s) }), rename: (s, title) => titles.set(s, title) })
  ctx.provide("sessionProjectionCache", { cachedSnapshot() {}, coldSnapshot() {}, write() {} })
}

export async function startHost(superdot, store, observe) {
  const { Context } = await load("cordis")
  const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load("dsh-agent-loop-testkit")
  const ctx = new Context()
  const web = createFakeWebServer()
  try {
    await ctx.plugin(await load("dsh-session-persistence-jsonl"), { root: join(superdot, "sessions"), compression: "none" })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    const selection = await mountModel(ctx)
    await mountAgentLoopTestHarness(ctx)
    const dreamers = []
    ctx.on("agent/created", ({ agent }) => {
      if (!agent.model.current()) agent.model.select(selection)
      if (agent.id.startsWith("dreamer-")) dreamers.push(agent.id)
    }, { global: true })
    ctx.on("llm/stream", observe, { global: true })
    mountWorkbench(ctx, web)
    const executionToken = "live-test-" + randomUUID()
    const authHeaders = { authorization: "Bearer " + executionToken }
    await ctx.plugin(hostPlugin, { superdot, store, executionToken })
    return {
      dreamers, selection, executionToken, stop: () => ctx.fiber.dispose(),
      async get(path) {
        const reply = await web.dispatch("GET", "/api/" + path, undefined, authHeaders)
        assert.equal(reply.status, 200, reply.body)
        return JSON.parse(reply.body)
      },
      async post(path, body) {
        const reply = await web.dispatch("POST", "/api/" + path, JSON.stringify(body), authHeaders)
        assert.equal(reply.status, 200, reply.body)
        assert.equal(JSON.parse(reply.body).code, "OK", reply.body)
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
