/**
 * Generic `<Screen sidebar={...}>` host sidebar Portal takeover tests:
 * - Primary `<Screen sidebar={...}>` portals into `<Sidebar>`'s `.sidebar-plugin-slot`
 *   with `data-plugin-id` stamped so plugin CSS scoping keeps working outside `.helmx-main-stage`;
 * - Escape hatch: clicking `←` OR re-clicking active Views rail switches to `ViewNavGroup` without unmounting;
 * - Returning to plugin sidebar resets `showViewsCatalog` to false;
 * - Split-pane `<ScreenHost isSplit>` NEVER steals primary sidebar slot (`hosted === false`);
 * - Mobile drawer close gating (`data-sidebar-nav-close`, `closeMobileSidebar`, `flushSync`, Radix outside-dismiss).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const { Screen, useScreenSidebarHosted } = await import('@helmx/ui')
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

function stubClientHashes(hashByPlugin: Record<string, string>): void {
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
  pluginId: string,
  screenId: string,
  navId: string,
  label: { en: string; 'zh-CN': string },
  icon: string,
  exportName: string,
  opts: { order?: number; quickEntry?: boolean; workspaceTabs?: Record<string, unknown> } = {},
): PluginUiContribution[] {
  return [
    {
      pluginId,
      surface: 'screen',
      spec: {
        id: screenId,
        label,
        icon,
        client: { module: 'index.tsx', export: exportName },
        ...(opts.workspaceTabs ? { workspaceTabs: opts.workspaceTabs } : {}),
      },
    },
    {
      pluginId,
      surface: 'sidebar.item',
      spec: {
        id: navId,
        label,
        icon,
        target: `screen:${pluginId}/${screenId}`,
        ...(opts.order !== undefined ? { order: opts.order } : {}),
        ...(opts.quickEntry ? { quickEntry: true } : {}),
      },
    },
  ]
}

const UI_CONTRIBUTIONS: PluginUiContribution[] = [
  ...makeScreenPair('ext:notes', 'library', 'notes-nav', { en: 'Notes', 'zh-CN': '笔记库' }, 'file-text', 'NotesScreen', {
    order: 5,
    quickEntry: true,
  }),
  ...makeScreenPair('ext:plain', 'board', 'plain-nav', { en: 'Plain Board', 'zh-CN': '普通看板' }, 'layout-grid',
    'PlainScreen', {
    order: 10,
  }),
  ...makeScreenPair('ext:tree', 'docs', 'tree-nav', { en: 'Docs Tree', 'zh-CN': '文档树' }, 'folder-tree', 'DocsScreen', {
    order: 20,
  }),
]

function TestShellStage({
  drawerMode = false,
  drawerOpen = false,
  onNavigateClose,
  onClose,
  showSplitNotes = false,
}: {
  drawerMode?: boolean
  drawerOpen?: boolean
  onNavigateClose?: () => void
  onClose?: () => void
  showSplitNotes?: boolean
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
        <Sidebar
          drawerMode={drawerMode}
          drawerOpen={drawerOpen}
          portalContainer={shellEl}
          onClose={onClose}
          onNavigateClose={onNavigateClose}
        />
        <main className="helmx-main-stage">
          <div data-pane="primary">
            {primaryTarget.kind === 'screen' ? (
              <ScreenHost
                key={`primary-${primaryTarget.pluginId}-${primaryTarget.screenId}`}
                pluginId={primaryTarget.pluginId}
                screenId={primaryTarget.screenId}
              />
            ) : (
              <div data-testid="non-screen-primary">{primaryTarget.kind}</div>
            )}
          </div>
          {showSplitNotes ? (
            <div data-pane="split">
              <ScreenHost key="split-ext:notes-library" pluginId="ext:notes" screenId="library" isSplit />
            </div>
          ) : null}
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
}

function MobileDrawerHarness({
  onCloseCb,
  onNavigateCloseCb,
  useFlushSync = false,
}: {
  onCloseCb?: () => void
  onNavigateCloseCb?: () => void
  useFlushSync?: boolean
}): React.JSX.Element {
  const [drawerOpen, setDrawerOpen] = useState(true)
  return (
    <div>
      <button type="button" data-testid="reopen-drawer" onClick={() => setDrawerOpen(true)}>
        Open
      </button>
      <div data-testid="drawer-state">{drawerOpen ? 'open' : 'closed'}</div>
      <TestShellStage
        drawerMode
        drawerOpen={drawerOpen}
        onClose={() => {
          onCloseCb?.()
          setDrawerOpen(false)
        }}
        onNavigateClose={() => {
          onNavigateCloseCb?.()
          if (useFlushSync) flushSync(() => setDrawerOpen(false))
          else setDrawerOpen(false)
        }}
      />
    </div>
  )
}

const PlainScreenComp = () => (
  <Screen title="Plain Board">
    <div data-testid="plain-stage">Plain body</div>
  </Screen>
)

describe('screen-sidebar-portal', () => {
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

  test('primary non-quickEntry <Screen sidebar> portals into Sidebar with data-plugin-id and supports escape-hatch toggles without losing state', async () => {
    let sidebarMountCount = 0
    function DocsTree({ onSelect }: { onSelect: (id: string) => void }): React.JSX.Element {
      const [expanded, setExpanded] = useState(false)
      React.useEffect(() => { sidebarMountCount += 1 }, [])
      return (
        <div className="docs-tree" data-expanded={String(expanded)}>
          <button type="button" className="docs-chevron" onClick={() => setExpanded((p) => !p)}>Toggle Folder</button>
          <button type="button" className="docs-leaf" data-sidebar-nav-close="true" onClick={() => onSelect('doc-1')}>
            Welcome Doc
          </button>
        </div>
      )
    }

    seedPluginClientModule(
      'ext:tree',
      'index.tsx',
      {
        DocsScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          const [selected, setSelected] = useState('none')
          return (
            <Screen title="Docs Tree" sidebarTitle="Docs Library" sidebar={
              hosted ? <DocsTree onSelect={setSelected} /> : undefined}>
              <div data-testid="docs-stage" data-hosted={String(hosted)}>Selected: {selected}</div>
            </Screen>
          )
        },
      },
      'tree-hash-1',
    )
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          return (
            <Screen title="Notes" sidebarTitle="Notes Library" sidebar={
              hosted ? <div className="notes-sidebar-body">Notes Tree</div> : undefined}>
              <div data-testid="notes-stage">Notes Body</div>
            </Screen>
          )
        },
      },
      'notes-hash-1',
    )
    seedPluginClientModule('ext:plain', 'index.tsx', { PlainScreen: PlainScreenComp }, 'plain-hash-1')
    stubClientHashes({ 'ext:tree': 'tree-hash-1', 'ext:notes': 'notes-hash-1', 'ext:plain': 'plain-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(pluginSlot !== null && pluginSlot.hidden === false)

    const portalWrap = pluginSlot.querySelector<HTMLElement>('.helmx-screen-sidebar-portal')
    assert.ok(portalWrap !== null && portalWrap.getAttribute('data-plugin-id') === 'ext:tree')
    assert.ok(sidebar.querySelector('.sidebar-group') === null)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Docs Library')
    assert.equal(host.querySelector('[data-testid="docs-stage"]')?.getAttribute('data-hosted'), 'true')
    assert.equal(sidebarMountCount, 1)

    await actClick(pluginSlot.querySelector<HTMLButtonElement>('.docs-chevron')!)
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true')

    // 1) Escape hatch via `←` back-to-views header button
    const backBtn = sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')!
    assert.equal(backBtn.getAttribute('aria-label'), 'All views')
    await actClick(backBtn)
    assert.equal(pluginSlot.hidden, true)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    const viewLabels = [
      ...sidebar.querySelectorAll<HTMLButtonElement>(
        '.sidebar-views-unpinned .nav-item-main')].map((b) => b.textContent ?? '')
    assert.ok(!viewLabels.some((l) => l.includes('Notes')))
    const pinnedLabels = [
      ...sidebar.querySelectorAll<HTMLButtonElement>(
        '[data-testid="sidebar-pinned-views-section"] .nav-item-main')].map(
      (b) => b.textContent ?? '',
    )
    assert.ok(pinnedLabels.some((l) => l.includes('Notes')))

    const docsViewBtn = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-item-main')].find((b) =>
      b.textContent?.includes('Docs Tree'),
    )!
    await actClick(docsViewBtn)
    assert.equal(pluginSlot.hidden, false)
    assert.ok(sidebar.querySelector('.sidebar-group') === null)
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true')
    assert.equal(sidebarMountCount, 1)

    // 2) Escape hatch via re-clicking ALREADY-ACTIVE Views rail button
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active'))
    await actClick(viewsRailBtn)
    assert.equal(pluginSlot.hidden, true)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)
    await actClick(viewsRailBtn)
    assert.equal(pluginSlot.hidden, false)
    assert.ok(sidebar.querySelector('.sidebar-group') === null)

    // Clicking ActivityRail quickEntry navigates to Notes
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    await actClick(quickBtn)
    await flushMacrotask(0)
    assert.equal(pluginSlot.hidden, false)
    assert.ok(pluginSlot.querySelector('.notes-sidebar-body') !== null)
    assert.ok(quickBtn.classList.contains('rail-btn-active') && !viewsRailBtn.classList.contains('rail-btn-active'))

    // Return to Docs Tree for locale & plain-view checks
    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setLocalePreference('zh-CN'))
    assert.equal(sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')?.getAttribute('aria-label'),
      '返回视图列表')

    // 4) Plain view releases claim; returning restores it
    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:plain', screenId: 'board' }))
    await flushMacrotask(0)
    assert.ok(pluginSlot.hidden === true && pluginSlot.childElementCount === 0)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null &&
      sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    assert.equal(pluginSlot.hidden, false)
    assert.ok(pluginSlot.querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:tree"]') !== null)

    // 5) Disabling plugin releases claim with zero ghost state
    const disabledStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' },
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'ext:tree'),
    })
    activeStore = disabledStore
    const host2 = await mount(<HostStoreProviders value={disabledStore}><TestShellStage /></HostStoreProviders>)
    const disabledSlot = host2.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.ok(disabledSlot.hidden === true && disabledSlot.childElementCount === 0)
    assert.ok(host2.querySelector('.sidebar-back-to-views-btn') === null)
    store.dispose()
  })

  test('quickEntry <Screen sidebar> has mutually exclusive Rail highlight, preserves sp.* params, and exits to Views on Views click', async () => {
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          return (
            <Screen title="Notes" sidebarTitle="Notes Library" sidebar={
              hosted ? <div className="notes-tree-panel">Notes Tree</div> : undefined}>
              <div data-testid="notes-stage">Notes Body</div>
            </Screen>
          )
        },
      },
      'notes-qe-hash',
    )
    seedPluginClientModule('ext:plain', 'index.tsx', { PlainScreen: PlainScreenComp }, 'plain-qe-hash')
    stubClientHashes({ 'ext:notes': 'notes-qe-hash', 'ext:plain': 'plain-qe-hash' })

    const notesTarget = {
      kind: 'screen' as const,
      pluginId: 'ext:notes',
      screenId: 'library',
      params: { folder: 'inbox', path: 'inbox/welcome.md' },
    }
    const store = makeTestStore({ localePreference: 'en', primaryTarget: notesTarget,
      uiContributions: UI_CONTRIBUTIONS })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!

    assert.ok(quickBtn.classList.contains('rail-btn-active') && quickBtn.getAttribute('aria-current') === 'page')
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active') && viewsRailBtn.getAttribute('aria-current') === null)
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null)
    assert.equal(pluginSlot.hidden, false)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Notes Library')

    // Re-clicking active quickEntry preserves sp.* params
    await actClick(quickBtn)
    assert.deepEqual(store.getPrimaryTarget(), notesTarget)

    // Pin Notes, switch to Views rail -> leaves quickEntry & shows ViewNavGroup
    await act(async () => store.actions.pinWorkspaceTab('screen:ext:notes/library'))
    await actClick(viewsRailBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })
    assert.equal(pluginSlot.hidden, true)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)
    const navLabels = [
      ...sidebar.querySelectorAll<HTMLButtonElement>(
        '.sidebar-views-unpinned .nav-item-main')].map((b) => b.textContent ?? '')
    assert.ok(!navLabels.some((l) => l.includes('Notes')))
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active') &&
      viewsRailBtn.getAttribute('aria-current') === 'page')
    assert.ok(!quickBtn.classList.contains('rail-btn-active') && quickBtn.getAttribute('aria-current') === null)

    // Clicking quickEntry returns to pinned Notes tab with sp.* params intact
    await actClick(quickBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), notesTarget)
    assert.ok(pluginSlot.hidden === false && quickBtn.classList.contains('rail-btn-active') &&
      !viewsRailBtn.classList.contains('rail-btn-active'))
  })

  test('quickEntry WITHOUT <Screen sidebar> uses desktop rail-only layout and never falls back to SettingsNavGroup', async () => {
    const canvasUi = makeScreenPair('ext:canvas', 'board', 'canvas-nav', { en: 'Canvas', 'zh-CN': '画板' }, 'pen-tool',
      'CanvasScreen', {
      quickEntry: true,
    })
    seedPluginClientModule(
      'ext:canvas',
      'index.tsx',
      { CanvasScreen: () => <Screen title="Canvas"><div data-testid="canvas-stage">Canvas body</div></Screen> },
      'canvas-hash',
    )
    stubClientHashes({ 'ext:canvas': 'canvas-hash' })

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:canvas', screenId: 'board' },
      uiContributions: canvasUi,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    assert.ok(sidebar.querySelector('.rail-quick-btn')?.classList.contains('rail-btn-active'))
    assert.ok(!sidebar.querySelector('button[aria-label="Views space"]')?.classList.contains('rail-btn-active'))
    assert.ok(sidebar.classList.contains('helmx-sidebar-rail-only'))
    assert.ok(sidebar.querySelector('.settings-nav') === null && sidebar.querySelector('.sidebar-group') === null)
  })

  test('collapsed desktop sidebar expands on re-clicking active Rail button and switches out of quickEntry on Views click', async () => {
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          return (
            <Screen title="Notes" sidebarTitle="Notes Library" sidebar={
              hosted ? <div className="notes-tree-collapsed">Notes</div> : undefined}>
              <div data-testid="notes-stage">Notes</div>
            </Screen>
          )
        },
      },
      'notes-col-hash',
    )
    seedPluginClientModule(
      'ext:tree',
      'index.tsx',
      {
        DocsScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          return (
            <Screen title="Docs Tree" sidebarTitle="Docs Library" sidebar={
              hosted ? <div className="docs-tree-collapsed">Docs</div> : undefined}>
              <div data-testid="docs-stage">Docs</div>
            </Screen>
          )
        },
      },
      'tree-col-hash',
    )
    seedPluginClientModule('ext:plain', 'index.tsx', { PlainScreen: PlainScreenComp }, 'plain-col-hash')
    stubClientHashes({ 'ext:notes': 'notes-col-hash', 'ext:tree': 'tree-col-hash', 'ext:plain': 'plain-col-hash' })

    const store = makeTestStore({
      localePreference: 'en',
      sidebarCollapsed: true,
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = store

    const host = await mount(<HostStoreProviders value={store}><TestShellStage /></HostStoreProviders>)
    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const settingsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Settings space"]')!

    // 1) Re-clicking active quickEntry expands collapsed sidebar
    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await actClick(quickBtn)
    assert.equal(store.getNavSlice().sidebarCollapsed, false)

    // 2) While collapsed on quickEntry, clicking Views rail navigates to regular view
    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(viewsRailBtn)
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })

    // 3) On non-quickEntry <Screen sidebar> while collapsed, re-clicking active Views rail expands & shows ViewNavGroup
    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(viewsRailBtn)
    assert.equal(store.getNavSlice().sidebarCollapsed, false)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)

    // 4) In Settings space while collapsed, re-clicking active Settings rail expands sidebar
    await act(async () => store.actions.openTarget({ kind: 'profiles' }))
    await flushMacrotask(0)
    await act(async () => store.actions.setSidebarCollapsed(true))
    await actClick(settingsRailBtn)
    assert.equal(store.getNavSlice().sidebarCollapsed, false)
  })

  test('split-pane <Screen isSplit sidebar> NEVER steals primary sidebar and reports hosted=false', async () => {
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: (props: Record<string, unknown>) => {
          const { hosted } = useScreenSidebarHosted()
          const isSplit = props.isSplit === true
          return (
            <Screen
              title={isSplit ? 'Split Notes' : 'Primary Notes'}
              sidebarTitle={isSplit ? 'Split Should Not Steal' : 'Primary Library'}
              sidebar={<div data-tree-origin={isSplit ? 'split' : 'primary'}>Tree {isSplit ? 'split' : 'primary'}</div>}
            >
              <div data-pane-hosted={String(hosted)} data-pane-kind={isSplit ? 'split' : 'primary'}>
                {hosted ? 'Hosted' : 'Inline fallback'}
              </div>
            </Screen>
          )
        },
      },
      'notes-split-hash',
    )
    stubClientHashes({ 'ext:notes': 'notes-split-hash' })

    const convStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      conversations: [makeConversation({ id: 1, title: 'Daily Chat', createdAt: 1000, updatedAt: 1000 })],
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = convStore

    let host = await mount(<HostStoreProviders value={convStore}><TestShellStage showSplitNotes /></HostStoreProviders>)
    const sidebarA = host.querySelector<HTMLElement>('.helmx-sidebar')!
    const slotA = sidebarA.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(slotA.hidden === true && slotA.childElementCount === 0)
    assert.equal(sidebarA.querySelector('.sidebar-context-title')?.textContent, 'Conversation')
    assert.equal(host.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'),
      'false')

    await act(async () => convStore.actions.setFocusedPanel('split'))
    assert.ok(sidebarA.querySelector('button[aria-label="Conversations space"]')?.classList.contains('rail-btn-active'))
    const quickRailBtn = sidebarA.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    assert.ok(!quickRailBtn.classList.contains('rail-btn-active') && quickRailBtn.getAttribute('aria-current') === null)

    // Case B: both primary and split are Notes -> primary owns sidebar
    await act(async () => convStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }))
    await flushMacrotask(0)
    const slotB = host.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.equal(slotB.hidden, false)
    assert.equal(slotB.querySelectorAll('.helmx-screen-sidebar-portal').length, 1)
    assert.ok(slotB.querySelector('[data-tree-origin="primary"]') !== null &&
      slotB.querySelector('[data-tree-origin="split"]') === null)
    assert.equal(host.querySelector('.sidebar-context-title')?.textContent, 'Primary Library')
    assert.equal(host.querySelector('[data-pane="primary"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'),
      'true')
    assert.equal(host.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'),
      'false')

    // Closing split keeps primary's sidebar claim intact
    host = await mount(
      <HostStoreProviders value={convStore}><TestShellStage showSplitNotes={false} /></HostStoreProviders>)
    const slotAfter = host.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.ok(slotAfter.hidden === false && slotAfter.querySelector('[data-tree-origin="primary"]') !== null)
  })

  test('mobile drawer closes on [data-sidebar-nav-close="true"] and stays open on regular tree chevron clicks', async () => {
    let chevronClicks = 0
    let leafClicks = 0
    let programmaticCloseCount = 0
    let navCloseCount = 0
    const order: string[] = []

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted, closeMobileSidebar } = useScreenSidebarHosted()
          return (
            <Screen
              title="Notes"
              sidebarTitle="Notes"
              sidebar={
                <div className="mobile-tree">
                  <div className="nav-item tree-folder-row">
                    <button type="button" className="tree-chevron-btn" onClick={
                      () => { chevronClicks += 1 }}>Expand</button>
                    <button type="button" className="tree-explicit-false-btn" data-sidebar-nav-close="false" onClick={
                      () => { chevronClicks += 1 }}>
                      Stay Open
                    </button>
                  </div>
                  <button
                    type="button"
                    className="tree-leaf-btn"
                    data-sidebar-nav-close="true"
                    onClick={() => { leafClicks += 1; order.push('leaf-click') }}
                  >
                    <span className="tree-leaf-label">Design Spec</span>
                  </button>
                  <button
                    type="button"
                    className="tree-programmatic-close-btn"
                    onClick={() => { programmaticCloseCount += 1; closeMobileSidebar?.() }}
                  >
                    Jump & Close
                  </button>
                </div>
              }
            >
              <div data-testid="mobile-stage" data-hosted={String(hosted)}>Body</div>
            </Screen>
          )
        },
      },
      'notes-mobile-hash',
    )
    stubClientHashes({ 'ext:notes': 'notes-mobile-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness onNavigateCloseCb={() => { navCloseCount += 1; order.push('drawer-close') }} />
      </HostStoreProviders>,
    )
    const getActiveSlot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!
    const drawerState = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    assert.equal(drawerState(), 'open')
    assert.ok(getActiveSlot() !== null && getActiveSlot().hidden === false)
    assert.equal(host.querySelector('[data-testid="mobile-stage"]')?.getAttribute('data-hosted'), 'true')

    await actClick(getActiveSlot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!)
    assert.equal(chevronClicks, 1)
    assert.equal(navCloseCount, 0)
    assert.equal(drawerState(), 'open')

    await actClick(getActiveSlot().querySelector<HTMLButtonElement>('.tree-explicit-false-btn')!)
    assert.equal(chevronClicks, 2)
    assert.equal(navCloseCount, 0)
    assert.equal(drawerState(), 'open')

    await actClick(getActiveSlot().querySelector<HTMLElement>('.tree-leaf-label')!)
    assert.equal(leafClicks, 1)
    assert.equal(navCloseCount, 1)
    assert.equal(drawerState(), 'closed')
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])

    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    assert.equal(drawerState(), 'open')
    assert.ok(getActiveSlot().querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:notes"]') !== null)

    await actClick(getActiveSlot().querySelector<HTMLButtonElement>('.tree-programmatic-close-btn')!)
    assert.equal(programmaticCloseCount, 1)
    assert.equal(navCloseCount, 2)
    assert.equal(drawerState(), 'closed')
  })

  test('mobile drawer click dispatches portalled React onClick before flushSync drawer close and survives self-unmounting targets', async () => {
    let selectedNote: string | null = null
    let ephemeralClicks = 0
    let navCloseCount = 0
    const order: string[] = []

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const [activeNote, setActiveNote] = useState('none')
          const [showEphemeral, setShowEphemeral] = useState(true)
          return (
            <Screen
              title="Notes"
              sidebarTitle="Notes"
              sidebar={
                <div className="mobile-tree">
                  <button
                    type="button"
                    className="tree-note-btn"
                    data-sidebar-nav-close="true"
                    onClick={() => {
                      selectedNote = 'inbox/note.md'; order.push('note-click'); setActiveNote('inbox/note.md') }}
                  >
                    <span className="tree-note-label">Mobile Note</span>
                  </button>
                  {showEphemeral ? (
                    <button
                      type="button"
                      className="tree-ephemeral-btn"
                      data-sidebar-nav-close="true"
                      onClick={() => { ephemeralClicks += 1; order.push('ephemeral-click'); setShowEphemeral(false) }}
                    >
                      <span className="tree-ephemeral-label">Open & Remove</span>
                    </button>
                  ) : null}
                </div>
              }
            >
              <div data-testid="active-note">{activeNote}</div>
            </Screen>
          )
        },
      },
      'notes-mobile-flush-hash',
    )
    stubClientHashes({ 'ext:notes': 'notes-mobile-flush-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness useFlushSync onNavigateCloseCb={
          () => { navCloseCount += 1; order.push('drawer-close') }} />
      </HostStoreProviders>,
    )
    const getActiveSlot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!

    await actClick(getActiveSlot().querySelector<HTMLElement>('.tree-note-label')!)
    assert.equal(selectedNote, 'inbox/note.md')
    assert.equal(navCloseCount, 1)
    assert.deepEqual(order, ['note-click', 'drawer-close'])
    assert.equal(host.querySelector('[data-testid="active-note"]')?.textContent, 'inbox/note.md')
    assert.equal(host.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')

    order.length = 0
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    assert.equal(host.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    await actClick(getActiveSlot().querySelector<HTMLElement>('.tree-ephemeral-label')!)
    assert.equal(ephemeralClicks, 1)
    assert.equal(navCloseCount, 2)
    assert.deepEqual(order, ['ephemeral-click', 'drawer-close'])
    assert.equal(host.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')
  })

  test('mobile drawer ignores Radix pointerdown-outside dismissal for portalled plugin sidebar and interactive poppers, while closing on true outside clicks', async () => {
    let chevronClicks = 0
    let leafClicks = 0
    let popperClicks = 0
    let onCloseCount = 0
    let navCloseCount = 0
    const order: string[] = []

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => (
          <Screen
            title="Notes"
            sidebarTitle="Notes"
            sidebar={
              <div className="mobile-pointer-tree">
                <button type="button" className="tree-chevron-btn" onClick={
                  () => { chevronClicks += 1 }}>Toggle Group</button>
                <button
                  type="button"
                  className="tree-leaf-btn"
                  data-sidebar-nav-close="true"
                  onClick={() => { leafClicks += 1; order.push('leaf-click') }}
                >
                  Open Note
                </button>
              </div>
            }
          >
            <div data-testid="pointer-stage">Body</div>
          </Screen>
        ),
      },
      'notes-pointer-hash',
    )
    stubClientHashes({ 'ext:notes': 'notes-pointer-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    const tapElement = async (el: HTMLElement): Promise<void> => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent('pointerdown',
          { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
        el.dispatchEvent(new PointerEvent('pointerup',
          { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
        el.click()
      })
    }

    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness
          onCloseCb={() => { onCloseCount += 1 }}
          onNavigateCloseCb={() => { navCloseCount += 1; order.push('drawer-close') }}
        />
      </HostStoreProviders>,
    )
    const getActiveSlot = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!
    const drawerState = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    await tapElement(getActiveSlot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!)
    assert.equal(chevronClicks, 1)
    assert.equal(onCloseCount, 0)
    assert.equal(navCloseCount, 0)
    assert.equal(drawerState(), 'open')

    const popperWrap = document.createElement('div')
    popperWrap.setAttribute('data-radix-popper-content-wrapper', '')
    popperWrap.innerHTML = '<div role="menu"><button type="button">Rename</button></div>'
    const menuItem = popperWrap.querySelector<HTMLButtonElement>('button')!
    menuItem.addEventListener('click', () => { popperClicks += 1 })
    document.body.appendChild(popperWrap)
    try {
      await tapElement(menuItem)
      assert.equal(popperClicks, 1)
      assert.equal(onCloseCount, 0)
      assert.equal(drawerState(), 'open')
    } finally {
      popperWrap.remove()
    }

    await tapElement(getActiveSlot().querySelector<HTMLButtonElement>('.tree-leaf-btn')!)
    assert.equal(leafClicks, 1)
    assert.equal(navCloseCount, 1)
    assert.equal(onCloseCount, 0)
    assert.equal(drawerState(), 'closed')
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])

    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    assert.equal(drawerState(), 'open')
    await tapElement(host.querySelector<HTMLElement>('.helmx-main-stage')!)
    assert.equal(onCloseCount, 1)
    assert.equal(drawerState(), 'closed')
  })

  test('mobile drawer stays open when switching from another space into a multi-doc quickEntry and closes for non-multi-doc quickEntry', async () => {
    const mobileQuickUi: PluginUiContribution[] = [
      ...makeScreenPair('ext:multi', 'workspace', 'multi-nav', { en: 'Terminals', 'zh-CN': '终端' }, 'terminal',
        'MultiScreen', {
        order: 1,
        quickEntry: true,
        workspaceTabs: { keyParams: ['id'] },
      }),
      ...makeScreenPair('ext:single', 'panel', 'single-nav', { en: 'Single Panel', 'zh-CN': '单页' }, 'layout-grid',
        'SingleScreen', {
        order: 2,
        quickEntry: true,
      }),
    ]

    seedPluginClientModule(
      'ext:multi',
      'index.tsx',
      {
        MultiScreen: () => (
          <Screen title="Terminals" sidebarTitle="Terminals" sidebar={<div className="multi-sidebar-list">List</div>}>
            <div data-testid="multi-stage">Multi Stage</div>
          </Screen>
        ),
      },
      'multi-hash',
    )
    seedPluginClientModule(
      'ext:single',
      'index.tsx',
      { SingleScreen: () => <Screen title="Single Panel"><div data-testid="single-stage">Single Stage</div></Screen> },
      'single-hash',
    )
    stubClientHashes({ 'ext:multi': 'multi-hash', 'ext:single': 'single-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      uiContributions: mobileQuickUi,
    })
    activeStore = mobileStore

    let navCloseCount = 0
    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness onNavigateCloseCb={() => { navCloseCount += 1 }} />
      </HostStoreProviders>,
    )
    const getSidebar = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    const drawerState = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    // 1) Switching from Conversations space into multi-doc quickEntry keeps mobile drawer open
    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!)
    await flushMacrotask(0)
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.equal(navCloseCount, 0)
    assert.equal(drawerState(), 'open')
    assert.ok(getSidebar().querySelector('.multi-sidebar-list') !== null)

    // 2) Re-clicking active multi-doc quickEntry while on child doc returns to overview and closes drawer
    await act(async () => {
      mobileStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace',
        params: { id: 't-1' } })
    })
    await flushMacrotask(0)
    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!)
    await flushMacrotask(0)
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.equal(navCloseCount, 1)
    assert.equal(drawerState(), 'closed')

    // 3) Switching to non-multi-doc quickEntry closes mobile drawer immediately
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    await actClick(getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Single Panel"]')!)
    await flushMacrotask(0)
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:single', screenId: 'panel' })
    assert.equal(navCloseCount, 2)
    assert.equal(drawerState(), 'closed')
  })

  test('mobile drawer falls back to Views catalog for sidebarless quickEntry without blank panel, dual active rail, or background navigation hijack', async () => {
    const mobileFallbackUi: PluginUiContribution[] = [
      ...makeScreenPair('ext:workflow', 'library', 'wf-nav', { en: 'Workflow Library', 'zh-CN': '工作流库' },
        'workflow', 'WorkflowScreen', { order: 1, quickEntry: true }),
      ...makeScreenPair('ext:triggers', 'triggers', 'trig-nav', { en: 'Triggers', 'zh-CN': '触发器' },
        'zap', 'TriggersScreen', { order: 2 }),
    ]

    seedPluginClientModule(
      'ext:workflow',
      'index.tsx',
      { WorkflowScreen: () => <Screen title="Workflow Library"><div data-testid="wf-stage">Workflows</div></Screen> },
      'wf-fallback-hash',
    )
    seedPluginClientModule(
      'ext:triggers',
      'index.tsx',
      { TriggersScreen: () => <Screen title="Triggers"><div data-testid="trig-stage">Triggers</div></Screen> },
      'trig-fallback-hash',
    )
    stubClientHashes({ 'ext:workflow': 'wf-fallback-hash', 'ext:triggers': 'trig-fallback-hash' })

    const wfTarget = { kind: 'screen', pluginId: 'ext:workflow', screenId: 'library' } as const
    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: wfTarget,
      uiContributions: mobileFallbackUi,
    })
    activeStore = mobileStore

    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)

    const getSidebar = () => host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    const drawerState = () => host.querySelector('[data-testid="drawer-state"]')?.textContent

    // 1) Opening drawer on a sidebarless quickEntry shows Views catalog (header + items + pin manager), never blank
    const sidebar = getSidebar()
    assert.ok(!sidebar.classList.contains('helmx-sidebar-rail-only'))
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(sidebar.querySelector('.sidebar-views-manage-btn') !== null)
    const unpinnedLabels = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main')]
      .map((b) => b.textContent ?? '')
    const pinnedLabels = [...sidebar.querySelectorAll<HTMLButtonElement>(
      '[data-testid="sidebar-pinned-views-section"] .nav-item-main')].map((b) => b.textContent ?? '')
    assert.ok(unpinnedLabels.some((l) => l.includes('Triggers')))
    assert.ok(pinnedLabels.some((l) => l.includes('Workflow Library')))

    // 2) Activity Rail keeps exactly one aria-current="page" (Workflow Library, not dual-highlighted with Views)
    const railCurrent = [...sidebar.querySelectorAll<HTMLButtonElement>('.activity-rail [aria-current="page"]')]
    assert.equal(railCurrent.length, 1)
    assert.equal(railCurrent[0]!.getAttribute('aria-label'), 'Workflow Library')

    // 3) Clicking Views space on Rail does NOT hijack background primaryTarget away from Workflow Library
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    await actClick(viewsRailBtn)
    await flushMacrotask(0)
    assert.deepEqual(mobileStore.getPrimaryTarget(), wfTarget)
    const railAfterViewsClick = [...sidebar.querySelectorAll<HTMLButtonElement>('.activity-rail [aria-current="page"]')]
    assert.equal(railAfterViewsClick.length, 1)
    assert.equal(railAfterViewsClick[0]!.getAttribute('aria-label'), 'Views space')

    // Closing and reopening drawer resets viewsPanelOverride back to Workflow Library rail highlight
    await actClick(sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!)
    await flushMacrotask(0)
    assert.equal(drawerState(), 'closed')
    assert.deepEqual(mobileStore.getPrimaryTarget(), wfTarget)
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!)
    await flushMacrotask(0)
    const reopenedSidebar = getSidebar()
    assert.equal(
      reopenedSidebar.querySelector<HTMLButtonElement>('.activity-rail [aria-current="page"]')?.getAttribute('aria-label'),
      'Workflow Library',
    )

    // 4) Clicking pin manage button enters SidebarViewsManager; Done returns to Views catalog without hijacking route
    await actClick(reopenedSidebar.querySelector<HTMLButtonElement>('.sidebar-views-manage-btn')!)
    assert.ok(reopenedSidebar.querySelector('[data-testid="sidebar-views-manager"]') !== null)
    const doneBtn = [...reopenedSidebar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Done')!
    await actClick(doneBtn)
    assert.ok(reopenedSidebar.querySelector('[data-testid="sidebar-views-manager"]') === null)
    assert.ok(reopenedSidebar.querySelector('.sidebar-views-unpinned') !== null)
    assert.deepEqual(mobileStore.getPrimaryTarget(), wfTarget)

    // 5) Selecting an unpinned view from the fallback Views catalog navigates and closes the mobile drawer
    const triggersBtn = [...reopenedSidebar.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main')]
      .find((b) => b.textContent?.includes('Triggers'))!
    await actClick(triggersBtn)
    await flushMacrotask(0)
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:triggers', screenId: 'triggers' })
    assert.equal(drawerState(), 'closed')
  })

  test('mobile drawer on sidebarless quickEntry when all views are pinned shows pinned views and 1-tap Views rail enters manager', async () => {
    const allPinnedUi: PluginUiContribution[] = [
      ...makeScreenPair('ext:workflow', 'library', 'wf-nav', { en: 'Workflow Library', 'zh-CN': '工作流库' },
        'workflow', 'WorkflowScreen', { order: 1, quickEntry: true }),
    ]
    seedPluginClientModule(
      'ext:workflow',
      'index.tsx',
      { WorkflowScreen: () => <Screen title="Workflow Library"><div data-testid="wf-stage">Workflows</div></Screen> },
      'wf-all-pinned-hash',
    )
    stubClientHashes({ 'ext:workflow': 'wf-all-pinned-hash' })

    const wfTarget = { kind: 'screen', pluginId: 'ext:workflow', screenId: 'library' } as const
    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: wfTarget,
      uiContributions: allPinnedUi,
    })
    activeStore = mobileStore

    const host = await mount(
      <HostStoreProviders value={mobileStore}>
        <MobileDrawerHarness />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)

    const sidebar = host.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    const pinnedLabels = [...sidebar.querySelectorAll<HTMLButtonElement>(
      '[data-testid="sidebar-pinned-views-section"] .nav-item-main')].map((b) => b.textContent ?? '')
    assert.ok(pinnedLabels.some((l) => l.includes('Workflow Library')))

    // 1-tap Views rail enters SidebarViewsManager without emitting unavailable notice
    const noticesBefore = mobileStore.getNotices().length
    await actClick(sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!)
    assert.equal(mobileStore.getNotices().length, noticesBefore)
    assert.ok(sidebar.querySelector('[data-testid="sidebar-views-manager"]') !== null)
    assert.deepEqual(mobileStore.getPrimaryTarget(), wfTarget)
  })
})
