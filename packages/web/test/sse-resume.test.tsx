/**
 * Client-side regressions for SSE short-disconnect resume, SWR snapshot reconciliation,
 * config-only plugin updates, sessionDoc re-enable recovery, and auth epoch isolation.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { useConversationSummaries, usePluginClientHost, type ConversationSummariesResult, type PluginClientHostPort } from '@helmx/plugin-client'
import { deferred } from '@helmx/test-kit'
import { UiStateStore } from '@helmx/ui'
import { registerClosableTempDir } from '@helmx/test-kit/node'
import { eventFrame } from './helpers/shell-api.js'
import { afterAll, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeAssistantEntry, makeConversation, makePlugin, makeSnapshotFrame } from './helpers/fixtures.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import { isConfigOnlyPluginChange, patchSseClientTimings, resetSseClientTimings, sseClientTimings } from '../src/lib/live-state.js'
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
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { useHelmxExternalStore } from '../src/lib/store-context.js'
import { WORKSPACE_SCENE_ADDRESS, type WorkspaceSceneSnapshot } from '../src/lib/workspace-scene-model.js'
import { eventStreamResponse, hangingEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { withLiveStore, type mountLiveStore } from './helpers/live-store-harness.js'
import { createQueuedEventStreams } from './helpers/queued-sse.js'
import { archiveQueryResponse, overviewPreview } from './helpers/overview-harness.js'
import { RECENT_CONVERSATION_ROOTS, type ConversationTreeQuery, type HelmxSnapshot } from '@helmx/protocol/browser'

const e = React.createElement

describe('sse-resume', () => {
  beforeAll(() => patchSseClientTimings({ idleTimeoutMs: 150, reconnectBaseMs: 8, reconnectCapMs: 30, reconnectJitterMs: 0 }))
  afterAll(() => resetSseClientTimings())

  const conv = (id: number, title: string, extra?: Record<string, unknown>) => ({
    ...makeConversation(id, { title, cwd: '/tmp', model: 'm', completionSeq: 0, createdAt: 1, updatedAt: 1 }),
    ...extra,
  })
  const snapFrame = (overrides: Record<string, unknown> = {}) => makeSnapshotFrame({ bootId: 'b1', seq: 1, ...(overrides as Partial<HelmxSnapshot>) })
  const resumedFrame = (payload: object) => `event: resumed\ndata: ${JSON.stringify(payload)}\n\n`
  const gapFrame = () => eventFrame(99, { type: 'notification', level: 'info', title: 'gap' })
  const pluginSummary = (id: string, extra?: Record<string, unknown>) => ({ ...makePlugin({ id, name: id }), ...extra })
  const docErr = (message: string, status = 404) => jsonOk({ error: { message } }, status)
  async function disconnect(stream: ControlledEventStream) {
    stream.end()
    await flushMacrotask(30)
  }
  const actDo = async (fn: () => unknown) => { await act(async () => { await fn() }) }
  const slotUi = (pluginId: string, id = 'panel') => ({
    pluginId,
    surface: 'plugin.slot' as const,
    spec: { id, target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Panel' } },
  })

  type Options = {
    hash?: string; token?: string | null; children?: React.ReactNode
    onFetch?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
  }

  async function withSseHarness(options: Options | undefined, run: (h: ReturnType<typeof harness>) => Promise<void>) {
    if (options?.token === null) localStorage.removeItem('helmx:token')
    else localStorage.setItem('helmx:token', options?.token ?? 't1')
    window.history.replaceState(null, '', options?.hash ?? '#/')
    const events = createQueuedEventStreams()
    const fetchedUrls: string[] = []
    try {
      await withFetchStub(async (input, init) => {
        const path = String(input)
        fetchedUrls.push(path)
        if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        const response = options?.onFetch?.(path, init)
        if (response !== undefined) return response
        if (path === '/api/events' || path.startsWith('/api/events?')) return events.respond(path, init?.signal)
        return jsonOk([])
      }, () => withLiveStore(mounted => run(harness(mounted, events, fetchedUrls)), { children: options?.children }), options?.token ?? undefined)
    } finally {
      localStorage.removeItem('helmx:token')
      clearWindowUiStateStorage()
      window.history.replaceState(null, '', '#/')
      resetPluginClientCache()
    }
  }

  function harness(mounted: Awaited<ReturnType<typeof mountLiveStore>>, events: ReturnType<typeof createQueuedEventStreams>, fetchedUrls: string[]) {
    const waitFor = (pred: (store: ReturnType<typeof mounted.store>) => boolean, ms = 15_000) =>
      waitForCondition(() => pred(mounted.store()), ms, 4)
    // Queue the response before disconnecting so even an immediate retry gets the right stream.
    async function reconnect(trigger: () => void | Promise<void>, expectedUrl?: string) {
      const queued = events.queue()
      await trigger()
      const { url, stream } = await queued.connected()
      if (expectedUrl !== undefined) assert.equal(url, expectedUrl)
      return stream
    }
    const openSnapshot = async (overrides: Record<string, unknown> = {}) => {
      const queued = events.queue(snapFrame(overrides))
      await waitFor((snapshot) => snapshot.sseConnected)
      return queued.stream!
    }
    return { reconnect, host: mounted.host, eventsUrls: events.urls, fetchedUrls, queueStream: events.queue, openSnapshot, store: mounted.store, waitFor }
  }

  test('dismisses a prior workflow toast when settlement arrives while viewing that run', async () => {
    const pluginId = 'builtin:workflow'
    const target = { kind: 'screen', pluginId, screenId: 'library', params: { run: 'wf_1' } } as const
    await withSseHarness({ hash: '#/overview' }, async (h) => {
      const stream = await h.openSnapshot({
        plugins: [pluginSummary(pluginId)],
        ui: [{ pluginId, surface: 'screen', spec: { id: 'library', label: 'Workflows', client: { module: 'index.tsx', export: 'Library' } } }],
      })
      const tagged = {
        type: 'notification', level: 'warning', title: 'Waiting for approval',
        tag: 'helmx-wf-run-wf_1', view: 'screen:builtin:workflow/library?run=wf_1', suppressWhenViewing: true,
      }
      const eventNotices = () => h.store().notices.filter((notice) => notice.source === 'event')
      stream.send(eventFrame(2, tagged))
      stream.send(eventFrame(3, { ...tagged, title: 'Other run', tag: 'helmx-wf-run-wf_2', view: 'screen:builtin:workflow/library?run=wf_2' }))
      await h.waitFor(() => eventNotices().length === 2)
      await actDo(() => h.store().openTarget(target))
      assert.deepEqual(h.store().primaryTarget, target)
      stream.send(eventFrame(4, { ...tagged, level: 'info', title: 'Workflow completed' }))
      await h.waitFor(() => eventNotices().length === 1)
      assert.equal(eventNotices()[0]?.title, 'Other run')
    })
  })

  test('applies a split snapshot only after its final frame', async () => {
    await withSseHarness(undefined, async (h) => {
      const { stream } = await h.queueStream().connected()
      await actDo(() => {
        stream.send(snapFrame({ seq: 3, more: true, conversations: [conv(1, 'First')] }))
        stream.send('event: snapshot.part\ndata: ' + JSON.stringify({ seq: 3, conversations: [conv(2, 'Second')] }) + '\n\n')
      })
      assert.equal(h.store().sseConnected, false)
      assert.equal(h.store().conversations.length, 0)
      stream.send('event: snapshot.end\ndata: {"seq":3}\n\n')
      await h.waitFor((o) => o.sseConnected)
      assert.equal(h.store().conversations.length, 2)
      stream.send(eventFrame(4, { type: 'conversation.upsert', conversation: conv(3, 'Live') }))
      await h.waitFor((o) => o.conversations.length === 3)
    })
  })

  test('real Hub HTTP reads stay ahead of buffered SSE creates and converge on later updates', async t => {
    const [{ KernelRuntime }, { seedCoreSkills }, { createPlatform }, { createEnvFabric }, { withLocalSkillHome }, { createHubHandler }] = await Promise.all([
      import('@helmx/kernel'), import('@helmx/kernel/testing'), import('@helmx/platform'),
      import('@helmx/envfabric'), import('@helmx/envfabric/testing'), import('@helmx/hub-http'),
    ])
    let closeKernel: (() => Promise<void>) | undefined
    const dir = await registerClosableTempDir(t, 'helmx-scoped-sse-', async () => { await closeKernel?.() })
    seedCoreSkills(dir)
    const kernel = await KernelRuntime.open({
      dataDir: dir, cwd: dir, externalSkillRoots: [], platform: createPlatform,
      execution: ports => withLocalSkillHome(createEnvFabric(ports), dir),
    })
    closeKernel = () => kernel.close()
    const handle = createHubHandler(kernel)
    const request = (path: string, init?: RequestInit) => handle(new Request(`http://localhost${path}`, init))
    const setup = await request('/api/auth/setup', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: crypto.randomUUID() }),
    })
    assert.equal(setup.status, 200)
    const { token } = await setup.json() as { token: string }
    const releaseOlder = deferred<void>()
    const releaseRest = deferred<void>()
    let hold = false
    let olderThroughSeq = 0
    let scoped!: ConversationSummariesResult
    let setIds!: React.Dispatch<React.SetStateAction<number[]>>
    function Probe() {
      const [ids, updateIds] = React.useState<number[]>([])
      setIds = updateIds
      scoped = useConversationSummaries(ids)
      return null
    }

    const { idleTimeoutMs } = sseClientTimings
    patchSseClientTimings({ idleTimeoutMs: 5000 })
    try {
      await withSseHarness({ token, hash: '#/overview', children: e(Probe), onFetch: (path, init) => {
        if (path.startsWith('/api/conversations?')) return request(path, init)
        if (path !== '/api/events') return
        return request(path, init).then(response => {
          assert.equal(response.status, 200)
          const reader = response.body!.getReader()
          const decoder = new TextDecoder()
          return eventStreamResponse(new ReadableStream<Uint8Array>({
            async pull(controller) {
              const chunk = await reader.read()
              if (chunk.done) { controller.close(); return }
              if (hold) {
                await releaseOlder.promise
                const data = /^data: (.+)$/m.exec(decoder.decode(chunk.value))?.[1]
                if (data && JSON.parse(data).seq > olderThroughSeq) await releaseRest.promise
              }
              controller.enqueue(chunk.value)
            },
            cancel: () => reader.cancel(),
          }))
        })
      } }, async h => {
        await h.waitFor(o => o.sseConnected || o.connectionError !== null)
        assert.equal(h.store().connectionError, null)
        hold = true
        const older = await kernel.conversations.createConversation({ title: 'Older create' })
        const deleted = await kernel.conversations.createConversation({ title: 'Will be deleted' })
        olderThroughSeq = kernel.events.seq
        const newest = await kernel.conversations.updateConversation(older.id, { title: 'Newer HTTP title' })
        await kernel.conversations.deleteConversation(deleted.id)
        await actDo(() => setIds([older.id, deleted.id]))
        await h.waitFor(() => scoped.byId.has(older.id))
        assert.equal(scoped.byId.get(older.id)?.loadError, undefined)
        assert.equal(scoped.byId.get(older.id)?.summary?.title, newest.title)
        assert.deepEqual(scoped.byId.get(deleted.id), { missing: true })

        releaseOlder.resolve()
        await h.waitFor(o => o.conversations.some(c => c.id === deleted.id))
        assert.equal(h.store().conversations.find(c => c.id === older.id)?.title, older.title)
        assert.equal(scoped.byId.get(older.id)?.summary?.stateChangeSeq, newest.stateChangeSeq)
        assert.equal(scoped.byId.get(older.id)?.summary?.title, newest.title)
        assert.deepEqual(scoped.byId.get(deleted.id), { missing: true })

        await kernel.conversations.updateConversation(older.id, { title: 'Later live title' })
        releaseRest.resolve()
        await h.waitFor(() => scoped.byId.get(older.id)?.summary?.title === 'Later live title')
        assert.equal(h.store().conversations.some(c => c.id === deleted.id), false)
        assert.deepEqual(scoped.byId.get(deleted.id), { missing: true })
      })
    } finally {
      releaseOlder.resolve()
      releaseRest.resolve()
      patchSseClientTimings({ idleTimeoutMs })
    }
  })

  test('scoped HTTP summaries survive older same-ID frames in a batch past the HTTP watermark', async () => {
    const newest = conv(8, 'New HTTP title', { stateChangeSeq: 2 })
    const showing = conv(10, 'Status', { stateChangeSeq: 2, status: 'working', doing: 'Reading' })
    const olderStatus = conv(10, 'Status', { stateChangeSeq: 2 })
    const coldOnly = conv(11, 'Read on demand')
    let scoped!: ConversationSummariesResult
    let setIds!: React.Dispatch<React.SetStateAction<number[]>>
    let port!: PluginClientHostPort
    function Probe() {
      const [ids, updateIds] = React.useState<number[]>([])
      setIds = updateIds
      port = usePluginClientHost()
      scoped = useConversationSummaries(ids)
      return null
    }
    let reads = 0
    await withSseHarness({ hash: '#/overview', children: e(Probe), onFetch: path => {
      if (!path.startsWith('/api/conversations?')) return
      reads++
      const params = new URLSearchParams(path.split('?')[1])
      assert.equal(params.get('conversationIds'), '[8,9,10,11,12]')
      assert.equal(params.get('withWatermark'), 'true')
      return jsonOk({ conversations: [newest, showing, coldOnly], watermark: { bootId: 'b1', seq: 5 } })
    } }, async h => {
      const stream = await h.openSnapshot()
      await actDo(() => setIds([8, 9, 10, 11, 12]))
      await h.waitFor(() => scoped.byId.get(11)?.summary?.title === coldOnly.title)
      assert.deepEqual(scoped.byId.get(9), { missing: true })
      assert.deepEqual(h.store().conversations, [])
      const settled = scoped.byId

      stream.send([
        eventFrame(2, { type: 'conversation.upsert', conversation: conv(8, 'Older SSE title', { stateChangeSeq: 1 }) }),
        eventFrame(3, { type: 'conversation.upsert', conversation: conv(9, 'Already gone') }),
        eventFrame(4, { type: 'conversation.upsert', conversation: olderStatus }),
        eventFrame(5, { type: 'conversation.upsert', conversation: conv(8, 'At the HTTP watermark', { stateChangeSeq: 2 }) }),
        eventFrame(6, { type: 'conversation.upsert', conversation: conv(20, 'Unrelated') }),
      ].join(''))
      await h.waitFor(o => o.conversations.some(c => c.id === 20))
      assert.ok(scoped.byId === settled)
      assert.equal(h.store().conversations.find(c => c.id === 8)?.title, 'At the HTTP watermark')
      assert.equal(h.store().conversations.find(c => c.id === 10)?.status, 'idle')

      const observed: string[] = []
      const stop = port.subscribeConversationSummaryState(8, () => {
        const state = port.getConversationSummaryState(8)
        observed.push(state?.summary?.title ?? (state?.missing ? 'missing' : 'pending'))
      })
      try {
        stream.send([
          eventFrame(7, { type: 'conversation.upsert', conversation: conv(8, 'Before deletion') }),
          eventFrame(8, { type: 'conversation.deleted', conversationId: 8 }),
          eventFrame(9, { type: 'conversation.deleted', conversationId: 9 }),
          eventFrame(10, { type: 'conversation.upsert', conversation: olderStatus }),
          eventFrame(11, { type: 'conversation.upsert', conversation: conv(12, 'Created after the read') }),
        ].join(''))
        await h.waitFor(() => scoped.byId.get(12)?.summary?.title === 'Created after the read')
        assert.deepEqual(observed, ['missing'])
        assert.deepEqual(scoped.byId.get(8), { missing: true })
        assert.deepEqual(scoped.byId.get(9), { missing: true })
        assert.deepEqual(scoped.byId.get(10)?.summary, olderStatus)
      } finally { stop() }
      await actDo(() => setIds([]))
      assert.equal(port.getConversationSummaryState(8), undefined)
      assert.equal(port.getConversationSummaryState(11), undefined)
      assert.equal(reads, 1)
    })
  })

  test('scoped reads survive same-boot replay and reject an HTTP watermark from another boot', async () => {
    const before = conv(8, 'HTTP before reconnect')
    const after = conv(9, 'HTTP after restart')
    const fromOtherBoot = conv(9, 'Other boot')
    const newBootReply = deferred<Response>()
    let reads = 0
    let scoped!: ConversationSummariesResult
    let start!: () => void
    function Probe() {
      const [watch, setWatch] = React.useState(false)
      start = () => setWatch(true)
      scoped = useConversationSummaries(watch ? [8, 9] : [])
      return null
    }
    await withSseHarness({ hash: '#/overview', children: e(Probe), onFetch: path => {
      if (!path.startsWith('/api/conversations?')) return
      switch (++reads) {
        case 1: return jsonOk({ conversations: [before, conv(9, 'Cold before restart')], watermark: { bootId: 'b1', seq: 4 } })
        case 2: return newBootReply.promise
        case 3: return jsonOk({ conversations: [after], watermark: { bootId: 'b2', seq: 1 } })
        default: throw new Error('Unexpected scoped read')
      }
    } }, async h => {
      const first = await h.openSnapshot()
      await actDo(start)
      await h.waitFor(() => scoped.byId.get(8)?.summary?.title === before.title)

      const resnapshot = await h.reconnect(first.end, '/api/events?afterSeq=1&bootId=b1')
      resnapshot.send(snapFrame({ seq: 2, conversations: [conv(8, 'Older snapshot')] }))
      await h.waitFor(o => o.sseConnected && o.conversations.some(c => c.id === 8))
      assert.equal(scoped.byId.get(8)?.summary?.title, before.title)

      const replay = await h.reconnect(resnapshot.end, '/api/events?afterSeq=2&bootId=b1')
      replay.send(resumedFrame({ bootId: 'b1', seq: 2, headSeq: 4 }) +
        eventFrame(3, { type: 'conversation.upsert', conversation: conv(8, 'Older replay') }) +
        eventFrame(4, { type: 'conversation.upsert', conversation: conv(21, 'Unrelated') }))
      await h.waitFor(o => o.sseConnected && o.conversations.some(c => c.title === 'Older replay'))
      assert.equal(scoped.byId.get(8)?.summary?.title, before.title)
      assert.equal(reads, 1)

      const restarted = await h.reconnect(replay.end, '/api/events?afterSeq=4&bootId=b1')
      restarted.send(snapFrame({ bootId: 'b2', seq: 0 }))
      await h.waitFor(o => o.kernelBootId === 'b2' && reads === 2)
      assert.deepEqual(scoped.byId.get(8), { missing: true })
      assert.equal(scoped.byId.has(9), false)
      await actDo(() => newBootReply.resolve(jsonOk({ conversations: [fromOtherBoot], watermark: { bootId: 'b1', seq: 99 } })))
      await h.waitFor(() => scoped.byId.get(9)?.loadError !== undefined)
      await actDo(() => scoped.reload())
      await h.waitFor(() => scoped.byId.get(9)?.summary?.title === after.title)
      restarted.send(eventFrame(1, { type: 'conversation.upsert', conversation: conv(21, 'Unrelated') }) +
        eventFrame(2, { type: 'conversation.upsert', conversation: conv(9, 'Current boot live') }))
      await h.waitFor(() => scoped.byId.get(9)?.summary?.title === 'Current boot live')
      assert.equal(reads, 3)
    })
  })

  test('refreshes the asset catalog once per full resync, including a same-boot gap, but skips incremental resume', async () => {
    let skillId = 'before'
    let reads = 0
    await withSseHarness({
      onFetch: (path) => {
        if (path !== '/api/skills') return undefined
        reads++
        return jsonOk([{ id: skillId, name: skillId, references: [] }])
      },
    }, async (h) => {
      const first = await h.openSnapshot()
      const ids = () => h.store().skills.map((skill) => skill.id)
      await h.waitFor(() => ids().includes('before'))
      assert.equal(reads, 1)

      const second = await h.reconnect(first.end)
      second.send(resumedFrame({ bootId: 'b1', seq: 1, headSeq: 1 }))
      await h.waitFor((o) => o.sseConnected)
      assert.equal(reads, 1)

      skillId = 'lead'
      const third = await h.reconnect(second.end)
      third.send(snapFrame({ bootId: 'b2' }))
      await h.waitFor(() => h.store().kernelBootId === 'b2')
      assert.equal(reads, 2)
      await h.waitFor(() => ids().includes('lead'))
      assert.deepEqual(ids(), ['lead'])

      skillId = 'replacement'
      const fourth = await h.reconnect(() => third.send(gapFrame()))
      fourth.send(snapFrame({ bootId: 'b2', seq: 99 }))
      await h.waitFor((o) => o.sseConnected && ids().includes('replacement'))
      assert.deepEqual(ids(), ['replacement'])
      assert.equal(reads, 3)
    })
  })

  test('disconnect resume: dual-credential handshake, replay frame-by-frame, live at headSeq, delayed conversationLives (P1-1), no detail GETs', async () => {
    await withSseHarness(undefined, async (h) => {
      const first = await h.openSnapshot({ bootId: 'b1', seq: 3, conversations: [conv(1, 'Round 1')] })
      assert.equal(h.eventsUrls[0], '/api/events')

      const s2 = await h.reconnect(async () => {
        first.end()
        await h.waitFor(o => !o.sseConnected)
      }, '/api/events?afterSeq=3&bootId=b1')

      // P1-1: resumed.conversationLives withheld until replay catches up to headSeq
      s2.send(resumedFrame({
        bootId: 'b1', seq: 3, headSeq: 8,
        conversationLives: [{ conversationId: 1, status: 'working', updatedAt: Date.now(), text: 'round 2 streaming', thinking: '', tools: [] }],
      }))
      s2.send(eventFrame(4, { type: 'conversation.upsert', conversation: conv(1, 'Round 1', { status: 'done', stateChangeSeq: 2 }) }))
      s2.send(eventFrame(5, { type: 'conversation.upsert', conversation: conv(5, '补发五') }))
      s2.send(eventFrame(6, { type: 'conversation.upsert', conversation: conv(6, '补发六') }))
      await h.waitFor((o) => o.conversations.length === 3)
      assert.equal(h.store().sseConnected, false)
      assert.equal(h.store().conversationLives[1], undefined)

      s2.send(eventFrame(7, { type: 'conversation.upsert', conversation: conv(7, '补发七') }))
      s2.send(eventFrame(8, { type: 'conversation.upsert', conversation: conv(8, '补发八') }))
      await h.waitFor((o) => o.sseConnected)
      assert.equal(h.store().conversations.length, 5)
      assert.equal(h.store().conversationLives[1]?.text, 'round 2 streaming')

      s2.send(eventFrame(9, { type: 'conversation.upsert', conversation: conv(9, '实时九') }))
      await h.waitFor((o) => o.conversations.length === 6)
      assert.equal(h.fetchedUrls.some((u) => u.includes('/api/conversations/')), false)
      await disconnect(s2)
    })
  })

  test('logout/re-auth clears resume credentials; plugin.changed hot reload invalidates cache on live & replay; profile.changed refreshes catalog', async () => {
    const profileLists = [
      [{ id: 'assistant', name: 'person assist' }],
      [{ id: 'assistant', name: 'person assist' }, { id: 'researcher', name: 'Researcher', tags: ['team-a'] }],
    ]
    let profileFetches = 0
    await withSseHarness({
      onFetch: (path) => path === '/api/profiles' ? jsonOk(profileLists[Math.min(profileFetches++, profileLists.length - 1)]) : undefined,
    }, async (h) => {
      const first = await h.openSnapshot({ bootId: 'b1', seq: 1, plugins: [pluginSummary('test:p')] })
      await h.waitFor(() => h.fetchedUrls.filter((u) => u === '/api/profiles').length >= 1)
      const rev0 = getPluginClientCacheRevision('test:p')

      // live plugin.changed invalidates revision
      first.send(eventFrame(2, { type: 'plugin.changed', plugin: pluginSummary('test:p'), ui: [] }))
      await h.waitFor(() => getPluginClientCacheRevision('test:p') !== rev0)
      const rev1 = getPluginClientCacheRevision('test:p')

      // profile.changed upsert + remove
      first.send(eventFrame(3, { type: 'profile.changed', profile: { id: 'researcher', name: 'Researcher', tags: ['team-a'] } }))
      await h.waitFor(() => h.store().profiles.some((p) => p.id === 'researcher'))
      assert.deepEqual(h.store().profiles.find((p) => p.id === 'researcher')?.tags, ['team-a'])
      profileLists.push([{ id: 'assistant', name: 'person assist' }])
      first.send(eventFrame(4, { type: 'profile.changed', profile: { id: 'researcher', name: 'Researcher' }, removed: true }))
      await h.waitFor(() => !h.store().profiles.some((p) => p.id === 'researcher'))

      // replay plugin.changed invalidates revision
      const s2 = await h.reconnect(first.end, '/api/events?afterSeq=4&bootId=b1')
      s2.send(resumedFrame({ bootId: 'b1', seq: 4, headSeq: 5 }))
      s2.send(eventFrame(5, { type: 'plugin.changed', plugin: pluginSummary('test:p'), ui: [] }))
      await h.waitFor(() => getPluginClientCacheRevision('test:p') !== rev1)
      await h.waitFor((o) => o.sseConnected, 3000)

      // logout -> re-auth clears resume credentials (must go full /api/events)
      const s3 = await h.reconnect(async () => {
        await actDo(() => window.dispatchEvent(new Event('helmx:unauthorized')))
        await h.waitFor(o => !o.authenticated)
        await actDo(() => h.store().onAuthenticated('t2'))
      }, '/api/events')
      s3.send(snapFrame({ bootId: 'b1', seq: 5 }))
      await h.waitFor((o) => o.sseConnected)
      await disconnect(s3)
    })
  })

  test.each([
    { name: 'handshake mismatch', phase: 'resume', frame: resumedFrame({ bootId: 'b2', seq: 2, headSeq: 1 }) },
    { name: 'corrupted snapshot apply failure', phase: 'snapshot', frame: snapFrame({ seq: 4, conversations: 'corrupted' }) },
    { name: 'invalid JSON delta frame', phase: 'live', frame: 'event: notification\ndata: {"seq":3,"broken\n\n' },
    { name: 'null-payload snapshot first frame', phase: 'snapshot', frame: 'event: snapshot\ndata: null\n\n', waitForRetry: true },
    { name: 'null-payload resumed control frame', phase: 'resume', frame: 'event: resumed\ndata: null\n\n' },
    { name: 'delta frame missing event field', phase: 'live', frame: 'event: notification\ndata: {"seq":3}\n\n' },
    { name: 'frame sequence gap', phase: 'live', frame: eventFrame(4, { type: 'notification', level: 'info', title: 'skip 3' }) },
  ] as const)('protocol-boundary failure invalidates credentials for full sync: $name', async scenario => {
    await withSseHarness(undefined, async (h) => {
      if (scenario.phase === 'snapshot') {
        h.queueStream(scenario.frame)
        if ('waitForRetry' in scenario) await h.waitFor(() => h.eventsUrls.length >= 2)
      } else {
        const live = await h.openSnapshot({ seq: 2 })
        const stream = scenario.phase === 'resume' ? await h.reconnect(live.end, '/api/events?afterSeq=2&bootId=b1') : live
        stream.send(scenario.frame)
      }
      await h.waitFor((o) => !o.sseConnected)
      const { url, stream } = await h.queueStream().connected()
      assert.equal(url, '/api/events')
      stream.send(snapFrame({ bootId: 'b2', seq: 5, conversations: [conv(1, '恢复')] }))
      await h.waitFor((o) => o.sseConnected && o.conversations.length === 1)
    })
  })

  test('transient conversation.live / live.delta (LCP patch + rev mismatch full resync) & serverTime calibration', async () => {
    const { resetServerClock, serverNow } = await import('../src/lib/server-clock.js')
    resetServerClock()
    try {
      await withSseHarness(undefined, async (h) => {
        const first = await h.openSnapshot({ seq: 5, serverTime: Date.now() - 10_000, conversations: [conv(1, '流式', { status: 'working' })] })
        assert.ok(Math.abs(Date.now() - serverNow() - 10_000) < 1500)

        first.send(`event: conversation.live\ndata: ${JSON.stringify({ live: { conversationId: 1, text: 'hello', tools: [], generation: { taskId: 3, attempt: 1, message: { content: [{ type: 'text', text: 'hello' }], usage: { output: 5 } } }, updatedAt: 100, rev: 1 } })}\n\n`)
        await h.waitFor(() => h.store().conversationLives[1]?.text === 'hello')

        first.send(`event: conversation.live.delta\ndata: ${JSON.stringify({ delta: { conversationId: 1, baseRev: 1, rev: 2, updatedAt: 150, text: [5, ' world'], generation: { mode: 'patch', taskId: 3, attempt: 1, blocks: [{ op: 'text', patch: [5, ' world'] }], usage: { output: 8 } } } })}\n\n`)
        await h.waitFor(() => h.store().conversationLives[1]?.text === 'hello world')
        assert.deepEqual([h.store().conversationLives[1]?.rev, h.store().conversationLives[1]?.generation?.message?.usage?.output], [2, 8])

        // live does not advance durable seq
        first.send(eventFrame(6, { type: 'conversation.upsert', conversation: conv(1, '流式', { status: 'working', stateChangeSeq: 2 }) }))
        await h.waitFor(() => h.store().conversations[0]?.stateChangeSeq === 2)

        resetServerClock()
        const s2 = await h.reconnect(first.end, '/api/events?afterSeq=6&bootId=b1')
        s2.send(resumedFrame({ bootId: 'b1', seq: 6, headSeq: 6, serverTime: Date.now() + 8_000, conversationLives: [{ conversationId: 1, text: '断线重连后最新', tools: [], updatedAt: 200, rev: 2 }] }))
        await h.waitFor((o) => o.sseConnected && h.store().conversationLives[1]?.text === '断线重连后最新')
        assert.ok(Math.abs(serverNow() - Date.now() - 8_000) < 1500)

        // baseRev mismatch forces full resync
        const s3 = await h.reconnect(() => s2.send(`event: conversation.live.delta\ndata: ${JSON.stringify({ delta: { conversationId: 1, baseRev: 99, rev: 100, updatedAt: 210, text: [0, 'corrupt'] } })}\n\n`), '/api/events')
        s3.send(snapFrame({ seq: 7, conversations: [conv(1, '流式', { status: 'working' })], conversationLives: [{ conversationId: 1, text: 'recovered', tools: [], updatedAt: 250, rev: 10 }] }))
        await h.waitFor((o) => o.sseConnected && h.store().conversationLives[1]?.text === 'recovered')
        await disconnect(s3)
      })
    } finally {
      resetServerClock()
    }
  })

  test('rejecting a corrupt snapshot leaves live plugin styles and subscriptions intact until a valid snapshot replaces them', async () => {
    const pluginId = 'test:retained'
    const key = { pluginId, conversationId: 1, docName: 'status' }
    const active = pluginSummary(pluginId, { clientHashes: { 'index.tsx': 'v1' } })
    const Panel = () => null
    seedPluginClientModule(pluginId, 'index.tsx', { Panel, __helmxClientCss: '.retained{}' }, 'v1')
    await withSseHarness({ onFetch: (path, init) => path.startsWith('/api/session-docs/events')
      ? eventStreamResponse(hangingEventStream(() => {}, { signal: init?.signal })) : undefined }, async h => {
      const first = await h.openSnapshot({ plugins: [active], conversations: [conv(1, 'Keep')] })
      const style = document.querySelector('style[data-helmx-plugin-css="test:retained::index.tsx"]')
      const off = subscribeSessionDoc(key, () => {})
      try {
        const bad = await h.reconnect(first.end)
        const next = await h.reconnect(() => bad.send(snapFrame({ pluginDocs: [null] })), '/api/events')
        assert.ok(style?.isConnected)
        assert.equal(getCachedClientComponent(pluginId, 'index.tsx', 'Panel', 'v1'), Panel)
        assert.equal(getSessionDocState(key).error, undefined)
        next.send(snapFrame({ bootId: 'b2' }))
        await h.waitFor(s => s.kernelBootId === 'b2')
        assert.equal(style.isConnected, false)
        assert.match(getSessionDocState(key).error ?? '', /Conversation 1 deleted/)
      } finally { off() }
    })
  })

  test('refreshes an overview preview after a full reconnect and preserves unread status', async () => {
    const [{ ConversationOverview }, { ConversationPreviews }] = await Promise.all([
      import('../src/overview/ConversationOverview.js'),
      import('../src/conversation/ConversationPreviews.js'),
    ])
    let seq = 1
    let patches = 0
    const current = () => conv(1, 'Running report', { unread: true, stateChangeSeq: seq, lastEntryId: seq })
    const detail = () => ({ ...current(), entries: [makeAssistantEntry(`Report version ${seq}`, { id: seq })] })
    await withSseHarness({
      hash: '#/overview',
      children: e(ConversationPreviews, { children: e(ConversationOverview) }),
      onFetch: (path, init) => {
        if (path === '/api/conversations/query') {
          const input = JSON.parse(String(init?.body)) as ConversationTreeQuery
          return jsonOk(archiveQueryResponse(input, { conversations: [current()], bootId: seq === 1 ? 'b1' : 'b2', seq }))
        }
        if (init?.method === 'PATCH' && path === '/api/conversations/1') patches++
        if (path === '/api/conversations/1' || path.startsWith('/api/conversations/1?')) return jsonOk(detail())
      },
    }, async h => {
      const first = await h.openSnapshot({ conversations: [current()] })
      await h.waitFor(() => !!h.host.querySelector('.overview-card-open'))
      await actClick(h.host.querySelector('.overview-card-open'))
      await h.waitFor(() => !!overviewPreview()?.textContent?.includes('Report version 1'))
      seq++
      const resumed = await h.reconnect(() => first.send(gapFrame()))
      resumed.send(snapFrame({ bootId: 'b2', conversations: [current()] }))
      await h.waitFor(s => s.kernelBootId === 'b2' && !!overviewPreview()?.textContent?.includes('Report version 2'))
      assert.equal(window.location.hash, '#/overview')
      assert.equal(patches, 0)
      assert.equal(h.store().conversations[0]?.unread, true)
    })
  })

  test('snapshot retries a failed artifact refresh even when the detail already matches the latest summary', async () => {
    let seq = 1
    let reads = 0
    const current = () => conv(1, 'SWR', { stateChangeSeq: seq, lastEntryId: seq })
    await withSseHarness({
      hash: '#/c/1',
      onFetch: path => {
        if (path === '/api/conversations/1/artifacts') {
          reads++
          return reads === 2 ? docErr('temporary failure', 500) : jsonOk([{ id: `v${seq}` }])
        }
        if (path.startsWith('/api/conversations/1')) return jsonOk({ ...current(), entries: [] })
      },
    }, async h => {
      const first = await h.openSnapshot({ conversations: [current()] })
      await h.waitFor(s => s.conversationArtifacts[1]?.[0]?.id === 'v1' && s.conversationDetails[1]?.stateChangeSeq === 1)
      seq++
      const second = await h.reconnect(() => first.send(gapFrame()))
      second.send(snapFrame({ bootId: 'b2', conversations: [current()] }))
      await h.waitFor(s => reads === 2 && s.conversationDetails[1]?.stateChangeSeq === 2)
      assert.equal(h.store().conversationArtifacts[1]?.[0]?.id, 'v1')
      const third = await h.reconnect(() => second.send(gapFrame()))
      third.send(snapFrame({ bootId: 'b3', conversations: [current()] }))
      await h.waitFor(s => s.kernelBootId === 'b3')
      assert.equal(reads, 3)
      await h.waitFor(s => s.conversationArtifacts[1]?.[0]?.id === 'v2')
    })
  })

  test('snapshot reconnect SWR keepalive, incremental plugin cache/loadErrors reconciliation, and deep-link preservation', async () => {
    // 1. Incremental plugin cache & loadErrors on snapshot reconnect
    const KeepPanel = () => null
    seedPluginClientModule('keep:p', 'index.tsx', { Panel: KeepPanel, __helmxClientCss: '.keep{}' }, 'hash-keep')
    seedPluginClientModule('chg:p', 'index.tsx', { Panel: () => null, __helmxClientCss: '.old{}' }, 'hash-old')
    const [keepRev0, chgRev0] = [getPluginClientCacheRevision('keep:p'), getPluginClientCacheRevision('chg:p')]

    let detailCalls = 0
    let artifactCalls = 0
    let failNextDetail = false
    let serverLastEntryId = 10
    let serverStateChangeSeq = 2
    const snapConv = () => conv(1, 'SWR 会话', { stateChangeSeq: serverStateChangeSeq, lastEntryId: serverLastEntryId })

    await withSseHarness({
      hash: '#/c/1',
      onFetch: (path) => {
        if (path.includes('/docs/info')) return docErr('doc error')
        if (/^\/api\/conversations\/1(\?.*)?$/.test(path)) {
          detailCalls++
          return failNextDetail ? docErr('transient 500', 500) : jsonOk({
            ...snapConv(),
            entries: [{ id: 1, kind: 'helmx.input', data: { text: 'hello' } }, ...(serverLastEntryId > 10 ? [{ id: serverLastEntryId, kind: 'pi.assistant' }] : [])],
          })
        }
        if (path === '/api/conversations/1/artifacts') {
          artifactCalls++
          return jsonOk([{ id: 'art-1', conversationId: 1, name: 'a.txt', mimeType: 'text/plain', size: 1, createdAt: 1 }])
        }
        return undefined
      },
    }, async (h) => {
      const first = await h.openSnapshot({
        conversations: [snapConv()],
        plugins: [
          pluginSummary('keep:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
          pluginSummary('chg:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-old' } }),
        ],
      })
      await h.waitFor(() => h.store().conversationDetails[1]?.entries.length === 1 && (h.store().conversationArtifacts[1]?.length ?? 0) === 1)
      await actDo(async () => { await h.store().ensurePluginDoc('keep:p', 'info'); await h.store().ensurePluginDoc('chg:p', 'info') })

      const reconnectSnap = async (prev: ControlledEventStream, bootId: string, plugins?: unknown[]) => {
        const stream = await h.reconnect(() => prev.send(gapFrame()))
        stream.send(snapFrame({ bootId, conversations: [snapConv()], ...(plugins ? { plugins } : {}) }))
        return stream
      }

      const s2 = await reconnectSnap(first, 'b2', [
        pluginSummary('keep:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
        pluginSummary('chg:p', { status: 'active', clientHashes: { 'index.tsx': 'hash-new' } }),
      ])
      await h.waitFor((o) => o.sseConnected && h.store().kernelBootId === 'b2')
      await flushMacrotask(40)
      assert.deepEqual([detailCalls, artifactCalls], [1, 1])
      assert.equal(getCachedClientComponent('keep:p', 'index.tsx', 'Panel', 'hash-keep'), KeepPanel)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]') !== null)
      assert.equal(getPluginClientCacheRevision('keep:p'), keepRev0)
      assert.ok(h.store().loadErrors['doc:keep:p/info'] !== undefined)
      assert.equal(getCachedClientComponent('chg:p', 'index.tsx', 'Panel'), undefined)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="chg:p::index.tsx"]') === null)
      assert.notEqual(getPluginClientCacheRevision('chg:p'), chgRev0)
      assert.equal(h.store().loadErrors['doc:chg:p/info'], undefined)

      serverStateChangeSeq = 3; serverLastEntryId = 11; failNextDetail = true
      const s3 = await reconnectSnap(s2, 'b3')
      await h.waitFor(() => h.store().kernelBootId === 'b3' && detailCalls === 2)
      await flushMacrotask(40)
      assert.equal(h.store().conversationDetails[1]?.entries.length, 1)
      assert.equal(h.store().loadErrors['conversation:1'], undefined)

      failNextDetail = false
      const s4 = await reconnectSnap(s3, 'b4')
      await h.waitFor(() => h.store().conversationDetails[1]?.entries.length === 2)
      assert.deepEqual([detailCalls, h.store().conversationDetails[1]?.entries[1]?.id], [3, 11])
      await disconnect(s4)
    })

    // 2. Unseen deep-link preserved honestly on initial snapshot
    await withSseHarness({
      token: null, hash: '#/c/999',
      onFetch: (path) => path.startsWith('/api/conversations/999') ? jsonOk({ error: { code: 'not_found', message: 'missing' } }, 404) : undefined,
    }, async (h) => {
      const first = await h.openSnapshot({ bootId: 'boot-deep', conversations: [conv(1, 'Existing')] })
      assert.deepEqual(h.store().primaryTarget, { kind: 'conversation', conversationId: 999 })
      first.end()
    })
  })

  test('isConfigOnlyPluginChange & config-only plugin.changed preserves module/CSS/docs/React state/failedDocs/inflight requests', async () => {
    const basePlugin = pluginSummary('cfg:unit', { status: 'active' as const, clientHashes: { 'index.tsx': 'h1' }, publicConfig: { slidingWindowMs: 1_500, nested: { a: 1, b: true } } })
    const baseUi = [slotUi('cfg:unit', 'badge')]
    const plain = pluginSummary('cfg:unit')
    const cases: Array<[typeof basePlugin | undefined, typeof baseUi, typeof basePlugin, typeof baseUi, boolean]> = [
      [undefined, [], basePlugin, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, publicConfig: { slidingWindowMs: 2_500, nested: { a: 1, b: true } } }, baseUi, true],
      [{ ...plain, clientHashes: { 'index.tsx': 'h1' } }, baseUi, { ...basePlugin, publicConfig: { slidingWindowMs: 1_500 } }, baseUi, true],
      [basePlugin, baseUi, { ...plain, status: 'active', clientHashes: { 'index.tsx': 'h1' } }, baseUi, true],
      [{ ...plain, publicConfig: { slidingWindowMs: 1_500 } }, [], { ...plain, publicConfig: { slidingWindowMs: 2_500 } }, [], true],
      [basePlugin, baseUi, { ...basePlugin, publicConfig: { nested: { b: true, a: 1 }, slidingWindowMs: 1_500 } }, baseUi, false],
      [plain, [], plain, [], false],
      [basePlugin, baseUi, { ...basePlugin, enabled: false, status: 'disabled', publicConfig: { slidingWindowMs: 2_500 } }, [], false],
      [basePlugin, baseUi, { ...basePlugin, status: 'failed', publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [{ ...basePlugin, enabled: false, status: 'disabled' }, [], { ...basePlugin, publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, clientHashes: { 'index.tsx': 'h2' }, publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, version: '1.0.1', publicConfig: { slidingWindowMs: 2_500 } }, baseUi, false],
      [basePlugin, baseUi, { ...basePlugin, publicConfig: { slidingWindowMs: 2_500 } }, [slotUi('cfg:unit', 'badge2')], false],
    ]
    for (const [prev, prevUi, next, nextUi, expected] of cases) assert.equal(isConfigOnlyPluginChange(prev, prevUi, next, nextUi), expected)

    const { PluginSlot, usePluginConfig, usePluginDoc } = await import('@helmx/plugin-client')
    let mountCount = 0
    function ConfigPanel(): React.ReactNode {
      const [mountId] = React.useState(() => ++mountCount)
      const [clicks, setClicks] = React.useState(0)
      const cfg = usePluginConfig<{ mode?: string; limit?: number }>()
      const statusDoc = usePluginDoc<{ ready?: boolean }>('status')
      return e('div', { className: 'cfg-live-panel' },
        e('span', { 'data-testid': 'cfg-state' }, `m=${mountId};c=${clicks};mode=${cfg.mode ?? 'u'};lim=${cfg.limit ?? 0};doc=${statusDoc?.ready ? 'ok' : 'no'}`),
        e('button', { type: 'button', onClick: () => setClicks((n) => n + 1) }, 'inc'))
    }
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    seedPluginClientModule('cfg:p', 'index.tsx', { Panel: ConfigPanel, __helmxClientCss: '.cfg-live-panel { color: rgb(1, 2, 3); }' }, 'hash-1')
    const rev0 = getPluginClientCacheRevision('cfg:p')
    const style0 = document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]')!
    const uiContrib = slotUi('cfg:p')
    const active = (publicConfig: Record<string, unknown>, hash = 'hash-1') => pluginSummary('cfg:p', { status: 'active' as const, clientHashes: { 'index.tsx': hash }, publicConfig })
    const v2Code = 'export const __helmxClientCss = ".cfg-live-panel { color: rgb(4, 5, 6); }";\nexport function Panel() { return globalThis.__helmx_shared_react.createElement("div", { className: "cfg-live-panel" }, "reloaded-v2"); }\n'
    let missingCalls = 0
    let slowCalls = 0
    let resolveSlow: ((res: Response) => void) | undefined

    try {
      await withSseHarness({
        children: e(PluginSlot, { ownerPluginId: 'builtin:composer', name: 'status' }),
        onFetch: (path) => {
          if (path.startsWith('/api/plugins/cfg%3Ap/client.mjs')) {
            return path.includes('hash=hash-2') ? new Response(v2Code, { status: 200, headers: { 'x-helmx-client-hash': 'hash-2' } }) : new Response('unexpected', { status: 500 })
          }
          if (path === '/api/plugins/cfg%3Ap/docs/missing') { missingCalls++; return docErr('missing') }
          if (path === '/api/plugins/cfg%3Ap/docs/slow') { slowCalls++; return new Promise<Response>((r) => { resolveSlow = r }) }
          return undefined
        },
      }, async (h) => {
        let seq = 0
        URL.createObjectURL = () => `data:text/javascript;base64,${Buffer.from(v2Code).toString('base64')}#cfg-v2-${++seq}`
        URL.revokeObjectURL = () => {}
        const cfgText = () => h.host.querySelector('[data-testid="cfg-state"]')?.textContent
        const countUrls = (prefix: string) => h.fetchedUrls.filter((u) => u.startsWith(prefix)).length

        const first = await h.openSnapshot({ plugins: [active({ mode: 'init', limit: 1 })], ui: [uiContrib], pluginDocs: [{ pluginId: 'cfg:p', name: 'status', value: { ready: true } }] })
        await h.waitFor(() => cfgText() === 'm=1;c=0;mode=init;lim=1;doc=ok')
        await actClick(h.host.querySelector('button'))

        // Seed failedDoc + inflight doc before config-only event
        await actDo(() => h.store().ensurePluginDoc('cfg:p', 'missing'))
        const errBefore = h.store().loadErrors['doc:cfg:p/missing']
        const inflightSlow = h.store().ensurePluginDoc('cfg:p', 'slow')
        await h.waitFor(() => resolveSlow !== undefined)
        const profilesBefore = h.fetchedUrls.filter((u) => u === '/api/profiles').length

        // 1. live config-only
        first.send(eventFrame(2, { type: 'plugin.changed', plugin: active({ mode: 'turbo', limit: 42 }), ui: [uiContrib] }))
        await h.waitFor(() => cfgText() === 'm=1;c=1;mode=turbo;lim=42;doc=ok')
        assert.deepEqual([mountCount, getPluginClientCacheRevision('cfg:p'), countUrls('/api/plugins/cfg%3Ap/client.mjs'), h.fetchedUrls.filter((u) => u === '/api/profiles').length], [1, rev0, 0, profilesBefore])
        assert.ok(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]') === style0)
        assert.equal(h.store().loadErrors['doc:cfg:p/missing'], errBefore)
        await actDo(() => h.store().ensurePluginDoc('cfg:p', 'missing'))
        assert.equal(missingCalls, 1)

        const dedupSlow = h.store().ensurePluginDoc('cfg:p', 'slow')
        assert.equal(slowCalls, 1)
        await actDo(async () => {
          resolveSlow!(jsonOk({ value: { loaded: true } }))
          assert.deepEqual(await Promise.all([inflightSlow, dedupSlow]), [{ loaded: true }, { loaded: true }])
        })

        // 2. resume-replay config-only
        const s2 = await h.reconnect(first.end)
        s2.send(resumedFrame({ bootId: 'b1', seq: 2, headSeq: 3 }))
        s2.send(eventFrame(3, { type: 'plugin.changed', plugin: active({ mode: 'resumed', limit: 99 }), ui: [uiContrib] }))
        await h.waitFor((o) => o.sseConnected && cfgText() === 'm=1;c=1;mode=resumed;lim=99;doc=ok')
        assert.ok(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]') === style0)

        // 3. snapshot config-only
        const s3 = await h.reconnect(() => s2.send(gapFrame()))
        s3.send(snapFrame({ bootId: 'b2', plugins: [active({ mode: 'snap', limit: 77 })], ui: [uiContrib], pluginDocs: [{ pluginId: 'cfg:p', name: 'status', value: { ready: true } }] }))
        await h.waitFor((o) => o.sseConnected && cfgText() === 'm=1;c=1;mode=snap;lim=77;doc=ok')
        assert.equal(mountCount, 1)

        // 4. hash change evicts & reloads v2
        s3.send(eventFrame(2, { type: 'plugin.changed', plugin: active({ mode: 'reloaded', limit: 100 }, 'hash-2'), ui: [uiContrib] }))
        await h.waitFor(() => h.host.textContent?.includes('reloaded-v2') === true)
        assert.equal(style0.isConnected, false)
        assert.equal(document.querySelector('style[data-helmx-plugin-css="cfg:p::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'), 'hash-2')
        assert.equal(countUrls('/api/plugins/cfg%3Ap/client.mjs?module=index.tsx&hash=hash-2'), 1)
        await disconnect(s3)
      })
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  test.each(['success', 'error'])('a pushed document supersedes the late %s of a forced refresh', async outcome => {
    const pluginId = 'test:docs'
    const key = `${pluginId}/state`
    const read = deferred<Response>()
    await withSseHarness({ onFetch: path => path === '/api/plugins/test%3Adocs/docs/state' ? read.promise : undefined }, async h => {
      const stream = await h.openSnapshot({ plugins: [pluginSummary(pluginId)] })
      const pending = h.store().retryPluginDoc(pluginId, 'state')
      stream.send(eventFrame(2, { type: 'plugin.doc.updated', doc: { pluginId, name: 'state', value: 'new' } }))
      await h.waitFor(s => s.pluginDocs[key] === 'new')
      read.resolve(outcome === 'error' ? docErr('old') : jsonOk({ value: 'old' }))
      await actDo(() => pending)
      assert.equal(h.store().pluginDocs[key], 'new')
      assert.equal(h.store().loadErrors[`doc:${key}`], undefined)
      assert.ok(!h.store().notices.some(n => n.body?.includes('old')))
    })
  })

  test('plugin.changed inflight rejection, non-config-only doc/loadErrors clearing, and syncPlugins full reconciliation', async () => {
    // Part A: inflight rejection + non-config-only loadErrors clearing + ensurePluginDoc failed plugin skip
    const fetchResolvers = new Map<string, (res: Response) => void>()
    const moduleRes = (css: string, hash: string) => new Response(`export const __helmxClientCss = "${css}"\nexport function Panel() { return null }\n`, { status: 200, headers: { 'x-helmx-client-hash': hash } })
    let targetDocCalls = 0
    let otherDocCalls = 0
    let targetSucceeds = false

    await withSseHarness({
      onFetch: (path) => {
        const m = /^\/api\/plugins\/([^/]+)\/client\.mjs/.exec(path)
        const pid = m ? decodeURIComponent(m[1]!) : ''
        if (pid === 'race:p' || pid === 'fail:p' || pid === 'dis:p') return new Promise<Response>((r) => { fetchResolvers.set(pid, r) })
        if (path === '/api/plugins/target%3Ap/docs/info') { targetDocCalls++; return targetSucceeds ? jsonOk({ value: { ok: targetDocCalls } }) : docErr('target fail', 500) }
        if (path === '/api/plugins/other%3Ap/docs/info') { otherDocCalls++; return docErr('other fail', 500) }
        if (path === '/api/plugins/fail%3Ap/docs/info') return jsonOk({ value: { leaked: true } })
        return undefined
      },
    }, async (h) => {
      const active = (id: string, extra?: Record<string, unknown>) => pluginSummary(id, { version: '1.0.0', status: 'active' as const, clientHashes: { 'index.tsx': 'h1' }, publicConfig: { v: 1 }, ...extra })
      for (const [id, css] of [['dis:p', '.dis{}'], ['fail:p', '.fail{}'], ['rem:p', '.rem{}']] as const) {
        seedPluginClientModule(id, 'index.tsx', { Panel: () => null, __helmxClientCss: css }, 'h1')
      }
      const first = await h.openSnapshot({ plugins: ['race:p', 'dis:p', 'fail:p', 'rem:p', 'target:p', 'other:p'].map((id) => active(id)) })

      // Safe config-only keeps inflight load alive
      const safe = loadPluginClientModule('race:p', 'index.tsx', 'h1')
      await h.waitFor(() => fetchResolvers.has('race:p'))
      const raceRev0 = getPluginClientCacheRevision('race:p')
      first.send(eventFrame(2, { type: 'plugin.changed', plugin: active('race:p', { publicConfig: { v: 2 } }), ui: [] }))
      await h.waitFor(() => (h.store().plugins.find((p) => p.id === 'race:p')?.publicConfig as { v?: number } | undefined)?.v === 2)
      assert.equal(getPluginClientCacheRevision('race:p'), raceRev0)
      fetchResolvers.get('race:p')!(moduleRes('.race{}', 'h1'))
      fetchResolvers.delete('race:p')
      assert.equal((await safe).contentHash, 'h1')

      // Hash/failed/disabled evict & reject late inflight
      const assertEvicted = async (id: string, hash: string, seq: number, patch: Record<string, unknown>) => {
        const rev0 = getPluginClientCacheRevision(id)
        const pending = loadPluginClientModule(id, 'index.tsx', hash)
        await h.waitFor(() => fetchResolvers.has(id))
        first.send(eventFrame(seq, { type: 'plugin.changed', plugin: active(id, patch), ui: [] }))
        await h.waitFor(() => getPluginClientCacheRevision(id) !== rev0)
        assert.equal(getCachedClientComponent(id, 'index.tsx', 'Panel'), undefined)
        fetchResolvers.get(id)!(moduleRes('.stale{}', hash))
        fetchResolvers.delete(id)
        await assert.rejects(pending, (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
        assert.ok(document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null)
        return getPluginClientCacheRevision(id)
      }
      await assertEvicted('race:p', 'h2-p', 3, { clientHashes: { 'index.tsx': 'h3' } })
      await assertEvicted('fail:p', 'h2-f', 4, { enabled: true, status: 'failed', clientHashes: undefined })
      const disRev1 = await assertEvicted('dis:p', 'h2-d', 5, { enabled: false, status: 'disabled', clientHashes: undefined })

      // Re-enable bumps revision & refreshes profiles; ensurePluginDoc does not store for status=failed
      const profBefore = h.fetchedUrls.filter((u) => u === '/api/profiles').length
      first.send(eventFrame(6, { type: 'plugin.changed', plugin: active('dis:p'), ui: [] }))
      await h.waitFor(() => getPluginClientCacheRevision('dis:p') !== disRev1 && h.fetchedUrls.filter((u) => u === '/api/profiles').length > profBefore)
      assert.deepEqual(await act(async () => h.store().ensurePluginDoc('fail:p', 'info')), { leaked: true })
      assert.equal(h.store().pluginDocs['fail:p/info'], undefined)

      // Non-config-only transitions clear target loadErrors/failedDocs without touching other:p
      await actDo(async () => { await h.store().ensurePluginDoc('target:p', 'info'); await h.store().ensurePluginDoc('other:p', 'info') })
      first.send(eventFrame(7, { type: 'plugin.changed', plugin: active('target:p', { version: '1.1.0' }), ui: [] }))
      await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.version === '1.1.0')
      assert.deepEqual([h.store().loadErrors['doc:target:p/info'], h.store().loadErrors['doc:other:p/info'] !== undefined], [undefined, true])
      await actDo(async () => { await h.store().ensurePluginDoc('other:p', 'info'); await h.store().ensurePluginDoc('target:p', 'info') })
      assert.deepEqual([otherDocCalls, targetDocCalls], [1, 2])

      targetSucceeds = true
      first.send(eventFrame(8, { type: 'plugin.changed', plugin: active('target:p', { version: '1.1.0', clientHashes: { 'index.tsx': 'h2' } }), ui: [] }))
      await h.waitFor(() => h.store().plugins.find((p) => p.id === 'target:p')?.clientHashes?.['index.tsx'] === 'h2')
      await actDo(() => h.store().ensurePluginDoc('target:p', 'info'))
      assert.deepEqual(h.store().pluginDocs['target:p/info'], { ok: 3 })

      targetSucceeds = false
      for (const [seq, patch] of [[9, { version: '1.2.0', clientHashes: { 'index.tsx': 'h2' } }], [10, { version: '1.2.0', status: 'failed' }], [11, { version: '1.2.0', status: 'active' }], [12, { version: '1.2.0', enabled: false, status: 'disabled' }]] as const) {
        first.send(eventFrame(seq, { type: 'plugin.changed', plugin: active('target:p', patch), ui: [] }))
        await flushMacrotask(15)
        if (seq === 9 || seq === 11) await actDo(() => h.store().ensurePluginDoc('target:p', 'info'))
        else assert.equal(h.store().loadErrors['doc:target:p/info'], undefined)
      }
      first.send(eventFrame(13, { type: 'plugin.doc.updated', doc: { pluginId: 'other:p', name: 'info', value: { pushed: true } } }))
      await h.waitFor(() => h.store().pluginDocs['other:p/info'] !== undefined)
      assert.equal(h.store().loadErrors['doc:other:p/info'], undefined)

      // Identical syncPlugins preserves ref
      const ref0 = h.store().plugins
      await actDo(() => h.store().syncPlugins(ref0))
      assert.equal(h.store().plugins, ref0)
      await disconnect(first)
    })

    // Part B: syncPlugins reconciles client cache, UI, pluginDocs, loadErrors, and sessionDocs
    resetSessionDocSubscriptions()
    const { PluginSlot } = await import('@helmx/plugin-client')
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    const KeepPanel = () => e('div', { 'data-testid': 'keep-panel' }, 'keep-v1')
    const allIds = ['keep:p', 'hash:p', 'fail:p', 'dis:p', 'rem:p'] as const
    const seeds = [
      ['keep:p', KeepPanel, '.keep{}', 'h-keep'],
      ['hash:p', () => e('div', { 'data-testid': 'hash-panel' }, 'hash-v1'), '.hash{}', 'h-old'],
      ['fail:p', () => e('div', { 'data-testid': 'fail-panel' }, 'fail-v1'), '.fail{}', 'h-fail'],
      ['dis:p', () => e('div', { 'data-testid': 'dis-panel' }, 'dis-v1'), '.dis{}', 'h-dis'],
      ['rem:p', () => e('div', { 'data-testid': 'rem-panel' }, 'rem-v1'), '.rem{}', 'h-rem'],
    ] as const
    for (const [id, Panel, css, hash] of seeds) seedPluginClientModule(id, 'index.tsx', { Panel, __helmxClientCss: css }, hash)
    const [revKeep0, revHash0, revFail0, revDis0, revRem0] = seeds.map(([id]) => getPluginClientCacheRevision(id))
    const hashV2Code = 'export const __helmxClientCss = ".hash{color:#999}";\nexport function Panel() { return globalThis.__helmx_shared_react.createElement("div", { "data-testid": "hash-panel" }, "hash-v2"); }\n'
    let hashErrCalls = 0
    let keepErrCalls = 0
    let hashRecovers = false
    const subs = ['keep:p', 'fail:p', 'dis:p', 'rem:p'].map((pluginId) => subscribeSessionDoc({ pluginId, docName: 'runs', conversationId: 1 }, () => {}))

    try {
      await withSseHarness({
        children: e(PluginSlot, { ownerPluginId: 'builtin:composer', name: 'status' }),
        onFetch: (path, init) => {
          if (path.startsWith('/api/session-docs/events')) return eventStreamResponse(hangingEventStream(() => {}, { signal: init?.signal }))
          if (path === '/api/plugins/hash%3Ap/client.mjs?module=index.tsx&hash=h-new') return new Response(hashV2Code, { status: 200, headers: { 'x-helmx-client-hash': 'h-new' } })
          if (path === '/api/plugins/hash%3Ap/docs/missing') { hashErrCalls++; return hashRecovers ? jsonOk({ value: { recovered: true } }) : docErr('missing') }
          if (path === '/api/plugins/keep%3Ap/docs/missing') { keepErrCalls++; return docErr('missing') }
          if (path.endsWith('/docs/missing')) return docErr('missing')
          return undefined
        },
      }, async (h) => {
        URL.createObjectURL = () => `data:text/javascript;base64,${Buffer.from(hashV2Code).toString('base64')}#sync-v2`
        URL.revokeObjectURL = () => {}
        const mk = (id: string, hash: string, extra?: Record<string, unknown>) => pluginSummary(id, { status: 'active' as const, clientHashes: { 'index.tsx': hash }, publicConfig: { v: 1 }, ...extra })
        const initial = [mk('keep:p', 'h-keep'), mk('hash:p', 'h-old'), mk('fail:p', 'h-fail'), mk('dis:p', 'h-dis'), mk('rem:p', 'h-rem')]
        const first = await h.openSnapshot({
          plugins: initial,
          ui: allIds.map((id) => slotUi(id, `${id}-panel`)),
          pluginDocs: allIds.map((id) => ({ pluginId: id, name: 'info', value: { v: id } })),
        })
        await h.waitFor(() => h.host.querySelector('[data-testid="hash-panel"]')?.textContent === 'hash-v1')
        await actDo(() => Promise.all(allIds.map((id) => h.store().ensurePluginDoc(id, 'missing'))))

        // Config-only syncPlugins keeps refs & failedDocs
        const uiRef = h.store().uiContributions
        const docsRef = h.store().pluginDocs
        const keepStyle = document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]')
        await actDo(() => h.store().syncPlugins([mk('keep:p', 'h-keep', { publicConfig: { v: 2 } }), ...initial.slice(1)]))
        assert.ok(h.store().uiContributions === uiRef && h.store().pluginDocs === docsRef)
        await actDo(() => h.store().ensurePluginDoc('keep:p', 'missing'))
        assert.equal(keepErrCalls, 1)

        // Structural syncPlugins reconciles hash/fail/disable/remove
        hashRecovers = true
        await actDo(() => h.store().syncPlugins([
          mk('keep:p', 'h-keep', { publicConfig: { v: 2 } }),
          mk('hash:p', 'h-new'),
          mk('fail:p', 'h-fail', { enabled: true, status: 'failed' }),
          mk('dis:p', 'h-dis', { enabled: false, status: 'disabled', clientHashes: undefined }),
        ]))
        await h.waitFor(() => h.host.querySelector('[data-testid="hash-panel"]')?.textContent === 'hash-v2')

        assert.equal(getCachedClientComponent('keep:p', 'index.tsx', 'Panel', 'h-keep'), KeepPanel)
        assert.ok(document.querySelector('style[data-helmx-plugin-css="keep:p::index.tsx"]') === keepStyle)
        assert.equal(getSessionDocState({ pluginId: 'keep:p', docName: 'runs', conversationId: 1 }).error, undefined)

        assert.notEqual(getPluginClientCacheRevision('hash:p'), revHash0)
        assert.equal(h.store().pluginDocs['hash:p/info'], undefined)
        await actDo(() => h.store().ensurePluginDoc('hash:p', 'missing'))
        assert.deepEqual([hashErrCalls, h.store().pluginDocs['hash:p/missing']], [2, { recovered: true }])

        assert.deepEqual(h.store().uiContributions.map((u) => u.pluginId), ['keep:p', 'hash:p'])
        for (const [id, rev0] of [['fail:p', revFail0], ['dis:p', revDis0], ['rem:p', revRem0]] as const) {
          assert.notEqual(getPluginClientCacheRevision(id), rev0)
          assert.equal(getCachedClientComponent(id, 'index.tsx', 'Panel'), undefined)
          assert.ok(document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null)
          assert.equal(h.store().pluginDocs[`${id}/info`], undefined)
          assert.equal(h.store().loadErrors[`doc:${id}/missing`], undefined)
          assert.ok(getSessionDocState({ pluginId: id, docName: 'runs', conversationId: 1 }).error !== undefined)
        }
        await disconnect(first)
      })
    } finally {
      for (const off of subs) off()
      resetSessionDocSubscriptions()
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  test('a long sparse stream evicts quiet summaries without inferring deletion', async () => {
    let store!: HelmxExternalStore
    function StoreProbe() { store = useHelmxExternalStore()!; return null }
    const end = RECENT_CONVERSATION_ROOTS + 90
    await withSseHarness({ hash: '#/overview', children: e(StoreProbe) }, async h => {
      const stream = await h.openSnapshot({ conversationCoverage: 'sparse', conversations: [conv(1, 'Old root'), conv(2, 'Working child', {
        parentConversationId: 1, status: 'working',
      }), conv(3, 'Retained pinned', { pinned: true })] })
      await actDo(() => {
        for (let id = 4; id <= end; id++) stream.send(eventFrame(id - 2, { type: 'conversation.upsert', conversation: conv(id, `Quiet ${id}`) }))
      })
      await h.waitFor(() => store.getConversationSummary(end) !== undefined)
      assert.equal(store.getConversationWorkingSet().length, RECENT_CONVERSATION_ROOTS + 3)
      for (const id of [1, 2, 3]) assert.ok(store.getConversationSummary(id))
      assert.equal(store.getConversationSummary(4), undefined)
      assert.equal(store.isConversationQueryRowObsolete(4, { bootId: 'b1', seq: 1 }), false)
      await actDo(() => stream.send(eventFrame(end - 1, { type: 'conversation.deleted', conversationId: 4 })))
      await h.waitFor(() => store.isConversationQueryRowObsolete(4, { bootId: 'b1', seq: 1 }))
    })
  })

  test('a sparse cold start restores the saved active tab and looks up only retained conversation IDs', async () => {
    const cold = [conv(11, 'Saved active'), conv(12, 'Saved tab'), conv(13, 'Saved workbench')]
    const saved = new UiStateStore({ autoBindUnload: false })
    const scene: WorkspaceSceneSnapshot = {
      version: 2, activeKey: 'c/11', mru: ['c/11', 'c/12'], recentlyClosed: [],
      tabs: [
        { key: 'c/11', label: 'Saved active', targetToken: 'c/11' },
        { key: 'c/12', label: 'Saved tab', targetToken: 'c/12', right: {
          tabs: ['wb@13/artifacts'], activeKey: 'wb:13:artifacts', mru: ['wb:13:artifacts'], collapsed: true, maximized: false,
        } },
      ],
    }
    saved.set(WORKSPACE_SCENE_ADDRESS, scene, { tier: 'hybrid' })
    const draft = { owner: 'composer', key: 'draft', scopeKey: 'conv:11' }
    saved.set(draft, 'unsent', { tier: 'session' })
    saved.dispose()
    const started = deferred<void>()
    const reply = deferred<Response>()
    let store!: HelmxExternalStore
    function StoreProbe() { store = useHelmxExternalStore()!; return null }
    const reads: number[][] = []
    await withSseHarness({ children: e(StoreProbe), onFetch: path => {
      if (path.startsWith('/api/conversations?')) {
        const query = new URL(path, 'http://localhost').searchParams
        assert.equal(query.get('withWatermark'), 'true')
        reads.push(JSON.parse(query.get('conversationIds')!))
        started.resolve()
        return reply.promise
      }
      if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
      if (path.startsWith('/api/conversations/11?')) return jsonOk({ ...cold[0], entries: [] })
      return undefined
    } }, async h => {
      const { stream } = await h.queueStream().connected()
      await actDo(async () => {
        stream.send(snapFrame({ seq: 10, conversationCoverage: 'sparse', conversations: [conv(90, 'Live')] }))
        await started.promise
      })
      assert.equal(store.isConversationQueryRowObsolete(11, { bootId: 'b1', seq: 10 }), false)
      assert.equal(store.isConversationQueryRowObsolete(99, { bootId: 'b1', seq: 10 }), false)
      const cache = store.requestActions.conversationSummaries
      const stop = cache.subscribeConversationSummaryState(11, () => {})
      await actDo(() => reply.resolve(jsonOk({ conversations: cold, watermark: { bootId: 'b1', seq: 10 } })))
      assert.deepEqual(reads.map(ids => ids.toSorted((a, b) => a - b)), [[11, 12, 13]])
      assert.equal(cache.getConversationSummaryState(11)?.summary?.title, 'Saved active')
      stop()
      await h.waitFor(o => o.primaryTarget.kind === 'conversation' && o.primaryTarget.conversationId === 11)
      assert.equal(store.getConversationSummary(11)?.title, 'Saved active')
      assert.ok(store.getWorkspaceTabs().targetByKey['c/12'])
      assert.equal(store.uiState.get(draft, '', { tier: 'session' }), 'unsent')
      await actDo(() => store.actions.activateWorkspaceTab('c/12'))
      assert.equal(store.getRightStage().activeKey, 'wb:13:artifacts')
    })
  })

  test('sparse snapshot cleanup requires current by-ID evidence and survives a cancelled read across boots', async () => {
    let store!: HelmxExternalStore
    function StoreProbe() { store = useHelmxExternalStore()!; return null }
    const gone = conv(2, 'Gone', { cwd: '/workspace/gone' })
    const draft = { owner: 'composer', key: 'draft', scopeKey: 'conv:2' }
    const started = deferred<AbortSignal>()
    const cancelledReply = deferred<Response>()
    const reads: number[][] = []
    await withSseHarness({ hash: '#/c/2?modal=file&conv=2&path=README.md', children: e(StoreProbe), onFetch: (path, init) => {
      if (path.startsWith('/api/conversations?')) {
        const query = new URL(path, 'http://localhost').searchParams
        reads.push(JSON.parse(query.get('conversationIds')!))
        if (reads.length === 1) return jsonOk({ error: { message: 'Unavailable' } }, 503)
        if (reads.length === 2) return jsonOk({ conversations: [], watermark: { bootId: 'old-boot', seq: 99 } })
        if (reads.length === 3) return jsonOk({ conversations: [], watermark: { bootId: 'b1', seq: 2 } })
        if (reads.length === 4) {
          started.resolve(init?.signal!)
          return cancelledReply.promise
        }
        return jsonOk({ conversations: [], watermark: { bootId: 'b2', seq: 1 } })
      }
      if (path.startsWith('/api/conversations/2?')) return jsonOk({ ...gone, entries: [] })
      return undefined
    } }, async h => {
      const first = await h.openSnapshot({ conversations: [gone, conv(60, 'Unretained')] })
      await actDo(() => {
        store.actions.openRightWorkbench({ conversationId: 2, tab: 'artifacts' })
        store.actions.setActiveModal({ kind: 'workspace-file', conversationId: 2, path: 'README.md' })
        store.uiState.set(draft, 'unsent', { tier: 'session' })
        store.updateLive(live => ({ ...live, conversations: live.conversations.filter(c => c.id !== 2) }))
      })
      let current = first
      for (const seq of [2, 3, 4]) {
        current = await h.reconnect(current.end)
        await actDo(() => current.send(snapFrame({ seq, conversationCoverage: 'sparse' })))
        await h.waitFor(o => o.sseConnected && reads.length === seq - 1)
        assert.equal(store.uiState.get(draft, '', { tier: 'session' }), 'unsent')
        assert.equal(store.getRightStage().activeKey, 'wb:2:artifacts')
        assert.equal(store.getActiveModal()?.kind, 'workspace-file')
        assert.equal(store.isConversationQueryRowObsolete(2, { bootId: 'b1', seq }), false)
      }

      const interrupted = await h.reconnect(current.end)
      await actDo(async () => {
        interrupted.send(snapFrame({ seq: 5, conversationCoverage: 'sparse' }))
        await started.promise
      })
      const signal = await started.promise
      const restarted = await h.reconnect(interrupted.end, '/api/events')
      assert.equal(signal.aborted, true)
      restarted.send(snapFrame({ bootId: 'b2', seq: 1, conversationCoverage: 'sparse' }))
      await h.waitFor(o => o.primaryTarget.kind === 'agent' && o.activeModal === null && o.rightStage.tabs.length === 0)
      await actDo(() => cancelledReply.resolve(jsonOk({ conversations: [gone], watermark: { bootId: 'b1', seq: 99 } })))
      assert.deepEqual(reads, [[2], [2], [2], [2], [2]])
      assert.equal(store.uiState.get(draft, '', { tier: 'session' }), '')
      assert.equal(store.getConversationSummary(2), undefined)
      assert.equal(store.isConversationQueryRowObsolete(2, { bootId: 'b2', seq: 1 }), true)
    })
  })

  test('a sparse lookup yields to explicit delete and upsert frames and leaves a first send in its new tab', async () => {
    const reply = deferred<Response>()
    const started = deferred<void>()
    const deleted = conv(2, 'Will be deleted')
    let requested: number[] = []
    let store!: HelmxExternalStore
    function StoreProbe() { store = useHelmxExternalStore()!; return null }
    await withSseHarness({ hash: '#/c/1', children: e(StoreProbe), onFetch: path => {
      if (!path.startsWith('/api/conversations?')) return undefined
      requested = JSON.parse(new URL(path, 'http://localhost').searchParams.get('conversationIds')!)
      started.resolve()
      return reply.promise
    } }, async h => {
      const first = await h.openSnapshot({ conversations: [conv(1, 'Active'), deleted] })
      await actDo(() => store.actions.openRightConversation(2))
      const release = store.retainConversationDetail(3)
      const sparse = await h.reconnect(first.end)
      await actDo(async () => {
        sparse.send(snapFrame({ seq: 2, conversationCoverage: 'sparse' }))
        await started.promise
      })
      assert.deepEqual(requested.toSorted((a, b) => a - b), [1, 2, 3])
      release()
      const standby = { kind: 'agent', profileId: 'assistant' } as const
      await actDo(() => {
        store.actions.openTarget(standby)
        store.actions.openTarget({ kind: 'conversation', conversationId: 3 }, { replaceTarget: store.getPrimaryTarget(), tabMode: 'pinned', history: 'replace' })
        sparse.send(eventFrame(3, { type: 'conversation.upsert', conversation: conv(1, 'Live update') }))
        sparse.send(eventFrame(4, { type: 'conversation.deleted', conversationId: 2 }))
      })
      await h.waitFor(o => o.rightStage.tabs.length === 0 && store.getConversationSummary(1)?.title === 'Live update')
      await actDo(() => reply.resolve(jsonOk({ conversations: [deleted], watermark: { bootId: 'b1', seq: 2 } })))
      assert.ok(store.getWorkspaceTabs().targetByKey['c/1'])
      assert.equal(store.getConversationSummary(2), undefined)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
      assert.ok(store.getWorkspaceTabs().targetByKey['c/3'])
      assert.ok(!Object.values(store.getWorkspaceTabs().targetByKey).some(target => target.kind === 'agent'))
    })
  })

  test('an explicit delete clears tabs and scoped state after the summary was evicted', async () => {
    let store: HelmxExternalStore | null = null
    function StoreProbe() { store = useHelmxExternalStore(); return null }
    const selection = { owner: 'host', key: 'selection', scopeKey: 'conv:2' }
    await withSseHarness({ hash: '#/c/1', children: e(StoreProbe) }, async (h) => {
      const first = await h.openSnapshot({ conversations: [conv(1, 'Primary')] })
      first.send(eventFrame(2, { type: 'conversation.upsert', conversation: conv(2, 'New') }))
      await h.waitFor(o => o.conversations.some(c => c.id === 2))
      assert.ok(store)
      const external = store
      await actDo(() => {
        external.uiState.set(selection, 'keep', { tier: 'session' })
        external.actions.openTarget({ kind: 'conversation', conversationId: 2 })
        external.actions.activateWorkspaceTab('c/1')
        external.actions.openRightWorkbench({ conversationId: 2, tab: 'artifacts' })
        external.updateLive(live => ({ ...live, conversations: live.conversations.filter(c => c.id !== 2) }))
      })
      assert.ok(external.getWorkspaceTabs().targetByKey['c/2'])
      assert.equal(external.getRightStage().activeKey, 'wb:2:artifacts')
      assert.equal(external.uiState.get(selection, '', { tier: 'session' }), 'keep')

      first.send(eventFrame(3, { type: 'conversation.deleted', conversationId: 2 }))
      await h.waitFor(o => o.rightStage.tabs.length === 0)
      assert.equal(external.getWorkspaceTabs().targetByKey['c/2'], undefined)
      assert.equal(external.uiState.get(selection, '', { tier: 'session' }), '')
      assert.deepEqual(h.store().primaryTarget, { kind: 'conversation', conversationId: 1 })
    })
  })

  test('plugin re-enable restores sessionDoc subscriptions without resurrecting deleted convs; snapshot delete syncs nav/rightStack/modal', async () => {
    // 1. sessionDoc re-enable across plugin.changed, syncPlugins, snapshot
    resetSessionDocSubscriptions()
    const origDebounce = sessionDocTimings.subscribeDebounceMs
    patchSessionDocTimings({ subscribeDebounceMs: 0 })
    let streamRev = 0
    const enc = new TextEncoder()
    const sessionDocStream = (path: string): Response | undefined => {
      if (!path.startsWith('/api/session-docs/events')) return undefined
      const subs = new URL(path, 'http://localhost').searchParams.getAll('sub')
      streamRev++
      return new Response(new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const sub of subs) {
            const [ep, en, cs] = sub.split('/')
            const [pluginId, name, conversationId] = [decodeURIComponent(ep!), decodeURIComponent(en!), Number(cs)]
            ctrl.enqueue(enc.encode(`event: snapshot\ndata: ${JSON.stringify({ action: 'snapshot', pluginId, name, conversationId, seq: 1, doc: { pluginId, name, conversationId, value: `rev-${streamRev}-c${conversationId}` } })}\n\n`))
          }
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    const runs = (conversationId: number) => ({ pluginId: 're:p', docName: 'runs', conversationId })
    const k1 = runs(1), k2 = runs(2)
    try {
      await withSseHarness({ token: null, onFetch: sessionDocStream }, async (h) => {
        const off1 = subscribeSessionDoc(k1, () => {})
        const off2 = subscribeSessionDoc(k2, () => {})
        try {
          const activeP = pluginSummary('re:p', { status: 'active' as const, clientHashes: { 'index.tsx': 'h1' } })
          const disabledP = { ...activeP, enabled: false, status: 'disabled' as const }
          const first = await h.openSnapshot({ bootId: 'boot-re', conversations: [conv(1, 'Alive'), conv(2, 'Del')], plugins: [activeP] })
          await h.waitFor(() => getSessionDocState(k1).hasValue && getSessionDocState(k2).hasValue)

          first.send(eventFrame(2, { type: 'plugin.changed', plugin: disabledP, ui: [] }))
          await h.waitFor(() => getSessionDocState(k1).error?.includes('disabled') === true)
          first.send(eventFrame(3, { type: 'plugin.changed', plugin: activeP, ui: [] }))
          await h.waitFor(() => getSessionDocState(k1).hasValue && getSessionDocState(k1).error === undefined)

          act(() => h.store().syncPlugins([disabledP]))
          assert.ok(getSessionDocState(k1).error?.includes('disabled'))
          act(() => h.store().syncPlugins([activeP]))
          await h.waitFor(() => getSessionDocState(k1).hasValue && getSessionDocState(k1).error === undefined)

          first.send(eventFrame(4, { type: 'plugin.changed', plugin: disabledP, ui: [] }))
          await h.waitFor(() => getSessionDocState(k1).error?.includes('disabled') === true)
          const s2 = await h.reconnect(first.end)
          s2.send(snapFrame({ bootId: 'boot-re-2', seq: 10, conversations: [conv(1, 'Alive')], plugins: [activeP] }))
          await h.waitFor((o) => o.sseConnected && getSessionDocState(k1).hasValue)
          assert.equal(getSessionDocState(k1).error, undefined)
          assert.ok(getSessionDocState(k2).error?.includes('Conversation 2 deleted'))
          s2.end()
        } finally { off1(); off2() }
      })
    } finally {
      patchSessionDocTimings({ subscribeDebounceMs: origDebounce })
      resetSessionDocSubscriptions()
    }

    // 2. Reconnect snapshot deleting visible conversations syncs primary fallback, rightStack, modal, replace-only history, suppresses 404s
    const detailReq: number[] = []
    const artReq: number[] = []
    let external: HelmxExternalStore | null = null
    function StoreProbe() { external = useHelmxExternalStore(); return null }
    const selection = { owner: 'host', key: 'selection', scopeKey: 'conv:2' }
    const histLog: Array<'push' | 'replace'> = []
    const [origPush, origReplace] = [history.pushState.bind(history), history.replaceState.bind(history)]
    history.pushState = ((...args: Parameters<typeof history.pushState>) => { histLog.push('push'); return origPush(...args) }) as typeof history.pushState
    history.replaceState = ((...args: Parameters<typeof history.replaceState>) => { histLog.push('replace'); return origReplace(...args) }) as typeof history.replaceState
    const cs = [
      conv(1, 'PrimaryRemote', { nodeId: 'gpu-1', cwd: '/remote/p1', stateChangeSeq: 1, lastEntryId: 10 }),
      conv(2, 'TopRight', { stateChangeSeq: 1, lastEntryId: 20 }),
      conv(3, 'MidRight', { stateChangeSeq: 1, lastEntryId: 30 }),
      conv(4, 'Surviving', { stateChangeSeq: 2, lastEntryId: 40 }),
    ]
    try {
      await withSseHarness({
        token: null, hash: '#/c/1?right=c/2&modal=file&conv=2&path=README.md', children: e(StoreProbe),
        onFetch: (path) => {
          const am = /^\/api\/conversations\/(\d+)\/artifacts/.exec(path)
          if (am) { artReq.push(Number(am[1])); return jsonOk([]) }
          const dm = /^\/api\/conversations\/(\d+)/.exec(path)
          if (dm) { const id = Number(dm[1]); detailReq.push(id); return jsonOk({ ...(cs.find((c) => c.id === id) ?? conv(id, `c${id}`)), entries: [] }) }
          return undefined
        },
      }, async (h) => {
        const first = await h.openSnapshot({ bootId: 'boot-del-1', conversations: cs })
        await h.waitFor((o) => o.conversations.length === 4)
        await actDo(() => {
          h.store().openRightConversation(4); h.store().openRightConversation(3)
          h.store().openRightWorkbench({ conversationId: 3, tab: 'artifacts' }); h.store().openRightConversation(2)
        })
        await h.waitFor(() => h.store().conversationDetails[1] !== undefined && h.store().conversationDetails[2] !== undefined)
        assert.ok(external)
        const store = external
        await actDo(() => {
          store.uiState.set(selection, 'keep', { tier: 'session' })
          store.updateLive(live => ({ ...live, conversations: live.conversations.filter(c => c.id !== 2 && c.id !== 3) }))
        })
        assert.equal(store.uiState.get(selection, '', { tier: 'session' }), 'keep')
        assert.equal(h.store().rightStage.tabs.length, 4)
        detailReq.length = 0; artReq.length = 0; histLog.length = 0

        const s2 = await h.reconnect(first.end)
        s2.send(snapFrame({ bootId: 'boot-del-2', conversations: [cs[3]!] }))
        await h.waitFor((o) => o.sseConnected && o.conversations.length === 1)
        await flushMacrotask(25)
        const fallback = h.store().primaryTarget
        assert.ok(fallback.kind === 'agent' && fallback.draftId)
        assert.deepEqual(fallback, { kind: 'agent', draftId: fallback.draftId, profileId: 'assistant', nodeId: 'gpu-1', cwd: '/remote/p1' })
        assert.deepEqual(h.store().rightTarget, { kind: 'conversation', conversationId: 4 })
        assert.deepEqual(h.store().rightStage.tabs, [{ kind: 'conversation', conversationId: 4 }])
        assert.equal(h.store().activeModal, null)
        assert.equal(store.uiState.get(selection, '', { tier: 'session' }), '')
        assert.ok(histLog.length > 0 && histLog.every((m) => m === 'replace'))
        for (const id of [1, 2, 3]) assert.deepEqual([detailReq.includes(id), artReq.includes(id)], [false, false])
        assert.ok(detailReq.includes(4))
        s2.end()
      })
    } finally {
      history.pushState = origPush; history.replaceState = origReplace
    }
  })

  test('auth 401: live binary/module 401 triggers logout; stale-epoch inflight 401 after token refresh does not (P1-3)', async () => {
    setStoredToken('live-tok')
    try {
      await withSseHarness({
        token: 'live-tok',
        onFetch: (path) => path.startsWith('/api/artifacts/') || path.includes('/client.mjs') ? jsonOk({ error: { code: 'unauthorized' } }, 401) : undefined,
      }, async (h) => {
        await h.openSnapshot({ bootId: 'boot-401', conversations: [conv(1, 'AuthCheck')] })
        await actDo(() => assert.rejects(() => artifactsApi.fetchBlob('art-401')))
        await h.waitFor((o) => !o.authenticated)
        assert.equal(localStorage.getItem('helmx:token'), null)

        const s2 = await h.reconnect(() => actDo(() => h.store().onAuthenticated('live-tok-2')))
        s2.send(snapFrame({ bootId: 'boot-401', seq: 2, conversations: [conv(1, 'AuthCheck')] }))
        await h.waitFor((o) => o.authenticated && o.sseConnected)
        await actDo(() => assert.rejects(() => loadPluginClientModule('p:auth', 'index.tsx', 'h1'), (err: unknown) => err instanceof PluginClientError && err.status === 401))
        await h.waitFor((o) => !o.authenticated)
        assert.equal(localStorage.getItem('helmx:token'), null)
        s2.end()
      })

      // P1-3: stale-epoch 401 after token refresh must NOT log out
      setStoredToken('tok-old')
      let releaseSse: (() => void) | undefined
      let interceptResume = false
      let releaseBlob: ((r: Response) => void) | undefined
      let releaseWs: ((r: Response) => void) | undefined
      await withSseHarness({
        token: 'tok-old',
        onFetch: (path, init) => {
          if (interceptResume && path.startsWith('/api/events')) {
            interceptResume = false
            return new Promise<Response>(resolve => { releaseSse = () => resolve(new Response('unauthorized', { status: 401 })) })
          }
          const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization']
          if (path.startsWith('/api/artifacts/') && auth === 'Bearer tok-old') return new Promise<Response>((r) => { releaseBlob = r })
          if (path.includes('/files/content') && auth === 'Bearer tok-old') return new Promise<Response>((r) => { releaseWs = r })
          return path.endsWith('/api/ping') ? jsonOk({ ok: true }) : undefined
        },
      }, async (h) => {
        const first = await h.openSnapshot({ bootId: 'boot-refresh', conversations: [conv(1, 'Initial')] })
        interceptResume = true
        const pBlob = artifactsApi.fetchBlob('a1')
        const pWs = conversationsApi.fetchWorkspaceFileBlob(1, 'README.md')
        await actDo(first.end)
        await h.waitFor(() => releaseSse !== undefined && releaseBlob !== undefined && releaseWs !== undefined)

        setStoredToken('tok-fresh')
        releaseBlob!(jsonOk({}, 401))
        releaseWs!(jsonOk({}, 401))
        await assert.rejects(() => pBlob)
        await assert.rejects(() => pWs)
        assert.equal(h.store().authenticated, true)

        const s2 = await h.reconnect(() => actDo(releaseSse!))
        s2.send(snapFrame({ bootId: 'boot-refresh', seq: 2, conversations: [conv(1, 'StillLoggedIn')] }))
        await h.waitFor((o) => o.sseConnected)
        assert.equal(h.store().authenticated, true)
        assert.equal((await coreRpc.request<{ ok: boolean }>('GET', '/api/ping')).ok, true)
        s2.end()
      })
    } finally {
      setStoredToken(null)
    }
  })
})
