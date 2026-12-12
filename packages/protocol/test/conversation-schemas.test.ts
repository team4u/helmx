/**
 * Runtime wire-shape schemas for the conversation DTOs (`CONVERSATION_DTO_SCHEMAS`): the single source shared
 * by the kernel hook and event boundaries. Locks the drift adjudication between the former hand-written hook
 * predicates and the former event-only schema — the strict version wins on every field, except `title`,
 * which stays a plain string because fresh conversations legitimately carry `''` until auto-titled.
 */
import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { type TSchema } from 'typebox'
import {
  COMPOSER_COMPLETION_ITEM_SCHEMA,
  CONVERSATION_DTO_SCHEMAS,
  CORE_WORKSPACE_REF_PROVIDER,
  HelmxError,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  REQUEST_SCHEMAS,
  assertSchemaCompilable,
  validateOrThrow,
  type ConversationInput,
  type ConversationSummary,
} from '@helmx/protocol'
import {
  isValidForwardId,
  validateConversationListFilterInput,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
} from '../src/browser.js'

type Checker = (value: unknown) => void

function checker(schema: TSchema): Checker {
  return (value) => validateOrThrow(schema, value, 'shape', 'validation_error', 400)
}

function accepts(check: Checker, value: unknown, what: string): void {
  assert.doesNotThrow(() => check(value), `${what} must be accepted`)
}

function rejects(check: Checker, value: unknown, what: string): void {
  assert.throws(
    () => check(value),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    `${what} must be rejected`,
  )
}

function summary(over: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 7,
    title: 'conv-7',
    profileId: 'assistant',
    tags: ['alpha'],
    cwd: '/root/code/helm',
    model: 'provider/model',
    thinkingLevel: 'high',
    status: 'working',
    stateChangeSeq: 3,
    completionSeq: 2,
    unread: false,
    pinned: true,
    pendingAskCount: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...over,
  }
}

function input(over: Partial<ConversationInput> = {}): ConversationInput {
  return {
    id: 'inp-1',
    text: 'hello',
    origin: 'human',
    whenBusy: 'steer',
    whenPendingAsk: 'reject',
    createdAt: 1_000,
    meta: { trace: 'ok', nested: { n: 1 } },
    attachments: [{ id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 }],
    ...over,
  }
}

describe('CONVERSATION_DTO_SCHEMAS', () => {
  it('every schema compiles as strict JSON Schema (no $async, valid patterns) and allows extra DTO-level fields', () => {
    for (const schema of Object.values(CONVERSATION_DTO_SCHEMAS)) assertSchemaCompilable(schema)
    const summaryCheck = checker(CONVERSATION_DTO_SCHEMAS.summary)
    accepts(summaryCheck, summary({ extraInProcessField: { ok: true } } as never), 'extra summary fields')
    rejects(
      summaryCheck,
      summary({ contextUsage: { tokens: 10, compacting: true, stray: 1 } as never }),
      'extra contextUsage keys',
    )
  })

  it('summary: accepts the full DTO (fresh `title: ""`, zero counters, every optional field) and the minimal DTO', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.summary)
    accepts(
      check,
      summary({
        title: '',
        stateChangeSeq: 0,
        completionSeq: 0,
        pendingAskCount: 0,
        parentConversationId: 3,
        parentToolCallId: 'call-1',
        ownedBy: 'helmx',
        nodeId: 'remote',
        modelOverride: 'tier/scout',
        effectiveModelRef: 'tier/scout',
        runtimeModelOverride: true,
        thinkingLevelOverride: 'low',
        doing: 'bash: pnpm test',
        lastError: 'model_error: x',
        lastEntryId: 0,
        contextUsage: { tokens: null, contextWindow: 200_000, compacting: false },
        runDurationMs: 0,
        runStartedAt: 1_500,
        pendingAskSince: 1_800,
      }),
      'full summary',
    )
    accepts(check, summary({ model: '', thinkingLevel: '' }), 'unconfigured model/thinking default to ""')
  })

  it('summary: rejects the historical drift matrix on both sides (positive id, non-negative integer counters/timestamps, typed tags, required thinkingLevel, non-empty profileId/cwd)', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.summary)
    const invalid: Array<Record<string, unknown>> = [
      { id: 0 },
      { id: -1 },
      { id: 1.5 },
      { id: Number.MAX_SAFE_INTEGER + 1 },
      { profileId: '' },
      { cwd: '' },
      { tags: 'alpha' },
      { tags: [1] },
      { status: 'paused' },
      { stateChangeSeq: -1 },
      { stateChangeSeq: 1.5 },
      { completionSeq: Number.NaN },
      { pendingAskCount: -1 },
      { createdAt: 1.5 },
      { updatedAt: -5 },
      { unread: 'yes' },
      { pinned: 0 },
      { parentConversationId: 0 },
      { parentToolCallId: 7 },
      { ownedBy: 'robot' },
      { nodeId: 1 },
      { model: undefined },
      { runtimeModelOverride: 'yes' },
      { thinkingLevel: 5 },
      { thinkingLevelOverride: false },
      { doing: [] },
      { lastError: {} },
      { lastEntryId: -1 },
      { lastEntryId: 1.5 },
      { runDurationMs: -1 },
      { runStartedAt: '100' },
      { pendingAskSince: Number.MAX_SAFE_INTEGER + 1 },
      { contextUsage: { tokens: -1 } },
      { contextUsage: { tokens: 0, contextWindow: 0 } },
      { contextUsage: { tokens: null, compacting: 'yes' } },
      { contextUsage: null },
    ]
    const { thinkingLevel: _dropped, ...withoutThinking } = summary()
    rejects(check, withoutThinking, 'missing thinkingLevel')
    for (const over of invalid) {
      rejects(check, summary(over as Partial<ConversationSummary>), `summary ${JSON.stringify(over)}`)
    }
  })

  it('input: accepts the full DTO (empty text, policies, meta, attachment refs) and rejects malformed fields', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.input)
    accepts(check, input({ text: '' }), 'empty text (redaction may blank it)')
    accepts(
      check,
      input({
        channel: {
          pluginId: 'wechat',
          externalMessageId: 'msg-1',
          externalThreadId: 'chat-1',
          senderName: 'Alice',
        },
      }),
      'input with valid channel provenance',
    )
    accepts(
      check,
      { id: 'inp-2', text: 'x', origin: 'trigger', createdAt: 0 },
      'minimal input without optional fields',
    )
    const invalid: Array<Record<string, unknown>> = [
      { id: '' },
      { id: 5 },
      { text: 5 },
      { origin: 'system' },
      { whenBusy: 'queue' },
      { whenBusy: 1 },
      { whenPendingAsk: 'steer' },
      { createdAt: -1 },
      { createdAt: 1.5 },
      { meta: [] },
      { meta: 'x' },
      { attachments: 'art-1' },
      { attachments: [null] },
      { attachments: ['art-1'] },
      { attachments: [{ id: '   ', name: 'a', mimeType: 'text/plain', size: 1 }] },
      { attachments: [{ id: 'art-1', name: '', mimeType: 'text/plain', size: 1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: '', size: 1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain', size: -1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain', size: 1.5 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain' }] },
      { channel: null },
      { channel: { pluginId: '   ' } },
      { channel: { pluginId: 'wechat', externalMessageId: '' } },
      { channel: { pluginId: 'wechat', senderName: 'x'.repeat(257) } },
      { channel: { pluginId: 'wechat', extra: 1 } },
    ]
    const { origin: _dropped, ...withoutOrigin } = input()
    rejects(check, withoutOrigin, 'missing origin')
    for (const over of invalid) rejects(check, input(over as never), `input ${JSON.stringify(over)}`)
  })

  it('attachmentRef: exact ConversationAttachmentRef shape (blank id / empty name / fractional size rejected)', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.attachmentRef)
    accepts(check, { id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 }, 'attachment ref')
    accepts(check, { id: ' art-1 ', name: 'note.txt', mimeType: 'text/plain', size: 12 }, 'untrimmed non-blank id')
    rejects(check, null, 'null ref')
    rejects(check, ['art-1'], 'array ref')
    rejects(check, { id: '', name: 'a', mimeType: 'text/plain', size: 1 }, 'empty id')
    rejects(check, { id: '\t', name: 'a', mimeType: 'text/plain', size: 1 }, 'whitespace-only id')
    rejects(check, { id: 'art-1', name: 'a', mimeType: 'text/plain', size: Number.MAX_SAFE_INTEGER + 1 }, 'unsafe size')
  })

  it('contextReference & input.references: enforces trimmed single-line fields, bounds, no control chars, and max items', () => {
    assertSchemaCompilable(CONVERSATION_DTO_SCHEMAS.contextReference)
    assertSchemaCompilable(COMPOSER_COMPLETION_ITEM_SCHEMA)
    assertSchemaCompilable(REQUEST_SCHEMAS.conversationInput)

    const refCheck = checker(CONVERSATION_DTO_SCHEMAS.contextReference)
    const inputCheck = checker(CONVERSATION_DTO_SCHEMAS.input)
    const reqCheck = checker(REQUEST_SCHEMAS.conversationInput)
    const completionCheck = checker(COMPOSER_COMPLETION_ITEM_SCHEMA)

    const validRef = {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'src/index.ts#L1-L20',
      label: 'index.ts',
      hint: 'src',
      icon: 'file-code',
      target: 'screen:builtin:notes/library?path=src/index.ts',
    }
    accepts(refCheck, validRef, 'full valid context reference')
    accepts(refCheck, { provider: 'builtin:notes', id: 'notes/a.md', label: 'Note A' }, 'minimal valid context reference')
    accepts(inputCheck, input({ text: '', references: [validRef] }), 'input DTO with empty text and references')
    accepts(reqCheck, { text: '', references: [validRef] }, 'HTTP input request with empty text and references')
    accepts(
      completionCheck,
      { id: 'c1', label: 'index.ts', insertText: '@index.ts', reference: validRef },
      'composer completion item with context reference',
    )

    const invalidRefs: Array<[string, unknown]> = [
      ['empty provider', { provider: '', id: 'a', label: 'A' }],
      ['untrimmed provider', { provider: ' core:workspace', id: 'a', label: 'A' }],
      ['overlong provider', { provider: 'p'.repeat(129), id: 'a', label: 'A' }],
      ['control char in provider', { provider: 'a\nb', id: 'a', label: 'A' }],
      ['empty id', { provider: 'p', id: '', label: 'A' }],
      ['whitespace id', { provider: 'p', id: '   ', label: 'A' }],
      ['overlong id', { provider: 'p', id: 'x'.repeat(1025), label: 'A' }],
      ['control char in id', { provider: 'p', id: 'a\u0000b', label: 'A' }],
      ['multiline label', { provider: 'p', id: 'a', label: 'line1\nline2' }],
      ['overlong label', { provider: 'p', id: 'a', label: 'l'.repeat(257) }],
      ['control char in hint', { provider: 'p', id: 'a', label: 'A', hint: 'a\tb' }],
      ['overlong hint', { provider: 'p', id: 'a', label: 'A', hint: 'h'.repeat(513) }],
      ['overlong icon', { provider: 'p', id: 'a', label: 'A', icon: 'i'.repeat(65) }],
      ['overlong target', { provider: 'p', id: 'a', label: 'A', target: 't'.repeat(513) }],
      ['extra property', { provider: 'p', id: 'a', label: 'A', extra: true }],
    ]
    for (const [label, value] of invalidRefs) {
      rejects(refCheck, value, label)
    }

    const tooMany = Array.from({ length: MAX_CONTEXT_REFERENCES_PER_INPUT + 1 }, (_, idx) => ({
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: `f-${idx}.ts`,
      label: `f-${idx}.ts`,
    }))
    rejects(inputCheck, input({ references: tooMany }), 'DTO references exceeding maxItems')
    rejects(reqCheck, { text: '', references: tooMany }, 'HTTP input references exceeding maxItems')
  })
})

describe('shared core-input-rules (@helmx/protocol/browser)', () => {
  const fail = (message: string, code: string): never => {
    throw Object.assign(new Error(message), { code })
  }

  it('validateConversationListFilterInput enforces mutual exclusion and strips all=false', () => {
    assert.deepEqual(validateConversationListFilterInput({ all: false, ownedBy: 'helmx' }, fail), { ownedBy: 'helmx' })
    assert.throws(() => validateConversationListFilterInput({ all: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, all: true }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ parentConversationId: 0 }, fail), /positive integer/)
  })

  it('validateConversationPaginationInput enforces limit/turns exclusivity and bounds', () => {
    assert.deepEqual(validateConversationPaginationInput({ limit: 50, view: 'compact' }, fail), { limit: 50, view: 'compact' })
    assert.throws(() => validateConversationPaginationInput({ limit: 10, turns: 5 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationPaginationInput({ limit: 501 }, fail), /1 and 500/)
    assert.throws(() => validateConversationPaginationInput({ turns: 51 }, fail), /1 and 50/)
  })

  it('validateConversationRuntimeModelInput enforces clear vs model exclusivity', () => {
    assert.deepEqual(validateConversationRuntimeModelInput({ clear: true }, fail), { clear: true })
    assert.deepEqual(
      validateConversationRuntimeModelInput({ model: ' openai/gpt-4.1 ', thinkingLevel: 'high', resetOnRunEnd: true }, fail),
      { model: 'openai/gpt-4.1', thinkingLevel: 'high', resetOnRunEnd: true },
    )
    assert.throws(() => validateConversationRuntimeModelInput({ clear: true, model: 'openai/gpt-4.1' }, fail), /cannot be combined/)
    assert.throws(() => validateConversationRuntimeModelInput({ clear: false }, fail), /only accepts true/)
    assert.throws(() => validateConversationRuntimeModelInput({}, fail), /required/)
  })

  it('isValidForwardId matches strict fwd-<uuid> contract', () => {
    assert.equal(isValidForwardId('fwd-12345678-1234-1234-1234-1234567890ab'), true)
    assert.equal(isValidForwardId('fwd-bad'), false)
    assert.equal(isValidForwardId(42), false)
  })
})
