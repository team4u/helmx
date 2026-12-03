/**
 * Unit tests for event-validation pure functions: `assembleHelmxEvent` (message envelope, unknown type passthrough,
 * explicit throw on invalid shape) and `pruneUndefined` (strip undefined, preserve non-plain values).
 * Runtime behavior through `EventHub.publish` is fully covered in `events.test.ts`; here we test the pure function boundaries directly.
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { CONVERSATION_STATUSES, HelmxError } from '@helmx/protocol'
import {
  assembleHelmxEvent,
  assertSessionDocUpdateShape,
  pruneUndefined,
  validateAndRedactConversationLive,
  validateConversationStreamEvent,
  validateConversationTurnContextEvent,
} from '../src/runtime/event-validation.js'
import { assertHookPayload } from '../src/plugins/hooks.js'

const identity = (t: string) => t

describe('assembleHelmxEvent', { timeout: 60_000 }, () => {
  it('unknown type passes through unchanged as CustomHelmxEvent (does not pretend to be notification)', { timeout: 60_000 }, () => {
    const event = assembleHelmxEvent('custom.thing', { a: 1 }, identity)
    assert.deepEqual(event, { type: 'custom.thing', payload: { a: 1 } })
  })

  it('full message envelope: preserves same-named type field in payload without nesting', { timeout: 60_000 }, () => {
    const event = assembleHelmxEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 7 }, identity)
    assert.deepEqual(event, { type: 'conversation.deleted', conversationId: 7 })
  })

  it('invalid payload explicitly throws HelmxError (never silently coerces)', { timeout: 60_000 }, () => {
    assert.throws(() => assembleHelmxEvent('', { a: 1 }, identity), HelmxError)
    assert.throws(() => assembleHelmxEvent('notification', { level: 'verbose', title: 'x' }, identity), /notification/)
    assert.throws(
      () => assembleHelmxEvent('plugin.session_doc.updated', { doc: { pluginId: 'p', name: 'n', conversationId: 1, value: 1 } }, identity),
      /cannot enter the global event stream/,
    )
    assert.throws(
      () =>
        assembleHelmxEvent(
          'conversation.live',
          { live: { conversationId: 1, text: 'hi', tools: [], updatedAt: 1 } },
          identity,
        ),
      /transient/,
    )
    assert.throws(
      () =>
        assembleHelmxEvent(
          'conversation.stream',
          { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: 1 },
          identity,
        ),
      /transient/,
    )
    assert.throws(
      () =>
        assembleHelmxEvent(
          'conversation.turn_context',
          {
            type: 'conversation.turn_context',
            conversationId: 1,
            taskId: 1,
            attempt: 1,
            model: 'faux/faux-1',
            at: 1,
            baseSystemChars: 10,
            baseSystemSha256: 'a'.repeat(64),
            sections: [],
            sectionsChars: 0,
            sectionsSha256: 'b'.repeat(64),
            toolCount: 0,
            toolNames: [],
            toolsChars: 0,
            toolsSha256: 'c'.repeat(64),
            prefixSha256: 'd'.repeat(64),
            historyMessageCount: 1,
            historyChars: 8,
            historyEstimatedTokens: 2,
            totalEstimatedTokens: 5,
          },
          identity,
        ),
      /transient/,
    )
  })

  it('conversation.upsert validates optional non-negative integer lastEntryId', { timeout: 60_000 }, () => {
    const base = {
      id: 1,
      title: 't',
      profileId: 'assistant',
      tags: [],
      cwd: '/tmp',
      model: 'm',
      thinkingLevel: '',
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    const ok = assembleHelmxEvent('conversation.upsert', { ...base, lastEntryId: 42 }, identity)
    assert.equal((ok as { conversation: { lastEntryId?: number } }).conversation.lastEntryId, 42)
    const zero = assembleHelmxEvent('conversation.upsert', { ...base, lastEntryId: 0 }, identity)
    assert.equal((zero as { conversation: { lastEntryId?: number } }).conversation.lastEntryId, 0)
    for (const bad of [-1, 1.5, Number.NaN, '42', Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...base, lastEntryId: bad }, identity), HelmxError)
    }
  })

  it('conversation.upsert and hook payload validators check optional timing fields (runDurationMs/runStartedAt/pendingAskSince)', { timeout: 60_000 }, () => {
    const base = {
      id: 1,
      title: 't',
      profileId: 'assistant',
      tags: [],
      cwd: '/tmp',
      model: 'm',
      thinkingLevel: '',
      status: 'working' as const,
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 1,
      createdAt: 1_000,
      updatedAt: 2_000,
    }
    const valid = { ...base, runDurationMs: 3_500, runStartedAt: 1_500, pendingAskSince: 1_800 }
    const evt = assembleHelmxEvent('conversation.upsert', valid, identity) as {
      conversation: { runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number }
    }
    assert.equal(evt.conversation.runDurationMs, 3_500)
    assert.equal(evt.conversation.runStartedAt, 1_500)
    assert.equal(evt.conversation.pendingAskSince, 1_800)

    assert.doesNotThrow(() =>
      assertHookPayload('before_turn', {
        conversation: valid,
        inputs: [],
        tools: [],
        sections: [],
        messages: [],
      }),
    )
    assert.doesNotThrow(() =>
      assertHookPayload('turn_settled', {
        conversation: { ...base, status: 'done', pendingAskCount: 0, runDurationMs: 0 },
        inputs: [],
        outcome: 'completed',
        settledAt: 2_500,
      }),
    )

    for (const field of ['runDurationMs', 'runStartedAt', 'pendingAskSince'] as const) {
      for (const bad of [-1, 1.5, Number.NaN, '100', Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(
          () => assembleHelmxEvent('conversation.upsert', { ...base, [field]: bad }, identity),
          HelmxError,
          `conversation.upsert must reject invalid ${field}=${String(bad)}`,
        )
        assert.throws(
          () =>
            assertHookPayload('turn_settled', {
              conversation: { ...base, [field]: bad },
              inputs: [],
              outcome: 'completed',
              settledAt: 2_500,
            }),
          HelmxError,
          `assertHookPayload must reject invalid ${field}=${String(bad)}`,
        )
      }
    }
  })

  it('conversation status is the protocol enum: unknown or non-string statuses are rejected by both validators', { timeout: 60_000 }, () => {
    const summary = {
      id: 1,
      title: 't',
      profileId: 'assistant',
      tags: [],
      cwd: '/tmp',
      model: 'm',
      thinkingLevel: '',
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    for (const status of CONVERSATION_STATUSES) {
      assert.doesNotThrow(() => assembleHelmxEvent('conversation.upsert', { ...summary, status }, identity))
      assert.doesNotThrow(() => assertHookPayload('turn_settled', { conversation: { ...summary, status }, inputs: [], outcome: 'completed', settledAt: 2 }))
    }
    // The hook boundary now validates through the shared DTO schema; the violation names the status field
    // while the event boundary keeps its own error code.
    const hookRejects = (conversation: unknown) =>
      assert.throws(
        () => assertHookPayload('turn_settled', { conversation, inputs: [], outcome: 'completed', settledAt: 2 }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'invalid_hook_result' &&
          /status/.test(String((err.details as { violation: string }).violation)),
      )
    for (const bad of ['paused', 'Working', 'idle ', '']) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...summary, status: bad }, identity), HelmxError)
      hookRejects({ ...summary, status: bad })
    }
    // Non-string values are never stringified into a valid status (both validators used to coerce `['working']`).
    for (const bad of [['working'], { status: 'idle' }, null, 1]) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...summary, status: bad }, identity), HelmxError)
      hookRejects({ ...summary, status: bad })
    }
  })

  it('valid notification payload preserves optional field default semantics', { timeout: 60_000 }, () => {
    const event = assembleHelmxEvent('notification', { level: 'warning', title: 't' }, identity)
    assert.deepEqual(event, { type: 'notification', level: 'warning', title: 't' })
  })

  it('notification accepts an optional deep-link view string and rejects malformed values', { timeout: 60_000 }, () => {
    const withView = assembleHelmxEvent(
      'notification',
      { level: 'info', title: 't', view: 'screen:demo-desk/main?item=demo-1' },
      identity,
    )
    assert.deepEqual(withView, {
      type: 'notification',
      level: 'info',
      title: 't',
      view: 'screen:demo-desk/main?item=demo-1',
    })
    for (const bad of ['', 42, null, {}, []]) {
      assert.throws(
        () => assembleHelmxEvent('notification', { level: 'info', title: 't', view: bad }, identity),
        HelmxError,
      )
    }
  })
})

describe('shared ConversationSummary base (conversation.upsert + hook payloads)', { timeout: 60_000 }, () => {
  const base = {
    id: 1,
    title: 't',
    profileId: 'assistant',
    tags: [],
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
  const upsert = (conversation: unknown) => assembleHelmxEvent('conversation.upsert', { conversation }, identity)
  const beforeTurn = (conversation: unknown) =>
    assertHookPayload('before_turn', { conversation, inputs: [], tools: [], sections: [], messages: [] })
  const turnSettled = (conversation: unknown) =>
    assertHookPayload('turn_settled', { conversation, inputs: [], outcome: 'completed', settledAt: 1 })
  const rejectsBoth = (conversation: unknown, what: string) => {
    assert.throws(() => upsert(conversation), (err: unknown) => err instanceof HelmxError && err.code === 'invalid_event', `conversation.upsert must reject ${what}`)
    for (const hook of [beforeTurn, turnSettled]) {
      assert.throws(
        () => hook(conversation),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && (err.details as { violation: string }).violation.length > 0,
        `hook payload must reject ${what}`,
      )
    }
  }

  it('the same drift matrix is rejected on both boundaries, each with its own error code and diagnostics', { timeout: 60_000 }, () => {
    // Formerly lax only on the event side (hand-written hook predicates were already strict).
    for (const over of [
      { id: 0 },
      { id: 1.5 },
      { stateChangeSeq: -1 },
      { completionSeq: 1.5 },
      { pendingAskCount: -1 },
      { createdAt: 1.5 },
      { updatedAt: -1 },
      { profileId: '' },
      { cwd: '' },
    ]) {
      rejectsBoth({ ...base, ...over }, JSON.stringify(over))
    }
    // Formerly lax only on the hook side (optional fields were not checked at all).
    for (const over of [
      { tags: 'x' },
      { tags: [1] },
      { ownedBy: 'robot' },
      { parentConversationId: 0 },
      { nodeId: 1 },
      { thinkingLevel: 5 },
      { thinkingLevelOverride: false },
      { lastEntryId: -1 },
      { contextUsage: { tokens: -1 } },
      { contextUsage: { tokens: 1, stray: true } },
      { effectiveModelRef: 1 },
      { runtimeModelOverride: 'yes' },
    ]) {
      rejectsBoth({ ...base, ...over }, JSON.stringify(over))
    }
    const { thinkingLevel: _dropped, ...withoutThinking } = base
    rejectsBoth(withoutThinking, 'missing thinkingLevel')
    rejectsBoth('not-an-object', 'non-object conversation')

    // Shared acceptance: unconfigured model/thinking default to '' and extra fields pass through.
    assert.doesNotThrow(() => upsert({ ...base, model: '', extra: 1 }))
    assert.doesNotThrow(() => beforeTurn({ ...base, model: '', extra: 1 }))
  })

  it('blank title is hook-only: conversation.upsert accepts a fresh `title: ""` while before_turn/turn_settled reject it', { timeout: 60_000 }, () => {
    const fresh = assembleHelmxEvent('conversation.upsert', { ...base, title: '' }, identity)
    assert.equal((fresh as { conversation: { title: string } }).conversation.title, '')
    for (const hook of [beforeTurn, turnSettled]) {
      assert.throws(
        () => hook({ ...base, title: '' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && /title/.test(err.message),
      )
    }
  })

  it('input/before_turn/turn_settled hook payloads share one ConversationInput base (policies, meta, attachment refs)', { timeout: 60_000 }, () => {
    const input = { id: 'in-1', text: '', origin: 'human', createdAt: 0 }
    assert.doesNotThrow(() => assertHookPayload('input', { conversationId: 1, input }))
    assert.doesNotThrow(() =>
      assertHookPayload('turn_settled', {
        conversation: base,
        inputs: [{ ...input, whenBusy: 'followUp', whenPendingAsk: 'reject', meta: { a: 1 }, attachments: [{ id: 'a', name: 'n', mimeType: 'text/plain', size: 0 }] }],
        outcome: 'completed',
        settledAt: 1,
      }),
    )
    for (const over of [
      { origin: 'system' },
      { whenBusy: 'queue' },
      { whenPendingAsk: 'steer' },
      { createdAt: -1 },
      { meta: [] },
      { attachments: ['a'] },
      { attachments: [{ id: ' ', name: 'n', mimeType: 'text/plain', size: 1 }] },
    ]) {
      assert.throws(
        () => assertHookPayload('input', { conversationId: 1, input: { ...input, ...over } }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result',
        `input hook must reject ${JSON.stringify(over)}`,
      )
      assert.throws(
        () => assertHookPayload('before_turn', { conversation: base, inputs: [{ ...input, ...over }], tools: [], sections: [], messages: [] }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result',
        `before_turn hook must reject ${JSON.stringify(over)}`,
      )
    }
  })
})

describe('validateAndRedactConversationLive', { timeout: 60_000 }, () => {
  it('validates ConversationLive shape, prunes undefined, and redacts secrets', { timeout: 60_000 }, () => {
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
  })

  it('rejects malformed ConversationLive payloads explicitly', { timeout: 60_000 }, () => {
    for (const bad of [
      null,
      {},
      { live: { conversationId: 1, text: '', tools: [], updatedAt: 1 } },
      { conversationId: 0, text: '', tools: [], updatedAt: 1 },
      { conversationId: -1, text: '', tools: [], updatedAt: 1 },
      { conversationId: 1, text: 123, tools: [], updatedAt: 1 },
      { conversationId: 1, text: '', tools: 'bad', updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], updatedAt: Number.NaN },
      { conversationId: 1, text: '', tools: [], thinking: 42, updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], queuedInputs: 'bad', updatedAt: 1 },
    ]) {
      assert.throws(() => validateAndRedactConversationLive(bad, identity), HelmxError)
    }
  })
})

describe('assertSessionDocUpdateShape', { timeout: 60_000 }, () => {
  it('valid doc returns unchanged; invalid shape explicitly throws', { timeout: 60_000 }, () => {
    const doc = { pluginId: 'p', name: 'n', conversationId: 3, value: { x: 1 } }
    assert.equal(assertSessionDocUpdateShape({ doc }), doc)
    assert.throws(() => assertSessionDocUpdateShape({}), HelmxError)
    assert.throws(() => assertSessionDocUpdateShape({ doc: { pluginId: '', name: 'n', conversationId: 3, value: 1 } }), HelmxError)
    assert.throws(
      () => assertSessionDocUpdateShape({ doc: { pluginId: 'p', name: 'n', conversationId: 3, value: 1, deleted: false } }),
      /deleted/,
    )
  })
})

describe('pruneUndefined', { timeout: 60_000 }, () => {
  it('recursively removes undefined optional fields; non-plain values return unchanged', { timeout: 60_000 }, () => {
    const date = new Date(0)
    const input = { a: 1, b: undefined, c: [{ d: undefined, e: 2 }], f: date, g: null }
    const out = pruneUndefined(input, new WeakSet()) as Record<string, unknown>
    assert.deepEqual(Object.keys(out).sort(), ['a', 'c', 'f', 'g'])
    assert.equal(out['f'], date)
    assert.deepEqual(out['c'], [{ e: 2 }])
  })
})

describe('validateConversationStreamEvent', { timeout: 60_000 }, () => {
  it('accepts valid content-free ConversationStreamEvent payloads and prunes undefined optional fields', { timeout: 60_000 }, () => {
    const req = validateConversationStreamEvent({
      type: 'conversation.stream',
      kind: 'request_start',
      conversationId: 1,
      taskId: 2,
      attempt: 1,
      at: 0,
    })
    assert.equal(req.kind, 'request_start')

    const toolStart = validateConversationStreamEvent({
      type: 'conversation.stream',
      kind: 'block_start',
      conversationId: 1,
      taskId: 2,
      attempt: 1,
      blockType: 'toolCall',
      chars: 4,
      cjkChars: 0,
      usageOutput: undefined,
      at: 50,
    })
    assert.equal(toolStart.kind, 'block_start')
    assert.equal('usageOutput' in toolStart, false)

    const delta = validateConversationStreamEvent({
      type: 'conversation.stream',
      kind: 'delta',
      conversationId: 1,
      taskId: 2,
      attempt: 1,
      blockType: 'text',
      chars: 6,
      cjkChars: 4,
      usageOutput: 12,
      at: 80,
    })
    assert.equal(delta.kind, 'delta')

    const end = validateConversationStreamEvent({
      type: 'conversation.stream',
      kind: 'response_end',
      conversationId: 1,
      taskId: 2,
      attempt: 1,
      stopReason: 'stop',
      usageOutput: 42,
      at: 120,
    })
    assert.equal(end.kind, 'response_end')
  })

  it('explicitly rejects malformed or inconsistent stream facts', { timeout: 60_000 }, () => {
    for (const bad of [
      null,
      {},
      { type: 'conversation.stream', kind: 'request_start', conversationId: 0, taskId: 1, attempt: 1, at: 1 },
      { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: Number.NaN },
      { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: -1 },
      { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: 1, extra: 'leak' },
      { type: 'conversation.stream', kind: 'block_start', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', cjkChars: 1, at: 1 },
      { type: 'conversation.stream', kind: 'block_start', conversationId: 1, taskId: 1, attempt: 1, blockType: 'toolCall', chars: 2, cjkChars: 3, at: 1 },
      { type: 'conversation.stream', kind: 'delta', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', chars: 2, cjkChars: 3, at: 1 },
      { type: 'conversation.stream', kind: 'delta', conversationId: 1, taskId: 1, attempt: 1, blockType: 'image', chars: 2, cjkChars: 0, at: 1 },
      { type: 'conversation.stream', kind: 'block_end', conversationId: 1, taskId: 1, attempt: 1, blockType: 'thinking', usageOutput: 0, at: 1 },
      { type: 'conversation.stream', kind: 'response_end', conversationId: 1, taskId: 1, attempt: 1, stopReason: '', at: 1 },
    ]) {
      assert.throws(() => validateConversationStreamEvent(bad), HelmxError)
    }
  })
})

describe('validateConversationTurnContextEvent', { timeout: 60_000 }, () => {
  const validTurnContext = {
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

  it('accepts valid content-free turn_context payloads and prunes undefined section tone', { timeout: 60_000 }, () => {
    const validated = validateConversationTurnContextEvent(validTurnContext)
    assert.equal(validated.conversationId, 1)
    assert.equal('tone' in validated.sections[0]!, false)
    assert.equal(validated.sections[1]!.tone, 'warn')
  })

  it('rejects malformed hashes, mismatched counts/char sums, extra keys, and non-finite bounds', { timeout: 60_000 }, () => {
    for (const bad of [
      null,
      {},
      { ...validTurnContext, extra: 'leak' },
      { ...validTurnContext, conversationId: 0 },
      { ...validTurnContext, model: '' },
      { ...validTurnContext, at: Number.NaN },
      { ...validTurnContext, prefixSha256: 'not-sha256' },
      { ...validTurnContext, toolCount: 2 },
      { ...validTurnContext, sectionsChars: 99 },
      { ...validTurnContext, sections: [{ id: 'a', chars: 10, sha256: '1'.repeat(64), tone: 'err' }] },
    ]) {
      assert.throws(() => validateConversationTurnContextEvent(bad), HelmxError)
    }
  })
})
