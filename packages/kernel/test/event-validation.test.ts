/**
 * Unit tests for event-validation pure functions: `assembleHelmxEvent`, `pruneUndefined`,
 * `assertSessionDocUpdateShape`, `validateAndRedactConversationLive`, `validateConversationStreamEvent`,
 * `validateConversationTurnContextEvent`, and shared DTO parity with `assertHookPayload`.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { CONVERSATION_STATUSES, HelmxError, REQUEST_SCHEMAS } from '@helmx/protocol'
import {
  assembleHelmxEvent,
  assertSessionDocUpdateShape,
  pruneUndefined,
  validateAndRedactConversationLive,
  validateConversationStreamEvent,
  validateConversationTurnContextEvent,
} from '../src/runtime/event-validation.js'
import { assertHookPayload } from '../src/plugins/hooks.js'
import {
  assertBodySchema,
  parseConversationForkBody,
  parseInputBody,
  ValidationError,
} from '../src/shared/request-validation.js'

const identity = (t: string) => t
const BAD_NON_NEG_INTS: readonly unknown[] = [-1, 1.5, Number.NaN, '42', Number.MAX_SAFE_INTEGER + 1]

const BASE_SUMMARY = {
  id: 1,
  title: 't',
  profileId: 'assistant',
  tags: [] as string[],
  cwd: '/tmp',
  model: 'm',
  thinkingLevel: '',
  status: 'working' as const,
  stateChangeSeq: 1,
  completionSeq: 0,
  unread: false,
  pinned: false,
  pendingAskCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
}

const VALID_TURN_CONTEXT = {
  type: 'conversation.turn_context' as const,
  conversationId: 1,
  taskId: 2,
  attempt: 1,
  model: 'faux/faux-1',
  at: 100,
  baseSystemChars: 120,
  baseSystemSha256: '0'.repeat(64),
  sections: [
    { id: 'profile.system', chars: 80, sha256: '1'.repeat(64), tone: undefined },
    { id: 'profile.assets-missing', chars: 20, sha256: '2'.repeat(64), tone: 'warn' as const },
  ],
  sectionsChars: 100,
  sectionsSha256: '3'.repeat(64),
  toolCount: 1,
  toolNames: ['bash'],
  toolsChars: 64,
  toolsSha256: '4'.repeat(64),
  prefixSha256: '5'.repeat(64),
  historyMessageCount: 2,
  historyChars: 40,
  historyEstimatedTokens: 10,
  totalEstimatedTokens: 81,
}

const upsert = (conversation: unknown) => assembleHelmxEvent('conversation.upsert', { conversation }, identity)
const beforeTurn = (conversation: unknown) =>
  assertHookPayload('before_turn', { conversation, inputs: [], tools: [], sections: [], messages: [] })
const turnSettled = (conversation: unknown) =>
  assertHookPayload('turn_settled', { conversation, inputs: [], outcome: 'completed', settledAt: 2_500 })

describe('assembleHelmxEvent', () => {
  it('passes through unknown types as CustomHelmxEvent and unwraps matching envelopes', () => {
    assert.deepEqual(assembleHelmxEvent('custom.thing', { a: 1 }, identity), { type: 'custom.thing', payload: { a: 1 } })
    assert.deepEqual(
      assembleHelmxEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 7 }, identity),
      { type: 'conversation.deleted', conversationId: 7 },
    )
  })

  it('rejects empty types, invalid payloads, session_doc, and transient events on durable stream', () => {
    const cases: ReadonlyArray<readonly [string, unknown, RegExp]> = [
      ['', { a: 1 }, /non-empty string/],
      ['notification', { level: 'verbose', title: 'x' }, /notification/],
      ['plugin.session_doc.updated', { doc: { pluginId: 'p', name: 'n', conversationId: 1, value: 1 } }, /cannot enter the global event stream/],
      ['conversation.live', { live: { conversationId: 1, text: 'hi', tools: [], updatedAt: 1 } }, /transient/],
      ['conversation.stream', { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: 1 }, /transient/],
      ['conversation.turn_context', VALID_TURN_CONTEXT, /transient/],
    ]
    for (const [type, payload, pattern] of cases) {
      assert.throws(() => assembleHelmxEvent(type, payload, identity), (err: unknown) => err instanceof HelmxError && pattern.test(err.message))
    }
  })

  it('validates optional lastEntryId, timing fields, and protocol conversation statuses across boundaries', () => {
    for (const val of [42, 0]) {
      const ev = assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, status: 'idle', lastEntryId: val }, identity)
      assert.equal((ev as { conversation: { lastEntryId?: number } }).conversation.lastEntryId, val)
    }
    for (const bad of BAD_NON_NEG_INTS) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, lastEntryId: bad }, identity), HelmxError)
    }

    const timed = { ...BASE_SUMMARY, pendingAskCount: 1, runDurationMs: 3_500, runStartedAt: 1_500, pendingAskSince: 1_800 }
    const evt = assembleHelmxEvent('conversation.upsert', timed, identity) as {
      conversation: { runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number }
    }
    assert.deepEqual([evt.conversation.runDurationMs, evt.conversation.runStartedAt, evt.conversation.pendingAskSince], [3_500, 1_500, 1_800])
    assert.doesNotThrow(() => beforeTurn(timed))
    assert.doesNotThrow(() => turnSettled({ ...BASE_SUMMARY, status: 'done', runDurationMs: 0 }))
    for (const field of ['runDurationMs', 'runStartedAt', 'pendingAskSince'] as const) {
      for (const bad of BAD_NON_NEG_INTS) {
        assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, [field]: bad }, identity), HelmxError)
        assert.throws(() => turnSettled({ ...BASE_SUMMARY, [field]: bad }), HelmxError)
      }
    }

    for (const status of CONVERSATION_STATUSES) {
      assert.doesNotThrow(() => upsert({ ...BASE_SUMMARY, status }))
      assert.doesNotThrow(() => turnSettled({ ...BASE_SUMMARY, status }))
    }
    for (const bad of ['paused', 'Working', 'idle ', '', ['working'], { status: 'idle' }, null, 1]) {
      assert.throws(() => upsert({ ...BASE_SUMMARY, status: bad }), HelmxError)
      assert.throws(
        () => turnSettled({ ...BASE_SUMMARY, status: bad }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'invalid_hook_result' &&
          /status/.test(String((err.details as { violation: string }).violation)),
      )
    }
  })

  it('preserves notification defaults and validates localized copy, view, tag, browser, and suppressWhenViewing', () => {
    assert.deepEqual(assembleHelmxEvent('notification', { level: 'warning', title: 't' }, identity), {
      type: 'notification',
      level: 'warning',
      title: 't',
    })
    assert.deepEqual(
      assembleHelmxEvent(
        'notification',
        {
          level: 'info',
          title: { en: 'Workflow completed: deploy', 'zh-CN': '工作流已完成：deploy' },
          body: { en: 'Synced 12 rows · 1.2s', 'zh-CN': '已同步 12 条 · 1.2s' },
          view: 'screen:builtin:workflow/library?run=wf_1',
          tag: 'helmx-wf-run-wf_1',
          browser: true,
          suppressWhenViewing: true,
        },
        (text) => text.replaceAll('SECRET', '[REDACTED]'),
      ),
      {
        type: 'notification',
        level: 'info',
        title: { en: 'Workflow completed: deploy', 'zh-CN': '工作流已完成：deploy' },
        body: { en: 'Synced 12 rows · 1.2s', 'zh-CN': '已同步 12 条 · 1.2s' },
        view: 'screen:builtin:workflow/library?run=wf_1',
        tag: 'helmx-wf-run-wf_1',
        browser: true,
        suppressWhenViewing: true,
      },
    )
    assert.deepEqual(
      assembleHelmxEvent(
        'notification',
        { level: 'info', title: { en: 'Leak SECRET' }, body: { en: 'token=SECRET' } },
        (text) => text.replaceAll('SECRET', '[REDACTED]'),
      ),
      {
        type: 'notification',
        level: 'info',
        title: { en: 'Leak [REDACTED]' },
        body: { en: 'token=[REDACTED]' },
      },
    )
    for (const bad of ['', 42, null, {}, []]) {
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', view: bad }, identity), HelmxError)
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', tag: bad }, identity), HelmxError)
    }
    for (const badTitle of ['   ', {}, { en: '   ' }, { fr: 'Bonjour' }]) {
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: badTitle }, identity), HelmxError)
    }
    assert.throws(
      () => assembleHelmxEvent('notification', { level: 'info', title: 't', browser: 'yes' }, identity),
      HelmxError,
    )
    assert.throws(
      () => assembleHelmxEvent('notification', { level: 'info', title: 't', suppressWhenViewing: 1 }, identity),
      HelmxError,
    )
  })
})

describe('shared ConversationSummary and ConversationInput DTO parity', () => {
  const rejectsBoth = (conversation: unknown, what: string) => {
    assert.throws(() => upsert(conversation), (err: unknown) => err instanceof HelmxError && err.code === 'invalid_event', what)
    for (const hook of [beforeTurn, turnSettled]) {
      assert.throws(
        () => hook(conversation),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && (err.details as { violation: string }).violation.length > 0,
        what,
      )
    }
  }

  it('rejects the full drift matrix on both event and hook boundaries while allowing extra fields and empty model', () => {
    const badOverrides: readonly Record<string, unknown>[] = [
      { id: 0 }, { id: 1.5 }, { stateChangeSeq: -1 }, { completionSeq: 1.5 }, { pendingAskCount: -1 },
      { createdAt: 1.5 }, { updatedAt: -1 }, { profileId: '' }, { cwd: '' },
      { tags: 'x' }, { tags: [1] }, { ownedBy: 'robot' }, { parentConversationId: 0 }, { nodeId: 1 },
      { thinkingLevel: 5 }, { thinkingLevelOverride: false }, { lastEntryId: -1 },
      { contextUsage: { tokens: -1 } }, { contextUsage: { tokens: 1, stray: true } },
      { effectiveModelRef: 1 }, { runtimeModelOverride: 'yes' },
    ]
    for (const over of badOverrides) rejectsBoth({ ...BASE_SUMMARY, ...over }, JSON.stringify(over))
    const { thinkingLevel: _dropped, ...withoutThinking } = BASE_SUMMARY
    rejectsBoth(withoutThinking, 'missing thinkingLevel')
    rejectsBoth('not-an-object', 'non-object conversation')

    assert.doesNotThrow(() => upsert({ ...BASE_SUMMARY, model: '', extra: 1 }))
    assert.doesNotThrow(() => beforeTurn({ ...BASE_SUMMARY, model: '', extra: 1 }))
  })

  it('accepts blank title on conversation.upsert while rejecting it on hook boundaries', () => {
    const fresh = assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, title: '' }, identity)
    assert.equal((fresh as { conversation: { title: string } }).conversation.title, '')
    for (const hook of [beforeTurn, turnSettled]) {
      assert.throws(
        () => hook({ ...BASE_SUMMARY, title: '' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && /title/.test(err.message),
      )
    }
  })

  it('validates shared ConversationInput base across input/before_turn/turn_settled hooks', () => {
    const input = { id: 'in-1', text: '', origin: 'human', createdAt: 0 }
    assert.doesNotThrow(() => assertHookPayload('input', { conversationId: 1, input }))
    assert.doesNotThrow(() =>
      assertHookPayload('turn_settled', {
        conversation: BASE_SUMMARY,
        inputs: [{ ...input, whenBusy: 'followUp', whenPendingAsk: 'reject', meta: { a: 1 }, attachments: [{ id: 'a', name: 'n', mimeType: 'text/plain', size: 0 }] }],
        outcome: 'completed',
        settledAt: 1,
      }),
    )
    const badInputs: readonly Record<string, unknown>[] = [
      { origin: 'system' }, { whenBusy: 'queue' }, { whenPendingAsk: 'steer' },
      { createdAt: -1 }, { meta: [] }, { attachments: ['a'] },
      { attachments: [{ id: ' ', name: 'n', mimeType: 'text/plain', size: 1 }] },
    ]
    for (const over of badInputs) {
      assert.throws(
        () => assertHookPayload('input', { conversationId: 1, input: { ...input, ...over } }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result',
      )
      assert.throws(
        () => assertHookPayload('before_turn', { conversation: BASE_SUMMARY, inputs: [{ ...input, ...over }], tools: [], sections: [], messages: [] }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result',
      )
    }
  })
})

describe('validateAndRedactConversationLive, assertSessionDocUpdateShape & pruneUndefined', () => {
  it('validates, prunes undefined, redacts secrets, and rejects malformed ConversationLive payloads', () => {
    const redact = (t: string) => t.replaceAll('sk-secret', '[REDACTED]')
    const live = validateAndRedactConversationLive(
      {
        conversationId: 3,
        text: 'hello sk-secret',
        thinking: undefined,
        tools: [{ callId: 'c1', toolName: 'bash', status: 'running', input: { token: 'sk-secret' } }],
        updatedAt: 123,
      },
      redact,
    )
    assert.equal(live.conversationId, 3)
    assert.equal(live.text, 'hello [REDACTED]')
    assert.equal('thinking' in live, false)
    assert.equal((live.tools[0]?.input as { token?: string }).token, '[REDACTED]')

    const badLives: readonly unknown[] = [
      null, {},
      { live: { conversationId: 1, text: '', tools: [], updatedAt: 1 } },
      { conversationId: 0, text: '', tools: [], updatedAt: 1 },
      { conversationId: -1, text: '', tools: [], updatedAt: 1 },
      { conversationId: 1, text: 123, tools: [], updatedAt: 1 },
      { conversationId: 1, text: '', tools: 'bad', updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], updatedAt: Number.NaN },
      { conversationId: 1, text: '', tools: [], thinking: 42, updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], queuedInputs: 'bad', updatedAt: 1 },
    ]
    for (const bad of badLives) assert.throws(() => validateAndRedactConversationLive(bad, identity), HelmxError)
  })

  it('validates session_doc updates and prunes undefined without touching non-plain values', () => {
    const doc = { pluginId: 'p', name: 'n', conversationId: 3, value: { x: 1 } }
    assert.equal(assertSessionDocUpdateShape({ doc }), doc)
    assert.throws(() => assertSessionDocUpdateShape({}), HelmxError)
    assert.throws(() => assertSessionDocUpdateShape({ doc: { pluginId: '', name: 'n', conversationId: 3, value: 1 } }), HelmxError)
    assert.throws(() => assertSessionDocUpdateShape({ doc: { pluginId: 'p', name: 'n', conversationId: 3, value: 1, deleted: false } }), /deleted/)

    const date = new Date(0)
    const out = pruneUndefined({ a: 1, b: undefined, c: [{ d: undefined, e: 2 }], f: date, g: null }, new WeakSet()) as Record<string, unknown>
    assert.deepEqual(Object.keys(out).sort(), ['a', 'c', 'f', 'g'])
    assert.equal(out['f'], date)
    assert.deepEqual(out['c'], [{ e: 2 }])
  })
})

describe('validateConversationStreamEvent & validateConversationTurnContextEvent', () => {
  it('accepts valid stream events (pruning undefined) and rejects malformed/inconsistent facts', () => {
    const base = { type: 'conversation.stream' as const, conversationId: 1, taskId: 2, attempt: 1 }
    assert.equal(validateConversationStreamEvent({ ...base, kind: 'request_start', at: 0 }).kind, 'request_start')
    const blockStart = validateConversationStreamEvent({
      ...base, kind: 'block_start', blockType: 'toolCall', chars: 4, cjkChars: 0, usageOutput: undefined, at: 50,
    })
    assert.equal(blockStart.kind, 'block_start')
    assert.equal('usageOutput' in blockStart, false)
    assert.equal(validateConversationStreamEvent({ ...base, kind: 'delta', blockType: 'text', chars: 6, cjkChars: 4, usageOutput: 12, at: 80 }).kind, 'delta')
    assert.equal(validateConversationStreamEvent({ ...base, kind: 'response_end', stopReason: 'stop', usageOutput: 42, at: 120 }).kind, 'response_end')

    const badStreams: readonly unknown[] = [
      null, {},
      { ...base, kind: 'request_start', conversationId: 0, at: 1 },
      { ...base, kind: 'request_start', at: Number.NaN },
      { ...base, kind: 'request_start', at: -1 },
      { ...base, kind: 'request_start', at: 1, extra: 'leak' },
      { ...base, kind: 'block_start', blockType: 'text', cjkChars: 1, at: 1 },
      { ...base, kind: 'block_start', blockType: 'toolCall', chars: 2, cjkChars: 3, at: 1 },
      { ...base, kind: 'delta', blockType: 'text', chars: 2, cjkChars: 3, at: 1 },
      { ...base, kind: 'delta', blockType: 'image', chars: 2, cjkChars: 0, at: 1 },
      { ...base, kind: 'block_end', blockType: 'thinking', usageOutput: 0, at: 1 },
      { ...base, kind: 'response_end', stopReason: '', at: 1 },
    ]
    for (const bad of badStreams) assert.throws(() => validateConversationStreamEvent(bad), HelmxError)
  })

  it('accepts valid turn_context payloads (pruning section tone) and rejects malformed hashes/sums/counts', () => {
    const validated = validateConversationTurnContextEvent(VALID_TURN_CONTEXT)
    assert.equal(validated.conversationId, 1)
    assert.equal('tone' in validated.sections[0]!, false)
    assert.equal(validated.sections[1]!.tone, 'warn')

    const badContexts: readonly unknown[] = [
      null, {},
      { ...VALID_TURN_CONTEXT, extra: 'leak' },
      { ...VALID_TURN_CONTEXT, conversationId: 0 },
      { ...VALID_TURN_CONTEXT, model: '' },
      { ...VALID_TURN_CONTEXT, at: Number.NaN },
      { ...VALID_TURN_CONTEXT, prefixSha256: 'not-sha256' },
      { ...VALID_TURN_CONTEXT, toolCount: 2 },
      { ...VALID_TURN_CONTEXT, sectionsChars: 99 },
      { ...VALID_TURN_CONTEXT, sections: [{ id: 'a', chars: 10, sha256: '1'.repeat(64), tone: 'err' }] },
    ]
    for (const bad of badContexts) assert.throws(() => validateConversationTurnContextEvent(bad), HelmxError)
  })
})

describe('assertBodySchema unknown-field diagnostics', () => {
  interface TypeBoxIssue {
    keyword?: string
    instancePath?: string
    params?: { additionalProperties?: unknown }
  }
  const captureValidation = (fn: () => unknown): ValidationError => {
    try {
      fn()
    } catch (error) {
      assert.ok(error instanceof ValidationError, `expected ValidationError, got ${String(error)}`)
      return error
    }
    throw new Error('expected a ValidationError to be thrown')
  }

  it('single unknown field: message names the field and the error contract stays intact', () => {
    const error = captureValidation(() =>
      assertBodySchema(REQUEST_SCHEMAS.conversationFork, { entryId: 1, rogue: true }, 'fork body'),
    )
    assert.ok(error.status === 400 && error.code === 'validation_error')
    assert.match(error.message, /^fork body: /)
    assert.ok(error.message.endsWith(' (unsupported field(s): rogue)'), error.message)
    const issues = (error.details as { errors: TypeBoxIssue[] }).errors
    assert.ok(Array.isArray(issues) && issues.some((issue) => issue.keyword === 'additionalProperties'))
  })

  it('root and nested unknown fields are merged in issue order and deduplicated', () => {
    const error = captureValidation(() =>
      parseInputBody({
        text: 'hi',
        rogueRoot: 1,
        references: [
          { provider: 'core:workspace', id: 'a.ts', label: 'a.ts', rogueNested: 2 },
          { provider: 'core:workspace', id: 'b.ts', label: 'b.ts', rogueNested: 3 },
        ],
      }),
    )
    assert.ok(error.message.endsWith(' (unsupported field(s): rogueRoot, rogueNested)'), error.message)
  })

  it('no suffix for unrelated failures; valid bodies still pass through', () => {
    const error = captureValidation(() => parseConversationForkBody({ entryId: 0 }))
    assert.match(error.message, /\/entryId must be >= 1/)
    assert.doesNotMatch(error.message, /unsupported field/)
    assert.deepEqual(parseConversationForkBody({ entryId: 5, title: 'ok' }), { entryId: 5, title: 'ok' })
    assert.deepEqual(parseConversationForkBody({}), {})
  })
})
