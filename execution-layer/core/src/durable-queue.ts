import { setTimeout } from "node:timers/promises"
import type { Files } from "./files.ts"
import { KeyedSerial } from "./serial.ts"

export class DeferredJob extends Error {}

type QueueOptions<T> = {
  paused?: (id: string, job: T, error: unknown) => Promise<string | void>
}

export class DurableQueue<T extends object> {
  private accepting = new KeyedSerial()
  private work = new Map<string, Promise<void>>()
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

  async resume(ready?: (job: T) => Promise<boolean>): Promise<void> {
    for (const id of await this.files.recordIds(this.pending, true)) {
      if (await this.files.getRecord(this.done, id)) continue
      const job = await this.files.getRecord<T>(this.pending, id)
      if (job && (!ready || await ready(job))) await this.schedule(id, job)
    }
  }

  async canRetry(id: string, noticeId: string): Promise<boolean> {
    const pause = await this.files.getRecord<{ paused: boolean; noticeId?: string }>(this.paused, id)
    return pause?.paused === true && (!pause.noticeId || pause.noticeId === noticeId)
  }

  retry(id: string, noticeId: string): Promise<"OK" | "REPLAYED"> {
    return this.accepting.run("retry-" + id, async () => {
      if (!await this.canRetry(id, noticeId)) return "REPLAYED"
      // 暂停标记已写盘，等待上次派发从运行表退出后再排队。
      await this.work.get(id)
      const job = await this.files.getRecord<T>(this.pending, id)
      if (!job) throw new Error("paused job unavailable")
      await this.files.putRecord(this.paused, id, { paused: false })
      try {
        await this.schedule(id, job)
      } catch (error) {
        // 排队前读盘失败，保留同一通知的重试入口。
        await this.files.putRecord(this.paused, id, { paused: true, noticeId })
        throw error
      }
      return "OK"
    })
  }

  private async schedule(id: string, job: T): Promise<void> {
    if (this.closing.signal.aborted || this.work.has(id) || await this.files.getRecord(this.done, id) ||
        (await this.files.getRecord<{ paused: boolean }>(this.paused, id))?.paused || this.work.has(id)) return
    const task = this.run(id, job).finally(() => this.work.delete(id))
    this.work.set(id, task)
    void task.catch(error => console.warn(this.pending, id, error instanceof Error ? error.message : error))
  }

  private async run(id: string, job: T): Promise<void> {
    const delays = [250, 1000, 4000]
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
            const noticeId = await this.options.paused(id, job, error)
            await this.files.putRecord(this.paused, id, { paused: true, noticeId })
          }
          return
        }
        await setTimeout(delay, undefined, { signal: this.closing.signal }).catch(error => {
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
    return this.idle()
  }
}
