/**
 * Generic `<Screen sidebar={...}>` host sidebar Portal takeover tests:
 * - Primary `<Screen sidebar={...}>` portals into `<Sidebar>`'s `.sidebar-plugin-slot`
 *   with `data-plugin-id` stamped so plugin CSS scoping keeps working outside `.helmx-main-stage`;
 * - Escape hatch: clicking the `←` header button (bilingual en/zh-CN) OR re-clicking the
 *   already-active Views rail button switches back to `ViewNavGroup` without unmounting
 *   the portalled plugin sidebar state;
 * - Returning to the plugin sidebar: clicking the active view in `ViewNavGroup`, clicking
 *   a matching ActivityRail `quickEntry`, or navigating resets `showViewsCatalog` to false;
 * - Split-pane isolation: `<ScreenHost isSplit>` with `<Screen sidebar={...}>` NEVER steals
 *   the primary sidebar slot or claim and reports `useScreenSidebarHosted().hosted === false`;
 * - Mobile drawer close gating: clicking `[data-sidebar-nav-close="true"]` closes the mobile
 *   drawer, while regular button clicks (tree chevrons, `[data-sidebar-nav-close="false"]`)
 *   keep the mobile drawer open; `useScreenSidebarHosted().closeMobileSidebar` also works.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { Root } from 'react-dom/client'
import type { PluginUiContribution } from '@helmx/protocol'
import { ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { Screen, useScreenSidebarHosted } = await import('@helmx/ui')
const { flushSync } = await import('react-dom')
const { createRoot } = await import('react-dom/client')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { useLocationTargets, useSidebarCollapsed } = await import('../src/lib/store-context.js')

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

const UI_CONTRIBUTIONS: PluginUiContribution[] = [
  {
    pluginId: 'ext:notes',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Notes', 'zh-CN': '笔记库' },
      icon: 'file-text',
      client: { module: 'index.tsx', export: 'NotesScreen' },
    },
  },
  {
    pluginId: 'ext:notes',
    surface: 'sidebar.item',
    spec: {
      id: 'notes-nav',
      label: { en: 'Notes', 'zh-CN': '笔记库' },
      icon: 'file-text',
      target: 'screen:ext:notes/library',
      order: 5,
      quickEntry: true,
    },
  },
  {
    pluginId: 'ext:plain',
    surface: 'screen',
    spec: {
      id: 'board',
      label: { en: 'Plain Board', 'zh-CN': '普通看板' },
      icon: 'layout-grid',
      client: { module: 'index.tsx', export: 'PlainScreen' },
    },
  },
  {
    pluginId: 'ext:plain',
    surface: 'sidebar.item',
    spec: {
      id: 'plain-nav',
      label: { en: 'Plain Board', 'zh-CN': '普通看板' },
      icon: 'layout-grid',
      target: 'screen:ext:plain/board',
      order: 10,
    },
  },
  {
    pluginId: 'ext:tree',
    surface: 'screen',
    spec: {
      id: 'docs',
      label: { en: 'Docs Tree', 'zh-CN': '文档树' },
      icon: 'folder-tree',
      client: { module: 'index.tsx', export: 'DocsScreen' },
    },
  },
  {
    pluginId: 'ext:tree',
    surface: 'sidebar.item',
    spec: {
      id: 'tree-nav',
      label: { en: 'Docs Tree', 'zh-CN': '文档树' },
      icon: 'folder-tree',
      target: 'screen:ext:tree/docs',
      order: 20,
    },
  },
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
          if (target === null) return
          if (target.closest('.sidebar-plugin-slot') !== null) return
          if (target.closest('.nav-item') !== null) {
            onNavigateClose?.()
          }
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
              <ScreenHost
                key="split-ext:notes-library"
                pluginId="ext:notes"
                screenId="library"
                isSplit
              />
            </div>
          ) : null}
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
}

describe('screen-sidebar-portal', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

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
  })

  test('primary non-quickEntry <Screen sidebar> portals into Sidebar with data-plugin-id and supports escape-hatch toggles without losing state', async () => {
    let sidebarMountCount = 0
    function DocsTree({ onSelect }: { onSelect: (id: string) => void }): React.JSX.Element {
      const [expanded, setExpanded] = useState(false)
      React.useEffect(() => {
        sidebarMountCount += 1
      }, [])
      return (
        <div className="docs-tree" data-expanded={String(expanded)}>
          <button
            type="button"
            className="docs-chevron"
            onClick={() => setExpanded((prev) => !prev)}
          >
            Toggle Folder
          </button>
          <button
            type="button"
            className="docs-leaf"
            data-sidebar-nav-close="true"
            onClick={() => onSelect('doc-1')}
          >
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
            <Screen
              title="Docs Tree"
              sidebarTitle="Docs Library"
              sidebar={hosted ? <DocsTree onSelect={setSelected} /> : undefined}
            >
              <div data-testid="docs-stage" data-hosted={String(hosted)}>
                Selected: {selected}
              </div>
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
            <Screen
              title="Notes"
              sidebarTitle="Notes Library"
              sidebar={hosted ? <div className="notes-sidebar-body">Notes Tree</div> : undefined}
            >
              <div data-testid="notes-stage">Notes Body</div>
            </Screen>
          )
        },
      },
      'notes-hash-1',
    )
    seedPluginClientModule(
      'ext:plain',
      'index.tsx',
      {
        PlainScreen: () => (
          <Screen title="Plain Board">
            <div data-testid="plain-stage">Plain body</div>
          </Screen>
        ),
      },
      'plain-hash-1',
    )
    globalThis.fetch = makeClientFetch({
      'ext:tree': 'tree-hash-1',
      'ext:notes': 'notes-hash-1',
      'ext:plain': 'plain-hash-1',
    })

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <TestShellStage />
      </HostStoreProviders>,
    )
    await settle()

    const sidebar = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(pluginSlot !== null, 'Sidebar mounts persistent .sidebar-plugin-slot')
    assert.equal(pluginSlot.hidden, false, 'plugin slot is visible when primary screen claims sidebar')

    const portalWrap = pluginSlot.querySelector<HTMLElement>('.helmx-screen-sidebar-portal')
    assert.ok(portalWrap !== null, 'Screen portals sidebar inside .helmx-screen-sidebar-portal')
    assert.equal(portalWrap.getAttribute('data-plugin-id'), 'ext:tree', 'data-plugin-id is stamped for plugin CSS scoping')
    assert.ok(sidebar.querySelector('.sidebar-group') === null, 'ViewNavGroup is hidden while plugin sidebar owns the slot')
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Docs Library')
    assert.equal(host!.querySelector('[data-testid="docs-stage"]')?.getAttribute('data-hosted'), 'true')
    assert.equal(sidebarMountCount, 1)

    // Mutate tree state inside portalled sidebar before toggling escape hatch
    await act(async () => {
      pluginSlot.querySelector<HTMLButtonElement>('.docs-chevron')!.click()
    })
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true')

    // 1) Escape hatch via `←` back-to-views header button (en label: "All views")
    const backBtn = sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')
    assert.ok(backBtn !== null, 'header shows back-to-views arrow-left IconButton for views-space screen')
    assert.equal(backBtn.getAttribute('aria-label'), 'All views')

    await act(async () => {
      backBtn.click()
    })
    assert.equal(pluginSlot.hidden, true, 'plugin slot hides while viewing ViewNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null, 'ViewNavGroup becomes visible')
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    const viewLabels = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main')].map(
      (btn) => btn.textContent ?? '',
    )
    assert.ok(!viewLabels.some((label) => label.includes('Notes')), 'quickEntry Notes is excluded from unpinned views list')
    const pinnedLabels = [...sidebar.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-pinned-views-section"] .nav-item-main')].map(
      (btn) => btn.textContent ?? '',
    )
    assert.ok(pinnedLabels.some((label) => label.includes('Notes')), 'quickEntry Notes remains split-accessible in pinned views section')

    // Clicking the currently active view in ViewNavGroup returns to plugin sidebar without remounting state
    const docsViewBtn = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-item-main')].find(
      (btn) => btn.textContent?.includes('Docs Tree'),
    )
    assert.ok(docsViewBtn !== undefined, 'Docs Tree row is listed in ViewNavGroup')
    await act(async () => {
      docsViewBtn.click()
    })
    assert.equal(pluginSlot.hidden, false, 'clicking active view restores plugin sidebar')
    assert.ok(sidebar.querySelector('.sidebar-group') === null)
    assert.equal(pluginSlot.querySelector('.docs-tree')?.getAttribute('data-expanded'), 'true', 'tree state preserved')
    assert.equal(sidebarMountCount, 1, 'plugin sidebar never remounted across catalog toggle')

    // 2) Escape hatch via re-clicking ALREADY-ACTIVE Views rail button
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active'))
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(pluginSlot.hidden, true, 're-clicking active Views rail button reveals ViewNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)

    // Re-clicking Views rail button again returns to the non-quickEntry plugin sidebar
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(pluginSlot.hidden, false)
    assert.ok(sidebar.querySelector('.sidebar-group') === null)

    // Clicking ActivityRail quickEntry navigates to Notes and activates its own plugin sidebar
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    assert.ok(quickBtn !== null)
    await act(async () => {
      quickBtn.click()
    })
    await settle()
    assert.equal(pluginSlot.hidden, false)
    assert.ok(pluginSlot.querySelector('.notes-sidebar-body') !== null)
    assert.ok(quickBtn.classList.contains('rail-btn-active'))
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active'))

    // Return to Docs Tree for locale & plain-view checks
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' })
    })
    await settle()

    // 3) Check zh-CN locale label on back-to-views button ("返回视图列表")
    await act(async () => {
      store.actions.setLocalePreference('zh-CN')
    })
    assert.equal(
      sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')?.getAttribute('aria-label'),
      '返回视图列表',
    )

    // 4) Navigating to a plain view (no <Screen sidebar>) releases the claim cleanly
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })
    })
    await settle()
    assert.equal(pluginSlot.hidden, true)
    assert.equal(pluginSlot.childElementCount, 0)
    assert.ok(sidebar.querySelector('.sidebar-group') !== null, 'plain screen shows ViewNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    // Navigating back to Docs Tree restores plugin sidebar automatically
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' })
    })
    await settle()
    assert.equal(pluginSlot.hidden, false)
    assert.ok(pluginSlot.querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:tree"]') !== null)

    // 5) Disabling the plugin (removing its UI contribution) releases claim with zero ghost state
    const disabledStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' },
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'ext:tree'),
    })
    activeStore = disabledStore
    mount(
      <HostStoreProviders value={disabledStore}>
        <TestShellStage />
      </HostStoreProviders>,
    )
    await settle()
    const disabledSidebar = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const disabledSlot = disabledSidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.equal(disabledSlot.hidden, true, 'missing/disabled plugin does not hold sidebar slot')
    assert.equal(disabledSlot.childElementCount, 0)
    assert.ok(disabledSidebar.querySelector('.sidebar-back-to-views-btn') === null)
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
            <Screen
              title="Notes"
              sidebarTitle="Notes Library"
              sidebar={hosted ? <div className="notes-tree-panel">Notes Tree</div> : undefined}
            >
              <div data-testid="notes-stage">Notes Body</div>
            </Screen>
          )
        },
      },
      'notes-qe-hash',
    )
    seedPluginClientModule(
      'ext:plain',
      'index.tsx',
      {
        PlainScreen: () => (
          <Screen title="Plain Board">
            <div data-testid="plain-stage">Plain body</div>
          </Screen>
        ),
      },
      'plain-qe-hash',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-qe-hash', 'ext:plain': 'plain-qe-hash' })

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: {
        kind: 'screen',
        pluginId: 'ext:notes',
        screenId: 'library',
        params: { folder: 'inbox', path: 'inbox/welcome.md' },
      },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <TestShellStage />
      </HostStoreProviders>,
    )
    await settle()

    const sidebar = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!

    // Mutually exclusive Rail highlight even when primaryTarget carries sp.* params
    assert.ok(quickBtn.classList.contains('rail-btn-active'), 'quickEntry rail button is active')
    assert.equal(quickBtn.getAttribute('aria-current'), 'page')
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active'), 'views rail button is NOT highlighted while on quickEntry')
    assert.equal(viewsRailBtn.getAttribute('aria-current'), null)

    // No back-to-views escape hatch inside independent quickEntry sidebar
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null, 'quickEntry sidebar omits back-to-views button')
    assert.equal(pluginSlot.hidden, false)
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Notes Library')

    // Re-clicking active quickEntry button while expanded preserves sp.* params
    await act(async () => {
      quickBtn.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), {
      kind: 'screen',
      pluginId: 'ext:notes',
      screenId: 'library',
      params: { folder: 'inbox', path: 'inbox/welcome.md' },
    })

    // Pin the Notes tab so it remains open across space switches, then click Views rail button
    await act(async () => {
      store.actions.pinWorkspaceTab('screen:ext:notes/library')
    })

    // Clicking Views rail button switches out of Notes to the default regular view & shows ViewNavGroup
    await act(async () => {
      viewsRailBtn.click()
    })
    await settle()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })
    assert.equal(pluginSlot.hidden, true, 'leaving quickEntry hides plugin sidebar slot')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null, 'ViewNavGroup renders for regular views')
    const navLabels = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main')].map(
      (btn) => btn.textContent ?? '',
    )
    assert.ok(!navLabels.some((label) => label.includes('Notes')), 'quickEntry is absent from unpinned views list')
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active'))
    assert.equal(viewsRailBtn.getAttribute('aria-current'), 'page')
    assert.ok(!quickBtn.classList.contains('rail-btn-active'))
    assert.equal(quickBtn.getAttribute('aria-current'), null)

    // Clicking quickEntry returns to the open pinned Notes tab and restores its sidebar, exclusive highlight, AND sp.* params
    await act(async () => {
      quickBtn.click()
    })
    await settle()
    assert.deepEqual(store.getPrimaryTarget(), {
      kind: 'screen',
      pluginId: 'ext:notes',
      screenId: 'library',
      params: { folder: 'inbox', path: 'inbox/welcome.md' },
    })
    assert.equal(pluginSlot.hidden, false)
    assert.ok(quickBtn.classList.contains('rail-btn-active'))
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active'))
  })

  test('quickEntry WITHOUT <Screen sidebar> uses desktop rail-only layout and never falls back to SettingsNavGroup', async () => {
    const canvasUi: PluginUiContribution[] = [
      {
        pluginId: 'ext:canvas',
        surface: 'screen',
        spec: {
          id: 'board',
          label: { en: 'Canvas', 'zh-CN': '画板' },
          icon: 'pen-tool',
          client: { module: 'index.tsx', export: 'CanvasScreen' },
        },
      },
      {
        pluginId: 'ext:canvas',
        surface: 'sidebar.item',
        spec: {
          id: 'canvas-nav',
          label: { en: 'Canvas', 'zh-CN': '画板' },
          icon: 'pen-tool',
          target: 'screen:ext:canvas/board',
          quickEntry: true,
        },
      },
    ]
    seedPluginClientModule(
      'ext:canvas',
      'index.tsx',
      {
        CanvasScreen: () => (
          <Screen title="Canvas">
            <div data-testid="canvas-stage">Canvas body</div>
          </Screen>
        ),
      },
      'canvas-hash',
    )
    globalThis.fetch = makeClientFetch({ 'ext:canvas': 'canvas-hash' })

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:canvas', screenId: 'board' },
      uiContributions: canvasUi,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <TestShellStage />
      </HostStoreProviders>,
    )
    await settle()

    const sidebar = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!

    assert.ok(quickBtn.classList.contains('rail-btn-active'))
    assert.ok(!viewsRailBtn.classList.contains('rail-btn-active'))
    assert.ok(sidebar.classList.contains('helmx-sidebar-rail-only'), 'desktop rail-only class is applied when quickEntry has no sidebar')
    assert.ok(sidebar.querySelector('.settings-nav') === null, 'never falls through to SettingsNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-group') === null, 'does not render ViewNavGroup')
  })

  test('collapsed desktop sidebar expands on re-clicking active Rail button and switches out of quickEntry on Views click', async () => {
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          return (
            <Screen
              title="Notes"
              sidebarTitle="Notes Library"
              sidebar={hosted ? <div className="notes-tree-collapsed">Notes Tree</div> : undefined}
            >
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
            <Screen
              title="Docs Tree"
              sidebarTitle="Docs Library"
              sidebar={hosted ? <div className="docs-tree-collapsed">Docs Tree</div> : undefined}
            >
              <div data-testid="docs-stage">Docs</div>
            </Screen>
          )
        },
      },
      'tree-col-hash',
    )
    seedPluginClientModule(
      'ext:plain',
      'index.tsx',
      {
        PlainScreen: () => (
          <Screen title="Plain Board">
            <div data-testid="plain-stage">Plain</div>
          </Screen>
        ),
      },
      'plain-col-hash',
    )
    globalThis.fetch = makeClientFetch({
      'ext:notes': 'notes-col-hash',
      'ext:tree': 'tree-col-hash',
      'ext:plain': 'plain-col-hash',
    })

    const store = makeTestStore({
      localePreference: 'en',
      sidebarCollapsed: true,
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <TestShellStage />
      </HostStoreProviders>,
    )
    await settle()

    const sidebar = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    const settingsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Settings space"]')!

    // 1) Re-clicking active quickEntry (with active plugin sidebar) expands collapsed desktop sidebar
    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await act(async () => {
      quickBtn.click()
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, false, 're-clicking active quickEntry expands collapsed sidebar')

    // 2) While collapsed on quickEntry, clicking Views rail navigates out to regular view
    await act(async () => {
      store.actions.setSidebarCollapsed(true)
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await act(async () => {
      viewsRailBtn.click()
    })
    await settle()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:plain', screenId: 'board' })

    // 3) On non-quickEntry <Screen sidebar> while collapsed, re-clicking active Views rail expands sidebar AND shows ViewNavGroup
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:tree', screenId: 'docs' })
    })
    await settle()
    await act(async () => {
      store.actions.setSidebarCollapsed(true)
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, false, 're-clicking active Views rail expands collapsed sidebar')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null, 'ViewNavGroup is shown after expanding from plugin sidebar')

    // 4) In Settings space while collapsed, re-clicking active Settings rail expands sidebar
    await act(async () => {
      store.actions.openTarget({ kind: 'profiles' })
    })
    await settle()
    await act(async () => {
      store.actions.setSidebarCollapsed(true)
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, true)
    await act(async () => {
      settingsRailBtn.click()
    })
    assert.equal(store.getNavSlice().sidebarCollapsed, false, 're-clicking active Settings rail expands collapsed sidebar')
  })

  test('split-pane <Screen isSplit sidebar> NEVER steals primary sidebar and reports hosted=false', async () => {
    const hostedReports: Array<{ isSplit: boolean; hosted: boolean }> = []
    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: (props: Record<string, unknown>) => {
          const { hosted } = useScreenSidebarHosted()
          const isSplit = props.isSplit === true
          hostedReports.push({ isSplit, hosted })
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
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-split-hash' })

    // Case A: primary is conversation (conversations space), split pane is Notes with sidebar
    const convStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      conversations: [
        {
          id: 1,
          title: 'Daily Chat',
          profileId: 'assistant',
          tags: [],
          ownedBy: 'human',
          cwd: '/tmp',
          model: 'faux/model',
          thinkingLevel: '',
          status: 'idle',
          stateChangeSeq: 1,
          completionSeq: 0,
          unread: false,
          pinned: false,
          pendingAskCount: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = convStore

    mount(
      <HostStoreProviders value={convStore}>
        <TestShellStage showSplitNotes />
      </HostStoreProviders>,
    )
    await settle()

    const sidebarA = host!.querySelector<HTMLElement>('.helmx-sidebar')!
    const slotA = sidebarA.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.equal(slotA.hidden, true, 'split pane does not activate plugin sidebar over conversations')
    assert.equal(slotA.childElementCount, 0, 'split pane does not portal into .sidebar-plugin-slot')
    assert.equal(sidebarA.querySelector('.sidebar-context-title')?.textContent, 'Conversation')
    assert.equal(host!.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'false')

    // Focusing split pane with Notes open in right split must NOT double-highlight quickEntry on the Rail
    await act(async () => {
      convStore.actions.setFocusedPanel('split')
    })
    const convRailBtn = sidebarA.querySelector<HTMLButtonElement>('button[aria-label="Conversations space"]')!
    const quickRailBtn = sidebarA.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    assert.ok(convRailBtn.classList.contains('rail-btn-active'), 'conversations space stays highlighted based on primaryTarget')
    assert.ok(!quickRailBtn.classList.contains('rail-btn-active'), 'split-pane quickEntry never highlights on Activity Rail')
    assert.equal(quickRailBtn.getAttribute('aria-current'), null)

    // Case B: primary is Notes AND split pane is also Notes -> primary owns sidebar, split never steals or overwrites
    await act(async () => {
      convStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' })
    })
    await settle()

    const slotB = host!.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.equal(slotB.hidden, false)
    assert.equal(slotB.querySelectorAll('.helmx-screen-sidebar-portal').length, 1, 'only primary portals into sidebar')
    assert.ok(slotB.querySelector('[data-tree-origin="primary"]') !== null)
    assert.ok(slotB.querySelector('[data-tree-origin="split"]') === null)
    assert.equal(host!.querySelector('.sidebar-context-title')?.textContent, 'Primary Library')
    assert.equal(host!.querySelector('[data-pane="primary"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'true')
    assert.equal(host!.querySelector('[data-pane="split"] [data-pane-hosted]')?.getAttribute('data-pane-hosted'), 'false')

    // Closing the split pane keeps primary's sidebar claim intact
    mount(
      <HostStoreProviders value={convStore}>
        <TestShellStage showSplitNotes={false} />
      </HostStoreProviders>,
    )
    await settle()
    const slotAfterClose = host!.querySelector<HTMLElement>('.helmx-sidebar .sidebar-plugin-slot')!
    assert.equal(slotAfterClose.hidden, false)
    assert.ok(slotAfterClose.querySelector('[data-tree-origin="primary"]') !== null)
  })

  test('mobile drawer closes on [data-sidebar-nav-close="true"] and stays open on regular tree chevron clicks', async () => {
    let chevronClicks = 0
    let leafClicks = 0
    let programmaticCloseCount = 0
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
                    <button
                      type="button"
                      className="tree-chevron-btn"
                      onClick={() => {
                        chevronClicks += 1
                      }}
                    >
                      Expand
                    </button>
                    <button
                      type="button"
                      className="tree-explicit-false-btn"
                      data-sidebar-nav-close="false"
                      onClick={() => {
                        chevronClicks += 1
                      }}
                    >
                      Stay Open
                    </button>
                  </div>
                  <button
                    type="button"
                    className="tree-leaf-btn"
                    data-sidebar-nav-close="true"
                    onClick={() => {
                      leafClicks += 1
                      order.push('leaf-click')
                    }}
                  >
                    <span className="tree-leaf-label">Design Spec</span>
                  </button>
                  <button
                    type="button"
                    className="tree-programmatic-close-btn"
                    onClick={() => {
                      programmaticCloseCount += 1
                      closeMobileSidebar?.()
                    }}
                  >
                    Jump & Close
                  </button>
                </div>
              }
            >
              <div data-testid="mobile-stage" data-hosted={String(hosted)}>
                Body
              </div>
            </Screen>
          )
        },
      },
      'notes-mobile-hash',
    )
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-mobile-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    let navCloseCount = 0
    function MobileHarness(): React.JSX.Element {
      const [drawerOpen, setDrawerOpen] = useState(true)
      return (
        <div>
          <button
            type="button"
            data-testid="reopen-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            Open
          </button>
          <div data-testid="drawer-state">{drawerOpen ? 'open' : 'closed'}</div>
          <TestShellStage
            drawerMode
            drawerOpen={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            onNavigateClose={() => {
              navCloseCount += 1
              order.push('drawer-close')
              setDrawerOpen(false)
            }}
          />
        </div>
      )
    }

    mount(
      <HostStoreProviders value={mobileStore}>
        <MobileHarness />
      </HostStoreProviders>,
    )
    await settle()

    const getActiveSlot = (): HTMLElement =>
      host!.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!

    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    assert.ok(getActiveSlot() !== null, 'open mobile drawer mounts interactive .sidebar-plugin-slot')
    assert.equal(getActiveSlot().hidden, false)
    assert.equal(host!.querySelector('[data-testid="mobile-stage"]')?.getAttribute('data-hosted'), 'true')

    // 1) Clicking a regular tree chevron (even inside a .nav-item row) keeps mobile drawer OPEN
    await act(async () => {
      getActiveSlot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!.click()
    })
    assert.equal(chevronClicks, 1)
    assert.equal(navCloseCount, 0)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')

    // 2) Clicking [data-sidebar-nav-close="false"] also keeps mobile drawer OPEN
    await act(async () => {
      getActiveSlot().querySelector<HTMLButtonElement>('.tree-explicit-false-btn')!.click()
    })
    assert.equal(chevronClicks, 2)
    assert.equal(navCloseCount, 0)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')

    // 3) Clicking inside [data-sidebar-nav-close="true"] runs portalled React onClick BEFORE closing mobile drawer
    await act(async () => {
      getActiveSlot().querySelector<HTMLElement>('.tree-leaf-label')!.click()
    })
    assert.equal(leafClicks, 1)
    assert.equal(navCloseCount, 1)
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')

    // 4) Re-opening the mobile drawer seamlessly re-attaches the portalled sidebar and supports closeMobileSidebar()
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!.click()
    })
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    assert.ok(getActiveSlot().querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:notes"]') !== null)

    await act(async () => {
      getActiveSlot().querySelector<HTMLButtonElement>('.tree-programmatic-close-btn')!.click()
    })
    assert.equal(programmaticCloseCount, 1)
    assert.equal(navCloseCount, 2)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')
  })

  test('mobile drawer click dispatches portalled React onClick before flushSync drawer close and survives self-unmounting targets', async () => {
    let selectedNote: string | null = null
    let ephemeralClicks = 0
    const order: string[] = []

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const [activeNote, setActiveNote] = useState<string>('none')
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
                      selectedNote = 'inbox/note.md'
                      order.push('note-click')
                      setActiveNote('inbox/note.md')
                    }}
                  >
                    <span className="tree-note-label">Mobile Note</span>
                  </button>
                  {showEphemeral ? (
                    <button
                      type="button"
                      className="tree-ephemeral-btn"
                      data-sidebar-nav-close="true"
                      onClick={() => {
                        ephemeralClicks += 1
                        order.push('ephemeral-click')
                        setShowEphemeral(false)
                      }}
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
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-mobile-flush-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    let navCloseCount = 0
    function FlushCloseHarness(): React.JSX.Element {
      const [drawerOpen, setDrawerOpen] = useState(true)
      return (
        <div>
          <button
            type="button"
            data-testid="reopen-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            Open
          </button>
          <div data-testid="drawer-state">{drawerOpen ? 'open' : 'closed'}</div>
          <TestShellStage
            drawerMode
            drawerOpen={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            onNavigateClose={() => {
              navCloseCount += 1
              order.push('drawer-close')
              // Simulate Chromium flushing React state between native click listeners on `.sidebar-plugin-slot`
              flushSync(() => {
                setDrawerOpen(false)
              })
            }}
          />
        </div>
      )
    }

    mount(
      <HostStoreProviders value={mobileStore}>
        <FlushCloseHarness />
      </HostStoreProviders>,
    )
    await settle()

    const getActiveSlot = (): HTMLElement =>
      host!.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!

    // 1) Clicking a note row while onNavigateClose immediately unmounts the portal via flushSync
    await act(async () => {
      getActiveSlot().querySelector<HTMLElement>('.tree-note-label')!.click()
    })
    assert.equal(selectedNote, 'inbox/note.md')
    assert.equal(navCloseCount, 1)
    assert.deepEqual(order, ['note-click', 'drawer-close'])
    assert.equal(host!.querySelector('[data-testid="active-note"]')?.textContent, 'inbox/note.md')
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')

    // 2) Re-open and click an item whose React onClick unmounts itself before bubbling reaches `.sidebar-scroll`
    order.length = 0
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!.click()
    })
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')

    await act(async () => {
      getActiveSlot().querySelector<HTMLElement>('.tree-ephemeral-label')!.click()
    })
    assert.equal(ephemeralClicks, 1)
    assert.equal(navCloseCount, 2)
    assert.deepEqual(order, ['ephemeral-click', 'drawer-close'])
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')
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
                <button
                  type="button"
                  className="tree-chevron-btn"
                  onClick={() => {
                    chevronClicks += 1
                  }}
                >
                  Toggle Group
                </button>
                <button
                  type="button"
                  className="tree-leaf-btn"
                  data-sidebar-nav-close="true"
                  onClick={() => {
                    leafClicks += 1
                    order.push('leaf-click')
                  }}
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
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-pointer-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS,
    })
    activeStore = mobileStore

    function PointerHarness(): React.JSX.Element {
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
              onCloseCount += 1
              setDrawerOpen(false)
            }}
            onNavigateClose={() => {
              navCloseCount += 1
              order.push('drawer-close')
              setDrawerOpen(false)
            }}
          />
        </div>
      )
    }

    const tapElement = async (el: HTMLElement): Promise<void> => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
        el.click()
      })
    }

    mount(
      <HostStoreProviders value={mobileStore}>
        <PointerHarness />
      </HostStoreProviders>,
    )
    await settle()

    const getActiveSlot = (): HTMLElement =>
      host!.querySelector<HTMLElement>('.helmx-sidebar:not([inert]) .sidebar-plugin-slot')!

    // 1) Real pointerdown -> pointerup -> click on non-closing control inside portalled plugin sidebar
    //    must NOT trigger Radix Dialog outside dismissal.
    await tapElement(getActiveSlot().querySelector<HTMLButtonElement>('.tree-chevron-btn')!)
    assert.equal(chevronClicks, 1)
    assert.equal(onCloseCount, 0)
    assert.equal(navCloseCount, 0)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')

    // 2) Real tap on an interactive Radix popper menu mounted on document.body must NOT dismiss the drawer.
    const popperWrap = document.createElement('div')
    popperWrap.setAttribute('data-radix-popper-content-wrapper', '')
    const menuEl = document.createElement('div')
    menuEl.setAttribute('role', 'menu')
    const menuItem = document.createElement('button')
    menuItem.type = 'button'
    menuItem.textContent = 'Rename'
    menuItem.addEventListener('click', () => {
      popperClicks += 1
    })
    menuEl.appendChild(menuItem)
    popperWrap.appendChild(menuEl)
    document.body.appendChild(popperWrap)
    try {
      await tapElement(menuItem)
      assert.equal(popperClicks, 1)
      assert.equal(onCloseCount, 0)
      assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    } finally {
      popperWrap.remove()
    }

    // 3) Single tap on [data-sidebar-nav-close="true"] runs onClick once and closes drawer via onNavigateClose (not outside-dismiss).
    await tapElement(getActiveSlot().querySelector<HTMLButtonElement>('.tree-leaf-btn')!)
    assert.equal(leafClicks, 1)
    assert.equal(navCloseCount, 1)
    assert.equal(onCloseCount, 0)
    assert.deepEqual(order, ['leaf-click', 'drawer-close'])
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')

    // 4) Re-opening drawer and tapping truly outside the dialog still dismisses via onClose.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!.click()
    })
    await settle()
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    const outsideTarget = host!.querySelector<HTMLElement>('.helmx-main-stage')!
    await tapElement(outsideTarget)
    assert.equal(onCloseCount, 1)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')
  })

  test('mobile drawer stays open when switching from another space into a multi-doc quickEntry and closes for non-multi-doc quickEntry', async () => {
    const mobileQuickUi: PluginUiContribution[] = [
      {
        pluginId: 'ext:multi',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          client: { module: 'index.tsx', export: 'MultiScreen' },
          workspaceTabs: {
            keyParams: ['id'],
          },
        },
      },
      {
        pluginId: 'ext:multi',
        surface: 'sidebar.item',
        spec: {
          id: 'multi-nav',
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          target: 'screen:ext:multi/workspace',
          order: 1,
          quickEntry: true,
        },
      },
      {
        pluginId: 'ext:single',
        surface: 'screen',
        spec: {
          id: 'panel',
          label: { en: 'Single Panel', 'zh-CN': '单页' },
          icon: 'layout-grid',
          client: { module: 'index.tsx', export: 'SingleScreen' },
        },
      },
      {
        pluginId: 'ext:single',
        surface: 'sidebar.item',
        spec: {
          id: 'single-nav',
          label: { en: 'Single Panel', 'zh-CN': '单页' },
          icon: 'layout-grid',
          target: 'screen:ext:single/panel',
          order: 2,
          quickEntry: true,
        },
      },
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
      {
        SingleScreen: () => (
          <Screen title="Single Panel">
            <div data-testid="single-stage">Single Stage</div>
          </Screen>
        ),
      },
      'single-hash',
    )
    globalThis.fetch = makeClientFetch({ 'ext:multi': 'multi-hash', 'ext:single': 'single-hash' })

    const mobileStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      uiContributions: mobileQuickUi,
    })
    activeStore = mobileStore

    let navCloseCount = 0
    function QuickEntryHarness(): React.JSX.Element {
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
            onClose={() => setDrawerOpen(false)}
            onNavigateClose={() => {
              navCloseCount += 1
              setDrawerOpen(false)
            }}
          />
        </div>
      )
    }

    mount(
      <HostStoreProviders value={mobileStore}>
        <QuickEntryHarness />
      </HostStoreProviders>,
    )
    await settle()

    const getSidebar = (): HTMLElement => host!.querySelector<HTMLElement>('.helmx-sidebar:not([inert])')!

    // 1) Switching from Conversations space into a multi-doc quickEntry keeps the mobile drawer open
    //    so the user immediately sees the portalled item list.
    const multiQuickBtn = getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!
    assert.ok(multiQuickBtn !== null)
    await act(async () => {
      multiQuickBtn.click()
    })
    await settle()
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.equal(navCloseCount, 0)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'open')
    assert.ok(getSidebar().querySelector('.multi-sidebar-list') !== null)

    // 2) Re-clicking the already-active multi-doc quickEntry while on a child doc returns to overview and closes drawer.
    await act(async () => {
      mobileStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace', params: { id: 't-1' } })
    })
    await settle()
    await act(async () => {
      getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Terminals"]')!.click()
    })
    await settle()
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:multi', screenId: 'workspace' })
    assert.equal(navCloseCount, 1)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')

    // 3) Switching to a non-multi-doc quickEntry closes the mobile drawer immediately.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reopen-drawer"]')!.click()
    })
    await settle()
    const singleQuickBtn = getSidebar().querySelector<HTMLButtonElement>('button[aria-label="Single Panel"]')!
    assert.ok(singleQuickBtn !== null)
    await act(async () => {
      singleQuickBtn.click()
    })
    await settle()
    assert.deepEqual(mobileStore.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:single', screenId: 'panel' })
    assert.equal(navCloseCount, 2)
    assert.equal(host!.querySelector('[data-testid="drawer-state"]')?.textContent, 'closed')
  })
})
