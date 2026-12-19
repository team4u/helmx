import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import type { StatusLightTone } from '@helmx/ui'
import { actClick, ensureHappyDom, flushMacrotask, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makePlugin, makeSnapshotFrame, makeTestStore, type TestStoreOverrides } from './helpers/fixtures.js'
import { eventStreamResponse, hangingEventStream } from './helpers/sse-stream.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { DEFAULT_SCREEN_WINDOW_LIMIT, pruneScreenWindows, touchScreenWindows, type ScreenWindowEntry } from '../src/screens/screen-window-model.js'

ensureHappyDom()
const { Screen, ScreenTopbarTrailingContext, TooltipProvider, useKeepAliveCleanup, useScreenSidebarHosted, useScreenTabHost } = await import('@helmx/ui')
const { useScreenParams } = await import('@helmx/plugin-client')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { ScreenWindowStage } = await import('../src/screens/ScreenWindowStage.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { useHelmxExternalStore, useLocationTargets } = await import('../src/lib/store-context.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined
let restoreFetch: (() => void) | undefined

const NOTES_PLUGIN = [{ id: 'ext:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never]
const MULTI_DOC_NOTES_UI: PluginUiContribution[] = [
  {
    pluginId: 'ext:notes', surface: 'screen',
    spec: {
      id: 'library', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'book-open',
      workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
      client: { module: 'index.tsx', export: 'NotesScreen' },
    },
  },
  {
    pluginId: 'ext:notes', surface: 'sidebar.item',
    spec: { id: 'notes-nav', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'book-open', target: 'screen:ext:notes/library', order: 5, quickEntry: true },
  },
]

const noteTarget = (path: string) => ({ kind: 'screen' as const, pluginId: 'ext:notes', screenId: 'library', params: { vault: 'default', path } })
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

const makeNotesStore = (overrides: TestStoreOverrides = {}) => {
  const s = makeTestStore({ localePreference: 'en', plugins: NOTES_PLUGIN, primaryTarget: noteTarget('a.md'), uiContributions: MULTI_DOC_NOTES_UI, ...overrides })
  activeStore = s
  return s
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  mounted?.unmount()
  mounted = await mountDomRoot(element)
  await flushMacrotask(0)
  return mounted.host
}

async function openNote(store: HelmxExternalStore, path: string, opts: { tabMode?: 'pinned' | 'preview'; history?: 'push' | 'replace' } = { tabMode: 'pinned', history: 'push' }): Promise<void> {
  await act(async () => store.actions.openTarget(noteTarget(path), opts))
  await flushMacrotask(0)
}

function ScreenStageHarness({ limit, withTabBar = false }: { limit?: number; withTabBar?: boolean }): React.JSX.Element {
  const { primaryTarget } = useLocationTargets()
  const content = (
    <ScreenSidebarSlotProvider>
      <div className="helmx-shell">
        {!withTabBar ? <Sidebar /> : null}
        <main className="helmx-main-stage">
          {withTabBar ? <WorkspaceTabBar /> : null}
          <div className="helmx-primary-pane">
            <ScreenWindowStage activeScreenTarget={primaryTarget.kind === 'screen' ? primaryTarget : null} {...(limit !== undefined ? { limit } : {})} />
          </div>
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
  return withTabBar ? <TooltipProvider>{content}</TooltipProvider> : content
}

describe('screen-window-keepalive', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })

  afterEach(() => {
    mounted?.unmount(); mounted = undefined
    activeStore?.dispose(); activeStore = undefined
    document.body.innerHTML = ''
    restoreFetch?.(); restoreFetch = undefined
    resetPluginClientCache()
  })

  test('pure screen-window-model: default limit 16, two-tier LRU preserves active/dirty/busy, and pruneScreenWindows drops closed & removed screens', () => {
    assert.equal(DEFAULT_SCREEN_WINDOW_LIMIT, 16)
    const mkNote = (path: string) => ({ tabKey: `screen:ext:notes/library?path=${path}`, target: { kind: 'screen' as const, pluginId: 'ext:notes', screenId: 'library', params: { path } } })
    let windows: ReadonlyArray<ScreenWindowEntry> = []
    for (const p of ['a.md', 'b.md', 'c.md']) windows = touchScreenWindows(windows, mkNote(p), 2, new Set(['screen:ext:notes/library?path=a.md']))
    assert.deepEqual(windows.map((w) => w.tabKey), ['screen:ext:notes/library?path=a.md', 'screen:ext:notes/library?path=c.md'])

    const mkTerm = (id: string) => ({ tabKey: `screen:builtin:terminal/workspace?id=${id}`, target: { kind: 'screen' as const, pluginId: 'builtin:terminal', screenId: 'workspace', params: { id } } })
    let termW: ReadonlyArray<ScreenWindowEntry> = []
    for (const id of ['t1', 't2', 't3']) termW = touchScreenWindows(termW, mkTerm(id), 2, undefined, new Set([mkTerm('t1').tabKey]))
    assert.deepEqual(termW.map((w) => w.tabKey), [mkTerm('t1').tabKey, mkTerm('t3').tabKey])
    termW = touchScreenWindows(termW, mkTerm('t4'), 2, undefined, new Set([mkTerm('t1').tabKey, mkTerm('t3').tabKey]))
    assert.deepEqual(termW.map((w) => w.tabKey), [mkTerm('t3').tabKey, mkTerm('t4').tabKey])

    const cKey = 'screen:ext:notes/library?path=c.md'
    const afterClose = pruneScreenWindows(windows, { openTabKeys: new Set([cKey]), activeTabKey: cKey, validScreenCoords: new Set(['ext:notes/library']), screensLoaded: true })
    assert.deepEqual(afterClose.map((w) => w.tabKey), [cKey])
    assert.equal(pruneScreenWindows(afterClose, { openTabKeys: new Set([cKey]), activeTabKey: cKey, validScreenCoords: new Set(), screensLoaded: true }).length, 0)
  })

  test('Activity keep-alive preserves local state, frozen params, scrollTop/scrollLeft, blocks hidden setParams leaks, and hands off sidebar claim atomically', async () => {
    const observedParams = new Map<string, string[]>()
    const capturedSetParams = new Map<string, (patch: Record<string, string | undefined>) => void>()
    seedNotes(() => {
      const scope = useScreenParams()
      const path = scope?.params.path ?? ''
      const [initialPath] = useState(path)
      const [draft, setDraft] = useState(`draft:${path}`)
      const { hosted } = useScreenSidebarHosted()
      const tabHost = useScreenTabHost()
      if (scope?.setParams && !capturedSetParams.has(initialPath)) capturedSetParams.set(initialPath, scope.setParams)
      observedParams.set(initialPath, [...(observedParams.get(initialPath) ?? []), path])
      return (
        <Screen title={path || 'All Notes'} tabTitle={path ? `Note ${path}` : undefined} tabIcon={path ? 'file-text' : 'book-open'}
          sidebarTitle={`Sidebar ${path}`} sidebar={hosted ? <div className="notes-tree-probe" data-tree-path={path}>Tree {path}</div> : undefined}>
          <div className="notes-scroll-container" data-note-path={path} data-tab-active={String(tabHost.active)} data-multi-doc={String(tabHost.multiDocHosted)}>
            <span className="draft-value">{draft}</span>
            <button type="button" className="mutate-draft-btn" onClick={() => setDraft(`edited:${path}`)}>Edit</button>
          </div>
        </Screen>
      )
    }, 'notes-ka-hash-1')

    const store = makeNotesStore({ primaryTarget: noteTarget('inbox/a.md') })
    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const [keyA, keyB] = [noteKey('inbox/a.md'), noteKey('inbox/b.md')]
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    const pluginSlot = host.querySelector<HTMLElement>('.sidebar-plugin-slot')!

    assert.ok(frameA.getAttribute('data-screen-frame-visible') === 'true' && frameA.querySelector('.pane-title')?.textContent === 'Note inbox/a.md')
    assert.ok(frameA.querySelector('.notes-scroll-container')?.getAttribute('data-multi-doc') === 'true' && frameA.querySelector('.notes-scroll-container')?.getAttribute('data-tab-active') === 'true')
    assert.ok(!pluginSlot.hidden && pluginSlot.querySelectorAll('.notes-tree-probe').length === 1 && pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path') === 'inbox/a.md')

    const scrollerA = frameA.querySelector<HTMLElement>('.notes-scroll-container')!
    await act(async () => {
      frameA.querySelector<HTMLButtonElement>('.mutate-draft-btn')!.click()
      scrollerA.scrollTop = 240; scrollerA.scrollLeft = 18; scrollerA.dispatchEvent(new Event('scroll'))
    })
    assert.equal(frameA.querySelector('.draft-value')?.textContent, 'edited:inbox/a.md')

    await openNote(store, 'inbox/b.md')
    const frameB = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyB}"]`)!
    assert.ok(frameA.getAttribute('data-screen-frame-visible') === 'false' && frameA.hidden)
    assert.ok(frameB.getAttribute('data-screen-frame-visible') === 'true' && !frameB.hidden && frameB.querySelector('.pane-title')?.textContent === 'Note inbox/b.md')
    assert.ok((observedParams.get('inbox/a.md') ?? []).every((p) => p === 'inbox/a.md'))
    await act(async () => capturedSetParams.get('inbox/a.md')!({ path: 'inbox/corrupted.md' }))
    assert.deepEqual(store.getPrimaryTarget(), noteTarget('inbox/b.md'))
    assert.ok(pluginSlot.querySelectorAll('.notes-tree-probe').length === 1 && pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path') === 'inbox/b.md')

    scrollerA.scrollTop = 0; scrollerA.scrollLeft = 0
    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)
    assert.ok(frameA.querySelector<HTMLElement>('.notes-scroll-container') === scrollerA && frameA.querySelector('.draft-value')?.textContent === 'edited:inbox/a.md')
    assert.ok(scrollerA.scrollTop === 240 && scrollerA.scrollLeft === 18 && pluginSlot.querySelectorAll('.notes-tree-probe').length === 1 && pluginSlot.querySelector('.notes-tree-probe')?.getAttribute('data-tree-path') === 'inbox/a.md')
  })

  test('dirty metadata survives <Activity mode="hidden">, auto-pins preview tab, and async onBeforeTabClose veto auto-activates hidden tab', async () => {
    let guardCalls = 0
    let resolveGuard: ((allow: boolean) => void) | null = null
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const [dirty, setDirty] = useState(false)
      const [confirmOpen, setConfirmOpen] = useState(false)
      const { closeTab } = useScreenTabHost()
      const handleBeforeClose = React.useCallback(() => new Promise<boolean>((resolve) => {
        guardCalls += 1
        resolveGuard = (allow) => { if (!allow) setConfirmOpen(true); resolve(allow) }
      }), [])
      return (
        <Screen title={path} tabTitle={`Doc ${path}`} tabDirty={dirty} onBeforeTabClose={dirty ? handleBeforeClose : undefined}>
          <div data-doc-body={path} data-confirm-open={String(confirmOpen)}>
            <button type="button" className="mark-dirty-btn" onClick={() => setDirty(true)}>Mark dirty</button>
            <button type="button" className="discard-close-btn" onClick={() => closeTab?.({ force: true })}>Discard</button>
          </div>
        </Screen>
      )
    }, 'notes-guard-hash-1')

    const store = makeNotesStore({
      profiles: [{ id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as never],
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
    })
    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const [keyA, keyB] = [noteKey('a.md'), noteKey('b.md')]

    await openNote(store, 'a.md', { tabMode: 'preview' })
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.preview, true)
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    await actClick(frameA.querySelector<HTMLButtonElement>('.mark-dirty-btn')!)
    await flushMacrotask(0)
    const tabA = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)
    assert.ok(tabA?.dirty === true && tabA?.preview === false && tabA?.label === 'Doc a.md' && store.getWorkspaceTabs().persistedLabels[keyA] === 'Doc a.md')

    await openNote(store, 'b.md', { tabMode: 'pinned' })
    assert.ok(store.getWorkspaceTabs().strip.activeKey === keyB && store.getWorkspaceTabs().strip.tabs.find((t) => t.key === keyA)?.dirty === true)

    await act(async () => store.actions.closeAllWorkspaceTabs())
    assert.ok(guardCalls === 1 && resolveGuard !== null)
    await act(async () => { resolveGuard!(false); await flushMacrotask(0) })
    await flushMacrotask(0)
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), [keyA])
    assert.ok(store.getWorkspaceTabs().strip.activeKey === keyA && frameA.getAttribute('data-screen-frame-visible') === 'true' && frameA.querySelector('[data-doc-body="a.md"]')?.getAttribute('data-confirm-open') === 'true')

    await actClick(frameA.querySelector<HTMLButtonElement>('.discard-close-btn')!)
    await flushMacrotask(0)
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === keyA) && host.querySelector(`.screen-window-frame[data-screen-tab-key="${keyA}"]`) === null)
  })

  test('split-pane <ScreenHost isSplit> suppresses inherited topbarTrailing and reports multiDocHosted=false', async () => {
    let splitMultiDoc: boolean | undefined
    seedNotes(() => { splitMultiDoc = useScreenTabHost().multiDocHosted; return <Screen title="Notes Split"><div>Split body</div></Screen> }, 'notes-split-trailing-hash')
    const store = makeNotesStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { path: 'a.md' } } })
    const host = await mount(
      <HostStoreProviders value={store}>
        <ScreenTopbarTrailingContext.Provider value={<button type="button" className="fake-mobile-tab-btn">3</button>}>
          <ScreenHost pluginId="ext:notes" screenId="library" isSplit />
        </ScreenTopbarTrailingContext.Provider>
      </HostStoreProviders>,
    )
    assert.ok(splitMultiDoc === false && host.querySelector('.fake-mobile-tab-btn') === null)
  })

  test('tabStatusTone & tabStatusLabel wire into WorkspaceTabBar, survive & update while hidden, and clear via null', async () => {
    const statusSetters = new Map<string, (next: { tone: StatusLightTone | null; label?: string }) => void>()
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const [status, setStatus] = useState<{ tone: StatusLightTone | null; label?: string }>(() => path === 'a.md' ? { tone: 'working', label: '工作中' } : { tone: null })
      statusSetters.set(path, setStatus)
      return <Screen title={path || 'All'} tabTitle={`Session ${path}`} tabStatusTone={status.tone} tabStatusLabel={status.label}><div data-session-path={path}>{status.tone ?? 'idle'}</div></Screen>
    }, 'notes-status-tone-hash-1')

    const store = makeNotesStore({ localePreference: 'zh-CN' })
    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness withTabBar /></HostStoreProviders>)
    const [keyA, keyB] = [noteKey('a.md'), noteKey('b.md')]
    const tabItem = (k: string) => host.querySelector<HTMLElement>(`.helmx-tab-strip-item[data-tab-key="${k}"]`)
    const tabState = (k: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === k)

    assert.ok(tabState(keyA)?.statusTone === 'working' && tabState(keyA)?.statusLabel === '工作中')
    const dotA1 = tabItem(keyA)?.querySelector('.helmx-tab-strip-status')
    assert.ok(dotA1?.getAttribute('data-tone') === 'working' && dotA1.querySelector('.status-dot-working') !== null && dotA1.getAttribute('title') === '工作中')

    await openNote(store, 'b.md', { tabMode: 'pinned' })
    assert.equal(host.querySelector(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)?.getAttribute('data-screen-frame-visible'), 'false')
    assert.ok(tabItem(keyB)?.querySelector('.helmx-tab-strip-status') === null && tabItem(keyA)?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null)

    await act(async () => statusSetters.get('a.md')?.({ tone: 'done', label: '已完成' }))
    await flushMacrotask(0)
    assert.ok(tabState(keyA)?.statusTone === 'done' && tabState(keyA)?.statusLabel === '已完成')
    const dotA2 = tabItem(keyA)?.querySelector('.helmx-tab-strip-status')
    assert.ok(dotA2?.getAttribute('data-tone') === 'done' && dotA2.querySelector('.status-dot-done') !== null && dotA2.getAttribute('title') === '已完成')

    await act(async () => statusSetters.get('a.md')?.({ tone: null, label: undefined }))
    await flushMacrotask(0)
    assert.ok(tabState(keyA)?.statusTone === undefined && tabState(keyA)?.statusLabel === undefined && tabItem(keyA)?.querySelector('.helmx-tab-strip-status') === null)
  })

  test('ScreenWindowStage skips [data-activity-scroll="manual"] descendants during scroll restore while restoring normal ones', async () => {
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      return (
        <Screen title={path}>
          <div className="normal-scroll-box" data-note-path={path}>Normal scroll</div>
          <div className="manual-scroll-host" data-activity-scroll="manual"><div className="manual-scroll-viewport">Manual scroll</div></div>
          <div className="dynamic-scroll-box">Dynamic manual scroll</div>
        </Screen>
      )
    }, 'notes-scroll-manual-hash-1')

    const store = makeNotesStore()
    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness /></HostStoreProviders>)
    const keyA = noteKey('a.md')
    const frameA = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${keyA}"]`)!
    const normalBox = frameA.querySelector<HTMLElement>('.normal-scroll-box')!
    const manualViewport = frameA.querySelector<HTMLElement>('.manual-scroll-viewport')!
    const dynamicBox = frameA.querySelector<HTMLElement>('.dynamic-scroll-box')!

    await act(async () => {
      for (const [el, top, left] of [[normalBox, 180, 12], [manualViewport, 320, 8], [dynamicBox, 95, 4]] as const) {
        el.scrollTop = top; el.scrollLeft = left; el.dispatchEvent(new Event('scroll'))
      }
    })
    dynamicBox.setAttribute('data-activity-scroll', 'manual')
    await openNote(store, 'b.md')
    assert.equal(frameA.getAttribute('data-screen-frame-visible'), 'false')
    normalBox.scrollTop = 0; normalBox.scrollLeft = 0
    manualViewport.scrollTop = 900; manualViewport.scrollLeft = 0
    dynamicBox.scrollTop = 410; dynamicBox.scrollLeft = 0

    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)
    assert.ok(normalBox.scrollTop === 180 && normalBox.scrollLeft === 12 && manualViewport.scrollTop === 900 && manualViewport.scrollLeft === 0 && dynamicBox.scrollTop === 410)
  })

  test('KeepAliveBoundary preserves imperative cleanups across tab switches and invokes them on close or LRU eviction while hidden', async () => {
    const cleanups: string[] = []
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      useKeepAliveCleanup(() => { cleanups.push(path) })
      return <Screen title={path}><div data-keepalive-probe={path}>{path}</div></Screen>
    }, 'notes-keepalive-boundary-hash-1')

    const store = makeNotesStore()
    await mount(<HostStoreProviders value={store}><ScreenStageHarness limit={2} /></HostStoreProviders>)
    assert.deepEqual(cleanups, [])
    await openNote(store, 'b.md')
    await act(async () => store.actions.activateWorkspaceTab(noteKey('a.md')))
    await flushMacrotask(0)
    await act(async () => store.actions.activateWorkspaceTab(noteKey('b.md')))
    await flushMacrotask(0)
    assert.deepEqual(cleanups, [])

    await act(async () => store.actions.closeWorkspaceTab(noteKey('a.md')))
    await flushMacrotask(0)
    assert.deepEqual(cleanups, ['a.md'])
    await openNote(store, 'c.md')
    assert.deepEqual(cleanups, ['a.md'])
    await openNote(store, 'd.md')
    assert.deepEqual(cleanups, ['a.md', 'b.md'])
  })

  test('explicit replaceTarget on the same screen rebinds ScreenWindowFrame in-place without unmounting DOM or losing editor focus', async () => {
    let mountCount = 0
    let guardCalls = 0
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const [instanceId] = useState(() => ++mountCount)
      const [draft, setDraft] = useState('unsaved body draft')
      const renamed = path === 'topics/renamed.md'
      const vetoClose = React.useCallback(() => { guardCalls += 1; return false }, [])
      return (
        <Screen title={path} tabTitle={renamed ? 'Renamed Note Title' : '未命名'} tabDirty={!renamed} onBeforeTabClose={renamed ? vetoClose : undefined}>
          <div data-instance-id={String(instanceId)} data-note-path={path}>
            <textarea className="live-body-editor" value={draft} onChange={(e) => setDraft(e.target.value)} />
          </div>
        </Screen>
      )
    }, 'notes-replace-inplace-hash-1')

    const store = makeNotesStore({ primaryTarget: noteTarget('topics/old.md') })
    const host = await mount(<HostStoreProviders value={store}><ScreenStageHarness withTabBar /></HostStoreProviders>)
    const oldKey = noteKey('topics/old.md')
    const newKey = noteKey('topics/renamed.md')
    const tabState = (k: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === k)

    const oldFrame = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${oldKey}"]`)!
    const editor = oldFrame.querySelector<HTMLTextAreaElement>('textarea.live-body-editor')!
    editor.focus()
    assert.ok(document.activeElement === editor && mountCount === 1)
    assert.ok(tabState(oldKey)?.label === '未命名' && tabState(oldKey)?.dirty === true)

    await act(async () => {
      store.actions.openTarget(noteTarget('topics/renamed.md'), {
        tabMode: 'pinned',
        history: 'replace',
        replaceTarget: noteTarget('topics/old.md'),
      })
    })
    await flushMacrotask(0)

    const reboundFrame = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${newKey}"]`)!
    assert.ok(reboundFrame === oldFrame, 'expected same ScreenWindowFrame DOM element to stay mounted')
    assert.ok(reboundFrame.querySelector<HTMLTextAreaElement>('textarea.live-body-editor') === editor)
    assert.ok(document.activeElement === editor, 'expected body editor focus to remain untouched across replaceTarget')
    assert.equal(mountCount, 1)
    assert.equal(reboundFrame.querySelector('[data-note-path]')?.getAttribute('data-note-path'), 'topics/renamed.md')
    assert.equal(host.querySelectorAll('.screen-window-frame').length, 1)

    // The in-place rebind must adopt the screen's freshly published title / clean state / close guard,
    // never replay the stale "未命名 + dirty" snapshot captured under the previous key.
    const renamedTab = tabState(newKey)
    assert.ok(renamedTab !== undefined && renamedTab.label === 'Renamed Note Title' && renamedTab.dirty !== true)
    assert.ok(store.getWorkspaceTabs().persistedLabels[newKey] === 'Renamed Note Title')
    assert.ok(tabState(oldKey) === undefined && host.querySelector(`.helmx-tab-strip-item[data-tab-key="${oldKey}"]`) === null)
    assert.ok(host.querySelector(`.helmx-tab-strip-item[data-tab-key="${newKey}"]`)?.textContent?.includes('Renamed Note Title') === true)

    await act(async () => store.actions.closeWorkspaceTab(newKey))
    await flushMacrotask(0)
    assert.ok(guardCalls === 1 && store.getWorkspaceTabs().strip.activeKey === newKey && host.querySelectorAll('.screen-window-frame').length === 1)

    // Opening a brand-new tab at the old path later must allocate a distinct frameId without key collision.
    await openNote(store, 'topics/old.md')
    assert.equal(host.querySelectorAll('.screen-window-frame').length, 2)
    assert.equal(mountCount, 2)
    const freshOldFrame = host.querySelector<HTMLElement>(`.screen-window-frame[data-screen-tab-key="${oldKey}"]`)!
    assert.ok(freshOldFrame !== reboundFrame)
  })

  test('a real StrictMode Provider retains host metadata and close guards until it unmounts', async () => {
    const hash = 'notes-strict-provider-hash'
    const [keyA, keyB] = [noteKey('a.md'), 'views:ext:notes/library?path=b.md&vault=default']
    const guardCalls: string[] = []
    seedPluginClientModule('ext:notes', 'index.tsx', {
      NotesScreen() {
        const path = useScreenParams()?.params.path ?? ''
        return <Screen title={path} tabTitle={`Editing ${path}`} tabDirty onBeforeTabClose={() => { guardCalls.push(path); return false }}>{path}</Screen>
      },
    }, hash)
    const snapshot = new TextEncoder().encode(makeSnapshotFrame({
      plugins: [makePlugin({ id: 'ext:notes', name: 'Notes', clientHashes: { 'index.tsx': hash } })],
      ui: MULTI_DOC_NOTES_UI,
    }))
    restoreFetch = stubFetch(async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (url === '/api/events') return eventStreamResponse(hangingEventStream((send) => send(snapshot), { signal: init?.signal }))
      if (url.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': hash } })
      return jsonOk([])
    })
    window.history.replaceState(null, '', '#/views/ext:notes/library?sp.path=a.md&sp.vault=default&right=views%2Fext%3Anotes%2Flibrary&ssp.path=b.md&ssp.vault=default')
    const stores = new Set<HelmxExternalStore>()
    function StageProbe() {
      const store = useHelmxExternalStore()
      React.useEffect(() => { if (store) stores.add(store) }, [store])
      return (
        <TooltipProvider>
          <ScreenStageHarness />
          <RightStageShell inline activeConversationId={undefined} renderTargetPane={(target, options) => target.kind === 'screen' ? (
            <ScreenHost pluginId={target.pluginId} screenId={target.screenId} targetOverride={target} isSplit {...options} />
          ) : null} />
        </TooltipProvider>
      )
    }
    const provider = (key: string) => <React.StrictMode><HelmxStoreProvider key={key}><StageProbe /></HelmxStoreProvider></React.StrictMode>
    await mount(provider('first'))
    assert.equal(stores.size, 1)
    const [first] = stores
    assert.ok(first)
    await waitForCondition(() => first.getWorkspaceTabs().strip.tabs.some((tab) => tab.key === keyA && tab.label === 'Editing a.md' && tab.dirty === true))
    await waitForCondition(() => first.getStateInternal().rightTabMeta.get(keyB)?.title === 'Editing b.md')
    assert.equal(first.getStateInternal().rightTabMeta.get(keyB)?.dirty, true)
    assert.equal(first.isDisposed(), false)
    await act(async () => first.actions.closeRightTab(keyB))
    assert.deepEqual(guardCalls, ['b.md'])
    assert.equal(first.getRightStage().activeKey, keyB)

    // Clear the right draft so the owner can reach its own close guard.
    await act(async () => first.actions.closeRightTab(keyB, { force: true }))
    await act(async () => first.actions.closeWorkspaceTab(keyA))
    assert.deepEqual(guardCalls, ['b.md', 'a.md'])
    assert.equal(first.getWorkspaceTabs().strip.activeKey, keyA)

    await act(async () => first.setWorkspaceTabDynamicMeta(keyA, { title: 'First provider only' }))
    await mounted!.rerender(provider('second'))
    await waitForCondition(() => first.isDisposed() && stores.size === 2)
    const second = [...stores].find((store) => store !== first)!
    await waitForCondition(() => second.getWorkspaceTabs().strip.tabs.some((tab) => tab.key === keyA && tab.label === 'Editing a.md'))
    assert.equal(second.isDisposed(), false)
    mounted!.unmount(); mounted = undefined
    await waitForCondition(() => second.isDisposed())
  })

  test('StrictMode effect replay keeps the current binding tab metadata and close guard, and a hidden frame late publish never leaks to another key', async () => {
    let guardCalls = 0
    seedNotes(() => {
      const path = useScreenParams()?.params.path ?? ''
      const vetoClose = React.useCallback(() => { guardCalls += 1; return false }, [])
      return <Screen title={path} tabTitle={`Strict ${path}`} tabDirty={path === 'a.md'} onBeforeTabClose={path === 'a.md' ? vetoClose : undefined}><div data-strict-note={path}>{path}</div></Screen>
    }, 'notes-strict-binding-hash-1')

    const store = makeNotesStore({ primaryTarget: noteTarget('a.md') })
    const host = await mount(<HostStoreProviders value={store}><React.StrictMode><ScreenStageHarness /></React.StrictMode></HostStoreProviders>)
    const [keyA, keyB] = [noteKey('a.md'), noteKey('b.md')]
    const tabState = (k: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === k)
    assert.ok(host.querySelector('.screen-window-frame') !== null)

    // Development-only cleanup -> setup replay of the same key must restore what the first pass released.
    assert.ok(tabState(keyA)?.label === 'Strict a.md' && tabState(keyA)?.dirty === true)
    await act(async () => store.actions.closeWorkspaceTab(keyA))
    await flushMacrotask(0)
    assert.ok(guardCalls === 1 && store.getWorkspaceTabs().strip.activeKey === keyA)

    await openNote(store, 'b.md')
    assert.ok(tabState(keyA)?.label === 'Strict a.md' && tabState(keyA)?.dirty === true && tabState(keyB)?.label === 'Strict b.md' && tabState(keyB)?.dirty !== true)
    await act(async () => store.actions.activateWorkspaceTab(keyA))
    await flushMacrotask(0)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === keyA && tabState(keyB)?.label === 'Strict b.md' && tabState(keyB)?.dirty !== true)
  })
})
