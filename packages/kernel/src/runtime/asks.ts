/**
 * AskService: AskDoc lifecycle + atomic CAS check against persisted watermark and live conversation stateChangeSeq.
 */
import type { AskCreateSpec, AskResponse, AskListFilter, AskResult, AskSpec } from '@helmx/protocol'
import { HelmxError, isPlainObject } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { createKeyedMutex } from '@helmx/env-io'

import { AskSecretError, normalizeAskResponse, normalizeAskSpec, validateAskAnswer } from './ask-validation.js'
import { parseStoredAskSpec, type AskRow } from './store/ask-repo.js'
import type { HelmxStore } from './store.js'

type WaiterOutcome = Omit<AskResult, 'id'> | { failure: unknown }

export class AskService {
  private readonly store: HelmxStore
  private readonly admission = createKeyedMutex<number>()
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
    return rows.flatMap((row) => this.publicAsk(row) ?? [])
  }

  listPendingByConversation(conversationId: number): AskSpec[] {
    return this.listAsks({ conversationId, status: 'pending' })
  }

  listPendingIds(conversationId: number): string[] {
    return this.store.listAsksByConversation(conversationId, 'pending').map((row) => row.id)
  }

  pendingCount(conversationId: number): number {
    return this.store.countAsksByConversation(conversationId, 'pending')
  }

  getAsk(id: string): AskSpec | undefined {
    const row = this.store.getAsk(id)
    return row ? this.publicAsk(row) : undefined
  }

  conversationIdOfAsk(id: string): number | undefined {
    return this.store.getAsk(id)?.conversationId
  }

  private publicAsk(row: AskRow): AskSpec | undefined {
    const spec = parseAskSpecRow(row)
    try { return this.checkCurrentSecrets(spec) }
    catch (error) {
      if (error instanceof AskSecretError) return undefined
      throw error
    }
  }

  private checkCurrentSecrets(spec: AskSpec): AskSpec {
    return normalizeAskSpec(spec as unknown as Record<string, unknown>, false, this.redact) as unknown as AskSpec
  }

  withInputAdmission<T>(conversationId: number, operation: () => Promise<T>): Promise<T> {
    return this.admission.run(conversationId, operation)
  }

  async createAsk(spec: AskCreateSpec, signal?: AbortSignal): Promise<AskResult> {
    this.assertWritable()
    if (!isPlainObject(spec)) throw new HelmxError('validation_error', 'AskDoc spec must be an object')
    const redactedSpec = normalizeAskSpec(spec as unknown as Record<string, unknown>, true, this.redact) as unknown as Omit<AskSpec, 'id' | 'status' | 'createdAt'> & { id?: string }
    const id = redactedSpec.id ?? randomUUID()
    const existing = this.store.getAsk(id)
    if (existing !== undefined || this.waiters.has(id)) {
      const safeId = this.redact(id)
      const existingStatus = existing?.status ?? 'pending'
      throw new HelmxError(
        'ask_id_conflict',
        `AskDoc ID '${safeId}' already exists (status ${existingStatus}); cannot overwrite existing approval`,
        409,
        { askId: safeId, existingStatus },
      )
    }
    const createdAt = Date.now()
    const full = this.checkCurrentSecrets({
      ...redactedSpec,
      id,
      status: 'pending',
      createdAt,
    })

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
        resolve({ id: this.redact(id), ...outcome })
      }
      const list = this.waiters.get(id) ?? []
      list.push(push)
      this.waiters.set(id, list)
    })

    void this.admission.run(full.conversationId, async () => {
      let persisted = false
      try {
        if (this.validateConversation && !(await this.validateConversation(full.conversationId))) {
          throw new HelmxError('not_found', `conversation not found: ${full.conversationId}`, 404)
        }
        signal?.throwIfAborted()
        this.store.putAsk({
          id,
          conversationId: full.conversationId,
          ownerPluginId: full.ownerPluginId,
          specJson: JSON.stringify(full),
          status: 'pending',
          expectedStateSeq: full.expectedStateSeq,
          createdAt,
        })
        await this.store.flushPublic()
        persisted = true
        this.onConvPendingChanged(full.conversationId)
        await this.store.flushPublic()
        const pending = this.store.getAsk(id)
        if (pending?.status === 'pending') this.onEvent('ask.upsert', this.checkCurrentSecrets(full))
      } catch (error) {
        try {
          if (persisted && this.store.error === undefined && this.store.deletePendingAsk(id)) {
            await this.store.flushPublic()
            this.onConvPendingChanged(full.conversationId)
            await this.store.flushPublic()
            this.onEvent('ask.resolved', { askId: this.redact(id), status: 'cancelled', answers: {} })
          }
        } catch (cleanupError) {
          push({ failure: cleanupError })
          return
        }
        push({ failure: error })
      }
    })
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
        { askId: this.redact(id), clientSeq: expectedStateSeq, storedSeq: declaredWatermark },
      )
    }

    const conv = this.store.getConv(row.conversationId)
    if (declaredWatermark !== undefined && conv !== undefined) {
      const activeWatermark = row.expectedStateSeq ?? declaredWatermark
      if (conv.stateChangeSeq > activeWatermark) {
        await this.settle(id, 'superseded')
        throw new HelmxError(
          'ask_state_conflict',
          'Conversation state advanced before the answer was submitted. The AskDoc was superseded.',
          409,
          { askId: this.redact(id), storedSeq: declaredWatermark, currentSeq: conv.stateChangeSeq, status: 'superseded' },
        )
      }
    } else if (expectedStateSeq !== undefined && conv !== undefined && conv.stateChangeSeq !== expectedStateSeq) {
      throw new HelmxError(
        'ask_state_conflict',
        `expectedStateSeq=${expectedStateSeq} does not match current conversation stateChangeSeq ${conv.stateChangeSeq} (stale client view)`,
        409,
        { askId: this.redact(id), clientSeq: expectedStateSeq, currentSeq: conv.stateChangeSeq },
      )
    }

    const safeSpec = this.checkCurrentSecrets(spec)
    await this.settle(id, 'answered', validateAskAnswer(safeSpec, response, this.redact))
    return this.checkCurrentSecrets({ ...safeSpec, status: 'answered' })
  }

  cancelAsk(id: string, reason: 'cancelled' | 'superseded' = 'cancelled'): Promise<void> {
    this.assertWritable()
    return this.settle(id, reason)
  }

  async reconcileAfterRestart(): Promise<void> {
    this.assertWritable()
    for (const row of this.store.listAsks('pending')) {
      if (this.store.getAsk(row.id)?.status !== 'pending') continue
      const ask = this.publicAsk(row)
      if (ask === undefined || ask.cancelOnRestart === true) {
        await this.settle(row.id, 'superseded')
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
    await Promise.all(this.listPendingIds(conversationId).map((id) => this.settle(id, reason)))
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
  ): Promise<void> {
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
      if (response !== undefined) {
        this.checkCurrentSecrets(settledSpec)
        normalizeAskResponse(response, this.redact)
      }
      this.onEvent('ask.resolved', { askId: this.redact(id), ...result })
      if (response !== undefined) normalizeAskResponse(response, this.redact)
      const waiters = this.waiters.get(id) ?? []
      this.waiters.delete(id)
      for (const waiter of waiters) waiter(result)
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
