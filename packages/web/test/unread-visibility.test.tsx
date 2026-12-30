/**
 * HelmxStoreProvider integration tests for foreground-visibility-gated automatic unread clearing,
 * stale detail/artifacts abort, mobile/desktop turns pagination, artifact watermark skipping,
 * and dirty-flag resync across turn settlement.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { mountLiveStore } from './helpers/live-store-harness.js'
import { createQueuedEventStreams } from './helpers/queued-sse.js'
import { ACTION_CATALOG_HEADERS } from '@helmx/protocol/browser'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { deferred, makeAssistantEntry, makeConversation, makeSnapshotFrame, makeUserEntry } from './helpers/fixtures.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import type { HelmxStoreValue } from '../src/lib/types.js'

const makeConv = (id: number, partial: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title: `会话 ${id}`, model: 'm', status: partial.unread ? 'done' : 'idle', createdAt: 1, updatedAt: 1, ...partial })

const upsertFrame = (seq: number, conversation: ConversationSummary) =>
  `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation } })}\n\n`

const detailJson = (id: number, entries: unknown[], nextCursor: string | null = null, extra: Partial<ConversationSummary> = {}) =>
  jsonOk({ ...makeConv(id, { stateChangeSeq: 1, ...extra }), entries, nextCursor })

const qParam = (path: string, key: string) => new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '').get(key)

interface MountOpts {
  hash?: string; manualPatch?: boolean; patchStatus?: number
  onGet?: (path: string, signal?: AbortSignal | null) => Promise<Response | undefined> | Response | undefined
}

function setVisibilityAndFocus(initial: { hidden: boolean; focused: boolean }) {
  let state = { ...initial }
  const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  const origHasFocus = document.hasFocus
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state.hidden })
  document.hasFocus = () => state.focused
  return {
    set: (next: Partial<{ hidden: boolean; focused: boolean }>) => { state = { ...state, ...next } },
    restore: () => {
      if (origHidden !== undefined) Object.defineProperty(document, 'hidden', origHidden)
      else delete (document as unknown as Record<string, unknown>).hidden
      Object.defineProperty(document, 'hasFocus', { configurable: true, writable: true, value: origHasFocus })
    },
  }
}

async function mountProvider(options: MountOpts = {}) {
  if (options.hash !== undefined) window.history.replaceState(null, '', options.hash)
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  const pendingPatches: Array<{ id: number; body: Record<string, unknown>; resolve: (u?: Partial<ConversationSummary>) => void; notReady: () => void }> = []
  let manualPatch = options.manualPatch ?? false
  let patchStatus = options.patchStatus ?? 200
  const events = createQueuedEventStreams()
  let storeRef: HelmxStoreValue | undefined
  const restoreFetch = stubFetch(async (input, init) => {
    const path = String(input); const method = (init?.method ?? 'GET').toUpperCase()
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path === '/api/models') return jsonOk({ models: [] })
    if (path === '/api/actions') return jsonOk([], { headers: ACTION_CATALOG_HEADERS })
    if (path === '/api/events' || path.startsWith('/api/events?')) {
      return events.respond(path, init?.signal)
    }
    const patchMatch = /^\/api\/conversations\/(\d+)$/.exec(path)
    if (patchMatch && method === 'PATCH') {
      const id = Number(patchMatch[1]); const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      patchCalls.push({ id, body })
      const makePatched = (u?: Partial<ConversationSummary>) => {
        const s = storeRef?.conversations.find((c) => c.id === id) ?? makeConv(id)
        return jsonOk({ ...s, unread: false, status: 'idle', stateChangeSeq: s.stateChangeSeq + 1, ...u })
      }
      if (manualPatch) return new Promise<Response>((resolve) => pendingPatches.push({ id, body, resolve: (u) => resolve(makePatched(u)),
        notReady: () => resolve(jsonOk({ error: { code: 'conversation_result_not_ready', message: 'busy' } }, 409)) }))
      return patchStatus >= 400 ? jsonOk({ error: { message: 'patch rejected' } }, patchStatus) : makePatched()
    }
    if (method === 'GET' && options.onGet) { const handled = await options.onGet(path, init?.signal ?? null); if (handled !== undefined) return handled }
    const detailMatch = /^\/api\/conversations\/(\d+)(\?.*)?$/.exec(path)
    if (detailMatch && method === 'GET') return detailJson(Number(detailMatch[1]), [])
    return jsonOk([])
  })

  const mounted = await mountLiveStore({ onRender: (store) => { storeRef = store } })
  const waitFor = (pred: (store: HelmxStoreValue) => boolean, ms = 15_000) => waitForCondition(() => pred(mounted.store()), ms, 15)
  const pushSnapshot = (conversations: ConversationSummary[], bootId = 'boot-1') => {
    const queued = events.queue(makeSnapshotFrame({ bootId, seq: 1, conversations }))
    return () => queued.stream!
  }

  return {
    patchCalls, pendingPatches, pushSnapshot, waitFor, flush: (ms = 40) => flushMacrotask(ms),
    store: mounted.store,
    open: (id: number, opts?: Parameters<HelmxStoreValue['openTarget']>[1]) => act(async () => mounted.store().openTarget({ kind: 'conversation', conversationId: id }, opts)),
    setPatchBehavior: (opts: { manualPatch?: boolean; patchStatus?: number }) => { if (opts.manualPatch !== undefined) manualPatch = opts.manualPatch; if (opts.patchStatus !== undefined) patchStatus = opts.patchStatus },
    close: async () => { mounted.unmount(); restoreFetch(); localStorage.removeItem('helmx:token'); window.history.replaceState(null, '', '#/') },
  }
}

async function withHarness(opts: MountOpts, vis: { hidden: boolean; focused: boolean }, fn: (h: Awaited<ReturnType<typeof mountProvider>>, page: ReturnType<typeof setVisibilityAndFocus>) => Promise<void>) {
  const page = setVisibilityAndFocus(vis)
  const h = await mountProvider(opts)
  try { await fn(h, page) } finally { await h.close(); page.restore() }
}

describe('unread-visibility', () => {
  beforeAll(() => patchSseClientTimings({ idleTimeoutMs: 30_000, reconnectBaseMs: 15, reconnectCapMs: 60, reconnectJitterMs: 5 }))
  afterAll(() => resetSseClientTimings())

  test('keeps unread through quiet and child execution in the visible pane', async () => {
    await withHarness({ hash: '#/c/1' }, { hidden: false, focused: true }, async (h) => {
      const root = makeConv(1, { status: 'working', quiet: true, unread: true, stateChangeSeq: 2 })
      const stream = h.pushSnapshot([root])
      await h.waitFor(st => st.sseConnected && st.conversations.some(c => c.id === 1))
      assert.equal(h.patchCalls.length, 0)
      const child = makeConv(2, { status: 'working', quiet: true, parentConversationId: 1, stateChangeSeq: 3 })
      stream().send(upsertFrame(2, child))
      stream().send(upsertFrame(3, { ...root, status: 'done', stateChangeSeq: 4 }))
      await h.waitFor(st => st.conversations.some(c => c.id === 1 && c.stateChangeSeq === 4))
      assert.equal(h.patchCalls.length, 0)
      stream().send(upsertFrame(4, { ...child, status: 'idle', stateChangeSeq: 5 }))
      await h.waitFor(st => st.conversations.some(c => c.id === 2 && c.status === 'idle'))
      await h.flush()
      assert.equal(h.patchCalls.length, 1)
      assert.deepEqual(h.patchCalls[0], { id: 1, body: { unread: false, expectedStateSeq: 4 } })
    })
  })

  test('a child can settle before the rejected read returns without advancing the parent sequence', async () => {
    await withHarness({ hash: '#/c/1', manualPatch: true }, { hidden: false, focused: true }, async h => {
      const stream = h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 2 })])
      await h.waitFor(() => h.pendingPatches.length === 1)
      const child = makeConv(2, { parentConversationId: 1, status: 'working', stateChangeSeq: 1 })
      stream().send(upsertFrame(2, child))
      await h.waitFor(st => st.conversations.some(c => c.id === 2 && c.status === 'working'))
      stream().send(upsertFrame(3, { ...child, status: 'idle', stateChangeSeq: 2 }))
      await h.waitFor(st => st.conversations.some(c => c.id === 2 && c.status === 'idle'))
      assert.equal(h.patchCalls.length, 1)
      await act(async () => h.pendingPatches.shift()!.notReady())
      assert.deepEqual(h.patchCalls, Array(2).fill({ id: 1, body: { unread: false, expectedStateSeq: 2 } }))
      await act(async () => h.pendingPatches.shift()!.notReady())
      assert.equal(h.patchCalls.length, 2)
    })
  })

  test('maximized or overlay right pane keeps the covered primary unread until restored', async () => {
    const { createViewport } = await import('./helpers/shell-viewport.js')
    const viewport = createViewport()
    try {
      for (const width of [1280, 390]) {
        viewport.set(width)
        await withHarness({ hash: '#/c/1' }, { hidden: false, focused: true }, async h => {
          const stream = h.pushSnapshot([makeConv(1), makeConv(2)])
          await h.waitFor(st => st.sseConnected && st.conversations.length === 2)
          await h.open(2, { split: true })
          if (width === 1280) await act(async () => h.store().setRightMaximized(true))
          stream().send(upsertFrame(2, makeConv(1, { unread: true, stateChangeSeq: 3 })))
          await h.waitFor(st => st.conversations.some(c => c.id === 1 && c.stateChangeSeq >= 3))
          assert.equal(h.patchCalls.length, 0)
          await act(async () => width === 1280 ? h.store().setRightMaximized(false) : h.store().collapseRightStage())
          await h.waitFor(() => h.patchCalls.length === 1)
          assert.equal(h.patchCalls[0]?.id, 1)
        })
      }
    } finally { viewport.restore() }
  })

  test('visible conv auto-clears unread on snapshot/upsert and drawer open clears immediately', async () => {
    await withHarness({ hash: '#/c/1' }, { hidden: false, focused: true }, async (h) => {
      const s = h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 2 })])
      await h.waitFor((st) => st.sseConnected && h.patchCalls.length === 1)
      assert.deepEqual(h.patchCalls, [{ id: 1, body: { unread: false, expectedStateSeq: 2 } }])
      s().send(upsertFrame(2, makeConv(1, { unread: false, stateChangeSeq: 3 })))
      s().send(upsertFrame(3, makeConv(1, { unread: true, stateChangeSeq: 4 })))
      await h.waitFor(() => h.patchCalls.length === 2)
      assert.deepEqual(h.patchCalls[1], { id: 1, body: { unread: false, expectedStateSeq: 4 } })
    })

    await withHarness({ hash: '#/overview' }, { hidden: false, focused: true }, async (h) => {
      h.pushSnapshot([makeConv(7, { status: 'done', unread: true, stateChangeSeq: 4 })])
      await h.waitFor((st) => st.sseConnected && st.conversations.some((c) => c.id === 7))
      assert.equal(h.patchCalls.length, 0)
      await act(async () => h.store().openRightConversation(7))
      await h.waitFor((st) => h.patchCalls.length === 1 && st.conversations.find((c) => c.id === 7)?.unread === false)
      assert.deepEqual(h.patchCalls, [{ id: 7, body: { unread: false, expectedStateSeq: 4 } }])
    })
  })

  test('hidden/unfocused suppresses PATCH; foreground return single-flights visible convs, respects ack watermark, and skips invisible', async () => {
    await withHarness({ hash: '#/c/1' }, { hidden: true, focused: true }, async (h, page) => {
      const s = h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 2 }), makeConv(2, { unread: true, stateChangeSeq: 2 })])
      await h.waitFor((st) => st.sseConnected && st.conversations.length === 2); await h.flush()
      assert.equal(h.patchCalls.length, 0)
      page.set({ hidden: false, focused: false })
      await act(async () => { s().send(upsertFrame(2, makeConv(1, { unread: true, stateChangeSeq: 3 }))); h.store().openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }) })
      await h.flush()
      assert.ok(h.patchCalls.length === 0 && h.store().conversations.find((c) => c.id === 1)?.unread && h.store().conversations.find((c) => c.id === 2)?.unread)
    })

    await withHarness({ hash: '#/c/1', manualPatch: true }, { hidden: true, focused: false }, async (h, page) => {
      const s = h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 5 }), makeConv(2, { unread: true, stateChangeSeq: 5 }), makeConv(9, { unread: true, stateChangeSeq: 5 })])
      await h.waitFor((st) => st.sseConnected && st.conversations.length === 3)
      await h.open(2, { split: true }); await h.flush(); assert.equal(h.patchCalls.length, 0)

      page.set({ hidden: false, focused: true })
      await act(async () => { for (let i = 0; i < 2; i += 1) { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')) } })
      await h.waitFor(() => h.patchCalls.length === 2)
      assert.deepEqual(h.patchCalls.map((c) => c.id).sort((a, b) => a - b), [1, 2])
      await act(async () => window.dispatchEvent(new Event('focus'))); await h.flush(); assert.equal(h.patchCalls.length, 2)

      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() }); await h.flush()
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')) }); await h.flush()
      assert.equal(h.patchCalls.length, 2)

      await act(async () => { s().send(upsertFrame(2, makeConv(1, { unread: true, stateChangeSeq: 6 }))) }); await h.flush()
      assert.equal(h.patchCalls.length, 2)
      await act(async () => { s().send(upsertFrame(3, makeConv(1, { unread: true, stateChangeSeq: 7 }))) })
      await h.waitFor(() => h.patchCalls.length === 3)
      assert.deepEqual(h.patchCalls[2], { id: 1, body: { unread: false, expectedStateSeq: 7 } })
      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() })
    })
  })

  test('failed PATCH notifies without loadErrors and retries; reconnect/logout reset watermark; switching aborts stale requests', async () => {
    await withHarness({ hash: '#/c/1', patchStatus: 500 }, { hidden: false, focused: true }, async (h) => {
      h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 2 })])
      await h.waitFor((st) => st.notices.some((n) => n.title === 'Failed to mark as read'))
      assert.ok(h.patchCalls.length === 1 && h.store().loadErrors['conversation:1'] === undefined)
      h.setPatchBehavior({ patchStatus: 200 })
      await act(async () => window.dispatchEvent(new Event('focus')))
      await h.waitFor(() => h.patchCalls.length === 2)
    })

    await withHarness({ hash: '#/c/1', manualPatch: true }, { hidden: false, focused: true }, async (h) => {
      const s1 = h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 5 })], 'boot-1')
      await h.waitFor(() => h.pendingPatches.length === 1)
      h.pushSnapshot([makeConv(1, { unread: true, stateChangeSeq: 5 })], 'boot-2')
      await act(async () => s1().end())
      await h.waitFor(() => h.patchCalls.length === 2)
      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() })
      await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')) })
      await h.flush(); assert.equal(h.patchCalls.length, 2)
    })

    // Switching conversations aborts stale detail & artifacts
    let detailSig: AbortSignal | null | undefined
    let artSig: AbortSignal | null | undefined
    const artGate = deferred<void>()
    try {
      await withHarness({
        hash: '#/c/1',
        onGet: async (path, sig) => {
          if (path === '/api/conversations/1' || path.startsWith('/api/conversations/1?')) {
            detailSig = sig
            return new Promise<Response>((_, rej) => { const abort = () => rej(new DOMException('Aborted', 'AbortError')); if (sig?.aborted) abort(); else sig?.addEventListener('abort', abort, { once: true }) })
          }
          if (path === '/api/conversations/1/artifacts') { artSig = sig; await artGate.promise; return jsonOk([{ id: 901, title: 'stale-artifact' }]) }
          if (path === '/api/conversations/2/artifacts') return jsonOk([])
          return undefined
        },
      }, { hidden: false, focused: true }, async (h) => {
        h.pushSnapshot([makeConv(1, { stateChangeSeq: 1, lastEntryId: 1 }), makeConv(2, { stateChangeSeq: 1, lastEntryId: 2 })])
        await h.waitFor(() => detailSig !== undefined && artSig !== undefined)
        assert.ok(!detailSig!.aborted && !artSig!.aborted)
        await h.open(2)
        await h.waitFor((st) => st.conversationDetails[2] !== undefined)
        assert.ok(detailSig!.aborted && artSig!.aborted)
        await act(async () => artGate.resolve()); await h.flush(40)
        assert.ok(h.store().conversationDetails[1] === undefined && h.store().conversationArtifacts[1] === undefined && h.store().loadErrors['conversation:1'] === undefined && h.store().notices.length === 0)
      })
    } finally { artGate.resolve() }
  })

  test('narrow viewport turns=5 vs desktop turns=10; one dialogue page per read, direct search jumps, and error preservation', async (t) => {
    const happyDom = (window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }).happyDOM
    const [origW, origH] = [window.innerWidth, window.innerHeight]
    const setW = (width: number) => happyDom?.setViewport?.({ width, height: origH || 768 })
    t.onTestFinished(() => happyDom?.setViewport?.({ width: origW, height: origH }))
    setW(375)

    const urls: string[] = []
    await withHarness({
      hash: '#/c/1',
      onGet: (path) => {
        if (path.startsWith('/api/conversations/1')) {
          urls.push(path)
          if (path.endsWith('/artifacts')) return jsonOk([])
          return qParam(path, 'cursor') === 'older-1' ? detailJson(1, [makeUserEntry('earlier', { id: 1 })], null, { lastEntryId: 2 }) : detailJson(1, [makeAssistantEntry('latest', { id: 2 })], 'older-1', { lastEntryId: 2 })
        }
        if (path.startsWith('/api/conversations/2') && !path.endsWith('/artifacts')) urls.push(path)
        return undefined
      },
    }, { hidden: false, focused: true }, async (h) => {
      h.pushSnapshot([makeConv(1, { lastEntryId: 2 }), makeConv(2, { lastEntryId: 3 })])
      await h.waitFor((st) => st.sseConnected && st.conversationDetails[1] !== undefined)
      const mUrl = urls.find((u) => u.startsWith('/api/conversations/1?'))!
      assert.ok(qParam(mUrl, 'turns') === '5' && qParam(mUrl, 'limit') === null)
      await act(async () => { await h.store().loadEarlierEntries(1) })
      assert.equal(qParam(urls.find((u) => u.includes('cursor=older-1'))!, 'turns'), '5')
      assert.deepEqual(h.store().conversationDetails[1]?.entries.map((e) => e.id), [1, 2])
      assert.equal(h.store().conversationDetails[1]?.nextCursor, null)

      await act(async () => setW(1024)); await h.open(2); await h.waitFor((st) => st.conversationDetails[2] !== undefined)
      const dUrl = urls.find((u) => u.startsWith('/api/conversations/2?'))!
      assert.ok(qParam(dUrl, 'turns') === '10' && qParam(dUrl, 'limit') === null)
    })

    setW(1024)
    const cursors: Record<number, Array<string | null>> = { 1: [], 2: [], 3: [], 4: [], 5: [] }
    const seeks: Array<[number, string]> = []
    const process = { id: 2, kind: 'helmx.process', data: { throughEntryId: 30001, toolCount: 15000, thinkingCount: 0 } }
    const pages: Record<number, Record<string, { entries?: unknown[]; nextCursor?: string | null; status?: number; err?: string; lastEntryId: number }>> = {
      1: { init: { entries: [makeUserEntry('latest', { id: 30003 })], nextCursor: 'c1', lastEntryId: 30003 }, c1: { entries: [makeUserEntry('origin', { id: 1 }), process, makeAssistantEntry('final', { id: 30002 })], nextCursor: null, lastEntryId: 30003 } },
      2: { init: { entries: [makeAssistantEntry('tail', { id: 10 })], nextCursor: 'c1', lastEntryId: 10 } },
      3: { init: { entries: [makeAssistantEntry('tail-3', { id: 20 })], nextCursor: 'p1', lastEntryId: 20 }, p1: { status: 500, err: 'boom', lastEntryId: 20 } },
      5: { init: { entries: [makeAssistantEntry('tail-5', { id: 20 })], nextCursor: 'p1', lastEntryId: 20 } },
    }
    await withHarness({
      hash: '#/c/1',
      onGet: (path) => {
        if (path.endsWith('/artifacts')) return jsonOk([])
        const m = /^\/api\/conversations\/(\d+)/.exec(path)
        if (!m) return undefined
        const id = Number(m[1])
        const anchor = qParam(path, 'aroundEntryId')
        if (anchor !== null) {
          seeks.push([id, anchor])
          if (id === 2) return detailJson(id, [makeUserEntry('target', { id: 5 })], null, { lastEntryId: 10 })
          return jsonOk({ error: { message: 'history lookup failed' } }, 500)
        }
        const cursor = qParam(path, 'cursor'); cursors[id]?.push(cursor)
        const spec = pages[id]?.[cursor ?? 'init']
        return !spec ? undefined : spec.status ? jsonOk({ error: { message: spec.err } }, spec.status) : detailJson(id, spec.entries ?? [], spec.nextCursor ?? null, { lastEntryId: spec.lastEntryId })
      },
    }, { hidden: false, focused: true }, async (h) => {
      h.pushSnapshot([1, 2, 3, 5].map((id) => makeConv(id, { lastEntryId: pages[id]!.init!.lastEntryId })))
      const infoFor = (cid: number) => h.store().notices.filter((n) => n.level === 'info' && n.target?.kind === 'conversation' && n.target.conversationId === cid).length

      await h.waitFor((st) => st.sseConnected && st.conversationDetails[1] !== undefined)
      await act(async () => { await h.store().loadEarlierEntries(1) })
      assert.deepEqual(cursors[1], [null, 'c1'])
      assert.deepEqual(h.store().conversationDetails[1]?.entries.map((e) => e.id), [1, 2, 30002, 30003])
      assert.equal(infoFor(1), 0)

      await h.open(2, { highlightEntryId: 5 })
      await h.waitFor((st) => st.conversationDetails[2]?.entries.some((e) => e.id === 5) === true)
      assert.deepEqual([cursors[2], seeks], [[null], [[2, '5']]]); assert.equal(infoFor(2), 0)

      await h.open(3); await h.waitFor((st) => st.conversationDetails[3] !== undefined)
      await act(async () => { await h.store().loadEarlierEntries(3) })
      assert.deepEqual(cursors[3], [null, 'p1'])
      assert.deepEqual(h.store().conversationDetails[3]?.entries.map((e) => e.id), [20])
      assert.ok(h.store().conversationDetails[3]?.nextCursor === 'p1' && h.store().loadErrors['history:3'] !== undefined)

      await h.open(5, { highlightEntryId: 999 })
      await h.waitFor((st) => seeks.some(([id]) => id === 5) && st.highlightedEntry === null)
      assert.deepEqual([cursors[5], seeks.at(-1)], [[null], [5, '999']])
      assert.deepEqual(h.store().conversationDetails[5]?.entries.map((e) => e.id), [20])
      assert.equal(h.store().conversationDetails[5]?.nextCursor, 'p1')
    })
  })

  test('artifact watermark skipping across switches/upserts, cached ref preservation, and dirty resync across turn settlement', async () => {
    let calls1 = 0; let seq1 = 2; let last1 = 5
    await withHarness({
      hash: '#/c/1',
      onGet: (path) => {
        if (path === '/api/conversations/1/artifacts') return jsonOk([{ id: ++calls1, title: `art-${calls1}` }])
        if (path.startsWith('/api/conversations/1')) return detailJson(1, [], null, { stateChangeSeq: seq1, lastEntryId: last1 })
        if (path === '/api/conversations/2/artifacts') return jsonOk([])
        if (path.startsWith('/api/conversations/2')) return detailJson(2, [], null, { stateChangeSeq: 1, lastEntryId: 1 })
        return undefined
      },
    }, { hidden: false, focused: true }, async (h) => {
      const s = h.pushSnapshot([makeConv(1, { stateChangeSeq: 2, lastEntryId: 5 }), makeConv(2, { stateChangeSeq: 1, lastEntryId: 1 })])
      await h.waitFor((st) => st.sseConnected && st.conversationDetails[1] !== undefined && st.conversationArtifacts[1] !== undefined)
      await h.open(2); await h.waitFor((st) => st.conversationDetails[2] !== undefined)
      await h.open(1); await h.flush(60); assert.equal(calls1, 1)
      await h.open(2); seq1 = 3; last1 = 6
      await act(async () => { s().send(upsertFrame(2, makeConv(1, { stateChangeSeq: 3, lastEntryId: 6 }))) })
      await h.waitFor((st) => st.conversations.find((c) => c.id === 1)?.stateChangeSeq === 3)
      await h.open(1); await h.waitFor(() => calls1 === 2)
    })

    let calls2 = 0
    const fixedArt = { id: 'art-1', conversationId: 1, kind: 'registered', name: 'report.md', path: 'artifacts/1/report.md', mimeType: 'text/markdown', size: 128, createdAt: 1000 }
    await withHarness({
      hash: '#/c/1',
      onGet: (path) => path === '/api/conversations/1/artifacts' ? (calls2 += 1, jsonOk([{ ...fixedArt }])) : path.startsWith('/api/conversations/1') ? detailJson(1, [], null, { stateChangeSeq: 2, lastEntryId: 5 }) : undefined,
    }, { hidden: false, focused: true }, async (h) => {
      const s = h.pushSnapshot([makeConv(1, { stateChangeSeq: 2, lastEntryId: 5 })])
      await h.waitFor((st) => st.sseConnected && st.conversationDetails[1] !== undefined && st.conversationArtifacts[1] !== undefined)
      const initialRef = h.store().conversationArtifacts[1]
      assert.ok(calls2 === 1 && initialRef !== undefined)
      await act(async () => {
        s().send(upsertFrame(2, makeConv(1, { stateChangeSeq: 2, lastEntryId: 5 })))
        s().send(upsertFrame(3, makeConv(1, { status: 'blocked', pendingAskCount: 1, stateChangeSeq: 3, lastEntryId: 5 })))
        s().send(upsertFrame(4, makeConv(1, { status: 'working', stateChangeSeq: 4, lastEntryId: 5 })))
      })
      await h.flush(40); assert.equal(calls2, 1)
      await act(async () => { s().send(upsertFrame(5, makeConv(1, { stateChangeSeq: 5, lastEntryId: 6 }))) })
      await h.waitFor(() => calls2 === 2); await h.flush(40)
      assert.ok(h.store().conversationArtifacts[1] === initialRef)
      await act(async () => { s().send(upsertFrame(6, makeConv(1, { stateChangeSeq: 5, lastEntryId: 6 }))) })
      await h.flush(40); assert.equal(calls2, 2)
    })

    let calls3 = 0; let gateNext = false; const gate = deferred<void>()
    let serverArts: Array<Record<string, unknown>> = []
    try {
      await withHarness({
        hash: '#/c/1',
        onGet: async (path) => {
          if (path === '/api/conversations/1/artifacts') { calls3 += 1; if (gateNext) { gateNext = false; await gate.promise } return jsonOk(serverArts) }
          return path.startsWith('/api/conversations/1') ? detailJson(1, [], null, { stateChangeSeq: 1, lastEntryId: 1 }) : undefined
        },
      }, { hidden: false, focused: true }, async (h) => {
        const s1 = h.pushSnapshot([makeConv(1, { stateChangeSeq: 1, lastEntryId: 1 })], 'boot-1')
        await h.waitFor((st) => st.sseConnected && st.conversationDetails[1] !== undefined && st.conversationArtifacts[1] !== undefined)
        const base = calls3
        gateNext = true
        const s2 = h.pushSnapshot([makeConv(1, { status: 'working', stateChangeSeq: 2, lastEntryId: 1 })], 'boot-2')
        s1().send('event: notification\ndata: {"seq":99,"event":{"type":"notification","level":"info","title":"gap"}}\n\n')
        await h.waitFor(() => h.store().kernelBootId === 'boot-2' && calls3 === base + 1)

        serverArts = [{ id: 'new-art-1', conversationId: 1, kind: 'registered', name: 'summary.md', path: 'artifacts/1/summary.md', mimeType: 'text/markdown', size: 64, createdAt: 2000 }]
        await act(async () => { s2().send(upsertFrame(2, makeConv(1, { stateChangeSeq: 3, lastEntryId: 2 }))) })
        await h.flush(30); assert.equal(calls3, base + 1)
        gate.resolve()
        await h.waitFor((st) => (st.conversationArtifacts[1]?.length ?? 0) === 1)
        assert.ok(calls3 === base + 2 && h.store().conversationArtifacts[1]?.[0]?.id === 'new-art-1')
      })
    } finally { gate.resolve() }
  })
})
