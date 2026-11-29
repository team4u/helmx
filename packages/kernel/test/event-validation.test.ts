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
    for (const bad of ['paused', 'Working', 'idle ', '']) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...summary, status: bad }, identity), HelmxError)
      assert.throws(
        () => assertHookPayload('turn_settled', { conversation: { ...summary, status: bad }, inputs: [], outcome: 'completed', settledAt: 2 }),
        /field status must be one of working\|blocked\|done\|idle\|error/,
      )
    }
    // Non-string values are never stringified into a valid status (the hook validator used to coerce `['working']`).
    for (const bad of [['working'], { status: 'idle' }, null, 1]) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...summary, status: bad }, identity), HelmxError)
      assert.throws(
        () => assertHookPayload('turn_settled', { conversation: { ...summary, status: bad }, inputs: [], outcome: 'completed', settledAt: 2 }),
        /field status must be one of/,
      )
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
