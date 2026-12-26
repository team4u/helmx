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

export function addConvIndex(index: Map<number, Set<string>>, conversationId: number, key: string): void {
  let set = index.get(conversationId)
  if (set === undefined) {
    set = new Set()
    index.set(conversationId, set)
  }
  set.add(key)
}

export function removeConvIndex(index: Map<number, Set<string>>, conversationId: number, key: string): void {
  const set = index.get(conversationId)
  if (set === undefined) return
  set.delete(key)
  if (set.size === 0) index.delete(conversationId)
}

/** Identifiers come exclusively from the repository declaration. Runtime values stay bound. */
export function mirrorSql(table: string, columns: readonly string[], immutable: readonly string[] = []) {
  const updates = columns.filter((name) => name !== 'id' && !immutable.includes(name))
  return {
    select: `SELECT ${columns.join(', ')} FROM ${table}`,
    upsert: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${updates.map((name) => `${name}=excluded.${name}`).join(', ')}`,
    table,
  }
}

/** Ask and artifact rows have a global id and one conversation owner. */
export abstract class ConversationRows<Row extends { id: string; conversationId: number; createdAt: number }> {
  protected readonly rows = new Map<string, Row>()
  protected readonly byConv = new Map<number, Set<string>>()
  constructor(protected readonly queue: SqliteMirrorQueue, protected readonly sql: ReturnType<typeof mirrorSql>) {}

  protected index(row: Row): void {
    const previous = this.rows.get(row.id)
    if (previous && previous.conversationId !== row.conversationId) removeConvIndex(this.byConv, previous.conversationId, row.id)
    this.rows.set(row.id, row)
    addConvIndex(this.byConv, row.conversationId, row.id)
  }

  get(id: string): Row | undefined {
    const row = this.rows.get(id)
    return row && { ...row }
  }

  protected snapshot(conversationId?: number, include?: (row: Row) => boolean): Row[] {
    const ids = conversationId === undefined ? this.rows.keys() : this.byConv.get(conversationId)
    if (!ids) return []
    const result: Row[] = []
    for (const id of ids) {
      const row = this.rows.get(id)
      if (row && (!include || include(row))) result.push({ ...row })
    }
    return result.sort((a, b) => a.createdAt - b.createdAt)
  }

  deleteByConversationInMemory(conversationId: number): void {
    for (const id of this.byConv.get(conversationId) ?? []) this.rows.delete(id)
    this.byConv.delete(conversationId)
  }

  deleteByConversationInTx(tx: SqliteExecutor, conversationId: number): Promise<void> {
    return tx.run(`DELETE FROM ${this.sql.table} WHERE conversation_id = ?`, conversationId)
  }
}
