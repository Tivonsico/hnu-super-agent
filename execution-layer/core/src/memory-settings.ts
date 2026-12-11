import type { CommittedNote, Files } from "./files.ts"

type MemoryPolicy = {
  note_delay_minutes: number
  review_strategy: "either" | "time" | "count"
  review_days: number
  review_count: number
  habits: string
}

const defaults: MemoryPolicy = { note_delay_minutes: 0, review_strategy: "either", review_days: 7, review_count: 10, habits: "" }
const day = 86_400_000

export class MemorySettings {
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private useDefaults = false
  private files: Files
  private now: () => number
  private check: () => Promise<void>

  constructor(files: Files, now: () => number, check: () => Promise<void>) {
    this.files = files
    this.now = now
    this.check = check
  }

  async read(): Promise<MemoryPolicy> {
    return { ...defaults, ...await this.files.getRecord<MemoryPolicy>("memory-settings", "policy") }
  }

  activateDefaults() {
    this.useDefaults = true
  }

  async save(body: unknown) {
    if (!validPolicy(body)) return { code: "INVALID_INPUT" } as const
    await this.files.putRecord("memory-settings", "policy", body)
    await this.check()
    return { code: "OK", policy: body } as const
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }

  async selectNotes(notes: CommittedNote[]): Promise<CommittedNote[]> {
    clearTimeout(this.timer)
    const saved = await this.files.getRecord<MemoryPolicy>("memory-settings", "policy")
    if (!saved && !this.useDefaults) return notes
    const policy = saved ?? defaults
    const reviews = await this.files.listRecords<{ state: string; note_ids: string[] }>("memory-review")
    if (reviews.some(review => review.state === "pending")) return notes
    const reviewed = new Set(reviews.filter(review => review.state === "completed").flatMap(review => review.note_ids))
    const pending = notes.filter(note => !reviewed.has(note.note_id))
    if (!pending.length) return []
    const { review_strategy, review_count, review_days } = policy
    const wait = Date.parse(pending[0].committed_at) + review_days * day - this.now()
    if ((review_strategy !== "time" && pending.length >= review_count) || (review_strategy !== "count" && wait <= 0))
      return pending
    if (review_strategy !== "count" && !this.stopped) {
      this.timer = setTimeout(() => { void this.check() }, Math.min(wait, 2_147_483_647))
      this.timer.unref()
    }
    return []
  }
}

function validPolicy(body: unknown): body is MemoryPolicy {
  if (!body || typeof body !== "object" || Object.keys(body).length !== Object.keys(defaults).length) return false
  const { note_delay_minutes, review_strategy, review_days, review_count, habits } = body as MemoryPolicy
  return inRange(note_delay_minutes, 0, 1440) && inRange(review_days, 1, 90) && inRange(review_count, 1, 100)
    && (review_strategy === "count" || review_strategy === "time" || review_strategy === "either")
    && typeof habits === "string"
}

function inRange(value: number, min: number, max: number) {
  return Number.isInteger(value) && value >= min && value <= max
}
