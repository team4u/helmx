/** In-memory `PluginDocStore` fixture shared by kernel and sibling package tests. */
import type { PluginDocStore } from '../plugins/index.js'

export class MemoryDocStore implements PluginDocStore {
  readonly store = new Map<string, unknown>()
  readonly writes: string[] = []
  flushCount = 0

  get<T>(key: string, initial: T): T {
    return this.store.has(key) ? structuredClone(this.store.get(key) as T) : structuredClone(initial)
  }

  set<T>(key: string, value: T): void {
    this.store.set(key, structuredClone(value))
    this.writes.push(key)
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.store.delete(key)
    }
  }

  async flush(): Promise<void> {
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
