import { setTimeout as sleep } from "node:timers/promises"
import type { Files } from "./files.ts"
import { KeyedSerial } from "./serial.ts"

export class DeferredJob extends Error {}

type QueueOptions<T> = {
  paused?: (id: string, job: T, error: unknown) => Promise<void>
  retryDelays?: readonly number[]
  readyAfter?: (job: T) => number
}

export class DurableQueue<T extends object> {
  private accepting = new KeyedSerial()
  private work = new Map<string, Promise<void>>()
  private scheduled = new Map<string, ReturnType<typeof setTimeout>>()
  private closing = new AbortController()
  private paused: string

  constructor(
    files: Files,
    pending: string,
    done: string,
    dispatch: (id: string, job: T) => Promise<void>,
    options: QueueOptions<T> = {},
  ) {
    this.files = files
    this.pending = pending
    this.done = done
    this.dispatch = dispatch
    this.options = options
    this.paused = pending + "-paused"
  }

  private files: Files
  private pending: string
  private done: string
  private dispatch: (id: string, job: T) => Promise<void>
  private options: QueueOptions<T>

  accept(id: string, job: T): Promise<"OK" | "REPLAYED"> {
    return this.accepting.run("accept", async () => {
      const saved = await this.prepare(id, job)
      await this.schedule(id, job)
      return saved.state === "fresh" ? "OK" : "REPLAYED"
    })
  }

  async prepare(id: string, job: T) {
    const saved = await this.files.saveRecord(this.pending, id, job, true)
    if (saved.state === "conflict") throw new Error("conflicting job")
    return saved
  }

  async resume(ready?: (job: T, id: string) => Promise<boolean>): Promise<void> {
    for (const id of await this.files.recordIds(this.pending, true)) {
      if (await this.files.getRecord(this.done, id)) continue
      const job = await this.files.getRecord<T>(this.pending, id)
      if (job && (!ready || await ready(job, id))) await this.schedule(id, job)
    }
  }

  async retry(id: string): Promise<void> {
    const job = await this.files.getRecord<T>(this.pending, id)
    if (!job) return
    await this.work.get(id)
    await this.files.putRecord(this.paused, id, { paused: false })
    await this.schedule(id, job)
  }

  private async schedule(id: string, job: T): Promise<void> {
    const scheduled = () => this.closing.signal.aborted || this.work.has(id) || this.scheduled.has(id)
    if (scheduled() || await this.files.getRecord(this.done, id) ||
        (await this.files.getRecord<{ paused: boolean }>(this.paused, id))?.paused || scheduled()) return
    const delay = this.options.readyAfter?.(job) ?? 0
    if (delay > 0) {
      const timer = setTimeout(() => {
        this.scheduled.delete(id)
        void this.schedule(id, job).catch(error => console.warn(this.pending, id, error))
      }, delay)
      timer.unref()
      this.scheduled.set(id, timer)
      return
    }
    const task = this.run(id, job).finally(() => this.work.delete(id))
    this.work.set(id, task)
    void task.catch(error => console.warn(this.pending, id, error instanceof Error ? error.message : error))
  }

  private async run(id: string, job: T): Promise<void> {
    const delays = this.options.retryDelays ?? [250, 1000, 4000]
    for (let attempt = 0; !this.closing.signal.aborted; attempt++) {
      try {
        await this.dispatch(id, job)
        await this.files.putRecord(this.done, id, job)
        return
      } catch (error) {
        if (this.closing.signal.aborted) return
        const delay = delays[attempt]
        if (error instanceof DeferredJob || delay === undefined) {
          if (this.options.paused) {
            await this.options.paused(id, job, error)
            await this.files.putRecord(this.paused, id, { paused: true })
          }
          return
        }
        await sleep(delay, undefined, { signal: this.closing.signal }).catch(error => {
          if (!this.closing.signal.aborted) throw error
        })
      }
    }
  }

  get busy(): boolean { return this.work.size > 0 }

  async idle(): Promise<void> {
    await this.accepting.idle()
    while (this.work.size) await Promise.allSettled(this.work.values())
  }

  stop(): Promise<void> {
    this.closing.abort()
    for (const timer of this.scheduled.values()) clearTimeout(timer)
    this.scheduled.clear()
    return this.idle()
  }
}
