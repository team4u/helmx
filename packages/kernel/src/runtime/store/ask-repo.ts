/**
 * `AskRepo`: table-scoped mirror, per-conversation secondary index, and structural validators
 * (`parseStoredAskSpec`, `parseStoredAskResult`) for `helmx_asks`.
 */
import { HelmxError, isPlainObject, type AskResponse, type AskSpec } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { isValidAskStatus, normalizeAskResponse, normalizeAskSpec, validateAskAnswer } from '../ask-validation.js'
import { ConversationRows, parseStoredJson } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export interface AskRow extends Pick<AskSpec, 'id' | 'conversationId' | 'ownerPluginId' | 'status' | 'expectedStateSeq' | 'createdAt'> {
  specJson: string
  resultJson?: string
  settledAt?: number
}

export class AskRepo extends ConversationRows<AskRow> {
  constructor(queue: SqliteMirrorQueue) {
    super(queue, 'helmx_asks', {
      id: 'id', conversationId: 'conversation_id', ownerPluginId: 'owner_plugin_id', specJson: 'spec', status: 'status',
      resultJson: 'result', expectedStateSeq: 'expected_state_seq', createdAt: 'created_at', settledAt: 'settled_at',
    })
  }

  protected validate(row: AskRow, loading: boolean): void {
    const { id, status } = row
    if (!isValidAskStatus(status)) {
      if (loading) throw new HelmxError('store_data_corrupted',
        `Persisted data corrupted (helmx_asks#${id}.status): invalid ask status '${String(status)}'`, 500, { id, status })
      throw new HelmxError('validation_error', `Invalid ask status: ${String(status)}`, 400, { id, status })
    }
    parseStoredAskResult(`helmx_asks#${id}.result`, row.resultJson, parseAskSpecRow(row))
  }

  list(status?: string): AskRow[] {
    return this.snapshot(undefined, status ? (row) => row.status === status : undefined)
  }

  listByConversation(conversationId: number, status?: string): AskRow[] {
    return this.snapshot(conversationId, status === undefined ? undefined : (row) => row.status === status)
  }

  countByConversation(conversationId: number, status?: string): number {
    if (status === undefined) return this.byConv.get(conversationId)?.size ?? 0
    let count = 0
    for (const row of this.matching(conversationId)) if (row.status === status) count++
    return count
  }

  earliestPendingCreatedAt(conversationId: number): number | undefined {
    let earliest: number | undefined
    for (const row of this.matching(conversationId)) {
      if (row.status === 'pending' && (earliest === undefined || row.createdAt < earliest)) earliest = row.createdAt
    }
    return earliest
  }

  advancePendingWatermarksInMemory(conversationId: number, previous: number, next: number): void {
    for (const row of this.matching(conversationId)) {
      if (row.status === 'pending' && row.expectedStateSeq === previous) this.index(row.id, { ...row, expectedStateSeq: next })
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
    this.remove(id)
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
