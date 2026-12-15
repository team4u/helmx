/**
 * Generic `ScopedJsonMirrorRepo` + table-scoped plugin JSON repositories (`helmx_plugin_docs`,
 * `helmx_plugin_session_docs`, `helmx_plugin_kv`), sharing mirror validation, UPSERT/DELETE queuing,
 * and optional conversation secondary-index maintenance.
 */
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { compareCodeUnit } from '@helmx/protocol'
import { addConvIndex, parseStoredJson, removeConvIndex } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

interface JsonMirrorConfig<K extends readonly (string | number)[]> {
  readonly table: string
  readonly keyCols: readonly string[]
  readonly valueCol: string
  readonly label: (...keys: K) => string
  readonly convKeyIndex?: number
}

export class ScopedJsonMirrorRepo<K extends readonly (string | number)[]> {
  protected readonly entries = new Map<string, { valueJson: string; updatedAt: number }>()
  protected readonly byConv = new Map<number, Set<string>>()

  constructor(
    protected readonly queue: SqliteMirrorQueue,
    protected readonly cfg: JsonMirrorConfig<K>,
  ) {}

  protected encodeKey(keys: K): string {
    return keys.join('\0')
  }

  async load(): Promise<void> {
    const { table, keyCols, valueCol, label, convKeyIndex } = this.cfg
    const rows = await this.queue.db.all<Record<string, unknown>>(
      `SELECT ${keyCols.join(', ')}, ${valueCol}, updated_at FROM ${table}`,
    )
    for (const row of rows) {
      const keys = keyCols.map((c) => row[c]) as unknown as K
      const valueJson = row[valueCol] as string
      const updatedAt = (row['updated_at'] as number) ?? 0
      parseStoredJson<unknown>(label(...keys), valueJson)
      const k = this.encodeKey(keys)
      this.entries.set(k, { valueJson, updatedAt })
      if (convKeyIndex !== undefined) addConvIndex(this.byConv, keys[convKeyIndex] as number, k)
    }
  }

  getEntry(...keys: K): { valueJson: string; updatedAt: number } | undefined {
    const hit = this.entries.get(this.encodeKey(keys))
    return hit ? { valueJson: hit.valueJson, updatedAt: hit.updatedAt } : undefined
  }

  getJson(...keys: K): string | undefined {
    return this.entries.get(this.encodeKey(keys))?.valueJson
  }

  putEntry(keys: K, valueJson: string, options?: { prevalidated?: boolean; updatedAt?: number }): number {
    this.queue.assertWritable()
    const { table, keyCols, valueCol, label, convKeyIndex } = this.cfg
    if (options?.prevalidated !== true) parseStoredJson<unknown>(label(...keys), valueJson)
    const updatedAt = options?.updatedAt ?? Date.now()
    const k = this.encodeKey(keys)
    this.entries.set(k, { valueJson, updatedAt })
    if (convKeyIndex !== undefined) addConvIndex(this.byConv, keys[convKeyIndex] as number, k)
    const cols = [...keyCols, valueCol, 'updated_at']
    const placeholders = cols.map(() => '?').join(', ')
    this.queue.enqueue(() =>
      this.queue.db.run(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
         ON CONFLICT(${keyCols.join(', ')}) DO UPDATE SET ${valueCol}=excluded.${valueCol}, updated_at=excluded.updated_at`,
        ...keys,
        valueJson,
        updatedAt,
      ),
    )
    return updatedAt
  }

  deleteEntry(...keys: K): boolean {
    this.queue.assertWritable()
    const { table, keyCols, convKeyIndex } = this.cfg
    const k = this.encodeKey(keys)
    const existed = this.entries.delete(k)
    if (convKeyIndex !== undefined) removeConvIndex(this.byConv, keys[convKeyIndex] as number, k)
    const where = keyCols.map((c) => `${c} = ?`).join(' AND ')
    this.queue.enqueue(() => this.queue.db.run(`DELETE FROM ${table} WHERE ${where}`, ...keys))
    return existed
  }

  deleteByPrefix(prefix: string, sqlWhere: string, ...params: (string | number)[]): void {
    this.queue.assertWritable()
    const { table, convKeyIndex } = this.cfg
    for (const k of [...this.entries.keys()]) {
      if (!k.startsWith(prefix)) continue
      this.entries.delete(k)
      if (convKeyIndex !== undefined) {
        const convId = Number(k.split('\0')[convKeyIndex])
        if (Number.isSafeInteger(convId)) removeConvIndex(this.byConv, convId, k)
      }
    }
    this.queue.enqueue(() => this.queue.db.run(`DELETE FROM ${table} WHERE ${sqlWhere}`, ...params))
  }

  deleteByConversationInMemory(conversationId: number): void {
    const keys = this.byConv.get(conversationId)
    if (keys === undefined) return
    for (const k of keys) this.entries.delete(k)
    this.byConv.delete(conversationId)
  }

  deleteByConversationInTx(tx: SqliteExecutor, conversationId: number): Promise<void> {
    return tx.run(`DELETE FROM ${this.cfg.table} WHERE conversation_id = ?`, conversationId)
  }
}

export class PluginDocRepo extends ScopedJsonMirrorRepo<readonly [string, string]> {
  constructor(queue: SqliteMirrorQueue) {
    super(queue, {
      table: 'helmx_plugin_docs',
      keyCols: ['plugin_id', 'name'],
      valueCol: 'value',
      label: (pluginId, name) => `helmx_plugin_docs#${pluginId}:${name}.value`,
    })
  }

  get(pluginId: string, name: string): string | undefined {
    return this.getJson(pluginId, name)
  }

  put(pluginId: string, name: string, valueJson: string, options?: { prevalidated?: boolean }): void {
    this.putEntry([pluginId, name], valueJson, options)
  }

  /** Match exact `__global` docs belonging to `pluginId` (no extra colon in remainder). */
  deleteGlobalPluginDocs(pluginId: string): void {
    this.queue.assertWritable()
    const prefix = `${pluginId}:`
    const rowPrefix = `__global\0${prefix}`
    for (const key of [...this.entries.keys()]) {
      if (!key.startsWith(rowPrefix) || key.slice(rowPrefix.length).includes(':')) continue
      this.entries.delete(key)
    }
    this.queue.enqueue(() =>
      this.queue.db.run(
        `DELETE FROM helmx_plugin_docs
         WHERE plugin_id = '__global' AND substr(name, 1, ?) = ? AND instr(substr(name, ?), ':') = 0`,
        prefix.length,
        prefix,
        prefix.length + 1,
      ),
    )
  }
}

export class PluginSessionDocRepo extends ScopedJsonMirrorRepo<readonly [string, string, number]> {
  constructor(queue: SqliteMirrorQueue) {
    super(queue, {
      table: 'helmx_plugin_session_docs',
      keyCols: ['plugin_id', 'name', 'conversation_id'],
      valueCol: 'value',
      label: (pluginId, name, convId) => `helmx_plugin_session_docs#${pluginId}:${name}#${convId}.value`,
      convKeyIndex: 2,
    })
  }

  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.getJson(pluginId, name, conversationId)
  }

  put(pluginId: string, name: string, conversationId: number, valueJson: string, options?: { prevalidated?: boolean }): void {
    this.putEntry([pluginId, name, conversationId], valueJson, options)
  }

  delete(pluginId: string, name: string, conversationId: number): void {
    this.deleteEntry(pluginId, name, conversationId)
  }

  deleteByPlugin(pluginId: string): void {
    this.deleteByPrefix(`${pluginId}\0`, 'plugin_id = ?', pluginId)
  }

  listConversations(pluginId: string, name: string): number[] {
    const prefix = `${pluginId}\0${name}\0`
    const out: number[] = []
    for (const key of this.entries.keys()) {
      if (!key.startsWith(prefix)) continue
      const convId = Number(key.slice(prefix.length))
      if (Number.isSafeInteger(convId) && convId > 0) out.push(convId)
    }
    return out.sort((a, b) => a - b)
  }
}

export class PluginKvRepo extends ScopedJsonMirrorRepo<readonly [string, string, string]> {
  constructor(queue: SqliteMirrorQueue) {
    super(queue, {
      table: 'helmx_plugin_kv',
      keyCols: ['plugin_id', 'namespace', 'key'],
      valueCol: 'value_json',
      label: (pluginId, ns, key) => `helmx_plugin_kv#${pluginId}:${ns}/${key}.value_json`,
    })
  }

  get(pluginId: string, namespace: string, key: string): { valueJson: string; updatedAt: number } | undefined {
    return this.getEntry(pluginId, namespace, key)
  }

  put(pluginId: string, namespace: string, key: string, valueJson: string, options?: { prevalidated?: boolean; updatedAt?: number }): number {
    return this.putEntry([pluginId, namespace, key], valueJson, options)
  }

  deleteKey(pluginId: string, namespace: string, key: string): boolean {
    this.queue.assertWritable()
    const k = this.encodeKey([pluginId, namespace, key])
    if (!this.entries.has(k)) return false
    return this.deleteEntry(pluginId, namespace, key)
  }

  list(
    pluginId: string,
    namespace: string,
    opts?: { prefix?: string; limit?: number; cursor?: string },
  ): { items: Array<{ key: string; valueJson: string; updatedAt: number }>; nextCursor?: string } {
    const nsPrefix = `${pluginId}\0${namespace}\0`
    const keys: string[] = []
    for (const fullKey of this.entries.keys()) {
      if (!fullKey.startsWith(nsPrefix)) continue
      const key = fullKey.slice(nsPrefix.length)
      if (opts?.prefix !== undefined && !key.startsWith(opts.prefix)) continue
      if (opts?.cursor !== undefined && compareCodeUnit(key, opts.cursor) <= 0) continue
      keys.push(key)
    }
    keys.sort(compareCodeUnit)
    const hasMore = opts?.limit !== undefined && keys.length > opts.limit
    const pageKeys = hasMore ? keys.slice(0, opts.limit) : keys
    const items = pageKeys.map((key) => {
      const entry = this.entries.get(`${nsPrefix}${key}`)!
      return { key, valueJson: entry.valueJson, updatedAt: entry.updatedAt }
    })
    return { items, ...(hasMore && items.length > 0 ? { nextCursor: items[items.length - 1]!.key } : {}) }
  }

  clearNamespace(pluginId: string, namespace: string): void {
    this.deleteByPrefix(`${pluginId}\0${namespace}\0`, 'plugin_id = ? AND namespace = ?', pluginId, namespace)
  }

  deletePlugin(pluginId: string): void {
    this.deleteByPrefix(`${pluginId}\0`, 'plugin_id = ?', pluginId)
  }
}
