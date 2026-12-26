/** In-memory `PluginDocStore` fixture shared by kernel and sibling package tests. */
import { EphemeralDocStore } from '../plugins/ephemeral-stores.js'

export class MemoryDocStore extends EphemeralDocStore {
  readonly writes: string[] = []
  flushCount = 0

  override set<T>(key: string, value: T): void {
    super.set(key, value)
    this.writes.push(key)
  }

  override async flush(): Promise<void> {
    this.flushCount += 1
  }

  clear(): void {
    this.store.clear()
    this.writes.length = 0
    this.flushCount = 0
  }

  has(key: string): boolean {
    return this.store.has(key)
  }

  peek<T = unknown>(key: string): T | undefined {
    return this.store.has(key) ? structuredClone(this.store.get(key) as T) : undefined
  }

  keys(): string[] {
    return [...this.store.keys()]
  }
}
