/**
 * Primary `ScreenWindowStage` `<Activity>` keep-alive, scroll preservation,
 * sidebar portal claim handoff, multi-doc dynamic tab metadata, and async
 * `onBeforeTabClose` veto + auto-activate integration tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
import * as React from 'react'
import { act, useState } from 'react'
import type { Root } from 'react-dom/client'
import type { PluginUiContribution } from '@helmx/protocol'
import { ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  DEFAULT_SCREEN_WINDOW_LIMIT,
  pruneScreenWindows,
  touchScreenWindows,
  type ScreenWindowEntry,
} from '../src/screens/screen-window-model.js'

ensureHappyDom()
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const {
  Screen,
  ScreenTopbarTrailingContext,
  TooltipProvider,
  useKeepAliveCleanup,
  useScreenSidebarHosted,
  useScreenTabHost,
} = await import('@helmx/ui')
import type { StatusLightTone } from '@helmx/ui'
const { useScreenParams } = await import('@helmx/plugin-client')
const { createRoot } = await import('react-dom/client')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { ScreenWindowStage } = await import('../src/screens/ScreenWindowStage.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { useLocationTargets } = await import('../src/lib/store-context.js')

const originalFetch = globalThis.fetch

let root: Root | undefined
let host: HTMLElement | undefined
let activeStore: HelmxExternalStore | undefined

function mount(element: React.ReactElement): void {
  if (root !== undefined) {
    act(() => root?.unmount())
  }
  host?.remove()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host!)
    root.render(element)
  })
}

async function settle(): Promise<void> {
  await act(async () => {
    await flushMacrotask(0)
  })
}

function makeClientFetch(hashByPlugin: Record<string, string>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    for (const [pluginId, hash] of Object.entries(hashByPlugin)) {
      if (url.includes(`/api/plugins/${encodeURIComponent(pluginId)}/client.mjs`)) {
        return new Response('', { status: 200, headers: { 'x-helmx-client-hash': hash } })
      }
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
}

const MULTI_DOC_NOTES_UI: PluginUiContribution[] = [
  {
    pluginId: 'ext:notes',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Notes', 'zh-CN': '笔记' },
      icon: 'book-open',
      workspaceTabs: {
        keyParams: ['vault', 'path'],
        requiredKeyParams: ['path'],
        itemIcon: 'file-text',
        titleParam: 'path',
      },
      client: { module: 'index.tsx', export: 'NotesScreen' },
    },
  },
  {
    pluginId: 'ext:notes',
    surface: 'sidebar.item',
    spec: {
      id: 'notes-nav',
      label: { en: 'Notes', 'zh-CN': '笔记' },
      icon: 'book-open',
      target: 'screen:ext:notes/library',
      order: 5,
      quickEntry: true,
    },
  },
]

function ScreenStageHarness({ limit }: { limit?: number }): React.JSX.Element {
  const { primaryTarget } = useLocationTargets()
  return (
    <ScreenSidebarSlotProvider>
      <div className="helmx-shell">
        <Sidebar />
        <main className="helmx-main-stage">
          <div className="helmx-primary-pane">
            <ScreenWindowStage
              activeScreenTarget={primaryTarget.kind === 'screen' ? primaryTarget : null}
              {...(limit !== undefined ? { limit } : {})}
            />
          </div>
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
}

describe('screen-window-keepalive', () => {
  before(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  }, { timeout: 60_000 })

  afterEach(() => {
    if (root !== undefined) {
      act(() => root?.unmount())
    }
    root = undefined
    host?.remove()
    host = undefined
    activeStore?.dispose()
    activeStore = undefined
    document.body.innerHTML = ''
    globalThis.fetch = originalFetch
    resetPluginClientCache()
  }, { timeout: 60_000 })

  test('pure screen-window-model: default limit is 16, two-tier LRU preserves active/dirty and prefers evicting idle over busy while strictly enforcing limit, and pruneScreenWindows drops closed & removed screens', { timeout: 60_000 }, () => {
    assert.equal(DEFAULT_SCREEN_WINDOW_LIMIT, 16)
    let windows: ReadonlyArray<ScreenWindowEntry> = []
    const dirty = new Set<string>(['screen:ext:notes/library?path=a.md'])

    windows = touchScreenWindows(
      windows,
      { tabKey: 'screen:ext:notes/library?path=a.md', target: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'a.md' } } },
      2,
      dirty,
    )
    windows = touchScreenWindows(
      windows,
      { tabKey: 'screen:ext:notes/library?path=b.md', target: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'b.md' } } },
      2,
      dirty,
    )
    // Adding c.md with limit=2 must evict clean b.md (not dirty a.md, not active c.md)
    windows = touchScreenWindows(
      windows,
      { tabKey: 'screen:ext:notes/library?path=c.md', target: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'c.md' } } },
      2,
      dirty,
    )
    assert.deepEqual(
      windows.map((w) => w.tabKey),
      ['screen:ext:notes/library?path=a.md', 'screen:ext:notes/library?path=c.md'],
      'dirty a.md must survive LRU eviction over clean b.md',
    )

    // Two-tier LRU: evicts newer idle window before older busy (working/blocked) window,
    // and falls back to oldest busy window when all evictable entries are busy (strict ceiling).
    const makeTerm = (id: string) => ({
      tabKey: `screen:builtin:terminal/workspace?id=${id}`,
      target: {
        kind: 'screen' as const,
        pluginId: 'builtin:terminal',
        screenId: 'workspace',
        params: { id },
      },
    })
    let termWindows: ReadonlyArray<ScreenWindowEntry> = []
    const busy = new Set<string>([makeTerm('t1').tabKey])
    termWindows = touchScreenWindows(termWindows, makeTerm('t1'), 2, undefined, busy)
    termWindows = touchScreenWindows(termWindows, makeTerm('t2'), 2, undefined, busy)
    termWindows = touchScreenWindows(termWindows, makeTerm('t3'), 2, undefined, busy)
    assert.deepEqual(
      termWindows.map((w) => w.tabKey),
      [makeTerm('t1').tabKey, makeTerm('t3').tabKey],
      'idle t2 must be evicted before older busy t1',
    )

    // When all non-active windows are busy, pool still stays strictly capped at limit=2
    const allBusy = new Set<string>([makeTerm('t1').tabKey, makeTerm('t3').tabKey])
    termWindows = touchScreenWindows(termWindows, makeTerm('t4'), 2, undefined, allBusy)
    assert.equal(termWindows.length, 2)
    assert.deepEqual(
      termWindows.map((w) => w.tabKey),
      [makeTerm('t3').tabKey, makeTerm('t4').tabKey],
      'oldest busy t1 must be evicted once no idle candidate remains',
    )

    // Prune when a.md closes from workspaceTabs
    const afterClose = pruneScreenWindows(windows, {
      openTabKeys: new Set(['screen:ext:notes/library?path=c.md']),
      activeTabKey: 'screen:ext:notes/library?path=c.md',
      validScreenCoords: new Set(['ext:notes/library']),
      screensLoaded: true,
    })
    assert.deepEqual(afterClose.map((w) => w.tabKey), ['screen:ext:notes/library?path=c.md'])

    // Prune when plugin screen disappears
    const afterDisable = pruneScreenWindows(afterClose, {
      openTabKeys: new Set(['screen:ext:notes/library?path=c.md']),
      activeTabKey: 'screen:ext:notes/library?path=c.md',
      validScreenCoords: new Set(),
      screensLoaded: true,
    })
    assert.equal(afterDisable.length, 0)
  })

  test('Activity keep-alive preserves local state, frozen params, scrollTop/scrollLeft, blocks hidden setParams leaks, and hands off sidebar claim atomically across multi-doc tabs', { timeout: 60_000 }, async () => {
    const observedParamsByInstance = new Map<string, string[]>()
    const capturedSetParams = new Map<string, (patch: Record<string, string | undefined>) => void>()

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const scope = useScreenParams()
          const path = scope?.params.path ?? ''
          const [initialPath] = useState(path)
          const [draft, setDraft] = useState(`draft:${path}`)
          const { hosted: sidebarHosted } = useScreenSidebarHosted()
          const tabHost = useScreenTabHost()

          if (scope?.setParams !== undefined && !capturedSetParams.has(initialPath)) {
            capturedSetParams.set(initialPath, scope.setParams)
          }
          const log = observedParamsByInstance.get(initialPath) ?? []
          log.push(path)
          observedParamsByInstance.set(initialPath, log)

          return (
            <Screen
              title={path || 'All Notes'}
              tabTitle={path ? `Note ${path}` : undefined}
              tabIcon={path ? 'file-text' : 'book-open'}
              sidebarTitle={`Sidebar ${path}`}
              sidebar={
                sidebarHosted ? (
                  <div className="notes-tree-probe" data-tree-path={path}>
                    Tree for {path}
                  </div>
                ) : undefined
              }
            >
              <div
                className="notes-scroll-container"
                data-note-path={path}
                data-tab-active={String(tabHost.active)}
                data-multi-doc={String(tabHost.multiDocHosted)}
              >
                <span className="draft-value">{draft}</span>
                <button
                  type="button"
                  className="mutate-draft-btn"
                  onClick={() => setDraft(`edited:${path}`)}
                >
                  Edit
                </button>
              </div>
            </Screen>
          )
        },
      },
      'notes-ka-hash-1',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-ka-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'inbox/a.md' },
      },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <ScreenStageHarness />
      </HostStoreProviders>,
    )
    await settle()

    const keyA = 'screen:ext:notes/library?path=inbox%2Fa.md&vault=default'
    const keyB = 'screen:ext:notes/library?path=inbox%2Fb.md&vault=default'

    const frameA = host!.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    assert.ok(frameA !== null, 'Frame A mounts in ScreenWindowStage')
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'true')
    assert.equal(frameA.querySelector('.pane-title')?.textContent, 'Note inbox/a.md', 'dynamic tabTitle updates ScreenFrame topbar')
    assert.equal(frameA.querySelector('.notes-scroll-container')?.getAttribute('data-multi-doc'), 'true')
    assert.equal(frameA.querySelector('.notes-scroll-container')?.getAttribute('data-tab-active'), 'true')

    // Sidebar claimed by Note A
    const pluginSlot = host!.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.equal(pluginSlot.hidden, false)
    assert.equal(pluginSlot.querySelectorAll('.notes-tree-probe').length, 1)
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/a.md')

    // Mutate Note A local state & scroll position
    const scrollerA = frameA.querySelector<HTMLElement>('.notes-scroll-container')!
    await act(async () => {
      frameA.querySelector<HTMLButtonElement>('.mutate-draft-btn')!.click()
      scrollerA.scrollTop = 240
      scrollerA.scrollLeft = 18
      scrollerA.dispatchEvent(new Event('scroll'))
    })
    assert.equal(frameA.querySelector('.draft-value')?.textContent, 'edited:inbox/a.md')

    // Open Note B as pinned peer workspace tab
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'inbox/b.md' },
        },
        { tabMode: 'pinned', history: 'push' },
      )
    })
    await settle()

    const frameB = host!.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyB}"]`)!
    assert.ok(frameB !== null, 'Frame B mounts as peer frame')
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'false')
    assert.equal(frameA.hidden, true)
    assert.equal(frameB.getAttribute('data-screen-frame-visible'), 'true')
    assert.equal(frameB.hidden, false)
    assert.equal(frameB.querySelector('.pane-title')?.textContent, 'Note inbox/b.md')

    // Hidden Note A never observed Note B's params, and calling Note A's captured setParams while hidden is ignored
    assert.ok(
      (observedParamsByInstance.get('inbox/a.md') ?? []).every((p) => p === 'inbox/a.md'),
      'hidden Note A frame must keep frozen targetOverride and never see inbox/b.md',
    )
    const hiddenSetParamsA = capturedSetParams.get('inbox/a.md')
    assert.ok(hiddenSetParamsA !== undefined)
    await act(async () => {
      hiddenSetParamsA({ path: 'inbox/corrupted.md' })
    })
    assert.deepEqual(
      store.getPrimaryTarget(),
      {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'inbox/b.md' },
      },
      'hidden <Activity> frame calling setParams must not mutate active primaryTarget',
    )

    // Sidebar claim handed off atomically to Note B with zero duplicate nodes
    assert.equal(pluginSlot.hidden, false)
    assert.equal(pluginSlot.querySelectorAll('.notes-tree-probe').length, 1, 'no duplicate portalled sidebar trees')
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/b.md')

    // Simulate real browser resetting hidden element scrollTop to 0 while display:none
    scrollerA.scrollTop = 0
    scrollerA.scrollLeft = 0

    // Switch back to Note A -> preserves DOM instance, draft state, scrollTop/scrollLeft, and reclaims sidebar
    await act(async () => {
      store.actions.activateWorkspaceTab(keyA)
    })
    await settle()

    const scrollerAAfter = frameA.querySelector<HTMLElement>('.notes-scroll-container')!
    assert.ok(scrollerAAfter === scrollerA, 'Note A DOM node preserved without remounting')
    assert.equal(frameA.querySelector('.draft-value')?.textContent, 'edited:inbox/a.md', 'Note A React state preserved')
    assert.equal(scrollerA.scrollTop, 240, 'Note A scrollTop restored across Activity hidden->visible')
    assert.equal(scrollerA.scrollLeft, 18, 'Note A scrollLeft restored across Activity hidden->visible')
    assert.equal(pluginSlot.querySelectorAll('.notes-tree-probe').length, 1)
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/a.md')
  })

  test('dirty metadata survives <Activity mode="hidden">, auto-pins preview tab, and async onBeforeTabClose veto auto-activates hidden tab', { timeout: 60_000 }, async () => {
    let guardCalls = 0
    let resolveGuard: ((allow: boolean) => void) | null = null

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const scope = useScreenParams()
          const path = scope?.params.path ?? ''
          const [dirty, setDirty] = useState(false)
          const [confirmOpen, setConfirmOpen] = useState(false)
          const { closeTab } = useScreenTabHost()

          const handleBeforeClose = React.useCallback((): Promise<boolean> => {
            guardCalls += 1
            return new Promise<boolean>((resolve) => {
              resolveGuard = (allow: boolean) => {
                if (!allow) setConfirmOpen(true)
                resolve(allow)
              }
            })
          }, [])

          return (
            <Screen
              title={path}
              tabTitle={`Doc ${path}`}
              tabDirty={dirty}
              onBeforeTabClose={dirty ? handleBeforeClose : undefined}
            >
              <div data-doc-body={path} data-confirm-open={String(confirmOpen)}>
                <button
                  type="button"
                  className="mark-dirty-btn"
                  onClick={() => setDirty(true)}
                >
                  Mark dirty
                </button>
                <button
                  type="button"
                  className="discard-close-btn"
                  onClick={() => closeTab?.({ force: true })}
                >
                  Discard and close
                </button>
              </div>
            </Screen>
          )
        },
      },
      'notes-guard-hash-1',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-guard-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
      profiles: [{ id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as never],
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <ScreenStageHarness />
      </HostStoreProviders>,
    )
    await settle()

    const keyA = 'screen:ext:notes/library?path=a.md&vault=default'
    const keyB = 'screen:ext:notes/library?path=b.md&vault=default'

    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'a.md' },
        },
        { tabMode: 'preview' },
      )
    })
    await settle()

    // Explicit preview: true; marking dirty promotes to pinned + dirty: true + caches persisted label
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.preview, true)
    const frameA = host!.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    await act(async () => {
      frameA.querySelector<HTMLButtonElement>('.mark-dirty-btn')!.click()
    })
    await settle()

    const tabA = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)
    assert.equal(tabA?.dirty, true)
    assert.equal(tabA?.preview, false, 'dirty=true auto-pins preview tab')
    assert.equal(tabA?.label, 'Doc a.md')
    assert.equal(store.getWorkspaceTabs().persistedLabels[keyA], 'Doc a.md')

    // Switch to Note B -> Note A is hidden inside <Activity mode="hidden">, yet dirty & guard persist!
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'b.md' },
        },
        { tabMode: 'pinned' },
      )
    })
    await settle()

    assert.equal(store.getWorkspaceTabs().strip.activeKey, keyB)
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.dirty, true, 'dirty persists across Activity hide')

    // Attempt to close ALL tabs while Note B is active -> Note A's async guard runs!
    await act(async () => {
      store.actions.closeAllWorkspaceTabs()
    })
    assert.equal(guardCalls, 1, 'async close guard invoked on hidden Note A')
    assert.ok(resolveGuard !== null)

    // Veto closing Note A -> clean Note B closes, dirty Note A stays open AND auto-activates!
    await act(async () => {
      resolveGuard!(false)
      await flushMacrotask(0)
    })
    await settle()

    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
      [keyA],
      'clean Note B closed while vetoed Note A stayed open',
    )
    assert.equal(store.getWorkspaceTabs().strip.activeKey, keyA, 'vetoed hidden Note A auto-activated')
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'true')
    assert.equal(
      frameA.querySelector('[data-doc-body="a.md"]')?.getAttribute('data-confirm-open'),
      'true',
      'vetoed tab confirm UI is now visible',
    )

    // Confirming discard calls closeTab({ force: true }) which bypasses the guard and unmounts Frame A
    await act(async () => {
      frameA.querySelector<HTMLButtonElement>('.discard-close-btn')!.click()
    })
    await settle()

    assert.equal(
      store.getWorkspaceTabs().strip.tabs.some((t) => t.key === keyA),
      false,
      'force close bypasses guard and removes Note A',
    )
    assert.ok(
      host!.querySelector(`.screen-window-frame[data-screen-tab-key="${keyA}"]`) === null,
      'closing tab unmounts ScreenWindowFrame',
    )
  })

  test('split-pane <ScreenHost isSplit> suppresses inherited topbarTrailing and reports multiDocHosted=false', { timeout: 60_000 }, async () => {
    let splitMultiDoc: boolean | undefined

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { multiDocHosted } = useScreenTabHost()
          splitMultiDoc = multiDocHosted
          return (
            <Screen title="Notes Split">
              <div>Split body</div>
            </Screen>
          )
        },
      },
      'notes-split-trailing-hash',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-split-trailing-hash' })

    const store = makeTestStore({
      localePreference: 'en',
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'a.md' } },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <ScreenTopbarTrailingContext.Provider value={<button type="button" className="fake-mobile-tab-btn">3</button>}>
          <ScreenHost pluginId="ext:notes" screenId="library" isSplit />
        </ScreenTopbarTrailingContext.Provider>
      </HostStoreProviders>,
    )
    await settle()

    assert.equal(splitMultiDoc, false, 'split pane never enters multiDocHosted mode')
    assert.ok(
      host!.querySelector('.fake-mobile-tab-btn') === null,
      'split ScreenHost passes topbarTrailing={null} and never inherits mobile [N] button',
    )
  })

  test('tabStatusTone & tabStatusLabel wire into WorkspaceTabBar, survive & update while hidden in <Activity mode="hidden">, and clear via null', { timeout: 60_000 }, async () => {
    const statusSetters = new Map<
      string,
      (next: { tone: StatusLightTone | null; label?: string }) => void
    >()

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const scope = useScreenParams()
          const path = scope?.params.path ?? ''
          const [status, setStatus] = useState<{ tone: StatusLightTone | null; label?: string }>(
            () => (path === 'a.md' ? { tone: 'working', label: '工作中' } : { tone: null }),
          )
          statusSetters.set(path, setStatus)

          return (
            <Screen
              title={path || 'All'}
              tabTitle={`Session ${path}`}
              tabStatusTone={status.tone}
              tabStatusLabel={status.label}
            >
              <div data-session-path={path}>{status.tone ?? 'idle'}</div>
            </Screen>
          )
        },
      },
      'notes-status-tone-hash-1',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-status-tone-hash-1' })

    const store = makeTestStore({
      localePreference: 'zh-CN',
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'a.md' },
      },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    function TabBarAndStageHarness(): React.JSX.Element {
      const { primaryTarget } = useLocationTargets()
      return (
        <TooltipProvider>
          <ScreenSidebarSlotProvider>
            <div className="helmx-shell">
              <main className="helmx-main-stage">
                <WorkspaceTabBar />
                <div className="helmx-primary-pane">
                  <ScreenWindowStage
                    activeScreenTarget={primaryTarget.kind === 'screen' ? primaryTarget : null}
                  />
                </div>
              </main>
            </div>
          </ScreenSidebarSlotProvider>
        </TooltipProvider>
      )
    }

    mount(
      <HostStoreProviders value={store}>
        <TabBarAndStageHarness />
      </HostStoreProviders>,
    )
    await settle()

    const keyA = 'screen:ext:notes/library?path=a.md&vault=default'
    const keyB = 'screen:ext:notes/library?path=b.md&vault=default'

    const tabItemA = () =>
      host!.querySelector<HTMLElement>(`.helmx-tab-strip-item[data-tab-key="${keyA}"]`)
    const tabItemB = () =>
      host!.querySelector<HTMLElement>(`.helmx-tab-strip-item[data-tab-key="${keyB}"]`)

    // 1. Visible Tab A reports working status light aligned with Conversation tabs
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.statusTone, 'working')
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.statusLabel, '工作中')
    const dotA1 = tabItemA()?.querySelector('.helmx-tab-strip-status') ?? null
    assert.ok(dotA1 !== null, 'Tab A renders a StatusLight dot when statusTone=working')
    assert.equal(dotA1.getAttribute('data-tone'), 'working')
    assert.ok(dotA1.querySelector('.status-dot-working') !== null)
    assert.equal(dotA1.getAttribute('title'), '工作中')

    // 2. Open Tab B (idle -> null): Tab B has ZERO status dot; hidden Tab A preserves working dot!
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'b.md' },
        },
        { tabMode: 'pinned' },
      )
    })
    await settle()

    assert.equal(
      host!.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)?.getAttribute('data-screen-frame-visible'),
      'false',
      'Tab A is now hidden in <Activity mode="hidden">',
    )
    assert.ok(
      tabItemB()?.querySelector('.helmx-tab-strip-status') === null,
      'idle Tab B (tabStatusTone=null) renders ZERO status dot',
    )
    assert.ok(
      tabItemA()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null,
      'hidden Tab A preserves its working status light',
    )

    // 3. While Tab A is hidden in <Activity mode="hidden">, background completion updates it to done!
    await act(async () => {
      statusSetters.get('a.md')?.({ tone: 'done', label: '已完成' })
    })
    await settle()

    const tabAStateDone = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)
    assert.equal(tabAStateDone?.statusTone, 'done')
    assert.equal(tabAStateDone?.statusLabel, '已完成')
    const dotA2 = tabItemA()?.querySelector('.helmx-tab-strip-status') ?? null
    assert.ok(dotA2 !== null && dotA2.getAttribute('data-tone') === 'done', 'hidden Tab A updates to done dot')
    assert.ok(dotA2.querySelector('.status-dot-done') !== null)
    assert.equal(dotA2.getAttribute('title'), '已完成')

    // 4. Transitioning Tab A from done -> null (idle) clears statusTone & removes the status dot completely!
    await act(async () => {
      statusSetters.get('a.md')?.({ tone: null, label: undefined })
    })
    await settle()

    const tabAStateIdle = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)
    assert.equal(tabAStateIdle?.statusTone, undefined)
    assert.equal(tabAStateIdle?.statusLabel, undefined)
    assert.ok(
      tabItemA()?.querySelector('.helmx-tab-strip-status') === null,
      'clearing tabStatusTone via null removes the StatusLight dot so idle tabs render ZERO dot',
    )
  })

  test('ScreenWindowStage skips [data-activity-scroll="manual"] descendants during scroll restore while restoring normal scrollable descendants', { timeout: 60_000 }, async () => {
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const scope = useScreenParams()
          const path = scope?.params.path ?? ''
          return (
            <Screen title={path}>
              <div className="normal-scroll-box" data-note-path={path}>Normal scroll</div>
              <div className="manual-scroll-host" data-activity-scroll="manual">
                <div className="manual-scroll-viewport">Manual scroll (e.g. terminal)</div>
              </div>
              <div className="dynamic-scroll-box">Dynamic manual scroll</div>
            </Screen>
          )
        },
      },
      'notes-scroll-manual-hash-1',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-scroll-manual-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'a.md' },
      },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <ScreenStageHarness />
      </HostStoreProviders>,
    )
    await settle()

    const keyA = 'screen:ext:notes/library?path=a.md&vault=default'
    const frameA = host!.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    const normalBox = frameA.querySelector<HTMLElement>('.normal-scroll-box')!
    const manualViewport = frameA.querySelector<HTMLElement>('.manual-scroll-viewport')!
    const dynamicBox = frameA.querySelector<HTMLElement>('.dynamic-scroll-box')!

    // Record scroll positions on all three containers while Tab A is visible
    await act(async () => {
      normalBox.scrollTop = 180
      normalBox.scrollLeft = 12
      normalBox.dispatchEvent(new Event('scroll'))

      manualViewport.scrollTop = 320
      manualViewport.scrollLeft = 8
      manualViewport.dispatchEvent(new Event('scroll'))

      dynamicBox.scrollTop = 95
      dynamicBox.scrollLeft = 4
      dynamicBox.dispatchEvent(new Event('scroll'))
    })

    // Dynamically mark dynamicBox as manual after its scroll was recorded (tests restoreAll check)
    dynamicBox.setAttribute('data-activity-scroll', 'manual')

    // Switch to Tab B -> Tab A hides
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'b.md' },
        },
        { tabMode: 'pinned', history: 'push' },
      )
    })
    await settle()
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'false')

    // Simulate browser clearing normal scrollTop while hidden, and manual surface pinning to new bottom
    normalBox.scrollTop = 0
    normalBox.scrollLeft = 0
    manualViewport.scrollTop = 900
    manualViewport.scrollLeft = 0
    dynamicBox.scrollTop = 410
    dynamicBox.scrollLeft = 0

    // Switch back to Tab A -> normalBox restored, manual descendants untouched
    await act(async () => {
      store.actions.activateWorkspaceTab(keyA)
    })
    await settle()

    assert.equal(normalBox.scrollTop, 180, 'normal scrollable descendant scrollTop restored')
    assert.equal(normalBox.scrollLeft, 12, 'normal scrollable descendant scrollLeft restored')
    assert.equal(manualViewport.scrollTop, 900, '[data-activity-scroll="manual"] descendant scrollTop not overwritten')
    assert.equal(manualViewport.scrollLeft, 0, '[data-activity-scroll="manual"] descendant scrollLeft not overwritten')
    assert.equal(dynamicBox.scrollTop, 410, 'dynamically marked [data-activity-scroll="manual"] skipped in restoreAll')
  })

  test('ScreenWindowStage KeepAliveBoundary preserves imperative cleanups across tab switches and invokes them deterministically when closed or LRU-evicted while hidden', { timeout: 60_000 }, async () => {
    const cleanups: string[] = []

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const scope = useScreenParams()
          const path = scope?.params.path ?? ''
          useKeepAliveCleanup(() => {
            cleanups.push(path)
          })
          return (
            <Screen title={path}>
              <div data-keepalive-probe={path}>{path}</div>
            </Screen>
          )
        },
      },
      'notes-keepalive-boundary-hash-1',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-keepalive-boundary-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
      plugins: [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      primaryTarget: {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'a.md' },
      },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <ScreenStageHarness limit={2} />
      </HostStoreProviders>,
    )
    await settle()

    const keyA = 'screen:ext:notes/library?path=a.md&vault=default'
    const keyB = 'screen:ext:notes/library?path=b.md&vault=default'

    assert.deepEqual(cleanups, [], 'initial mount runs no cleanups')

    // Switch A -> B: A is hidden inside <KeepAliveBoundary active={false}>, cleanup must NOT run
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'b.md' },
        },
        { tabMode: 'pinned', history: 'push' },
      )
    })
    await settle()
    assert.deepEqual(cleanups, [], 'hiding Tab A must preserve imperative resources')

    // Switch B -> A -> B: repeated hide/show must still preserve both
    await act(async () => {
      store.actions.activateWorkspaceTab(keyA)
    })
    await settle()
    await act(async () => {
      store.actions.activateWorkspaceTab(keyB)
    })
    await settle()
    assert.deepEqual(cleanups, [], 'repeated tab switching preserves imperative resources')

    // Close hidden Tab A -> its <KeepAliveBoundary> unmounts while hidden and invokes cleanup once
    await act(async () => {
      store.actions.closeWorkspaceTab(keyA)
    })
    await settle()
    assert.deepEqual(cleanups, ['a.md'], 'closing hidden Tab A invokes its keep-alive cleanup deterministically')

    // Open Tab C then Tab D with limit=2 -> hidden Tab B is LRU-evicted and invokes cleanup once
    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'c.md' },
        },
        { tabMode: 'pinned', history: 'push' },
      )
    })
    await settle()
    assert.deepEqual(cleanups, ['a.md'], 'Tab B still within limit=2')

    await act(async () => {
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'ext:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'd.md' },
        },
        { tabMode: 'pinned', history: 'push' },
      )
    })
    await settle()
    assert.deepEqual(
      cleanups,
      ['a.md', 'b.md'],
      'LRU eviction of hidden Tab B invokes its keep-alive cleanup deterministically',
    )
  })
})
