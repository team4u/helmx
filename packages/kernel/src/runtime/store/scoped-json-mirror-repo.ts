import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import type { HelmxDatabase } from '../sqlite.js'
import { compareCodeUnit, HelmxError } from '@helmx/protocol'
import { ENCRYPTED_RESET_DOC_PREFIX, ENCRYPTED_SESSION_DOC_PREFIX, encryptedSessionDocRecord, resetHandoffDigest } from '../../plugins/encrypted-session-doc.js'
import { mirrorSql, parseStoredJson } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

interface JsonMirrorConfig<K extends readonly (string | number)[]> {
  readonly table: string
  readonly keyCols: readonly string[]
  readonly valueCol: string
  readonly label: (...keys: K) => string
}

interface JsonRow { valueJson: string; updatedAt: number }

export class ScopedJsonMirrorRepo<K extends readonly (string | number)[]> {
  protected readonly rows = new Map<string, JsonRow>()
  private readonly sql
  constructor(protected readonly queue: SqliteMirrorQueue, protected readonly cfg: JsonMirrorConfig<K>) {
    this.sql = mirrorSql(cfg.table, [...cfg.keyCols, cfg.valueCol, 'updated_at'], [], cfg.keyCols)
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
      this.rows.set(this.encodeKey(keys), { valueJson, updatedAt })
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
    this.rows.set(this.encodeKey(keys), { valueJson, updatedAt })
    this.queue.enqueue(() => this.queue.db.run(this.sql.upsert, ...keys, valueJson, updatedAt))
    return updatedAt
  }

  deleteEntry(...keys: K): boolean {
    this.queue.assertWritable()
    const { table, keyCols } = this.cfg
    const existed = this.rows.delete(this.encodeKey(keys))
    const where = keyCols.map((c) => `${c} = ?`).join(' AND ')
    this.queue.enqueue(() => this.queue.db.run(`DELETE FROM ${table} WHERE ${where}`, ...keys))
    return existed
  }

  deleteByPrefix(prefix: string, sqlWhere: string, ...params: (string | number)[]): void {
    this.queue.assertWritable()
    for (const key of this.rows.keys()) if (key.startsWith(prefix)) this.rows.delete(key)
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
      this.rows.delete(key)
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

const sessionSql = mirrorSql('helmx_plugin_session_docs', ['plugin_id', 'name', 'conversation_id', 'value', 'updated_at'], [],
  ['plugin_id', 'name', 'conversation_id'])
const sessionLabel = (pluginId: string, name: string, id: number) => `helmx_plugin_session_docs#${pluginId}:${name}#${id}.value`
type SessionRow = [pluginId: string, name: string, id: number, value: string]

// A document definition usually spans many conversations. Group by definition so each row only
// needs a numeric key and its JSON, and a cascade visits definitions instead of historical rows.
export class PluginSessionDocRepo {
  private readonly docs = new Map<string, Map<string, Map<number, string>>>()
  // Staged resets have a distinct storage name for every handoff, unlike registered documents.
  private readonly staged = new Map<number, Map<string, Map<string, string>>>()
  constructor(private readonly queue: SqliteMirrorQueue) {}

  private index(pluginId: string, name: string, id: number, value: string): void {
    if (name.startsWith(ENCRYPTED_RESET_DOC_PREFIX)) {
      let pending = this.staged.get(id)
      if (!pending) this.staged.set(id, pending = new Map())
      let records = pending.get(pluginId)
      if (!records) pending.set(pluginId, records = new Map())
      records.set(name, value)
      return
    }
    let plugin = this.docs.get(pluginId)
    if (!plugin) this.docs.set(pluginId, plugin = new Map())
    let doc = plugin.get(name)
    if (!doc) plugin.set(name, doc = new Map())
    doc.set(id, value)
  }

  load(db: HelmxDatabase['db']): Promise<void> {
    return db.readRows<SessionRow>('SELECT plugin_id, name, conversation_id, value FROM helmx_plugin_session_docs', ([pluginId, name, id, value]) => {
      parseStoredJson(sessionLabel(pluginId, name, id), value)
      this.index(pluginId, name, id, value)
    })
  }

  get(pluginId: string, name: string, conversationId: number): string | undefined {
    if (name.startsWith(ENCRYPTED_RESET_DOC_PREFIX)) return this.staged.get(conversationId)?.get(pluginId)?.get(name)
    return this.docs.get(pluginId)?.get(name)?.get(conversationId)
  }

  stage(pluginId: string, name: string, conversationId: number, valueJson: string) {
    this.queue.assertWritable()
    const now = Date.now()
    return {
      write: (tx: SqliteExecutor) => tx.run(sessionSql.upsert, pluginId, name, conversationId, valueJson, now),
      publish: () => this.index(pluginId, name, conversationId, valueJson),
    }
  }

  put(pluginId: string, name: string, conversationId: number, valueJson: string, options?: { prevalidated?: boolean }): void {
    if (!options?.prevalidated) parseStoredJson(sessionLabel(pluginId, name, conversationId), valueJson)
    const doc = this.stage(pluginId, name, conversationId, valueJson)
    doc.publish()
    this.queue.enqueue(() => doc.write(this.queue.db))
  }

  private remove(pluginId: string, name: string, id: number) {
    if (name.startsWith(ENCRYPTED_RESET_DOC_PREFIX)) {
      const pending = this.staged.get(id)
      if (!pending) return
      const records = pending.get(pluginId)
      if (records?.delete(name) && !records.size) pending.delete(pluginId)
      if (!pending.size) this.staged.delete(id)
      return
    }
    const plugin = this.docs.get(pluginId)
    if (!plugin) return
    const doc = plugin.get(name)
    if (doc?.delete(id) && !doc.size) plugin.delete(name)
    if (!plugin.size) this.docs.delete(pluginId)
  }

  delete(pluginId: string, name: string, conversationId: number): void {
    this.queue.assertWritable()
    this.remove(pluginId, name, conversationId)
    this.queue.enqueue(() => this.queue.db.run('DELETE FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?', pluginId, name, conversationId))
  }

  deleteByPlugin(pluginId: string): void {
    this.queue.assertWritable()
    this.docs.delete(pluginId)
    for (const [id, pending] of this.staged) if (pending.delete(pluginId) && !pending.size) this.staged.delete(id)
    this.queue.enqueue(() => this.queue.db.run('DELETE FROM helmx_plugin_session_docs WHERE plugin_id = ?', pluginId))
  }

  deleteByConversationInMemory(id: number) {
    this.staged.delete(id)
    for (const [pluginId, docs] of this.docs) for (const name of docs.keys()) this.remove(pluginId, name, id)
  }

  deleteByConversationInTx(tx: SqliteExecutor, id: number) {
    return tx.run('DELETE FROM helmx_plugin_session_docs WHERE conversation_id = ?', id)
  }

  private encryptedRows(onlyId?: number) {
    const docs = []
    for (const [pluginId, plugin] of this.docs) for (const [storageName, values] of plugin) {
      if (!storageName.startsWith(ENCRYPTED_SESSION_DOC_PREFIX)) continue
      const name = storageName.slice(ENCRYPTED_SESSION_DOC_PREFIX.length)
      for (const conversationId of onlyId === undefined ? values.keys() : [onlyId]) {
        const value = values.get(conversationId)
        if (value !== undefined) docs.push({ pluginId, storageName, name, conversationId, staged: false, data: encryptedSessionDocRecord(value) })
      }
    }
    for (const conversationId of onlyId === undefined ? this.staged.keys() : [onlyId]) {
      const pending = this.staged.get(conversationId)
      if (!pending) continue
      for (const [pluginId, records] of pending) for (const [storageName, value] of records) {
        const name = storageName.slice(ENCRYPTED_RESET_DOC_PREFIX.length + 65)
        const data = encryptedSessionDocRecord(value)
        if (storageName !== `${ENCRYPTED_RESET_DOC_PREFIX}${data.handoff}:${name}`) {
          throw new HelmxError('encrypted_session_doc_invalid', 'Stored context handoff address is malformed.', 500)
        }
        docs.push({ pluginId, storageName, name, conversationId, staged: true, data })
      }
    }
    return docs
  }

  encryptedContexts() { return this.encryptedRows() }

  applyEncryptedReset(conversationId: number, entryId: number, model: readonly unknown[] | undefined): boolean {
    const docs = this.encryptedRows(conversationId)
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
    const ids = name.startsWith(ENCRYPTED_RESET_DOC_PREFIX)
      ? [...this.staged.keys()].filter(id => this.staged.get(id)!.get(pluginId)?.has(name))
      : [...(this.docs.get(pluginId)?.get(name)?.keys() ?? [])]
    return ids.filter(id => Number.isSafeInteger(id) && id > 0).sort((a, b) => a - b)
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
