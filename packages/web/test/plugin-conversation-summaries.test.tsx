import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { test } from 'vitest'
import { useConversation, useConversationQuery, useConversationSummaries, type ConversationHookResult, type ConversationSummariesResult } from '@helmx/plugin-client'
import type { ConversationTreeQuery } from '@helmx/protocol/browser'
import { archiveQueryFixture } from './helpers/overview-harness.js'
import { deferred } from '@helmx/test-kit'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { useRetainedConversationSummaries } from '../src/lib/store/use-retained-conversation-summaries.js'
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

test('SDK paging follows row cursors and group slices in both directions, then resets on revision and reconnect', async () => {
  const store = makeTestStore({ kernelBootId: 'boot' })
  const cold = [makeConversation(1, { createdAt: 1 }), makeConversation(2, { createdAt: 2 }), makeConversation(3, { ownedBy: 'helmx' })]
  let page!: ReturnType<typeof useConversationQuery>
  function Probe({ revision }: { revision?: number }) {
    page = useConversationQuery(revision ? { scope: 'independent', nodeId: 'local', limit: 1 } : undefined, revision)
    return null
  }
  const ids = () => page.rows?.map(row => row.root.id)
  const pending = deferred<Response>()
  let delay = false
  const inputs: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
    const input = json as ConversationTreeQuery
    inputs.push(input)
    if (delay) return pending.promise
    const { metadataRevision, metadataOffset, ...filters } = input
    const reply = archiveQueryFixture(store, filters, cold)
    if (input.groupKey) return reply
    if (metadataOffset) {
      assert.equal(metadataRevision, reply.metadataRevision)
      return { ...reply, groups: reply.groups.slice(metadataOffset) }
    }
    return { ...reply, groups: reply.groups.slice(0, 1), nextMetadataOffset: 1 }
  } }, async ({ calls }) => withStoreRoot(store, <Probe />, async ({ rerender }) => {
    assert.equal(page.pending, false)
    assert.equal(inputs.length, 0)
    await rerender(<Probe revision={1} />)
    assert.deepEqual(ids(), [2])
    await rerender(<Probe revision={1} />)
    assert.equal(inputs.length, 1)
    await act(async () => page.next!())
    assert.deepEqual(ids(), [1])
    assert.ok(inputs[1]?.after && inputs[1].rowsRevision)
    await act(async () => page.next!())
    assert.deepEqual(ids(), [3])
    assert.equal(page.next, undefined)
    assert.equal(inputs[2]?.metadataOffset, 1)
    assert.equal(inputs[3]?.groupKey, 'partition:automated')
    assert.ok(inputs.slice(1).every(i => i.rowsRevision === inputs[1]!.rowsRevision && i.nodeId === 'local'))
    await act(async () => page.previous!())
    assert.deepEqual(ids(), [1])
    await rerender(<Probe revision={2} />)
    assert.deepEqual(ids(), [2])
    assert.equal(page.previous, undefined)
    delay = true
    await act(async () => page.next!())
    const prior = calls.at(-1)!
    await act(async () => store.setSseConnected(false))
    assert.ok(prior.signal?.aborted)
    assert.equal(page.rows, undefined)
    assert.equal(page.next, undefined)
    delay = false
    await act(async () => store.setSseConnected(true))
    assert.deepEqual(ids(), [2])
    assert.equal(inputs.at(-1)?.rowsRevision, undefined)
    await act(async () => pending.resolve(jsonOk(archiveQueryFixture(store, {}, [makeConversation(99)]))))
    assert.deepEqual(ids(), [2])
    assert.equal(store.getConversationWorkingSet().length, 0)
  }))
})

test('picker keeps forward and back cursors while unrelated cards in the group are updating', async () => {
  const store = makeTestStore()
  const rows = [1, 2, 3].map(id => makeConversation(id, { createdAt: id, status: 'working' }))
  let page!: ReturnType<typeof useConversationQuery>
  function Probe() { page = useConversationQuery({ limit: 1 }); return null }
  let seq = 1
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
    rows[0] = { ...rows[0]!, stateChangeSeq: ++seq }
    return archiveQueryFixture(store, json as ConversationTreeQuery, rows)
  } }, () => withStoreRoot(store, <Probe />, async () => {
    assert.equal(page.rows?.[0]?.root.id, 3)
    await act(async () => page.next!())
    assert.equal(page.rows?.[0]?.root.id, 2)
    await act(async () => page.previous!())
    assert.equal(page.rows?.[0]?.root.id, 3)
    assert.equal(seq, 4)
  }))
})

test('SDK revalidates a later page without losing the back cursor when only the card changes', async () => {
  const first = makeConversation(1, { createdAt: 1 })
  const second = makeConversation(2, { createdAt: 2 })
  const store = makeTestStore({ conversations: [first, second] })
  let page!: ReturnType<typeof useConversationQuery>
  function Probe() { page = useConversationQuery({ limit: 1 }); return null }
  const release = deferred<void>()
  await withFetchJson({ 'POST /api/conversations/query': async ({ json }: RecordedFetchCall) => {
    const input = json as ConversationTreeQuery
    const result = archiveQueryFixture(store, input)
    if (input.after) await release.promise
    return result
  } }, () => withStoreRoot(store, <Probe />, async () => {
      assert.equal(page.rows?.[0]?.rowId, 2)
      await act(async () => page.next!())
      await act(async () => {
        store.updateLive(s => ({ ...s, conversations: [first, { ...second, title: 'Background update' }] }))
        release.resolve()
      })
      assert.equal(page.rows?.[0]?.rowId, 1)
      await act(async () => store.updateLive(s => ({ ...s, conversations: [
        { ...first, title: 'Revised', stateChangeSeq: first.stateChangeSeq + 1 }, second,
      ] })))
      assert.equal(page.rows?.[0]?.root.title, 'Revised')
      await act(async () => page.previous!())
      assert.equal(page.rows?.[0]?.rowId, 2)
    }))
})

test('online releases a stranded request and late completion cannot replace the recovered page', async () => {
  const store = makeTestStore({ conversations: [makeConversation(1)] })
  let page!: ReturnType<typeof useConversationQuery>
  function Probe() { page = useConversationQuery({ limit: 1 }); return null }
  const stranded = deferred<Response>()
  let attempts = 0
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => ++attempts === 1 ? stranded.promise
    : archiveQueryFixture(store, json as ConversationTreeQuery) }, ({ calls }) => withStoreRoot(store, <Probe />, async () => {
    assert.equal(attempts, 1)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    assert.ok(calls[0]?.signal?.aborted)
    assert.equal(attempts, 2)
    assert.equal(page.rows?.[0]?.rowId, 1)
    await act(async () => stranded.resolve(jsonOk(archiveQueryFixture(store, {}, [makeConversation(2)]))))
    assert.equal(page.rows?.[0]?.rowId, 1)
  }))
})

test('SDK ignores a stale initial card, then keeps observing updates after automatic recovery', async () => {
  const store = makeTestStore()
  let page!: ReturnType<typeof useConversationQuery>
  function Probe() { page = useConversationQuery({ scope: 'independent' }); return null }
  const old = makeConversation(9, { title: 'Before', stateChangeSeq: 1 })
  const delayed = deferred<Response>()
  let reads = 0
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => ++reads === 1
    ? delayed.promise : archiveQueryFixture(store, json as ConversationTreeQuery) }, () => withStoreRoot(store, <Probe />, async () => {
    const rename = (title: string, stateChangeSeq: number) => store.updateLive(live => ({ ...live, conversations: [{ ...old, title, stateChangeSeq }] }))
    await act(async () => {
      rename('Current', 2)
      delayed.resolve(jsonOk(archiveQueryFixture(store, { scope: 'independent' }, [old])))
    })
    assert.equal(page.rows?.[0]?.root.title, 'Current')
    await act(async () => rename('Changed again', 3))
    assert.equal(page.rows?.[0]?.root.title, 'Changed again')
    assert.equal(reads, 3)
  }))
})

test('SDK discards an expired cursor, retries a host cancellation once and leaves a manual retry on repeated invalidation', async () => {
  const store = makeTestStore()
  let page!: ReturnType<typeof useConversationQuery>
  function Probe() {
    page = useConversationQuery({ scope: 'independent', limit: 1 })
    return null
  }
  const conversations = [makeConversation(1), makeConversation(2)]
  const inputs: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
    const input = json as ConversationTreeQuery
    inputs.push(input)
    if (inputs.length === 2) throw new DOMException('Snapshot reset', 'AbortError')
    if (inputs.length === 4 || inputs.length === 5) return jsonOk({ error: { code: 'conversation_query_rows_changed', message: 'Order changed' } }, 409)
    return archiveQueryFixture(store, input, conversations)
  } }, async () => withStoreRoot(store, <Probe />, async () => {
    await act(async () => page.next!())
    assert.equal(inputs.length, 3)
    assert.equal(inputs[2]?.after, undefined)
    assert.equal(page.previous, undefined)
    await act(async () => page.next!())
    assert.equal(inputs.length, 5)
    assert.equal(page.pending, false)
    assert.match(page.error ?? '', /Order changed/)
    assert.equal(page.rows, undefined)
    await act(async () => page.retry())
    assert.ok(page.next && !page.error && !page.pending)
  }))
})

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
      assert.deepEqual(store.getConversationWorkingSet(), [warm])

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

test('Web lineage and explicit plugin IDs share reads, reject stale absence and release replaced ancestors', async () => {
  const child = makeConversation(3, { parentConversationId: 2, forkedFrom: { conversationId: 1 } })
  const store = makeTestStore({ conversations: [child] })
  const watermark = { bootId: 'boot', seq: 7 }
  store.observeConversationSnapshot({ ...watermark, conversationCoverage: 'sparse' }, [child])
  let retained!: ReturnType<typeof useRetainedConversationSummaries>, scoped!: ConversationSummariesResult
  function Probe() {
    retained = useRetainedConversationSummaries(new Set([3]), 'parents-and-forks')
    scoped = useConversationSummaries([2])
    return null
  }
  const first = deferred<Response>()
  let reply = first.promise
  await withFetchJson({ '/api/conversations': () => reply }, async ({ calls }) => {
    await withStoreRoot(store, <Probe />, async () => {
      assert.deepEqual(calls.map(readIds), [[2, 1]])
      assert.ok(retained.pending.has(3))
      await act(async () => first.resolve(jsonOk({ conversations: [], watermark: { ...watermark, seq: 6 } })))
      assert.ok(scoped.byId.get(2)?.loadError)
      assert.equal(scoped.byId.get(2)?.missing, undefined)
      reply = Promise.resolve(jsonOk({ conversations: [makeConversation(2, { parentConversationId: 3 })], watermark }))
      await act(async () => scoped.reload())
      assert.deepEqual(retained.summaries.map(c => c.id), [3, 2])
      await act(async () => store.updateLive(s => ({ ...s, conversations: [makeConversation(3)] })))
      assert.deepEqual(retained.summaries.map(c => c.id), [3])
      assert.equal(store.requestActions.conversationSummaries.getConversationSummaryState(1), undefined)
      assert.equal(scoped.byId.get(2)?.summary?.id, 2)
    })
  })
})

test('a failed sparse snapshot check leaves subscribers one independent read without declaring deletion', async () => {
  const store = makeTestStore()
  const cache = store.requestActions.conversationSummaries
  const watermark = { bootId: 'boot', seq: 7 }
  store.observeConversationSnapshot({ ...watermark, conversationCoverage: 'sparse' }, [])
  let checks = 0
  await withFetchJson({ '/api/conversations': () => ++checks === 1
    ? jsonOk({ error: { code: 'unavailable', message: 'Unavailable' } }, 503)
    : jsonOk({ conversations: [makeConversation(8, { completionSeq: 1 })], watermark }) }, async ({ calls }) => {
    const stop = cache.subscribeConversationSummaryState(8, () => {})
    try {
      await act(async () => cache.verifySnapshot([8, 9], new AbortController().signal, () => assert.fail('invalid cleanup')))
      assert.deepEqual(calls.map(readIds), [[8, 9], [8]])
      assert.equal(cache.getConversationSummaryState(8)?.summary?.completionSeq, 1)
      assert.equal(cache.getConversationSummaryState(9), undefined)
    } finally { stop() }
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
    assert.deepEqual(store.getConversationWorkingSet().map(c => c.title).sort(), ['New via SSE', 'Older SSE'])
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
  await withFetchJson({ '/api/conversations': (call: RecordedFetchCall) => readIds(call)[0] === 9
    ? stale.promise.then(() => jsonOk({ conversations: [], watermark: { bootId: 'old-boot', seq: 10 } })) : reply }, async ({ calls }) => {
    const stop = port.subscribeConversationSummaryState(8, () => {})
    try {
      await Promise.resolve()
      const oneShot = assert.rejects(store.requestActions.conversationSummaries.readConversationSummaries([9, 9]), { name: 'AbortError' })
      assert.deepEqual(calls.map(readIds), [[8], [9]])
      reply = Promise.resolve(jsonOk({ conversations: [latest], watermark: { bootId: 'new-boot', seq: 0 } }))
      if (transition === 'reconnect') {
        store.setSseConnectionMeta({ ssePhase: 'reconnecting' })
        await Promise.resolve()
        assert.equal(calls.length, 2)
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
        assert.equal(calls.length, 2)
        await store.onAuthenticated('another-session')
      }
      await act(async () => stale.resolve(jsonOk({ conversations: [first], watermark: { bootId: 'old-boot', seq: 10 } })))
      await oneShot
      assert.ok(calls[0]?.signal?.aborted && calls[1]?.signal?.aborted)
      assert.deepEqual(calls.map(readIds), [[8], [9], [8]])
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
