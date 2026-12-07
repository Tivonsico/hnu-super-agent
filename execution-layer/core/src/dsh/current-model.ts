// Resolve the message workbench's current choice at session creation. DSH owns
// saved routes and credentials; distinct endpoints never share credential refs.
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { Context } from "@deepseek-ai/cordis"
import type { CredentialRef } from "@deepseek-ai/dsh-credentials"
import { normalizeApiKey } from "@deepseek-ai/dsh-llm"
import type { ModelChoice } from "./loop.ts"

export function currentModel(ctx: Context, file: string | undefined, fallback: ModelChoice) {
  let previous = ""
  let pending = Promise.resolve<ModelChoice>(fallback)
  async function resolve(): Promise<ModelChoice> {
    if (!file) return fallback
    let text: string
    try { text = await readFile(file, "utf8") } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback
      throw error
    }
    // Match NoticeHub's saved .env syntax and its new-name-before-legacy precedence.
    const values = new Map<string, string>()
    for (const line of text.split(/\r?\n/)) {
      const match = /^([^=]+)=(.*)$/.exec(line.trim())
      if (!match || match[1].startsWith("#")) continue
      values.set(match[1].trim(), match[2].trim().replace(/^["']+|["']+$/g, ""))
    }
    const get = (suffix: string) => values.get("NOTICEHUB_" + suffix) ?? values.get("QQ_DIGEST_" + suffix)
    const enabled = (get("LLM") ?? "1").trim().toLowerCase()
    if (["0", "false", "no", "off", "n", "否", ""].includes(enabled))
      throw new Error("当前模型已停用，请在收件箱设置中启用模型")
    const model = get("LLM_MODEL")?.trim()
    const endpoint = get("LLM_ENDPOINT")?.trim()
    const key = (get("LLM_API_KEY") ?? values.get("DASHSCOPE_API_KEY") ?? "").replace(/\s+/g, "")
    if (!model || !endpoint) return fallback
    const url = new URL(endpoint)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("模型接口地址格式无效")
    const baseURL = url.href.replace(/\/chat\/completions\/?$/, "").replace(/\/$/, "")
    const checked = normalizeApiKey(key || (baseURL === "http://127.0.0.1:11434/v1" ? "ollama" : ""))
    if (!checked.ok) {
      throw new Error(checked.reason === "empty"
        ? "当前模型缺少 API Key，请在 SuperDot 的模型设置中填写"
        : "当前模型的 API Key 格式无效，请在 SuperDot 的模型设置中粘贴原始 Key")
    }
    const digest = (value: string) => createHash("sha256").update(value).digest("hex")
    const id = digest(JSON.stringify([baseURL, model])).slice(0, 24)
    const provider = "superdot-" + id
    const ref = ("SUPERDOT_MODEL_" + id.toUpperCase()) as CredentialRef
    const revision = digest(JSON.stringify([id, checked.value]))
    if (revision !== previous) {
      await ctx.credentials.set(ref, checked.value)
      await ctx.settings.update("llm-pi-ai", { providers: { [provider]: {
        displayName: model, api: "openai-completions", baseURL, apiKeyEnv: ref, models: [{ id: model }],
      } } })
      previous = revision
    }
    return { provider, model }
  }
  return () => (pending = pending.then(resolve, resolve))
}
