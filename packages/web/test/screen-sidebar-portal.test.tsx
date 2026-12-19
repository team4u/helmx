import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { actClick, ensureHappyDom, flushMacrotask, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore, type TestStoreOverrides } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger, Screen, useScreenSidebarHosted } = await import('@helmx/ui')
const { flushSync } = await import('react-dom')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { useLocationTargets, useSidebarCollapsed } = await import('../src/lib/store-context.js')

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined
let restoreFetch: (() => void) | undefined

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  mounted?.unmount()
  mounted = await mountDomRoot(element)
  await flushMacrotask(0)
  return mounted.host
}

function seedScreens(entries: Array<[string, Record<string, unknown>, string]>): void {
  const hashByPlugin: Record<string, string> = {}
  for (const [pluginId, mod, hash] of entries) {
    seedPluginClientModule(pluginId, 'index.tsx', mod, hash)
    hashByPlugin[pluginId] = hash
  }
  restoreFetch?.()
  restoreFetch = stubFetch(async (input) => {
    const url = String(input)
    for (const [pluginId, hash] of Object.entries(hashByPlugin)) {
      if (url.includes(`/api/plugins/${encodeURIComponent(pluginId)}/client.mjs`)) {
        return new Response('', { status: 200, headers: { 'x-helmx-client-hash': hash } })
      }
    }
    return new Response('{}', { status: 200 })
  })
}

function makeScreenPair(
  pluginId: string, screenId: string, navId: string,
  label: { en: string; 'zh-CN': string }, icon: string, exportName: string,
  opts: { order?: number; quickEntry?: boolean; workspaceTabs?: Record<string, unknown> } = {},
): PluginUiContribution[] {
  return [
    {
      pluginId, surface: 'screen',
      spec: { id: screenId, label, icon, client: { module: 'index.tsx', export: exportName }, ...(opts.workspaceTabs ? { workspaceTabs: opts.workspaceTabs } : {}) },
    },
    {
      pluginId, surface: 'sidebar.item',
      spec: { id: navId, label, icon, target: `screen:${pluginId}/${screenId}`, ...(opts.order !== undefined ? { order: opts.order } : {}), ...(opts.quickEntry ? { quickEntry: true } : {}) },
    },
  ]
}

const UI_CONTRIBUTIONS: PluginUiContribution[] = [
  ...makeScreenPair('ext:notes', 'library', 'notes-nav', { en: 'Notes', 'zh-CN': '笔记库' }, 'file-text', 'NotesScreen', { order: 5, quickEntry: true }),
  ...makeScreenPair('ext:plain', 'board', 'plain-nav', { en: 'Plain Board', 'zh-CN': '普通看板' }, 'layout-grid', 'PlainScreen', { order: 10 }),
  ...makeScreenPair('ext:tree', 'docs', 'tree-nav', { en: 'Docs Tree', 'zh-CN': '文档树' }, 'folder-tree', 'DocsScreen', { order: 20 }),
]

const PlainScreenComp = () => <Screen title="Plain Board"><div data-testid="plain-stage">Plain body</div></Screen>
const HostedSidebarScreen = (title: string, sidebarTitle: string, cls: string, label: string, stageId: string) => () => {
  const { hosted } = useScreenSidebarHosted()
  return (
    <Screen title={title} sidebarTitle={sidebarTitle} sidebar={hosted ? <div className={cls}>{label}</div> : undefined}>
      <div data-testid={stageId}>{title}</div>
    </Screen>
  )
}

function TestShellStage({ drawerMode = false, drawerOpen = false, onNavigateClose, onClose, showSplitNotes = false }: {
  drawerMode?: boolean; drawerOpen?: boolean; onNavigateClose?: () => void; onClose?: () => void; showSplitNotes?: boolean
}): React.JSX.Element {
  const { primaryTarget } = useLocationTargets()
  const sidebarCollapsed = useSidebarCollapsed()
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  return (
    <ScreenSidebarSlotProvider closeMobileSidebar={onNavigateClose}>
      <div
        ref={setShellEl}
        className={`helmx-shell${drawerOpen ? ' sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}
        onClick={(event) => {
          const target = event.target instanceof Element ? event.target : null
          if (target === null || target.closest('.sidebar-plugin-slot') !== null) return
          if (target.closest('.nav-item') !== null) onNavigateClose?.()
        }}
      >
        <Sidebar drawerMode={drawerMode} drawerOpen={drawerOpen} portalContainer={shellEl} onClose={onClose} onNavigateClose={onNavigateClose} />
        <main className="helmx-main-stage">
          <div data-pane="primary">
            {primaryTarget.kind === 'screen'
              ? <ScreenHost key={`primary-${primaryTarget.pluginId}-${primaryTarget.screenId}`} pluginId={primaryTarget.pluginId} screenId={primaryTarget.screenId} />
              : <div data-testid="non-screen-primary">{primaryTarget.kind}</div>}
          </div>
          {showSplitNotes ? <div data-pane="split"><ScreenHost key="split-ext:notes-library" pluginId="ext:notes" screenId="library" isSplit /></div> : null}
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
}

function MobileDrawerHarness({ onCloseCb, onNavigateCloseCb, useFlushSync = false }: {
  onCloseCb?: () => void; onNavigateCloseCb?: () => void; useFlushSync?: boolean
}): React.JSX.Element {
  const [drawerOpen, setDrawerOpen] = useState(true)
  return (
    <div>
      <button type="button" data-testid="reopen-drawer" onClick={() => setDrawerOpen(true)}>Open</button>
      <div data-testid="drawer-state">{drawerOpen ? 'open' : 'closed'}</div>
      <TestShellStage
        drawerMode drawerOpen={drawerOpen}
        onClose={() => { onCloseCb?.(); setDrawerOpen(false) }}
        onNavigateClose={() => { onNavigateCloseCb?.(); if (useFlushSync) flushSync(() => setDrawerOpen(false)); else setDrawerOpen(false) }}
      />
    </div>
  )
}

const makeStore = (overrides: TestStoreOverrides) => {
  const s = makeTestStore({ localePreference: 'en', uiContributions: UI_CONTRIBUTIONS, ...overrides })
  activeStore = s
  return s
}

const labels = (root: ParentNode, sel: string) =>
  [...root.querySelectorAll<HTMLButtonElement>(sel)].map((b) => b.textContent ?? '')

const tapElement = async (el: HTMLElement): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
    el.click()
  })
}

describe('screen-sidebar-portal', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })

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

  test('primary non-quickEntry <Screen sidebar> portals into Sidebar with data-plugin-id and supports escape-hatch toggles without losing state', async () => {
    let sidebarMountCount = 0
    function DocsTree({ onSelect }: { onSelect: (id: string) => void }): React.JSX.Element {
      const [expanded, setExpanded] = useState(false)
      React.useEffect(() => { sidebarMountCount += 1 }, [])
      return (
        <div className="docs-tree" data-expanded={String(expanded)}>
          <button type="button" className="docs-chevron" onClick={() => setExpanded((p) => !p)}>Toggle Folder</button>
          <button type="button" className="docs-leaf" data-sidebar-nav-close="true" onClick={() => onSelect('doc-1')}>Welcome Doc</button>
        </div>
      )
    }

    seedScreens([
      ['ext:tree', {
        DocsScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          const [selected, setSelected] = useState('none')
          return (
            <Screen title="Docs Tree" sidebarTitle="Docs Library" sidebar={hosted ? <DocsTree onSelect={setSelected} /> : undefined}>
              <div data-testid="docs-stage" data-hosted={String(hosted)}>Selected: {selected}</div>
            </Screen>
          )
        },
      }, 'tree-hash-1'],
      ['ext:notes', { NotesScreen: HostedSidebarScreen('Notes', 'Notes Library', 'notes-sidebar-body', 'Notes Tree', 'notes-stage') }, 'notes-hash-1'],
      ['ext:plain', { PlainScreen: PlainScreenComp }, 'plain-hash-1'],
    ])

    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' } })
    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!

    assert.ok(pluginSlot !== null && !pluginSlot.hidden)
    assert.equal(pluginSlot.querySelector('.helmx-screen-sidebar-portal')?.getAttribute('data-plugin-id'), 'ext:tree')
    assert.ok(sidebar.querySelector('.sidebar-group') === null)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Docs Library')
    assert.equal(host.querySelector('[data-testid="docs-stage"]')?.getAttribute('data-hosted'), 'true')
    assert.equal(sidebarMountCount, 1)

    await actClick(pluginSlot.querySelector<HTMLButtonElement>('.docs-chevron')!)
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true')

    const backBtn = sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')!
    assert.equal(backBtn.getAttribute('aria-label'), 'All views')
    await actClick(backBtn)
    assert.ok(pluginSlot.hidden && sidebar.querySelector('.sidebar-group') !== null && sidebar.querySelector('.sidebar-back-to-views-btn') === null)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(!labels(sidebar, '.sidebar-views-unpinned .nav-item-main').some((l) => l.includes('Notes')))
    assert.ok(labels(sidebar, '[data-testid="sidebar-pinned-views-section"] .nav-item-main').some((l) => l.includes('Notes')))

    await actClick([...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-item-main')].find((b) => b.textContent?.includes('Docs Tree'))!)
    assert.ok(!pluginSlot.hidden && sidebar.querySelector('.sidebar-group') === null)
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true')
    assert.equal(sidebarMountCount, 1)

    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active'))
    await actClick(viewsRailBtn)
    assert.ok(pluginSlot.hidden && sidebar.querySelector('.sidebar-group') !== null)
    await actClick(viewsRailBtn)
    assert.ok(!pluginSlot.hidden && sidebar.querySelector('.sidebar-group') === null)

    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    await actClick(quickBtn)
    await flushMacrotask(0)
    assert.ok(!pluginSlot.hidden && pluginSlot.querySelector('.notes-sidebar-body') !== null && quickBtn.classList.contains('rail-btn-active') && !viewsRailBtn.classList.contains('rail-btn-active'))

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setLocalePreference('zh-CN'))
    assert.equal(sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')?.getAttribute('aria-label'), '返回视图列表')

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:plain', screenId: 'board' }))
    await flushMacrotask(0)
    assert.ok(pluginSlot.hidden && pluginSlot.childElementCount === 0 && sidebar.querySelector('.sidebar-group') !== null && sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    assert.ok(!pluginSlot.hidden && pluginSlot.querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:tree"]') !== null)

    const disabledStore = makeStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' },
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'ext:tree'),
    })
    const host2 = await mount(<HostStoreProviders value={disabledStore}><TestShellStage /></HostStoreProviders>)
    const disabledSlot = host2.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.ok(disabledSlot.hidden && disabledSlot.childElementCount === 0 && host2.querySelector('.sidebar-back-to-views-btn') === null)
    store.dispose()
  })

  test('quickEntry <Screen sidebar> has mutually exclusive Rail highlight, preserves sp.* params, and exits to Views on Views click', async () => {
    seedScreens([
      ['ext:notes', { NotesScreen: HostedSidebarScreen('Notes', 'Notes Library', 'notes-tree-panel', 'Notes Tree', 'notes-stage') }, 'notes-qe-hash'],
      ['ext:plain', { PlainScreen: PlainScreenComp }, 'plain-qe-hash'],
    ])
    const notesTarget = { kind: 'screen' as const, pluginId: 'ext:notes', screenId: 'library', params: { folder: 'inbox', path: 'inbox/welcome.md' } }
    const store = makeStore({ primaryTarget: notesTarget })
    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!

    assert.ok(quickBtn.classList.contains('rail-btn-active') && quickBtn.getAttribute('aria-current') === 'page')
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active') && viewsRailBtn.getAttribute('aria-current') === null)
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null && !pluginSlot.hidden)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Notes Library')

    await actClick(quickBtn)
    assert.deepEqual(store.getPrimaryTarget(), notesTarget)

    await act(async () => store.actions.pinWorkspaceTab('screen:ext:notes/library'))
    await actClick(viewsRailBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })
    assert.ok(pluginSlot.hidden && sidebar.querySelector('.sidebar-group') !== null)
    assert.ok(!labels(sidebar, '.sidebar-views-unpinned .nav-item-main').some((l) => l.includes('Notes')))
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active') && viewsRailBtn.getAttribute('aria-current') === 'page')
    assert.ok(!quickBtn.classList.contains('rail-btn-active') && quickBtn.getAttribute('aria-current') === null)

    await actClick(quickBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), notesTarget)
    assert.ok(!pluginSlot.hidden && quickBtn.classList.contains('rail-btn-active') && !viewsRailBtn.classList.contains('rail-btn-active'))
  })

  test('quickEntry WITHOUT <Screen sidebar> uses desktop rail-only layout and never falls back to SettingsNavGroup', async () => {
    const canvasUi = makeScreenPair('ext:canvas', 'board', 'canvas-nav', { en: 'Canvas', 'zh-CN': '画板' }, 'pen-tool', 'CanvasScreen', { quickEntry: true })
    seedScreens([['ext:canvas', { CanvasScreen: () => <Screen title="Canvas"><div data-testid="canvas-stage">Canvas body</div></Screen> }, 'canvas-hash']])
    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:canvas', screenId: 'board' }, uiContributions: canvasUi })
    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    assert.ok(sidebar.querySelector('.rail-quick-btn')?.classList.contains('rail-btn-active'))
    assert.ok(!sidebar.querySelector('button[aria-label="Views space"]')?.classList.contains('rail-btn-active'))
    assert.ok(sidebar.classList.contains('helmx-sidebar-rail-only') && sidebar.querySelector('.settings-nav') === null && sidebar.querySelector('.sidebar-group') === null)
  })

  test('collapsed desktop sidebar expands on re-clicking active Rail button and switches out of quickEntry on Views click', async () => {
    seedScreens([
      ['ext:notes', { NotesScreen: HostedSidebarScreen('Notes', 'Notes Library', 'notes-tree-collapsed', 'Notes', 'notes-stage') }, 'notes-col-hash'],
      ['ext:tree', { DocsScreen: HostedSidebarScreen('Docs Tree', 'Docs Library', 'docs-tree-collapsed', 'Docs', 'docs-stage') }, 'tree-col-hash'],
      ['ext:plain', { PlainScreen: PlainScreenComp }, 'plain-col-hash'],
    ])
    const store = makeStore({ sidebarCollapsed: true, primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' } })
    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const settingsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Settings space"]')!

    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await actClick(quickBtn)
    assert.equal(store.getNavSlice().sidebarCollapsed, false)

    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(viewsRailBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(viewsRailBtn)
    assert.ok(!store.getNavSlice().sidebarCollapsed && sidebar.querySelector('.sidebar-group') !== null)

    await act(async () => store.actions.openTarget({ kind: 'profiles' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(settingsRailBtn)
    assert.equal(store.getNavSlice().sidebarCollapsed, false)
  })

  test('split-pane <Screen isSplit sidebar> NEVER steals primary sidebar and reports hosted=false', async () => {
    seedScreens([['ext:notes', {
      NotesScreen: (props: Record<string, unknown>) => {
        const { hosted } = useScreenSidebarHosted()
        const isSplit = props.isSplit === true
        return (
          <Screen
            title={isSplit ? 'Split Notes' : 'Primary Notes'}
            sidebarTitle={isSplit ? 'Split Should Not Steal' : 'Primary Library'}
            sidebar={<div data-tree-origin={isSplit ? 'split' : 'primary'}>Tree {isSplit ? 'split' : 'primary'}</div>}
          >
            <div data-pane-hosted={String(hosted)} data-pane-kind={isSplit ? 'split' : 'primary'}>{hosted ? 'Hosted' : 'Inline fallback'}</div>
          </Screen>
        )
      },
    }, 'notes-split-hash']])

    const convStore = makeStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      conversations: [makeConversation({ id: 1, title: 'Daily Chat', createdAt: 1000, updatedAt: 1000 })],
    })
    let host = await mount(<HostStoreProviders value={convStore}><TestShellStage showSplitNotes /></HostStoreProviders>)
    const sidebarA = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const slotA = sidebarA.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(slotA.hidden && slotA.childElementCount === 0)
    assert.equal(sidebarA.querySelector('.sidebar-context-title')?.textContent, 'Conversation')
    assert.equal(host.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'false')

    await act(async () => convStore.actions.setFocusedPanel('split'))
    assert.ok(sidebarA.querySelector('button[aria-label="Conversations space"]')?.classList.contains('rail-btn-active'))
    const quickRailBtn = sidebarA.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    assert.ok(!quickRailBtn.classList.contains('rail-btn-active') && quickRailBtn.getAttribute('aria-current') === null)

    await act(async () => convStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }))
    await flushMacrotask(0)
    const slotB = host.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.ok(!slotB.hidden && slotB.querySelectorAll('.helmx-screen-sidebar-portal').length === 1)
    assert.ok(slotB.querySelector('[data-tree-origin="primary"]') !== null && slotB.querySelector('[data-tree-origin="split"]') === null)
    assert.equal(host.querySelector('.sidebar-context-title')?.textContent, 'Primary Library')
    assert.equal(host.querySelector('[data-pane="primary"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'true')
    assert.equal(host.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'false')

    host = await mount(<HostStoreProviders value={convStore}><TestShellStage showSplitNotes={false} /></HostStoreProviders>)
    const slotAfter = host.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.ok(!slotAfter.hidden && slotAfter.querySelector('[data-tree-origin="primary"]') !== null)
  })

  test('mobile drawer closes on [data-sidebar-nav-close="true"] and stays open on regular tree chevron clicks', async () => {
    let chevronClicks = 0, leafClicks = 0, programmaticCloseCount = 0, navCloseCount = 0
    const order: string[] = []
    seedScreens([['ext:notes', {
      NotesScreen: () => {
        const { hosted, closeMobileSidebar } = useScreenSidebarHosted()
        return (
          <Screen title="Notes" sidebarTitle="Notes" sidebar={
            <div className="mobile-tree">
              <div className="nav-item tree-folder-row">
                <button type="button" className="tree-chevron-btn" onClick={() => { chevronClicks += 1 }}>Expand</button>
                <button type="button" className="tree-explicit-false-btn" data-sidebar-nav-close="false" onClick={() => { chevronClicks += 1 }}>Stay Open</button>
              </div>
              <button type="button" className="tree-leaf-btn" data-sidebar-nav-close="true" onClick={() => { leafClicks += 1; order.push('leaf-click') }}>
                <span className="tree-leaf-label">Design Spec</span>
              </button>
              <button type="button" className="tree-programmatic-close-btn" onClick={() => { programmaticCloseCount += 1; closeMobileSidebar?.() }}>Jump & Close</button>
            </div>
          }>
            <div data-testid="mobile-stage" data-hosted={String(hosted)}>Body</div>
          </Screen>
        )
      },
    }, 'notes-mobile-hash']])

    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' } })
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness onNavigateCloseCb={() => { navCloseCount += 1; order.push('drawer-close') }} /></HostStoreProviders>)
    const slot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!
    const state = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    assert.ok(state() === 'open' && !slot().hidden && host.querySelector('[data-testid="mobile-stage"]')?.getAttribute('data-hosted') === 'true')

    await actClick(slot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!)
    assert.deepEqual([chevronClicks, navCloseCount, state()], [1, 0, 'open'])
    await actClick(slot().querySelector<HTMLButtonElement>('.tree-explicit-false-btn')!)
    assert.deepEqual([chevronClicks, navCloseCount, state()], [2, 0, 'open'])

    await actClick(slot().querySelector<HTMLElement>('.tree-leaf-label')!)
    assert.deepEqual([leafClicks, navCloseCount, state()], [1, 1, 'closed'])
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])

    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    assert.ok(state() === 'open' && slot().querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:notes"]') !== null)

    await actClick(slot().querySelector<HTMLButtonElement>('.tree-programmatic-close-btn')!)
    assert.deepEqual([programmaticCloseCount, navCloseCount, state()], [1, 2, 'closed'])
  })

  test('mobile drawer click dispatches portalled React onClick before flushSync drawer close and survives self-unmounting targets', async () => {
    let selectedNote: string | null = null, ephemeralClicks = 0, navCloseCount = 0
    const order: string[] = []
    seedScreens([['ext:notes', {
      NotesScreen: () => {
        const [activeNote, setActiveNote] = useState('none')
        const [showEphemeral, setShowEphemeral] = useState(true)
        return (
          <Screen title="Notes" sidebarTitle="Notes" sidebar={
            <div className="mobile-tree">
              <button type="button" className="tree-note-btn" data-sidebar-nav-close="true" onClick={() => { selectedNote = 'inbox/note.md'; order.push('note-click'); setActiveNote('inbox/note.md') }}>
                <span className="tree-note-label">Mobile Note</span>
              </button>
              {showEphemeral ? (
                <button type="button" className="tree-ephemeral-btn" data-sidebar-nav-close="true" onClick={() => { ephemeralClicks += 1; order.push('ephemeral-click'); setShowEphemeral(false) }}>
                  <span className="tree-ephemeral-label">Open & Remove</span>
                </button>
              ) : null}
            </div>
          }>
            <div data-testid="active-note">{activeNote}</div>
          </Screen>
        )
      },
    }, 'notes-mobile-flush-hash']])

    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' } })
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness useFlushSync onNavigateCloseCb={() => { navCloseCount += 1; order.push('drawer-close') }} /></HostStoreProviders>)
    const slot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!

    await actClick(slot().querySelector<HTMLElement>('.tree-note-label')!)
    assert.deepEqual([selectedNote, navCloseCount, host.querySelector('[data-testid="active-note"]')?.textContent, host.querySelector('[data-testid="drawer-state"]')?.textContent], ['inbox/note.md', 1, 'inbox/note.md', 'closed'])
    assert.deepEqual(order, ['note-click', 'drawer-close'])

    order.length = 0
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    assert.equal(host.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    await actClick(slot().querySelector<HTMLElement>('.tree-ephemeral-label')!)
    assert.deepEqual([ephemeralClicks, navCloseCount, host.querySelector('[data-testid="drawer-state"]')?.textContent], [1, 2, 'closed'])
    assert.deepEqual(order, ['ephemeral-click', 'drawer-close'])
  })

  test('mobile drawer ignores Radix pointerdown-outside dismissal for portalled plugin sidebar and interactive poppers, while closing on true outside clicks', async () => {
    let chevronClicks = 0, leafClicks = 0, popperClicks = 0, onCloseCount = 0, navCloseCount = 0
    const order: string[] = []
    seedScreens([['ext:notes', {
      NotesScreen: () => (
        <Screen title="Notes" sidebarTitle="Notes" sidebar={
          <div className="mobile-pointer-tree">
            <button type="button" className="tree-chevron-btn" onClick={() => { chevronClicks += 1 }}>Toggle Group</button>
            <button type="button" className="tree-leaf-btn" data-sidebar-nav-close="true" onClick={() => { leafClicks += 1; order.push('leaf-click') }}>Open Note</button>
          </div>
        }>
          <div data-testid="pointer-stage">Body</div>
        </Screen>
      ),
    }, 'notes-pointer-hash']])

    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' } })
    const host = await mount(
      <HostStoreProviders value={store}>
        <MobileDrawerHarness onCloseCb={() => { onCloseCount += 1 }} onNavigateCloseCb={() => { navCloseCount += 1; order.push('drawer-close') }} />
      </HostStoreProviders>,
    )
    const slot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!
    const state = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    await tapElement(slot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!)
    assert.deepEqual([chevronClicks, onCloseCount, navCloseCount, state()], [1, 0, 0, 'open'])

    const popperWrap = document.createElement('div')
    popperWrap.setAttribute('data-radix-popper-content-wrapper', '')
    popperWrap.innerHTML = '<div role="menu"><button type="button">Rename</button></div>'
    const menuItem = popperWrap.querySelector<HTMLButtonElement>('button')!
    menuItem.addEventListener('click', () => { popperClicks += 1 })
    document.body.appendChild(popperWrap)
    try {
      await tapElement(menuItem)
      assert.deepEqual([popperClicks, onCloseCount, state()], [1, 0, 'open'])
    } finally { popperWrap.remove() }

    await tapElement(slot().querySelector<HTMLButtonElement>('.tree-leaf-btn')!)
    assert.deepEqual([leafClicks, navCloseCount, onCloseCount, state()], [1, 1, 0, 'closed'])
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])

    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    assert.equal(state(), 'open')
    await tapElement(host.querySelector<HTMLElement>('.helmx-main-stage')!)
    assert.deepEqual([onCloseCount, state()], [1, 'closed'])
  })

  test('mobile drawer stays open when switching from another space into a multi-doc quickEntry and closes for non-multi-doc quickEntry', async () => {
    const mobileQuickUi: PluginUiContribution[] = [
      ...makeScreenPair('ext:multi', 'workspace', 'multi-nav', { en: 'Terminals', 'zh-CN': '终端' }, 'terminal', 'MultiScreen', { order: 1, quickEntry: true, workspaceTabs: { keyParams: ['id'] } }),
      ...makeScreenPair('ext:single', 'panel', 'single-nav', { en: 'Single Panel', 'zh-CN': '单页' }, 'layout-grid', 'SingleScreen', { order: 2, quickEntry: true }),
    ]
    seedScreens([
      ['ext:multi', { MultiScreen: () => <Screen title="Terminals" sidebarTitle="Terminals" sidebar={<div className="multi-sidebar-list">List</div>}><div data-testid="multi-stage">Multi Stage</div></Screen> }, 'multi-hash'],
      ['ext:single', { SingleScreen: () => <Screen title="Single Panel"><div data-testid="single-stage">Single Stage</div></Screen> }, 'single-hash'],
    ])
    const store = makeStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, uiContributions: mobileQuickUi })
    let navCloseCount = 0
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness onNavigateCloseCb={() => { navCloseCount += 1 }} /></HostStoreProviders>)
    const getSidebar = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    const state = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.deepEqual([navCloseCount, state()], [0, 'open'])
    assert.ok(getSidebar().querySelector('.multi-sidebar-list') !== null)

    await act(async () => { store.actions.openTarget({ kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace', params: { id: 't-1' } }) })
    await flushMacrotask(0)
    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.deepEqual([navCloseCount, state()], [1, 'closed'])

    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Single Panel"]')!)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:single', screenId: 'panel' })
    assert.deepEqual([navCloseCount, state()], [2, 'closed'])
  })

  test('mobile drawer falls back to Views catalog for sidebarless quickEntry without blank panel, dual active rail, or background navigation hijack', async () => {
    const mobileFallbackUi: PluginUiContribution[] = [
      ...makeScreenPair('ext:workflow', 'library', 'wf-nav', { en: 'Workflow Library', 'zh-CN': '工作流库' }, 'workflow', 'WorkflowScreen', { order: 1, quickEntry: true }),
      ...makeScreenPair('ext:triggers', 'triggers', 'trig-nav', { en: 'Triggers', 'zh-CN': '触发器' }, 'zap', 'TriggersScreen', { order: 2 }),
    ]
    seedScreens([
      ['ext:workflow', { WorkflowScreen: () => <Screen title="Workflow Library"><div data-testid="wf-stage">Workflows</div></Screen> }, 'wf-fallback-hash'],
      ['ext:triggers', { TriggersScreen: () => <Screen title="Triggers"><div data-testid="trig-stage">Triggers</div></Screen> }, 'trig-fallback-hash'],
    ])
    const wfTarget = { kind: 'screen', pluginId: 'ext:workflow', screenId: 'library' } as const
    const store = makeStore({ primaryTarget: wfTarget, uiContributions: mobileFallbackUi })
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness /></HostStoreProviders>)
    await flushMacrotask(0)
    const getSidebar = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    const state = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    const sidebar = getSidebar()
    assert.ok(!sidebar.classList.contains('helmx-sidebar-rail-only') && sidebar.querySelector('.sidebar-views-manage-btn') !== null)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(labels(sidebar, '.sidebar-views-unpinned .nav-item-main').some((l) => l.includes('Triggers')))
    assert.ok(labels(sidebar, '[data-testid="sidebar-pinned-views-section"] .nav-item-main').some((l) => l.includes('Workflow Library')))

    const railCurrent = [...sidebar.querySelectorAll<HTMLButtonElement>('.activity-rail [aria-current="page"]')]
    assert.ok(railCurrent.length === 1 && railCurrent[0]!.getAttribute('aria-label') === 'Workflow Library')

    await actClick(sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), wfTarget)
    const railAfter = [...sidebar.querySelectorAll<HTMLButtonElement>('.activity-rail [aria-current="page"]')]
    assert.ok(railAfter.length === 1 && railAfter[0]!.getAttribute('aria-label') === 'Views space')

    await actClick(sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!)
    await flushMacrotask(0)
    assert.equal(state(), 'closed')
    assert.deepEqual(store.getPrimaryTarget(), wfTarget)
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    const reopened = getSidebar()
    assert.equal(reopened.querySelector<HTMLButtonElement>('.activity-rail [aria-current="page"]')?.getAttribute('aria-label'), 'Workflow Library')

    await actClick(reopened.querySelector<HTMLButtonElement>('.sidebar-views-manage-btn')!)
    assert.ok(reopened.querySelector('[data-testid="sidebar-views-manager"]') !== null)
    await actClick([...reopened.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Done')!)
    assert.ok(reopened.querySelector('[data-testid="sidebar-views-manager"]') === null && reopened.querySelector('.sidebar-views-unpinned') !== null)
    assert.deepEqual(store.getPrimaryTarget(), wfTarget)

    await actClick([...reopened.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main')].find((b) => b.textContent?.includes('Triggers'))!)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:triggers', screenId: 'triggers' })
    assert.equal(state(), 'closed')
  })

  test('mobile drawer on sidebarless quickEntry when all views are pinned shows pinned views and 1-tap Views rail enters manager', async () => {
    const allPinnedUi = makeScreenPair('ext:workflow', 'library', 'wf-nav', { en: 'Workflow Library', 'zh-CN': '工作流库' }, 'workflow', 'WorkflowScreen', { order: 1, quickEntry: true })
    seedScreens([['ext:workflow', { WorkflowScreen: () => <Screen title="Workflow Library"><div data-testid="wf-stage">Workflows</div></Screen> }, 'wf-all-pinned-hash']])
    const wfTarget = { kind: 'screen', pluginId: 'ext:workflow', screenId: 'library' } as const
    const store = makeStore({ primaryTarget: wfTarget, uiContributions: allPinnedUi })
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness /></HostStoreProviders>)
    await flushMacrotask(0)

    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(labels(sidebar, '[data-testid="sidebar-pinned-views-section"] .nav-item-main').some((l) => l.includes('Workflow Library')))

    const noticesBefore = store.getNotices().length
    await actClick(sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!)
    assert.ok(store.getNotices().length === noticesBefore && sidebar.querySelector('[data-testid="sidebar-views-manager"]') !== null)
    assert.deepEqual(store.getPrimaryTarget(), wfTarget)
  })

  test('mobile drawer propagates OverlayLayerContext across plugin sidebar portal so dropdown menus stack above the drawer and stay selectable', async () => {
    let selectedAction: string | null = null
    let drawerClosed = 0
    seedScreens([['ext:terminal', {
      TerminalScreen: () => {
        const [menuOpen, setMenuOpen] = useState(false)
        return (
          <Screen title="Terminal" sidebarTitle="Terminal" sidebar={
            <div data-testid="plugin-sidebar-menu-host">
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button type="button" data-testid="plugin-sidebar-menu-trigger" data-sidebar-nav-close="false">Actions</button>
                </DropdownMenuTrigger>
                <DropdownMenuPortal>
                  <DropdownMenuContent data-testid="plugin-sidebar-menu-content" align="end">
                    <DropdownMenuItem data-testid="plugin-sidebar-menu-rename" onSelect={() => { selectedAction = 'rename' }}>Rename</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenuPortal>
              </DropdownMenu>
            </div>
          }>
            <div data-testid="term-stage">Terminal</div>
          </Screen>
        )
      },
    }, 'terminal-mobile-menu-hash']])

    const terminalUi = makeScreenPair('ext:terminal', 'workspace', 'term-nav', { en: 'Terminal', 'zh-CN': '终端' }, 'terminal', 'TerminalScreen')
    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:terminal', screenId: 'workspace' }, uiContributions: terminalUi })
    const host = await mount(<HostStoreProviders value={store}><MobileDrawerHarness onCloseCb={() => { drawerClosed += 1 }} onNavigateCloseCb={() => { drawerClosed += 1 }} /></HostStoreProviders>)
    await flushMacrotask(0)

    const drawer = host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    const drawerZ = Number(drawer.style.zIndex)
    assert.ok(Number.isFinite(drawerZ) && drawerZ >= 1000, `expected modal drawer z-index >= 1000, got ${drawer.style.zIndex}`)

    const trigger = drawer.querySelector<HTMLButtonElement>('[data-testid="plugin-sidebar-menu-trigger"]')!
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
      trigger.click()
    })
    await flushMacrotask(0)

    const content = document.querySelector<HTMLElement>('[data-testid="plugin-sidebar-menu-content"]')
    assert.ok(content !== null, 'expected portalled sidebar dropdown menu content to mount')
    const menuZ = Number(content.style.zIndex)
    assert.ok(Number.isFinite(menuZ) && menuZ > drawerZ, `expected dropdown z-index (${content.style.zIndex}) > drawer z-index (${drawer.style.zIndex})`)

    const renameItem = document.querySelector<HTMLElement>('[data-testid="plugin-sidebar-menu-rename"]')!
    await actClick(renameItem)
    await flushMacrotask(0)
    assert.equal(selectedAction, 'rename')
    assert.equal(drawerClosed, 0)
    assert.equal(host.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
  })

  test('desktop sidebar slot resets OverlayLayerContext to null for portalled plugin sidebars', async () => {
    seedScreens([['ext:terminal', {
      TerminalScreen: () => {
        const [menuOpen, setMenuOpen] = useState(true)
        return (
          <Screen title="Terminal" sidebarTitle="Terminal" sidebar={
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button type="button" data-testid="desktop-sidebar-menu-trigger">Actions</button>
              </DropdownMenuTrigger>
              <DropdownMenuPortal>
                <DropdownMenuContent data-testid="desktop-sidebar-menu-content" align="end">
                  <DropdownMenuItem>Rename</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </DropdownMenu>
          }>
            <div>Terminal</div>
          </Screen>
        )
      },
    }, 'terminal-desktop-menu-hash']])

    const terminalUi = makeScreenPair('ext:terminal', 'workspace', 'term-nav', { en: 'Terminal', 'zh-CN': '终端' }, 'terminal', 'TerminalScreen')
    const store = makeStore({ primaryTarget: { kind: 'screen', pluginId: 'ext:terminal', screenId: 'workspace' }, uiContributions: terminalUi })
    await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    await flushMacrotask(0)

    const content = document.querySelector<HTMLElement>('[data-testid="desktop-sidebar-menu-content"]')
    assert.ok(content !== null)
    assert.equal(content.style.zIndex, '')
  })
})
