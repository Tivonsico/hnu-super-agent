export const DEFAULT_MEMORY_POLICY = {
  note_delay_minutes: 0,
  review_strategy: "either",
  review_days: 7,
  review_count: 10,
  habits: "",
} as const

export type MemoryPolicy = {
  note_delay_minutes: number
  review_strategy: "either" | "time" | "count"
  review_days: number
  review_count: number
  habits: string
}

export function parseMemoryPolicy(value: unknown): MemoryPolicy | undefined {
  if (!value || typeof value !== "object") return
  const { note_delay_minutes, review_strategy, review_days, review_count, habits } = value as MemoryPolicy
  const inRange = (number: number, min: number, max: number) =>
    Number.isInteger(number) && number >= min && number <= max
  if (!inRange(note_delay_minutes, 0, 1440) || !inRange(review_days, 1, 90) ||
      !inRange(review_count, 1, 100) || !["either", "time", "count"].includes(review_strategy) ||
      typeof habits !== "string" || habits.length > 4000) return
  return { note_delay_minutes, review_strategy, review_days, review_count, habits: habits.trim() }
}
