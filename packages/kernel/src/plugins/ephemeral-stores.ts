/** Disposable storage for plugin inspection and isolated PluginHost tests. */
import { compareCodeUnit, type PluginKvListOptions } from '@helmx/protocol'
import type { PluginDocStore, PluginSessionDocStore } from './doc-registry.js'
import type { PluginKvStore, PluginKvRawEntry } from './kv-registry.js'

export class EphemeralDocStore implements PluginDocStore {
  readonly store = new Map<string, unknown>()

  get<T>(key: string, initial: T): T {
    // The registry isolates the fallback with jsonClone. structuredClone has a lower depth limit.
    return this.store.has(key) ? structuredClone(this.store.get(key) as T) : initial
  }

  set<T>(key: string, value: T): void {
    this.store.set(key, structuredClone(value))
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.store.delete(key)
    }
  }

  async flush(): Promise<void> {}
}

/** Keep keys opaque. A namespace or plugin id must never alias a concatenated key. */
class NamespacedStore<K, V> {
  protected readonly data = new Map<string, Map<string, Map<K, V>>>()

  protected write(pluginId: string, name: string, key: K, value: V): void {
    let namespaces = this.data.get(pluginId)
    if (!namespaces) this.data.set(pluginId, namespaces = new Map())
    let entries = namespaces.get(name)
    if (!entries) namespaces.set(name, entries = new Map())
    entries.set(key, value)
  }

  delete(pluginId: string, name: string, key: K): boolean {
    const entries = this.data.get(pluginId)?.get(name)
    if (!entries?.delete(key)) return false
    if (!entries.size) this.clearNamespace(pluginId, name)
    return true
  }

  clearNamespace(pluginId: string, name: string): void {
    const namespaces = this.data.get(pluginId)
    if (namespaces?.delete(name) && !namespaces.size) this.deletePlugin(pluginId)
  }

  deletePlugin(pluginId: string): void { this.data.delete(pluginId) }
  async flush(): Promise<void> {}
}

export class EphemeralSessionDocStore extends NamespacedStore<number, string> implements PluginSessionDocStore {
  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.data.get(pluginId)?.get(name)?.get(conversationId)
  }

  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.write(pluginId, name, conversationId, valueJson)
  }

  listConversationIds(pluginId: string, name: string): number[] {
    return [...(this.data.get(pluginId)?.get(name)?.keys() ?? [])].sort((a, b) => a - b)
  }
}

export class EphemeralKvStore extends NamespacedStore<string, Omit<PluginKvRawEntry, 'key'>> implements PluginKvStore {
  constructor(protected readonly defaultListLimit = Infinity) { super() }

  get(pluginId: string, name: string, key: string) {
    const entry = this.data.get(pluginId)?.get(name)?.get(key)
    return entry && { ...entry }
  }

  put(pluginId: string, name: string, key: string, valueJson: string): number {
    const updatedAt = Date.now()
    this.write(pluginId, name, key, { valueJson, updatedAt })
    return updatedAt
  }

  list(pluginId: string, name: string, { prefix, cursor, limit = this.defaultListLimit }: PluginKvListOptions = {}) {
    const entries = this.data.get(pluginId)?.get(name)
    if (!entries) return { items: [] }
    const keys = [...entries.keys()]
      .filter(key => (prefix === undefined || key.startsWith(prefix)) && (cursor === undefined || compareCodeUnit(key, cursor) > 0))
      .sort(compareCodeUnit)
    const items = keys.slice(0, limit).map(key => ({ key, ...entries.get(key)! }))
    const last = items.at(-1)
    return { items, ...(keys.length > limit && last ? { nextCursor: last.key } : {}) }
  }
}
