/**
 * `AskRepo`: table-scoped mirror, per-conversation secondary index, and structural validators
 * (`parseStoredAskSpec`, `parseStoredAskResult`) for `helmx_asks`.
 */
import { HelmxError, isPlainObject, type AskResponse, type AskSpec } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { isValidAskStatus, normalizeAskResponse, normalizeAskSpec, validateAskAnswer } from '../ask-validation.js'
import { ConversationRows, mirrorSql, parseStoredJson, removeConvIndex } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export interface AskRow extends Pick<AskSpec, 'id' | 'conversationId' | 'ownerPluginId' | 'status' | 'expectedStateSeq' | 'createdAt'> {
  specJson: string
  resultJson?: string
  settledAt?: number
}

const sql = mirrorSql('helmx_asks', [
  'id', 'conversation_id', 'owner_plugin_id', 'spec', 'status', 'result', 'expected_state_seq', 'created_at', 'settled_at',
])

export class AskRepo extends ConversationRows<AskRow> {
  constructor(queue: SqliteMirrorQueue) { super(queue, sql) }

  async load(): Promise<void> {
    for (const row of await this.queue.db.all<{
      id: string
      conversation_id: number
      owner_plugin_id: string | null
      spec: string
      status: string
      result: string | null
      expected_state_seq: number | null
      created_at: number
      settled_at: number | null
    }>(sql.select)) {
      if (!isValidAskStatus(row.status)) {
        throw new HelmxError(
          'store_data_corrupted',
          `Persisted data corrupted (helmx_asks#${row.id}.status): invalid ask status '${String(row.status)}'`,
          500,
          { id: row.id, status: row.status },
        )
      }
      const loaded: AskRow = {
        id: row.id,
        conversationId: row.conversation_id,
        ownerPluginId: row.owner_plugin_id ?? undefined,
        specJson: row.spec,
        status: row.status,
        resultJson: row.result ?? undefined,
        expectedStateSeq: row.expected_state_seq ?? undefined,
        createdAt: row.created_at,
        settledAt: row.settled_at ?? undefined,
      }
      this.indexRow(loaded)
    }
  }

  private indexRow(row: AskRow): void {
    const spec = parseAskSpecRow(row)
    parseStoredAskResult(`helmx_asks#${row.id}.result`, row.resultJson, spec)
    this.index(row)
  }

  list(status?: string): AskRow[] {
    return this.snapshot(undefined, status ? (row) => row.status === status : undefined)
  }

  listByConversation(conversationId: number, status?: string): AskRow[] {
    return this.snapshot(conversationId, status === undefined ? undefined : (row) => row.status === status)
  }

  countByConversation(conversationId: number, status?: string): number {
    const ids = this.byConv.get(conversationId)
    if (ids === undefined || ids.size === 0) return 0
    if (status === undefined) return ids.size
    let count = 0
    for (const id of ids) {
      if (this.rows.get(id)?.status === status) count += 1
    }
    return count
  }

  earliestPendingCreatedAt(conversationId: number): number | undefined {
    const ids = this.byConv.get(conversationId)
    if (ids === undefined || ids.size === 0) return undefined
    let earliest: number | undefined
    for (const id of ids) {
      const row = this.rows.get(id)
      if (row !== undefined && row.status === 'pending' && (earliest === undefined || row.createdAt < earliest)) {
        earliest = row.createdAt
      }
    }
    return earliest
  }

  put(input: AskRow): void {
    this.queue.assertWritable()
    const row = { ...input }
    if (!isValidAskStatus(row.status)) {
      throw new HelmxError('validation_error', `Invalid ask status: ${String(row.status)}`, 400, {
        id: row.id,
        status: row.status,
      })
    }
    this.indexRow(row)
    this.queue.enqueue(() =>
      this.queue.db.run(
        sql.upsert,
        row.id,
        row.conversationId,
        row.ownerPluginId ?? null,
        row.specJson,
        row.status,
        row.resultJson ?? null,
        row.expectedStateSeq ?? null,
        row.createdAt,
        row.settledAt ?? null,
      ),
    )
  }

  advancePendingWatermarksInMemory(conversationId: number, previous: number, next: number): void {
    for (const id of this.byConv.get(conversationId) ?? []) {
      const row = this.rows.get(id)
      if (row?.status === 'pending' && row.expectedStateSeq === previous) this.rows.set(id, { ...row, expectedStateSeq: next })
    }
  }

  advancePendingWatermarksInTx(tx: SqliteExecutor, conversationId: number, previous: number, next: number): Promise<void> {
    return tx.run(
      'UPDATE helmx_asks SET expected_state_seq = ? WHERE conversation_id = ? AND status = ? AND expected_state_seq = ?',
      next, conversationId, 'pending', previous,
    )
  }

  deletePending(id: string): boolean {
    this.queue.assertWritable()
    const row = this.rows.get(id)
    if (row?.status !== 'pending') return false
    this.rows.delete(id)
    removeConvIndex(this.byConv, row.conversationId, id)
    this.queue.enqueue(() => this.queue.db.run('DELETE FROM helmx_asks WHERE id = ?', id))
    return true
  }
}

export function parseAskSpecRow(row: AskRow): AskSpec {
  return parseStoredAskSpec(`helmx_asks#${row.id}.spec`, row.specJson, row)
}

export function parseStoredAskSpec(
  what: string,
  raw: string,
  expected: Pick<AskRow, 'id' | 'conversationId' | 'status' | 'expectedStateSeq'>,
): AskSpec {
  const parsed = parseStoredJson<unknown>(what, raw)
  const fail: (reason: string) => never = (reason) => {
    throw new HelmxError('store_data_corrupted', `Persisted data corrupted (${what}): ${reason}`, 500, {
      what,
    })
  }
  if (!isPlainObject(parsed)) return fail('expected JSON object for AskSpec')
  if (typeof parsed.id !== 'string' || parsed.id.length === 0) fail('missing or invalid spec.id')
  if (parsed.id !== expected.id) fail(`spec.id '${parsed.id}' does not match row id '${expected.id}'`)
  if (!isValidAskStatus(parsed.status)) fail(`invalid spec.status '${String(parsed.status)}'`)
  if (parsed.status !== expected.status) {
    fail(`spec.status '${parsed.status}' does not match row status '${expected.status}'`)
  }
  if (!Number.isInteger(parsed.conversationId) || parsed.conversationId !== expected.conversationId) {
    fail(
      `spec.conversationId '${String(parsed.conversationId)}' is missing or does not match row conversationId ${expected.conversationId}`,
    )
  }
  if (typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt)) {
    fail('missing or invalid spec.createdAt')
  }
  if (expected.expectedStateSeq !== undefined) {
    if (!Number.isSafeInteger(expected.expectedStateSeq) || expected.expectedStateSeq < 0) {
      fail('invalid row expectedStateSeq')
    }
    if (parsed.expectedStateSeq === undefined) {
      fail(`row expectedStateSeq ${expected.expectedStateSeq} present without spec.expectedStateSeq`)
    }
  }
  if (parsed.expectedStateSeq !== undefined) {
    if (typeof parsed.expectedStateSeq !== 'number' || !Number.isSafeInteger(parsed.expectedStateSeq) || parsed.expectedStateSeq < 0) {
      fail('invalid spec.expectedStateSeq')
    }
    if (expected.expectedStateSeq === undefined) {
      return fail(`spec.expectedStateSeq ${parsed.expectedStateSeq} missing from row expectedStateSeq`)
    }
    if (expected.expectedStateSeq < parsed.expectedStateSeq) {
      fail(`row expectedStateSeq ${expected.expectedStateSeq} is below spec.expectedStateSeq ${parsed.expectedStateSeq}`)
    }
  }
  try {
    return normalizeAskSpec(parsed, false) as unknown as AskSpec
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'invalid AskDoc')
  }
}

function parseStoredAskResult(what: string, raw: string | undefined, spec: AskSpec): Pick<AskResponse, 'answers' | 'decision'> | undefined {
  try {
    if (spec.status !== 'answered' && raw === undefined) return undefined
    if (spec.status !== 'answered' || raw === undefined) throw new Error('result does not match the AskDoc status')
    const parsed = normalizeAskResponse(parseStoredJson<unknown>(what, raw))
    if (parsed.expectedStateSeq !== undefined) throw new Error('stored result contains expectedStateSeq')
    return validateAskAnswer(spec, parsed)
  } catch (error) {
    throw new HelmxError('store_data_corrupted', `Persisted data corrupted (${what}): ${error instanceof Error ? error.message : 'invalid AskDoc result'}`, 500, { what })
  }
}
