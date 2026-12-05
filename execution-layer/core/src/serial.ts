export class KeyedSerial {
  private pending = new Map<string, Promise<void>>()

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(key) ?? Promise.resolve()).then(action)
    const settled = result.then(() => {}, () => {})
    this.pending.set(key, settled)
    try { return await result }
    finally { if (this.pending.get(key) === settled) this.pending.delete(key) }
  }

  async idle(key?: string): Promise<void> {
    if (key !== undefined) {
      while (this.pending.has(key)) await this.pending.get(key)
      return
    }
    while (this.pending.size) await Promise.all(this.pending.values())
  }
}
