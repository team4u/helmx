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
import { afterEach, before, describe, test } from 'node:test'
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
const { createRoot } = await import('react-dom/client')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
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
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  return (
    <ScreenSidebarSlotProvider closeMobileSidebar={onNavigateClose}>
      <div
        ref={setShellEl}
        className={`helmx-shell${drawerOpen ? ' sidebar-open' : ''}`}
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
                onCloseSplit={() => {}}
              />
            </div>
          ) : null}
        </main>
      </div>
    </ScreenSidebarSlotProvider>
  )
}

describe('screen-sidebar-portal', () => {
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

  test('primary <Screen sidebar> portals into Sidebar with data-plugin-id and supports escape-hatch toggles without losing state', { timeout: 60_000 }, async () => {
    let sidebarMountCount = 0
    function NotesTree({ onSelect }: { onSelect: (id: string) => void }): React.JSX.Element {
      const [expanded, setExpanded] = useState(false)
      React.useEffect(() => {
        sidebarMountCount += 1
      }, [])
      return (
        <div className="notes-tree" data-expanded={String(expanded)}>
          <button
            type="button"
            className="notes-chevron"
            onClick={() => setExpanded((prev) => !prev)}
          >
            Toggle Folder
          </button>
          <button
            type="button"
            className="notes-leaf"
            data-sidebar-nav-close="true"
            onClick={() => onSelect('note-1')}
          >
            Welcome Note
          </button>
        </div>
      )
    }

    seedPluginClientModule(
      'ext:notes',
      'index.tsx',
      {
        NotesScreen: () => {
          const { hosted } = useScreenSidebarHosted()
          const [selected, setSelected] = useState('none')
          return (
            <Screen
              title="Notes"
              sidebarTitle="Notes Library"
              sidebar={hosted ? <NotesTree onSelect={setSelected} /> : undefined}
            >
              <div data-testid="notes-stage" data-hosted={String(hosted)}>
                Selected: {selected}
              </div>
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
    globalThis.fetch = makeClientFetch({ 'ext:notes': 'notes-hash-1', 'ext:plain': 'plain-hash-1' })

    const store = makeTestStore({
      localePreference: 'en',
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
    const pluginSlot = sidebar.querySelector<HTMLElement>('.sidebar-plugin-slot')!
    assert.ok(pluginSlot !== null, 'Sidebar mounts persistent .sidebar-plugin-slot')
    assert.equal(pluginSlot.hidden, false, 'plugin slot is visible when primary screen claims sidebar')

    const portalWrap = pluginSlot.querySelector<HTMLElement>('.helmx-screen-sidebar-portal')
    assert.ok(portalWrap !== null, 'Screen portals sidebar inside .helmx-screen-sidebar-portal')
    assert.equal(portalWrap.getAttribute('data-plugin-id'), 'ext:notes', 'data-plugin-id is stamped for plugin CSS scoping')
    assert.ok(sidebar.querySelector('.sidebar-group') === null, 'ViewNavGroup is hidden while plugin sidebar owns the slot')
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Notes Library')
    assert.equal(host!.querySelector('[data-testid="notes-stage"]')?.getAttribute('data-hosted'), 'true')
    assert.equal(sidebarMountCount, 1)

    // Mutate tree state inside portalled sidebar before toggling escape hatch
    await act(async () => {
      pluginSlot.querySelector<HTMLButtonElement>('.notes-chevron')!.click()
    })
    assert.equal(pluginSlot.querySelector('.notes-tree')?.getAttribute('data-expanded'), 'true')

    // 1) Escape hatch via `←` back-to-views header button (en label: "All views")
    const backBtn = sidebar.querySelector<HTMLButtonElement>('.sidebar-back-to-views-btn')
    assert.ok(backBtn !== null, 'header shows back-to-views arrow-left IconButton')
    assert.equal(backBtn.getAttribute('aria-label'), 'All views')

    await act(async () => {
      backBtn.click()
    })
    assert.equal(pluginSlot.hidden, true, 'plugin slot hides while viewing ViewNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null, 'ViewNavGroup becomes visible')
    assert.equal(sidebar.querySelector('.sidebar-context-title')?.textContent, 'Views')
    assert.ok(sidebar.querySelector('.sidebar-back-to-views-btn') === null)

    // Clicking the currently active view in ViewNavGroup returns to plugin sidebar without remounting state
    const notesViewBtn = [...sidebar.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-item-main')].find(
      (btn) => btn.textContent?.includes('Notes'),
    )
    assert.ok(notesViewBtn !== undefined, 'Notes row is listed in ViewNavGroup')
    await act(async () => {
      notesViewBtn.click()
    })
    assert.equal(pluginSlot.hidden, false, 'clicking active view restores plugin sidebar')
    assert.ok(sidebar.querySelector('.sidebar-group') === null)
    assert.equal(pluginSlot.querySelector('.notes-tree')?.getAttribute('data-expanded'), 'true', 'tree state preserved')
    assert.equal(sidebarMountCount, 1, 'plugin sidebar never remounted across catalog toggle')

    // 2) Escape hatch via re-clicking ALREADY-ACTIVE Views rail button
    const viewsRailBtn = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Views space"]')!
    assert.ok(viewsRailBtn.classList.contains('rail-btn-active'))
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(pluginSlot.hidden, true, 're-clicking active Views rail button reveals ViewNavGroup')
    assert.ok(sidebar.querySelector('.sidebar-group') !== null)

    // Clicking a matching ActivityRail quickEntry resets back to plugin sidebar
    const quickBtn = sidebar.querySelector<HTMLButtonElement>('.rail-quick-btn')!
    assert.ok(quickBtn !== null)
    await act(async () => {
      quickBtn.click()
    })
    assert.equal(pluginSlot.hidden, false, 'clicking quickEntry returns to plugin sidebar')
    assert.ok(sidebar.querySelector('.sidebar-group') === null)

    // Re-clicking Views rail button twice toggles catalog open then back to plugin sidebar
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(pluginSlot.hidden, true)
    await act(async () => {
      viewsRailBtn.click()
    })
    assert.equal(pluginSlot.hidden, false)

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

    // Navigating back to Notes restores plugin sidebar automatically
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' })
    })
    await settle()
    assert.equal(pluginSlot.hidden, false)
    assert.ok(pluginSlot.querySelector('.helmx-screen-sidebar-portal[data-plugin-id="ext:notes"]') !== null)

    // 5) Disabling the plugin (removing its UI contribution) releases claim with zero ghost state
    const disabledStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'ext:notes'),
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

  test('split-pane <Screen isSplit sidebar> NEVER steals primary sidebar and reports hosted=false', { timeout: 60_000 }, async () => {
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

  test('mobile drawer closes on [data-sidebar-nav-close="true"] and stays open on regular tree chevron clicks', { timeout: 60_000 }, async () => {
    let chevronClicks = 0
    let leafClicks = 0
    let programmaticCloseCount = 0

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

    // 3) Clicking inside [data-sidebar-nav-close="true"] closes mobile drawer exactly once
    await act(async () => {
      getActiveSlot().querySelector<HTMLElement>('.tree-leaf-label')!.click()
    })
    assert.equal(leafClicks, 1)
    assert.equal(navCloseCount, 1)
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
})
