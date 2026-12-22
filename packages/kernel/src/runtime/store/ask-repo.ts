/**
 * `AskRepo`: table-scoped mirror, per-conversation secondary index, and structural validators
 * (`parseStoredAskSpec`, `parseStoredAskResult`) for `helmx_asks`.
 */
import { HelmxError, isPlainObject, type AskResponse, type AskSpec } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { isValidAskStatus, normalizeAskResponse, normalizeAskSpec, validateAskAnswer } from '../ask-validation.js'
import { addConvIndex, parseStoredJson, removeConvIndex } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export interface AskRow {
  id: string
  conversationId: number
  ownerPluginId?: string
  specJson: string
  status: 'pending' | 'answered' | 'cancelled' | 'superseded'
  resultJson?: string
  expectedStateSeq?: number
  createdAt: number
  settledAt?: number
}

export class AskRepo {
  private readonly asks = new Map<string, AskRow>()
  private readonly asksByConv = new Map<number, Set<string>>()

  constructor(private readonly queue: SqliteMirrorQueue) {}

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
    }>(
      'SELECT id, conversation_id, owner_plugin_id, spec, status, result, expected_state_seq, created_at, settled_at FROM helmx_asks',
    )) {
      if (!isValidAskStatus(row.status)) {
        throw new HelmxError(
          'store_data_corrupted',
          `Persisted data corrupted (helmx_asks#${row.id}.status): invalid ask status '${String(row.status)}'`,
          500,
          { id: row.id, status: row.status },
        )
      }
      const spec = parseStoredAskSpec(`helmx_asks#${row.id}.spec`, row.spec, {
        id: row.id,
        conversationId: row.conversation_id,
        status: row.status,
        expectedStateSeq: row.expected_state_seq ?? undefined,
      })
      parseStoredAskResult(`helmx_asks#${row.id}.result`, row.result ?? undefined, spec)
      this.asks.set(row.id, {
        id: row.id,
        conversationId: row.conversation_id,
        ownerPluginId: row.owner_plugin_id ?? undefined,
        specJson: row.spec,
        status: row.status,
        resultJson: row.result ?? undefined,
        expectedStateSeq: row.expected_state_seq ?? undefined,
        createdAt: row.created_at,
        settledAt: row.settled_at ?? undefined,
      })
      addConvIndex(this.asksByConv, row.conversation_id, row.id)
    }
  }

  list(status?: string): AskRow[] {
    return [...this.asks.values()]
      .filter((a) => (status ? a.status === status : true))
      .map((a) => ({ ...a }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  listByConversation(conversationId: number, status?: string): AskRow[] {
    const ids = this.asksByConv.get(conversationId)
    if (ids === undefined || ids.size === 0) return []
    const out: AskRow[] = []
    for (const id of ids) {
      const row = this.asks.get(id)
      if (row === undefined || (status !== undefined && row.status !== status)) continue
      out.push({ ...row })
    }
    return out.sort((a, b) => a.createdAt - b.createdAt)
  }

  countByConversation(conversationId: number, status?: string): number {
    const ids = this.asksByConv.get(conversationId)
    if (ids === undefined || ids.size === 0) return 0
    if (status === undefined) return ids.size
    let count = 0
    for (const id of ids) {
      if (this.asks.get(id)?.status === status) count += 1
    }
    return count
  }

  get(id: string): AskRow | undefined {
    const row = this.asks.get(id)
    return row ? { ...row } : undefined
  }

  earliestPendingCreatedAt(conversationId: number): number | undefined {
    const ids = this.asksByConv.get(conversationId)
    if (ids === undefined || ids.size === 0) return undefined
    let earliest: number | undefined
    for (const id of ids) {
      const row = this.asks.get(id)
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
    const spec = parseStoredAskSpec(`helmx_asks#${row.id}.spec`, row.specJson, {
      id: row.id,
      conversationId: row.conversationId,
      status: row.status,
      expectedStateSeq: row.expectedStateSeq,
    })
    parseStoredAskResult(`helmx_asks#${row.id}.result`, row.resultJson, spec)
    const prev = this.asks.get(row.id)
    if (prev !== undefined && prev.conversationId !== row.conversationId) {
      removeConvIndex(this.asksByConv, prev.conversationId, row.id)
    }
    this.asks.set(row.id, row)
    addConvIndex(this.asksByConv, row.conversationId, row.id)
    this.queue.enqueue(() =>
      this.queue.db.run(
        `INSERT INTO helmx_asks (id, conversation_id, owner_plugin_id, spec, status, result, expected_state_seq, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           conversation_id=excluded.conversation_id,
           owner_plugin_id=excluded.owner_plugin_id,
           spec=excluded.spec,
           status=excluded.status,
           result=excluded.result,
           expected_state_seq=excluded.expected_state_seq,
           created_at=excluded.created_at,
           settled_at=excluded.settled_at`,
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
    for (const id of this.asksByConv.get(conversationId) ?? []) {
      const row = this.asks.get(id)
      if (row?.status === 'pending' && row.expectedStateSeq === previous) this.asks.set(id, { ...row, expectedStateSeq: next })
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
    const row = this.asks.get(id)
    if (row?.status !== 'pending') return false
    this.asks.delete(id)
    removeConvIndex(this.asksByConv, row.conversationId, id)
    this.queue.enqueue(() => this.queue.db.run('DELETE FROM helmx_asks WHERE id = ?', id))
    return true
  }

  deleteByConversationInMemory(conversationId: number): void {
    const askIds = this.asksByConv.get(conversationId)
    if (askIds === undefined) return
    for (const askId of askIds) this.asks.delete(askId)
    this.asksByConv.delete(conversationId)
  }

  deleteByConversationInTx(tx: SqliteExecutor, conversationId: number): Promise<void> {
    return tx.run('DELETE FROM helmx_asks WHERE conversation_id = ?', conversationId)
  }
}

export function parseStoredAskSpec(
  what: string,
  raw: string,
  expected: { id: string; conversationId: number; status: AskRow['status']; expectedStateSeq?: number },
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
