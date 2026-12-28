import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'vitest'
import {
  EVENT_PAYLOAD_SCHEMAS, applyConversationLiveDelta, applyTextPrefix, checkSchema, createEventSnapshotAssembler, diffConversationLive,
  diffTextPrefix, encodeSessionDocSubParam, parseSessionDocSubParam, sameConversationLiveContent, sameQueuedInputs,
  type ConversationDetail, type ConversationLive, type ConversationLiveDelta, type ConversationLiveEvent,
  type ConversationLiveModelIdentity, type ConversationStreamEvent, type ConversationSummary, type ConversationTurnContextEvent,
  type HelmxEvent, type HelmxEventType, type HelmxHostApi, type HelmxHostNodeIpcPort, type HelmxPluginContext,
  type HelmxResumedFrame, type HelmxTransientLiveDeltaFrame, type HelmxTransientLiveFrame, type HostEventEmitPayload,
  type HostEventMap, type HostNodesSlice, type HostProfilesSlice, type NodeInfo,
  type PluginClientContext, type PluginDocOptions, type PluginServiceSpec, type PluginSummary, type Profile,
  type PublicPluginSessionDoc, type SessionDocMultiplexAction, type SessionDocMultiplexFrame, type SessionDocSubscription,
} from '../src/index.js'
import type {
  ConversationLiveModelIdentity as BrowserConversationLiveModelIdentity,
  ConversationTurnContextEvent as BrowserConversationTurnContextEvent,
  HostEventMap as BrowserHostEventMap, HostNodesSlice as BrowserHostNodesSlice, HostProfilesSlice as BrowserHostProfilesSlice,
} from '../src/browser.js'
import { assertHelmxError, makeSummary } from './helpers/assert.js'

test('snapshot coverage belongs to the header of a logical SSE snapshot', () => {
  const assemble = createEventSnapshotAssembler()
  assert.deepEqual(assemble('snapshot', { seq: 1, conversations: [] }), {
    event: 'snapshot', payload: { seq: 1, conversations: [] },
  })
  assert.throws(() => assemble('snapshot', { seq: 1, conversationCoverage: null }), /conversation coverage/)
  assert.throws(() => assemble('snapshot', { seq: 1, conversationCoverage: 'partial', more: true }), /conversation coverage/)
  assert.equal(assemble('snapshot', { seq: 2, conversationCoverage: 'sparse', more: true }), undefined)
  assert.equal(assemble('snapshot.part', { seq: 2, conversations: [] }), undefined)
  assert.deepEqual(assemble('snapshot.end', { seq: 2 }), {
    event: 'snapshot', payload: { seq: 2, conversationCoverage: 'sparse', conversations: [] },
  })
  assert.equal(assemble('snapshot', { seq: 3, more: true }), undefined)
  assert.throws(() => assemble('snapshot.part', { seq: 3, conversationCoverage: 'sparse' }), /continuation/)
})

test('encodeSessionDocSubParam / parseSessionDocSubParam: round-trip, strip stray fields, and reject invalid inputs without secret echo', () => {
  const validCases: SessionDocSubscription[] = [
    { pluginId: 'builtin:token-speed', name: 'speed', conversationId: 42 },
    { pluginId: 'acme.plugin_v1-alpha', name: 'doc.state_1-a', conversationId: 1 },
    { pluginId: 'a', name: 'b', conversationId: 1 },
    { pluginId: 'p', name: 'n', conversationId: Number.MAX_SAFE_INTEGER },
    { pluginId: 'p'.repeat(128), name: 'n'.repeat(128), conversationId: Number.MAX_SAFE_INTEGER },
  ]
  for (const sub of validCases) {
    const encoded = encodeSessionDocSubParam(sub)
    assert.equal(encoded, `${sub.pluginId}/${sub.name}/${String(sub.conversationId)}`)
    assert.deepEqual(parseSessionDocSubParam(encoded), sub)
    const fromQuery = new URLSearchParams([['sub', encoded]]).get('sub')
    assert.ok(fromQuery !== null)
    assert.deepEqual(parseSessionDocSubParam(fromQuery), sub)
  }

  const secret = 'secret_bearer_token_xyz'
  const stripped = encodeSessionDocSubParam({ pluginId: 'builtin:workflow', name: 'runs', conversationId: 7, token: secret } as unknown as SessionDocSubscription)
  assert.equal(stripped, 'builtin:workflow/runs/7')
  assert.equal(stripped.includes(secret), false)

  const badRawStrings = [
    '', '   ', 'p/n', 'p/n/1/extra', '/p/n/1', 'p/n/1/', '.p/n/1', 'p/.n/1', '-p/n/1', 'p/-n/1',
    '../n/1', 'p..q/n/1', 'p/n..m/1', 'builtin:p/name:colon/1', 'p%20/n/1',
    `p/n/1?token=${secret}`, `p/n/1&token=${secret}`, `p/n/1#${secret}`, `p/n/1\n${secret}`, `bad/${secret}?/1`,
    'p/n/0', 'p/n/01', 'p/n/-1', 'p/n/1.5', 'p/n/+1', 'p/n/1e2', 'p/n/9007199254740992', 'p/n/99999999999999999', 'p/n/abc',
    `${'a'.repeat(129)}/b/1`, `a/${'b'.repeat(129)}/1`, `${'a'.repeat(128)}/${'b'.repeat(128)}/10000000000000000`,
  ]
  for (const raw of badRawStrings) {
    assertHelmxError(() => parseSessionDocSubParam(raw), 'validation_error', { status: 400, notInclude: [secret] })
  }
  for (const nonString of [null, undefined, 123, {}, []]) {
    assertHelmxError(() => parseSessionDocSubParam(nonString as unknown as string), 'validation_error', { status: 400 })
  }

  const secretPayload = 'secret_payload_token_456'
  const base = { pluginId: 'p', name: 'n', conversationId: 1 }
  const invalidFields = [
    { pluginId: '' }, { pluginId: `.${secretPayload}` }, { pluginId: `a..${secretPayload}` },
    { pluginId: 'a/b' }, { pluginId: 'a'.repeat(129) },
    { name: '' }, { name: 'bad:colon' }, { name: `n?token=${secretPayload}` }, { name: 'n..m' }, { name: 'b'.repeat(129) },
    ...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1'].map((conversationId) => ({ conversationId })),
  ]
  for (const bad of [null, undefined, 'p/n/1', 42, [], ...invalidFields.map((fields) => ({ ...base, ...fields }))]) {
    assertHelmxError(() => encodeSessionDocSubParam(bad as SessionDocSubscription), 'validation_error', { status: 400, notInclude: [secretPayload] })
  }
})

test('Stage 0 protocol contracts lock transient live, clientHashes, lastEntryId, and multiplex frames', () => {
  type TransientEventNames = 'conversation.live' | 'conversation.stream' | 'conversation.turn_context'
  type ExcludedType = Extract<HelmxEventType, TransientEventNames> extends never ? true : false
  type ExcludedEvent = Extract<HelmxEvent, { type: TransientEventNames }> extends never ? true : false
  const exclusions: [ExcludedType, ExcludedEvent] = [true, true]
  assert.deepEqual(exclusions, [true, true])

  const pluginSummary: PluginSummary = {
    id: 'builtin:workflow', name: 'Workflow', enabled: true, hooks: [], actions: [], tools: [],
    clientHashes: { 'index.tsx': 'sha256-abc', 'client.tsx': 'sha256-def' },
  }
  assert.equal(pluginSummary.clientHashes?.['index.tsx'], 'sha256-abc')

  const convSummary: ConversationSummary = makeSummary({
    id: 1, title: 'Test', profileId: 'default', tags: [], cwd: '/tmp/work', model: 'openai/gpt-5',
    thinkingLevel: 'medium', status: 'idle', completionSeq: 1, lastEntryId: 12, pinned: false,
    pendingAskCount: 0, runDurationMs: 4500, runStartedAt: 1500, pendingAskSince: 1600,
  })
  const convDetail: ConversationDetail = { ...convSummary, entries: [] }
  assert.deepEqual([convSummary.lastEntryId, convDetail.lastEntryId, convSummary.runDurationMs, convSummary.runStartedAt, convSummary.pendingAskSince], [12, 12, 4500, 1500, 1600])

  const live: ConversationLive = { conversationId: 1, text: 'streaming...', tools: [], updatedAt: 2500 }
  const transientFrame: HelmxTransientLiveFrame = { live }
  const resumedFrame: HelmxResumedFrame = { bootId: 'boot-1', seq: 10, headSeq: 12, conversationLives: [live], serverTime: 2600 }
  assert.deepEqual([transientFrame.live.conversationId, resumedFrame.conversationLives?.[0]?.text, resumedFrame.serverTime], [1, 'streaming...', 2600])

  const actions: SessionDocMultiplexAction[] = ['snapshot', 'updated', 'deleted']
  const frames: SessionDocMultiplexFrame[] = actions.map((action, idx) => {
    const doc: PublicPluginSessionDoc = {
      pluginId: 'builtin:token-speed', name: 'speed', conversationId: 1,
      value: action === 'deleted' ? null : { tps: 42 }, ...(action === 'deleted' ? { deleted: true } : {}),
    }
    return { action, pluginId: 'builtin:token-speed', name: 'speed', conversationId: 1, seq: idx + 1, doc }
  })
  assert.deepEqual(frames.map((f) => f.action), ['snapshot', 'updated', 'deleted'])
  assert.equal(frames[2]?.doc.deleted, true)
})

test('HostEventMap, typed onEvent/emitEvent overloads, and plugin/client contract additions typecheck cleanly', () => {
  type MutuallyAssignable<A, B> = A extends B ? (B extends A ? true : false) : false
  const locks: [
    Exclude<HelmxEventType, keyof HostEventMap> extends never ? true : false,
    HostEventMap['conversation.live'] extends ConversationLiveEvent ? true : false,
    HostEventMap['conversation.stream'] extends ConversationStreamEvent ? true : false,
    HostEventMap['conversation.turn_context'] extends ConversationTurnContextEvent ? true : false,
    MutuallyAssignable<BrowserConversationTurnContextEvent, ConversationTurnContextEvent>,
    MutuallyAssignable<BrowserHostEventMap, HostEventMap>,
    BrowserHostNodesSlice extends ReadonlyArray<NodeInfo> ? MutuallyAssignable<HostNodesSlice, BrowserHostNodesSlice> : false,
    BrowserHostProfilesSlice extends ReadonlyArray<Profile> ? MutuallyAssignable<HostProfilesSlice, BrowserHostProfilesSlice> : false,
    HelmxPluginContext['onCapabilityChanged'] extends (capabilityId: string, listener: () => void) => () => void ? true : false,
    PluginClientContext['fetchRoute'] extends (path: string, init?: RequestInit) => Promise<Response> ? true : false,
  ] = [true, true, true, true, true, true, true, true, true, true]
  assert.equal(locks.every(Boolean), true)

  const bus = new EventEmitter()
  let dispatched = 0
  const hostEvents: Pick<HelmxHostApi, 'onEvent' | 'emitEvent'> = {
    onEvent(type: string, listener: (payload: unknown) => unknown) {
      bus.on(type, listener)
      return () => { bus.off(type, listener) }
    },
    emitEvent(type: string, payload: unknown) {
      dispatched++
      bus.emit(type, payload)
    },
  }

  let deletedId: number | undefined
  let liveConvId: number | undefined
  let customPayload: unknown
  const unsubs = [
    hostEvents.onEvent('conversation.deleted', (ev) => { deletedId = ev.conversationId }),
    hostEvents.onEvent('conversation.live', (ev) => { liveConvId = ev.live.conversationId }),
    hostEvents.onEvent('acme:custom', (ev) => { customPayload = ev }),
  ]
  const rawNotif: HostEventEmitPayload<'notification'> = { level: 'info', title: 'raw' }
  const fullNotif: HostEventEmitPayload<'notification'> = { type: 'notification', level: 'warning', title: 'full' }
  void hostEvents.emitEvent('notification', rawNotif)
  void hostEvents.emitEvent('notification', fullNotif)
  void hostEvents.emitEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 42 })
  void hostEvents.emitEvent('conversation.live', { type: 'conversation.live', live: { conversationId: 9, text: 'hi', tools: [], updatedAt: 1000 } })
  void hostEvents.emitEvent('acme:custom', { ok: true }, { broadcast: false })
  assert.deepEqual([deletedId, liveConvId, customPayload, dispatched], [42, 9, { ok: true }, 5])
  for (const unsub of unsubs) unsub()

  const serviceSpec: PluginServiceSpec = { id: 'svc', reconcileAfter: ['builtin:workflow'], start() {}, reconcile() {}, stop() {} }
  const docOpts: PluginDocOptions = { public: true, durable: false }
  const nodeIpc: HelmxHostNodeIpcPort = { isOnline: () => true, listNodes: () => [{ id: 'local', kind: 'local', online: true }] }
  assert.deepEqual([serviceSpec.reconcileAfter?.[0], docOpts.durable, nodeIpc.listNodes?.()[0]?.id], ['builtin:workflow', false, 'local'])
})

test('live-delta: diffTextPrefix / applyTextPrefix handle append, redaction rewind, retry reset, and bounds rejection', () => {
  for (const [prev, next, expected] of [
    ['hello', 'hello world', [5, ' world']],
    ['token=sk-12', 'token=[REDACTED] done', [6, '[REDACTED] done']],
    ['old attempt', 'fresh attempt', [0, 'fresh attempt']],
  ] as const) {
    const patch = diffTextPrefix(prev, next)
    assert.deepEqual(patch, expected)
    assert.equal(applyTextPrefix(prev, patch, 'text'), next)
  }
  for (const [bad, match] of [
    [[4, 'x'], /bounds/], [[-1, 'x'], /bounds/], [[1.5, 'x'], /bounds/], [[1, 42], /bounds/], ['bad', /format/],
  ] as const) {
    assert.throws(() => applyTextPrefix('abc', bad, 'text'), match)
  }
})

test('live tool observations survive timing-only deltas and use the same strict snapshot and delta boundaries', () => {
  const tool = { callId: 'c', toolName: 'stream', status: 'running' as const, result: 'same', startedAt: 0 }
  const base: ConversationLive = { conversationId: 1, text: '', tools: [tool], updatedAt: 100, rev: 1 }
  const next = { ...base, tools: [{ ...tool, startedAt: 125 }], updatedAt: 200, rev: 2 }
  assert.ok(checkSchema(EVENT_PAYLOAD_SCHEMAS.conversationLive, base))
  assert.equal(sameConversationLiveContent(base, next), false)
  const delta = diffConversationLive(base, next, 1, 2)
  assert.deepEqual(applyConversationLiveDelta(base, delta), next)
  for (const bad of [
    null, {}, { ...tool, status: 'unknown' }, { ...tool, extra: true },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1', null].map(startedAt => ({ ...tool, startedAt })),
  ]) {
    assert.equal(checkSchema(EVENT_PAYLOAD_SCHEMAS.conversationLive, { ...next, tools: [bad] }), false)
    assert.throws(() => applyConversationLiveDelta(base, { ...delta, tools: [bad] }), /tools/)
  }
})

test('live-delta: diffConversationLive / applyConversationLiveDelta round-trip multi-block generation, meta, and model identity', () => {
  const queued = [{ id: 'q1', submissionId: 1, text: 'next', mode: 'followUp' as const, origin: 'human' as const, createdAt: 100 }]
  const base: ConversationLive = {
    conversationId: 42, text: 'Hello', thinking: 'Plan step 1',
    tools: [{ callId: 't1', toolName: 'read', status: 'running' }], queuedInputs: queued,
    generation: { taskId: 10, attempt: 1, message: { content: [{ type: 'thinking', thinking: 'Plan step 1' }, { type: 'text', text: 'Hello' }], usage: { output: 20 } } },
    updatedAt: 1000, rev: 1,
  }
  const next: ConversationLive = {
    ...base, text: 'Hello world', thinking: 'Plan step 1\nstep 2',
    generation: {
      taskId: 10, attempt: 1,
      message: {
        content: [
          { type: 'thinking', thinking: 'Plan step 1\nstep 2' },
          { type: 'text', text: 'Hello world' },
          { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
        ],
        usage: { output: 35 },
      },
    },
    updatedAt: 1100, rev: 2,
  }

  assert.equal(sameConversationLiveContent(base, { ...base, updatedAt: 9999, rev: 99 }), true)
  assert.equal(sameConversationLiveContent(base, next), false)
  assert.equal(sameQueuedInputs(undefined, []), true)
  assert.equal(sameQueuedInputs(base.queuedInputs, next.queuedInputs), true)

  const delta: ConversationLiveDelta = diffConversationLive(base, next, 1, 2)
  const frame: HelmxTransientLiveDeltaFrame = { delta }
  assert.deepEqual([frame.delta.tools, frame.delta.queuedInputs, frame.delta.text, frame.delta.thinking, frame.delta.generation?.mode], [undefined, undefined, [5, ' world'], [11, '\nstep 2'], 'patch'])
  assert.deepEqual(applyConversationLiveDelta(base, delta), next)

  const cleared: ConversationLive = { conversationId: 42, text: '', tools: [], updatedAt: 1200, rev: 3 }
  const clearDelta = diffConversationLive(next, cleared, 2, 3)
  assert.deepEqual([clearDelta.thinking, clearDelta.queuedInputs, clearDelta.generation], [null, null, null])
  assert.deepEqual(applyConversationLiveDelta(next, clearDelta), cleared)

  assert.throws(() => applyConversationLiveDelta(undefined, delta), /mismatch/)
  assert.throws(() => applyConversationLiveDelta({ ...base, rev: 9 }, delta), /mismatch/)
  assert.throws(() => applyConversationLiveDelta(base, { ...delta, rev: 1 }), /metadata/)

  // queuedInputs[].meta preserved through diff & apply
  const makeMetaItem = (status: string) => ({
    id: 'q1', submissionId: 1, text: 'report', mode: 'steer' as const, origin: 'agent' as const, createdAt: 100,
    meta: { renderer: 'workflow:background-report', backgroundRunId: 'wf_1', report: { runId: 'wf_1', status } },
  })
  const withMeta: ConversationLive = { ...base, queuedInputs: [makeMetaItem('completed')], rev: 10 }
  const sameMetaDelta = diffConversationLive(withMeta, { ...withMeta, text: 'Hello!', rev: 11 }, 10, 11)
  assert.equal(sameMetaDelta.queuedInputs, undefined)
  assert.deepEqual(applyConversationLiveDelta(withMeta, sameMetaDelta).queuedInputs, withMeta.queuedInputs)

  const changedMeta: ConversationLive = { ...withMeta, queuedInputs: [makeMetaItem('failed')], rev: 12 }
  const changedMetaDelta = diffConversationLive(withMeta, changedMeta, 10, 12)
  assert.ok(changedMetaDelta.queuedInputs !== undefined)
  assert.deepEqual(applyConversationLiveDelta(withMeta, changedMetaDelta), changedMeta)

  // generation.model identity parity, schema check, patch vs replace delta
  type BrowserLiveModelMatches = BrowserConversationLiveModelIdentity extends ConversationLiveModelIdentity
    ? (ConversationLiveModelIdentity extends BrowserConversationLiveModelIdentity ? true : false) : false
  const liveModelTypeLock: BrowserLiveModelMatches = true
  assert.equal(liveModelTypeLock, true)

  const startedWithModel: ConversationLive = {
    conversationId: 42, text: '', tools: [],
    generation: { taskId: 11, attempt: 1, model: { provider: 'acp', model: 'claude/default', thinkingLevel: 'high' } },
    updatedAt: 2000, rev: 1,
  }
  assert.equal(checkSchema(EVENT_PAYLOAD_SCHEMAS.conversationLive, startedWithModel), true)
  assert.equal(checkSchema(EVENT_PAYLOAD_SCHEMAS.conversationLive, { ...startedWithModel, generation: { taskId: 11, attempt: 1, model: { provider: '', model: 'claude/default' } } }), false)

  const streamingWithSameModel: ConversationLive = {
    ...startedWithModel, text: 'Hello',
    generation: { ...startedWithModel.generation!, message: { content: [{ type: 'text', text: 'Hello' }] } },
    updatedAt: 2100, rev: 2,
  }
  assert.equal(sameConversationLiveContent(startedWithModel, streamingWithSameModel), false)
  const patchDelta = diffConversationLive(startedWithModel, streamingWithSameModel, 1, 2)
  assert.equal(patchDelta.generation?.mode, 'patch')
  assert.deepEqual(applyConversationLiveDelta(startedWithModel, patchDelta), streamingWithSameModel)

  const backToNoMessageDelta = diffConversationLive(streamingWithSameModel, { ...startedWithModel, rev: 3 }, 2, 3)
  assert.equal(backToNoMessageDelta.generation?.mode, 'patch')
  assert.deepEqual(applyConversationLiveDelta(streamingWithSameModel, backToNoMessageDelta), { ...startedWithModel, rev: 3 })

  const refinedModel: ConversationLive = {
    ...streamingWithSameModel,
    generation: { ...streamingWithSameModel.generation!, model: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
    updatedAt: 2200, rev: 4,
  }
  assert.equal(sameConversationLiveContent(streamingWithSameModel, refinedModel), false)
  const modelChangeDelta = diffConversationLive(streamingWithSameModel, refinedModel, 2, 4)
  assert.equal(modelChangeDelta.generation?.mode, 'replace')
  assert.deepEqual(applyConversationLiveDelta(streamingWithSameModel, modelChangeDelta), refinedModel)

  assert.throws(
    () => applyConversationLiveDelta(startedWithModel, {
      conversationId: 42, baseRev: 1, rev: 2, updatedAt: 2100,
      generation: { mode: 'replace', value: { taskId: 11, attempt: 1, model: { provider: '', model: 'x' } } },
    }),
    /replace value/,
  )
})
