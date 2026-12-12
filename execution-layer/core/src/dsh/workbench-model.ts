import type { HttpMessageStore } from "../http-message-store.ts"
import type { Context } from "@deepseek-ai/cordis"
import type { ModelChoice } from "./loop.ts"

// 工作台按接口地址识别服务商。DSH 原生 DeepSeek 和 pi-ai 的部分路由名不同。
const routes = new Map([
  ["deepseek", ["deepseek-official", "deepseek", "deepseek-account"]],
  ["moonshot", ["moonshot", "moonshotai-cn"]],
  ["gemini", ["gemini", "google"]],
])

export async function workbenchModel(ctx: Context, store: HttpMessageStore): Promise<ModelChoice> {
  const llm = await store.readModelSettings()
  // 与消息层投递一致，enabled 是开关；active 还取决于工作台本地是否存有 Key。
  if (llm.enabled === false) throw new Error("工作台模型已停用，请在设置中启用后重试")
  const model = typeof llm.model === "string" && llm.model.trim()
  if (llm.enabled !== true || typeof llm.provider !== "string" || !model || /[\r\n\0]/.test(model))
    throw new Error("工作台模型设置无效")

  // 只选独立主机已注册的路由，不复制工作台凭证，也不将未知服务商回退到 DeepSeek。
  const registered = ctx.llm.listProviders()
  const provider = (routes.get(llm.provider) ?? [llm.provider]).find(id => registered.some(route => route.id === id))
  if (!provider) throw new Error("独立 DSH 未配置匹配的工作台模型服务")
  await ctx.llm.resolveCallConfig({ provider, model })
  return { provider, model }
}
