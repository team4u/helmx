import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { test } from 'vitest'
import { useConversation, useConversationSummaries, type ConversationHookResult, type ConversationSummariesResult } from '@helmx/plugin-client'
import { deferred } from '@helmx/test-kit'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()

function readIds(call: RecordedFetchCall): number[] {
  const params = new URLSearchParams(call.search)
  const ids: number[] = JSON.parse(params.get('conversationIds')!)
  assert.equal(Number(params.get('limit')), ids.length)
  assert.equal(params.get('withWatermark'), 'true')
  return ids
}

test('scoped and single-ID hooks share cold reads, report failures, and release unused summaries', async () => {
  const warm = makeConversation({ id: 1 })
  const cold = makeConversation({ id: 2, title: 'Cold summary' })
  const store = makeTestStore({ conversations: [warm] })
  const first = deferred<Response>()
  let reply = first.promise
  let scoped!: ConversationSummariesResult
  let single!: ConversationHookResult
  function Probe({ ids, watch }: { ids: number[]; watch?: number }) {
    scoped = useConversationSummaries(ids)
    single = useConversation(watch, { includeDetail: false, includeLive: false })
    return null
  }
  const port = createPluginClientHostPort(store)
  await withFetchJson([{ match: call => call.pathname === '/api/conversations', respond: () => reply }], async ({ calls }) => {
    await withStoreRoot(store, <Probe ids={[2, 1, 2]} watch={2} />, async ({ rerender }) => {
      assert.deepEqual(calls.map(readIds), [[2]])
      assert.deepEqual(scoped.byId.get(1), { summary: warm })
      assert.equal(scoped.byId.has(2), false)
      assert.equal(single.loadError, undefined)
      await act(async () => first.resolve(jsonOk({ error: { code: 'internal_error', message: 'Read failed' } }, 500)))
      assert.equal(single.loadError, 'Read failed')
      assert.deepEqual(scoped.byId.get(2), { loadError: 'Read failed' })

      reply = Promise.resolve(jsonOk({ conversations: [cold], watermark: { bootId: 'boot', seq: 0 } }))
      await act(async () => single.reload())
      assert.equal(single.summary?.title, 'Cold summary')
      assert.equal(single.detail, undefined)
      assert.deepEqual(scoped.byId.get(2), { summary: cold })
      assert.deepEqual(store.getConversations(), [warm])

      const before = scoped.byId
      await rerender(<Probe ids={[1, 2]} watch={2} />)
      assert.ok(scoped.byId === before)
      await rerender(<Probe ids={[2, 3]} />)
      assert.deepEqual(calls.map(readIds), [[2], [2], [3]])
      assert.deepEqual(scoped.byId.get(2), { summary: cold })
      assert.ok(scoped.byId.get(3)?.loadError)

      reply = Promise.resolve(jsonOk({ conversations: [], watermark: { bootId: 'boot', seq: 0 } }))
      await act(async () => scoped.reload())
      assert.deepEqual(scoped.byId.get(3), { missing: true })
      await rerender(<Probe ids={[]} />)
      assert.equal(scoped.byId.size, 0)
      assert.equal(port.getConversationSummaryState(2), undefined)
      assert.equal(port.getConversationSummaryState(3), undefined)
    })
  })
})

test('SSE updates and deletions supersede members of a pending batch while other IDs resolve', async () => {
  const store = makeTestStore()
  store.updateLive(live => ({ ...live, seq: 0 }))
  const port = createPluginClientHostPort(store)
  const result = deferred<Response>()
  await withFetchJson([{ match: call => call.pathname === '/api/conversations', respond: () => result.promise }], async ({ calls }) => {
    const stops = [8, 9, 10, 11].map(id => port.subscribeConversationSummaryState(id, () => {}))
    await Promise.resolve()
    assert.deepEqual(calls.map(readIds), [[8, 9, 10, 11]])
    const older = makeConversation({ id: 8, title: 'Older SSE' })
    const newer = makeConversation({ id: 11, title: 'New via SSE' })
    store.runInBatch(() => {
      store.updateLive(live => applyEventFrame(live, { seq: 1, event: { type: 'conversation.upsert', conversation: older } }))
      store.requestActions.conversationSummaries.observeFrame(8, 1, false)
      store.updateLive(live => applyEventFrame(live, { seq: 2, event: { type: 'conversation.deleted', conversationId: 9 } }))
      store.requestActions.conversationSummaries.observeFrame(9, 2, true)
      store.updateLive(live => applyEventFrame(live, { seq: 3, event: { type: 'conversation.upsert', conversation: newer } }))
      store.requestActions.conversationSummaries.observeFrame(11, 3, false)
    })
    assert.equal(calls[0]?.signal?.aborted, false)
    await act(async () => result.resolve(jsonOk({
      conversations: [8, 9, 10].map(id => makeConversation({ id, title: 'From HTTP' })), watermark: { bootId: 'boot', seq: 1 },
    })))
    assert.equal(port.getConversationSummaryState(8)?.summary?.title, 'From HTTP')
    assert.deepEqual(port.getConversationSummaryState(9), { missing: true })
    assert.equal(port.getConversationSummaryState(10)?.summary?.title, 'From HTTP')
    assert.deepEqual(port.getConversationSummaryState(11), { summary: newer })
    assert.deepEqual(store.getConversations().map(c => c.title).sort(), ['New via SSE', 'Older SSE'])
    for (const stop of stops) stop()
  })
})

test.each(['reconnect', 'snapshot', 'logout'] as const)('%s invalidates pending cold summary responses', async transition => {
  const store = makeTestStore()
  const port = createPluginClientHostPort(store)
  const stale = deferred<Response>()
  const first = makeConversation({ id: 8, title: 'Old result' })
  const latest = makeConversation({ id: 8, title: 'Current result' })
  let reply = stale.promise
  await withFetchJson([{ match: call => call.pathname === '/api/conversations', respond: () => reply }], async ({ calls }) => {
    const stop = port.subscribeConversationSummaryState(8, () => {})
    try {
      await Promise.resolve()
      assert.deepEqual(calls.map(readIds), [[8]])
      reply = Promise.resolve(jsonOk({ conversations: [latest], watermark: { bootId: 'new-boot', seq: 0 } }))
      if (transition === 'reconnect') {
        store.setSseConnectionMeta({ ssePhase: 'reconnecting' })
        await Promise.resolve()
        assert.equal(calls.length, 1)
        store.setSseConnectionMeta({ ssePhase: 'connected' })
      } else if (transition === 'snapshot') {
        store.runInBatch(() => {
          const snap = { bootId: 'new-boot', seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [] }
          store.requests.resetOnSnapshot(snap)
          store.updateLive(live => applySnapshot(live, snap))
        })
      } else {
        store.prepareLogoutHistoryReset()
        store.finishLogoutStateReset()
        await act(async () => stale.resolve(jsonOk({ conversations: [first], watermark: { bootId: 'old-boot', seq: 10 } })))
        assert.equal(port.getConversationSummaryState(8), undefined)
        assert.equal(calls.length, 1)
        await store.onAuthenticated('another-session')
      }
      await act(async () => stale.resolve(jsonOk({ conversations: [first], watermark: { bootId: 'old-boot', seq: 10 } })))
      assert.equal(calls[0]?.signal?.aborted, true)
      assert.deepEqual(calls.map(readIds), [[8], [8]])
      assert.deepEqual(port.getConversationSummaryState(8), { summary: latest })
    } finally { stop() }
  }, { token: 'test-session' })
})

test('large explicit sets are queried in small disjoint batches and unsubscribe aborts their reads', async () => {
  const store = makeTestStore()
  const port = createPluginClientHostPort(store)
  const pending = deferred<Response>()
  const ids = Array.from({ length: 70 }, (_, offset) => offset + 10)
  await withFetchJson([{ match: call => call.pathname === '/api/conversations', respond: () => pending.promise }], async ({ calls }) => {
    const stops = ids.map(id => port.subscribeConversationSummaryState(id, () => {}))
    await Promise.resolve()
    const batches = calls.map(readIds)
    assert.deepEqual(batches.map(batch => batch.length), [32, 32, 6])
    assert.deepEqual(batches.flat(), ids)
    for (const stop of stops) stop()
    await Promise.resolve()
    assert.ok(calls.every(call => call.signal?.aborted))
    await act(async () => pending.resolve(jsonOk({ conversations: [], watermark: { bootId: 'boot', seq: 0 } })))
    assert.ok(ids.every(id => port.getConversationSummaryState(id) === undefined))
  })
})
