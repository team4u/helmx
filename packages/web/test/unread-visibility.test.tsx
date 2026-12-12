/**
 * HelmxStoreProvider integration tests for foreground-visibility-gated
 * automatic unread clearing, stale detail/artifacts abort, mobile/desktop turns pagination,
 * artifact watermark skipping, and dirty-flag resync across turn settlement.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterAll, beforeAll, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { controlledEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { flushMacrotask, mountDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import type { HelmxStoreValue } from '../src/lib/types.js'

describe('unread-visibility', () => {
  beforeAll(() => {
    patchSseClientTimings({ idleTimeoutMs: 30_000, reconnectBaseMs: 15, reconnectCapMs: 60, reconnectJitterMs: 5 })
  })

  afterAll(() => {
    resetSseClientTimings()
  })

  const makeConv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
    makeConversation({
      title: `会话 ${partial.id}`,
      model: 'm',
      status: partial.unread ? 'done' : 'idle',
      createdAt: 1,
      updatedAt: 1,
      ...partial,
    })

  const eventFrame = (seq: number, event: object): string =>
    `event: ${String((event as { type: string }).type)}\ndata: ${JSON.stringify({ seq, event })}\n\n`

  const detailJson = (
    id: number,
    entries: unknown[],
    nextCursor: string | null = null,
    extra: Partial<ConversationSummary> = {},
  ): Response => jsonOk({ ...makeConv({ id, stateChangeSeq: 1, ...extra }), entries, nextCursor })

  interface PatchCall { id: number; body: Record<string, unknown> }
  interface DeferredPatch {
    id: number
    body: Record<string, unknown>
    resolve: (updated?: Partial<ConversationSummary>) => void
    reject: (err: Error) => void
  }
  interface MountOptions {
    hash?: string
    manualPatch?: boolean
    patchStatus?: number
    onGet?: (path: string, signal?: AbortSignal | null) => Promise<Response | undefined> | Response | undefined
  }
  interface Harness {
    patchCalls: PatchCall[]
    pendingPatches: DeferredPatch[]
    nextEvents: (factory: (url: string, signal: AbortSignal | null) => ControlledEventStream) => void
    pushSnapshot: (conversations: ConversationSummary[], bootId?: string) => () => ControlledEventStream
    store: () => HelmxStoreValue
    waitFor: (predicate: (store: HelmxStoreValue) => boolean, ms?: number) => Promise<void>
    flush: (ms?: number) => Promise<void>
    setPatchBehavior: (opts: { manualPatch?: boolean; patchStatus?: number }) => void
    close: () => Promise<void>
  }

  async function mountProvider(options: MountOptions = {}): Promise<Harness> {
    if (options.hash !== undefined) window.history.replaceState(null, '', options.hash)
    const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
    const { useHelmxStore } = await import('../src/lib/store-context.js')

    const patchCalls: PatchCall[] = []
    const pendingPatches: DeferredPatch[] = []
    let manualPatch = options.manualPatch ?? false
    let patchStatus = options.patchStatus ?? 200

    const factories: Array<(url: string, signal: AbortSignal | null) => ControlledEventStream> = []
    const waiting: Array<{ url: string; signal: AbortSignal | null; resolve: (r: ControlledEventStream) => void }> = []
    const takeStream = (url: string, signal: AbortSignal | null): Promise<ControlledEventStream> => {
      const factory = factories.shift()
      return factory ? Promise.resolve(factory(url,
        signal)) : new Promise((resolve) => waiting.push({ url, signal, resolve }))
    }
    const nextEvents = (factory: (url: string, signal: AbortSignal | null) => ControlledEventStream): void => {
      const pending = waiting.shift()
      if (pending) pending.resolve(factory(pending.url, pending.signal))
      else factories.push(factory)
    }

    let storeRef: HelmxStoreValue | undefined
    const Probe = (): React.ReactNode => {
      storeRef = useHelmxStore()
      return null
    }

    const restoreFetch = stubFetch(async (input, init) => {
      const path = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (path === '/api/models') return jsonOk({ models: [] })
      if (path === '/api/events' || path.startsWith('/api/events?')) {
        const { stream } = await takeStream(path, init?.signal ?? null)
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const patchMatch = /^\/api\/conversations\/(\d+)$/.exec(path)
      if (patchMatch && method === 'PATCH') {
        const id = Number(patchMatch[1])
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patchCalls.push({ id, body })
        const makePatched = (updated?: Partial<ConversationSummary>) => {
          const s = storeRef?.conversations.find((c) => c.id === id) ?? makeConv({ id })
          return jsonOk({ ...s, unread: false, status: 'idle', stateChangeSeq: s.stateChangeSeq + 1, ...updated })
        }
        if (manualPatch) {
          return await new Promise<Response>((resolveResponse, rejectResponse) => {
            pendingPatches.push({ id, body, resolve: (u) => resolveResponse(makePatched(u)), reject: rejectResponse })
          })
        }
        if (patchStatus >= 400) return jsonOk({ error: { message: 'patch rejected' } }, patchStatus)
        return makePatched()
      }
      if (method === 'GET' && options.onGet !== undefined) {
        const handled = await options.onGet(path, init?.signal ?? null)
        if (handled !== undefined) return handled
      }
      const detailMatch = /^\/api\/conversations\/(\d+)(\?.*)?$/.exec(path)
      if (detailMatch && method === 'GET') return detailJson(Number(detailMatch[1]), [])
      return jsonOk([])
    })

    const mounted = await mountDomRoot(React.createElement(HelmxStoreProvider, null, React.createElement(Probe)))

    const waitFor = async (predicate: (store: HelmxStoreValue) => boolean, ms = 15_000): Promise<void> => {
      const deadline = Date.now() + ms
      while (storeRef === undefined || !predicate(storeRef)) {
        if (Date.now() > deadline) {
          throw new Error(
            `waitFor timeout sseConnected=${String(storeRef?.sseConnected)} patchCalls=${JSON.stringify(patchCalls)} pending=${pendingPatches.length}`,
          )
        }
        await flushMacrotask(15)
      }
    }

    const pushSnapshot = (conversations: ConversationSummary[], bootId = 'boot-1') => {
      let stream!: ControlledEventStream
      nextEvents((_url, signal) => {
        stream = controlledEventStream(signal)
        stream.send(makeSnapshotFrame({ bootId, seq: 1, conversations }))
        return stream
      })
      return () => stream
    }

    return {
      patchCalls,
      pendingPatches,
      nextEvents,
      pushSnapshot,
      store: () => {
        assert.ok(storeRef !== undefined, 'Probe has not rendered yet')
        return storeRef
      },
      waitFor,
      flush: (ms = 40) => flushMacrotask(ms),
      setPatchBehavior: (opts) => {
        if (opts.manualPatch !== undefined) manualPatch = opts.manualPatch
        if (opts.patchStatus !== undefined) patchStatus = opts.patchStatus
      },
      close: async () => {
        mounted.unmount()
        restoreFetch()
        localStorage.removeItem('helmx:token')
        window.history.replaceState(null, '', '#/')
      },
    }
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

  test('a currently visible conversation receiving unread=true while foreground-focused auto-sends 1 PATCH { unread: false } (snapshot and upsert both covered)', async () => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const h = await mountProvider({ hash: '#/c/1' })
    const getStream = h.pushSnapshot([makeConv({ id: 1, unread: true, stateChangeSeq: 2 })])
    try {
      await h.waitFor((s) => s.sseConnected && h.patchCalls.length === 1)
      assert.deepEqual(h.patchCalls, [{ id: 1, body: { unread: false } }])

      getStream().send(eventFrame(2,
        { type: 'conversation.upsert', conversation: makeConv({ id: 1, unread: false, stateChangeSeq: 3 }) }))
      getStream().send(eventFrame(3,
        { type: 'conversation.upsert', conversation: makeConv({ id: 1, unread: true, stateChangeSeq: 4 }) }))
      await h.waitFor(() => h.patchCalls.length === 2)
      assert.deepEqual(h.patchCalls[1], { id: 1, body: { unread: false } })
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('opening a conversation drawer from a non-conversation view clears its unread completion immediately', async () => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const h = await mountProvider({ hash: '#/overview' })
    h.pushSnapshot([makeConv({ id: 7, status: 'done', unread: true, stateChangeSeq: 4 })])
    try {
      await h.waitFor((s) => s.sseConnected && s.conversations.some((c) => c.id === 7))
      assert.equal(h.patchCalls.length, 0)
      await act(async () => h.store().openRightConversation(7))
      await h.waitFor((s) => h.patchCalls.length === 1 && s.conversations.find((c) => c.id === 7)?.unread === false)
      assert.deepEqual(h.patchCalls, [{ id: 7, body: { unread: false } }])
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('page hidden (hidden=true) or unfocused (hasFocus=false): receiving unread=true on the current conversation sends no PATCH (unread kept)', async () => {
    const page = setVisibilityAndFocus({ hidden: true, focused: true })
    const h = await mountProvider({ hash: '#/c/1' })
    const getStream = h.pushSnapshot([
      makeConv({ id: 1, unread: true, stateChangeSeq: 2 }),
      makeConv({ id: 2, unread: true, stateChangeSeq: 2 }),
    ])
    try {
      await h.waitFor((s) => s.sseConnected && s.conversations.length === 2)
      await h.flush()
      assert.equal(h.patchCalls.length, 0)

      page.set({ hidden: false, focused: false })
      await act(async () => {
        getStream().send(eventFrame(2,
          { type: 'conversation.upsert', conversation: makeConv({ id: 1, unread: true, stateChangeSeq: 3 }) }))
        h.store().openTarget({ kind: 'conversation', conversationId: 2 }, { split: true })
      })
      await h.flush()
      assert.equal(h.patchCalls.length, 0)
      assert.equal(h.store().conversations.find((c) => c.id === 1)?.unread, true)
      assert.equal(h.store().conversations.find((c) => c.id === 2)?.unread, true)
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('returning to the foreground fires visibilitychange + focus in a burst yet single-flights 1 PATCH; no repeats before unread=false; invisible conversations never mis-cleared', async () => {
    const page = setVisibilityAndFocus({ hidden: true, focused: false })
    const h = await mountProvider({ hash: '#/c/1', manualPatch: true })
    const getStream = h.pushSnapshot([
      makeConv({ id: 1, unread: true, stateChangeSeq: 5 }),
      makeConv({ id: 2, unread: true, stateChangeSeq: 5 }),
      makeConv({ id: 9, unread: true, stateChangeSeq: 5 }),
    ])
    try {
      await h.waitFor((s) => s.sseConnected && s.conversations.length === 3)
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }))
      await h.flush()
      assert.equal(h.patchCalls.length, 0)

      page.set({ hidden: false, focused: true })
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await h.waitFor(() => h.patchCalls.length === 2)
      assert.deepEqual(h.patchCalls.map((c) => c.id).sort((a, b) => a - b), [1, 2])

      await act(async () => window.dispatchEvent(new Event('focus')))
      await h.flush()
      assert.equal(h.patchCalls.length, 2)

      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() })
      await h.flush()
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await h.flush()
      assert.equal(h.patchCalls.length, 2)

      // At ack watermark (seq=6) stays deduped; past ack watermark (seq=7) allows next clear
      await act(async () => {
        getStream().send(eventFrame(2,
          { type: 'conversation.upsert', conversation: makeConv({ id: 1, unread: true, stateChangeSeq: 6 }) }))
      })
      await h.flush()
      assert.equal(h.patchCalls.length, 2)

      await act(async () => {
        getStream().send(eventFrame(3,
          { type: 'conversation.upsert', conversation: makeConv({ id: 1, unread: true, stateChangeSeq: 7 }) }))
      })
      await h.waitFor(() => h.patchCalls.length === 3)
      assert.deepEqual(h.patchCalls[2], { id: 1, body: { unread: false } })
      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() })
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('a failed PATCH clears the in-flight record and pushNotice reports "Failed to mark as read", polluting no loadErrors, and allows a retry', async () => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const h = await mountProvider({ hash: '#/c/1', patchStatus: 500 })
    h.pushSnapshot([makeConv({ id: 1, unread: true, stateChangeSeq: 2 })])
    try {
      await h.waitFor((s) => s.notices.some((n) => n.title === 'Failed to mark as read'))
      assert.equal(h.patchCalls.length, 1)
      assert.equal(h.store().loadErrors['conversation:1'], undefined)

      h.setPatchBehavior({ patchStatus: 200 })
      await act(async () => window.dispatchEvent(new Event('focus')))
      await h.waitFor(() => h.patchCalls.length === 2)
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('logout and snapshot reconnect clear the unread in-flight/watermark state; toggling focus after logout sends no more PATCHes', async () => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const h = await mountProvider({ hash: '#/c/1', manualPatch: true })
    const getStream1 = h.pushSnapshot([makeConv({ id: 1, unread: true, stateChangeSeq: 5 })], 'boot-1')
    try {
      await h.waitFor(() => h.pendingPatches.length === 1)
      h.pushSnapshot([makeConv({ id: 1, unread: true, stateChangeSeq: 5 })], 'boot-2')
      await act(async () => getStream1().end())
      await h.waitFor(() => h.patchCalls.length === 2)
      await act(async () => { for (const p of h.pendingPatches.splice(0)) p.resolve() })

      await act(async () => {
        window.dispatchEvent(new Event('helmx:unauthorized'))
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await h.flush()
      assert.equal(h.patchCalls.length, 2)
    } finally {
      await h.close()
      page.restore()
    }
  })

  test('切会话时中止过时 detail/artifacts 请求，静默吞掉 AbortError 且不回写旧响应', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    t.onTestFinished(() => page.restore())

    let detail1Signal: AbortSignal | null | undefined
    let artifacts1Signal: AbortSignal | null | undefined
    let releaseArtifacts1Late!: () => void
    const artifacts1Gate = new Promise<void>((resolve) => { releaseArtifacts1Late = resolve })

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: async (path, signal) => {
        if (path.startsWith('/api/conversations/1?') || path === '/api/conversations/1') {
          detail1Signal = signal
          return await new Promise<Response>((_, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
            if (signal?.aborted) onAbort()
            else signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        if (path === '/api/conversations/1/artifacts') {
          artifacts1Signal = signal
          await artifacts1Gate
          return jsonOk([{ id: 901, title: 'stale-artifact' }])
        }
        if (path === '/api/conversations/2/artifacts') return jsonOk([])
        return undefined
      },
    })

    try {
      h.pushSnapshot([
        makeConv({ id: 1, status: 'idle', stateChangeSeq: 1, lastEntryId: 1 }),
        makeConv({ id: 2, status: 'idle', stateChangeSeq: 1, lastEntryId: 2 }),
      ])

      const deadline = Date.now() + 10_000
      while ((detail1Signal === undefined || artifacts1Signal === undefined) && Date.now() < deadline) {
        await h.flush(15)
      }
      assert.ok(detail1Signal && artifacts1Signal && !detail1Signal.aborted && !artifacts1Signal.aborted)

      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 }))
      await h.waitFor((s) => s.conversationDetails[2] !== undefined)
      assert.ok(detail1Signal.aborted && artifacts1Signal.aborted)

      await act(async () => releaseArtifacts1Late())
      await h.flush(40)
      assert.equal(h.store().conversationDetails[1], undefined)
      assert.equal(h.store().conversationArtifacts[1], undefined)
      assert.equal(h.store().loadErrors['conversation:1'], undefined)
      assert.equal(h.store().notices.length, 0)
    } finally {
      releaseArtifacts1Late()
      await h.close()
    }
  })

  test('窄屏默认拉取 turns=5 并支持向上分页，桌面保持 turns=10', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const happyDom = (
      window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }).happyDOM
    const origW = window.innerWidth
    const origH = window.innerHeight
    const setViewportWidth = (width: number) => happyDom?.setViewport?.({ width, height: origH || 768 })
    t.onTestFinished(() => {
      happyDom?.setViewport?.({ width: origW, height: origH })
      page.restore()
    })

    const requestedUrls: string[] = []
    setViewportWidth(375)

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: (path) => {
        if (path.startsWith('/api/conversations/1')) {
          requestedUrls.push(path)
          if (path === '/api/conversations/1/artifacts') return jsonOk([])
          const cursor = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '').get('cursor')
          if (cursor === 'older-1') {
            return detailJson(1,
              [{ id: '1', kind: 'helmx.input',
                data: { id: 'in-1', text: 'earlier', origin: 'human' } }], null, { lastEntryId: 2 })
          }
          return detailJson(1,
            [{ id: '2', kind: 'pi.assistant',
              model: [{ role: 'assistant',
                content: [{ type: 'text', text: 'latest' }] }] }], 'older-1', { lastEntryId: 2 })
        }
        if (path.startsWith('/api/conversations/2') &&
          path !== '/api/conversations/2/artifacts') requestedUrls.push(path)
        return undefined
      },
    })

    try {
      h.pushSnapshot([
        makeConv({ id: 1, stateChangeSeq: 1, lastEntryId: 2 }),
        makeConv({ id: 2, stateChangeSeq: 1, lastEntryId: 3 }),
      ])

      await h.waitFor((s) => s.sseConnected && s.conversationDetails[1] !== undefined)
      const mobileParams = new URLSearchParams(
        requestedUrls.find((u) => u.startsWith('/api/conversations/1?'))!.split('?')[1])
      assert.equal(mobileParams.get('turns'), '5')
      assert.equal(mobileParams.get('limit'), null)

      await act(async () => { await h.store().loadEarlierEntries(1) })
      const olderParams = new URLSearchParams(requestedUrls.find((u) => u.includes('cursor=older-1'))!.split('?')[1])
      assert.equal(olderParams.get('turns'), '5')
      assert.deepEqual(h.store().conversationDetails[1]?.entries.map((e) => e.id), ['1', '2'])
      assert.equal(h.store().conversationDetails[1]?.nextCursor, null)

      setViewportWidth(1024)
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 }))
      await h.waitFor((s) => s.conversationDetails[2] !== undefined)
      const desktopParams = new URLSearchParams(
        requestedUrls.find((u) => u.startsWith('/api/conversations/2?'))!.split('?')[1])
      assert.equal(desktopParams.get('turns'), '10')
      assert.equal(desktopParams.get('limit'), null)
    } finally {
      await h.close()
    }
  })

  test('loadEarlierEntries 巨型回合最多补拉 1 页且 page2 失败保留 page1；仅加载过程步骤时提示且搜索跳转静默', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    const happyDom = (
      window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }).happyDOM
    const origW = window.innerWidth
    const origH = window.innerHeight
    t.onTestFinished(() => {
      happyDom?.setViewport?.({ width: origW, height: origH })
      page.restore()
    })
    happyDom?.setViewport?.({ width: 1024, height: origH || 768 })

    const cursorsByConv: Record<number, Array<string | null>> = { 1: [], 2: [], 3: [], 4: [], 5: [] }
    const assistantText = (id: string, text: string) => ({
      id,
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
    })
    const humanInput = (id: string, text: string) => ({
      id,
      kind: 'helmx.input',
      data: { id: `in-${id}`, text, origin: 'human' },
    })
    const toolCall = (id: string) => ({
      id,
      kind: 'pi.assistant',
      model: [{ role: 'assistant',
        content: [{ type: 'thinking', thinking: 'thinking...' },
          { type: 'toolCall', id: `c-${id}`, name: 'bash', arguments: {} }] }],
    })
    const toolResult = (id: string) => ({
      id,
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolCallId: `c-${id}`, content: [{ type: 'text', text: 'ok' }] }],
    })

    const pages: Record<number, Record<string, {
      entries?: unknown[]; nextCursor?: string | null; status?: number; err?: string; lastEntryId: number }>> = {
      1: {
        init: { entries: [assistantText('5', 'final')], nextCursor: 'c1', lastEntryId: 5 },
        c1: { entries: [toolCall('3'), toolResult('4')], nextCursor: 'c2', lastEntryId: 5 },
        c2: { entries: [humanInput('1', 'origin'), toolCall('2')], nextCursor: null, lastEntryId: 5 },
      },
      2: {
        init: { entries: [assistantText('10', 'tail')], nextCursor: 'c1', lastEntryId: 10 },
        c1: { entries: [toolCall('8'), toolResult('9')], nextCursor: 'c2', lastEntryId: 10 },
        c2: { entries: [toolCall('6'), toolResult('7')], nextCursor: 'c3', lastEntryId: 10 },
        c3: { entries: [humanInput('5', 'target')], nextCursor: null, lastEntryId: 10 },
      },
      3: {
        init: { entries: [assistantText('20', 'tail-3')], nextCursor: 'p1', lastEntryId: 20 },
        p1: { entries: [toolResult('19')], nextCursor: 'p2', lastEntryId: 20 },
        p2: { status: 500, err: 'page2 boom', lastEntryId: 20 },
      },
      4: {
        init: { entries: [assistantText('5', 'final-4')], nextCursor: 'c1', lastEntryId: 5 },
        c1: { entries: [toolCall('3'), toolResult('4')], nextCursor: 'c2', lastEntryId: 5 },
        c2: { entries: [toolCall('1'), toolResult('2')], nextCursor: 'c3', lastEntryId: 5 },
      },
      5: {
        init: { entries: [assistantText('20', 'tail-5')], nextCursor: 'p1', lastEntryId: 20 },
        p1: { entries: [toolResult('19')], nextCursor: 'p2', lastEntryId: 20 },
        p2: { status: 500, err: 'conv5 page2 boom', lastEntryId: 20 },
      },
    }

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: (path) => {
        if (path.endsWith('/artifacts')) return jsonOk([])
        const m = /^\/api\/conversations\/(\d+)/.exec(path)
        if (!m) return undefined
        const id = Number(m[1])
        const cursor = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '').get('cursor')
        cursorsByConv[id]?.push(cursor)
        const spec = pages[id]?.[cursor ?? 'init']
        if (!spec) return undefined
        if (spec.status) return jsonOk({ error: { message: spec.err } }, spec.status)
        return detailJson(id, spec.entries ?? [], spec.nextCursor ?? null, { lastEntryId: spec.lastEntryId })
      },
    })

    try {
      h.pushSnapshot([
        makeConv({ id: 1, lastEntryId: 5 }),
        makeConv({ id: 2, lastEntryId: 10 }),
        makeConv({ id: 3, lastEntryId: 20 }),
        makeConv({ id: 4, lastEntryId: 5 }),
        makeConv({ id: 5, lastEntryId: 20 }),
      ])

      // 1. Bounded 1-extra-page fallback merges [page1, page2] cleanly (no info notice)
      await h.waitFor((s) => s.sseConnected && s.conversationDetails[1] !== undefined)
      await act(async () => { await h.store().loadEarlierEntries(1) })
      assert.deepEqual(cursorsByConv[1], [null, 'c1', 'c2'])
      assert.deepEqual(h.store().conversationDetails[1]?.entries.map((e) => e.id), ['1', '2', '3', '4', '5'])
      assert.equal(h.store().notices.filter((n) => n.level === 'info').length, 0)

      // 2. Only tool/process steps + remaining nextCursor -> emit 1 info notice
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 4 }))
      await h.waitFor((s) => s.conversationDetails[4] !== undefined)
      await act(async () => { await h.store().loadEarlierEntries(4) })
      assert.deepEqual(cursorsByConv[4], [null, 'c1', 'c2'])
      assert.equal(h.store().conversationDetails[4]?.nextCursor, 'c3')
      assert.equal(
        h.store().notices.filter((n) => n.level === 'info' && n.target?.kind === 'conversation' &&
          n.target.conversationId === 4).length,
        1,
      )

      // 3. Search jump quiet pagination never emits info notice
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 },
        { highlightEntryId: '5' }))
      await h.waitFor((s) => s.conversationDetails[2]?.entries.some((e) => e.id === '5') === true)
      assert.deepEqual(cursorsByConv[2], [null, 'c1', 'c2', 'c3'])
      assert.equal(
        h.store().notices.filter((n) => n.level === 'info' && n.target?.kind === 'conversation' &&
          n.target.conversationId === 2).length,
        0,
      )

      // 4. Page2 failure preserves page1 progress, nextCursor, and sets history error
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 3 }))
      await h.waitFor((s) => s.conversationDetails[3] !== undefined)
      await act(async () => { await h.store().loadEarlierEntries(3) })
      assert.deepEqual(cursorsByConv[3], [null, 'p1', 'p2'])
      assert.deepEqual(h.store().conversationDetails[3]?.entries.map((e) => e.id), ['19', '20'])
      assert.equal(h.store().conversationDetails[3]?.nextCursor, 'p2')
      assert.ok(h.store().loadErrors['history:3'] !== undefined)

      // 5. HighlightedEntry watcher must not trigger re-entrant p2 fetch before loadErrors is set
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 5 },
        { highlightEntryId: '999' }))
      await h.waitFor((s) => s.loadErrors['history:5'] !== undefined)
      assert.deepEqual(cursorsByConv[5], [null, 'p1', 'p2'])
      assert.deepEqual(h.store().conversationDetails[5]?.entries.map((e) => e.id), ['19', '20'])
      assert.equal(h.store().conversationDetails[5]?.nextCursor, 'p2')
    } finally {
      await h.close()
    }
  })

  test('切回已缓存会话且 (stateChangeSeq, lastEntryId) 未变时跳过重复 listArtifacts，推进后恢复刷新', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    t.onTestFinished(() => page.restore())

    let artifacts1Calls = 0
    let currentSeq1 = 2
    let currentLastEntry1 = 5

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: (path) => {
        if (path === '/api/conversations/1/artifacts') {
          artifacts1Calls += 1
          return jsonOk([{ id: artifacts1Calls, title: `art-${artifacts1Calls}` }])
        }
        if (path.startsWith('/api/conversations/1?') || path === '/api/conversations/1') {
          return detailJson(1, [], null,
            { status: 'idle', stateChangeSeq: currentSeq1, lastEntryId: currentLastEntry1 })
        }
        if (path === '/api/conversations/2/artifacts') return jsonOk([])
        if (path.startsWith('/api/conversations/2?') || path === '/api/conversations/2') {
          return detailJson(2, [], null, { status: 'idle', stateChangeSeq: 1, lastEntryId: 1 })
        }
        return undefined
      },
    })

    try {
      const getStream1 = h.pushSnapshot([
        makeConv({ id: 1, status: 'idle', stateChangeSeq: 2, lastEntryId: 5 }),
        makeConv({ id: 2, status: 'idle', stateChangeSeq: 1, lastEntryId: 1 }),
      ])

      await h.waitFor((s) => s.sseConnected && s.conversationDetails[1] !== undefined &&
        s.conversationArtifacts[1] !== undefined)
      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 }))
      await h.waitFor((s) => s.conversationDetails[2] !== undefined)

      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 1 }))
      await h.waitFor((s) => s.primaryTarget.kind === 'conversation' && s.primaryTarget.conversationId === 1)
      await h.flush(60)
      assert.equal(artifacts1Calls, 1)

      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 2 }))
      await h.waitFor((s) => s.primaryTarget.kind === 'conversation' && s.primaryTarget.conversationId === 2)

      currentSeq1 = 3
      currentLastEntry1 = 6
      await act(async () => {
        getStream1().send(eventFrame(2,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'idle', stateChangeSeq: 3, lastEntryId: 6 }) }))
      })
      await h.waitFor((s) => s.conversations.find((c) => c.id === 1)?.stateChangeSeq === 3)

      await act(async () => h.store().openTarget({ kind: 'conversation', conversationId: 1 }))
      await h.waitFor(() => artifacts1Calls === 2)
      assert.equal(artifacts1Calls, 2)
    } finally {
      await h.close()
    }
  })

  test('conversation.upsert 在同水位或 blocked/working 态不重复请求 listArtifacts，列表未变时复用缓存数组引用', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    t.onTestFinished(() => page.restore())

    let artifacts1Calls = 0
    const fixedArtifact = {
      id: 'art-1',
      conversationId: 1,
      kind: 'registered',
      name: 'report.md',
      path: 'artifacts/1/report.md',
      mimeType: 'text/markdown',
      size: 128,
      createdAt: 1000,
    }

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: (path) => {
        if (path === '/api/conversations/1/artifacts') {
          artifacts1Calls += 1
          return jsonOk([{ ...fixedArtifact }])
        }
        if (path.startsWith('/api/conversations/1?') || path === '/api/conversations/1') {
          return detailJson(1, [], null, { status: 'idle', stateChangeSeq: 2, lastEntryId: 5 })
        }
        return undefined
      },
    })

    try {
      const getStream = h.pushSnapshot([makeConv({ id: 1, status: 'idle', stateChangeSeq: 2, lastEntryId: 5 })])
      await h.waitFor((s) => s.sseConnected && s.conversationDetails[1] !== undefined &&
        s.conversationArtifacts[1] !== undefined)
      assert.equal(artifacts1Calls, 1)
      const initialListRef = h.store().conversationArtifacts[1]
      assert.ok(initialListRef !== undefined)

      // 1-2. Same watermark & blocked/working active states must not refetch artifacts
      await act(async () => {
        getStream().send(eventFrame(2,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'idle', stateChangeSeq: 2, lastEntryId: 5 }) }))
      })
      await h.flush(40)
      assert.equal(artifacts1Calls, 1)

      await act(async () => {
        getStream().send(eventFrame(3,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'blocked', pendingAskCount: 1, stateChangeSeq: 3,
              lastEntryId: 5 }) }))
        getStream().send(eventFrame(4,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'working', stateChangeSeq: 4, lastEntryId: 5 }) }))
      })
      await h.flush(40)
      assert.equal(artifacts1Calls, 1)

      // 3-4. Advancing watermark refetches once, preserves array ref when unchanged, and updates watermark
      await act(async () => {
        getStream().send(eventFrame(5,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'idle', stateChangeSeq: 5, lastEntryId: 6 }) }))
      })
      await h.waitFor(() => artifacts1Calls === 2)
      await h.flush(40)
      assert.equal(h.store().conversationArtifacts[1] === initialListRef, true)

      await act(async () => {
        getStream().send(eventFrame(6,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'idle', stateChangeSeq: 5, lastEntryId: 6 }) }))
      })
      await h.flush(40)
      assert.equal(artifacts1Calls, 2)
    } finally {
      await h.close()
    }
  })

  test('在途 listArtifacts 跨越回合结算时通过 dirty 标记补刷，不漏掉新落盘产物', async (t) => {
    const page = setVisibilityAndFocus({ hidden: false, focused: true })
    t.onTestFinished(() => page.restore())

    let artifacts1Calls = 0
    let gateNextArtifacts = false
    let releaseGatedArtifacts: (() => void) | undefined
    let serverArtifacts: Array<Record<string, unknown>> = []

    const h = await mountProvider({
      hash: '#/c/1',
      onGet: async (path) => {
        if (path === '/api/conversations/1/artifacts') {
          artifacts1Calls += 1
          if (gateNextArtifacts) {
            gateNextArtifacts = false
            await new Promise<void>((resolve) => { releaseGatedArtifacts = resolve })
          }
          return jsonOk(serverArtifacts)
        }
        if (path.startsWith('/api/conversations/1?') || path === '/api/conversations/1') {
          return detailJson(1, [], null, { status: 'idle', stateChangeSeq: 1, lastEntryId: 1 })
        }
        return undefined
      },
    })

    try {
      const getStream1 = h.pushSnapshot([makeConv({ id: 1, status: 'idle', stateChangeSeq: 1, lastEntryId: 1 })],
        'boot-1')
      await h.waitFor((s) => s.sseConnected && s.conversationDetails[1] !== undefined &&
        s.conversationArtifacts[1] !== undefined)
      const baselineCalls = artifacts1Calls

      gateNextArtifacts = true
      const getStream2 = h.pushSnapshot([makeConv({ id: 1, status: 'working', stateChangeSeq: 2, lastEntryId: 1 })],
        'boot-2')
      getStream1().send(
        'event: notification\ndata: {"seq":99,"event":{"type":"notification","level":"info","title":"gap"}}\n\n')
      await h.waitFor(() => h.store().kernelBootId === 'boot-2' && artifacts1Calls === baselineCalls + 1)

      serverArtifacts = [{
        id: 'new-art-1',
        conversationId: 1,
        kind: 'registered',
        name: 'summary.md',
        path: 'artifacts/1/summary.md',
        mimeType: 'text/markdown',
        size: 64,
        createdAt: 2000,
      }]
      await act(async () => {
        getStream2().send(eventFrame(2,
          { type: 'conversation.upsert',
            conversation: makeConv({ id: 1, status: 'idle', stateChangeSeq: 3, lastEntryId: 2 }) }))
      })
      await h.flush(30)
      assert.equal(artifacts1Calls, baselineCalls + 1)

      releaseGatedArtifacts?.()
      await h.waitFor((s) => (s.conversationArtifacts[1]?.length ?? 0) === 1)
      assert.equal(artifacts1Calls, baselineCalls + 2)
      assert.equal(h.store().conversationArtifacts[1]?.[0]?.id, 'new-art-1')
    } finally {
      releaseGatedArtifacts?.()
      await h.close()
    }
  })
})
