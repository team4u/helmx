/**
 * AskService: AskDoc lifecycle + atomic CAS check against persisted watermark and live conversation stateChangeSeq.
 */
import type { AskAnswers, AskAnswerValue, AskCreateSpec, AskListFilter, AskResult, AskSpec } from '@helmx/protocol'
import { HelmxError, isPlainObject, redactJsonValue } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'

import { hasOptionValue, isMultiChoiceField, validateAskSpecCommon } from './ask-validation.js'
import { parseStoredAskSpec, type AskRow } from './store/ask-repo.js'
import type { HelmxStore } from './store.js'

interface AskSettled {
  askId: string
  status: 'answered' | 'cancelled' | 'superseded'
  answers?: AskAnswers
}

type WaiterOutcome = AskSettled | { failure: unknown }

function redactAnswerValue(value: AskAnswerValue, redact: (text: string) => string): AskAnswerValue {
  return Array.isArray(value) ? value.map((item) => redact(item)) : redact(value)
}

export class AskService {
  private readonly store: HelmxStore
  private readonly waiters = new Map<string, Array<(outcome: WaiterOutcome) => void>>()
  /** Bridges single-tick window while `onConvPendingChanged` advances `stateChangeSeq` before `putAsk` persists effective CAS ceiling. */
  private readonly creatingPendingSeq = new Map<string, number>()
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
    if (isPlainObject(spec) && typeof spec.id === 'string' && this.redact(spec.id) !== spec.id) {
      throw new HelmxError('validation_error', 'AskDoc id contains sensitive secret and cannot be persisted')
    }
    validateAskCreateSpec(spec, this.redact)
    const redactedSpec = redactJsonValue(spec, this.redact, { stripUndefined: 'plain' }) as AskCreateSpec
    // Re-validate after redaction so collisions introduced by masking distinct secret names/values fail before write.
    validateAskCreateSpec(redactedSpec, this.redact)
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
        resolve({
          id,
          status: outcome.status,
          answers: outcome.status === 'answered' ? (outcome.answers ?? {}) : {},
        })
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
        const seqBeforePending = this.store.getConv(redactedSpec.conversationId)?.stateChangeSeq
        if (redactedSpec.expectedStateSeq !== undefined && seqBeforePending === redactedSpec.expectedStateSeq) {
          this.creatingPendingSeq.set(id, redactedSpec.expectedStateSeq)
        }
        try {
          this.onConvPendingChanged(redactedSpec.conversationId)
        } finally {
          this.creatingPendingSeq.delete(id)
        }
        const seqAfterPending = this.store.getConv(redactedSpec.conversationId)?.stateChangeSeq
        if (
          redactedSpec.expectedStateSeq !== undefined &&
          seqBeforePending !== undefined &&
          seqAfterPending !== undefined &&
          redactedSpec.expectedStateSeq === seqBeforePending &&
          seqAfterPending > seqBeforePending
        ) {
          const currentRow = this.store.getAsk(id)
          if (currentRow !== undefined && currentRow.status === 'pending') {
            this.store.putAsk({ ...currentRow, expectedStateSeq: seqAfterPending })
            await this.store.flushPublic()
          }
        }
        this.onEvent('ask.upsert', full)
      } catch (error) {
        this.creatingPendingSeq.delete(id)
        push({ failure: error })
      }
    })()
    return settled
  }

  async answerAsk(id: string, answers: AskAnswers, expectedStateSeq?: number): Promise<AskSpec> {
    this.assertWritable()
    if (expectedStateSeq !== undefined && (!Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0)) {
      throw new HelmxError('validation_error', 'expectedStateSeq must be a non-negative safe integer', 400)
    }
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
      const inSelfPendingBump = this.creatingPendingSeq.get(id) === declaredWatermark
      const effectiveCeiling = inSelfPendingBump
        ? Math.max(row.expectedStateSeq ?? declaredWatermark, conv.stateChangeSeq)
        : (row.expectedStateSeq ?? declaredWatermark)
      if (conv.stateChangeSeq > effectiveCeiling) {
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

    validateAnswersAgainstFields(spec, answers, this.redact)

    const stored: AskAnswers = {}
    for (const field of spec.fields) {
      const raw = answers[field.name]
      stored[field.name] = isMultiChoiceField(field)
        ? (Array.isArray(raw) ? raw.map((item) => this.redact(item)) : [])
        : this.redact(typeof raw === 'string' ? raw : '')
      if (field.type === 'model' && typeof field.thinkingLevelField === 'string' && field.thinkingLevelField !== '') {
        const thinkingRaw = answers[field.thinkingLevelField]
        if (typeof thinkingRaw === 'string') stored[field.thinkingLevelField] = this.redact(thinkingRaw)
      }
    }
    return this.settle(id, 'answered', { answers: stored })
  }

  cancelAsk(id: string, reason: 'cancelled' | 'superseded' = 'cancelled'): Promise<AskSpec> {
    this.assertWritable()
    this.requirePendingRow(id)
    return this.settle(id, reason)
  }

  async supersedeOrphanedByOwner(ownerPluginId: string): Promise<number> {
    this.assertWritable()
    const orphaned = this.listAsks('pending').filter((ask) => ask.ownerPluginId === ownerPluginId)
    for (const ask of orphaned) await this.settle(ask.id, 'superseded')
    return orphaned.length
  }

  reportOrphans(): void {
    for (const ask of this.listAsks('pending')) {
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
    options: { answers?: AskAnswers } = {},
  ): Promise<AskSpec> {
    const row = this.requirePendingRow(id)
    try {
      const spec = parseAskSpecRow(row)
      const settledSpec: AskSpec = { ...spec, status }
      const answers =
        status === 'answered'
          ? Object.fromEntries(
              Object.entries(options.answers ?? {}).map(([k, v]) => [k, redactAnswerValue(v, this.redact)]),
            )
          : undefined
      this.store.putAsk({
        ...row,
        status,
        specJson: JSON.stringify(settledSpec),
        resultJson: answers !== undefined ? JSON.stringify(answers) : undefined,
        settledAt: Date.now(),
      })
      await this.store.flushPublic()
      this.onConvPendingChanged(spec.conversationId)
      this.onEvent('ask.resolved', answers !== undefined ? { askId: id, status, answers } : { askId: id, status })
      const waiters = this.waiters.get(id) ?? []
      this.waiters.delete(id)
      for (const waiter of waiters) waiter({ askId: id, status, answers })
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

function failValidation(message: string): never {
  throw new HelmxError('validation_error', message)
}

function validateAskCreateSpec(spec: AskCreateSpec, redact: (value: string) => string): void {
  if (!isPlainObject(spec)) failValidation('AskDoc spec must be an object')
  if (spec.id !== undefined && (typeof spec.id !== 'string' || spec.id.trim() === '')) {
    failValidation('AskDoc id must be a non-empty string')
  }
  if (!Number.isInteger(spec.conversationId) || (spec.conversationId ?? 0) <= 0) {
    failValidation('AskDoc requires conversationId (positive integer)')
  }
  if (spec.expectedStateSeq !== undefined && (!Number.isSafeInteger(spec.expectedStateSeq) || spec.expectedStateSeq < 0)) {
    failValidation('expectedStateSeq must be a non-negative integer')
  }
  validateAskSpecCommon(spec as unknown as Record<string, unknown>, {
    mode: 'create',
    fail: failValidation,
    redact,
  })
}

function validateAnswersAgainstFields(spec: AskSpec, answers: AskAnswers, redact: (value: string) => string): void {
  if (!isPlainObject(answers)) failValidation('answers must be an object')
  const byName = new Map(spec.fields.map((f) => [f.name, f]))
  const thinkingKeys = new Set(
    spec.fields
      .filter((f) => f.type === 'model' && typeof f.thinkingLevelField === 'string' && f.thinkingLevelField !== '')
      .map((f) => f.thinkingLevelField!),
  )
  for (const [key, value] of Object.entries(answers)) {
    const safeKey = redact(key)
    const field = byName.get(key)
    if (field === undefined && !thinkingKeys.has(key)) {
      failValidation(`unknown answer field: ${safeKey} (not declared on AskDoc)`)
    }
    if (field !== undefined && isMultiChoiceField(field)) {
      if (!Array.isArray(value)) failValidation(`answer field '${safeKey}' must be an array of strings`)
    } else if (typeof value !== 'string') {
      failValidation(`answer field '${safeKey}' must be a string (got ${typeof value})`)
    }
  }
  for (const field of spec.fields) {
    const value = answers[field.name]
    const safeName = redact(field.name)
    if (isMultiChoiceField(field)) {
      if (value === undefined) {
        if (field.required) failValidation(`missing required field: ${safeName}`)
        continue
      }
      if (!Array.isArray(value)) failValidation(`answer field '${safeName}' must be an array of strings`)
      if (value.length > 32) failValidation(`answer field '${safeName}' exceeds 32 selections`)
      if (field.required && value.length === 0) failValidation(`missing required field: ${safeName}`)
      const seen = new Set<string>()
      for (const item of value) {
        if (typeof item !== 'string' || item.trim() === '') {
          failValidation(`answer items for multi-choice field '${safeName}' must be non-empty strings`)
        }
        if (seen.has(item)) failValidation(`duplicate selection '${redact(item)}' for multi-choice field '${safeName}'`)
        seen.add(item)
        if (field.allowCustom !== true && !hasOptionValue(field, item)) {
          failValidation(`answer '${redact(item)}' for choice field '${safeName}' is not among the allowed options`)
        }
      }
      continue
    }
    const strValue = typeof value === 'string' ? value : undefined
    if (field.required && (strValue === undefined || strValue.trim() === '')) {
      failValidation(`missing required field: ${safeName}`)
    }
    if (strValue === undefined || strValue === '') continue
    if ((field.type === 'select' || (field.type === 'choice' && field.allowCustom !== true)) && !hasOptionValue(field, strValue)) {
      failValidation(`answer '${redact(strValue)}' for ${field.type} field '${safeName}' is not among the allowed options`)
    }
    if (field.type === 'confirm' && strValue !== 'true' && strValue !== 'false') {
      failValidation(`answer for confirm field '${safeName}' must be 'true' | 'false' (got '${redact(strValue)}')`)
    }
  }
}
