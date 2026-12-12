/**
 * Client-side regressions for SSE short-disconnect resume (?afterSeq+?bootId /
 * the resumed control frame), SWR snapshot reconciliation, config-only plugin
 * updates, sessionDoc re-enable recovery, and auth epoch isolation.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import {
  actClick,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeSnapshotFrame } from './helpers/fixtures.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import {
  isConfigOnlyPluginChange,
  patchSseClientTimings,
  resetSseClientTimings,
} from '../src/lib/live-state.js'
import {
  getCachedClientComponent,
  getPluginClientCacheRevision,
  loadPluginClientModule,
  PluginClientError,
  resetPluginClientCache,
  seedPluginClientModule,
} from '../src/lib/plugin-client.js'
import {
  getSessionDocState,
  patchSessionDocTimings,
  resetSessionDocSubscriptions,
  sessionDocTimings,
  subscribeSessionDoc,
} from '../src/lib/session-docs.js'
import { artifactsApi, conversationsApi, coreRpc, setStoredToken } from '../src/lib/api.js'
import {
  controlledEventStream,
  hangingEventStream,
  type ControlledEventStream,
} from './helpers/sse-stream.js'
import type { HelmxSnapshot } from '@helmx/protocol/browser'
import type { HelmxStoreValue } from '../src/lib/types.js'

const e = React.createElement

describe('sse-resume', () => {
  beforeAll(() => {
    patchSseClientTimings({
      idleTimeoutMs: 150,
      reconnectBaseMs: 8,
      reconnectCapMs: 30,
      reconnectJitterMs: 0,
    })
  })

  afterAll(() => {
    resetSseClientTimings()
  })

  const conv = (id: number, title: string, extra?: Record<string, unknown>) => ({
    ...makeConversation(id, {
      title,
      cwd: '/tmp',
      model: 'm',
      completionSeq: 0,
      createdAt: 1,
      updatedAt: 1,
    }),
    ...extra,
  })

  const snapFrame = (overrides: Record<string, unknown> = {}): string =>
    makeSnapshotFrame({ bootId: 'b1', seq: 1, ...(overrides as Partial<HelmxSnapshot>) })
  const resumedFrame = (payload: object): string =>
    `event: resumed\ndata: ${JSON.stringify(payload)}\n\n`
  const eventFrame = (seq: number, event: { type: string } & Record<string, unknown>): string =>
    `event: ${event.type}\ndata: ${JSON.stringify({ seq, event })}\n\n`
  const gapFrame = (): string =>
    eventFrame(99, { type: 'notification', level: 'info', title: 'gap' })
  const pluginSummary = (id: string, extra?: Record<string, unknown>) => ({
    ...makePlugin({ id, name: id }),
    ...extra,
  })
  const docErr = (message: string, status = 404): Response =>
    jsonOk({ error: { message } }, status)

  type StreamFactory = (url: string, signal: AbortSignal | null) => ControlledEventStream

  interface Observed {
    authenticated: boolean
    sseConnected: boolean
    connectionError: string | null
    conversations: number
  }

  interface QueuedStream {
    readonly stream: ControlledEventStream | undefined
    readonly url: string
    connected: () => Promise<{ url: string; stream: ControlledEventStream }>
  }

  interface Harness {
    observed: Observed
    host: HTMLElement
    eventsUrls: string[]
    fetchedUrls: string[]
    nextEvents: (factory: StreamFactory) => void
    queueStream: () => QueuedStream
    openSnapshot: (overrides?: Record<string, unknown>) => Promise<ControlledEventStream>
    store: () => HelmxStoreValue
    waitFor: (predicate: (observed: Observed) => boolean, ms?: number) => Promise<void>
    close: () => Promise<void>
  }

  async function mountProvider(options?: {
    hash?: string
    token?: string | null
    children?: React.ReactNode
    onFetch?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
  }): Promise<Harness> {
    if (options?.token !== undefined) {
      if (options.token === null) localStorage.removeItem('helmx:token')
      else localStorage.setItem('helmx:token', options.token)
    } else {
      localStorage.setItem('helmx:token', 't1')
    }
    window.history.replaceState(null, '', options?.hash ?? '#/')
    const [{ HelmxStoreProvider }, { useHelmxStore }] = await Promise.all([
      import('../src/lib/HelmxStoreProvider.js'),
      import('../src/lib/store-context.js'),
    ])
    const observed: Observed = {
      authenticated: false,
      sseConnected: false,
      connectionError: null,
      conversations: 0,
    }
    const eventsUrls: string[] = []
    const fetchedUrls: string[] = []
    const factories: StreamFactory[] = []
    const waiting: Array<{
      url: string
      signal: AbortSignal | null
      resolve: (r: ControlledEventStream) => void
    }> = []
    const takeStream = (url: string, signal: AbortSignal | null): Promise<ControlledEventStream> => {
      const factory = factories.shift()
      if (factory !== undefined) return Promise.resolve(factory(url, signal))
      return new Promise((resolve) => waiting.push({ url, signal, resolve }))
    }
    const nextEvents = (factory: StreamFactory): void => {
      const pending = waiting.shift()
      if (pending !== undefined) {
        pending.resolve(factory(pending.url, pending.signal))
        return
      }
      factories.push(factory)
    }

    const restoreFetch = stubFetch(async (input, init) => {
      const path = String(input)
      fetchedUrls.push(path)
      if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (path === '/api/events' || path.startsWith('/api/events?')) {
        eventsUrls.push(path)
        const { stream } = await takeStream(path, init?.signal ?? null)
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      const custom = await options?.onFetch?.(path, init)
      if (custom !== undefined) return custom
      return jsonOk([])
    })

    let storeRef: HelmxStoreValue | undefined
    const Probe = (): React.ReactNode => {
      const store = useHelmxStore()
      storeRef = store
      observed.authenticated = store.authenticated
      observed.sseConnected = store.sseConnected
      observed.connectionError = store.connectionError
      observed.conversations = store.conversations.length
      return null
    }

    const mounted: MountedDomRoot = await mountDomRoot(
      e(HelmxStoreProvider, null, e(Probe), options?.children ?? null),
    )

    const waitFor = async (
      predicate: (o: Observed) => boolean,
      ms = 15_000,
    ): Promise<void> => {
      const deadline = Date.now() + ms
      while (!predicate(observed)) {
        if (Date.now() > deadline) {
          throw new Error(
            `waitFor timeout: ${JSON.stringify(observed)} urls=${JSON.stringify(eventsUrls)}`,
          )
        }
        await flushMacrotask(4)
      }
    }

    const queueStream = (): QueuedStream => {
      let url = ''
      let stream: ControlledEventStream | undefined
      nextEvents((u, sig) => {
        url = u
        stream = controlledEventStream(sig)
        return stream
      })
      return {
        get stream() {
          return stream
        },
        get url() {
          return url
        },
        connected: async () => {
          await waitFor(() => stream !== undefined)
          return { url, stream: stream! }
        },
      }
    }

    const openSnapshot = async (
      overrides: Record<string, unknown> = {},
    ): Promise<ControlledEventStream> => {
      let handle: ControlledEventStream | undefined
      nextEvents((_u, sig) => {
        handle = controlledEventStream(sig)
        handle.send(snapFrame(overrides))
        return handle
      })
      await waitFor((o) => o.sseConnected === true)
      assert.ok(handle !== undefined, 'snapshot connection must be established')
      return handle
    }

    return {
      observed,
      host: mounted.host,
      eventsUrls,
      fetchedUrls,
      nextEvents,
      queueStream,
      openSnapshot,
      store: () => {
        assert.ok(storeRef !== undefined, 'the Probe has not rendered yet')
        return storeRef
      },
      waitFor,
      close: async () => {
        mounted.unmount()
        restoreFetch()
        localStorage.removeItem('helmx:token')
        clearWindowUiStateStorage()
        window.history.replaceState(null, '', '#/')
        resetPluginClientCache()
      },
    }
  }

  async function withSseHarness<T>(
    options: Parameters<typeof mountProvider>[0],
    fn: (h: Harness) => Promise<T>,
  ): Promise<T> {
    const h = await mountProvider(options)
    try {
      return await fn(h)
    } finally {
      await h.close()
    }
  }

  test('disconnect resume: dual-credential handshake, replay applied frame by frame, live only after reaching headSeq, no detail GETs', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ bootId: 'b1', seq: 3 })
      assert.equal(h.eventsUrls[0], '/api/events')

      const next = h.queueStream()
      first.end()
      await h.waitFor((o) => o.sseConnected === false)
      const { url: secondUrl, stream: second } = await next.connected()
      assert.equal(
        secondUrl,
        '/api/events?afterSeq=3&bootId=b1',
        'the reconnect must carry both afterSeq+bootId credentials',
      )

      second.send(resumedFrame({ bootId: 'b1', seq: 3, headSeq: 8 }))
      for (const [seq, title] of [[4, '补发四'], [5, '补发五'], [6, '补发六']] as const) {
        second.send(eventFrame(seq, { type: 'conversation.upsert', conversation: conv(seq, title) }))
      }
      await h.waitFor((o) => o.conversations === 3)
      assert.equal(h.observed.sseConnected, false, 'no live claim before the replay reaches headSeq')

      second.send(eventFrame(7, { type: 'conversation.upsert', conversation: conv(7, '补发七') }))
      second.send(eventFrame(8, { type: 'conversation.upsert', conversation: conv(8, '补发八') }))
      await h.waitFor((o) => o.sseConnected === true)
      assert.equal(h.observed.conversations, 5)

      second.send(eventFrame(9, { type: 'conversation.upsert', conversation: conv(9, '实时九') }))
      await h.waitFor((o) => o.conversations === 6)

      assert.ok(
        !h.fetchedUrls.some((url) => url.includes('/api/conversations/')),
        `resume must not refetch details, actual GETs: ${JSON.stringify(h.fetchedUrls)}`,
      )
      second.end()
      await flushMacrotask(30)
    })
  })

  test('handshake mismatch: the server resumed frame differs from local credentials; credentials invalidated, next connection forced full', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ bootId: 'b1', seq: 2 })
      const q2 = h.queueStream()
      const q3 = h.queueStream()
      first.end()

      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(secondUrl, '/api/events?afterSeq=2&bootId=b1')
      second.send(resumedFrame({ bootId: 'b2', seq: 2, headSeq: 1 }))

      const { url: thirdUrl, stream: third } = await q3.connected()
      assert.equal(
        thirdUrl,
        '/api/events',
        'credentials invalidated after the handshake failure: the third connection must go full with no query params',
      )
      third.send(snapFrame({ bootId: 'b2', seq: 5, conversations: [conv(1, '全量')] }))
      await h.waitFor((o) => o.sseConnected === true && o.conversations === 1)
    })
  })

  test('snapshot apply failure: credentials invalidated, next connection forced full (never repeatedly carrying a corrupt watermark)', async () => {
    await withSseHarness(undefined, async (h) => {
      h.nextEvents((_u, sig) => {
        const c = controlledEventStream(sig)
        c.send(snapFrame({ bootId: 'b1', seq: 4, conversations: 'corrupted' }))
        return c
      })
      const q2 = h.queueStream()
      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(secondUrl, '/api/events', 'no resume credentials carried after the snapshot failure')
      second.send(snapFrame({ bootId: 'b1', seq: 4, conversations: [conv(2, '恢复')] }))
      await h.waitFor((o) => o.sseConnected === true && o.conversations === 1)
    })
  })

  test('logout/re-auth clears resume credentials: a new identity must not reuse the old authorization watermark', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ bootId: 'b1', seq: 1 })
      first.send(eventFrame(2, { type: 'notification', level: 'info', title: '推进' }))
      await flushMacrotask(50)

      const q2 = h.queueStream()
      window.dispatchEvent(new Event('helmx:unauthorized'))
      await h.waitFor((o) => o.authenticated === false)
      await act(async () => {
        h.store().onAuthenticated('t2')
      })
      await h.waitFor((o) => o.authenticated === true)
      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(
        secondUrl,
        '/api/events',
        'after switching identity it must go full with no query params (old authorization watermark cleared)',
      )
      second.send(snapFrame({ bootId: 'b1', seq: 2 }))
      await h.waitFor((o) => o.sseConnected === true)
    })
  })

  test('plugin.changed enabled-state hot reload invalidates the client module cache (both the live and resume-replay paths)', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ plugins: [pluginSummary('test:p')] })
      const revision0 = getPluginClientCacheRevision('test:p')

      first.send(eventFrame(2, { type: 'plugin.changed', plugin: pluginSummary('test:p'), ui: [] }))
      await h.waitFor(() => getPluginClientCacheRevision('test:p') !== revision0)
      const revision1 = getPluginClientCacheRevision('test:p')
      assert.notEqual(revision1, revision0)

      const q2 = h.queueStream()
      first.end()
      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(secondUrl, '/api/events?afterSeq=2&bootId=b1')
      second.send(resumedFrame({ bootId: 'b1', seq: 2, headSeq: 3 }))
      second.send(eventFrame(3, { type: 'plugin.changed', plugin: pluginSummary('test:p'), ui: [] }))
      await h.waitFor(() => getPluginClientCacheRevision('test:p') !== revision1)
      await h.waitFor((o) => o.sseConnected === true, 3000)
      second.end()
      await flushMacrotask(30)
    })
  })

  test('profile.changed triggers a profile catalog refresh: CLI-created roles appear in the sidebar/center without a manual reload', async () => {
    const profileLists = [
      [{ id: 'assistant', name: 'person assist' }],
      [
        { id: 'assistant', name: 'person assist' },
        { id: 'researcher', name: 'Researcher', tags: ['team-a'] },
      ],
    ]
    let profileFetches = 0
    await withSseHarness(
      {
        onFetch: (path) =>
          path === '/api/profiles'
            ? jsonOk(profileLists[Math.min(profileFetches++, profileLists.length - 1)])
            : undefined,
      },
      async (h) => {
        const conn = await h.openSnapshot()
        await h.waitFor(() => h.fetchedUrls.filter((u) => u === '/api/profiles').length >= 1)
        assert.ok(!h.store().profiles.some((p) => p.id === 'researcher'), 'the new role is absent before the event')

        conn.send(
          eventFrame(2, {
            type: 'profile.changed',
            profile: { id: 'researcher', name: 'Researcher', tags: ['team-a'] },
          }),
        )
        await h.waitFor(() => h.fetchedUrls.filter((u) => u === '/api/profiles').length >= 2)
        await h.waitFor(() => h.store().profiles.some((p) => p.id === 'researcher'))
        const fetched = h.store().profiles.find((p) => p.id === 'researcher')
        assert.equal(fetched?.name, 'Researcher')
        assert.deepEqual(fetched?.tags, ['team-a'])

        profileLists.push([{ id: 'assistant', name: 'person assist' }])
        conn.send(
          eventFrame(3, {
            type: 'profile.changed',
            profile: { id: 'researcher', name: 'Researcher' },
            removed: true,
          }),
        )
        await h.waitFor(() => !h.store().profiles.some((p) => p.id === 'researcher'))
        conn.end()
        await flushMacrotask(30)
      },
    )
  })

  const protocolFailureScenarios: Array<{ name: string; poison: (h: Harness) => Promise<void> }> = [
    {
      name: 'invalid JSON delta frame',
      async poison(h) {
        const first = await h.openSnapshot({ seq: 2 })
        first.send('event: notification\ndata: {"seq":3,"broken\n\n')
      },
    },
    {
      name: 'null-payload snapshot first frame',
      async poison(h) {
        h.nextEvents((_u, sig) => {
          const c = controlledEventStream(sig)
          c.send('event: snapshot\ndata: null\n\n')
          return c
        })
        await h.waitFor(() => h.eventsUrls.length >= 2)
      },
    },
    {
      name: 'null-payload resumed control frame',
      async poison(h) {
        const first = await h.openSnapshot({ seq: 2 })
        const q2 = h.queueStream()
        first.end()
        const { url, stream } = await q2.connected()
        assert.equal(url, '/api/events?afterSeq=2&bootId=b1')
        stream.send('event: resumed\ndata: null\n\n')
      },
    },
    {
      name: 'delta frame missing the event field',
      async poison(h) {
        const first = await h.openSnapshot({ seq: 2 })
        first.send(`event: notification\ndata: ${JSON.stringify({ seq: 3 })}\n\n`)
      },
    },
    {
      name: 'frame sequence gap (missing frames must not be silently skipped)',
      async poison(h) {
        const first = await h.openSnapshot({ seq: 2 })
        first.send(eventFrame(4, { type: 'notification', level: 'info', title: '跳过 3' }))
      },
    },
  ]

  test.each(protocolFailureScenarios)(
    'protocol-boundary failure invalidates credentials for the next full sync: $name',
    async ({ poison }) => {
      await withSseHarness(undefined, async (h) => {
        await poison(h)
        await h.waitFor((o) => o.sseConnected === false)
        const q = h.queueStream()
        const { url, stream } = await q.connected()
        assert.equal(
          url,
          '/api/events',
          'credentials invalidated after the protocol failure: must go full with no query params',
        )
        stream.send(snapFrame({ seq: 2, conversations: [conv(1, '恢复')] }))
        await h.waitFor((o) => o.sseConnected === true && o.conversations === 1)
      })
    },
  )

  test('瞬态 conversation.live 不消耗 seq/afterSeq，resumed.conversationLives 对账实时视图', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ seq: 5, conversations: [conv(1, '流式会话', { status: 'working' })] })
      first.send(
        `event: conversation.live\ndata: ${JSON.stringify({
          live: { conversationId: 1, text: '瞬态流式', tools: [], updatedAt: 100 },
        })}\n\n`,
      )
      await h.waitFor(() => h.store().conversationLives[1]?.text === '瞬态流式')

      first.send(
        eventFrame(6, {
          type: 'conversation.upsert',
          conversation: conv(1, '流式会话', { status: 'working', stateChangeSeq: 2 }),
        }),
      )
      await h.waitFor(() => h.store().conversations[0]?.stateChangeSeq === 2)

      const q2 = h.queueStream()
      first.end()
      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(secondUrl, '/api/events?afterSeq=6&bootId=b1', '瞬态 live 不消耗 durable seq 水位')

      second.send(
        resumedFrame({
          bootId: 'b1',
          seq: 6,
          headSeq: 6,
          conversationLives: [{ conversationId: 1, text: '断线重连后最新', tools: [], updatedAt: 200 }],
        }),
      )
      await h.waitFor(
        () => h.store().sseConnected === true && h.store().conversationLives[1]?.text === '断线重连后最新',
      )
      second.end()
      await flushMacrotask(30)
    })
  })

  test('snapshot 重连增量对账插件缓存与 loadErrors：保留未变更插件模块和样式，仅清变更/停用插件错误', async () => {
    const KeepPanel = () => null
    const ChangePanel = () => null
    seedPluginClientModule('keep:p', 'index.tsx', { Panel: KeepPanel, __helmxClientCss: '.keep{}' }, 'hash-keep')
    seedPluginClientModule('chg:p', 'index.tsx', { Panel: ChangePanel, __helmxClientCss: '.old{}' }, 'hash-old')
    const keepRev0 = getPluginClientCacheRevision('keep:p')
    const chgRev0 = getPluginClientCacheRevision('chg:p')

    await withSseHarness(
      { onFetch: (path) => (path.includes('/docs/info') ? docErr('doc error') : undefined) },
      async (h) => {
        const first = await h.openSnapshot({
          plugins: [
            pluginSummary('keep:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
            pluginSummary('chg:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-old' } }),
          ],
        })
        await act(async () => {
          await h.store().ensurePluginDoc('keep:p', 'info')
          await h.store().ensurePluginDoc('chg:p', 'info')
        })
        assert.ok(h.store().loadErrors['doc:keep:p/info'] !== undefined)
        assert.ok(h.store().loadErrors['doc:chg:p/info'] !== undefined)

        const q2 = h.queueStream()
        first.send(gapFrame())
        const { stream: second } = await q2.connected()
        second.send(
          snapFrame({
            bootId: 'b2',
            plugins: [
              pluginSummary('keep:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
              pluginSummary('chg:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-new' } }),
            ],
          }),
        )
        await h.waitFor((o) => o.sseConnected === true && h.store().kernelBootId === 'b2')

        assert.equal(getCachedClientComponent('keep:p', 'index.tsx', 'Panel', 'hash-keep'), KeepPanel, '未变更插件缓存必须保留')
        assert.ok(document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]') !== null, '未变更插件样式必须保留')
        assert.equal(getPluginClientCacheRevision('keep:p'), keepRev0, '未变更插件 revision 不变')
        assert.ok(h.store().loadErrors['doc:keep:p/info'] !== undefined, '未变更插件的既有错误不得被清空')

        assert.equal(getCachedClientComponent('chg:p', 'index.tsx', 'Panel'), undefined, 'hash 变更插件缓存必须逐出')
        assert.ok(document.querySelector('style[data-helmx-plugin-css="chg:p::index.tsx"]') === null, 'hash 变更插件样式必须逐出')
        assert.notEqual(getPluginClientCacheRevision('chg:p'), chgRev0, 'hash 变更插件 revision 必须递增')
        assert.equal(h.store().loadErrors['doc:chg:p/info'], undefined, 'hash 变更插件的旧 doc 错误必须被清理')
        second.end()
        await flushMacrotask(30)
      },
    )
  })

  test('snapshot 重连 SWR 保活：未变更可见会话跳过详情/产物 GET；变更会话后台静默刷新不清空时间线', async () => {
    let detailCalls = 0
    let artifactCalls = 0
    let failNextDetail = false
    let serverLastEntryId = 10
    let serverStateChangeSeq = 2
    const makeDetail = () => ({
      ...conv(1, 'SWR 会话', { stateChangeSeq: serverStateChangeSeq, lastEntryId: serverLastEntryId }),
      entries: [
        { id: '1', kind: 'helmx.input', data: { text: 'hello' } },
        ...(serverLastEntryId > 10 ? [{ id: String(serverLastEntryId), kind: 'pi.assistant' }] : []),
      ],
    })

    await withSseHarness(
      {
        hash: '#/c/1',
        onFetch: (path) => {
          if (/^\/api\/conversations\/1(\?.*)?$/.test(path)) {
            detailCalls++
            return failNextDetail ? docErr('transient 500', 500) : jsonOk(makeDetail())
          }
          if (path === '/api/conversations/1/artifacts') {
            artifactCalls++
            return jsonOk([
              { id: 'art-1', conversationId: 1, name: 'a.txt', mimeType: 'text/plain', size: 1, createdAt: 1 },
            ])
          }
          return undefined
        },
      },
      async (h) => {
        const snapConv = () =>
          conv(1, 'SWR 会话', { stateChangeSeq: serverStateChangeSeq, lastEntryId: serverLastEntryId })
        const first = await h.openSnapshot({ conversations: [snapConv()] })
        await h.waitFor(
          () =>
            h.store().sseConnected === true &&
            h.store().conversationDetails[1]?.entries.length === 1 &&
            (h.store().conversationArtifacts[1]?.length ?? 0) === 1,
        )
        assert.equal(detailCalls, 1)
        assert.equal(artifactCalls, 1)

        const reconnectSnapshot = async (prev: ControlledEventStream, bootId: string) => {
          const q = h.queueStream()
          prev.send(gapFrame())
          const { stream } = await q.connected()
          stream.send(snapFrame({ bootId, conversations: [snapConv()] }))
          return stream
        }

        const second = await reconnectSnapshot(first, 'b2')
        await h.waitFor(() => h.store().sseConnected === true && h.store().kernelBootId === 'b2')
        await flushMacrotask(40)
        assert.equal(detailCalls, 1, '未变更可见会话重连 snapshot 必须跳过重复 detail GET')
        assert.equal(artifactCalls, 1, '未变更可见会话重连 snapshot 必须跳过重复 artifacts GET')
        assert.equal(h.store().conversationDetails[1]?.entries.length, 1)
        assert.equal(h.store().conversationArtifacts[1]?.length, 1)

        serverStateChangeSeq = 3
        serverLastEntryId = 11
        failNextDetail = true
        const third = await reconnectSnapshot(second, 'b3')
        await h.waitFor(
          () => h.store().sseConnected === true && h.store().kernelBootId === 'b3' && detailCalls === 2,
        )
        await flushMacrotask(40)
        assert.equal(h.store().conversationDetails[1]?.entries.length, 1, 'SWR 静默刷新失败不得清空原有时间线')
        assert.equal(h.store().loadErrors['conversation:1'], undefined, 'silent 后台刷新失败不得触发 error 遮罩')

        failNextDetail = false
        const fourth = await reconnectSnapshot(third, 'b4')
        await h.waitFor(() => h.store().conversationDetails[1]?.entries.length === 2)
        assert.equal(detailCalls, 3)
        assert.equal(h.store().conversationDetails[1]?.entries[1]?.id, '11')
        fourth.end()
        await flushMacrotask(30)
      },
    )
  })

  test('isConfigOnlyPluginChange distinguishes publicConfig-only updates from status, hash, UI, and metadata changes', () => {
    const basePlugin = pluginSummary('cfg:unit', {
      status: 'active' as const,
      clientHashes: { 'index.tsx': 'h1' },
      publicConfig: { slidingWindowMs: 1_500, nested: { a: 1, b: true } },
    })
    const baseUi = [
      {
        pluginId: 'cfg:unit',
        surface: 'plugin.slot' as const,
        spec: { id: 'badge', target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Badge' } },
      },
    ]
    const plain = pluginSummary('cfg:unit')
    const cases: Array<[typeof basePlugin | undefined, typeof baseUi, typeof basePlugin, typeof baseUi, boolean]> = [
      [undefined, [], basePlugin, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, publicConfig: { slidingWindowMs: 2_500, nested: { a: 1, b: true } } },
        baseUi, true],
      [{ ...plain, clientHashes: { 'index.tsx': 'h1' } }, baseUi,
        { ...basePlugin, publicConfig: { slidingWindowMs: 1_500 } }, baseUi, true],
      [basePlugin, baseUi, { ...plain, status: 'active', clientHashes: { 'index.tsx': 'h1' } }, baseUi, true],
      [{ ...plain, publicConfig: { slidingWindowMs: 1_500 } }, [],
        { ...plain, publicConfig: { slidingWindowMs: 2_500 } }, [], true],
      [basePlugin, baseUi, { ...basePlugin, publicConfig: { nested: { b: true, a: 1 }, slidingWindowMs: 1_500 } },
        baseUi, false],
      [plain, [], plain, [], false],
      [basePlugin, baseUi,
        { ...basePlugin, enabled: false, status: 'disabled', publicConfig: { slidingWindowMs: 2_500 } }, [], false],
      [basePlugin, baseUi, { ...basePlugin, status: 'failed', publicConfig: { slidingWindowMs: 2_500 } }, baseUi,
        false],
      [{ ...basePlugin, enabled: false, status: 'disabled' }, [],
        { ...basePlugin, publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [basePlugin, baseUi,
        { ...basePlugin, clientHashes: { 'index.tsx': 'h2' },
          publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, version: '1.0.1', publicConfig: { slidingWindowMs: 2_500 } }, baseUi,
        false],
      [
        basePlugin,
        baseUi,
        { ...basePlugin, publicConfig: { slidingWindowMs: 2_500 } },
        [{ pluginId: 'cfg:unit', surface: 'plugin.slot' as const,
          spec: { id: 'badge2', target: 'builtin:composer/status',
            client: { module: 'index.tsx', export: 'Badge' } } }],
        false,
      ],
    ]
    for (const [prev, prevUi, next, nextUi, expected] of cases) {
      assert.equal(isConfigOnlyPluginChange(prev, prevUi, next, nextUi), expected)
    }
  })

  test('plugin.changed config-only update preserves client module, CSS, pluginDocs, and mounted React component state (live & resume-replay)', async () => {
    const { PluginSlot, usePluginConfig, usePluginDoc } = await import('@helmx/plugin-client')

    let mountCount = 0
    function ConfigPanel(): React.ReactNode {
      const [mountId] = React.useState(() => ++mountCount)
      const [clicks, setClicks] = React.useState(0)
      const cfg = usePluginConfig<{ mode?: string; limit?: number }>()
      const statusDoc = usePluginDoc<{ ready?: boolean }>('status')
      return e(
        'div',
        { className: 'cfg-live-panel' },
        e(
          'span',
          { 'data-testid': 'cfg-state' },
          `mount=${mountId};clicks=${clicks};mode=${cfg.mode ?? 'unset'};limit=${cfg.limit ?? 0};doc=${statusDoc?.ready === true ? 'ready' : 'loading'}`,
        ),
        e('button', { type: 'button', onClick: () => setClicks((n) => n + 1) }, 'inc'),
      )
    }

    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    seedPluginClientModule(
      'cfg:p',
      'index.tsx',
      { Panel: ConfigPanel, __helmxClientCss: '.cfg-live-panel { color: rgb(1, 2, 3); }' },
      'hash-1',
    )
    const revision0 = getPluginClientCacheRevision('cfg:p')
    const styleNode0 = document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]')
    assert.ok(styleNode0 !== null, 'initial plugin style node must be mounted')

    const uiContrib = {
      pluginId: 'cfg:p',
      surface: 'plugin.slot' as const,
      spec: { id: 'panel', target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Panel' } },
    }
    const activeSummary = (publicConfig: Record<string, unknown>, hash = 'hash-1') =>
      pluginSummary('cfg:p', { status: 'active' as const, clientHashes: { 'index.tsx': hash }, publicConfig })
    const v2ModuleCode =
      'export const __helmxClientCss = ".cfg-live-panel { color: rgb(4, 5, 6); }";\n' +
      'export function Panel() { return globalThis.__helmx_shared_react.createElement("div", { className: "cfg-live-panel" }, "reloaded-v2"); }\n'

    try {
      await withSseHarness(
        {
          children: e(PluginSlot, { ownerPluginId: 'builtin:composer', name: 'status' }),
          onFetch: (path) => {
            if (!path.startsWith('/api/plugins/cfg%3Ap/client.mjs')) return undefined
            return path.includes('hash=hash-2')
              ? new Response(v2ModuleCode, { status: 200, headers: { 'x-helmx-client-hash': 'hash-2' } })
              : new Response('unexpected fetch for hash-1', { status: 500 })
          },
        },
        async (h) => {
          let urlSeq = 0
          URL.createObjectURL = (() => {
            const b64 = Buffer.from(v2ModuleCode).toString('base64')
            return `data:text/javascript;base64,${b64}#cfg-v2-${++urlSeq}`
          }) as typeof URL.createObjectURL
          URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

          const cfgText = () => h.host.querySelector('[data-testid="cfg-state"]')?.textContent
          const countUrls = (prefix: string) => h.fetchedUrls.filter((u) => u.startsWith(prefix)).length

          const first = await h.openSnapshot({
            plugins: [activeSummary({ mode: 'initial', limit: 1 })],
            ui: [uiContrib],
            pluginDocs: [{ pluginId: 'cfg:p', name: 'status', value: { ready: true } }],
          })
          await h.waitFor(() => cfgText() === 'mount=1;clicks=0;mode=initial;limit=1;doc=ready')

          await actClick(h.host.querySelector('button'))
          assert.equal(cfgText(), 'mount=1;clicks=1;mode=initial;limit=1;doc=ready')
          const profileFetchesBeforeCfg = h.fetchedUrls.filter((u) => u === '/api/profiles').length
          assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs'), 0)

          first.send(
            eventFrame(2, {
              type: 'plugin.changed',
              plugin: activeSummary({ mode: 'turbo', limit: 42 }),
              ui: [uiContrib],
            }),
          )
          await h.waitFor(() => cfgText() === 'mount=1;clicks=1;mode=turbo;limit=42;doc=ready')
          assert.equal(mountCount, 1, 'config-only update must not remount mounted React component')
          assert.equal(getPluginClientCacheRevision('cfg:p'), revision0,
            'config-only update must not bump cache revision')
          assert.equal(getCachedClientComponent('cfg:p', 'index.tsx', 'Panel', 'hash-1'), ConfigPanel)
          assert.ok(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]') === styleNode0,
            'CSS <style> node must stay intact without flicker')
          assert.deepEqual(h.store().pluginDocs['cfg:p/status'], { ready: true },
            'config-only must not clear pluginDocs')
          assert.equal(countUrls('/api/plugins/cfg%3Ap/docs/'), 0, 'config-only must not trigger doc refetch')
          assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs'), 0)
          assert.equal(h.fetchedUrls.filter((u) => u === '/api/profiles').length, profileFetchesBeforeCfg,
            'config-only update must skip refreshAssets')

          const q2 = h.queueStream()
          first.end()
          const { stream: second } = await q2.connected()
          second.send(resumedFrame({ bootId: 'b1', seq: 2, headSeq: 3 }))
          second.send(
            eventFrame(3, {
              type: 'plugin.changed',
              plugin: activeSummary({ mode: 'resumed', limit: 99 }),
              ui: [uiContrib],
            }),
          )
          await h.waitFor((o) => o.sseConnected === true &&
            cfgText() === 'mount=1;clicks=1;mode=resumed;limit=99;doc=ready')
          assert.equal(mountCount, 1)
          assert.equal(getPluginClientCacheRevision('cfg:p'), revision0)
          assert.ok(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]') === styleNode0)
          assert.deepEqual(h.store().pluginDocs['cfg:p/status'], { ready: true })
          assert.equal(countUrls('/api/plugins/cfg%3Ap/docs/'), 0)
          assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs'), 0)

          const q3 = h.queueStream()
          second.send(gapFrame())
          const { stream: third } = await q3.connected()
          third.send(
            snapFrame({
              bootId: 'b2',
              plugins: [activeSummary({ mode: 'snapshot', limit: 77 })],
              ui: [uiContrib],
              pluginDocs: [{ pluginId: 'cfg:p', name: 'status', value: { ready: true } }],
            }),
          )
          await h.waitFor((o) => o.sseConnected === true &&
            cfgText() === 'mount=1;clicks=1;mode=snapshot;limit=77;doc=ready')
          assert.equal(mountCount, 1)
          assert.equal(getPluginClientCacheRevision('cfg:p'), revision0)
          assert.ok(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]') === styleNode0)
          assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs'), 0)

          third.send(
            eventFrame(2, {
              type: 'plugin.changed',
              plugin: activeSummary({ mode: 'reloaded', limit: 100 }, 'hash-2'),
              ui: [uiContrib],
            }),
          )
          await h.waitFor(() => getPluginClientCacheRevision('cfg:p') !== revision0)
          await h.waitFor(() => h.host.textContent?.includes('reloaded-v2') === true)
          assert.ok(styleNode0.isConnected === false, 'old CSS node must be evicted on clientHashes change')
          assert.equal(
            document.querySelector(
              'style[data-helmx-plugin-css="cfg:p::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'),
            'hash-2',
          )
          assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs?module=index.tsx&hash=hash-2'), 1)
          third.end()
          await flushMacrotask(30)
        },
      )
    } finally {
      URL.createObjectURL = originalCreateObjectURL
      URL.revokeObjectURL = originalRevokeObjectURL
    }
  })

  test('plugin.changed invalidates cache and rejects late inflight loads on disable, enable, failed, removed, and clientHashes change', async () => {
    const fetchResolvers = new Map<string, (res: Response) => void>()
    const moduleRes = (css: string, hash: string) =>
      new Response(`export const __helmxClientCss = "${css}"\nexport function Panel() { return null }\n`, {
        status: 200,
        headers: { 'x-helmx-client-hash': hash },
      })

    await withSseHarness(
      {
        onFetch: (path) => {
          const match = /^\/api\/plugins\/([^/]+)\/client\.mjs/.exec(path)
          const pluginId = match ? decodeURIComponent(match[1]!) : ''
          if (pluginId === 'race:p' || pluginId === 'fail:p' || pluginId === 'dis:p') {
            return new Promise<Response>((resolve) => {
              fetchResolvers.set(pluginId, resolve)
            })
          }
          return undefined
        },
      },
      async (h) => {
        const active = (id: string, extra?: Record<string, unknown>) =>
          pluginSummary(id, {
            status: 'active' as const,
            clientHashes: { 'index.tsx': 'h1' },
            publicConfig: { v: 1 },
            ...extra,
          })

        for (const [id, css] of [['dis:p', '.dis{}'], ['fail:p', '.fail{}'], ['rem:p', '.rem{}']] as const) {
          seedPluginClientModule(id, 'index.tsx', { Panel: () => null, __helmxClientCss: css }, 'h1')
        }

        const first = await h.openSnapshot({
          plugins: ['race:p', 'dis:p', 'fail:p', 'rem:p'].map((id) => active(id)),
        })

        const safeInflight = loadPluginClientModule('race:p', 'index.tsx', 'h1')
        await h.waitFor(() => fetchResolvers.has('race:p'))
        const raceRev0 = getPluginClientCacheRevision('race:p')
        first.send(eventFrame(2,
          { type: 'plugin.changed', plugin: active('race:p', { publicConfig: { v: 2 } }), ui: [] }))
        await h.waitFor(
          () => (h.store().plugins.find((p) => p.id === 'race:p')?.publicConfig as { v?: number } | undefined)?.v === 2,
        )
        assert.equal(getPluginClientCacheRevision('race:p'), raceRev0)

        const resolveSafe = fetchResolvers.get('race:p')!
        fetchResolvers.delete('race:p')
        resolveSafe(moduleRes('.race{}', 'h1'))
        const loaded = await safeInflight
        assert.equal(loaded.contentHash, 'h1')
        assert.ok(document.querySelector('style[data-helmx-plugin-css="race:p::index.tsx"]') !== null)

        const assertInflightEvicted = async (
          id: string,
          pendingHash: string,
          seq: number,
          patch: Record<string, unknown>,
          css: string,
        ): Promise<string> => {
          const rev0 = getPluginClientCacheRevision(id)
          const pending = loadPluginClientModule(id, 'index.tsx', pendingHash)
          await h.waitFor(() => fetchResolvers.has(id))
          first.send(eventFrame(seq, { type: 'plugin.changed', plugin: active(id, patch), ui: [] }))
          await h.waitFor(() => getPluginClientCacheRevision(id) !== rev0)
          const rev1 = getPluginClientCacheRevision(id)
          assert.equal(getCachedClientComponent(id, 'index.tsx', 'Panel'), undefined)
          assert.ok(document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null)
          const resolve = fetchResolvers.get(id)!
          fetchResolvers.delete(id)
          resolve(moduleRes(css, pendingHash))
          await assert.rejects(
            pending,
            (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_invalidated',
          )
          assert.ok(
            document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null,
            'late result must not re-inject CSS',
          )
          return rev1
        }

        await assertInflightEvicted('race:p', 'h2-pending', 3,
          { clientHashes: { 'index.tsx': 'h3' }, publicConfig: { v: 3 } }, '.stale{}')
        await assertInflightEvicted('fail:p', 'h2-fail', 4,
          { enabled: true, status: 'failed', clientHashes: undefined }, '.fail-stale{}')
        const disRev1 = await assertInflightEvicted('dis:p', 'h2-dis', 5,
          { enabled: false, status: 'disabled', clientHashes: undefined }, '.dis-stale{}')

        const profilesBeforeEnable = h.fetchedUrls.filter((u) => u === '/api/profiles').length
        first.send(eventFrame(6, { type: 'plugin.changed', plugin: active('dis:p'), ui: [] }))
        await h.waitFor(() => getPluginClientCacheRevision('dis:p') !== disRev1)
        await h.waitFor(() => h.fetchedUrls.filter((u) => u === '/api/profiles').length > profilesBeforeEnable)

        const remRev0 = getPluginClientCacheRevision('rem:p')
        first.send(eventFrame(7,
          { type: 'plugin.changed', plugin: pluginSummary('rem:p', { enabled: false, status: 'disabled' }), ui: [] }))
        await h.waitFor(() => getPluginClientCacheRevision('rem:p') !== remRev0)
        assert.equal(getCachedClientComponent('rem:p', 'index.tsx', 'Panel'), undefined)
        assert.ok(document.querySelector('style[data-helmx-plugin-css="rem:p::index.tsx"]') === null)

        first.end()
        await flushMacrotask(30)
      },
    )
  })

  test('syncPlugins adopts publicConfig/clientHashes/status updates when enabled stays true, and ensurePluginDoc skips failed plugins', async () => {
    let otherDocCalls = 0
    let failDocCalls = 0
    await withSseHarness(
      {
        onFetch: (path) => {
          if (path === '/api/plugins/other%3Ap/docs/missing') {
            otherDocCalls++
            return docErr('missing doc')
          }
          if (path === '/api/plugins/fail%3Ap/docs/info') {
            failDocCalls++
            return jsonOk({ value: { leaked: true } })
          }
          return undefined
        },
      },
      async (h) => {
        const first = await h.openSnapshot({
          plugins: [
            pluginSummary('cfg:sync',
              { status: 'active', clientHashes: { 'index.tsx': 'h1' }, publicConfig: { k: 'v1' } }),
            pluginSummary('other:p', { status: 'active' }),
            pluginSummary('fail:p', { enabled: true, status: 'failed' }),
          ],
        })

        await act(async () => {
          await h.store().ensurePluginDoc('other:p', 'missing')
        })
        assert.equal(otherDocCalls, 1)
        first.send(
          eventFrame(2, {
            type: 'plugin.changed',
            plugin: pluginSummary('cfg:sync',
              { status: 'active', clientHashes: { 'index.tsx': 'h1' }, publicConfig: { k: 'v2' } }),
            ui: [],
          }),
        )
        await h.waitFor(
          () => (h.store(
            ).plugins.find((p) => p.id === 'cfg:sync')?.publicConfig as { k?: string } | undefined)?.k === 'v2',
        )
        await act(async () => {
          await h.store().ensurePluginDoc('other:p', 'missing')
        })
        assert.equal(otherDocCalls, 1, 'unrelated plugin failedDocs must not be cleared globally on plugin.changed')

        const docVal = await act(async () => h.store().ensurePluginDoc('fail:p', 'info'))
        assert.equal(failDocCalls, 1)
        assert.deepEqual(docVal, { leaked: true })
        assert.equal(h.store().pluginDocs['fail:p/info'], undefined,
          'ensurePluginDoc must not populate docs for status=failed plugins')

        const beforePlugins = h.store().plugins
        await act(async () => {
          h.store().syncPlugins(beforePlugins)
        })
        assert.equal(h.store().plugins, beforePlugins,
          'syncPlugins with identical payloads must preserve plugins reference')

        await act(async () => {
          h.store().syncPlugins([
            pluginSummary('cfg:sync',
              { status: 'active', clientHashes: { 'index.tsx': 'h2' }, publicConfig: { k: 'v3' } }),
            pluginSummary('other:p', { status: 'failed' }),
            pluginSummary('fail:p', { enabled: true, status: 'failed' }),
          ])
        })
        const syncedCfg = h.store().plugins.find((p) => p.id === 'cfg:sync')
        assert.deepEqual(syncedCfg?.publicConfig, { k: 'v3' })
        assert.deepEqual(syncedCfg?.clientHashes, { 'index.tsx': 'h2' })
        assert.equal(h.store().plugins.find((p) => p.id === 'other:p')?.status, 'failed')

        first.end()
        await flushMacrotask(30)
      },
    )
  })

  test('config-only plugin.changed preserves same-plugin failedDocs, inflight doc requests, and loadErrors without redundant retries', async () => {
    let missingCalls = 0
    let slowCalls = 0
    let resolveSlow: ((res: Response) => void) | undefined
    await withSseHarness(
      {
        onFetch: (path) => {
          if (path === '/api/plugins/cfg%3Aerr/docs/missing') {
            missingCalls++
            return docErr('doc missing')
          }
          if (path === '/api/plugins/cfg%3Aerr/docs/slow') {
            slowCalls++
            return new Promise<Response>((resolve) => {
              resolveSlow = resolve
            })
          }
          return undefined
        },
      },
      async (h) => {
        const uiContrib = {
          pluginId: 'cfg:err',
          surface: 'plugin.slot' as const,
          spec: { id: 'panel', target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Panel' } },
        }
        const summary = (v: number) =>
          pluginSummary('cfg:err',
            { status: 'active' as const, clientHashes: { 'index.tsx': 'h1' }, publicConfig: { v } })

        const first = await h.openSnapshot({ plugins: [summary(1)], ui: [uiContrib] })

        await act(async () => {
          await h.store().ensurePluginDoc('cfg:err', 'missing')
        })
        assert.equal(missingCalls, 1)
        const missingErrBefore = h.store().loadErrors['doc:cfg:err/missing']
        assert.ok(missingErrBefore !== undefined, 'failed doc must record loadErrors["doc:cfg:err/missing"]')

        const inflightSlow = h.store().ensurePluginDoc('cfg:err', 'slow')
        await h.waitFor(() => resolveSlow !== undefined)
        assert.equal(slowCalls, 1)

        first.send(eventFrame(2, { type: 'plugin.changed', plugin: summary(2), ui: [uiContrib] }))
        await h.waitFor(
          () => (h.store(
            ).plugins.find((p) => p.id === 'cfg:err')?.publicConfig as { v?: number } | undefined)?.v === 2,
        )

        assert.equal(h.store().loadErrors['doc:cfg:err/missing'], missingErrBefore,
          'config-only must preserve loadErrors')
        await act(async () => {
          await h.store().ensurePluginDoc('cfg:err', 'missing')
        })
        assert.equal(missingCalls, 1,
          'same-plugin config-only update must not clear failedDocs or cause redundant doc retry')

        const dedupSlow = h.store().ensurePluginDoc('cfg:err', 'slow')
        assert.equal(slowCalls, 1, 'config-only must not drop inflight doc request from requests map')
        await act(async () => {
          resolveSlow!(jsonOk({ value: { loaded: true } }))
          const [val1, val2] = await Promise.all([inflightSlow, dedupSlow])
          assert.deepEqual(val1, { loaded: true })
          assert.deepEqual(val2, { loaded: true })
        })
        assert.deepEqual(h.store().pluginDocs['cfg:err/slow'], { loaded: true })

        first.end()
        await flushMacrotask(30)
      },
    )
  })

  test('non-config-only plugin.changed clears doc:<pluginId>/ in failedDocs and loadErrors across metadata, hash, failed, and disabled transitions without affecting other plugins', async () => {
    let targetCalls = 0
    let otherCalls = 0
    let targetShouldSucceed = false
    await withSseHarness(
      {
        onFetch: (path) => {
          if (path === '/api/plugins/target%3Ap/docs/info') {
            targetCalls++
            return targetShouldSucceed
              ? jsonOk({ value: { ok: targetCalls } })
              : docErr('target doc failed', 500)
          }
          if (path === '/api/plugins/other%3Ap/docs/info') {
            otherCalls++
            return docErr('other doc failed', 500)
          }
          return undefined
        },
      },
      async (h) => {
        const targetSummary = (extra?: Record<string, unknown>) =>
          pluginSummary('target:p', {
            version: '1.0.0',
            status: 'active' as const,
            clientHashes: { 'index.tsx': 'h1' },
            publicConfig: { mode: 'a' },
            ...extra,
          })
        const otherSummary = pluginSummary('other:p', {
          status: 'active' as const,
          clientHashes: { 'index.tsx': 'h-other' },
        })
        const first = await h.openSnapshot({ plugins: [targetSummary(), otherSummary] })

        await act(async () => {
          await h.store().ensurePluginDoc('target:p', 'info')
          await h.store().ensurePluginDoc('other:p', 'info')
        })
        assert.equal(targetCalls, 1)
        assert.equal(otherCalls, 1)
        assert.ok(h.store().loadErrors['doc:target:p/info'] !== undefined)
        assert.ok(h.store().loadErrors['doc:other:p/info'] !== undefined)

        first.send(eventFrame(2, { type: 'plugin.changed', plugin: targetSummary({ version: '1.1.0' }), ui: [] }))
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.version === '1.1.0')
        assert.equal(h.store().loadErrors['doc:target:p/info'], undefined,
          'metadata invalidation must clear doc:<id>/ loadErrors')
        assert.ok(h.store().loadErrors['doc:other:p/info'] !== undefined, 'other plugin loadErrors must remain intact')

        await act(async () => {
          await h.store().ensurePluginDoc('other:p', 'info')
          await h.store().ensurePluginDoc('target:p', 'info')
        })
        assert.equal(otherCalls, 1, 'other plugin failedDocs suppression must remain intact')
        assert.equal(targetCalls, 2, 'target plugin failedDocs must be cleared to allow retry')
        assert.ok(h.store().loadErrors['doc:target:p/info'] !== undefined)

        targetShouldSucceed = true
        first.send(
          eventFrame(3, {
            type: 'plugin.changed',
            plugin: targetSummary({ version: '1.1.0', clientHashes: { 'index.tsx': 'h2' } }),
            ui: [],
          }),
        )
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.clientHashes?.['index.tsx'] === 'h2')
        assert.equal(h.store().loadErrors['doc:target:p/info'], undefined, 'hash change must clear stale loadErrors')
        await act(async () => {
          await h.store().ensurePluginDoc('target:p', 'info')
        })
        assert.equal(targetCalls, 3)
        assert.deepEqual(h.store().pluginDocs['target:p/info'], { ok: 3 })
        assert.equal(h.store().loadErrors['doc:target:p/info'], undefined)

        targetShouldSucceed = false
        first.send(
          eventFrame(4, {
            type: 'plugin.changed',
            plugin: targetSummary({ version: '1.2.0', clientHashes: { 'index.tsx': 'h2' } }),
            ui: [],
          }),
        )
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.version === '1.2.0')
        await act(async () => {
          await h.store().ensurePluginDoc('target:p', 'info')
        })
        assert.ok(h.store().loadErrors['doc:target:p/info'] !== undefined)

        first.send(
          eventFrame(5, {
            type: 'plugin.changed',
            plugin: targetSummary({ version: '1.2.0', enabled: true, status: 'failed' }),
            ui: [],
          }),
        )
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.status === 'failed')
        assert.equal(h.store().loadErrors['doc:target:p/info'], undefined,
          'failed transition must clear doc:<id>/ loadErrors')
        assert.ok(h.store().loadErrors['doc:other:p/info'] !== undefined)

        first.send(
          eventFrame(6, {
            type: 'plugin.changed',
            plugin: targetSummary({ version: '1.2.0', enabled: true, status: 'active' }),
            ui: [],
          }),
        )
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.status === 'active')
        await act(async () => {
          await h.store().ensurePluginDoc('target:p', 'info')
        })
        assert.ok(h.store().loadErrors['doc:target:p/info'] !== undefined)

        first.send(
          eventFrame(7, {
            type: 'plugin.changed',
            plugin: targetSummary({ version: '1.2.0', enabled: false, status: 'disabled' }),
            ui: [],
          }),
        )
        await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.enabled === false)
        assert.equal(h.store().loadErrors['doc:target:p/info'], undefined,
          'disabled transition must clear doc:<id>/ loadErrors')
        assert.ok(h.store().loadErrors['doc:other:p/info'] !== undefined)

        first.send(
          eventFrame(8, {
            type: 'plugin.doc.updated',
            doc: { pluginId: 'other:p', name: 'info', value: { pushed: true } },
          }),
        )
        await h.waitFor(() => h.store().pluginDocs['other:p/info'] !== undefined)
        assert.deepEqual(h.store().pluginDocs['other:p/info'], { pushed: true })
        assert.equal(h.store().loadErrors['doc:other:p/info'], undefined,
          'plugin.doc.updated must clear stale loadErrors for that doc')

        first.end()
        await flushMacrotask(30)
      },
    )
  })

  test('syncPlugins reconciles client cache, UI contributions, pluginDocs, loadErrors, and sessionDocs when SSE plugin.changed frames are missing', async () => {
    resetSessionDocSubscriptions()
    const { PluginSlot } = await import('@helmx/plugin-client')

    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const KeepPanel = () => e('div', { 'data-testid': 'keep-panel' }, 'keep-v1')
    const seeds = [
      ['keep:p', KeepPanel, '.keep{color:#111}', 'h-keep'],
      ['hash:p', () => e('div', { 'data-testid': 'hash-panel' }, 'hash-v1'), '.hash{color:#222}', 'h-old'],
      ['fail:p', () => e('div', { 'data-testid': 'fail-panel' }, 'fail-v1'), '.fail{color:#333}', 'h-fail'],
      ['dis:p', () => e('div', { 'data-testid': 'dis-panel' }, 'dis-v1'), '.dis{color:#444}', 'h-dis'],
      ['rem:p', () => e('div', { 'data-testid': 'rem-panel' }, 'rem-v1'), '.rem{color:#555}', 'h-rem'],
    ] as const
    for (const [id, Panel, css, hash] of seeds) {
      seedPluginClientModule(id, 'index.tsx', { Panel, __helmxClientCss: css }, hash)
    }
    const [revKeep0, revHash0, revFail0, revDis0, revRem0] = seeds.map(([id]) => getPluginClientCacheRevision(id))

    const hashV2Code =
      'export const __helmxClientCss = ".hash{color:#999}";\n' +
      'export function Panel() { return globalThis.__helmx_shared_react.createElement("div", { "data-testid": "hash-panel" }, "hash-v2"); }\n'

    let hashErrDocCalls = 0
    let keepErrDocCalls = 0
    let hashErrShouldSucceed = false

    const sessionSubs = ['keep:p', 'fail:p', 'dis:p', 'rem:p'].map((pluginId) =>
      subscribeSessionDoc({ pluginId, docName: 'runs', conversationId: 1 }, () => {}),
    )
    try {
      await withSseHarness(
        {
          children: e(PluginSlot, { ownerPluginId: 'builtin:composer', name: 'status' }),
          onFetch: (path, init) => {
            if (path.startsWith('/api/session-docs/events')) {
              return new Response(hangingEventStream(() => {}, { signal: init?.signal ?? null }), {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              })
            }
            if (path === '/api/plugins/hash%3Ap/client.mjs?module=index.tsx&hash=h-new') {
              return new Response(hashV2Code, { status: 200, headers: { 'x-helmx-client-hash': 'h-new' } })
            }
            if (path === '/api/plugins/hash%3Ap/docs/missing') {
              hashErrDocCalls++
              return hashErrShouldSucceed ? jsonOk({ value: { recovered: true } }) : docErr('hash doc missing')
            }
            if (path === '/api/plugins/keep%3Ap/docs/missing') {
              keepErrDocCalls++
              return docErr('keep doc missing')
            }
            if (path.endsWith('/docs/missing')) return docErr('doc missing')
            return undefined
          },
        },
        async (h) => {
          URL.createObjectURL = () =>
            `data:text/javascript;base64,${Buffer.from(hashV2Code).toString('base64')}#sync-v2`
          URL.revokeObjectURL = () => {}

          const allIds = ['keep:p', 'hash:p', 'fail:p', 'dis:p', 'rem:p'] as const
          const makeSummary = (id: string, hash: string, extra?: Record<string, unknown>) =>
            pluginSummary(id,
              { status: 'active' as const, clientHashes: { 'index.tsx': hash }, publicConfig: { v: 1 }, ...extra })

          const initialPlugins = [
            makeSummary('keep:p', 'h-keep'),
            makeSummary('hash:p', 'h-old'),
            makeSummary('fail:p', 'h-fail'),
            makeSummary('dis:p', 'h-dis'),
            makeSummary('rem:p', 'h-rem'),
          ]
          const first = await h.openSnapshot({
            plugins: initialPlugins,
            ui: allIds.map((id) => ({
              pluginId: id,
              surface: 'plugin.slot' as const,
              spec: { id: `${id}-panel`, target: 'builtin:composer/status',
                client: { module: 'index.tsx', export: 'Panel' } },
            })),
            pluginDocs: [
              { pluginId: 'keep:p', name: 'info', value: { v: 'keep' } },
              { pluginId: 'hash:p', name: 'info', value: { v: 'hash-old' } },
              { pluginId: 'fail:p', name: 'info', value: { v: 'fail' } },
              { pluginId: 'dis:p', name: 'info', value: { v: 'dis' } },
              { pluginId: 'rem:p', name: 'info', value: { v: 'rem' } },
            ],
          })
          await h.waitFor(() => h.host.querySelector('[data-testid="hash-panel"]')?.textContent === 'hash-v1')

          await act(async () => {
            await Promise.all(allIds.map((id) => h.store().ensurePluginDoc(id, 'missing')))
          })
          for (const id of allIds) assert.ok(h.store().loadErrors[`doc:${id}/missing`] !== undefined)

          const uiBeforeCfg = h.store().uiContributions
          const docsBeforeCfg = h.store().pluginDocs
          const keepStyleBefore = document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]')
          await act(async () => {
            h.store().syncPlugins([makeSummary('keep:p', 'h-keep', { publicConfig: { v: 2 } }),
              ...initialPlugins.slice(1)])
          })
          assert.equal(h.store().uiContributions, uiBeforeCfg,
            'config-only syncPlugins must preserve uiContributions ref')
          assert.equal(h.store().pluginDocs, docsBeforeCfg, 'config-only syncPlugins must preserve pluginDocs ref')
          assert.equal(getPluginClientCacheRevision('keep:p'), revKeep0)
          assert.ok(document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]') === keepStyleBefore)
          assert.ok(h.store().loadErrors['doc:keep:p/missing'] !== undefined)
          await act(async () => {
            await h.store().ensurePluginDoc('keep:p', 'missing')
          })
          assert.equal(keepErrDocCalls, 1, 'config-only syncPlugins must not clear failedDocs')

          hashErrShouldSucceed = true
          await act(async () => {
            h.store().syncPlugins([
              makeSummary('keep:p', 'h-keep', { publicConfig: { v: 2 } }),
              makeSummary('hash:p', 'h-new'),
              makeSummary('fail:p', 'h-fail', { enabled: true, status: 'failed' }),
              makeSummary('dis:p', 'h-dis', { enabled: false, status: 'disabled', clientHashes: undefined }),
            ])
          })
          await h.waitFor(() => h.host.querySelector('[data-testid="hash-panel"]')?.textContent === 'hash-v2')

          assert.equal(getPluginClientCacheRevision('keep:p'), revKeep0)
          assert.equal(getCachedClientComponent('keep:p', 'index.tsx', 'Panel', 'h-keep'), KeepPanel)
          assert.ok(document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]') === keepStyleBefore)
          assert.deepEqual(h.store().pluginDocs['keep:p/info'], { v: 'keep' })
          assert.ok(h.store().loadErrors['doc:keep:p/missing'] !== undefined)
          assert.equal(getSessionDocState({ pluginId: 'keep:p', docName: 'runs', conversationId: 1 }).error, undefined)

          assert.notEqual(getPluginClientCacheRevision('hash:p'), revHash0)
          assert.equal(
            document.querySelector(
              'style[data-helmx-plugin-css="hash:p::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'),
            'h-new',
          )
          assert.equal(h.store().pluginDocs['hash:p/info'], undefined,
            'hash change via syncPlugins must clear stale pluginDocs')
          assert.equal(h.store().loadErrors['doc:hash:p/missing'], undefined,
            'hash change via syncPlugins must clear stale loadErrors')
          await act(async () => {
            await h.store().ensurePluginDoc('hash:p', 'missing')
          })
          assert.equal(hashErrDocCalls, 2, 'hash change via syncPlugins must clear failedDocs so doc can retry')
          assert.deepEqual(h.store().pluginDocs['hash:p/missing'], { recovered: true })

          assert.deepEqual(
            h.store().uiContributions.map((u) => u.pluginId),
            ['keep:p', 'hash:p'],
            'disabled/failed/removed plugins must be pruned from uiContributions on syncPlugins',
          )
          for (const tid of ['fail-panel', 'dis-panel', 'rem-panel']) {
            assert.ok(h.host.querySelector(`[data-testid="${tid}"]`) === null)
          }

          for (const [id, rev0] of [['fail:p', revFail0], ['dis:p', revDis0], ['rem:p', revRem0]] as const) {
            assert.notEqual(getPluginClientCacheRevision(id), rev0,
              `${id} revision must advance on syncPlugins eviction`)
            assert.equal(getCachedClientComponent(id, 'index.tsx', 'Panel'), undefined,
              `${id} client cache must be evicted`)
            assert.ok(document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null,
              `${id} CSS must be removed`)
            assert.equal(h.store().pluginDocs[`${id}/info`], undefined, `${id} pluginDocs must be cleared`)
            assert.equal(h.store().loadErrors[`doc:${id}/missing`], undefined, `${id} loadErrors must be cleared`)
            assert.ok(
              getSessionDocState({ pluginId: id, docName: 'runs', conversationId: 1 }).error !== undefined,
              `${id} sessionDoc subscription must be terminated`,
            )
          }

          first.end()
          await flushMacrotask(30)
        },
      )
    } finally {
      for (const off of sessionSubs) off()
      resetSessionDocSubscriptions()
      URL.createObjectURL = originalCreateObjectURL
      URL.revokeObjectURL = originalRevokeObjectURL
    }
  })

  test('首帧 snapshot.serverTime 与 resumed.serverTime 立即校准 serverNow()（即使无活跃 conversationLives）', async () => {
    const { resetServerClock, serverNow } = await import('../src/lib/server-clock.js')
    resetServerClock()
    try {
      await withSseHarness(undefined, async (h) => {
        const first = await h.openSnapshot({ serverTime: Date.now() - 10_000 })
        const driftAfterSnap = Math.abs(Date.now() - serverNow() - 10_000)
        assert.ok(driftAfterSnap < 1500,
          `snapshot.serverTime should calibrate ~10s offset, got drift=${driftAfterSnap}ms`)

        resetServerClock()
        const q2 = h.queueStream()
        first.end()
        const { stream: second } = await q2.connected()
        second.send(resumedFrame({ bootId: 'b1', seq: 1, headSeq: 1, serverTime: Date.now() + 8_000 }))
        await h.waitFor((o) => o.sseConnected === true)
        const driftAfterResumed = Math.abs(serverNow() - Date.now() - 8_000)
        assert.ok(driftAfterResumed < 1500,
          `resumed.serverTime should calibrate ~+8s offset, got drift=${driftAfterResumed}ms`)
        second.end()
        await flushMacrotask(30)
      })
    } finally {
      resetServerClock()
    }
  })

  test('瞬态 conversation.live.delta 按 LCP 增量更新实时视图，baseRev 失配时强制全量重同步', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ seq: 5, conversations: [conv(1, '流式差量', { status: 'working' })] })

      first.send(
        `event: conversation.live\ndata: ${JSON.stringify({
          live: {
            conversationId: 1,
            text: 'hello',
            tools: [],
            generation: {
              taskId: 3,
              attempt: 1,
              message: { content: [{ type: 'text', text: 'hello' }], usage: { output: 5 } },
            },
            updatedAt: 100,
            rev: 1,
          },
        })}\n\n`,
      )
      await h.waitFor(() => h.store().conversationLives[1]?.text === 'hello')

      first.send(
        `event: conversation.live.delta\ndata: ${JSON.stringify({
          delta: {
            conversationId: 1,
            baseRev: 1,
            rev: 2,
            updatedAt: 150,
            text: [5, ' world'],
            generation: {
              mode: 'patch',
              taskId: 3,
              attempt: 1,
              blocks: [{ op: 'text', patch: [5, ' world'] }],
              usage: { output: 8 },
            },
          },
        })}\n\n`,
      )
      await h.waitFor(() => h.store().conversationLives[1]?.text === 'hello world')
      assert.equal(h.store().conversationLives[1]?.rev, 2)
      assert.equal(h.store().conversationLives[1]?.generation?.message?.usage?.output, 8)

      const q2 = h.queueStream()
      first.send(
        `event: conversation.live.delta\ndata: ${JSON.stringify({
          delta: { conversationId: 1, baseRev: 99, rev: 100, updatedAt: 200, text: [0, 'corrupt'] },
        })}\n\n`,
      )
      const { url: secondUrl, stream: second } = await q2.connected()
      assert.equal(secondUrl, '/api/events', 'delta rev 失配后必须清空凭据走全量快照同步')
      second.send(
        snapFrame({
          seq: 6,
          conversations: [conv(1, '流式差量', { status: 'working' })],
          conversationLives: [{ conversationId: 1, text: 'recovered', tools: [], updatedAt: 250, rev: 10 }],
        }),
      )
      await h.waitFor((o) => o.sseConnected === true && h.store().conversationLives[1]?.text === 'recovered')
      second.end()
      await flushMacrotask(30)
    })
  })

  test('plugin re-enable restores still-mounted sessionDoc subscriptions across plugin.changed, snapshot, and syncPlugins without resurrecting deleted conversations', async () => {
    resetSessionDocSubscriptions()
    const origDebounce = sessionDocTimings.subscribeDebounceMs
    patchSessionDocTimings({ subscribeDebounceMs: 0 })
    let streamRev = 0
    const sessionDocStream = (path: string): Response | undefined => {
      if (!path.startsWith('/api/session-docs/events')) return undefined
      const subs = new URL(path, 'http://localhost').searchParams.getAll('sub')
      streamRev++
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const sub of subs) {
            const [encPlugin, encName, convStr] = sub.split('/')
            const pluginId = decodeURIComponent(encPlugin!)
            const name = decodeURIComponent(encName!)
            const conversationId = Number(convStr)
            const frame = {
              action: 'snapshot',
              pluginId,
              name,
              conversationId,
              seq: 1,
              doc: { pluginId, name, conversationId, value: `rev-${streamRev}-c${conversationId}` },
            }
            controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(frame)}\n\n`))
          }
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    const key1 = { pluginId: 're:p', docName: 'runs', conversationId: 1 }
    const key2 = { pluginId: 're:p', docName: 'runs', conversationId: 2 }
    try {
      await withSseHarness({ token: null, onFetch: sessionDocStream }, async (h) => {
        const off1 = subscribeSessionDoc(key1, () => {})
        const off2 = subscribeSessionDoc(key2, () => {})
        try {
          const activePlugin = pluginSummary('re:p', {
            name: 'Re-enable P',
            status: 'active' as const,
            clientHashes: { 'index.tsx': 'h1' },
          })
          const disabledPlugin = { ...activePlugin, enabled: false, status: 'disabled' as const }

          const first = await h.openSnapshot({
            bootId: 'boot-re',
            conversations: [conv(1, 'Alive'), conv(2, 'WillDelete')],
            plugins: [activePlugin],
          })
          await h.waitFor(() => getSessionDocState(key1).hasValue && getSessionDocState(key2).hasValue)

          first.send(eventFrame(2, { type: 'plugin.changed', plugin: disabledPlugin, ui: [] }))
          await h.waitFor(() => getSessionDocState(key1).error?.includes('disabled') === true)
          first.send(eventFrame(3, { type: 'plugin.changed', plugin: activePlugin, ui: [] }))
          await h.waitFor(() => getSessionDocState(key1).hasValue && getSessionDocState(key1).error === undefined)

          act(() => {
            h.store().syncPlugins([disabledPlugin])
          })
          assert.ok(getSessionDocState(key1).error?.includes('disabled'))
          act(() => {
            h.store().syncPlugins([activePlugin])
          })
          await h.waitFor(() => getSessionDocState(key1).hasValue && getSessionDocState(key1).error === undefined)

          first.send(eventFrame(4, { type: 'plugin.changed', plugin: disabledPlugin, ui: [] }))
          await h.waitFor(() => getSessionDocState(key1).error?.includes('disabled') === true)
          const q2 = h.queueStream()
          first.end()
          const { stream: second } = await q2.connected()
          second.send(
            snapFrame({ bootId: 'boot-re-2', seq: 10, conversations: [conv(1, 'Alive')], plugins: [activePlugin] }),
          )
          await h.waitFor((o) => o.sseConnected === true && getSessionDocState(key1).hasValue)
          assert.equal(getSessionDocState(key1).error, undefined, 'conv 1 must recover on snapshot plugin re-enable')
          assert.ok(
            getSessionDocState(key2).error?.includes('Conversation 2 deleted'),
            `conv 2 deleted in same snapshot must NOT be resurrected (got ${String(getSessionDocState(key2).error)})`,
          )
          second.end()
        } finally {
          off1()
          off2()
        }
      })
    } finally {
      patchSessionDocTimings({ subscribeDebounceMs: origDebounce })
      resetSessionDocSubscriptions()
    }
  })

  test('reconnect snapshot deleting visible conversations syncs primary fallback, rightStack, modal, and suppresses 404 detail/artifact requests', async () => {
    const detailRequested: number[] = []
    const artifactsRequested: number[] = []
    const historyLog: Array<{ method: 'push' | 'replace'; hash: string }> = []
    const originalPush = history.pushState.bind(history)
    const originalReplace = history.replaceState.bind(history)
    history.pushState = ((data: unknown, unused: string, url?: string | URL | null) => {
      historyLog.push({ method: 'push', hash: url === undefined ? window.location.hash : String(url) })
      return originalPush(data, unused, url)
    }) as typeof history.pushState
    history.replaceState = ((data: unknown, unused: string, url?: string | URL | null) => {
      historyLog.push({ method: 'replace', hash: url === undefined ? window.location.hash : String(url) })
      return originalReplace(data, unused, url)
    }) as typeof history.replaceState

    const c1 = conv(1, 'PrimaryRemote', { nodeId: 'gpu-1', cwd: '/remote/p1', stateChangeSeq: 1, lastEntryId: 10 })
    const c2 = conv(2, 'TopRightConv', { stateChangeSeq: 1, lastEntryId: 20 })
    const c3 = conv(3, 'MidRightConv', { stateChangeSeq: 1, lastEntryId: 30 })
    const c4 = conv(4, 'LowerRightSurviving', { stateChangeSeq: 2, lastEntryId: 40 })

    try {
      await withSseHarness(
        {
          token: null,
          hash: '#/c/1?right=c/2&modal=file&conv=2&path=README.md',
          onFetch: (path) => {
            const artMatch = /^\/api\/conversations\/(\d+)\/artifacts/.exec(path)
            if (artMatch) {
              artifactsRequested.push(Number(artMatch[1]))
              return jsonOk([])
            }
            const detailMatch = /^\/api\/conversations\/(\d+)/.exec(path)
            if (detailMatch) {
              const id = Number(detailMatch[1])
              detailRequested.push(id)
              const found = [c1, c2, c3, c4].find((c) => c.id === id)
              return jsonOk({ ...(found ?? conv(id, `c${id}`)), entries: [] })
            }
            return undefined
          },
        },
        async (h) => {
          const first = await h.openSnapshot({ bootId: 'boot-del-1', conversations: [c1, c2, c3, c4] })
          await h.waitFor((o) => o.conversations === 4)
          await act(async () => {
            h.store().openRightConversation(4)
            h.store().openRightConversation(3)
            h.store().openRightWorkbench({ conversationId: 3, tab: 'artifacts' })
            h.store().openRightConversation(2)
          })
          await h.waitFor(
            () => h.store().conversationDetails[1] !== undefined && h.store().conversationDetails[2] !== undefined,
          )

          detailRequested.length = 0
          artifactsRequested.length = 0
          historyLog.length = 0

          const q2 = h.queueStream()
          first.end()
          const { stream: second } = await q2.connected()
          second.send(snapFrame({ bootId: 'boot-del-2', conversations: [c4] }))
          await h.waitFor((o) => o.sseConnected === true && o.conversations === 1)
          await flushMacrotask(25)

          assert.deepEqual(h.store().primaryTarget, {
            kind: 'agent',
            profileId: 'assistant',
            nodeId: 'gpu-1',
            cwd: '/remote/p1',
          })
          assert.deepEqual(h.store().rightTarget, { kind: 'conversation', conversationId: 4 })
          assert.deepEqual(h.store().rightStage.tabs, [{ kind: 'conversation', conversationId: 4 }])
          assert.equal(h.store().activeModal, null)
          assert.ok(
            historyLog.length > 0 && historyLog.every((entry) => entry.method === 'replace'),
            `expected replace-only history sync, got ${JSON.stringify(historyLog)}`,
          )
          for (const deletedId of [1, 2, 3]) {
            assert.equal(detailRequested.includes(deletedId), false,
              `deleted conversation #${deletedId} must not trigger detail GET`)
            assert.equal(artifactsRequested.includes(deletedId), false,
              `deleted conversation #${deletedId} must not trigger artifacts GET`)
          }
          assert.ok(detailRequested.includes(4), 'newly exposed surviving top drawer #4 must refresh detail')
          second.end()
        },
      )
    } finally {
      history.pushState = originalPush
      history.replaceState = originalReplace
    }
  })

  test('initial snapshot preserves unseen deep-link conversation target honestly without rewriting', async () => {
    await withSseHarness(
      {
        token: null,
        hash: '#/c/999',
        onFetch: (path) =>
          path.startsWith('/api/conversations/999')
            ? jsonOk({ error: { code: 'not_found', message: 'missing' } }, 404)
            : undefined,
      },
      async (h) => {
        const first = await h.openSnapshot({ bootId: 'boot-deep', conversations: [conv(1, 'Existing')] })
        assert.deepEqual(
          h.store().primaryTarget,
          { kind: 'conversation', conversationId: 999 },
          'unseen deep-link conversation must stay intact on initial snapshot',
        )
        first.end()
      },
    )
  })

  test('401 on standalone bearer binary fetch or plugin module fetch triggers unified logout via HelmxStoreProvider', async () => {
    setStoredToken('live-tok')
    try {
      await withSseHarness(
        {
          token: 'live-tok',
          onFetch: (path) =>
            path.startsWith('/api/artifacts/') || path.includes('/client.mjs')
              ? jsonOk({ error: { code: 'unauthorized', message: 'expired' } }, 401)
              : undefined,
        },
        async (h) => {
          await h.openSnapshot({ bootId: 'boot-401', conversations: [conv(1, 'AuthCheck')] })
          await h.waitFor((o) => o.authenticated === true && o.sseConnected === true)

          await act(async () => {
            await assert.rejects(() => artifactsApi.fetchBlob('art-401'))
          })
          await h.waitFor((o) => o.authenticated === false)
          assert.equal(localStorage.getItem('helmx:token'), null)

          const q2 = h.queueStream()
          await act(async () => {
            await h.store().onAuthenticated('live-tok-2')
          })
          const { stream: second } = await q2.connected()
          second.send(snapFrame({ bootId: 'boot-401', seq: 2, conversations: [conv(1, 'AuthCheck')] }))
          await h.waitFor((o) => o.authenticated === true && o.sseConnected === true)
          await act(async () => {
            await assert.rejects(
              () => loadPluginClientModule('p:auth', 'index.tsx', 'h1'),
              (err: unknown) => err instanceof PluginClientError && err.status === 401,
            )
          })
          await h.waitFor((o) => o.authenticated === false)
          assert.equal(localStorage.getItem('helmx:token'), null)
          second.end()
        },
      )
    } finally {
      setStoredToken(null)
    }
  })

  test('P1-1：resumed 在 seq < headSeq 时延后到追平重放后才应用 conversationLives，防止旧终态 upsert 误删新一轮 live', async () => {
    setStoredToken('t-p1-1')
    try {
      await withSseHarness({ token: 't-p1-1' }, async (h) => {
        const first = await h.openSnapshot({ bootId: 'boot-live', conversations: [conv(1, 'Round 1')] })
        const q2 = h.queueStream()
        first.end()
        const { stream: second } = await q2.connected()

        second.send(
          resumedFrame({
            bootId: 'boot-live',
            seq: 1,
            headSeq: 3,
            conversationLives: [
              {
                conversationId: 1,
                status: 'working' as const,
                updatedAt: Date.now(),
                text: 'round 2 streaming',
                thinking: '',
                tools: [],
              },
            ],
          }),
        )
        await flushMacrotask(20)
        assert.equal(h.store().conversationLives[1], undefined, '重放未追平前不得提前写入 resumed.conversationLives')
        assert.equal(h.store().sseConnected, false)

        second.send(
          eventFrame(2, {
            type: 'conversation.upsert',
            conversation: conv(1, 'Round 1', { status: 'done', stateChangeSeq: 2 }),
          }),
        )
        await h.waitFor(() => h.store().conversations[0]?.status === 'done')
        assert.equal(h.store().conversationLives[1], undefined)

        second.send(eventFrame(3, { type: 'notification', level: 'info', title: 'catchup' }))
        await h.waitFor((o) => o.sseConnected === true)
        assert.equal(h.store().conversationLives[1]?.text, 'round 2 streaming')
        second.end()
      })
    } finally {
      setStoredToken(null)
    }
  })

  test('P1-3：在途 SSE/文件/上传/API 请求于 token 刷新后收到旧纪元 401，不误触发登出', async () => {
    setStoredToken('tok-old')
    let releaseStaleBlob: ((res: Response) => void) | undefined
    let releaseStaleWs: ((res: Response) => void) | undefined
    try {
      await withSseHarness(
        {
          token: 'tok-old',
          onFetch: (path, init) => {
            const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization']
            if (path.startsWith('/api/artifacts/') && auth === 'Bearer tok-old') {
              return new Promise<Response>((resolve) => {
                releaseStaleBlob = resolve
              })
            }
            if (path.includes('/files/content') && auth === 'Bearer tok-old') {
              return new Promise<Response>((resolve) => {
                releaseStaleWs = resolve
              })
            }
            return path.endsWith('/api/ping') ? jsonOk({ ok: true }) : undefined
          },
        },
        async (h) => {
          const providerFetch = globalThis.fetch
          const first = await h.openSnapshot({ bootId: 'boot-auth-refresh', conversations: [conv(1, 'Initial')] })

          let releaseStaleSse: (() => void) | undefined
          let interceptedEvents = false
          const restoreIntercept = stubFetch((input, init) => {
            if (!interceptedEvents && String(input).startsWith('/api/events')) {
              interceptedEvents = true
              return new Promise<Response>((resolve) => {
                releaseStaleSse = () => resolve(new Response('unauthorized', { status: 401 }))
              })
            }
            return providerFetch(input, init)
          })

          try {
            const staleBlobPromise = artifactsApi.fetchBlob('a1')
            const staleWsPromise = conversationsApi.fetchWorkspaceFileBlob(1, 'README.md')
            first.end()
            await h.waitFor(
              () =>
                releaseStaleSse !== undefined &&
                releaseStaleBlob !== undefined &&
                releaseStaleWs !== undefined,
            )

            setStoredToken('tok-fresh')
            releaseStaleBlob!(jsonOk({}, 401))
            releaseStaleWs!(jsonOk({}, 401))
            await assert.rejects(() => staleBlobPromise)
            await assert.rejects(() => staleWsPromise)
            assert.equal(h.store().authenticated, true, '旧纪元二进制请求 401 不得退出登录')

            const q2 = h.queueStream()
            releaseStaleSse!()
            const { stream: second } = await q2.connected()
            second.send(snapFrame({ bootId: 'boot-auth-refresh', seq: 2, conversations: [conv(1, 'StillLoggedIn')] }))
            await h.waitFor((o) => o.sseConnected === true)
            assert.equal(h.store().authenticated, true, '旧纪元 SSE 401 不得退出登录且重连成功')
            const ping = await coreRpc.request<{ ok: boolean }>('GET', '/api/ping')
            assert.equal(ping.ok, true)
            second.end()
          } finally {
            restoreIntercept()
          }
        },
      )
    } finally {
      setStoredToken(null)
    }
  })
})
