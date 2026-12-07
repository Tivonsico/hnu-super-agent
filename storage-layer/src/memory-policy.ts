export const DEFAULT_MEMORY_POLICY = {
  review_strategy: "either",
  review_days: 7,
  review_count: 10,
  habits: "",
} as const

export type MemoryPolicy = {
  review_strategy: "either" | "time" | "count"
  review_days: number
  review_count: number
  habits: string
}

export function parseMemoryPolicy(value: unknown): MemoryPolicy | undefined {
  if (!value || typeof value !== "object") return
  const { review_strategy, review_days, review_count, habits } = value as MemoryPolicy
  const inRange = (number: number, min: number, max: number) =>
    Number.isInteger(number) && number >= min && number <= max
  if (!inRange(review_days, 1, 90) ||
      !inRange(review_count, 1, 100) || !["either", "time", "count"].includes(review_strategy) ||
      typeof habits !== "string" || habits.length > 4000) return
  return { review_strategy, review_days, review_count, habits: habits.trim() }
}

// undefined 表示等待下一条输入；0 表示可以立即处理这一批。
export function reviewDelay(policy: MemoryPolicy, count: number, oldestAtMs: number, nowMs: number): number | undefined {
  if (!count) return
  if (policy.review_strategy !== "time" && count >= policy.review_count) return 0
  if (policy.review_strategy !== "count") return Math.max(0, oldestAtMs + policy.review_days * 86_400_000 - nowMs)
}
