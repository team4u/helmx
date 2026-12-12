import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { type LocalizedText } from '@helmx/ui'
import { PluginClientContext, useConversation, usePluginContext } from '@helmx/plugin-client'
import type { ConversationLive, ConversationSummary, HelmxSnapshot } from '@helmx/protocol/browser'
import { mountDomRoot, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeSnapshot as makeBaseSnapshot } from './helpers/fixtures.js'
import { controlledEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { StoreRequestManager } from '../src/lib/request-manager.js'
import {
  HelmxExternalStoreContext,
  useConversationArtifacts,
  useConversationDetail,
  useConversationLive,
  useConversationSummary,
} from '../src/lib/store-context.js'
import { PluginClientHostBridge } from '../src/lib/plugin-host-bridge.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { applySnapshot, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { OmniboxModal } from '../src/omnibox/OmniboxModal.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { PluginCenter } from '../src/plugins/PluginCenter.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { SkillCenter } from '../src/skills/SkillCenter.js'

const makeConv = (id: number, title: string, status: ConversationSummary['status'] = 'idle'): ConversationSummary =>
  makeConversation(id, {
    title,
    cwd: '/tmp/ws',
    model: 'anthropic/claude-sonnet-4-5',
    thinkingLevel: 'off',
    status,
    completionSeq: 0,
    createdAt: 100,
    updatedAt: 100 + id,
  })

const makeSnapshot = (): HelmxSnapshot =>
  makeBaseSnapshot({
    bootId: 'boot-rerender-test',
    conversations: [
      makeConv(1, 'Streaming Conv', 'working'),
      makeConv(2, 'Inactive Split Conv', 'idle'),
    ],
    plugins: [
      makePlugin({ id: 'builtin:mentions', name: 'Role Mentions' }),
      makePlugin({ id: 'test:plugin', name: 'Test Plugin' }),
    ],
    nodes: [
      { id: 'local', kind: 'local', online: true, hostname: 'local', connectedAt: 100, lastSeenAt: 100 },
    ],
  })

const makeStore = () =>
  new HelmxExternalStore({
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    rightFrame: null,
    activeModal: null,
  })

const snapshotSse = (payload: object): string => `event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`
const liveSse = (live: ConversationLive): string => `event: conversation.live\ndata: ${JSON.stringify({ live })}\n\n`

const mountedCleanups: Array<() => Promise<void> | void> = []

describe('helmx-store-rerender-isolation', () => {
  afterEach(async () => {
    while (mountedCleanups.length > 0) await mountedCleanups.pop()?.()
  })

  test('conversation.live 流式增量只重渲染订阅对应会话的子树，不级联重渲染静态面板、Sidebar 与其他分屏会话', async () => {
    window.history.replaceState(null, '', '#/c/1')
    let sseStream: ControlledEventStream | undefined
    let resolvedEventsCount = 0

    const { restore } = stubFetchJson(
      [
        { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
        {
          match: (c) => c.pathname === '/api/events',
          respond: (c: RecordedFetchCall) => {
            const s = controlledEventStream(c.signal ?? null)
            sseStream = s
            resolvedEventsCount++
            s.send(snapshotSse(makeSnapshot()))
            return new Response(s.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
          },
        },
        {
          match: '/api/profiles',
          respond: [{ id: 'assistant', name: 'Assistant', model: 'anthropic/claude-sonnet-4-5', isDefault: true,
            skills: [] }],
        },
        { match: '/api/providers', respond: [{ id: 'anthropic', name: 'Anthropic', custom: false, models: [] }] },
        { match: '/api/credentials', respond: [{ id: 'anthropic', configured: true, source: 'env' }] },
        {
          match: '/api/models',
          respond: {
            models: [{ provider: 'anthropic', modelId: 'claude-sonnet-4-5', available: true }],
            thinkingLevels: { 'anthropic/claude-sonnet-4-5': ['off', 'medium'] },
            defaultModel: 'anthropic/claude-sonnet-4-5',
            defaultThinkingLevel: 'off',
          },
        },
        { match: '/api/skills',
          respond: [{ id: 'skill-a', name: 'Skill A', description: 'Skill A desc', source: 'builtin' }] },
        { match: '/api/nodes', respond: () => makeSnapshot().nodes },
        { match: /^\/api\/conversations\/[12]\/artifacts/, respond: [] },
        {
          match: '/api/conversations/1',
          respond: () =>
            ({ ...makeConv(1, 'Streaming Conv', 'working'), entries: [], lastEntryId: null, hasMore: false }),
        },
        {
          match: '/api/conversations/2',
          respond: () =>
            ({ ...makeConv(2, 'Inactive Split Conv', 'idle'), entries: [], lastEntryId: null, hasMore: false }),
        },
      ],
      { fallback: () => [] },
    )

    const commitCounts: Record<string, number> = {
      sidebar: 0,
      modelCenter: 0,
      skillCenter: 0,
      pluginCenter: 0,
      profileCenter: 0,
      nodeCenter: 0,
      commandPalette: 0,
      timeline2: 0,
      pane1: 0,
      hookProbe2: 0,
      hookProbe1: 0,
      sdkProbe1: 0,
    }
    const bump = (key: string): void => {
      commitCounts[key] = (commitCounts[key] ?? 0) + 1
    }
    const resetCounts = (): void => {
      for (const k of Object.keys(commitCounts)) commitCounts[k] = 0
    }

    let observedConv1DetailLoaded = false
    let observedConv2SummaryReady = false
    let latestProbe1Text = ''
    let latestProbe2Text = ''
    let latestSdk1Text = ''
    let latestSdkLocale = ''

    const LiveProbe1 = (): React.ReactNode => {
      const live = useConversationLive(1)
      const detail = useConversationDetail(1)
      bump('hookProbe1')
      observedConv1DetailLoaded = detail !== undefined
      latestProbe1Text = live?.text ?? ''
      return <div data-testid="probe-1">{latestProbe1Text}</div>
    }

    const InactiveConvSubtree = (): React.ReactNode => {
      const summary = useConversationSummary(2)
      const detail = useConversationDetail(2)
      const live = useConversationLive(2)
      void useConversationArtifacts(2)
      bump('hookProbe2')
      observedConv2SummaryReady = summary !== undefined
      latestProbe2Text = live?.text ?? ''
      if (!summary) return null
      return (
        <ConversationTimeline
          conversation={summary}
          detailEntries={detail?.entries ?? []}
          live={live}
          onRequestEdit={() => {}}
        />
      )
    }

    const pluginStubCtx: NonNullable<React.ContextType<typeof PluginClientContext>> = {
      pluginId: 'test:plugin',
      callAction: async () => undefined,
      fetchRoute: async () => {
        throw new Error('fetchRoute not implemented in test stub')
      },
      openScreen: () => {},
      openConversationDrawer: () => {},
      openSplitScreen: () => {},
      openAgentStandby: () => {},
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: () => {},
      submitInput: async () => {},
      getPluginSessionDoc: async () => undefined,
      getPluginDoc: async () => undefined,
      theme: 'dark',
      locale: 'en',
      translate: (text: LocalizedText) => (typeof text === 'string' ? text : ''),
    }

    const SdkProbe1 = (): React.ReactNode => {
      const conv = useConversation(1)
      const pluginCtx = usePluginContext()
      bump('sdkProbe1')
      latestSdk1Text = conv.live?.text ?? ''
      latestSdkLocale = pluginCtx.locale
      return <div data-testid="sdk-1">{latestSdk1Text}</div>
    }

    const noop = (): void => {}
    mountedCleanups.push(() => {
      sseStream?.end()
      restore()
      localStorage.removeItem('helmx:token')
      window.history.replaceState(null, '', '#/')
      resetPluginClientCache()
    })

    await withMountedRoot(
      <HelmxStoreProvider>
        <React.Profiler id="sidebar" onRender={() => bump('sidebar')}><Sidebar /></React.Profiler>
        <React.Profiler id="model-center" onRender={() => bump('modelCenter')}><ModelCenter /></React.Profiler>
        <React.Profiler id="skill-center" onRender={() => bump('skillCenter')}><SkillCenter /></React.Profiler>
        <React.Profiler id="plugin-center" onRender={() => bump('pluginCenter')}><PluginCenter /></React.Profiler>
        <React.Profiler id="profile-center" onRender={() => bump('profileCenter')}><ProfileCenter /></React.Profiler>
        <React.Profiler id="node-center" onRender={() => bump('nodeCenter')}><NodeCenter /></React.Profiler>
        <React.Profiler id="command-palette" onRender={() => bump('commandPalette')}>
          <OmniboxModal onClose={noop} />
        </React.Profiler>
        <React.Profiler id="pane-1" onRender={() => bump('pane1')}>
          <ConversationPane conversationId={1} isSplit={false} />
        </React.Profiler>
        <React.Profiler id="timeline-2" onRender={() => bump('timeline2')}>
          <InactiveConvSubtree />
        </React.Profiler>
        <LiveProbe1 />
        <PluginClientContext.Provider value={pluginStubCtx}><SdkProbe1 /></PluginClientContext.Provider>
      </HelmxStoreProvider>,
      async ({ host }) => {
        await waitForCondition(
          () => resolvedEventsCount > 0 && sseStream !== undefined && observedConv1DetailLoaded &&
            observedConv2SummaryReady,
        )
        await act(async () => {
          await new Promise((r) => setTimeout(r, 40))
        })

        resetCounts()
        for (let i = 1; i <= 10; i++) {
          await act(async () => {
            sseStream!.send(liveSse({ conversationId: 1, text: `streaming token #${i}`, tools: [],
              updatedAt: 1000 + i }))
          })
        }
        await waitForCondition(() => latestProbe1Text === 'streaming token #10' &&
          latestSdk1Text === 'streaming token #10')

        assert.ok(host.textContent?.includes('streaming token #10'))
        assert.equal(latestSdk1Text, 'streaming token #10')
        assert.equal(latestSdkLocale, 'en')
        for (const k of ['pane1', 'hookProbe1', 'sdkProbe1']) assert.ok((commitCounts[k] ?? 0) >= 1, k)
        for (const k of [
          'sidebar',
          'modelCenter',
          'skillCenter',
          'pluginCenter',
          'profileCenter',
          'nodeCenter',
          'commandPalette',
          'timeline2',
          'hookProbe2',
        ]) {
          assert.equal(commitCounts[k], 0, k)
        }

        resetCounts()
        await act(async () => {
          sseStream!.send(liveSse({ conversationId: 2, text: 'conv 2 streaming frame', tools: [], updatedAt: 2000 }))
        })
        await waitForCondition(() => latestProbe2Text === 'conv 2 streaming frame')
        assert.ok((commitCounts.hookProbe2 ?? 0) >= 1)
        assert.ok((commitCounts.timeline2 ?? 0) >= 1)
        for (const k of ['hookProbe1', 'sidebar', 'modelCenter', 'skillCenter', 'pluginCenter']) {
          assert.equal(commitCounts[k], 0, k)
        }
      },
    )
  })

  test('StoreRequestManager 并发去重、epoch 取消、不可见会话中止与 dispose 清理契约', async () => {
    const manager = new StoreRequestManager()
    let executions = 0
    let resolveFirst!: (val: string) => void
    const p1 = manager.runControlled<string>({
      key: 'conversation:10',
      exec: () => {
        executions++
        return new Promise<string>((r) => {
          resolveFirst = r
        })
      },
    })
    const p2 = manager.runControlled<string>({
      key: 'conversation:10',
      exec: () => {
        executions++
        return Promise.resolve('duplicate')
      },
    })
    assert.equal(p1, p2)
    assert.equal(executions, 1)
    resolveFirst('ok-10')
    assert.equal(await p1, 'ok-10')

    let abortedConv2 = false
    let abortedConv1 = false
    let staleAfterAbort = false
    const req1 = manager.runControlled<string>({
      key: 'conversation:1',
      exec: ({ signal }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedConv1 = true
            resolve('aborted-1')
          })
          setTimeout(() => resolve('kept-1'), 30)
        }),
    })
    const req2 = manager.runControlled<string>({
      key: 'history:2',
      exec: ({ signal, isStale }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedConv2 = true
            staleAfterAbort = isStale()
            resolve('aborted-2')
          })
        }),
    })

    manager.syncVisibleConversations(new Set([1, 2]))
    manager.syncVisibleConversations(new Set([1]))
    assert.equal(abortedConv2, true)
    assert.equal(staleAfterAbort, true)
    assert.equal(await req2, undefined)
    assert.equal(abortedConv1, false)
    assert.equal(await req1, 'kept-1')

    let timerFired = false
    manager.delay(() => {
      timerFired = true
    }, 50)
    manager.dispose()
    await new Promise((r) => setTimeout(r, 75))
    assert.equal(timerFired, false)
  })

  test('HelmxExternalStore 领域隔离、reportLoad 幂等空操作与缺 Provider 显式抛错契约', async () => {
    const store = makeStore()
    let live1 = 0
    let live2 = 0
    let catalog = 0
    let convs = 0
    let loadErrs = 0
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
    store.updateLive((prev) =>
      applyTransientLiveFrame(prev, { live: { conversationId: 1, text: 'hello', tools: [], updatedAt: 500 } }),
    )
    assert.deepEqual([live1, live2, catalog, convs], [1, 0, 0, 0])
    for (const u of unsubs) u()
    store.dispose()

    let observedError: unknown = null
    class CaptureBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean }> {
      override state = { hasError: false }
      static getDerivedStateFromError() {
        return { hasError: true }
      }
      override componentDidCatch(error: unknown) {
        observedError = error
      }
      override render() {
        return this.state.hasError ? null : this.props.children
      }
    }
    const OutsideProviderProbe = (): React.ReactNode => {
      const live = useConversationLive(1)
      return live === undefined ? null : React.createElement('div', null, live.text)
    }
    await withMountedRoot(<CaptureBoundary><OutsideProviderProbe /></CaptureBoundary>, () => {
      assert.ok(observedError instanceof Error)
      assert.match(observedError.message, /must be called inside/)
    })
  })

  test('failedDocs 仅在冷却窗口内抑制重复请求，冷却到期或 retryPluginDoc 可立即重试恢复', async () => {
    const store = makeStore()
    store.requests.failedDocRetryCooldownMs = 40
    store.updateLive((prev) => applySnapshot(prev, makeSnapshot()))

    try {
      let calls = 0
      let shouldFail = true
      await withFetchJson(
        [
          {
            match: '/api/plugins/test%3Aplugin/docs/state',
            respond: () => {
              calls++
              return shouldFail ? jsonOk({ error: 'temporary outage' }, 503) : { value: { ok: true, attempt: calls } }
            },
          },
          {
            match: '/api/plugins/test%3Aplugin/docs/later',
            respond: () => {
              calls++
              return shouldFail ? new Response('err', { status: 503 }) : { value: 'recovered-after-cooldown' }
            },
          },
        ],
        async () => {
          assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'state'), undefined)
          assert.equal(calls, 1)
          assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'state'), undefined)
          assert.equal(calls, 1)

          shouldFail = false
          assert.deepEqual(await store.actions.retryPluginDoc('test:plugin', 'state'), { ok: true, attempt: 2 })
          assert.equal(calls, 2)
          assert.deepEqual(store.getPluginDoc('test:plugin/state'), { ok: true, attempt: 2 })
          assert.equal(store.getLoadError('doc:test:plugin/state'), undefined)

          shouldFail = true
          calls = 0
          assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'later'), undefined)
          assert.equal(calls, 1)
          shouldFail = false
          await new Promise((r) => setTimeout(r, 55))
          assert.equal(await store.actions.ensurePluginDoc('test:plugin', 'later'), 'recovered-after-cooldown')
          assert.equal(calls, 2)
        },
        { fallback: () => ({}) },
      )
    } finally {
      store.dispose()
    }
  })

  test('PluginUiView 按 pluginId 精准订阅且 memoize PluginClientContext：无关插件更新零级联重渲染', async () => {
    const store = makeStore()
    const snap = makeSnapshot()
    snap.plugins = snap.plugins.map((p) =>
      p.id === 'test:plugin' ? { ...p, clientHashes: { 'ctx-probe.tsx': 'seeded' } } : p,
    )
    store.updateLive((prev) => applySnapshot(prev, snap))

    let pluginARenders = 0
    let pluginBRenders = 0
    let uiViewRenders = 0
    const seenContexts: unknown[] = []

    const usePluginSummaryProbe = (pluginId: string) => {
      const external = React.useContext(HelmxExternalStoreContext)!
      const subscribe = React.useCallback(
        (listener: () => void) => external.zustand.subscribe((s) => s.pluginById.get(pluginId), () => listener()),
        [external, pluginId],
      )
      const snapVal = () => external.zustand.getState().pluginById.get(pluginId)
      return React.useSyncExternalStore(subscribe, snapVal, snapVal)
    }
    const PluginAProbe = (): React.ReactNode => {
      const s = usePluginSummaryProbe('test:plugin')
      pluginARenders++
      return <div data-testid="plugin-a-summary">{typeof s?.name === 'string' ? s.name : ''}</div>
    }
    const PluginBProbe = (): React.ReactNode => {
      const s = usePluginSummaryProbe('builtin:mentions')
      pluginBRenders++
      return <div data-testid="plugin-b-summary">{typeof s?.name === 'string' ? s.name : ''}</div>
    }
    const CtxCapture = ({ bump }: { bump?: number }): React.ReactNode => {
      const ctx = usePluginContext()
      seenContexts.push(ctx)
      return <span data-bump={bump ?? 0}>{ctx.pluginId}</span>
    }
    seedPluginClientModule('test:plugin', 'ctx-probe.tsx', { CtxCapture })

    const spec = { client: { module: 'ctx-probe.tsx', export: 'CtxCapture' } }
    const renderTree = (bump: number) => (
      <HelmxExternalStoreContext.Provider value={store}>
        <PluginClientHostBridge store={store}>
          <PluginAProbe />
          <PluginBProbe />
          <React.Profiler id="plugin-ui-view-a" onRender={() => { uiViewRenders++ }}>
            <PluginUiView pluginId="test:plugin" spec={spec} slotProps={{ bump }} />
          </React.Profiler>
        </PluginClientHostBridge>
      </HelmxExternalStoreContext.Provider>
    )

    const mounted = await mountDomRoot(renderTree(1))
    mountedCleanups.push(() => {
      mounted.unmount()
      resetPluginClientCache()
      store.dispose()
    })

    assert.equal(seenContexts.length, 1)
    pluginARenders = pluginBRenders = uiViewRenders = 0

    await act(async () => {
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) => (p.id === 'builtin:mentions' ? { ...p, name: 'Mentions Updated' } : p)),
      }))
    })
    assert.deepEqual([pluginBRenders, pluginARenders, uiViewRenders, seenContexts.length], [1, 0, 0, 1])

    await act(async () => {
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) => (p.id === 'test:plugin' ? { ...p, name: 'Test Plugin v2' } : p)),
      }))
    })
    assert.deepEqual([pluginARenders, pluginBRenders, uiViewRenders, seenContexts.length], [1, 1, 0, 1])

    await mounted.rerender(renderTree(2))
    assert.equal(seenContexts.length, 2)
    assert.ok(seenContexts[0] === seenContexts[1])

    seedPluginClientModule('test:plugin', 'ctx-probe.tsx', { CtxCapture }, 'seeded-v2')
    uiViewRenders = 0
    await act(async () => {
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) =>
          p.id === 'test:plugin' ? { ...p, clientHashes: { 'ctx-probe.tsx': 'seeded-v2' } } : p,
        ),
      }))
    })
    assert.ok(uiViewRenders >= 1)
    assert.equal(seenContexts.length, 3)
    assert.ok(seenContexts[0] === seenContexts[2])
  })

  test('useConversationLive(id, active=false) 在隐藏保活期间冻结快照零重渲染，恢复 active=true 后立即对齐最新流式帧', async () => {
    const store = makeStore()
    store.updateLive((prev) => applySnapshot(prev, makeSnapshot()))
    store.updateLive((prev) =>
      applyTransientLiveFrame(prev, { live: { conversationId: 1, text: 'frame-1', tools: [], updatedAt: 100 } }),
    )

    let renderCount = 0
    let observedText = ''
    const Probe = ({ active }: { active: boolean }): React.ReactNode => {
      const live = useConversationLive(1, active)
      renderCount++
      observedText = live?.text ?? ''
      return <div data-testid="frozen-live">{observedText}</div>
    }
    const renderWithActive = (active: boolean) => (
      <HelmxExternalStoreContext.Provider value={store}><Probe active={active} /></HelmxExternalStoreContext.Provider>
    )

    const mounted = await mountDomRoot(renderWithActive(true))
    mountedCleanups.push(() => {
      mounted.unmount()
      store.dispose()
    })

    assert.equal(observedText, 'frame-1')
    await mounted.rerender(renderWithActive(false))
    assert.equal(observedText, 'frame-1')
    renderCount = 0

    for (let i = 2; i <= 6; i++) {
      await act(async () => {
        store.updateLive((prev) =>
          applyTransientLiveFrame(prev,
            { live: { conversationId: 1, text: `frame-${i}`, tools: [], updatedAt: 100 * i } }),
        )
      })
    }
    assert.equal(renderCount, 0)
    assert.equal(observedText, 'frame-1')

    await mounted.rerender(renderWithActive(true))
    assert.equal(observedText, 'frame-6')

    await act(async () => {
      store.updateLive((prev) =>
        applyTransientLiveFrame(prev, { live: { conversationId: 1, text: 'frame-7', tools: [], updatedAt: 700 } }),
      )
    })
    assert.equal(observedText, 'frame-7')
  })
})
