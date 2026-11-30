import { readFileSync } from "node:fs"

const ANTHROPIC_URL = "https://api.deepseek.com/anthropic"

// 环境变量优先，否则读 execution-layer/API_KEY.txt 里的 Anthropic 端点、api_key 与 model_name。
export function loadApiKey(): { key: string; url: string; model: string } {
  const env = process.env
  const file = env.DEEPSEEK_API_KEY ? "" : readFileSync(new URL("../../API_KEY.txt", import.meta.url), "utf8")
  const field = (re: RegExp) => re.exec(file)?.[1]
  const url = env.DEEPSEEK_BASE_URL || field(/^base_url \(Anthropic\)\s+(\S+)/m) || ANTHROPIC_URL
  return {
    key: env.DEEPSEEK_API_KEY || field(/^api_key\s+(\S+)/m) || "",
    url: url.replace(/\/$/, "") === "https://api.deepseek.com" ? ANTHROPIC_URL : url,
    model: env.DEEPSEEK_MODEL || field(/model_name\s*:\s*"([^"]+)"/) || "deepseek-flash",
  }
}
