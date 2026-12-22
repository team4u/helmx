/**
 * AskService: AskDoc lifecycle + atomic CAS check against persisted watermark and live conversation stateChangeSeq.
 */
import type { AskCreateSpec, AskResponse, AskListFilter, AskResult, AskSpec } from '@helmx/protocol'
import { HelmxError, isPlainObject } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'

import { normalizeAskResponse, normalizeAskSpec, validateAskAnswer } from './ask-validation.js'
import { parseStoredAskSpec, type AskRow } from './store/ask-repo.js'
import type { HelmxStore } from './store.js'

type WaiterOutcome = Omit<AskResult, 'id'> | { failure: unknown }

export class AskService {
  private readonly store: HelmxStore
  private readonly waiters = new Map<string, Array<(outcome: WaiterOutcome) => void>>()
  private readonly onEvent: (type: string, payload: unknown) => void
  private readonly onConvPendingChanged: (conversationId: number) => void
  private readonly validateConversation?: (conversationId: number) => boolean | Promise<boolean>
  private readonly assertWritable: () => void
  private readonly redact: (text: string) => string

  constructor(options: {
    store: HelmxStore
    onEvent: (type: string, payload: unknown) => void
    onConvPendingChanged: (conversationId: number) => void
    validateConversation?: (conversationId: number) => boolean | Promise<boolean>
    assertWritable?: () => void
    redact?: (text: string) => string
  }) {
    this.store = options.store
    this.onEvent = options.onEvent
    this.onConvPendingChanged = options.onConvPendingChanged
    this.validateConversation = options.validateConversation
    this.assertWritable = options.assertWritable ?? (() => {})
    this.redact = options.redact ?? ((text) => text)
  }

  listAsks(filter?: string | AskListFilter): AskSpec[] {
    const rows =
      filter === undefined
        ? this.store.listAsks()
        : typeof filter === 'string'
          ? this.store.listAsks(filter)
          : filter.conversationId !== undefined
            ? this.store.listAsksByConversation(filter.conversationId, filter.status)
            : this.store.listAsks(filter.status)
    return rows.map(parseAskSpecRow)
  }

  listPendingByConversation(conversationId: number): AskSpec[] {
    return this.store.listAsksByConversation(conversationId, 'pending').map(parseAskSpecRow)
  }

  pendingCount(conversationId: number): number {
    return this.store.countAsksByConversation(conversationId, 'pending')
  }

  getAsk(id: string): AskSpec | undefined {
    const row = this.store.getAsk(id)
    return row ? parseAskSpecRow(row) : undefined
  }

  async createAsk(spec: AskCreateSpec): Promise<AskResult> {
    this.assertWritable()
    if (!isPlainObject(spec)) throw new HelmxError('validation_error', 'AskDoc spec must be an object')
    const redactedSpec = normalizeAskSpec(spec as unknown as Record<string, unknown>, true, this.redact) as unknown as Omit<AskSpec, 'id' | 'status' | 'createdAt'> & { id?: string }
    if (this.validateConversation && !(await this.validateConversation(redactedSpec.conversationId))) {
      throw new HelmxError('not_found', `conversation not found: ${redactedSpec.conversationId}`, 404)
    }
    const id = redactedSpec.id ?? randomUUID()
    const existing = this.store.getAsk(id)
    if (existing !== undefined) {
      const safeId = this.redact(id)
      throw new HelmxError(
        'ask_id_conflict',
        `AskDoc ID '${safeId}' already exists (status ${existing.status}); cannot overwrite existing approval`,
        409,
        { askId: safeId, existingStatus: existing.status },
      )
    }
    const createdAt = Date.now()
    const full: AskSpec = {
      ...redactedSpec,
      id,
      status: 'pending',
      createdAt,
      expectedStateSeq: redactedSpec.expectedStateSeq,
    }

    // Waiters register before any visible side effects so synchronous cancel/answer in event callbacks still settles.
    let push!: (outcome: WaiterOutcome) => void
    const settled = new Promise<AskResult>((resolve, reject) => {
      let done = false
      push = (outcome: WaiterOutcome) => {
        if (done) return
        done = true
        const current = this.waiters.get(id)
        if (current) {
          const index = current.indexOf(push)
          if (index >= 0) current.splice(index, 1)
          if (current.length === 0) this.waiters.delete(id)
        }
        if ('failure' in outcome) return reject(outcome.failure)
        resolve({ id, ...outcome })
      }
      const list = this.waiters.get(id) ?? []
      list.push(push)
      this.waiters.set(id, list)
    })

    void (async () => {
      try {
        this.store.putAsk({
          id,
          conversationId: redactedSpec.conversationId,
          ownerPluginId: redactedSpec.ownerPluginId,
          specJson: JSON.stringify(full),
          status: 'pending',
          expectedStateSeq: redactedSpec.expectedStateSeq,
          createdAt,
        })
        await this.store.flushPublic()
        this.onConvPendingChanged(redactedSpec.conversationId)
        await this.store.flushPublic()
        if (this.store.getAsk(id)?.status === 'pending') this.onEvent('ask.upsert', full)
      } catch (error) {
        push({ failure: error })
      }
    })()
    return settled
  }

  async answerAsk(id: string, input: AskResponse): Promise<AskSpec> {
    this.assertWritable()
    const response = normalizeAskResponse(input, this.redact)
    const { expectedStateSeq } = response
    const row = this.requirePendingRow(id)
    const spec = parseAskSpecRow(row)
    const declaredWatermark = spec.expectedStateSeq

    if (expectedStateSeq !== undefined && declaredWatermark !== undefined && expectedStateSeq !== declaredWatermark) {
      throw new HelmxError(
        'ask_state_conflict',
        `expectedStateSeq=${expectedStateSeq} does not match persisted AskDoc watermark ${declaredWatermark} (stale client view)`,
        409,
        { askId: id, clientSeq: expectedStateSeq, storedSeq: declaredWatermark },
      )
    }

    const conv = this.store.getConv(row.conversationId)
    if (declaredWatermark !== undefined && conv !== undefined) {
      if (conv.stateChangeSeq > (row.expectedStateSeq ?? declaredWatermark)) {
        return this.settle(id, 'superseded')
      }
    } else if (expectedStateSeq !== undefined && conv !== undefined && conv.stateChangeSeq !== expectedStateSeq) {
      throw new HelmxError(
        'ask_state_conflict',
        `expectedStateSeq=${expectedStateSeq} does not match current conversation stateChangeSeq ${conv.stateChangeSeq} (stale client view)`,
        409,
        { askId: id, clientSeq: expectedStateSeq, currentSeq: conv.stateChangeSeq },
      )
    }

    return this.settle(id, 'answered', validateAskAnswer(spec, response, this.redact))
  }

  cancelAsk(id: string, reason: 'cancelled' | 'superseded' = 'cancelled'): Promise<AskSpec> {
    this.assertWritable()
    this.requirePendingRow(id)
    return this.settle(id, reason)
  }

  async reconcileAfterRestart(): Promise<void> {
    this.assertWritable()
    for (const ask of this.listAsks('pending')) {
      if (this.store.getAsk(ask.id)?.status !== 'pending') continue
      if (ask.cancelOnRestart === true) {
        await this.settle(ask.id, 'superseded')
        continue
      }
      this.onEvent('notification', {
        level: 'warning',
        title: 'Pending AskDoc remaining after restart',
        body: `AskDoc ${this.redact(ask.id)} (conversation ${ask.conversationId}) did not settle before process restart and remains pending for manual action`,
        conversationId: ask.conversationId,
      })
    }
  }

  async cancelByConversation(conversationId: number, reason: 'cancelled' | 'superseded' = 'cancelled'): Promise<void> {
    this.assertWritable()
    await Promise.all(this.listPendingByConversation(conversationId).map((ask) => this.settle(ask.id, reason)))
  }

  private requirePendingRow(id: string): AskRow {
    const row = this.store.getAsk(id)
    if (!row) throw new HelmxError('not_found', `AskDoc not found: ${this.redact(id)}`, 404)
    if (row.status !== 'pending') {
      throw new HelmxError('ask_already_settled', `AskDoc is already in ${row.status} state`, 409)
    }
    return row
  }

  private async settle(
    id: string,
    status: 'answered' | 'cancelled' | 'superseded',
    response?: Pick<AskResponse, 'answers' | 'decision'>,
  ): Promise<AskSpec> {
    const row = this.requirePendingRow(id)
    try {
      const spec = parseAskSpecRow(row)
      const settledSpec: AskSpec = { ...spec, status }
      const result = { status, ...(response ?? { answers: {} }) }
      this.store.putAsk({
        ...row,
        status,
        specJson: JSON.stringify(settledSpec),
        resultJson: response !== undefined ? JSON.stringify(response) : undefined,
        settledAt: Date.now(),
      })
      await this.store.flushPublic()
      this.onConvPendingChanged(spec.conversationId)
      await this.store.flushPublic()
      this.onEvent('ask.resolved', { askId: id, ...result })
      const waiters = this.waiters.get(id) ?? []
      this.waiters.delete(id)
      for (const waiter of waiters) waiter(result)
      return settledSpec
    } catch (error) {
      const waiters = this.waiters.get(id) ?? []
      this.waiters.delete(id)
      for (const waiter of waiters) waiter({ failure: error })
      throw error
    }
  }
}

function parseAskSpecRow(row: AskRow): AskSpec {
  return parseStoredAskSpec(`helmx_asks#${row.id}.spec`, row.specJson, {
    id: row.id,
    conversationId: row.conversationId,
    status: row.status,
    expectedStateSeq: row.expectedStateSeq,
  })
}
