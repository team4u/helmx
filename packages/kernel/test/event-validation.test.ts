import { workspaceFileRef } from '@helmx/protocol/browser'
import { isHelmxError } from './helpers/errors.js'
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
import { assertBodySchema, normalizeConversationForkBody, ValidationError } from '../src/shared/request-validation.js'

const identity = (t: string) => t
const BAD_NON_NEG_INTS: readonly unknown[] = [-1, 1.5, Number.NaN, '42', Number.MAX_SAFE_INTEGER + 1]

const BASE_SUMMARY = {
  id: 1, title: 't', profileId: 'assistant', tags: [] as string[], cwd: '/tmp', model: 'm',
  thinkingLevel: '', status: 'working' as const, stateChangeSeq: 1, completionSeq: 0,
  unread: false, pinned: false, pendingAskCount: 0, createdAt: 1_000, touchedAt: 1_500, updatedAt: 2_000,
}

const VALID_TURN_CONTEXT = {
  type: 'conversation.turn_context' as const, conversationId: 1, taskId: 2, attempt: 1, model: 'faux/faux-1', at: 100,
  baseSystemChars: 120, baseSystemSha256: '0'.repeat(64),
  sections: [
    { id: 'profile.system', chars: 80, sha256: '1'.repeat(64), tone: undefined },
    { id: 'profile.assets-missing', chars: 20, sha256: '2'.repeat(64), tone: 'warn' as const },
  ],
  sectionsChars: 100, sectionsSha256: '3'.repeat(64), toolCount: 1, toolNames: ['bash'],
  toolsChars: 64, toolsSha256: '4'.repeat(64), prefixSha256: '5'.repeat(64),
  historyMessageCount: 2, historyChars: 40, historyEstimatedTokens: 10, totalEstimatedTokens: 81,
}

const upsert = (conversation: unknown) => assembleHelmxEvent('conversation.upsert', { conversation }, identity)
const beforeTurn = (conversation: unknown) => assertHookPayload('before_turn', { conversation, inputs: [], tools: [], sections: [], messages: [] })
const turnSettled = (conversation: unknown) => assertHookPayload('turn_settled', { conversation, inputs: [], outcome: 'completed', settledAt: 2_500 })

describe('assembleHelmxEvent & notification validation', () => {
  it('publishes only declared envelope fields while preserving nested DTOs and custom payloads', () => {
    const cases = {
      'conversation.deleted': { conversationId: 1 },
      'conversation.entry': { conversationId: 1, entry: { id: 1, kind: 'message', taskId: 2 } },
      'ask.resolved': { askId: 'ask', status: 'answered', answers: { choice: ['one'] } },
      'plugin.changed': { plugin: { id: 'test:demo', nested: 'kept' }, ui: [] },
      'plugin.doc.updated': { doc: { pluginId: 'test:demo', name: 'doc', value: { nested: 'kept' } } },
      'node.changed': { node: { id: 'node', kind: 'byom', online: true }, removed: false },
      'profile.changed': { profile: { id: 'profile' } },
      'templates.changed': { template: { id: 'template', label: 'Template', prompt: '' }, removed: true },
      'ui_preferences.changed': { preferences: { sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } } },
      notification: { level: 'info', title: 'title', browser: false },
    }
    for (const [type, payload] of Object.entries(cases)) {
      assert.deepEqual(assembleHelmxEvent(type, { type: 'ignored', ...payload, stray: 'private' }, identity), { type, ...payload })
    }
    const payload = { providers: ['p'], extension: 'kept' }
    assert.deepEqual(assembleHelmxEvent('models.changed', payload, identity), { type: 'models.changed', payload })
    assert.deepEqual(assembleHelmxEvent('__proto__', payload, identity), { type: '__proto__', payload })
  })

  it('handles custom/unwrapped events, rejects transient/invalid durable events, and validates timing/status/notification', () => {
    assert.deepEqual(assembleHelmxEvent('custom.thing', { a: 1 }, identity), { type: 'custom.thing', payload: { a: 1 } })
    assert.deepEqual(assembleHelmxEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 7 }, identity), { type: 'conversation.deleted', conversationId: 7 })

    for (const [type, payload, pat] of [
      ['', { a: 1 }, /non-empty string/],
      ['notification', { level: 'verbose', title: 'x' }, /notification/],
      ['plugin.session_doc.updated', { doc: { pluginId: 'p', name: 'n', conversationId: 1, value: 1 } }, /cannot enter the global event stream/],
      ['conversation.live', { live: { conversationId: 1, text: 'hi', tools: [], updatedAt: 1 } }, /transient/],
      ['conversation.stream', { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: 1 }, /transient/],
      ['conversation.turn_context', VALID_TURN_CONTEXT, /transient/],
    ] as const) {
      assert.throws(() => assembleHelmxEvent(type, payload, identity), (e: unknown) => e instanceof HelmxError && pat.test(e.message))
    }

    // Optional lastEntryId, timing fields, and statuses
    for (const val of [42, 0]) {
      assert.equal((assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, status: 'idle', lastEntryId: val }, identity) as { conversation: { lastEntryId?: number } }).conversation.lastEntryId, val)
    }
    for (const bad of BAD_NON_NEG_INTS) {
      assert.throws(() => assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, lastEntryId: bad }, identity), HelmxError)
    }

    const timed = { ...BASE_SUMMARY, pendingAskCount: 1, runDurationMs: 3_500, runStartedAt: 1_500, pendingAskSince: 1_800 }
    const evt = assembleHelmxEvent('conversation.upsert', timed, identity) as { conversation: { runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number } }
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
      assert.throws(() => turnSettled({ ...BASE_SUMMARY, status: bad }), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_hook_result' && /status/.test(String((e.details as { violation: string }).violation)))
    }

    // Notification defaults, localized copy, redaction, and rejections
    assert.deepEqual(assembleHelmxEvent('notification', { level: 'warning', title: 't' }, identity), { type: 'notification', level: 'warning', title: 't' })
    const redact = (t: string) => t.replaceAll('SECRET', '[REDACTED]')
    const loc = { level: 'info', title: { en: 'Workflow completed: deploy', 'zh-CN': '工作流已完成：deploy' }, body: { en: 'Synced 12 rows · 1.2s', 'zh-CN': '已同步 12 条 · 1.2s' }, view: 'screen:builtin:workflow/library?run=wf_1', tag: 'helmx-wf-run-wf_1', browser: true, suppressWhenViewing: true }
    assert.deepEqual(assembleHelmxEvent('notification', loc, redact), { type: 'notification', ...loc })
    assert.deepEqual(assembleHelmxEvent('notification', { level: 'info', title: { en: 'Leak SECRET' }, body: { en: 'token=SECRET' } }, redact), { type: 'notification', level: 'info', title: { en: 'Leak [REDACTED]' }, body: { en: 'token=[REDACTED]' } })
    for (const bad of ['', 42, null, {}, []]) {
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', view: bad }, identity), HelmxError)
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', tag: bad }, identity), HelmxError)
    }
    for (const badTitle of ['   ', {}, { en: '   ' }, { fr: 'Bonjour' }]) {
      assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: badTitle }, identity), HelmxError)
    }
    assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', browser: 'yes' }, identity), HelmxError)
    assert.throws(() => assembleHelmxEvent('notification', { level: 'info', title: 't', suppressWhenViewing: 1 }, identity), HelmxError)
  })
})

describe('shared ConversationSummary and ConversationInput DTO parity', () => {
  it('enforces summary/title/input drift matrix across event and hook boundaries', () => {
    const rejectsBoth = (conv: unknown, what: string) => {
      assert.throws(() => upsert(conv), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_event', what)
      for (const hook of [beforeTurn, turnSettled]) {
        assert.throws(() => hook(conv), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_hook_result' && (e.details as { violation: string }).violation.length > 0, what)
      }
    }
    for (const over of [
      { id: 0 }, { id: 1.5 }, { stateChangeSeq: -1 }, { completionSeq: 1.5 }, { pendingAskCount: -1 },
      { createdAt: 1.5 }, { touchedAt: -1 }, { touchedAt: undefined }, { updatedAt: -1 }, { profileId: '' }, { cwd: '' }, { tags: 'x' }, { tags: [1] },
      { ownedBy: 'robot' }, { parentConversationId: 0 }, { nodeId: 1 }, { thinkingLevel: 5 }, { thinkingLevelOverride: false },
      { lastEntryId: -1 }, { contextUsage: { tokens: -1 } }, { contextUsage: { tokens: 1, stray: true } },
      { effectiveModelRef: 1 }, { runtimeModelOverride: 'yes' },
    ]) {
      rejectsBoth({ ...BASE_SUMMARY, ...over }, JSON.stringify(over))
    }
    const { thinkingLevel: _, ...withoutThinking } = BASE_SUMMARY
    rejectsBoth(withoutThinking, 'missing thinkingLevel')
    rejectsBoth('not-an-object', 'non-object')
    assert.doesNotThrow(() => upsert({ ...BASE_SUMMARY, model: '', extra: 1 }))
    assert.doesNotThrow(() => beforeTurn({ ...BASE_SUMMARY, model: '', extra: 1 }))

    // Internal inputs must not name a conversation before its first public message.
    rejectsBoth({ ...BASE_SUMMARY, title: 1 }, 'non-string title')
    assert.equal((assembleHelmxEvent('conversation.upsert', { ...BASE_SUMMARY, title: '' }, identity) as { conversation: { title: string } }).conversation.title, '')
    for (const hook of [beforeTurn, turnSettled]) {
      assert.doesNotThrow(() => hook({ ...BASE_SUMMARY, title: '' }))
    }

    // Shared ConversationInput base
    const input = { id: 'in-1', text: '', origin: 'human', createdAt: 0 }
    assert.doesNotThrow(() => assertHookPayload('input', { conversationId: 1, input }))
    assert.doesNotThrow(() => assertHookPayload('turn_settled', {
      conversation: BASE_SUMMARY,
      inputs: [{ ...input, whenBusy: 'followUp', whenPendingAsk: 'reject', meta: { a: 1 }, attachments: [{ id: 'a', name: 'n', mimeType: 'text/plain', size: 0 }] }],
      outcome: 'completed', settledAt: 1,
    }))
    for (const over of [
      { origin: 'system' }, { whenBusy: 'queue' }, { whenPendingAsk: 'steer' }, { createdAt: -1 },
      { meta: [] }, { attachments: ['a'] }, { attachments: [{ id: ' ', name: 'n', mimeType: 'text/plain', size: 1 }] },
    ]) {
      assert.throws(() => assertHookPayload('input', { conversationId: 1, input: { ...input, ...over } }), isHelmxError('invalid_hook_result'))
      assert.throws(() => assertHookPayload('before_turn', { conversation: BASE_SUMMARY, inputs: [{ ...input, ...over }], tools: [], sections: [], messages: [] }), isHelmxError('invalid_hook_result'))
    }
  })
})

describe('live, session_doc, stream, turn_context, pruneUndefined & assertBodySchema diagnostics', () => {
  it('validates/redacts ConversationLive, session_doc, stream, turn_context, and prunes undefined', () => {
    const live = validateAndRedactConversationLive(
      { conversationId: 3, text: 'hello sk-secret', thinking: undefined, tools: [{ callId: 'c1', toolName: 'bash', status: 'running', input: { token: 'sk-secret' } }], updatedAt: 123 },
      (t) => t.replaceAll('sk-secret', '[REDACTED]'),
    )
    assert.equal(live.text, 'hello [REDACTED]')
    assert.equal('thinking' in live, false)
    assert.equal((live.tools[0]?.input as { token?: string }).token, '[REDACTED]')
    for (const bad of [
      null, {}, { live: { conversationId: 1, text: '', tools: [], updatedAt: 1 } },
      { conversationId: 0, text: '', tools: [], updatedAt: 1 }, { conversationId: -1, text: '', tools: [], updatedAt: 1 },
      { conversationId: 1, text: 123, tools: [], updatedAt: 1 }, { conversationId: 1, text: '', tools: 'bad', updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], updatedAt: Number.NaN }, { conversationId: 1, text: '', tools: [], thinking: 42, updatedAt: 1 },
      { conversationId: 1, text: '', tools: [], queuedInputs: 'bad', updatedAt: 1 },
    ]) {
      assert.throws(() => validateAndRedactConversationLive(bad, identity), HelmxError)
    }

    const doc = { pluginId: 'p', name: 'n', conversationId: 3, value: { x: 1 } }
    assert.equal(assertSessionDocUpdateShape({ doc }), doc)
    assert.throws(() => assertSessionDocUpdateShape({}), HelmxError)
    assert.throws(() => assertSessionDocUpdateShape({ doc: { pluginId: '', name: 'n', conversationId: 3, value: 1 } }), HelmxError)
    assert.throws(() => assertSessionDocUpdateShape({ doc: { pluginId: 'p', name: 'n', conversationId: 3, value: 1, deleted: false } }), /deleted/)

    const date = new Date(0)
    const pruned = pruneUndefined({ a: 1, b: undefined, c: [{ d: undefined, e: 2 }], f: date, g: null }, new WeakSet()) as Record<string, unknown>
    assert.deepEqual(Object.keys(pruned).sort(), ['a', 'c', 'f', 'g'])
    assert.equal(pruned['f'], date)
    assert.deepEqual(pruned['c'], [{ e: 2 }])

    // Stream events
    const base = { type: 'conversation.stream' as const, conversationId: 1, taskId: 2, attempt: 1 }
    assert.equal(validateConversationStreamEvent({ ...base, kind: 'request_start', at: 0 }).kind, 'request_start')
    const bs = validateConversationStreamEvent({ ...base, kind: 'block_start', blockType: 'toolCall', chars: 4, cjkChars: 0, usageOutput: undefined, at: 50 })
    assert.equal(bs.kind, 'block_start')
    assert.equal('usageOutput' in bs, false)
    assert.equal(validateConversationStreamEvent({ ...base, kind: 'delta', blockType: 'text', chars: 6, cjkChars: 4, usageOutput: 12, at: 80 }).kind, 'delta')
    const end = { ...base, kind: 'response_end', stopReason: 'stop', usageOutput: 42, at: 120 } as const
    assert.deepEqual(validateConversationStreamEvent({ ...end, usageReasoning: 0 }), { ...end, usageReasoning: 0 })
    assert.deepEqual(validateConversationStreamEvent({ ...end, usageReasoning: 12 }), { ...end, usageReasoning: 12 })
    for (const bad of [
      null, {}, { ...base, kind: 'request_start', conversationId: 0, at: 1 }, { ...base, kind: 'request_start', at: Number.NaN },
      { ...base, kind: 'request_start', at: -1 }, { ...base, kind: 'request_start', at: 1, extra: 'leak' },
      { ...base, kind: 'block_start', blockType: 'text', cjkChars: 1, at: 1 }, { ...base, kind: 'block_start', blockType: 'toolCall', chars: 2, cjkChars: 3, at: 1 },
      { ...base, kind: 'delta', blockType: 'text', chars: 2, cjkChars: 3, at: 1 }, { ...base, kind: 'delta', blockType: 'image', chars: 2, cjkChars: 0, at: 1 },
      { ...base, kind: 'block_end', blockType: 'thinking', usageOutput: 0, at: 1 }, { ...base, kind: 'response_end', stopReason: '', at: 1 },
      { ...end, usageReasoning: -1 }, { ...end, usageReasoning: 0.5 }, { ...end, usageReasoning: 43 },
      { ...end, usageOutput: undefined, usageReasoning: 1 },
    ]) {
      assert.throws(() => validateConversationStreamEvent(bad), HelmxError)
    }

    // Turn context
    const vc = validateConversationTurnContextEvent(VALID_TURN_CONTEXT)
    assert.equal('tone' in vc.sections[0]!, false)
    assert.equal(vc.sections[1]!.tone, 'warn')
    for (const bad of [
      null, {}, { ...VALID_TURN_CONTEXT, extra: 'leak' }, { ...VALID_TURN_CONTEXT, conversationId: 0 },
      { ...VALID_TURN_CONTEXT, model: '' }, { ...VALID_TURN_CONTEXT, at: Number.NaN },
      { ...VALID_TURN_CONTEXT, prefixSha256: 'not-sha256' }, { ...VALID_TURN_CONTEXT, toolCount: 2 },
      { ...VALID_TURN_CONTEXT, sectionsChars: 99 }, { ...VALID_TURN_CONTEXT, sections: [{ id: 'a', chars: 10, sha256: '1'.repeat(64), tone: 'err' }] },
    ]) {
      assert.throws(() => validateConversationTurnContextEvent(bad), HelmxError)
    }
  })

  it('assertBodySchema reports single/nested/deduplicated unknown fields without affecting other errors or valid bodies', () => {
    const capture = (fn: () => unknown): ValidationError => {
      try { fn() } catch (e) { assert.ok(e instanceof ValidationError); return e }
      throw new Error('expected ValidationError')
    }
    const e1 = capture(() => assertBodySchema(REQUEST_SCHEMAS.conversationFork, { entryId: 1, rogue: true }, 'fork body'))
    assert.ok(e1.status === 400 && e1.code === 'validation_error' && e1.message.startsWith('fork body: ') && e1.message.endsWith(' (unsupported field(s): rogue)'))
    assert.ok(((e1.details as { errors: Array<{ keyword?: string }> }).errors).some((i) => i.keyword === 'additionalProperties'))

    const e2 = capture(() => assertBodySchema(REQUEST_SCHEMAS.conversationInput, {
      text: 'hi', rogueRoot: 1,
      references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'a.ts'), label: 'a.ts', rogueNested: 2 }, { ...workspaceFileRef({ cwd: '/repo' }, 'b.ts'), label: 'b.ts', rogueNested: 3 }],
    }, 'input body'))
    assert.ok(e2.message.endsWith(' (unsupported field(s): rogueRoot, rogueNested)'))

    const parseFork = (body: unknown) => {
      assertBodySchema(REQUEST_SCHEMAS.conversationFork, body, 'fork body')
      return normalizeConversationForkBody(body as never)
    }
    const e3 = capture(() => parseFork({ entryId: 0 }))
    assert.match(e3.message, /\/entryId must be >= 1/)
    assert.doesNotMatch(e3.message, /unsupported field/)
    assert.deepEqual(parseFork({ entryId: 5, title: 'ok' }), { entryId: 5, title: 'ok' })
    assert.deepEqual(parseFork({}), {})
  })
})
