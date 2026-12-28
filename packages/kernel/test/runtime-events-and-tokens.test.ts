/**
 * KernelRuntime events, tokens & conversation I/O integration tests:
 * submitInput opts.meta & redaction, managed process tokens, snapshot/public plugin docs,
 * detail pagination, waitForInput, durable/transient live frames, and lastEntryId lifecycle.
 */
import { throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric } from '@helmx/envfabric'
import { verifyBearerToken } from '@helmx/hub-http'
import { ARCHIVED_TAG, HelmxError, RECENT_CONVERSATION_ROOTS, type HelmxEventFrame, type HelmxSnapshot, type HelmxTransientLiveFrame } from '@helmx/protocol'
import type { EventStreamHandle } from '../src/runtime/events.js'
import { buildToolEnv } from '../src/runtime/tools.js'
import { fauxToolMsg, assertRejectsCode, sleep, useTempDir, waitFor } from './helpers.js'
import { RecordingEventSink, startStream } from './helpers/event-stream-sink.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'
import { collectSettled, recordUpserts } from './helpers/conv-fixture.js'

describe('submitInput opts.meta, managed process tokens & snapshot/docs', () => {
  it('persists opts.meta to helmx.input, surfaces it in turn_settled, and redacts registered secrets', async (t) => {
    const k = await openTestRuntime(t)
    const settled = await collectSettled(k, 'test:meta')
    const token = `sk-managed-${'x'.repeat(20)}`
    k.stash.addRedaction(token)
    k.__faux.setResponses([fauxAssistantMessage('received'), fauxAssistantMessage('ok')])

    await submitAndWait(k.conversations, 1, 'input with metadata', { origin: 'human', meta: { source: 'cli', attempt: 1 } })
    assert.deepEqual([settled.length, settled[0]?.inputs[0]?.meta?.['source']], [1, 'cli'])
    const lastMeta = async () =>
      ([...(await k.conversations.getConversationDetail(1, { limit: 50 })).entries].reverse().find((e) => e.kind === 'helmx.input')?.data as { meta?: Record<string, unknown> } | undefined)?.meta
    assert.equal((await lastMeta())?.['attempt'], 1)

    await submitAndWait(k.conversations, 1, 'metadata carrying token', { meta: { secretEcho: token } })
    const stored = String((await lastMeta())?.['secretEcho'] ?? '')
    assert.ok(!stored.includes(token) && stored.includes('[REDACTED'))
  })

  it('managed process token: buildToolEnv injection, redaction, bearer verification, disposal, and setHubUrl', async (t) => {
    const deps = { dataDir: '/tmp/x', defaultCwd: '/tmp', hubUrl: 'http://127.0.0.1:3202', stashEnvFor: () => ({}), redact: (s: string) => s, artifacts: {} as never, envFabric: createEnvFabric({}).execution }
    assert.equal(buildToolEnv(deps, '/tmp')['HELMX_TOKEN'], undefined)
    assert.equal(buildToolEnv({ ...deps, processToken: () => 'managed-tok' }, '/tmp')['HELMX_TOKEN'], 'managed-tok')

    const k = await openTestRuntime(t)
    const managed = k.processTokens.createProcessToken()
    k.stash.addRedaction(managed.token)
    assert.ok(!k.stash.redact(`leak: ${managed.token}`).includes(managed.token))
    assert.deepEqual(await verifyBearerToken(k, managed.token), { kind: 'process' })
    assert.equal(await k.auth.verifyToken(managed.token), false)
    managed.dispose()
    assert.equal(await verifyBearerToken(k, managed.token), null)

    k.setHubUrl('http://127.0.0.1:39999')
    k.__faux.setResponses([fauxToolMsg('bash', { command: 'echo "$HELMX_HUB_URL"' }), fauxAssistantMessage('done')])
    await submitAndWait(k.conversations, 1, 'print hub url')
    assert.equal(await k.conversations.getLastAssistantText(1), 'done')
    throwsCode(() => k.setHubUrl(''), 'validation_error')
  })

  it('streams a sparse working set and leaves older quiet and archived summaries queryable by ID', async (t) => {
    const k = await openTestRuntime(t)
    const old = await k.conversations.createConversation({ title: 'Old quiet' })
    const archive = await k.conversations.createConversation({ title: 'Old archive', tags: [ARCHIVED_TAG] })
    const target = await k.conversations.createConversation({ title: 'Plugin target', tags: ['snapshot-alias'] })
    const pinned = await k.conversations.createConversation({ title: 'Pinned root' })
    await k.conversations.updateConversation(pinned.id, { pinned: true })
    const unread = await k.conversations.createConversation({ title: 'Unread result' })
    await k.conversations.updateConversation(unread.id, { unread: true })
    const root = await k.conversations.createConversation({ title: 'Background root' })
    const middle = await k.conversations.createConversation({ parentConversationId: root.id })
    const leaf = await k.conversations.createConversation({ parentConversationId: middle.id })
    for (let i = 0; i < RECENT_CONVERSATION_ROOTS + 3; i++) await k.conversations.createConversation({ title: `Recent ${i}` })
    await k.plugins.register(makeTestPlugin('test:snapshot-activity', ctx => {
      ctx.doc('badges', { byId: { [leaf.id]: { count: 1, tone: 'accent' } } }, { public: true })
      ctx.ui.workbenchPanel({ id: 'progress', label: 'Progress', badge: { doc: 'badges', byConversationField: 'byId' } })
      ctx.ui.sidebarItem({ id: 'shortcut', label: 'Plugin target', target: 'conversation:tag:snapshot-alias' })
    }))
    const sink = new RecordingEventSink()
    const handle = k.events.openStream(sink)
    try {
      assert.ok(startStream(handle, sink))
      const snapshot = sink.find('snapshot')?.data as HelmxSnapshot
      assert.equal(snapshot.conversationCoverage, 'sparse')
      const ids = new Set(snapshot.conversations.map(conversation => conversation.id))
      assert.equal(ids.size, RECENT_CONVERSATION_ROOTS + 6)
      for (const id of [pinned.id, unread.id, root.id, middle.id, leaf.id, target.id]) assert.ok(ids.has(id))
      assert.equal(ids.has(old.id), false)
      assert.equal(ids.has(archive.id), false)
      const lookup = k.conversations.listConversationPage({ conversationIds: [old.id, archive.id], withWatermark: true })
      assert.deepEqual(new Set(lookup.conversations.map(conversation => conversation.id)), new Set([old.id, archive.id]))
      assert.deepEqual(lookup.watermark, { bootId: snapshot.bootId, seq: snapshot.seq })
    } finally { handle.close() }
  })

  it('snapshot exposes UI contributions and public docs only; onEvent delivers and respects disposal', async (t) => {
    const k = await openTestRuntime(t)
    let snap = k.events.currentSnapshot()
    assert.deepEqual(snap.pluginDocs ?? [], [])
    assert.ok(Array.isArray(snap.ui))

    const seen: string[] = []
    let disposed = false
    await k.plugins.register(makeTestPlugin('test:ui', (ctx) => {
      ctx.ui.sidebarItem({ id: 'sb1', label: 'test item', target: 'conversation:1' })
      ctx.doc('runs', { count: 1 }, { public: true })
      ctx.doc('secret', { v: 'x' })
      ctx.host.onEvent('test.settled', (raw) => {
        if (disposed) return
        const id = (raw as { payload?: { id?: string } }).payload?.id
        if (id !== undefined) seen.push(id)
      })
    }))

    snap = k.events.currentSnapshot()
    assert.ok(snap.ui.some((u) => u.pluginId === 'test:ui'))
    assert.deepEqual((snap.pluginDocs ?? []).map((d) => [d.name, d.value]), [['runs', { count: 1 }]])

    k.emitHostEvent('test.settled', { id: 'run-x' })
    await sleep(20)
    assert.deepEqual(seen, ['run-x'])
    disposed = true
    k.emitHostEvent('test.settled', { id: 'run-x' })
    await sleep(20)
    assert.deepEqual(seen, ['run-x'])
  })
})

describe('getConversationDetail pagination & waitForInput', () => {
  it('paginates ascending entries without overlap and validates cursors and limits', async (t) => {
    const k = await openTestRuntime(t)
    k.__faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2'), fauxAssistantMessage('a3')])
    for (const q of ['q1', 'q2', 'q3']) {
      await submitAndWait(k.conversations, 1, q)
    }

    const detail = await k.conversations.getConversationDetail(1)
    assert.ok(detail.entries.length > 0 && detail.entries.some((e) => e.kind === 'pi.assistant'))
    const ids = detail.entries.map((e) => Number(e.id))
    for (let i = 1; i < ids.length; i += 1) assert.ok(ids[i]! >= ids[i - 1]!)

    const page1 = await k.conversations.getConversationDetail(1, { limit: 3 })
    assert.ok(page1.entries.length === 3 && page1.nextCursor)
    const page2 = await k.conversations.getConversationDetail(1, { limit: 3, cursor: page1.nextCursor })
    const p1Ids = new Set(page1.entries.map((e) => e.id))
    assert.ok(page2.entries.length > 0 && page2.entries.every((e) => !p1Ids.has(e.id)))

    const other = await k.conversations.createConversation({})
    for (const [cid, cursor] of [[other.id, page1.nextCursor], [1, '!!!not-base64!!!'], [1, 'x'.repeat(3000)]] as const) {
      await assertRejectsCode(() => k.conversations.getConversationDetail(cid, { cursor }), 'validation_error')
    }
    await assert.rejects(() => k.conversations.getConversationDetail(1, { limit: 0 }))
    await assert.rejects(() => k.conversations.getConversationDetail(1, { limit: 501 }))
  })

  it('waitForInput returns exact entry on completion and rejects on failure or mismatch and reports hook-handled inputs', async (t) => {
    const k = await openTestRuntime(t)
    k.__faux.setResponses([fauxAssistantMessage('this is exact answer')])
    const admission = await k.conversations.submitInput(1, 'question')
    assert.equal(admission.status, 'accepted')
    const submissionId = admission.submissionId
    const result = await k.conversations.waitForInput(1, submissionId)
    assert.deepEqual([result.submissionId, result.text, (await k.conversations.getConversationEntry(1, result.entryId)).model !== undefined], [submissionId, 'this is exact answer', true])

    k.__faux.setResponses([fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' })])
    const failed = await k.conversations.submitInput(1, 'will fail')
    assert.equal(failed.status, 'accepted')
    await assert.rejects(() => k.conversations.waitForInput(1, failed.submissionId), (e: unknown) => e instanceof HelmxError && (e.code === 'turn_failed' || e.code === 'turn_aborted'))

    const other = await k.conversations.createConversation({})
    await assertRejectsCode(() => k.conversations.waitForInput(other.id, submissionId), 'not_found')

    await k.plugins.register({ id: 'test:intercept', definePlugin(ctx) { ctx.hook.onInput(() => ({ action: 'handled' })) } })
    const handled = await k.conversations.submitInput(1, 'claimed by hook')
    assert.deepEqual(handled, { status: 'handled' })
  })
})

describe('conversation.entry, transient live frames & lastEntryId lifecycle', () => {
  it('emits durable entry frames and transient redacted live frames without polluting durable EventHub', async (t) => {
    const k = await openTestRuntime(t)
    const streamSink = new RecordingEventSink()
    const durableFrames: HelmxEventFrame[] = []
    const transientFrames: HelmxTransientLiveFrame[] = []
    const pluginLiveEvents: unknown[] = []
    k.events.subscribe((f) => durableFrames.push(f))
    k.events.subscribeTransientLive((f) => transientFrames.push(f))
    k.onEvent('conversation.live', (evt) => { pluginLiveEvents.push(evt) })

    const streamHandle: EventStreamHandle = k.events.openStream(streamSink)
    t.onTestFinished(() => streamHandle.close())
    assert.equal(startStream(streamHandle, streamSink), true)

    k.__faux.setResponses([fauxAssistantMessage('real-time answer text')])
    await submitAndWait(k.conversations, 1, 'trigger event')
    await waitFor(() => transientFrames.length >= 1 && pluginLiveEvents.length >= 1 && streamSink.names().includes('conversation.live'), 5_000)

    assert.ok(durableFrames.some((f) => f.event.type === 'conversation.entry'))
    assert.equal(durableFrames.some((f) => (f.event as { type: string }).type === 'conversation.live'), false)
    assert.ok(!JSON.stringify({ durableFrames, transientFrames, pluginLiveEvents }).includes('sk-'))
  })

  it('ConversationSummary.lastEntryId tracks latest visible entry across create, turn, rewind, compact, reset, and restart', async (t) => {
    const dir = useTempDir(t, 'helmx-last-entry-e2e-')
    const k = await openTestRuntime(t, { dir })
    const recorded = recordUpserts(k, undefined, t)

    const created = await k.conversations.createConversation({ title: 'lastEntryId e2e' })
    assert.equal(created.lastEntryId, 0)
    const cid = created.id
    const big = 'context chunk '.repeat(3500)
    const latestId = async () => Number((await k.conversations.getConversationDetail(cid, { limit: 50 })).entries.at(-1)!.id)
    const awaitEntrySync = async (prev: number) => {
      const next = await latestId()
      assert.ok(next > prev)
      await waitFor(() => k.conversations.getConversation(cid).lastEntryId === next, 5_000)
      return next
    }

    k.__faux.setResponses([fauxAssistantMessage('r1'), fauxAssistantMessage('r2'), fauxAssistantMessage('r3')])
    for (const l of ['t1', 't2', 't3']) { await k.conversations.submitInput(cid, `${l}: ${big}`); await k.conversations.waitForIdle(cid) }
    const afterTurns = await awaitEntrySync(0)
    assert.ok(recorded.frames.some((u) => u.id === cid && u.lastEntryId === afterTurns))

    const targetInput = (await k.conversations.getConversationDetail(cid, { limit: 50 })).entries.find((e) => e.kind === 'helmx.input')!
    k.__faux.setResponses([fauxAssistantMessage('rewound reply')])
    await submitAndWait(k.conversations, cid, `${big} rw1`, { replaceFromEntryId: Number(targetInput.id) })
    const afterRewind = await awaitEntrySync(afterTurns)

    k.__faux.setResponses([fauxAssistantMessage('c1'), fauxAssistantMessage('c2'), fauxAssistantMessage('c3'), fauxAssistantMessage('summary')])
    for (const l of ['c1', 'c2', 'c3']) { await k.conversations.submitInput(cid, `${l}: ${big}`); await k.conversations.waitForIdle(cid) }
    await k.conversations.compactConversation(cid)
    await waitFor(() => k.conversations.getConversation(cid).contextUsage?.compacting === undefined, 20_000)
    const afterCompact = await awaitEntrySync(afterRewind)

    assert.equal((await k.conversations.resetConversation(cid, { handoff: 'next phase' })).id, cid)
    const latestVisibleId = await awaitEntrySync(afterCompact)
    assert.ok(recorded.frames.some((u) => u.id === cid && u.lastEntryId === latestVisibleId))
    await k.close()

    const reopened = await openTestRuntime(t, { dir })
    const conv = reopened.conversations.listConversations().find((c) => c.title === 'lastEntryId e2e')!
    await waitFor(() => reopened.conversations.getConversation(conv.id).lastEntryId === latestVisibleId, 5_000)
    assert.equal(reopened.events.currentSnapshot().conversations.find((c) => c.id === conv.id)?.lastEntryId, latestVisibleId)
  })
})
