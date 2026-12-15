import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { patchSseClientTimings, readSseChunkWithDeadline, resetSseClientTimings, sseClientTimings } from '../src/lib/live-state.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import { settle, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeSnapshot } from './helpers/fixtures.js'

const encoder = new TextEncoder()
const snapshotChunk = () => encoder.encode(`event: snapshot\ndata: ${JSON.stringify(makeSnapshot({ bootId: 'test-boot', seq: 1 }))}\n\n`)
const hangingReader = () => new ReadableStream<Uint8Array>({ start() {} }).getReader()
const readerOfChunks = (chunks: string[], gapMs: number) => {
  let idx = 0
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (idx >= chunks.length) { ctrl.close(); return }
      if (idx > 0) await new Promise((r) => setTimeout(r, gapMs))
      ctrl.enqueue(encoder.encode(chunks[idx++]!))
    },
  }).getReader()
}

test('readSseChunkWithDeadline: active chunks, idle timeout, and AbortSignal cancellation', async () => {
  const reader = readerOfChunks(['a', 'b', 'c', 'd', 'e'], 20)
  const received: string[] = []
  for (let i = 0; i < 5; i++) {
    const read = await readSseChunkWithDeadline(reader, 60)
    assert.ok(read.kind === 'chunk' && !read.chunk.done)
    if (read.chunk.value) received.push(new TextDecoder().decode(read.chunk.value))
  }
  assert.equal(received.join(''), 'abcde')
  const end = await readSseChunkWithDeadline(reader, 60)
  assert.ok(end.kind === 'chunk' && end.chunk.done === true)

  const idleR = hangingReader()
  const t0 = Date.now()
  const idle = await readSseChunkWithDeadline(idleR, 40)
  assert.ok(idle.kind === 'idle' && Date.now() - t0 >= 35 && Date.now() - t0 < 2000)
  await idleR.cancel().catch(() => {})
  await new Promise((r) => setTimeout(r, 30))

  const abortR = hangingReader()
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(), 15)
  const t1 = Date.now()
  const isAbort = (err: unknown) => err instanceof Error && err.name === 'AbortError'
  await assert.rejects(() => readSseChunkWithDeadline(abortR, 60_000, ctrl.signal), isAbort)
  assert.ok(Date.now() - t1 < 1000)
  await assert.rejects(() => readSseChunkWithDeadline(abortR, 60_000, ctrl.signal), isAbort)
  await abortR.cancel().catch(() => {})
})

test('Provider 闭环：挂起流 idle timeout 重连 401 登出 + online/visibilitychange 秒醒与陈旧流重连', async () => {
  assert.equal(sseClientTimings.idleTimeoutMs, 30_000)
  patchSseClientTimings({ idleTimeoutMs: 80, reconnectBaseMs: 15, reconnectCapMs: 40, reconnectJitterMs: 0 })
  localStorage.setItem('helmx:token', 'stale-token')

  let eventsCalls = 0
  type Obs = { authenticated: boolean; connectionError: string | null; sseConnected: boolean; eventsCalls: number }
  let observed: Obs = { authenticated: false, connectionError: null, sseConnected: false, eventsCalls: 0 }
  const history: Obs[] = []
  const Probe = () => {
    const store = useHelmxStore()
    observed = { authenticated: store.authenticated, connectionError: store.connectionError, sseConnected: store.sseConnected, eventsCalls }
    history.push(observed)
    return null
  }
  try {
    await withFetchStub(async (input) => {
      const path = String(input)
      if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (path === '/api/events' || path.startsWith('/api/events?')) {
        if (++eventsCalls === 1) return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(snapshotChunk()) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        return jsonOk({ error: { code: 'unauthorized', message: 'token 已失效' } }, 401)
      }
      return jsonOk([])
    }, async () => {
      await withMountedRoot(React.createElement(HelmxStoreProvider, null, React.createElement(Probe)), async () => {
        await waitForCondition(() => history.some((o) => o.sseConnected && o.eventsCalls === 1), 15_000, 4)
        await waitForCondition(() => history.some((o) => (o.connectionError ?? '').includes('idle timeout')), 15_000, 4)
        await waitForCondition(() => !observed.authenticated && observed.eventsCalls >= 2, 15_000, 4)
        assert.ok(eventsCalls === 2 && localStorage.getItem('helmx:token') === null && !observed.sseConnected)
        await settle(55)
        assert.ok(eventsCalls === 2 && !observed.authenticated)
      })
    })
  } finally { resetSseClientTimings(); localStorage.removeItem('helmx:token') }

  // online + visibilitychange wakeup
  const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  let hidden = false, wakeCalls = 0, wakeConnected = false
  const streams: Array<{ abortable: boolean }> = []
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  patchSseClientTimings({ idleTimeoutMs: 30_000, staleWakeupMs: 40, reconnectBaseMs: 10_000, reconnectCapMs: 10_000, reconnectJitterMs: 0 })
  localStorage.setItem('helmx:token', 'tok-wake')
  const WakeProbe = () => { wakeConnected = useHelmxStore().sseConnected; return null }
  const fireVis = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })

  try {
    await withFetchStub(async (input, init) => {
      const path = String(input)
      if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (path === '/api/events' || path.startsWith('/api/events?')) {
        if (++wakeCalls <= 2) return new Response('unavailable', { status: 503 })
        const entry = { abortable: false }
        streams.push(entry)
        return new Response(new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(snapshotChunk())
            init?.signal?.addEventListener('abort', () => { entry.abortable = true; try { c.close() } catch { /* noop */ } }, { once: true })
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonOk([])
    }, async () => {
      await withMountedRoot(React.createElement(HelmxStoreProvider, null, React.createElement(WakeProbe)), async () => {
        await waitForCondition(() => wakeCalls === 1, 5_000, 4); await settle(25); assert.equal(wakeCalls, 1)
        await act(async () => { window.dispatchEvent(new Event('online')) })
        await waitForCondition(() => wakeCalls === 2, 5_000, 4); await settle(25)
        hidden = true; await fireVis(); assert.equal(wakeCalls, 2)
        hidden = false; await fireVis(); await waitForCondition(() => wakeConnected && wakeCalls === 3, 5_000, 4)
        await fireVis(); await settle(20); assert.equal(wakeCalls, 3)
        await settle(55); await fireVis(); await waitForCondition(() => wakeCalls === 4 && wakeConnected, 5_000, 4)
        assert.equal(streams[0]?.abortable, true)
      })
    })
  } finally {
    resetSseClientTimings(); localStorage.removeItem('helmx:token')
    if (origHidden !== undefined) Object.defineProperty(document, 'hidden', origHidden)
    else delete (document as unknown as Record<string, unknown>).hidden
  }
})
