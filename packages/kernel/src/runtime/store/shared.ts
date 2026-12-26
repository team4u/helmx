/**
 * Shared validation and secondary-index helpers for `HelmxStore` table repositories.
 */

import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import type { SqliteMirrorQueue } from './write-queue.js'
import { HelmxError } from '@helmx/protocol'

/** Validate persisted JSON: fails explicitly on corruption (with location context) rather than falling back to empty values. */
export function parseStoredJson<T>(what: string, raw: string): T {
  if (typeof raw !== 'string') {
    throw new HelmxError(
      'store_data_corrupted',
      `Persisted data corrupted (${what}): expected JSON string, got ${raw === null ? 'null' : typeof raw}`,
      500,
      { what },
    )
  }
  try {
    return JSON.parse(raw) as T
  } catch (cause) {
    throw new HelmxError(
      'store_data_corrupted',
      `Persisted data corrupted (${what}): JSON parse failed: ${String(cause)}`,
      500,
      { what, raw: raw.slice(0, 200), cause: String(cause) },
    )
  }
}

export function parseStoredStringArray(what: string, raw: string): string[] {
  const parsed = parseStoredJson<unknown>(what, raw)
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new HelmxError(
      'store_data_corrupted',
      `Persisted data corrupted (${what}): expected JSON array of strings`,
      500,
      { what, raw: raw.slice(0, 200) },
    )
  }
  return parsed
}

/** Identifiers come exclusively from the repository declaration. Runtime values stay bound. */
export function mirrorSql(table: string, columns: readonly string[], immutable: readonly string[] = [], keys: readonly string[] = ['id']) {
  const updates = columns.filter(name => !keys.includes(name) && !immutable.includes(name))
  return {
    select: `SELECT ${columns.join(', ')} FROM ${table}`,
    upsert: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT(${keys.join(', ')}) DO UPDATE SET ${updates.map(name => `${name}=excluded.${name}`).join(', ')}`,
    table,
  }
}

/** All conversation-scoped mirrors change primary and secondary keys together, including during load. */
export abstract class IndexedRows<Row extends { conversationId?: number }> {
  protected readonly rows = new Map<string, Row>()
  protected readonly byConv = new Map<number, Set<string>>()
  constructor(protected readonly queue: SqliteMirrorQueue, protected readonly sql: ReturnType<typeof mirrorSql>) {}

  protected index(key: string, row: Row): void {
    const previous = this.rows.get(key)?.conversationId
    if (previous !== undefined && previous !== row.conversationId) this.unlink(key, previous)
    this.rows.set(key, row)
    if (row.conversationId === undefined || row.conversationId === previous) return
    const keys = this.byConv.get(row.conversationId) ?? new Set<string>()
    keys.add(key)
    this.byConv.set(row.conversationId, keys)
  }

  private unlink(key: string, id: number): void {
    const keys = this.byConv.get(id)
    if (keys?.delete(key) && !keys.size) this.byConv.delete(id)
  }

  protected remove(key: string): boolean {
    const id = this.rows.get(key)?.conversationId
    if (id !== undefined) this.unlink(key, id)
    return this.rows.delete(key)
  }

  deleteByConversationInMemory(conversationId: number): void {
    for (const id of this.byConv.get(conversationId) ?? []) this.rows.delete(id)
    this.byConv.delete(conversationId)
  }

  deleteByConversationInTx(tx: SqliteExecutor, conversationId: number): Promise<void> {
    return tx.run(`DELETE FROM ${this.sql.table} WHERE conversation_id = ?`, conversationId)
  }
}

/** Ask and artifact rows have a global id and one conversation owner. */
export abstract class ConversationRows<
  Row extends Partial<Record<keyof Row, string | number>> & { id: string; conversationId: number; createdAt: number },
> extends IndexedRows<Row> {
  private readonly fields: (keyof Row)[]
  private readonly select: string

  constructor(queue: SqliteMirrorQueue, table: string, columns: Record<keyof Row, string>, immutable?: string[]) {
    const fields = Object.keys(columns) as (keyof Row)[]
    super(queue, mirrorSql(table, fields.map(key => columns[key]), immutable))
    this.fields = fields
    this.select = `SELECT ${fields.map(key => `${columns[key]} AS ${String(key)}`).join(', ')} FROM ${table}`
  }

  protected abstract validate(row: Row, loading: boolean): void

  async load(): Promise<void> {
    type Stored = { [K in keyof Row]-?: Row[K] | null }
    for (const stored of await this.queue.db.all<Stored>(this.select)) {
      const row = Object.fromEntries(this.fields.map(key => [key, stored[key] ?? undefined])) as Row
      this.validate(row, true)
      this.index(row.id, row)
    }
  }

  put(input: Row): void {
    this.queue.assertWritable()
    const row = { ...input }
    this.validate(row, false)
    this.index(row.id, row)
    const values: Partial<Record<keyof Row, string | number>> = row
    const params = this.fields.map(key => values[key] ?? null)
    this.queue.enqueue(() => this.queue.db.run(this.sql.upsert, ...params))
  }

  get(id: string): Row | undefined {
    const row = this.rows.get(id)
    return row && { ...row }
  }

  protected *matching(conversationId?: number, include?: (row: Row) => boolean) {
    const ids = conversationId === undefined ? this.rows.keys() : this.byConv.get(conversationId)
    for (const id of ids ?? []) {
      const row = this.rows.get(id)
      if (row && (!include || include(row))) yield row
    }
  }

  protected snapshot(conversationId?: number, include?: (row: Row) => boolean): Row[] {
    return Array.from(this.matching(conversationId, include), row => ({ ...row })).sort((a, b) => a.createdAt - b.createdAt)
  }
}
