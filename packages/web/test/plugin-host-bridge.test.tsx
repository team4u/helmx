/**
 * Real host bridge integration tests (`HelmxExternalStore` + `PluginClientHostBridge` + real `@helmx/plugin-client` hooks & UI controls).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test, type TestContext } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { CopyButton, ModelBadge, SearchBox, Select, useModelDisplay } from '@helmx/ui'
import {
  PluginClientContext, PluginClientHostContext, PluginSlot, createPluginClientContext,
  useConversation, useConversationWorkingSet, useHostModels, useHostNodes, useHostProfiles,
  usePluginConfig, usePluginContext, usePluginDoc, usePluginLocale, usePluginTranslator, usePlugins, useSharedNowMs,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import type { ConversationLive, ConversationSummary, HelmxSnapshot, HostModelsSlice, HostNodesSlice, HostProfilesSlice, NodeInfo, PluginUiContribution, Profile } from '@helmx/protocol'
import { applyEventFrame, applySnapshot, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { useConversationBackgroundSlice } from '../src/lib/store-context.js'
import { getStoredToken, setStoredToken } from '../src/lib/api.js'
import { observeServerEpoch, resetServerClock } from '../src/lib/server-clock.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeAsk, makeConversation, makeConversationDetail, makePlugin } from './helpers/fixtures.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import { mountStoreRoot } from './helpers/host-store.js'

ensureHappyDom()
const e = React.createElement
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Conv ${id}`, profileId: 'assistant', cwd: '/tmp/ws', model: 'openai/gpt-4o', thinkingLevel: 'off', stateChangeSeq: 1, completionSeq: 0, createdAt: 100, updatedAt: 100 + id, ...overrides })
const makeSnap = (seq: number, extras: Partial<HelmxSnapshot> = {}): HelmxSnapshot => ({ bootId: 'boot-1', seq, conversations: [], pendingAsks: [], plugins: [], ui: [], ...extras })

async function mountProbe(t: TestContext, store: ReturnType<typeof makeTestStore>, element: React.ReactElement) {
  const mounted = await mountStoreRoot(store, element)
  t.onTestFinished(mounted.unmount)
  return mounted.host
}

describe('plugin-host-bridge', () => {
  test('stable port handle & streaming isolation: conversationLives bursts only re-render matching useConversation subscriber', async (t) => {
    const conv1 = makeConv(1, { status: 'working' }); const conv2 = makeConv(2)
    const store = makeTestStore({
      authenticated: true, theme: 'dark', locale: 'en', assetsLoaded: true,
      models: [{ id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] }],
      conversations: [conv1, conv2], conversationDetails: { 1: makeConversationDetail(conv1), 2: makeConversationDetail(conv2) },
      plugins: [makePlugin({ id: 'p1', name: 'Plugin One', publicConfig: { refreshMs: 1000 } })],
      pluginDocs: { 'p1/state': { count: 1 }, 'p2/other': { count: 2 } },
    })

    const observedPorts: PluginClientHostPort[] = []
    const counts = { contextHolder: 0, conv1: 0, conv2: 0, convsList: 0, plugins: 0, config: 0, docP1: 0, locale: 0, pluginCtx: 0, models: 0, nodes: 0, profiles: 0, slot: 0, controls: 0 }
    let lastConv1Text = ''; let lastTheme: 'light' | 'dark' | undefined; let lastLocale: string | undefined
    const probe = (key: keyof typeof counts, fn: () => React.ReactNode) => React.memo(() => { counts[key] += 1; return fn() })

    const probes = [
      probe('conv1', () => { lastConv1Text = useConversation(1).live?.text ?? ''; return null }),
      probe('conv2', () => { void useConversation(2); return null }),
      probe('convsList', () => { void useConversationWorkingSet(); return null }),
      probe('plugins', () => { void usePlugins(); return null }),
      probe('config', () => { void usePluginConfig(); return null }),
      probe('docP1', () => { void usePluginDoc('state'); return null }),
      probe('locale', () => { lastLocale = usePluginLocale(); void usePluginTranslator(); return null }),
      probe('pluginCtx', () => { lastTheme = usePluginContext().theme; return null }),
      probe('models', () => { void useHostModels(); return null }),
      probe('nodes', () => { void useHostNodes(); return null }),
      probe('profiles', () => { void useHostProfiles(); return null }),
      probe('slot', () => e(PluginSlot, { name: 'owner/zone', ownerPluginId: 'owner', conversationId: 1 })),
      probe('controls', () => e('div', null, e(CopyButton, { text: 'copy me' }), e(SearchBox, { value: '', onChange: () => {} }), e(Select, { value: 'a', options: [{ value: 'a', label: 'A' }], onChange: () => {} }))),
    ]
    const ContextHolder = React.memo(() => {
      counts.contextHolder += 1
      const port = React.useContext(PluginClientHostContext)!
      observedPorts.push(port)
      return e(PluginClientContext.Provider, { value: React.useMemo(() => createPluginClientContext(port, 'p1', 1), [port]) }, ...probes.map((P, idx) => e(P, { key: idx })))
    })

    const host = await mountProbe(t, store, e(ContextHolder))
    assert.deepEqual([observedPorts.length, host.querySelector('button')?.getAttribute('title')], [1, 'Copy'])
    const base = { ...counts }

    for (let i = 1; i <= 20; i += 1) act(() => store.updateLive((prev) => applyTransientLiveFrame(prev, { live: { conversationId: 1, text: `token-${i}`, tools: [], updatedAt: 1000 + i } as ConversationLive })))
    assert.equal(lastConv1Text, 'token-20')
    assert.deepEqual(counts, { ...base, conv1: base.conv1 + 20 })

    act(() => store.updateLive((prev) => ({ ...prev, pluginDocs: { ...prev.pluginDocs, 'p2/other': { count: 99 } } })))
    assert.deepEqual([counts.docP1, counts.contextHolder], [base.docP1, base.contextHolder])

    const conv1After = counts.conv1
    act(() => store.updateLive((prev) => ({ ...prev, pendingAsks: [makeAsk({ id: 'ask-2', conversationId: 2 })] })))
    assert.deepEqual([counts.conv1, counts.conv2], [conv1After, base.conv2 + 1])

    act(() => store.setTheme('light'))
    assert.deepEqual([lastTheme, counts.pluginCtx, counts.locale, counts.controls, counts.docP1, counts.contextHolder], ['light', base.pluginCtx + 1, base.locale, base.controls, base.docP1, base.contextHolder])

    act(() => store.setLocale('zh-CN'))
    assert.deepEqual([lastLocale, counts.locale, host.querySelector('button')?.getAttribute('title'), counts.controls, counts.docP1, counts.nodes, counts.profiles], ['zh-CN', base.locale + 1, '复制', base.controls, base.docP1, base.nodes, base.profiles])
  })

  test('model badges and plugin text share live names without re-rendering for availability changes', async (t) => {
    const ref = 'magpie/m/auto/gpt-6.2-sol'
    const store = makeTestStore({ models: [] })
    let renders = 0
    function Probe() {
      const display = useModelDisplay()
      renders++
      return <><ModelBadge model={ref} thinkingLevel="high" /><span>{display('tier/scout').name}</span></>
    }
    const host = await mountProbe(t, store, <Probe />)
    const name = () => host.querySelector('.helmx-model-badge-name')?.textContent
    assert.equal(name(), 'gpt-6.2-sol')
    const patch = (label: string, available: boolean) => act(() => {
      const model = { id: ref, provider: 'magpie', modelId: 'm/auto/gpt-6.2-sol', label, available, thinkingLevels: ['high'] }
      ;(store as unknown as { patchCatalog: (p: { models: typeof model[] }) => void }).patchCatalog({ models: [model] })
    })
    patch('GPT-6.2 Sol', true)
    assert.equal(name(), 'GPT-6.2 Sol')
    assert.equal(host.querySelector('.helmx-model-badge')?.getAttribute('title'), `GPT-6.2 Sol (${ref}) · thinking: high`)
    const before = renders
    patch('GPT-6.2 Sol', false)
    assert.equal(renders, before)
    patch('GPT / Sol', false)
    assert.equal(name(), 'GPT / Sol')
    assert.ok(host.textContent?.includes('tier/scout'))
    act(() => store.finishLogoutStateReset())
    assert.equal(name(), 'gpt-6.2-sol')
  })

  test('three-state loaded/auth/error honesty & domain isolation across real bridge (nodes/profiles/models/doc/conversation)', async (t) => {
    const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
    const gpuNode: NodeInfo = { id: 'gpu-1', kind: 'byom', online: true }
    const assistantProfile = { id: 'assistant', name: 'Assistant' } as Profile
    const reviewerProfile = { id: 'reviewer', name: 'Reviewer' } as Profile

    const store = makeTestStore({ authenticated: true, assetsLoaded: false, profilesLoaded: false, nodesLoaded: false, nodes: [], profiles: [], models: [] })
    const renders = { nodes: 0, profiles: 0, models: 0 }
    const obs: { nodes?: HostNodesSlice; profiles?: HostProfilesSlice; models?: HostModelsSlice } = { nodes: [localNode], profiles: [assistantProfile], models: { models: [] } }
    const NodesProbe = React.memo(() => { renders.nodes++; obs.nodes = useHostNodes(); return null })
    const ProfilesProbe = React.memo(() => { renders.profiles++; obs.profiles = useHostProfiles(); return null })
    const ModelsProbe = React.memo(() => { renders.models++; obs.models = useHostModels(); return null })

    const getObs = () => obs
    await mountProbe(t, store, e(React.Fragment, null, e(NodesProbe), e(ProfilesProbe), e(ModelsProbe)))
    assert.ok(getObs().nodes === undefined && getObs().profiles === undefined && getObs().models === undefined)
    assert.deepEqual(renders, { nodes: 1, profiles: 1, models: 1 })

    act(() => store.updateLive((prev) => applySnapshot(prev, makeSnap(1))))
    assert.ok(getObs().nodes === undefined && renders.nodes === 1)
    act(() => store.updateLive((prev) => applySnapshot(prev, makeSnap(2, { nodes: [] }))))
    assert.deepEqual([getObs().nodes, renders], [[], { nodes: 2, profiles: 1, models: 1 }])

    act(() => store.updateLive((prev) => applyEventFrame(prev, { seq: 3, event: { type: 'node.changed', node: localNode } })))
    assert.deepEqual([getObs().nodes?.map((n) => n.id), renders.profiles], [['local'], 1])
    act(() => store.updateLive((prev) => applyEventFrame(prev, { seq: 4, event: { type: 'node.changed', node: gpuNode } })))
    assert.deepEqual(getObs().nodes?.map((n) => n.id), ['local', 'gpu-1'])

    const hydrate = store as unknown as { patchCatalog: (p: { profilesLoaded?: boolean; assetsLoaded?: boolean; profiles?: Profile[]; models?: unknown[] }) => void }
    act(() => hydrate.patchCatalog({ profilesLoaded: true, profiles: [] }))
    assert.deepEqual(getObs().profiles, [])
    const populatedProfiles = [assistantProfile, reviewerProfile]
    act(() => hydrate.patchCatalog({ profiles: populatedProfiles }))
    assert.ok(getObs().profiles === populatedProfiles)
    act(() => hydrate.patchCatalog({ assetsLoaded: true, models: [] }))
    assert.deepEqual(renders, { nodes: 4, profiles: 3, models: 2 })

    act(() => store.finishLogoutStateReset())
    assert.ok(getObs().nodes === undefined && getObs().profiles === undefined && getObs().models === undefined)
    await withFetchStub(async () => jsonOk([gpuNode, localNode]), async () => { await act(async () => { await store.actions.refreshNodes() }) })
    assert.deepEqual(getObs().nodes?.map((n) => n.id), ['local', 'gpu-1'])

    // Unauthenticated doc gate + conversation loadError + reload(force)
    const authStore = makeTestStore({ authenticated: false, assetsLoaded: false, models: [], conversations: [makeConv(5)] })
    const ensuredDocs: Array<[string, string]> = []; const detailCalls: Array<{ id: number; force?: boolean }> = []
    stubStoreActions(authStore, {
      ensurePluginDoc: async (p, d) => { ensuredDocs.push([p, d]); return undefined },
      loadConversationDetail: async (id, force) => { detailCalls.push({ id, force }); return undefined },
    })
    const authObs: { models?: HostModelsSlice; doc: unknown; error?: string } = { models: { models: [] }, doc: 'unset' }
    let reloadConv: (() => void) | undefined
    function AuthProbe() { authObs.models = useHostModels(); authObs.doc = usePluginDoc('catalog'); const c = useConversation(5); authObs.error = c.loadError; reloadConv = c.reload; return null }
    function WithPlugin({ children }: { children: React.ReactNode }) {
      const port = React.useContext(PluginClientHostContext)!
      return e(PluginClientContext.Provider, { value: React.useMemo(() => createPluginClientContext(port, 'p1', 5), [port]) }, children)
    }
    await mountProbe(t, authStore, e(WithPlugin, null, e(AuthProbe)))
    assert.deepEqual([authObs.models, authObs.doc, ensuredDocs, detailCalls], [undefined, undefined, [], [{ id: 5, force: undefined }]])

    act(() => authStore.reportLoad('conversation:5', new Error('network down')))
    assert.equal(authObs.error, 'network down')
    act(() => reloadConv?.())
    assert.deepEqual(detailCalls, [{ id: 5, force: undefined }, { id: 5, force: true }])

    const authHydrate = authStore as unknown as { patchAuth: (p: { authenticated: boolean }) => void; patchCatalog: (p: { assetsLoaded?: boolean; models?: unknown[] }) => void }
    act(() => authHydrate.patchCatalog({ assetsLoaded: true, models: [] }))
    assert.deepEqual(authObs.models?.models, [])
    act(() => authHydrate.patchCatalog({ models: [{ id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] }] }))
    assert.equal(authObs.models?.models.length, 1)
    act(() => authHydrate.patchAuth({ authenticated: true }))
    assert.deepEqual(ensuredDocs, [['p1', 'catalog']])
    act(() => authStore.finishLogoutStateReset())
    assert.equal(authObs.models, undefined)
  })

  test('centralized conversationBackground slice & getServerNow calibrated clock injection', async (t) => {
    const panel: PluginUiContribution = { pluginId: 'builtin:workflow', surface: 'workbench.panel', spec: { id: 'runs', label: 'Runs', badge: { doc: 'run-badges', byConversationField: 'byConversation' }, client: { module: 'index.tsx', export: 'Runs' } } }
    const store = makeTestStore({ locale: 'en', conversations: [makeConv(1)], uiContributions: [panel], pluginDocs: {} })
    let hostRenders = 0; let hostSlice: ReturnType<typeof useConversationBackgroundSlice> | undefined
    const HostBgProbe = React.memo(() => { hostRenders += 1; hostSlice = useConversationBackgroundSlice(); return null })

    await mountProbe(t, store, e(HostBgProbe))
    assert.deepEqual([hostRenders, hostSlice?.snapshot.unknown, hostSlice?.pendingBadgeDocs.has('builtin:workflow/run-badges')], [1, true, true])

    act(() => store.updateLive((prev) => ({
      ...prev, pluginDocs: { ...prev.pluginDocs, 'other:plugin/stats': { x: 1 } },
      conversationLives: { 1: { conversationId: 1, text: 'streaming', tools: [], updatedAt: 5 } },
      conversations: [makeConv(1, { title: 'Renamed Conv 1' })],
    })))
    assert.equal(hostRenders, 1)

    act(() => store.updateLive((prev) => ({ ...prev, pluginDocs: { ...prev.pluginDocs, 'builtin:workflow/run-badges': { byConversation: { '1': { count: 2, tone: 'accent', footerText: '2 Running' } } } } })))
    assert.deepEqual([hostRenders, hostSlice?.snapshot.unknown, hostSlice?.snapshot.byConversation.get(1)], [2, false, { active: true, summary: '2 Running' }])

    const [badgeBefore, pendingBefore] = [hostSlice?.badgeDocs, hostSlice?.pendingBadgeDocs]
    act(() => store.updateLive((prev) => ({ ...prev, conversations: [makeConv(1, { contextUsage: { tokens: 1000, contextWindow: 10000, compacting: true } })] })))
    assert.equal(hostSlice?.snapshot.byConversation.get(1)?.summary, '2 Running · Compacting context')
    act(() => store.setLocale('zh-CN'))
    assert.equal(hostSlice?.snapshot.byConversation.get(1)?.summary, '2 Running · 上下文精简中')
    assert.ok(hostSlice?.badgeDocs === badgeBefore && hostSlice?.pendingBadgeDocs === pendingBefore)

    resetServerClock()
    const skewMs = 15_000; observeServerEpoch(Date.now() - skewMs)
    let sampledPortNow: number | undefined; let sampledHookNow: number | undefined
    try {
      await mountProbe(t, makeTestStore({ conversations: [makeConv(1, { status: 'working' })] }), e(() => { sampledPortNow = React.useContext(PluginClientHostContext)?.getServerNow?.(); sampledHookNow = useSharedNowMs(true); return null }))
      assert.ok(typeof sampledPortNow === 'number' && Number.isFinite(sampledPortNow) && typeof sampledHookNow === 'number' && Math.abs(Date.now() - sampledHookNow - skewMs) < 1500)
    } finally { resetServerClock() }
  })

  test('refreshAssets / refreshNodes / checkAuth concurrency, error honesty, and abort/latest-request-wins contracts', async (t) => {
    const assetStore = makeTestStore({ authenticated: true, assetsLoaded: false, profilesLoaded: false, models: [] })
    let obsModels: HostModelsSlice | undefined = { models: [] }
    await mountProbe(t, assetStore, e(() => { obsModels = useHostModels(); return null }))
    assert.equal(obsModels, undefined)

    let mode: 'fail' | 'empty' | 'populated' = 'fail'
    await withFetchStub(async (input) => {
      if (String(input) !== '/api/models') return jsonOk([])
      if (mode === 'fail') return jsonOk({ error: { code: 'internal_error', message: 'models backend down' } }, 500)
      if (mode === 'empty') return jsonOk({ models: [], thinkingLevels: {} })
      return jsonOk({ models: [{ provider: 'openai', modelId: 'gpt-4o', available: true }], thinkingLevels: { 'openai/gpt-4o': ['off', 'high'] }, defaultModel: 'openai/gpt-4o' })
    }, async () => {
      await act(async () => { await assetStore.actions.refreshAssets() })
      assert.deepEqual([assetStore.getCatalogSlice().assetsLoaded, assetStore.getHostModelsSlice(), obsModels, assetStore.getLoadError('assets:models')], [true, undefined, undefined, 'models backend down'])
      mode = 'empty'; await act(async () => { await assetStore.actions.refreshAssets() })
      assert.deepEqual([obsModels?.models, assetStore.getLoadError('assets:models')], [[], undefined])
      mode = 'populated'; await act(async () => { await assetStore.actions.refreshAssets() })
      assert.deepEqual([obsModels?.models.length, obsModels?.defaultModel], [1, 'openai/gpt-4o'])
      mode = 'fail'; await act(async () => { await assetStore.actions.refreshAssets() })
      assert.deepEqual([obsModels?.models.length, assetStore.getLoadError('assets:models')], [1, 'models backend down'])
    })

    // refreshNodes: dedup, SSE-led preservation, 500 failure, logout abort
    const [localNode, gpuNode, macNode]: [NodeInfo, NodeInfo, NodeInfo] = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }, { id: 'mac', kind: 'byom', online: true }]
    const tokenBefore = getStoredToken()
    const nodeStore = makeTestStore()
    const ids = () => nodeStore.getLiveState().nodes.map((n) => n.id)
    let fetches = 0; let held: { signal: AbortSignal | null | undefined; resolve: (res: Response) => void } | null = null; let failNodes = false
    const nextHeld = async () => { while (held === null) await new Promise((r) => setTimeout(r, 1)); const c = held; held = null; return c }
    try {
      await withFetchStub((input, init) => {
        if (failNodes) return Promise.resolve(jsonOk({ error: { code: 'internal_error', message: 'nodes down' } }, 500))
        assert.equal(String(input), '/api/nodes'); fetches += 1
        return new Promise<Response>((resolve) => { held = { signal: init?.signal, resolve } })
      }, async () => {
        nodeStore.updateLive((prev) => applySnapshot(prev, makeSnap(1, { nodes: [] })))
        const [first, second] = [nodeStore.actions.refreshNodes(), nodeStore.actions.refreshNodes()]
        const held1 = await nextHeld(); assert.equal(fetches, 1)
        held1.resolve(jsonOk([gpuNode, localNode]))
        assert.deepEqual(await first, [localNode, gpuNode]); assert.equal(await second, await first)

        const late = nodeStore.actions.refreshNodes(); const heldLate = await nextHeld()
        nodeStore.updateLive((prev) => applyEventFrame(prev, { seq: 2, event: { type: 'node.changed', node: macNode } }))
        heldLate.resolve(jsonOk([localNode]))
        assert.deepEqual([await late, ids()], [[localNode, gpuNode, macNode], ['local', 'gpu-1', 'mac']])

        failNodes = true
        assert.equal(await nodeStore.actions.refreshNodes(), undefined)
        assert.ok(nodeStore.getNotices().some((n) => n.level === 'error' && n.body === 'nodes down') && Object.keys(nodeStore.getLoadErrorsMap()).length === 0)

        failNodes = false
        const stale = nodeStore.actions.refreshNodes(); const heldStale = await nextHeld()
        nodeStore.prepareLogoutHistoryReset(); nodeStore.finishLogoutStateReset()
        assert.equal(heldStale.signal?.aborted, true)
        nodeStore.updateLive((prev) => applySnapshot(prev, makeSnap(1, { bootId: 'boot-b', nodes: [{ id: 'b-node', kind: 'byom', online: true }] })))
        heldStale.resolve(jsonOk([localNode]))
        assert.deepEqual([await stale, ids()], [undefined, ['b-node']])
      })
    } finally { setStoredToken(tokenBefore) }

    // checkAuth latest-request-wins
    const pending: Array<{ signal?: AbortSignal; resolve: (res: Response) => void; reject: (err: unknown) => void }> = []
    await withFetchStub((input, init) => {
      assert.equal(String(input), '/api/auth/status')
      return new Promise<Response>((resolve, reject) => { pending.push({ signal: init?.signal ?? undefined, resolve, reject }) })
    }, async () => {
      const auth = makeTestStore({ authReady: false, authenticated: false, authConfigured: false, authError: null })
      const c1 = auth.checkAuth(); const c2 = auth.checkAuth()
      assert.deepEqual([pending[0]!.signal?.aborted, pending[1]!.signal?.aborted], [true, false])
      pending[1]!.resolve(jsonOk({ configured: true, authenticated: true })); await c2
      pending[0]!.resolve(jsonOk({ configured: true, authenticated: false })); await c1
      assert.ok(auth.getAuthSlice().authenticated && auth.getAuthSlice().authReady && auth.getAuthSlice().authError === null)

      const c3 = auth.checkAuth(); const c4 = auth.checkAuth()
      pending[3]!.resolve(jsonOk({ configured: true, authenticated: true })); await c4
      pending[2]!.reject(new Error('late network error')); await c3
      assert.ok(auth.getAuthSlice().authenticated && auth.getAuthSlice().authError === null)

      const c5 = auth.checkAuth(); await auth.onAuthenticated('fresh-tok')
      assert.equal(pending[4]!.signal?.aborted, true)
      pending[4]!.resolve(jsonOk({ configured: true, authenticated: false })); await c5
      assert.equal(auth.getAuthSlice().authenticated, true)

      const c6 = auth.checkAuth(); auth.prepareLogoutHistoryReset(); auth.finishLogoutStateReset()
      assert.equal(pending[5]!.signal?.aborted, true)
      pending[5]!.resolve(jsonOk({ configured: true, authenticated: true })); await c6
      assert.equal(auth.getAuthSlice().authenticated, false)

      const c7 = auth.checkAuth(); auth.dispose()
      assert.equal(pending[6]!.signal?.aborted, true)
      pending[6]!.reject(new Error('after dispose')); await c7
      assert.equal(auth.getAuthSlice().authError, null)
    })
  })
})
