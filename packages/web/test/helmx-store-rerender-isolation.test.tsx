import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { LocalizedText } from '@helmx/ui'
import { PluginClientContext, useConversation, usePluginContext } from '@helmx/plugin-client'
import type { ConversationLive, ConversationSummary, HelmxSnapshot } from '@helmx/protocol/browser'
import { mountDomRoot, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeSkill, makeSnapshot as makeBaseSnapshot } from './helpers/fixtures.js'
import { controlledEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { StoreRequestManager } from '../src/lib/request-manager.js'
import {
  HelmxExternalStoreContext, useConversationArtifacts, useConversationDetail,
  useConversationLive, useConversationSummary,
} from '../src/lib/store-context.js'
import { PluginClientHostBridge } from '../src/lib/plugin-host-bridge.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { applySnapshot, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { OmniboxModal } from '../src/omnibox/OmniboxModal.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { PluginCenter } from '../src/plugins/PluginCenter.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { SkillCenter } from '../src/skills/SkillCenter.js'

const makeConv = (id: number, title: string, status: ConversationSummary['status'] = 'idle'): ConversationSummary =>
  makeConversation(id, { title, cwd: '/tmp/ws', model: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'off', status, completionSeq: 0, createdAt: 100, updatedAt: 100 + id })

const makeSnapshot = (): HelmxSnapshot => makeBaseSnapshot({
  bootId: 'boot-rerender-test',
  conversations: [{ ...makeConv(1, 'Streaming Conv', 'working'), runStartedAt: Date.now() - 10_000 }, makeConv(2, 'Inactive Split Conv', 'idle')],
  plugins: [makePlugin({ id: 'builtin:mentions', name: 'Role Mentions' }), makePlugin({ id: 'test:plugin', name: 'Test Plugin' })],
  nodes: [{ id: 'local', kind: 'local', online: true, hostname: 'local', connectedAt: 100, lastSeenAt: 100 }],
})

const makeStore = () => new HelmxExternalStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightFrame: null, activeModal: null })
const snapshotSse = (payload: object): string => `event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`
const liveSse = (live: ConversationLive): string => `event: conversation.live\ndata: ${JSON.stringify({ live })}\n\n`

const mountedCleanups: Array<() => Promise<void> | void> = []

describe('helmx-store-rerender-isolation', () => {
  afterEach(async () => { while (mountedCleanups.length > 0) await mountedCleanups.pop()?.() })

  test('nested writes publish once on throw and subscribers start an independent batch', () => {
    const store = makeStore()
    mountedCleanups.push(() => store.dispose())
    const published: string[] = []
    store.zustand.subscribe(({ auth }) => {
      published.push(`${auth.kernelBootId}/${auth.sseConnected}`)
      if (!auth.sseConnected) store.setSseConnected(true)
    })
    assert.throws(() => store.runInBatch(() => {
      store.setKernelBootId('initial')
      store.runInBatch(() => store.setKernelBootId('updated'))
      assert.equal(store.getAuthSlice().kernelBootId, 'updated')
      assert.deepEqual(published, [])
      throw new Error('interrupted')
    }), /interrupted/)
    assert.deepEqual(published, ['updated/false', 'updated/true'])
    assert.equal(store.getState(), store.zustand.getState())
  })

  test('conversation.live 只更新同一会话的时间线，侧栏、静态面板与其他分屏不重渲染', async () => {
    // Profiler also counts the sidebar stopwatch. Drive its tick separately from SSE frames.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    mountedCleanups.push(() => { vi.useRealTimers() })
    window.history.replaceState(null, '', '#/c/1')
    let sseStream: ControlledEventStream | undefined
    let resolvedEventsCount = 0

    const { restore } = stubFetchJson([
      { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
      { match: (c) => c.pathname === '/api/events', respond: (c: RecordedFetchCall) => {
        const s = controlledEventStream(c.signal ?? null)
        sseStream = s; resolvedEventsCount++; s.send(snapshotSse(makeSnapshot()))
        return new Response(s.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      } },
      { match: '/api/profiles', respond: [{ id: 'assistant', name: 'Assistant', model: 'anthropic/claude-sonnet-4-5', isDefault: true, skills: [] }] },
      { match: '/api/providers', respond: [{ id: 'anthropic', name: 'Anthropic', custom: false, models: [] }] },
      { match: '/api/credentials', respond: [{ id: 'anthropic', configured: true, source: 'env' }] },
      { match: '/api/models', respond: { models: [{ provider: 'anthropic', modelId: 'claude-sonnet-4-5', available: true }], thinkingLevels: { 'anthropic/claude-sonnet-4-5': ['off', 'medium'] }, defaultModel: 'anthropic/claude-sonnet-4-5', defaultThinkingLevel: 'off' } },
      { match: '/api/skills', respond: [makeSkill({ id: 'skill-a', name: 'Skill A', description: 'Skill A desc' })] },
      { match: '/api/nodes', respond: () => makeSnapshot().nodes },
      { match: /^\/api\/conversations\/[12]\/artifacts/, respond: [] },
      { match: '/api/conversations/1', respond: () => ({ ...makeConv(1, 'Streaming Conv', 'working'), entries: [], lastEntryId: null, hasMore: false }) },
      { match: '/api/conversations/2', respond: () => ({ ...makeConv(2, 'Inactive Split Conv', 'idle'), entries: [], lastEntryId: null, hasMore: false }) },
    ], { fallback: () => [] })

    const counts: Record<string, number> = {
      sidebar: 0, modelCenter: 0, skillCenter: 0, pluginCenter: 0, profileCenter: 0, nodeCenter: 0,
      commandPalette: 0, timeline2: 0, pane1: 0, hookProbe2: 0, hookProbe1: 0, sdkProbe1: 0,
    }
    const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1 }
    const resetCounts = () => { for (const k of Object.keys(counts)) counts[k] = 0 }

    let conv1DetailLoaded = false, conv2Ready = false, probe1Text = '', probe2Text = '', sdk1Text = '', sdkLocale = ''
    const LiveProbe1 = () => {
      const live = useConversationLive(1), detail = useConversationDetail(1)
      bump('hookProbe1'); conv1DetailLoaded = detail !== undefined; probe1Text = live?.text ?? ''
      return <div data-testid="probe-1">{probe1Text}</div>
    }
    const InactiveConvSubtree = () => {
      const summary = useConversationSummary(2), detail = useConversationDetail(2), live = useConversationLive(2)
      void useConversationArtifacts(2); bump('hookProbe2'); conv2Ready = summary !== undefined; probe2Text = live?.text ?? ''
      return summary ? <ConversationTimeline conversation={summary} detailEntries={detail?.entries ?? []} live={live} onRequestEdit={() => {}} /> : null
    }
    const pluginStubCtx: NonNullable<React.ContextType<typeof PluginClientContext>> = {
      pluginId: 'test:plugin', callAction: async () => undefined,
      fetchRoute: async () => { throw new Error('fetchRoute not implemented in test stub') },
      openScreen: () => {}, openConversationInSplit: () => {}, openSplitScreen: () => {},
      openAgentStandby: () => true, openArtifact: () => {}, openWorkbench: () => {}, closeWorkbench: () => {},
      notify: () => {}, submitInput: async () => {}, getPluginSessionDoc: async () => undefined, getPluginDoc: async () => undefined,
      theme: 'dark', locale: 'en', translate: (t: LocalizedText) => (typeof t === 'string' ? t : ''),
    }
    const SdkProbe1 = () => {
      const conv = useConversation(1), ctx = usePluginContext()
      bump('sdkProbe1'); sdk1Text = conv.live?.text ?? ''; sdkLocale = ctx.locale
      return <div data-testid="sdk-1">{sdk1Text}</div>
    }

    const noop = () => {}
    mountedCleanups.push(() => { sseStream?.end(); restore(); localStorage.removeItem('helmx:token'); window.history.replaceState(null, '', '#/'); resetPluginClientCache() })

    await withMountedRoot(
      <HelmxStoreProvider>
        <React.Profiler id="sidebar" onRender={() => bump('sidebar')}><Sidebar /></React.Profiler>
        <React.Profiler id="model-center" onRender={() => bump('modelCenter')}><ModelCenter /></React.Profiler>
        <React.Profiler id="skill-center" onRender={() => bump('skillCenter')}><SkillCenter /></React.Profiler>
        <React.Profiler id="plugin-center" onRender={() => bump('pluginCenter')}><PluginCenter /></React.Profiler>
        <React.Profiler id="profile-center" onRender={() => bump('profileCenter')}><ProfileCenter /></React.Profiler>
        <React.Profiler id="node-center" onRender={() => bump('nodeCenter')}><NodeCenter /></React.Profiler>
        <React.Profiler id="command-palette" onRender={() => bump('commandPalette')}><OmniboxModal onClose={noop} /></React.Profiler>
        <React.Profiler id="pane-1" onRender={() => bump('pane1')}><ConversationPane conversationId={1} isSplit={false} /></React.Profiler>
        <React.Profiler id="timeline-2" onRender={() => bump('timeline2')}><InactiveConvSubtree /></React.Profiler>
        <LiveProbe1 />
        <PluginClientContext.Provider value={pluginStubCtx}><SdkProbe1 /></PluginClientContext.Provider>
      </HelmxStoreProvider>,
      async ({ host }) => {
        await waitForCondition(() => resolvedEventsCount > 0 && sseStream !== undefined && conv1DetailLoaded && conv2Ready)
        await act(async () => { await new Promise((r) => setTimeout(r, 40)) })

        const sidebarTimer = host.querySelector('.helmx-working-set-row-meta-trailing .sidebar-overview-meta-time')
        assert.ok(sidebarTimer && host.querySelector('.sidebar-overview-meta-summary') === null)
        await act(async () => { sseStream!.send(liveSse({ conversationId: 1, text: '', thinking: 'Review the change', tools: [], updatedAt: 990 })) })
        await act(async () => { sseStream!.send(liveSse({ conversationId: 1, text: '', tools: [{ callId: 'check', toolName: 'bash', input: { command: 'pnpm typecheck' }, status: 'running' }], updatedAt: 991 })) })

        resetCounts()
        await act(async () => { sseStream!.send(liveSse({ conversationId: 1, text: '', tools: [{ callId: 'check', toolName: 'bash', input: { command: 'pnpm typecheck' }, status: 'running', result: 'Checking 1/3' }], updatedAt: 992 })) })
        for (let i = 1; i <= 10; i++) {
          await act(async () => { sseStream!.send(liveSse({ conversationId: 1, text: `streaming token #${i}`, tools: [], updatedAt: 1000 + i })) })
        }
        await waitForCondition(() => probe1Text === 'streaming token #10' && sdk1Text === 'streaming token #10')
        assert.ok(host.textContent?.includes('streaming token #10') && sdk1Text === 'streaming token #10' && sdkLocale === 'en')
        for (const k of ['pane1', 'hookProbe1', 'sdkProbe1']) assert.ok((counts[k] ?? 0) >= 1, k)
        for (const k of ['sidebar', 'modelCenter', 'skillCenter', 'pluginCenter', 'profileCenter', 'nodeCenter', 'commandPalette', 'timeline2', 'hookProbe2']) {
          assert.equal(counts[k], 0, k)
        }

        resetCounts()
        await act(async () => { sseStream!.send(liveSse({ conversationId: 2, text: 'conv 2 streaming frame', tools: [], updatedAt: 2000 })) })
        await waitForCondition(() => probe2Text === 'conv 2 streaming frame')
        assert.ok((counts.hookProbe2 ?? 0) >= 1 && (counts.timeline2 ?? 0) >= 1)
        for (const k of ['hookProbe1', 'sidebar', 'modelCenter', 'skillCenter', 'pluginCenter']) assert.equal(counts[k], 0, k)
        await act(async () => { vi.advanceTimersByTime(1000) })
        assert.ok(counts.sidebar! > 0, 'the sidebar still renders on its own clock')
      },
    )
  })

  test('StoreRequestManager 去重/可见中止/dispose + HelmxExternalStore 领域隔离与缺 Provider 抛错 + failedDocs 冷却重试', async () => {
    // 1. StoreRequestManager
    const manager = new StoreRequestManager()
    let executions = 0, resolveFirst!: (val: string) => void
    const p1 = manager.runControlled<string>({ key: 'conversation:10', exec: () => { executions++; return new Promise((r) => { resolveFirst = r }) } })
    const p2 = manager.runControlled<string>({ key: 'conversation:10', exec: () => { executions++; return Promise.resolve('duplicate') } })
    assert.ok(p1 === p2 && executions === 1)
    resolveFirst('ok-10')
    assert.equal(await p1, 'ok-10')

    let aborted1 = false, aborted2 = false, stale2 = false
    const req1 = manager.runControlled<string>({ key: 'conversation:1', exec: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted1 = true; resolve('aborted-1') })
      setTimeout(() => resolve('kept-1'), 30)
    }) })
    const req2 = manager.runControlled<string>({ key: 'history:2', exec: ({ signal, isStale }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted2 = true; stale2 = isStale(); resolve('aborted-2') })
    }) })
    manager.syncVisibleConversations(new Set([1, 2]))
    manager.syncVisibleConversations(new Set([1]))
    assert.ok(aborted2 && stale2 && (await req2) === undefined && !aborted1 && (await req1) === 'kept-1')

    let timerFired = false
    manager.delay(() => { timerFired = true }, 50)
    manager.dispose()
    await new Promise((r) => setTimeout(r, 75))
    assert.equal(timerFired, false)

    // 2. HelmxExternalStore domain isolation + missing Provider error
    const store = makeStore()
    let live1 = 0, live2 = 0, catalog = 0, convs = 0, loadErrs = 0
    const unsubs = [
      store.subscribeConversationLive(1, () => { live1++ }),
      store.subscribeConversationLive(2, () => { live2++ }),
      store.zustand.subscribe((s) => s.catalog, () => { catalog++ }),
      store.zustand.subscribe((s) => s.live.conversations, () => { convs++ }),
      store.zustand.subscribe((s) => s.loadErrors, () => { loadErrs++ }),
    ]
    store.reportLoad('assets:profiles', undefined)
    assert.equal(loadErrs, 0)
    store.updateLive((prev) => applySnapshot(prev, makeSnapshot()))
    live1 = live2 = catalog = convs = 0
    store.updateLive((prev) => applyTransientLiveFrame(prev, { live: { conversationId: 1, text: 'hello', tools: [], updatedAt: 500 } }))
    assert.deepEqual([live1, live2, catalog, convs], [1, 0, 0, 0])
    for (const u of unsubs) u()

    let observedError: unknown = null
    class CaptureBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean }> {
      override state = { hasError: false }
      static getDerivedStateFromError() { return { hasError: true } }
      override componentDidCatch(error: unknown) { observedError = error }
      override render() { return this.state.hasError ? null : this.props.children }
    }
    const OutsideProbe = () => { const live = useConversationLive(1); return live ? <div>{live.text}</div> : null }
    await withMountedRoot(<CaptureBoundary><OutsideProbe /></CaptureBoundary>, () => {
      assert.ok(observedError instanceof Error && /must be called inside/.test(observedError.message))
    })

    // 3. failedDocs cooldown & retry
    store.requests.failedDocRetryCooldownMs = 40
    try {
      let calls = 0, shouldFail = true
      await withFetchJson([
        { match: '/api/plugins/test%3Aplugin/docs/state', respond: () => { calls++; return shouldFail ? jsonOk({ error: 'temporary outage' }, 503) : { value: { ok: true, attempt: calls } } } },
        { match: '/api/plugins/test%3Aplugin/docs/later', respond: () => { calls++; return shouldFail ? new Response('err', { status: 503 }) : { value: 'recovered-after-cooldown' } } },
      ], async () => {
        assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'state'), undefined)
        assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'state'), undefined)
        assert.equal(calls, 1)
        shouldFail = false
        assert.deepEqual(await store.actions.retryPluginDoc('test:plugin', 'state'), { ok: true, attempt: 2 })
        assert.equal(calls, 2)
        assert.equal(store.getLoadError('doc:test:plugin/state'), undefined)
        assert.deepEqual(store.getPluginDoc('test:plugin/state'), { ok: true, attempt: 2 })

        shouldFail = true; calls = 0
        assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'later'), undefined)
        assert.equal(calls, 1)
        shouldFail = false
        await new Promise((r) => setTimeout(r, 55))
        assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'later'), 'recovered-after-cooldown')
        assert.equal(calls, 2)
      }, { fallback: () => ({}) })
    } finally { store.dispose() }
  })

  test('PluginUiView 按 pluginId 精准订阅且 memoize PluginClientContext + useConversationLive(active=false) 隐藏冻结', async () => {
    const store = makeStore()
    const snap = makeSnapshot()
    snap.plugins = snap.plugins.map((p) => (p.id === 'test:plugin' ? { ...p, clientHashes: { 'ctx-probe.tsx': 'seeded' } } : p))
    store.updateLive((prev) => applySnapshot(prev, snap))

    let pluginARenders = 0, pluginBRenders = 0, uiViewRenders = 0
    const seenContexts: unknown[] = []
    const usePluginSummaryProbe = (pluginId: string) => {
      const ext = React.useContext(HelmxExternalStoreContext)!
      const sub = React.useCallback((l: () => void) => ext.zustand.subscribe((s) => s.pluginById.get(pluginId), () => l()), [ext, pluginId])
      const get = () => ext.zustand.getState().pluginById.get(pluginId)
      return React.useSyncExternalStore(sub, get, get)
    }
    const PluginAProbe = () => { const s = usePluginSummaryProbe('test:plugin'); pluginARenders++; return <div>{typeof s?.name === 'string' ? s.name : ''}</div> }
    const PluginBProbe = () => { const s = usePluginSummaryProbe('builtin:mentions'); pluginBRenders++; return <div>{typeof s?.name === 'string' ? s.name : ''}</div> }
    const CtxCapture = ({ bump }: { bump?: number }) => { const ctx = usePluginContext(); seenContexts.push(ctx); return <span data-bump={bump ?? 0}>{ctx.pluginId}</span> }
    seedPluginClientModule('test:plugin', 'ctx-probe.tsx', { CtxCapture })

    const spec = { client: { module: 'ctx-probe.tsx', export: 'CtxCapture' } }
    const renderTree = (bump: number) => (
      <HelmxExternalStoreContext.Provider value={store}>
        <PluginClientHostBridge store={store}>
          <PluginAProbe /><PluginBProbe />
          <React.Profiler id="plugin-ui-view-a" onRender={() => { uiViewRenders++ }}>
            <PluginUiView pluginId="test:plugin" spec={spec} slotProps={{ bump }} />
          </React.Profiler>
        </PluginClientHostBridge>
      </HelmxExternalStoreContext.Provider>
    )

    const mounted = await mountDomRoot(renderTree(1))
    mountedCleanups.push(() => { mounted.unmount(); resetPluginClientCache(); store.dispose() })
    assert.equal(seenContexts.length, 1)
    pluginARenders = pluginBRenders = uiViewRenders = 0

    await act(async () => { store.updateLive((p) => ({ ...p, plugins: p.plugins.map((x) => (x.id === 'builtin:mentions' ? { ...x, name: 'Mentions Updated' } : x)) })) })
    assert.deepEqual([pluginBRenders, pluginARenders, uiViewRenders, seenContexts.length], [1, 0, 0, 1])

    await act(async () => { store.updateLive((p) => ({ ...p, plugins: p.plugins.map((x) => (x.id === 'test:plugin' ? { ...x, name: 'Test Plugin v2' } : x)) })) })
    assert.deepEqual([pluginARenders, pluginBRenders, uiViewRenders, seenContexts.length], [1, 1, 0, 1])

    await mounted.rerender(renderTree(2))
    assert.equal(seenContexts.length, 2)
    assert.ok(seenContexts[0] === seenContexts[1])

    seedPluginClientModule('test:plugin', 'ctx-probe.tsx', { CtxCapture }, 'seeded-v2')
    uiViewRenders = 0
    await act(async () => { store.updateLive((p) => ({ ...p, plugins: p.plugins.map((x) => (x.id === 'test:plugin' ? { ...x, clientHashes: { 'ctx-probe.tsx': 'seeded-v2' } } : x)) })) })
    assert.ok(uiViewRenders >= 1 && seenContexts[0] === seenContexts[2])
    assert.equal(seenContexts.length, 3)

    // useConversationLive(id, active=false) frozen snapshot while hidden
    const liveStore = makeStore()
    liveStore.updateLive((p) => applySnapshot(p, makeSnapshot()))
    liveStore.updateLive((p) => applyTransientLiveFrame(p, { live: { conversationId: 1, text: 'frame-1', tools: [], updatedAt: 100 } }))
    let renderCount = 0, observedText = ''
    const Probe = ({ active }: { active: boolean }) => {
      const live = useConversationLive(1, active); renderCount++; observedText = live?.text ?? ''
      return <div data-testid="frozen-live">{observedText}</div>
    }
    const renderActive = (active: boolean) => <HelmxExternalStoreContext.Provider value={liveStore}><Probe active={active} /></HelmxExternalStoreContext.Provider>
    const frozen = await mountDomRoot(renderActive(true))
    mountedCleanups.push(() => { frozen.unmount(); liveStore.dispose() })

    assert.equal(observedText, 'frame-1')
    await frozen.rerender(renderActive(false))
    assert.equal(observedText, 'frame-1')
    renderCount = 0
    for (let i = 2; i <= 6; i++) {
      await act(async () => { liveStore.updateLive((p) => applyTransientLiveFrame(p, { live: { conversationId: 1, text: `frame-${i}`, tools: [], updatedAt: 100 * i } })) })
    }
    assert.ok(renderCount === 0 && observedText === 'frame-1')
    await frozen.rerender(renderActive(true))
    assert.equal(observedText, 'frame-6')
    await act(async () => { liveStore.updateLive((p) => applyTransientLiveFrame(p, { live: { conversationId: 1, text: 'frame-7', tools: [], updatedAt: 700 } })) })
    assert.equal(observedText, 'frame-7')
  })
})
