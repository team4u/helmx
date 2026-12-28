/**
 * AskService: AskDoc lifecycle + atomic CAS check against persisted watermark and live conversation stateChangeSeq.
 */
import type { AskCreateSpec, AskResponse, AskListFilter, AskResult, AskSpec } from '@helmx/protocol'
import { HelmxError, isPlainObject, type ContentProtection } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { createKeyedMutex } from '@helmx/env-io'

import { AskSecretError, captureAskAnswer, normalizeAskResponse, normalizeAskSpec, validateAskAnswer, validateAskSubmission } from './ask-validation.js'
import { parseAskSpecRow, type AskRow } from './store/ask-repo.js'
import type { HelmxStore } from './store.js'

type WaiterOutcome = Omit<AskResult, 'id'> | { failure: unknown }

export class AskService {
  private readonly store: HelmxStore
  private readonly admission = createKeyedMutex<number>()
  private readonly waiters = new Map<string, (outcome: WaiterOutcome) => void>()
  private readonly assertWritable: () => void
  private readonly redact: (text: string) => string

  constructor(private readonly options: {
    store: HelmxStore
    onEvent: (type: string, payload: unknown) => void
    onConvPendingChanged: (conversationId: number) => void
    contentProtection?: () => ContentProtection | undefined
    isContentProtectionProvider?: (pluginId: string) => boolean
    validateConversation?: (conversationId: number) => boolean | Promise<boolean>
    assertWritable?: () => void
    redact?: (text: string) => string
  }) {
    this.store = options.store
    this.assertWritable = options.assertWritable ?? (() => {})
    this.redact = options.redact ?? ((text) => text)
  }

  listAsks(filter?: string | AskListFilter): AskSpec[] {
    const status = typeof filter === 'string' ? filter : filter?.status
    const rows = typeof filter === 'object' && filter.conversationId !== undefined
      ? this.store.listAsksByConversation(filter.conversationId, status)
      : this.store.listAsks(status)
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
    const { kind, ownerPluginId: owner } = redactedSpec
    const humanDecisionRequired = kind === 'approval' && owner !== undefined && this.options.isContentProtectionProvider?.(owner)
    const full = this.checkCurrentSecrets({
      ...redactedSpec, id, status: 'pending', createdAt: Date.now(),
      ...(humanDecisionRequired === true ? { humanDecisionRequired: true } : {}),
    })
    const { conversationId, ownerPluginId, expectedStateSeq, createdAt } = full

    // Waiters register before any visible side effects so synchronous cancel/answer in event callbacks still settles.
    let push!: (outcome: WaiterOutcome) => void
    const settled = new Promise<AskResult>((resolve, reject) => {
      // A rejected duplicate cannot register a second waiter. A late cleanup must not settle a reused id.
      push = (outcome) => {
        if (this.waiters.get(id) !== push) return
        this.waiters.delete(id)
        if ('failure' in outcome) return reject(outcome.failure)
        resolve({ id: this.redact(id), ...outcome })
      }
      this.waiters.set(id, push)
    })

    void this.admission.run(conversationId, async () => {
      let persisted = false
      try {
        if (this.options.validateConversation && !(await this.options.validateConversation(conversationId))) {
          throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404)
        }
        signal?.throwIfAborted()
        this.store.putAsk({ id, conversationId, ownerPluginId, specJson: JSON.stringify(full), status: 'pending', expectedStateSeq, createdAt })
        await this.store.flushPublic()
        persisted = true
        await this.flushPendingChange(conversationId)
        const pending = this.store.getAsk(id)
        if (pending?.status === 'pending') this.options.onEvent('ask.upsert', this.checkCurrentSecrets(full))
      } catch (error) {
        try {
          if (persisted && this.store.error === undefined && this.store.deletePendingAsk(id)) {
            await this.store.flushPublic()
            await this.flushPendingChange(conversationId)
            this.options.onEvent('ask.resolved', { askId: this.redact(id), status: 'cancelled', answers: {} })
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

  /** The in-process human channel calls directly. Core commands supply the verified caller's authority. */
  async answerAsk(id: string, input: AskResponse, source: 'human' | 'automation' = 'human'): Promise<AskSpec> {
    this.assertWritable()
    const protection = this.options.contentProtection?.()
    const response = validateAskSubmission(() => normalizeAskResponse(input, this.redact), protection !== undefined)
    const { expectedStateSeq: clientSeq } = response
    const row = this.requirePendingRow(id)
    const spec = parseAskSpecRow(row)
    if (spec.humanDecisionRequired === true && source !== 'human') {
      throw new HelmxError('ask_human_decision_required', 'This content protection approval must be answered by a signed-in user or through a human channel.', 403)
    }
    const storedSeq = spec.expectedStateSeq
    // The client saw the original spec. Sibling asks can advance the row without changing that spec.
    const currentSeq = storedSeq === undefined ? this.store.getConv(row.conversationId)?.stateChangeSeq : undefined
    const expected = storedSeq ?? currentSeq
    if (clientSeq !== undefined && expected !== undefined && clientSeq !== expected) {
      const source = storedSeq === undefined ? 'current conversation stateChangeSeq' : 'persisted AskDoc watermark'
      throw new HelmxError('ask_state_conflict', `expectedStateSeq=${clientSeq} does not match ${source} ${expected} (stale client view)`, 409, {
        askId: this.redact(id), clientSeq, ...(storedSeq === undefined ? { currentSeq } : { storedSeq }),
      })
    }
    if (storedSeq !== undefined) {
      const live = this.store.getConv(row.conversationId)
      if (live && live.stateChangeSeq > (row.expectedStateSeq ?? storedSeq)) {
        await this.settle(id, 'superseded')
        throw new HelmxError(
          'ask_state_conflict', 'Conversation state advanced before the answer was submitted. The AskDoc was superseded.', 409,
          { askId: this.redact(id), storedSeq, currentSeq: live.stateChangeSeq, status: 'superseded' },
        )
      }
    }

    const safeSpec = this.checkCurrentSecrets(spec)
    const result = validateAskSubmission(() => validateAskAnswer(safeSpec, response, this.redact), protection !== undefined)
    const protectedResult = protection
      ? captureAskAnswer(safeSpec, result, (text, field) => protection.capture(row.conversationId, text, field), this.redact)
      : result
    await this.settle(id, 'answered', protectedResult)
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
      this.options.onEvent('notification', {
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

  private flushPendingChange(conversationId: number): Promise<void> {
    this.options.onConvPendingChanged(conversationId)
    return this.store.flushPublic()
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
      await this.flushPendingChange(spec.conversationId)
      if (response !== undefined) {
        this.checkCurrentSecrets(settledSpec)
        normalizeAskResponse(response, this.redact)
      }
      this.options.onEvent('ask.resolved', { askId: this.redact(id), ...result })
      if (response !== undefined) normalizeAskResponse(response, this.redact)
      this.waiters.get(id)?.(result)
    } catch (error) {
      this.waiters.get(id)?.({ failure: error })
      throw error
    }
  }
}
