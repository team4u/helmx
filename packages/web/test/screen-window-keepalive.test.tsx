/**
 * Primary `ScreenWindowStage` `<Activity>` keep-alive, scroll preservation,
 * sidebar portal claim handoff, multi-doc dynamic tab metadata, and async
 * `onBeforeTabClose` veto + auto-activate integration tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import type { StatusLightTone } from '@helmx/ui'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  DEFAULT_SCREEN_WINDOW_LIMIT,
  pruneScreenWindows,
  touchScreenWindows,
  type ScreenWindowEntry,
} from '../src/screens/screen-window-model.js'

ensureHappyDom()
const {
  Screen,
  ScreenTopbarTrailingContext,
  TooltipProvider,
  useKeepAliveCleanup,
  useScreenSidebarHosted,
  useScreenTabHost,
} = await import('@helmx/ui')
const { useScreenParams } = await import('@helmx/plugin-client')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { ScreenWindowStage } = await import('../src/screens/ScreenWindowStage.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { useLocationTargets } = await import('../src/lib/store-context.js')

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined
let restoreFetch: (() => void) | undefined

const NOTES_PLUGIN = [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never]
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

const noteTarget = (path: string) => ({
  kind: 'screen' as const,
  pluginId: 'ext:notes',
  screenId: 'library',
  params: { vault: 'default', path },
})
const noteKey = (path: string) => `screen:ext:notes/library?path=${encodeURIComponent(path)}&vault=default`

function seedNotes(Comp: () => React.JSX.Element, hash: string): void {
  seedPluginClientModule('ext:notes', 'index.tsx', { NotesScreen: Comp }, hash)
  restoreFetch?.()
  restoreFetch = stubFetch(async (input) =>
    String(input).includes(`/api/plugins/${encodeURIComponent('ext:notes')}/client.mjs`)
      ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': hash } })
      : new Response('{}', { status: 200 }),
  )
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  mounted?.unmount()
  mounted = await mountDomRoot(element)
  await flushMacrotask(0)
  return mounted.host
}

async function openNote(
  store: HelmxExternalStore,
  path: string,
  opts: { tabMode?: 'pinned' | 'preview'; history?: 'push' | 'replace' } = { tabMode: 'pinned', history: 'push' },
): Promise<void> {
  await act(async () => store.actions.openTarget(noteTarget(path), opts))
  await flushMacrotask(0)
}

function ScreenStageHarness({ limit,
  withTabBar = false }: { limit?: number; withTabBar?: boolean }): React.JSX.Element {
  const { primaryTarget } = useLocationTargets()
  const content = (
    <ScreenSidebarSlotProvider>
      <div className="helmx-shell">
        {!withTabBar ? <Sidebar /> : null}
        <main className="helmx-main-stage">
          {withTabBar ? <WorkspaceTabBar /> : null}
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
  return withTabBar ? <TooltipProvider>{content}</TooltipProvider> : content
}

describe('screen-window-keepalive', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    activeStore?.dispose()
    activeStore = undefined
    document.body.innerHTML = ''
    restoreFetch?.()
    restoreFetch = undefined
    resetPluginClientCache()
  })

  test('pure screen-window-model: default limit is 16, two-tier LRU preserves active/dirty and prefers evicting idle over busy while strictly enforcing limit, and pruneScreenWindows drops closed & removed screens', () => {
    assert.equal(DEFAULT_SCREEN_WINDOW_LIMIT, 16)
    const mkNoteEntry = (path: string) => ({
      tabKey: `screen:ext:notes/library?path=${path}`,
      target: { kind: 'screen' as const, pluginId: 'ext:notes', screenId: 'library', params: { path } },
    })
    let windows: ReadonlyArray<ScreenWindowEntry> = []
    const dirty = new Set(['screen:ext:notes/library?path=a.md'])
    for (const p of ['a.md', 'b.md', 'c.md']) windows = touchScreenWindows(windows, mkNoteEntry(p), 2, dirty)
    assert.deepEqual(windows.map((w) => w.tabKey),
      ['screen:ext:notes/library?path=a.md', 'screen:ext:notes/library?path=c.md'])

    const makeTerm = (id: string) => ({
      tabKey: `screen:builtin:terminal/workspace?id=${id}`,
      target: { kind: 'screen' as const, pluginId: 'builtin:terminal', screenId: 'workspace', params: { id } },
    })
    let termWindows: ReadonlyArray<ScreenWindowEntry> = []
    const busy = new Set([makeTerm('t1').tabKey])
    for (const id of ['t1', 't2', 't3']) termWindows = touchScreenWindows(termWindows, makeTerm(id), 2, undefined, busy)
    assert.deepEqual(termWindows.map((w) => w.tabKey), [makeTerm('t1').tabKey, makeTerm('t3').tabKey])

    const allBusy = new Set([makeTerm('t1').tabKey, makeTerm('t3').tabKey])
    termWindows = touchScreenWindows(termWindows, makeTerm('t4'), 2, undefined, allBusy)
    assert.deepEqual(termWindows.map((w) => w.tabKey), [makeTerm('t3').tabKey, makeTerm('t4').tabKey])

    const afterClose = pruneScreenWindows(windows, {
      openTabKeys: new Set(['screen:ext:notes/library?path=c.md']),
      activeTabKey: 'screen:ext:notes/library?path=c.md',
      validScreenCoords: new Set(['ext:notes/library']),
      screensLoaded: true,
    })
    assert.deepEqual(afterClose.map((w) => w.tabKey), ['screen:ext:notes/library?path=c.md'])

    const afterDisable = pruneScreenWindows(afterClose, {
      openTabKeys: new Set(['screen:ext:notes/library?path=c.md']),
      activeTabKey: 'screen:ext:notes/library?path=c.md',
      validScreenCoords: new Set(),
      screensLoaded: true,
    })
    assert.equal(afterDisable.length, 0)
  })

  test('Activity keep-alive preserves local state, frozen params, scrollTop/scrollLeft, blocks hidden setParams leaks, and hands off sidebar claim atomically across multi-doc tabs', async () => {
    const observedParams = new Map<string, string[]>()
    const capturedSetParams = new Map<string, (patch: Record<string, string | undefined>) => void>()

    seedNotes(() => {
      const scope = useScreenParams()
      const path = scope?.params.path ?? ''
      const [initialPath] = useState(path)
      const [draft, setDraft] = useState(`draft:${path}`)
      const { hosted: sidebarHosted } = useScreenSidebarHosted()
      const tabHost = useScreenTabHost()
      if (scope?.setParams && !capturedSetParams.has(initialPath)) capturedSetParams.set(initialPath, scope.setParams)
      observedParams.set(initialPath, [...(observedParams.get(initialPath) ?? []), path])
      return (
        <Screen
          title={path || 'All Notes'}
          tabTitle={path ? `Note ${path}` : undefined}
          tabIcon={path ? 'file-text' : 'book-open'}
          sidebarTitle={`Sidebar ${path}`}
          sidebar={sidebarHosted ? <div className="notes-tree-probe" data-tree-path={
            path}>Tree {path}</div> : undefined}
        >
          <div className="notes-scroll-container" data-note-path={
            path} data-tab-active={String(tabHost.active)} data-multi-doc={String(tabHost.multiDocHosted)}>
            <span className="draft-value">{draft}</span>
            <button type="button" className="mutate-draft-btn" onClick={() => setDraft(`edited:${path}`)}>Edit</button>
          </div>
        </Screen>
      )
    }, 'notes-ka-hash-1')

    const store = makeTestStore({
      localePreference: 'en',
      plugins: NOTES_PLUGIN,
      primaryTarget: noteTarget('inbox/a.md'),
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const keyA = noteKey('inbox/a.md')
    const keyB = noteKey('inbox/b.md')
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'true')
    assert.equal(frameA.querySelector('.pane-title')?.textContent, 'Note inbox/a.md')
    assert.equal(frameA.querySelector('.notes-scroll-container')?.getAttribute('data-multi-doc'), 'true')
    assert.equal(frameA.querySelector('.notes-scroll-container')?.getAttribute('data-tab-active'), 'true')

    const pluginSlot = host.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(pluginSlot.hidden === false && pluginSlot.querySelectorAll('.notes-tree-probe').length === 1)
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/a.md')

    const scrollerA = frameA.querySelector<HTMLElement>('.notes-scroll-container')!
    await act(async () => {
      frameA.querySelector<HTMLButtonElement>('.mutate-draft-btn')!.click()
      scrollerA.scrollTop = 240
      scrollerA.scrollLeft = 18
      scrollerA.dispatchEvent(new Event('scroll'))
    })
    assert.equal(frameA.querySelector('.draft-value')?.textContent, 'edited:inbox/a.md')

    await openNote(store, 'inbox/b.md')
    const frameB = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyB}"]`)!
    assert.ok(frameA.getAttribute('data-screen-frame-visible') === 'false' && frameA.hidden === true)
    assert.ok(frameB.getAttribute('data-screen-frame-visible') === 'true' && frameB.hidden === false)
    assert.equal(frameB.querySelector('.pane-title')?.textContent, 'Note inbox/b.md')

    // Hidden Note A never saw Note B's params and its setParams is ignored while hidden
    assert.ok((observedParams.get('inbox/a.md') ?? []).every((p) => p === 'inbox/a.md'))
    await act(async () => capturedSetParams.get('inbox/a.md')!({ path: 'inbox/corrupted.md' }))
    assert.deepEqual(store.getPrimaryTarget(), noteTarget('inbox/b.md'))

    assert.equal(pluginSlot.querySelectorAll('.notes-tree-probe').length, 1)
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/b.md')

    // Simulate browser clearing hidden scrollTop/scrollLeft, then switch back to Note A
    scrollerA.scrollTop = 0
    scrollerA.scrollLeft = 0
    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)

    assert.ok(frameA.querySelector<HTMLElement>('.notes-scroll-container') === scrollerA)
    assert.equal(frameA.querySelector('.draft-value')?.textContent, 'edited:inbox/a.md')
    assert.ok(scrollerA.scrollTop === 240 && scrollerA.scrollLeft === 18)
    assert.equal(pluginSlot.querySelectorAll('.notes-tree-probe').length, 1)
    assert.equal(pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path'), 'inbox/a.md')
  })

  test('dirty metadata survives <Activity mode="hidden">, auto-pins preview tab, and async onBeforeTabClose veto auto-activates hidden tab', async () => {
    let guardCalls = 0
    let resolveGuard: ((allow: boolean) => void) | null = null

    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const [dirty, setDirty] = useState(false)
      const [confirmOpen, setConfirmOpen] = useState(false)
      const { closeTab } = useScreenTabHost()
      const handleBeforeClose = React.useCallback(
        () => new Promise<boolean>((resolve) => {
          guardCalls += 1
          resolveGuard = (allow) => {
            if (!allow) setConfirmOpen(true)
            resolve(allow)
          }
        }),
        [],
      )
      return (
        <Screen title={
          path} tabTitle={`Doc ${path}`} tabDirty={dirty} onBeforeTabClose={dirty ? handleBeforeClose : undefined}>
          <div data-doc-body={path} data-confirm-open={String(confirmOpen)}>
            <button type="button" className="mark-dirty-btn" onClick={() => setDirty(true)}>Mark dirty</button>
            <button type="button" className="discard-close-btn" onClick={
              () => closeTab?.({ force: true })}>Discard</button>
          </div>
        </Screen>
      )
    }, 'notes-guard-hash-1')

    const store = makeTestStore({
      localePreference: 'en',
      profiles: [{ id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '',
        allowedTools: [] } as never],
      plugins: NOTES_PLUGIN,
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const keyA = noteKey('a.md')
    const keyB = noteKey('b.md')

    await openNote(store, 'a.md', { tabMode: 'preview' })
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.preview, true)
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    await actClick(frameA.querySelector<HTMLButtonElement>('.mark-dirty-btn')!)
    await flushMacrotask(0)

    const tabA = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)
    assert.ok(tabA?.dirty === true && tabA?.preview === false && tabA?.label === 'Doc a.md')
    assert.equal(store.getWorkspaceTabs().persistedLabels[keyA], 'Doc a.md')

    await openNote(store, 'b.md', { tabMode: 'pinned' })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, keyB)
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.dirty, true)

    await act(async () => store.actions.closeAllWorkspaceTabs())
    assert.ok(guardCalls === 1 && resolveGuard !== null)

    await act(async () => {
      resolveGuard!(false)
      await flushMacrotask(0)
    })
    await flushMacrotask(0)
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), [keyA])
    assert.equal(store.getWorkspaceTabs().strip.activeKey, keyA)
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'true')
    assert.equal(frameA.querySelector('[data-doc-body="a.md"]')?.getAttribute('data-confirm-open'), 'true')

    await actClick(frameA.querySelector<HTMLButtonElement>('.discard-close-btn')!)
    await flushMacrotask(0)
    assert.equal(store.getWorkspaceTabs().strip.tabs.some((t) => t.key === keyA), false)
    assert.ok(host.querySelector(`.screen-window-frame[data-screen-tab-key="${keyA}"]`) === null)
  })

  test('split-pane <ScreenHost isSplit> suppresses inherited topbarTrailing and reports multiDocHosted=false', async () => {
    let splitMultiDoc: boolean | undefined
    seedNotes(() => {
      splitMultiDoc = useScreenTabHost().multiDocHosted
      return <Screen title="Notes Split"><div>Split body</div></Screen>
    }, 'notes-split-trailing-hash')

    const store = makeTestStore({
      localePreference: 'en',
      plugins: NOTES_PLUGIN,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'a.md' } },
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    const host = await mount(
      <HostStoreProviders value={store}>
        <ScreenTopbarTrailingContext.Provider value={<button type="button" className="fake-mobile-tab-btn">3</button>}>
          <ScreenHost pluginId="ext:notes" screenId="library" isSplit />
        </ScreenTopbarTrailingContext.Provider>
      </HostStoreProviders>,
    )
    assert.equal(splitMultiDoc, false)
    assert.ok(host.querySelector('.fake-mobile-tab-btn') === null)
  })

  test('tabStatusTone & tabStatusLabel wire into WorkspaceTabBar, survive & update while hidden in <Activity mode="hidden">, and clear via null', async () => {
    const statusSetters = new Map<string, (next: { tone: StatusLightTone | null; label?: string }) => void>()
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const [status, setStatus] = useState<{ tone: StatusLightTone | null; label?: string }>(
        () => (path === 'a.md' ? { tone: 'working', label: '工作中' } : { tone: null }),
      )
      statusSetters.set(path, setStatus)
      return (
        <Screen title={path ||
          'All'} tabTitle={`Session ${path}`} tabStatusTone={status.tone} tabStatusLabel={status.label}>
          <div data-session-path={path}>{status.tone ?? 'idle'}</div>
        </Screen>
      )
    }, 'notes-status-tone-hash-1')

    const store = makeTestStore({
      localePreference: 'zh-CN',
      plugins: NOTES_PLUGIN,
      primaryTarget: noteTarget('a.md'),
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness withTabBar /></HostStoreProviders>)
    const keyA = noteKey('a.md')
    const keyB = noteKey('b.md')
    const tabItem = (key: string) => host.querySelector<HTMLElement>(`.helmx-tab-strip-item[data-tab-key="${key}"]`)
    const tabState = (key: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === key)

    assert.ok(tabState(keyA)?.statusTone === 'working' && tabState(keyA)?.statusLabel === '工作中')
    const dotA1 = tabItem(keyA)?.querySelector('.helmx-tab-strip-status')
    assert.ok(dotA1?.getAttribute('data-tone') === 'working' && dotA1.querySelector('.status-dot-working') !== null &&
      dotA1.getAttribute('title') === '工作中')

    await openNote(store, 'b.md', { tabMode: 'pinned' })
    assert.equal(
      host.querySelector(
        `.screen-window-frame[data-screen-tab-key="${keyA}"]`)?.getAttribute('data-screen-frame-visible'), 'false')
    assert.ok(tabItem(keyB)?.querySelector('.helmx-tab-strip-status') === null)
    assert.ok(tabItem(keyA)?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null)

    await act(async () => statusSetters.get('a.md')?.({ tone: 'done', label: '已完成' }))
    await flushMacrotask(0)
    assert.ok(tabState(keyA)?.statusTone === 'done' && tabState(keyA)?.statusLabel === '已完成')
    const dotA2 = tabItem(keyA)?.querySelector('.helmx-tab-strip-status')
    assert.ok(dotA2?.getAttribute('data-tone') === 'done' && dotA2.querySelector('.status-dot-done') !== null &&
      dotA2.getAttribute('title') === '已完成')

    await act(async () => statusSetters.get('a.md')?.({ tone: null, label: undefined }))
    await flushMacrotask(0)
    assert.ok(tabState(keyA)?.statusTone === undefined && tabState(keyA)?.statusLabel === undefined)
    assert.ok(tabItem(keyA)?.querySelector('.helmx-tab-strip-status') === null)
  })

  test('ScreenWindowStage skips [data-activity-scroll="manual"] descendants during scroll restore while restoring normal scrollable descendants', async () => {
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      return (
        <Screen title={path}>
          <div className="normal-scroll-box" data-note-path={path}>Normal scroll</div>
          <div className="manual-scroll-host" data-activity-scroll="manual">
            <div className="manual-scroll-viewport">Manual scroll</div>
          </div>
          <div className="dynamic-scroll-box">Dynamic manual scroll</div>
        </Screen>
      )
    }, 'notes-scroll-manual-hash-1')

    const store = makeTestStore({
      localePreference: 'en',
      plugins: NOTES_PLUGIN,
      primaryTarget: noteTarget('a.md'),
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const keyA = noteKey('a.md')
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    const normalBox = frameA.querySelector<HTMLElement>('.normal-scroll-box')!
    const manualViewport = frameA.querySelector<HTMLElement>('.manual-scroll-viewport')!
    const dynamicBox = frameA.querySelector<HTMLElement>('.dynamic-scroll-box')!

    await act(async () => {
      for (const [el, top, left] of [[normalBox, 180, 12], [manualViewport, 320, 8], [dynamicBox, 95, 4]] as const) {
        el.scrollTop = top
        el.scrollLeft = left
        el.dispatchEvent(new Event('scroll'))
      }
    })
    dynamicBox.setAttribute('data-activity-scroll', 'manual')

    await openNote(store, 'b.md')
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'false')

    normalBox.scrollTop = 0
    normalBox.scrollLeft = 0
    manualViewport.scrollTop = 900
    manualViewport.scrollLeft = 0
    dynamicBox.scrollTop = 410
    dynamicBox.scrollLeft = 0

    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)

    assert.ok(normalBox.scrollTop === 180 && normalBox.scrollLeft === 12)
    assert.ok(manualViewport.scrollTop === 900 && manualViewport.scrollLeft === 0)
    assert.equal(dynamicBox.scrollTop, 410)
  })

  test('ScreenWindowStage KeepAliveBoundary preserves imperative cleanups across tab switches and invokes them deterministically when closed or LRU-evicted while hidden', async () => {
    const cleanups: string[] = []
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      useKeepAliveCleanup(() => { cleanups.push(path) })
      return <Screen title={path}><div data-keepalive-probe={path}>{path}</div></Screen>
    }, 'notes-keepalive-boundary-hash-1')

    const store = makeTestStore({
      localePreference: 'en',
      plugins: NOTES_PLUGIN,
      primaryTarget: noteTarget('a.md'),
      uiContributions: MULTI_DOC_NOTES_UI,
    })
    activeStore = store

    await mount(<HostStoreProviders value={store}><ScreenStageHarness limit={2} /></HostStoreProviders>)
    const keyA = noteKey('a.md')
    const keyB = noteKey('b.md')
    assert.deepEqual(cleanups, [])

    await openNote(store, 'b.md')
    assert.deepEqual(cleanups, [])

    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)
    await act(async () => store.actions.activateWorkspaceTab(keyB))
    await flushMacrotask(0)
    assert.deepEqual(cleanups, [])

    await act(async () => store.actions.closeWorkspaceTab(keyA))
    await flushMacrotask(0)
    assert.deepEqual(cleanups, ['a.md'])

    await openNote(store, 'c.md')
    assert.deepEqual(cleanups, ['a.md'])

    await openNote(store, 'd.md')
    assert.deepEqual(cleanups, ['a.md', 'b.md'])
  })
})
