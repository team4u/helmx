/**
 * Generic `ScopedJsonMirrorRepo` + table-scoped plugin JSON repositories (`helmx_plugin_docs`,
 * `helmx_plugin_session_docs`, `helmx_plugin_kv`), sharing mirror validation, UPSERT/DELETE queuing,
 * and optional conversation secondary-index maintenance.
 */
import { compareCodeUnit, HelmxError } from '@helmx/protocol'
import { ENCRYPTED_RESET_DOC_PREFIX, ENCRYPTED_SESSION_DOC_PREFIX, encryptedSessionDocRecord, resetHandoffDigest } from '../../plugins/encrypted-session-doc.js'
import { IndexedRows, mirrorSql, parseStoredJson } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

interface JsonMirrorConfig<K extends readonly (string | number)[]> {
  readonly table: string
  readonly keyCols: readonly string[]
  readonly valueCol: string
  readonly label: (...keys: K) => string
  readonly convKeyIndex?: number
}

interface JsonRow { valueJson: string; updatedAt: number; conversationId?: number }

export class ScopedJsonMirrorRepo<K extends readonly (string | number)[]> extends IndexedRows<JsonRow> {
  constructor(queue: SqliteMirrorQueue, protected readonly cfg: JsonMirrorConfig<K>) {
    super(queue, mirrorSql(cfg.table, [...cfg.keyCols, cfg.valueCol, 'updated_at'], [], cfg.keyCols))
  }

  private indexValue(keys: K, valueJson: string, updatedAt: number): void {
    const { convKeyIndex } = this.cfg
    const conversationId = convKeyIndex === undefined ? undefined : keys[convKeyIndex] as number
    this.index(this.encodeKey(keys), { valueJson, updatedAt, conversationId })
  }

  protected encodeKey(keys: K): string {
    return keys.join('\0')
  }

  async load(): Promise<void> {
    const { keyCols, valueCol, label } = this.cfg
    const rows = await this.queue.db.all<Record<string, unknown>>(this.sql.select)
    for (const row of rows) {
      const keys = keyCols.map((c) => row[c]) as unknown as K
      const valueJson = row[valueCol] as string
      const updatedAt = (row['updated_at'] as number) ?? 0
      parseStoredJson<unknown>(label(...keys), valueJson)
      this.indexValue(keys, valueJson, updatedAt)
    }
  }

  getEntry(...keys: K): { valueJson: string; updatedAt: number } | undefined {
    const hit = this.rows.get(this.encodeKey(keys))
    return hit ? { valueJson: hit.valueJson, updatedAt: hit.updatedAt } : undefined
  }

  getJson(...keys: K): string | undefined {
    return this.rows.get(this.encodeKey(keys))?.valueJson
  }

  putEntry(keys: K, valueJson: string, options?: { prevalidated?: boolean; updatedAt?: number }): number {
    this.queue.assertWritable()
    if (options?.prevalidated !== true) parseStoredJson<unknown>(this.cfg.label(...keys), valueJson)
    const updatedAt = options?.updatedAt ?? Date.now()
    this.indexValue(keys, valueJson, updatedAt)
    this.queue.enqueue(() => this.queue.db.run(this.sql.upsert, ...keys, valueJson, updatedAt))
    return updatedAt
  }

  deleteEntry(...keys: K): boolean {
    this.queue.assertWritable()
    const { table, keyCols } = this.cfg
    const existed = this.remove(this.encodeKey(keys))
    const where = keyCols.map((c) => `${c} = ?`).join(' AND ')
    this.queue.enqueue(() => this.queue.db.run(`DELETE FROM ${table} WHERE ${where}`, ...keys))
    return existed
  }

  deleteByPrefix(prefix: string, sqlWhere: string, ...params: (string | number)[]): void {
    this.queue.assertWritable()
    for (const key of this.rows.keys()) if (key.startsWith(prefix)) this.remove(key)
    this.queue.enqueue(() => this.queue.db.run(`DELETE FROM ${this.cfg.table} WHERE ${sqlWhere}`, ...params))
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
    for (const key of [...this.rows.keys()]) {
      if (!key.startsWith(rowPrefix) || key.slice(rowPrefix.length).includes(':')) continue
      this.remove(key)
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

  private encryptedRows(addresses: Iterable<string>) {
    const docs = []
    for (const address of addresses) {
      const [pluginId, storageName] = address.split('\0') as [string, string, string]
      const staged = storageName.startsWith(ENCRYPTED_RESET_DOC_PREFIX)
      if (!staged && !storageName.startsWith(ENCRYPTED_SESSION_DOC_PREFIX)) continue
      const row = this.rows.get(address)!
      const data = encryptedSessionDocRecord(row.valueJson)
      const name = staged ? storageName.slice(ENCRYPTED_RESET_DOC_PREFIX.length + 65) : storageName.slice(ENCRYPTED_SESSION_DOC_PREFIX.length)
      if (staged && storageName !== `${ENCRYPTED_RESET_DOC_PREFIX}${data.handoff}:${name}`) {
        throw new HelmxError('encrypted_session_doc_invalid', 'Stored context handoff address is malformed.', 500)
      }
      docs.push({ pluginId, storageName, name, conversationId: row.conversationId!, staged, data })
    }
    return docs
  }

  encryptedContexts() { return this.encryptedRows(this.rows.keys()) }

  applyEncryptedReset(conversationId: number, entryId: number, model: readonly unknown[] | undefined): boolean {
    const docs = this.encryptedRows(this.byConv.get(conversationId) ?? [])
    const handoff = docs.some(doc => doc.staged) ? resetHandoffDigest(model) : undefined
    let changed = false
    for (const doc of docs) {
      if (doc.staged) continue
      this.delete(doc.pluginId, doc.storageName, conversationId)
      changed = true
    }
    for (const doc of docs) {
      if (!doc.staged || handoff === undefined || doc.data.handoff !== handoff || entryId <= doc.data.through) continue
      this.activate(doc, entryId)
      changed = true
    }
    return changed
  }

  activate(doc: ReturnType<PluginSessionDocRepo['encryptedContexts']>[number], entryId: number): void {
    this.put(doc.pluginId, ENCRYPTED_SESSION_DOC_PREFIX + doc.name, doc.conversationId, JSON.stringify({ ...doc.data, applied: entryId }))
    this.delete(doc.pluginId, doc.storageName, doc.conversationId)
  }

  listConversations(pluginId: string, name: string): number[] {
    const prefix = `${pluginId}\0${name}\0`
    const out: number[] = []
    for (const key of this.rows.keys()) {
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
    if (!this.rows.has(k)) return false
    return this.deleteEntry(pluginId, namespace, key)
  }

  list(
    pluginId: string,
    namespace: string,
    opts?: { prefix?: string; limit?: number; cursor?: string },
  ): { items: Array<{ key: string; valueJson: string; updatedAt: number }>; nextCursor?: string } {
    const nsPrefix = `${pluginId}\0${namespace}\0`
    const keys: string[] = []
    for (const fullKey of this.rows.keys()) {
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
      const entry = this.rows.get(`${nsPrefix}${key}`)!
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
