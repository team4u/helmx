import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { type TSchema } from 'typebox'
import {
  COMPOSER_COMPLETION_ITEM_SCHEMA,
  CONVERSATION_DTO_SCHEMAS,
  CONVERSATION_READ_OUTPUT_SCHEMAS,
  CONVERSATION_STATUSES,
  workspaceFileRef, workspaceFileAddress, contextReferenceKey, selectionReference, resourceKey, isContextReference, contextResource,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH,
  REQUEST_SCHEMAS,
  RECENT_CONVERSATION_ROOTS,
  conversationWorkingSetTargets,
  selectConversationWorkingSet,
  assertSchemaCompilable,
  isConversationStatus,
  validateOrThrow,
  type ConversationInput,
  type ConversationSummary,
} from '../src/index.js'
import * as browserExports from '../src/browser.js'
import * as rootExports from '../src/index.js'
import { assertHelmxError, makeSummary } from './helpers/assert.js'

const checker = (schema: TSchema) => (value: unknown) => validateOrThrow(schema, value, 'shape', 'validation_error', 400)
const accepts = (check: (v: unknown) => void, value: unknown, what: string) => assert.doesNotThrow(() => check(value), `${what} must be accepted`)
const rejects = (check: (v: unknown) => void, value: unknown, what: string) => assertHelmxError(() => check(value), 'validation_error', undefined, `${what} must be rejected`)

function makeInput(over: Partial<ConversationInput> = {}): ConversationInput {
  return {
    id: 'inp-1', text: 'hello', origin: 'human', whenBusy: 'steer', whenPendingAsk: 'reject', createdAt: 1_000,
    meta: { trace: 'ok', nested: { n: 1 } },
    attachments: [{ id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 }],
    ...over,
  }
}

describe('CONVERSATION_DTO_SCHEMAS & CONVERSATION_STATUSES', () => {
  const CANONICAL_STATUSES = ['working', 'blocked', 'done', 'idle', 'error'] as const

  it('compiles all schemas, enforces CONVERSATION_STATUSES parity across browser/query/summary, and allows DTO-level extra fields', () => {
    for (const schema of Object.values(CONVERSATION_DTO_SCHEMAS)) assertSchemaCompilable(schema)
    assert.deepEqual([...CONVERSATION_STATUSES], CANONICAL_STATUSES)
    assert.equal(new Set(CONVERSATION_STATUSES).size, CANONICAL_STATUSES.length)
    assert.equal(browserExports.CONVERSATION_STATUSES, rootExports.CONVERSATION_STATUSES)
    assert.equal(browserExports.isConversationStatus, rootExports.isConversationStatus)
    for (const s of CANONICAL_STATUSES) assert.equal(isConversationStatus(s), true, s)
    for (const bad of ['paused', 'Working', 'done ', '', ['working'], null, undefined, 1, { status: 'idle' }]) {
      assert.equal(isConversationStatus(bad), false, String(bad))
    }

    const querySchema = REQUEST_SCHEMAS.conversationListQuery
    assert.deepEqual(querySchema.properties.status.enum, [...CANONICAL_STATUSES])
    assert.deepEqual(CONVERSATION_DTO_SCHEMAS.summary.properties.status.enum, [...CANONICAL_STATUSES])
    const queryCheck = checker(querySchema)
    accepts(queryCheck, { conversationIds: [1], withWatermark: true }, 'watermark for an ID-scoped page')
    accepts(queryCheck, { withWatermark: false }, 'watermark disabled')
    accepts(queryCheck, { q: 'a'.repeat(MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH), fuzzy: true }, 'fuzzy query at the limit')
    accepts(queryCheck, { q: 'a'.repeat(MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH + 1) }, 'literal query retains its length contract')
    rejects(queryCheck, { q: 'a'.repeat(MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH + 1), fuzzy: true }, 'fuzzy query beyond the limit')
    rejects(queryCheck, { fuzzy: true }, 'fuzzy search requires q')
    rejects(queryCheck, { withWatermark: true }, 'watermark requires explicit IDs')
    rejects(queryCheck, { conversationIds: [1], withWatermark: 'true' }, 'watermark opt-in must be boolean')
    accepts(queryCheck, { level: 'all', ownedBy: 'all', parentConversationId: 1 }, 'independent filters')
    accepts(queryCheck, { level: 'top', ownedBy: 'helmx', parentConversationId: 1 }, 'filter intersection')
    for (const value of [{ all: true }, { topLevelOnly: true }, { ownedBy: 'bot' }, { parentConversationId: 0 }]) {
      rejects(queryCheck, value, 'invalid list filter')
    }
    const summaryCheck = checker(CONVERSATION_DTO_SCHEMAS.summary)
    for (const status of CANONICAL_STATUSES) {
      accepts(queryCheck, { status }, `query status=${status}`)
      accepts(summaryCheck, makeSummary({ status }), `summary status=${status}`)
    }
    for (const bad of ['paused', 'WORKING', '1.0', 1, ['idle'], null]) rejects(queryCheck, { status: bad }, `query bad=${JSON.stringify(bad)}`)
    for (const bad of ['paused', 'WORKING', 1, ['idle'], null]) rejects(summaryCheck, makeSummary({ status: bad as never }), `summary bad=${JSON.stringify(bad)}`)

    accepts(summaryCheck, makeSummary({ extraInProcessField: { ok: true } } as never), 'extra summary fields')
    rejects(summaryCheck, makeSummary({ contextUsage: { tokens: 10, compacting: true, stray: 1 } as never }), 'extra contextUsage keys')
  })

  it('keeps recent exchanges outside the technical update window and resolves shortcuts independently', () => {
    const rows = Array.from({ length: RECENT_CONVERSATION_ROOTS + 3 }, (_, i) => makeSummary({
      id: i + 1, status: 'idle', pendingAskCount: 0, pinned: false, updatedAt: 3000 - i, touchedAt: 1100 + i,
    }))
    const select = (ordered: ConversationSummary[]) => selectConversationWorkingSet({
      scan: () => ordered, read: id => rows[id - 1], required: [], targets: conversationWorkingSetTargets([]),
      isActive: row => row.status === 'working', inDefaultGroup: () => true,
    })
    const expected = new Set([1, ...rows.slice(3).map(row => row.id)])
    assert.deepEqual(select(rows), expected)
    assert.deepEqual(select(rows.toReversed()), expected)
    rows[1]!.touchedAt = rows[3]!.touchedAt
    assert.deepEqual(select(rows), expected)
    rows[1]!.createdAt++
    expected.delete(4)
    expected.add(2)
    assert.deepEqual(select(rows), expected)
    const children = rows.slice(-2).map((root, i) => makeSummary({ id: rows.length + i + 1, parentConversationId: root.id }))
    for (const child of children) expected.add(child.id)
    expected.add(3)
    expected.add(4)
    assert.deepEqual(select([...rows, ...children]), expected)
    assert.deepEqual(select([...children, ...rows]), expected)
  })

  it('requires explicit human origin without channel or quiet metadata for direct input', () => {
    assert.equal(browserExports.isDirectHumanInput, rootExports.isDirectHumanInput)
    const direct = makeInput()
    assert.equal(rootExports.isDirectHumanInput(direct), true)
    for (const input of [
      undefined, null, {}, { ...direct, origin: undefined }, { ...direct, origin: 'agent' },
      { ...direct, origin: 'trigger' }, { ...direct, channel: null }, { ...direct, channel: { pluginId: 'ext:chat' } },
      { ...direct, quiet: true },
    ]) assert.equal(rootExports.isDirectHumanInput(input), false)
  })

  it('validates list, detail and single-entry outputs', () => {
    const { list, get, entry } = CONVERSATION_READ_OUTPUT_SCHEMAS
    const summary = makeSummary()
    const fullEntry = { id: 1, kind: 'pi.assistant', model: [{ arbitrary: true }] }
    accepts(checker(list), { conversations: [summary], nextCursor: 'next' }, 'list page')
    accepts(checker(get), summary, 'summary view')
    accepts(checker(get), { ...summary, entries: [fullEntry], nextCursor: 'next' }, 'timeline view')
    accepts(checker(entry), fullEntry, 'complete entry')
    accepts(checker(get), { ...summary, quiet: true, entries: [{ ...fullEntry, quiet: true }] }, 'internal reply')
    rejects(checker(entry), { ...fullEntry, quiet: 'true' }, 'malformed reply flag')
    for (const id of ['1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      rejects(checker(entry), { ...fullEntry, id }, 'invalid entry ID')
      rejects(checker(get), { ...summary, entries: [{ ...fullEntry, id }] }, 'invalid timeline entry ID')
    }
  })

  it('summary: accepts full/minimal DTO and rejects historical drift matrix', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.summary)
    accepts(check, makeSummary({
      title: '', stateChangeSeq: 0, completionSeq: 0, pendingAskCount: 0, parentConversationId: 3, parentToolCallId: 'call-1',
      ownedBy: 'helmx', nodeId: 'remote', modelOverride: 'tier/scout', effectiveModelRef: 'tier/scout', runtimeModelOverride: true,
      thinkingLevelOverride: 'low', doing: 'bash: pnpm test', lastError: 'model_error: x', lastEntryId: 0,
      contextUsage: { tokens: null, contextWindow: 200_000, compacting: false }, runDurationMs: 0, runStartedAt: 1_500, pendingAskSince: 1_800,
    }), 'full summary')
    accepts(check, makeSummary({ model: '', thinkingLevel: '' }), 'unconfigured model/thinking default to ""')

    const { thinkingLevel: _dropped, ...withoutThinking } = makeSummary()
    rejects(check, withoutThinking, 'missing thinkingLevel')
    const invalid: Array<Record<string, unknown>> = [
      { id: 0 }, { id: -1 }, { id: 1.5 }, { id: Number.MAX_SAFE_INTEGER + 1 }, { profileId: '' }, { cwd: '' },
      { tags: 'alpha' }, { tags: [1] }, { status: 'paused' }, { stateChangeSeq: -1 }, { stateChangeSeq: 1.5 },
      { completionSeq: Number.NaN }, { pendingAskCount: -1 }, { createdAt: 1.5 }, { touchedAt: -1 }, { touchedAt: undefined }, { updatedAt: -5 },
      { unread: 'yes' }, { pinned: 0 }, { parentConversationId: 0 }, { parentToolCallId: 7 }, { ownedBy: 'robot' },
      { nodeId: 1 }, { model: undefined }, { runtimeModelOverride: 'yes' }, { thinkingLevel: 5 },
      { thinkingLevelOverride: false }, { doing: [] }, { lastError: {} }, { lastEntryId: -1 }, { lastEntryId: 1.5 },
      { runDurationMs: -1 }, { runStartedAt: '100' }, { pendingAskSince: Number.MAX_SAFE_INTEGER + 1 },
      { contextUsage: { tokens: -1 } }, { contextUsage: { tokens: 0, contextWindow: 0 } },
      { contextUsage: { tokens: null, compacting: 'yes' } }, { contextUsage: null },
    ]
    for (const over of invalid) rejects(check, makeSummary(over as Partial<ConversationSummary>), `summary ${JSON.stringify(over)}`)
  })

  it('input & attachmentRef: accepts valid DTOs/channel provenance and rejects malformed fields', () => {
    const check = checker(CONVERSATION_DTO_SCHEMAS.input)
    accepts(check, makeInput({ text: '' }), 'empty text')
    accepts(check, makeInput({ origin: 'agent', quiet: true }), 'internal report')
    rejects(checker(REQUEST_SCHEMAS.conversationInput), { text: 'x', quiet: true }, 'client-supplied quiet')
    accepts(check, makeInput({ channel: { pluginId: 'wechat', externalMessageId: 'msg-1', externalThreadId: 'chat-1', senderName: 'Alice' } }), 'channel provenance')
    accepts(check, { id: 'inp-2', text: 'x', origin: 'trigger', createdAt: 0 }, 'minimal input')

    const { origin: _dropped, ...withoutOrigin } = makeInput()
    rejects(check, withoutOrigin, 'missing origin')
    const invalid: Array<Record<string, unknown>> = [
      { id: '' }, { id: 5 }, { text: 5 }, { origin: 'system' }, { whenBusy: 'queue' }, { whenBusy: 1 },
      { whenPendingAsk: 'steer' }, { createdAt: -1 }, { createdAt: 1.5 }, { meta: [] }, { meta: 'x' },
      { attachments: 'art-1' }, { attachments: [null] }, { attachments: ['art-1'] },
      { attachments: [{ id: '   ', name: 'a', mimeType: 'text/plain', size: 1 }] },
      { attachments: [{ id: 'art-1', name: '', mimeType: 'text/plain', size: 1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: '', size: 1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain', size: -1 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain', size: 1.5 }] },
      { attachments: [{ id: 'art-1', name: 'a', mimeType: 'text/plain' }] },
      { channel: null }, { channel: { pluginId: '   ' } }, { channel: { pluginId: 'wechat', externalMessageId: '' } },
      { channel: { pluginId: 'wechat', senderName: 'x'.repeat(257) } }, { channel: { pluginId: 'wechat', extra: 1 } },
    ]
    for (const over of invalid) rejects(check, makeInput(over as never), `input ${JSON.stringify(over)}`)

    const refCheck = checker(CONVERSATION_DTO_SCHEMAS.attachmentRef)
    const ref = { id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 }
    accepts(refCheck, ref, 'attachment ref')
    accepts(refCheck, { ...ref, id: ' art-1 ', size: 12 }, 'untrimmed non-blank id')
    const invalidBase = { ...ref, name: 'a', size: 1 }
    for (const [label, bad] of [
      ['null ref', null], ['array ref', ['art-1']],
      ['empty id', { ...invalidBase, id: '' }],
      ['whitespace id', { ...invalidBase, id: '\t' }],
      ['unsafe size', { ...invalidBase, size: Number.MAX_SAFE_INTEGER + 1 }],
    ] as const) rejects(refCheck, bad, label)
  })

  it('separates resource, range and frozen text, with no delimiter guessing', () => {
    const location = { nodeId: 'north', cwd: 'C:\\private\\repo' }
    const file = workspaceFileRef(location, 'docs\\a.md#L1')
    assert.deepEqual(file, workspaceFileRef({ ...location, cwd: 'c:/private/repo/' }, 'docs/a.md#L1'))
    assert.equal(workspaceFileAddress(file)?.path, 'docs/a.md#L1')
    assert.ok(!file.id.includes('private'))
    assert.notEqual(file.id, workspaceFileRef({ ...location, nodeId: 'south' }, 'docs/a.md#L1').id)
    for (const path of ['../outside', 'a//b', 'a/./b', 'C:relative', '/absolute', '\\\\host\\share', 'tab\tfile']) {
      assert.throws(() => workspaceFileRef(location, path), { code: 'invalid_path' })
    }
    const first = { ...file, label: 'First', range: { startLine: 1 }, expectedRevision: 'a'.repeat(64) }
    const next = { ...first, label: 'Second', range: { startLine: 2 } }
    assert.equal(resourceKey(first), resourceKey(next))
    assert.notEqual(contextReferenceKey(first), contextReferenceKey(next))
    assert.notEqual(contextReferenceKey(first), contextReferenceKey({ ...first, kind: 'other' }))
    assert.equal(contextReferenceKey(first), contextReferenceKey({ ...first, range: { startLine: 1, endLine: 1 } }))
    const revised = { ...first, expectedRevision: 'b'.repeat(64), target: 'screen:example/test', label: 'Renamed' }
    assert.equal(contextReferenceKey(first), contextReferenceKey(revised))
    const quote = selectionReference(' one\r\n ', first, 1)
    assert.ok(isContextReference(quote))
    assert.deepEqual(contextResource(first), file)
    assert.equal(contextResource(quote), undefined)
    assert.equal(quote.quote?.text, ' one\r\n ')
    assert.notEqual(contextReferenceKey(quote), contextReferenceKey(selectionReference('one', first, 1)))
    assert.notEqual(contextReferenceKey(quote), contextReferenceKey(selectionReference(' one\r\n ', next, 1)))
    assert.equal(isContextReference({ ...first, range: { startLine: 2, endLine: 1 } }), false)
    assert.equal(isContextReference({ ...first, expectedRevision: '' }), false)
    assert.equal(isContextReference({ ...first, quote: { text: 'forged' } }), false)
  })

  it('contextReference & input.references: enforces trimmed single-line fields, bounds, no control chars, and maxItems', () => {
    for (const s of [CONVERSATION_DTO_SCHEMAS.contextReference, COMPOSER_COMPLETION_ITEM_SCHEMA, REQUEST_SCHEMAS.conversationInput]) assertSchemaCompilable(s)
    const refCheck = checker(CONVERSATION_DTO_SCHEMAS.contextReference)
    const inputCheck = checker(CONVERSATION_DTO_SCHEMAS.input)
    const reqCheck = checker(REQUEST_SCHEMAS.conversationInput)
    const completionCheck = checker(COMPOSER_COMPLETION_ITEM_SCHEMA)

    const validRef = {
      ...workspaceFileRef({ cwd: '/repo' }, 'src/index.ts'), range: { startLine: 1, endLine: 20 }, expectedRevision: 'a'.repeat(64), label: 'index.ts',
      hint: 'src', icon: 'file-code', target: 'screen:builtin:notes/library?path=src/index.ts',
    }
    accepts(refCheck, validRef, 'full context reference')
    accepts(refCheck, { provider: 'builtin:notes', kind: 'note', id: 'notes/a.md', label: 'Note A' }, 'minimal context reference')
    accepts(inputCheck, makeInput({ text: '', references: [validRef] }), 'input DTO with references')
    accepts(reqCheck, { text: '', references: [validRef] }, 'HTTP input with references')
    accepts(completionCheck, { id: 'c1', label: 'index.ts', insertText: '@index.ts', reference: validRef }, 'completion item')

    const minimalRef = { provider: 'p', kind: 'document', id: 'a', label: 'A' }
    for (const [label, fields] of [
      ['empty kind', { kind: '' }],
      ['invalid line number', { range: { startLine: 0 } }],
      ['invalid revision', { expectedRevision: '\t' }],
      ['empty provider', { provider: '' }],
      ['untrimmed provider', { provider: ' core:workspace' }],
      ['overlong provider', { provider: 'p'.repeat(129) }],
      ['control char in provider', { provider: 'a\nb' }],
      ['empty id', { id: '' }],
      ['whitespace id', { id: '   ' }],
      ['overlong id', { id: 'x'.repeat(4097) }],
      ['control char in id', { id: 'a\u0000b' }],
      ['multiline label', { label: 'line1\nline2' }],
      ['overlong label', { label: 'l'.repeat(257) }],
      ['control char in hint', { hint: 'a\tb' }],
      ['overlong hint', { hint: 'h'.repeat(513) }],
      ['overlong icon', { icon: 'i'.repeat(65) }],
      ['overlong target', { target: 't'.repeat(513) }],
      ['extra property', { extra: true }],
    ] as const) rejects(refCheck, { ...minimalRef, ...fields }, label)

    const tooMany = Array.from({ length: MAX_CONTEXT_REFERENCES_PER_INPUT + 1 }, (_, i) => ({
      ...workspaceFileRef({ cwd: '/repo' }, `f-${i}.ts`), label: `f-${i}.ts`,
    }))
    rejects(inputCheck, makeInput({ references: tooMany }), 'DTO references exceeding maxItems')
    rejects(reqCheck, { text: '', references: tooMany }, 'HTTP input references exceeding maxItems')
  })
})

describe('shared core-input-rules (@helmx/protocol/browser)', () => {
  const { isValidForwardId, validateConversationPaginationInput, validateConversationRuntimeModelInput } = browserExports
  const fail = (message: string, code: string): never => { throw Object.assign(new Error(message), { code }) }

  it('validates pagination, runtime model overrides, and forward IDs', () => {
    assert.deepEqual(validateConversationPaginationInput({ limit: 50, view: 'compact' }, fail), { limit: 50, view: 'compact' })
    for (const [bad, re] of [[{ limit: 10, turns: 5 }, /mutually exclusive/], [{ limit: 501 }, /1 and 500/], [{ turns: 51 }, /1 and 50/]] as const) {
      assert.throws(() => validateConversationPaginationInput(bad, fail), re)
    }

    assert.deepEqual(validateConversationRuntimeModelInput({ model: null }, fail), { model: null })
    assert.deepEqual(
      validateConversationRuntimeModelInput({ model: ' openai/gpt-4.1 ', thinkingLevel: 'high', resetOnRunEnd: true }, fail),
      { model: 'openai/gpt-4.1', thinkingLevel: 'high', resetOnRunEnd: true },
    )
    for (const [bad, re] of [[{ model: null, thinkingLevel: 'high' }, /cannot be combined/], [{ model: null, resetOnRunEnd: false }, /cannot be combined/], [{}, /required/]] as const) {
      assert.throws(() => validateConversationRuntimeModelInput(bad, fail), re)
    }

    assert.equal(isValidForwardId('fwd-12345678-1234-1234-1234-1234567890ab'), true)
    assert.equal(isValidForwardId('fwd-bad'), false)
    assert.equal(isValidForwardId(42), false)
  })
})
