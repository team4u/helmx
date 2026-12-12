/**
 * Real host bridge integration tests (`HelmxExternalStore` + `PluginClientHostBridge`
 * + real `@helmx/plugin-client` hooks & UI controls).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CopyButton, SearchBox, Select } from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  PluginSlot,
  createPluginClientContext,
  useConversation,
  useConversations,
  useHostModels,
  useHostNodes,
  useHostProfiles,
  usePluginConfig,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginTranslator,
  usePlugins,
  useSharedNowMs,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import type {
  ConversationLive,
  ConversationSummary,
  HelmxSnapshot,
  HostModelsSlice,
  HostNodesSlice,
  HostProfilesSlice,
  NodeInfo,
  PluginUiContribution,
  Profile,
} from '@helmx/protocol'
import { applyEventFrame, applySnapshot, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { useConversationBackgroundSlice } from '../src/lib/store-context.js'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'
import { getStoredToken, setStoredToken } from '../src/lib/api.js'
import { observeServerEpoch, resetServerClock } from '../src/lib/server-clock.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeAsk, makeConversation, makeConversationDetail, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()
const e = React.createElement

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({
    id,
    title: `Conv ${id}`,
    profileId: 'assistant',
    cwd: '/tmp/ws',
    model: 'openai/gpt-4o',
    thinkingLevel: 'off',
    stateChangeSeq: 1,
    completionSeq: 0,
    createdAt: 100,
    updatedAt: 100 + id,
    ...overrides,
  })

function spyAction<K extends keyof HelmxStoreActions>(
  store: HelmxExternalStore,
  key: K,
  impl: HelmxStoreActions[K],
): void {
  ;(store.actions as unknown as Record<K, HelmxStoreActions[K]>)[key] = impl
}

const cleanups: Array<() => void> = []

function mountTree(tree: React.ReactNode): { host: HTMLElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(tree) })
  cleanups.push(() => {
    act(() => root.unmount())
    host.remove()
  })
  return { host, root }
}

const makeSnap = (seq: number, extras: Partial<HelmxSnapshot> = {}): HelmxSnapshot => ({
  bootId: 'boot-1',
  seq,
  conversations: [],
  pendingAsks: [],
  plugins: [],
  ui: [],
  ...extras,
})

describe('plugin-host-bridge', () => {
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  test('stable port handle & streaming isolation: conversationLives bursts only re-render the matching useConversation subscriber', () => {
    const conv1 = makeConv(1, { status: 'working' })
    const conv2 = makeConv(2, { status: 'idle' })
    const store = makeTestStore({
      authenticated: true,
      theme: 'dark',
      locale: 'en',
      assetsLoaded: true,
      models: [{
        id: 'openai/gpt-4o',
        provider: 'openai',
        modelId: 'gpt-4o',
        available: true,
        thinkingLevels: ['off'],
      }],
      conversations: [conv1, conv2],
      conversationDetails: { 1: makeConversationDetail(conv1), 2: makeConversationDetail(conv2) },
      plugins: [makePlugin({ id: 'p1', name: 'Plugin One', publicConfig: { refreshMs: 1000 } })],
      pluginDocs: { 'p1/state': { count: 1 }, 'p2/other': { count: 2 } },
    })

    const observedPorts: PluginClientHostPort[] = []
    const counts = {
      contextHolder: 0,
      conv1: 0,
      conv2: 0,
      convsList: 0,
      plugins: 0,
      config: 0,
      docP1: 0,
      locale: 0,
      pluginCtx: 0,
      models: 0,
      nodes: 0,
      profiles: 0,
      slot: 0,
      controls: 0,
    }
    let lastConv1Text = ''
    let lastTheme: 'light' | 'dark' | undefined
    let lastLocale: string | undefined

    const makeProbe = (key: keyof typeof counts, fn: () => React.ReactNode) =>
      React.memo(function Probe() {
        counts[key] += 1
        return fn()
      })

    const probes = [
      makeProbe('conv1', () => { lastConv1Text = useConversation(1).live?.text ?? ''; return null }),
      makeProbe('conv2', () => { void useConversation(2); return null }),
      makeProbe('convsList', () => { void useConversations(); return null }),
      makeProbe('plugins', () => { void usePlugins(); return null }),
      makeProbe('config', () => { void usePluginConfig(); return null }),
      makeProbe('docP1', () => { void usePluginDoc('state'); return null }),
      makeProbe('locale', () => { lastLocale = usePluginLocale(); void usePluginTranslator(); return null }),
      makeProbe('pluginCtx', () => { lastTheme = usePluginContext().theme; return null }),
      makeProbe('models', () => { void useHostModels(); return null }),
      makeProbe('nodes', () => { void useHostNodes(); return null }),
      makeProbe('profiles', () => { void useHostProfiles(); return null }),
      makeProbe('slot', () => e(PluginSlot, { name: 'owner/zone', ownerPluginId: 'owner', conversationId: 1 })),
      makeProbe('controls', () =>
        e(
          'div',
          null,
          e(CopyButton, { text: 'copy me' }),
          e(SearchBox, { value: '', onChange: () => {} }),
          e(Select, { value: 'a', options: [{ value: 'a', label: 'A' }], onChange: () => {} }),
        ),
      ),
    ]

    const ContextHolder = React.memo(function ContextHolder(): React.ReactNode {
      counts.contextHolder += 1
      const port = React.useContext(PluginClientHostContext)
      assert.ok(port !== null)
      observedPorts.push(port)
      const ctx = React.useMemo(() => createPluginClientContext(port, 'p1', 1), [port])
      return e(PluginClientContext.Provider, { value: ctx }, ...probes.map((P, idx) => e(P, { key: idx })))
    })

    const { host } = mountTree(e(HostStoreProviders, { value: store }, e(ContextHolder)))
    assert.equal(observedPorts.length, 1)
    assert.equal(host.querySelector('button')?.getAttribute('title'), 'Copy')
    const baseline = { ...counts }

    for (let i = 1; i <= 20; i += 1) {
      act(() => {
        store.updateLive((prev) =>
          applyTransientLiveFrame(prev, {
            live: { conversationId: 1, text: `token-${i}`, tools: [], updatedAt: 1000 + i } as ConversationLive,
          }),
        )
      })
    }
    assert.equal(lastConv1Text, 'token-20')
    assert.deepEqual(counts, { ...baseline, conv1: baseline.conv1 + 20 })

    act(() => {
      store.updateLive((prev) => ({ ...prev, pluginDocs: { ...prev.pluginDocs, 'p2/other': { count: 99 } } }))
    })
    assert.equal(counts.docP1, baseline.docP1)
    assert.equal(counts.contextHolder, baseline.contextHolder)

    const conv1AfterStream = counts.conv1
    act(() => {
      store.updateLive((prev) => ({ ...prev, pendingAsks: [makeAsk({ id: 'ask-2', conversationId: 2 })] }))
    })
    assert.equal(counts.conv1, conv1AfterStream)
    assert.equal(counts.conv2, baseline.conv2 + 1)

    act(() => store.setTheme('light'))
    assert.equal(lastTheme, 'light')
    assert.equal(counts.pluginCtx, baseline.pluginCtx + 1)
    assert.equal(counts.locale, baseline.locale)
    assert.equal(counts.controls, baseline.controls)
    assert.equal(counts.docP1, baseline.docP1)
    assert.equal(counts.contextHolder, baseline.contextHolder)

    act(() => store.setLocale('zh-CN'))
    assert.equal(lastLocale, 'zh-CN')
    assert.equal(counts.locale, baseline.locale + 1)
    assert.equal(host.querySelector('button')?.getAttribute('title'), '复制')
    assert.equal(counts.controls, baseline.controls)
    assert.equal(counts.docP1, baseline.docP1)
    assert.equal(counts.nodes, baseline.nodes)
    assert.equal(counts.profiles, baseline.profiles)
  })

  test('three-state loaded honesty & domain isolation across real bridge: useHostNodes and useHostProfiles', async () => {
    const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
    const gpuNode: NodeInfo = { id: 'gpu-1', kind: 'byom', online: true }
    const assistantProfile = { id: 'assistant', name: 'Assistant' } as Profile
    const reviewerProfile = { id: 'reviewer', name: 'Reviewer' } as Profile

    const store = makeTestStore({
      authenticated: true,
      assetsLoaded: false,
      profilesLoaded: false,
      nodesLoaded: false,
      nodes: [],
      profiles: [],
      models: [],
    })

    const renders = { nodes: 0, profiles: 0, models: 0 }
    const observed: { nodes?: HostNodesSlice; profiles?: HostProfilesSlice; models?: HostModelsSlice } = {
      nodes: [localNode],
      profiles: [assistantProfile],
      models: { models: [] },
    }
    const NodesProbe = React.memo(() => { renders.nodes++; observed.nodes = useHostNodes(); return null })
    const ProfilesProbe = React.memo(() => { renders.profiles++; observed.profiles = useHostProfiles(); return null })
    const ModelsProbe = React.memo(() => { renders.models++; observed.models = useHostModels(); return null })

    const getObserved = () => observed
    mountTree(e(HostStoreProviders, { value: store }, e(NodesProbe), e(ProfilesProbe), e(ModelsProbe)))
    assert.ok(getObserved().nodes === undefined && getObserved().profiles === undefined && getObserved().models === undefined)
    assert.deepEqual(renders, { nodes: 1, profiles: 1, models: 1 })

    act(() => store.updateLive((prev) => applySnapshot(prev, makeSnap(1))))
    assert.ok(getObserved().nodes === undefined)
    assert.equal(renders.nodes, 1)

    act(() => store.updateLive((prev) => applySnapshot(prev, makeSnap(2, { nodes: [] }))))
    assert.ok(getObserved().nodes !== undefined && getObserved().nodes!.length === 0)
    assert.deepEqual(renders, { nodes: 2, profiles: 1, models: 1 })

    act(() => store.updateLive((prev) => applyEventFrame(
      prev,
      { seq: 3, event: { type: 'node.changed', node: localNode } },
    )))
    assert.deepEqual(getObserved().nodes?.map((n) => n.id), ['local'])
    assert.equal(renders.nodes, 3)
    assert.equal(renders.profiles, 1)

    act(() => store.updateLive((prev) => applyEventFrame(
      prev,
      { seq: 4, event: { type: 'node.changed', node: gpuNode } },
    )))
    assert.deepEqual(getObserved().nodes?.map((n) => n.id), ['local', 'gpu-1'])
    assert.equal(renders.nodes, 4)

    const hydrate = store as unknown as {
      patchCatalog: (p: {
        profilesLoaded?: boolean;
        assetsLoaded?: boolean;
        profiles?: Profile[];
        models?: unknown[]
      }) => void
    }
    act(() => hydrate.patchCatalog({ profilesLoaded: true, profiles: [] }))
    assert.ok(getObserved().profiles !== undefined && getObserved().profiles!.length === 0)
    assert.deepEqual(renders, { nodes: 4, profiles: 2, models: 1 })

    const populatedProfiles = [assistantProfile, reviewerProfile]
    act(() => hydrate.patchCatalog({ profiles: populatedProfiles }))
    assert.ok(getObserved().profiles === populatedProfiles)
    assert.deepEqual(renders, { nodes: 4, profiles: 3, models: 1 })

    act(() => hydrate.patchCatalog({ assetsLoaded: true, models: [] }))
    assert.deepEqual(renders, { nodes: 4, profiles: 3, models: 2 })

    act(() => store.finishLogoutStateReset())
    assert.ok(getObserved().nodes === undefined && getObserved().profiles === undefined && getObserved().models === undefined)

    await withFetchStub(async () => jsonOk([gpuNode, localNode]), async () => {
      await act(async () => { await store.actions.refreshNodes() })
    })
    assert.deepEqual(getObserved().nodes?.map((n) => n.id), ['local', 'gpu-1'])
  })

  test('three-state loaded/auth/error honesty across real bridge: useHostModels, usePluginDoc, and useConversation', () => {
    const store = makeTestStore({
      authenticated: false,
      assetsLoaded: false,
      models: [],
      conversations: [makeConv(5)],
    })
    const ensuredDocs: Array<[string, string]> = []
    const detailCalls: Array<{ id: number; force?: boolean }> = []
    spyAction(
      store,
      'ensurePluginDoc',
      async (pluginId, docName) => { ensuredDocs.push([pluginId, docName]); return undefined },
    )
    spyAction(
      store,
      'loadConversationDetail',
      async (id, force) => { detailCalls.push({ id, force }); return undefined },
    )

    const observed: {
      models?: HostModelsSlice;
      doc: unknown;
      error?: string
    } = { models: { models: [] }, doc: 'unset' }
    let reloadConv: (() => void) | undefined

    function Probe() {
      observed.models = useHostModels()
      observed.doc = usePluginDoc('catalog')
      const conv = useConversation(5)
      observed.error = conv.loadError
      reloadConv = conv.reload
      return null
    }
    function WithPlugin({ children }: { children: React.ReactNode }) {
      const port = React.useContext(PluginClientHostContext)!
      const ctx = React.useMemo(() => createPluginClientContext(port, 'p1', 5), [port])
      return e(PluginClientContext.Provider, { value: ctx }, children)
    }

    const getObserved = () => observed
    mountTree(e(HostStoreProviders, { value: store }, e(WithPlugin, null, e(Probe))))
    assert.ok(getObserved().models === undefined)
    assert.equal(getObserved().doc, undefined)
    assert.deepEqual(ensuredDocs, [])
    assert.deepEqual(detailCalls, [{ id: 5, force: undefined }])

    act(() => store.reportLoad('conversation:5', new Error('network down')))
    assert.equal(getObserved().error, 'network down')
    assert.equal(detailCalls.length, 1)
    act(() => reloadConv?.())
    assert.deepEqual(detailCalls, [{ id: 5, force: undefined }, { id: 5, force: true }])

    const hydrate = store as unknown as {
      patchAuth: (p: { authenticated: boolean }) => void
      patchCatalog: (p: { assetsLoaded?: boolean; models?: unknown[] }) => void
    }
    act(() => hydrate.patchCatalog({ assetsLoaded: true, models: [] }))
    assert.ok(getObserved().models !== undefined && getObserved().models!.models.length === 0)

    act(() =>
      hydrate.patchCatalog({
        models: [{
          id: 'openai/gpt-4o',
          provider: 'openai',
          modelId: 'gpt-4o',
          available: true,
          thinkingLevels: ['off'],
        }],
      }),
    )
    assert.equal(getObserved().models?.models.length, 1)

    act(() => hydrate.patchAuth({ authenticated: true }))
    assert.deepEqual(ensuredDocs, [['p1', 'catalog']])

    act(() => store.finishLogoutStateReset())
    assert.ok(getObserved().models === undefined)
  })

  test('centralized conversationBackground slice: host honest unknown gate and immune to unrelated churn', () => {
    const panelContribution: PluginUiContribution = {
      pluginId: 'builtin:workflow',
      surface: 'workbench.panel',
      spec: {
        id: 'runs',
        label: 'Runs',
        badge: { doc: 'run-badges', byConversationField: 'byConversation' },
        client: { module: 'index.tsx', export: 'Runs' },
      },
    }
    const store = makeTestStore({
      locale: 'en',
      conversations: [makeConv(1, { status: 'idle' })],
      uiContributions: [panelContribution],
      pluginDocs: {},
    })

    let hostRenders = 0
    let hostSlice: ReturnType<typeof useConversationBackgroundSlice> | undefined
    const HostBgProbe = React.memo(() => {
      hostRenders += 1
      hostSlice = useConversationBackgroundSlice()
      return null
    })

    mountTree(e(HostStoreProviders, { value: store }, e(HostBgProbe)))
    assert.equal(hostRenders, 1)
    assert.equal(hostSlice?.snapshot.unknown, true)
    assert.equal(hostSlice?.badgeDocs.length, 1)
    assert.equal(hostSlice?.pendingBadgeDocs.has('builtin:workflow/run-badges'), true)

    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        pluginDocs: { ...prev.pluginDocs, 'other:plugin/stats': { x: 1 } },
        conversationLives: { 1: { conversationId: 1, text: 'streaming', tools: [], updatedAt: 5 } },
        conversations: [makeConv(1, { status: 'idle', title: 'Renamed Conv 1' })],
      }))
    })
    assert.equal(hostRenders, 1)

    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        pluginDocs: {
          ...prev.pluginDocs,
          'builtin:workflow/run-badges': { byConversation: { '1': {
            count: 2,
            tone: 'accent',
            footerText: '2 Running',
          } } },
        },
      }))
    })
    assert.equal(hostRenders, 2)
    assert.equal(hostSlice?.snapshot.unknown, false)
    assert.deepEqual(hostSlice?.snapshot.byConversation.get(1), { active: true, summary: '2 Running' })

    const badgeDocsBeforeLocale = hostSlice?.badgeDocs
    const pendingBeforeLocale = hostSlice?.pendingBadgeDocs
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        conversations: [makeConv(
          1,
          { status: 'idle', contextUsage: { tokens: 1000, contextWindow: 10000, compacting: true } },
        )],
      }))
    })
    assert.equal(hostSlice?.snapshot.byConversation.get(1)?.summary, '2 Running · Compacting context')
    act(() => store.setLocale('zh-CN'))
    assert.equal(hostSlice?.snapshot.byConversation.get(1)?.summary, '2 Running · 上下文精简中')
    assert.ok(hostSlice?.badgeDocs === badgeDocsBeforeLocale)
    assert.ok(hostSlice?.pendingBadgeDocs === pendingBeforeLocale)
  })

  test('PluginClientHostPort.getServerNow injects calibrated serverNow for SDK useSharedNowMs consumers', () => {
    resetServerClock()
    const skewMs = 15_000
    observeServerEpoch(Date.now() - skewMs)

    const store = makeTestStore({ conversations: [makeConv(1, { status: 'working' })] })
    let sampledPortNow: number | undefined
    let sampledHookNow: number | undefined
    function ClockProbe() {
      sampledPortNow = React.useContext(PluginClientHostContext)?.getServerNow?.()
      sampledHookNow = useSharedNowMs(true)
      return null
    }
    try {
      mountTree(e(HostStoreProviders, { value: store }, e(ClockProbe)))
      assert.ok(typeof sampledPortNow === 'number' && Number.isFinite(sampledPortNow))
      assert.ok(typeof sampledHookNow === 'number' && Number.isFinite(sampledHookNow))
      assert.ok(Math.abs(Date.now() - sampledHookNow - skewMs) < 1500)
    } finally {
      resetServerClock()
    }
  })

  test('refreshAssets: failed /api/models must not mark models empty-and-loaded; subsequent success recovers cleanly', async () => {
    const store = makeTestStore({ authenticated: true, assetsLoaded: false, profilesLoaded: false, models: [] })
    let observedHostModels: HostModelsSlice | undefined = { models: [] }
    function ModelsProbe() {
      observedHostModels = useHostModels()
      return null
    }
    mountTree(e(HostStoreProviders, { value: store }, e(ModelsProbe)))
    assert.ok(observedHostModels === undefined)

    let mode: 'fail' | 'empty' | 'populated' = 'fail'
    await withFetchStub(
      async (input) => {
        if (String(input) !== '/api/models') return jsonOk([])
        if (mode === 'fail') return jsonOk({ error: { code: 'internal_error', message: 'models backend down' } }, 500)
        if (mode === 'empty') return jsonOk({ models: [], thinkingLevels: {} })
        return jsonOk({
          models: [{ provider: 'openai', modelId: 'gpt-4o', available: true }],
          thinkingLevels: { 'openai/gpt-4o': ['off', 'high'] },
          defaultModel: 'openai/gpt-4o',
        })
      },
      async () => {
        const getModels = () => observedHostModels
        await act(async () => { await store.actions.refreshAssets() })
        assert.equal(store.getCatalogSlice().assetsLoaded, true)
        assert.ok(store.getHostModelsSlice() === undefined && getModels() === undefined)
        assert.equal(store.getLoadError('assets:models'), 'models backend down')

        mode = 'empty'
        await act(async () => { await store.actions.refreshAssets() })
        assert.ok(getModels() !== undefined && getModels()!.models.length === 0)
        assert.equal(store.getLoadError('assets:models'), undefined)

        mode = 'populated'
        await act(async () => { await store.actions.refreshAssets() })
        assert.equal(getModels()?.models.length, 1)
        assert.equal(getModels()?.defaultModel, 'openai/gpt-4o')

        mode = 'fail'
        await act(async () => { await store.actions.refreshAssets() })
        assert.equal(getModels()?.models.length, 1)
        assert.equal(store.getLoadError('assets:models'), 'models backend down')
      },
    )
  })

  test('refreshNodes contract: dedup, logout abort, failure resolves undefined, and an SSE-led list survives a late HTTP response', async () => {
    const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
    const gpuNode: NodeInfo = { id: 'gpu-1', kind: 'byom', online: true }
    const macNode: NodeInfo = { id: 'mac', kind: 'byom', online: true }
    const tokenBefore = getStoredToken()
    const store = makeTestStore()
    const ids = () => store.getLiveState().nodes.map((n) => n.id)

    let fetches = 0
    let held: { signal: AbortSignal | null | undefined; resolve: (res: Response) => void } | null = null
    let failMode = false
    const nextHeld = async () => {
      while (held === null) await new Promise((r) => setTimeout(r, 1))
      const call = held
      held = null
      return call
    }

    try {
      await withFetchStub(
        (input, init) => {
          if (failMode) return Promise.resolve(jsonOk(
            { error: { code: 'internal_error', message: 'nodes down' } },
            500,
          ))
          assert.equal(String(input), '/api/nodes')
          fetches += 1
          return new Promise<Response>((resolve) => { held = { signal: init?.signal, resolve } })
        },
        async () => {
          store.updateLive((prev) => applySnapshot(prev, makeSnap(1, { nodes: [] })))

          const first = store.actions.refreshNodes()
          const second = store.actions.refreshNodes()
          const heldFirst = await nextHeld()
          assert.equal(fetches, 1)
          heldFirst.resolve(jsonOk([gpuNode, localNode]))
          assert.deepEqual(await first, [localNode, gpuNode])
          assert.equal(await second, await first)
          assert.deepEqual(ids(), ['local', 'gpu-1'])

          const late = store.actions.refreshNodes()
          const heldLate = await nextHeld()
          store.updateLive((prev) => applyEventFrame(prev, { seq: 2, event: { type: 'node.changed', node: macNode } }))
          heldLate.resolve(jsonOk([localNode]))
          assert.deepEqual(await late, [localNode, gpuNode, macNode])
          assert.deepEqual(ids(), ['local', 'gpu-1', 'mac'])

          failMode = true
          assert.equal(await store.actions.refreshNodes(), undefined)
          assert.deepEqual(ids(), ['local', 'gpu-1', 'mac'])
          assert.ok(store.getNotices().some((n) => n.level === 'error' && n.body === 'nodes down'))
          assert.deepEqual(store.getLoadErrorsMap(), {})

          failMode = false
          const stale = store.actions.refreshNodes()
          const heldStale = await nextHeld()
          store.prepareLogoutHistoryReset()
          store.finishLogoutStateReset()
          assert.equal(heldStale.signal?.aborted, true)
          store.updateLive((prev) => applySnapshot(
            prev,
            makeSnap(1, { bootId: 'boot-b', nodes: [{ id: 'b-node', kind: 'byom', online: true }] }),
          ))
          heldStale.resolve(jsonOk([localNode]))
          assert.equal(await stale, undefined)
          assert.deepEqual(ids(), ['b-node'])
        },
      )
    } finally {
      setStoredToken(tokenBefore)
    }
  })

  test('checkAuth latest-request-wins: stale resolutions, stale rejections, onAuthenticated, logout, and dispose cannot regress auth state', async () => {
    const pending: Array<{
      signal: AbortSignal | undefined;
      resolve: (res: Response) => void;
      reject: (err: unknown) => void
    }> = []
    await withFetchStub(
      (input, init) => {
        assert.equal(String(input), '/api/auth/status')
        return new Promise<Response>((resolve, reject) => { pending.push({
          signal: init?.signal ?? undefined,
          resolve,
          reject,
        }) })
      },
      async () => {
        const store = makeTestStore({ authReady: false, authenticated: false, authConfigured: false, authError: null })

        const call1 = store.checkAuth()
        const call2 = store.checkAuth()
        assert.equal(pending.length, 2)
        assert.equal(pending[0]!.signal?.aborted, true)
        assert.equal(pending[1]!.signal?.aborted, false)

        pending[1]!.resolve(jsonOk({ configured: true, authenticated: true }))
        await call2
        assert.equal(store.getAuthSlice().authenticated, true)
        assert.equal(store.getAuthSlice().authReady, true)
        assert.equal(store.getAuthSlice().authError, null)

        pending[0]!.resolve(jsonOk({ configured: true, authenticated: false }))
        await call1
        assert.equal(store.getAuthSlice().authenticated, true)
        assert.equal(store.getAuthSlice().authError, null)

        const call3 = store.checkAuth()
        const call4 = store.checkAuth()
        pending[3]!.resolve(jsonOk({ configured: true, authenticated: true }))
        await call4
        pending[2]!.reject(new Error('late network error'))
        await call3
        assert.equal(store.getAuthSlice().authenticated, true)
        assert.equal(store.getAuthSlice().authError, null)

        const call5 = store.checkAuth()
        await store.onAuthenticated('fresh-tok')
        assert.equal(pending[4]!.signal?.aborted, true)
        pending[4]!.resolve(jsonOk({ configured: true, authenticated: false }))
        await call5
        assert.equal(store.getAuthSlice().authenticated, true)

        const call6 = store.checkAuth()
        store.prepareLogoutHistoryReset()
        store.finishLogoutStateReset()
        assert.equal(pending[5]!.signal?.aborted, true)
        pending[5]!.resolve(jsonOk({ configured: true, authenticated: true }))
        await call6
        assert.equal(store.getAuthSlice().authenticated, false)

        const call7 = store.checkAuth()
        store.dispose()
        assert.equal(pending[6]!.signal?.aborted, true)
        pending[6]!.reject(new Error('after dispose'))
        await call7
        assert.equal(store.getAuthSlice().authError, null)
      },
    )
  })
})
