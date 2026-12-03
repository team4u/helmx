/** In-memory `PluginDocStore` fixture shared by kernel and sibling package (`@helmx/hub-http`) HTTP tests. */
import type { PluginDocStore } from '../plugins/index.js'

export class MemoryDocStore implements PluginDocStore {
  readonly store = new Map<string, unknown>()

  get<T>(key: string, initial: T): T {
    return this.store.has(key) ? (structuredClone(this.store.get(key)) as T) : initial
  }

  set<T>(key: string, value: T): void {
    this.store.set(key, structuredClone(value))
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.store.delete(key)
    }
  }

  async flush(): Promise<void> {}
}
