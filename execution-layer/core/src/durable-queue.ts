// A saved job survives process exit and closes only after dispatch succeeds.
import type { Files } from "./files.ts"

export class DurableQueue<T extends object> {
  private files: Files
  private dispatch: (id: string, job: T) => Promise<void>
  private pending: string
  private done: string
  private accepting: Promise<unknown> = Promise.resolve()
  private work = new Set<Promise<void>>()
  private scheduled = new Set<string>()
  private retries = new Map<string, ReturnType<typeof setTimeout>>()
  private stopped = false
  private readonly notBefore?: (job: T) => number

  constructor(files: Files, pending: string, done: string, dispatch: (id: string, job: T) => Promise<void>,
    notBefore?: (job: T) => number) {
    this.notBefore = notBefore
    this.files = files
    this.dispatch = dispatch
    this.pending = pending
    this.done = done
  }

  accept(id: string, job: T): Promise<"OK" | "REPLAYED"> {
    const result = this.accepting.then(async () => {
      const taken = await this.prepare(id, job)
      if (!await this.files.getRecord(this.done, id)) this.schedule(id, job)
      return taken.state === "fresh" ? "OK" as const : "REPLAYED" as const
    })
    this.accepting = result.catch(() => {})
    return result
  }

  async prepare(id: string, job: T) {
    const saved = await this.files.saveRecord(this.pending, id, job)
    if (saved.state === "conflict") throw new Error("conflicting job")
    return saved
  }

  async resume(ready?: (job: T) => Promise<boolean>, inWriteOrder = false): Promise<void> {
    for (const id of await this.files.recordIds(this.pending, inWriteOrder)) {
      if (await this.files.getRecord(this.done, id)) continue
      const job = await this.files.getRecord<T>(this.pending, id)
      if (job && (!ready || await ready(job))) this.schedule(id, job)
    }
  }

  private schedule(id: string, job: T): void {
    if (this.stopped || this.scheduled.has(id) || this.retries.has(id)) return
    const delay = this.notBefore ? this.notBefore(job) - Date.now() : 0
    if (delay > 0) {
      const timer = setTimeout(() => {
        this.retries.delete(id)
        this.schedule(id, job)
      }, delay)
      timer.unref()
      this.retries.set(id, timer)
      return
    }
    this.scheduled.add(id)
    const task = (async () => {
      try {
        if (this.stopped || await this.files.getRecord(this.done, id)) return
        await this.dispatch(id, job)
        await this.files.putRecord(this.done, id, job)
      } catch (error) {
        console.warn(this.pending + " dispatch pending", id, error instanceof Error ? error.message : "dispatch failed")
        if (!this.stopped) {
          const timer = setTimeout(() => {
            this.retries.delete(id)
            this.schedule(id, job)
          }, 5000)
          timer.unref()
          this.retries.set(id, timer)
        }
      } finally {
        this.scheduled.delete(id)
      }
    })()
    this.work.add(task)
    void task.then(() => this.work.delete(task))
  }

  isWaitingToRetry(id: string): boolean { return this.retries.has(id) }

  async idle(): Promise<void> {
    await this.accepting
    while (this.work.size) await Promise.all(this.work)
  }

  stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
    return this.idle()
  }
}
