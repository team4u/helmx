/**
 * DOM & integration UI tests for Global Activity Overview:
 * - `GlobalActivityList` (Inbox Zero, adaptive grouping >= 2 buckets & >= 4 items,
 *   desktop split action vs mobile omission, >= 8 frameless search + Esc clear, roving keys);
 * - `GlobalActivityPopover` & `WorkspaceTabBar` (calm 28×28 vs active pill, Overview button,
 *   deep-link navigation vs tab activation, `toggle-activity` shortcut);
 * - `MobileWorkspaceTabControls` (2-segment Tabs/Activity switcher, auto-default on 0 tabs +
 *   active items, reset on close, `toggle-activity` shortcut, `.pane-action-label` on New topic);
 * - `MobileBottomNav` (strict 5 destinations + combined `resolveTabsButtonStatusLight` dot);
 * - `shellOmniboxModule` (unopened plugin activity items + `builtin:open-activity` command).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import {
  buildGlobalActivitySummary,
  type GlobalActivityItem,
  type GlobalActivitySummary,
} from '../src/shell/activity-model.js'
import { shellOmniboxModule } from '../src/shell/omnibox-contributor.js'
import type { HelmxShortcutDetail } from '../src/shell/shortcuts-model.js'
import type { OmniboxDomainBuildContext } from '../src/omnibox/domain-module.js'

ensureHappyDom()
const { ScreenFrame, TooltipProvider } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { GlobalActivityList } = await import('../src/shell/GlobalActivityList.js')
const { GlobalActivityPopover } = await import('../src/shell/GlobalActivityPopover.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth
let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined

function setViewport(width: number, coarse = width <= 860): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.matchMedia = ((query: string) => {
    let matches = false
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxMatch !== null) matches = width <= Number(maxMatch[1])
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minMatch !== null) matches = width >= Number(minMatch[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  if (mounted) await mounted.unmount()
  mounted = await mountDomRoot(element)
  return mounted.container
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]

const WORKFLOW_UI: PluginUiContribution[] = [
  {
    pluginId: 'builtin:workflow',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Workflows', 'zh-CN': '工作流' },
      icon: 'git-branch',
      activity: {
        doc: 'runs-signal',
        itemsField: 'activityItems',
        itemParam: 'run',
        defaultParams: { tab: 'runs' },
        quietNotify: false,
      },
    },
  } as unknown as PluginUiContribution,
]

function makeSummary(items: GlobalActivityItem[]): GlobalActivitySummary {
  const needs = items.filter((i) => i.bucket === 'needs_attention')
  const done = items.filter((i) => i.bucket === 'unread_done')
  const running = items.filter((i) => i.bucket === 'running')
  const groups = [
    ...(needs.length > 0 ? [{ bucket: 'needs_attention' as const, label: 'Needs attention', items: needs }] : []),
    ...(done.length > 0 ? [{ bucket: 'unread_done' as const, label: 'Completed', items: done }] : []),
    ...(running.length > 0 ? [{ bucket: 'running' as const, label: 'Running', items: running }] : []),
  ]
  return {
    items,
    groups,
    counts: {
      total: items.length,
      needsAttention: needs.length,
      unreadDone: done.length,
      running: running.length,
    },
    highestTone: items[0]?.statusTone ?? null,
    summaryText: items.length > 0 ? `${items.length} active` : '',
    unviewedTone: items.find((i) => !i.isViewed)?.statusTone ?? null,
    unviewedSummaryText: '',
  }
}

function makeItem(overrides: Partial<GlobalActivityItem> & { id: string }): GlobalActivityItem {
  return {
    sourceKind: 'conversation',
    bucket: 'running',
    statusTone: 'working',
    statusLabel: 'Running',
    title: `Item ${overrides.id}`,
    icon: 'message-square',
    sourceLabel: 'Coder',
    target: { kind: 'conversation', conversationId: 1 },
    tabKey: 'c/1',
    openTabKey: null,
    isViewed: false,
    ...overrides,
  }
}

describe('global-activity-ui', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

  afterEach(async () => {
    if (mounted) {
      await mounted.unmount()
      mounted = undefined
    }
    activeStore?.dispose()
    activeStore = undefined
    document.body.innerHTML = ''
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  })

  test('GlobalActivityList renders Inbox Zero, adaptive grouping, desktop split action, and >= 8 frameless search with Esc clear', async () => {
    setViewport(1280, false)
    const store = makeTestStore({ localePreference: 'en', profiles: DEFAULT_PROFILES })
    activeStore = store

    // 1. Inbox Zero
    const emptyHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList summary={makeSummary([])} onSelectItem={() => {}} allowSplit />
      </HostStoreProviders>,
    )
    assert.ok(emptyHost.textContent?.includes('All quiet') === true)
    assert.ok(emptyHost.querySelector('.activity-list-search') === null)

    // 2. Flat rendering when < 4 items even across 2 buckets
    const selected: Array<{ id: string; split?: boolean }> = []
    const flatSummary = makeSummary([
      makeItem({ id: 'conv:1', bucket: 'needs_attention', statusTone: 'failed', title: 'Broken build', openTabKey: 'c/1' }),
      makeItem({ id: 'conv:2', bucket: 'running', statusTone: 'working', title: 'Lint check' }),
    ])
    const flatHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList
          summary={flatSummary}
          onSelectItem={(item, opts) => selected.push({ id: item.id, split: opts?.split })}
          allowSplit
        />
      </HostStoreProviders>,
    )
    assert.equal(flatHost.querySelectorAll('.activity-list-group-header').length, 0)
    assert.ok(flatHost.textContent?.includes('Open') === true)
    assert.equal(flatHost.querySelectorAll('.activity-list-split-btn').length, 2)

    await actClick(flatHost.querySelector<HTMLButtonElement>('.activity-list-item')!)
    await actClick(flatHost.querySelector<HTMLButtonElement>('.activity-list-split-btn')!)
    assert.deepEqual(selected, [
      { id: 'conv:1', split: undefined },
      { id: 'conv:1', split: true },
    ])

    // 3. Adaptive grouping (>= 2 buckets & >= 4 items) + >= 8 search + Esc clear + keyboard roving
    const manyItems: GlobalActivityItem[] = [
      makeItem({ id: 'conv:1', bucket: 'needs_attention', statusTone: 'failed', title: 'Alpha Error' }),
      makeItem({ id: 'conv:2', bucket: 'needs_attention', statusTone: 'blocked', title: 'Beta Approval' }),
      makeItem({ id: 'conv:3', bucket: 'unread_done', statusTone: 'done', title: 'Gamma Done' }),
      makeItem({ id: 'conv:4', bucket: 'running', statusTone: 'working', title: 'Delta Run' }),
      makeItem({ id: 'conv:5', bucket: 'running', statusTone: 'working', title: 'Epsilon Run' }),
      makeItem({ id: 'conv:6', bucket: 'running', statusTone: 'working', title: 'Zeta Run' }),
      makeItem({ id: 'conv:7', bucket: 'running', statusTone: 'working', title: 'Eta Run' }),
      makeItem({ id: 'conv:8', bucket: 'running', statusTone: 'working', title: 'Theta Run' }),
    ]
    const groupedSelected: Array<{ id: string; split?: boolean }> = []
    const groupedHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList
          summary={makeSummary(manyItems)}
          onSelectItem={(item, opts) => groupedSelected.push({ id: item.id, split: opts?.split })}
          allowSplit
        />
      </HostStoreProviders>,
    )
    assert.equal(groupedHost.querySelectorAll('.activity-list-group-header').length, 3)
    const searchInput = groupedHost.querySelector<HTMLInputElement>('.activity-list-search input')!
    assert.ok(searchInput !== null)

    await actType(searchInput, 'Alpha')
    assert.equal(groupedHost.querySelectorAll('.activity-list-row').length, 1)

    // Enter from search input opens the first matching activity item
    await actKey(searchInput, 'Enter')
    assert.deepEqual(groupedSelected, [{ id: 'conv:1', split: undefined }])

    await actType(searchInput, 'no-such-match-xyz')
    assert.ok(groupedHost.textContent?.includes('No matching activity') === true)

    await actKey(searchInput, 'Escape')
    assert.equal(searchInput.value, '')
    assert.equal(groupedHost.querySelectorAll('.activity-list-row').length, 8)

    // Search <-> List bidirectional arrow handoff + roving keyboard
    searchInput.focus()
    await actKey(searchInput, 'ArrowDown')
    const rowBtns = [...groupedHost.querySelectorAll<HTMLButtonElement>('.activity-list-item')]
    assert.ok(document.activeElement === rowBtns[0])
    await actKey(rowBtns[0]!, 'ArrowUp')
    assert.ok(document.activeElement === searchInput)
    await actKey(searchInput, 'ArrowUp')
    assert.ok(document.activeElement === rowBtns[rowBtns.length - 1])

    rowBtns[0]!.focus()
    await actKey(rowBtns[0]!, 'ArrowDown')
    assert.ok(document.activeElement === rowBtns[1])
    await actKey(rowBtns[1]!, 'ArrowRight')
    assert.ok((document.activeElement as HTMLElement | null)?.classList.contains('activity-list-split-btn') === true)
    await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
    assert.ok(document.activeElement === rowBtns[1])
  })

  test('GlobalActivityPopover & WorkspaceTabBar render icon + corner status light, manage keyboard focus, support focus-mode anchor, and deep-link plugin runs', async () => {
    setViewport(1280, false)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
      pluginDocs: {
        'builtin:workflow/runs-signal': { activityItems: [] },
      },
    })
    activeStore = store

    // Calm state inside WorkspaceTabBar
    const host = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <WorkspaceTabBar />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-activity-trigger"]')!
    assert.ok(trigger !== null)
    assert.ok(trigger.classList.contains('is-quiet'))
    assert.equal(trigger.getAttribute('data-activity-count'), '0')
    assert.equal(trigger.textContent?.trim(), '')
    assert.ok(trigger.querySelector('.workspace-activity-status') === null)

    // Inject active plugin run + blocked conversation -> stays icon-only with corner StatusLight (no text or count)
    const internalStore = store as unknown as {
      getState(): { live: Record<string, unknown>; nav: { primaryTarget: unknown } }
      commit(p: Record<string, unknown>): void
    }
    await act(async () => {
      const prevLive = internalStore.getState().live
      internalStore.commit({
        live: {
          ...prevLive,
          conversations: [
            makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
            makeConversation(2, { title: 'Need review', status: 'blocked', pendingAskCount: 1, updatedAt: 200 }),
          ],
          pluginDocs: {
            'builtin:workflow/runs-signal': {
              activityItems: [
                { id: 'run-9', title: 'Deploy prod', statusTone: 'working', statusLabel: 'Running' },
              ],
            },
          },
        },
      })
    })
    const activeTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-activity-trigger"]')!
    assert.ok(activeTrigger.classList.contains('is-active'))
    assert.equal(activeTrigger.getAttribute('data-activity-count'), '2')
    assert.equal(activeTrigger.getAttribute('data-status-tone'), 'blocked')
    assert.equal(activeTrigger.textContent?.trim(), '')
    assert.ok(activeTrigger.querySelector('.workspace-activity-status') !== null)
    assert.ok(activeTrigger.querySelector('.workspace-activity-label') === null)
    assert.ok(activeTrigger.querySelector('.workspace-activity-count') === null)

    // Test inline popover toggle via `helmx:shortcut` (`toggle-activity`):
    // opening moves focus directly to the first activity item (NOT header Overview button),
    // ArrowDown navigates rows immediately, and second toggle restores prior focus.
    const popHost = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <input data-testid="prior-composer" />
          <GlobalActivityPopover inline />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const priorInput = popHost.querySelector<HTMLInputElement>('[data-testid="prior-composer"]')!
    priorInput.focus()
    assert.ok(popHost.querySelector('[data-testid="global-activity-popover"]') === null)
    let claimed = false
    await act(async () => {
      const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel: 'primary' }
      const ev = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail, cancelable: true })
      window.dispatchEvent(ev)
      claimed = ev.defaultPrevented
    })
    await flushMacrotask(0)
    assert.equal(claimed, true)

    const popover = popHost.querySelector<HTMLElement>('[data-testid="global-activity-popover"]')!
    assert.ok(popover !== null)
    assert.ok(popover.textContent?.includes('Global activity') === true)
    assert.ok(popover.textContent?.includes('Overview') === true)
    const popItems = [...popover.querySelectorAll<HTMLButtonElement>('.activity-list-item')]
    assert.equal(popItems.length, 2)
    assert.ok(document.activeElement === popItems[0], 'opening popover focuses first activity item, not Overview')
    await actKey(popItems[0]!, 'ArrowDown')
    assert.ok(document.activeElement === popItems[1], 'ArrowDown immediately advances to second activity item')

    // Second toggle closes popover and restores focus to prior input
    await act(async () => {
      const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel: 'primary' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail, cancelable: true }))
    })
    await flushMacrotask(0)
    assert.ok(popHost.querySelector('[data-testid="global-activity-popover"]') === null)
    assert.ok(document.activeElement === priorInput, 'dismissing popover restores prior focus')

    // Re-open and click plugin run to verify deep-linking
    await act(async () => {
      const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel: 'primary', source: 'palette' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
    })
    await flushMacrotask(0)

    const reopenedPopover = popHost.querySelector<HTMLElement>('[data-testid="global-activity-popover"]')!
    const wfRowBtn = reopenedPopover.querySelector<HTMLButtonElement>(
      '[data-activity-id="plugin:builtin:workflow/library:run-9"] .activity-list-item',
    )!
    assert.ok(wfRowBtn !== null)
    await actClick(wfRowBtn)
    await flushMacrotask(0)

    assert.ok(popHost.querySelector('[data-testid="global-activity-popover"]') === null)
    assert.deepEqual(internalStore.getState().nav.primaryTarget, {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { tab: 'runs', run: 'run-9' },
    })

    // Focus mode hides WorkspaceTabBar chrome but keeps floating anchor alive for toggle-activity
    const focusHost = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <WorkspaceTabBar />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await act(async () => {
      store.actions.setFocusMode(true)
    })
    assert.ok(focusHost.querySelector('.workspace-tab-bar') === null)
    assert.ok(focusHost.querySelector('.workspace-activity-floating-anchor') !== null)
    let focusModeClaimed = false
    await act(async () => {
      const ev = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', {
        detail: { action: 'toggle-activity', panel: 'primary' },
        cancelable: true,
      })
      window.dispatchEvent(ev)
      focusModeClaimed = ev.defaultPrevented
    })
    await flushMacrotask(0)
    assert.equal(focusModeClaimed, true)
    assert.ok(document.querySelector('[data-testid="global-activity-popover"]') !== null)
    await act(async () => {
      store.actions.setFocusMode(false)
    })
  })

  test('MobileWorkspaceTabControls switches Tabs / Activity modes, auto-opens Activity on 0 tabs + activity, and MobileBottomNav combines unviewed dot', async () => {
    setViewport(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Chat 1', status: 'idle', updatedAt: 100 }),
        makeConversation(2, { title: 'Blocked job', status: 'blocked', pendingAskCount: 1, updatedAt: 200 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'r1', title: 'CI Build', statusTone: 'working' }],
        },
      },
    })
    activeStore = store

    function MobileHarness(): React.ReactElement {
      const [open, setOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open={open} onOpenChange={setOpen}>
              <ScreenFrame title="Mobile"><div>content</div></ScreenFrame>
            </MobileWorkspaceTabControls>
            <MobileBottomNav tabSwitcherOpen={open} onOpenTabSwitcher={() => setOpen(true)} />
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    const host = await mount(<MobileHarness />)

    // Strictly 5 destinations on MobileBottomNav; Tabs shows open count 1 + unviewed blocked dot
    const navButtons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')]
    assert.deepEqual(
      navButtons.map((b) => b.getAttribute('data-testid')),
      ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'],
    )
    const tabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.equal(tabsBtn.getAttribute('data-tab-count'), '1')
    assert.equal(tabsBtn.getAttribute('data-status-tone'), 'blocked')

    // Open switcher -> defaults to 'tabs' mode, `+ New topic` carries `.pane-action-label`
    await actClick(tabsBtn)
    await flushMacrotask(0)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null)
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic .pane-action-label') !== null)
    assert.ok(switcher.querySelector('[data-testid="global-activity-list"]') === null)

    // Switch to Activity segment -> customBody mounts GlobalActivityList (no split buttons, no New topic button)
    const modeBtns = [...switcher.querySelectorAll<HTMLButtonElement>('.helmx-tab-switcher-modes button')]
    assert.equal(modeBtns.length, 2)
    await actClick(modeBtns[1]!)
    await flushMacrotask(0)
    assert.ok(switcher.querySelector('[data-testid="global-activity-list"]') !== null)
    assert.equal(switcher.querySelectorAll('.activity-list-split-btn').length, 0)
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic') === null)

    // Close -> resets to tabs; clearing all tabs + reopening auto-selects Activity mode because activityCount > 0
    await actKey(switcher, 'Escape')
    await flushMacrotask(0)
    await act(async () => {
      ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({
        workspaceTabs: createEmptyWorkspaceTabsState(),
      })
    })
    await actClick(tabsBtn)
    await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher [data-testid="global-activity-list"]') !== null)

    // Close again, restore 1 tab, and trigger `toggle-activity` shortcut -> opens directly on Activity mode
    await actKey(host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!, 'Escape')
    await flushMacrotask(0)
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await act(async () => {
      const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel: 'primary', source: 'palette' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
    })
    await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher [data-testid="global-activity-list"]') !== null)
  })

  test('shellOmniboxModule emits unopened plugin activity items and builtin:open-activity command with live badge', () => {
    const t = createWebTranslator('en')
    const summary = buildGlobalActivitySummary({
      conversations: [],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      screens: [
        {
          pluginId: 'builtin:workflow',
          spec: WORKFLOW_UI[0]!.spec as never,
        },
      ],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'run-7', title: 'Release pipeline', statusTone: 'failed', subtitle: 'Exit 1' }],
        },
      },
      locale: 'en',
      t,
    })

    const ctx = {
      activeTarget: { kind: 'overview' },
      activePanel: 'primary',
      activeSurface: { kind: 'overview' },
      activeConversation: undefined,
      workbenchOpen: false,
      rightOpen: false,
      sidebarCollapsed: false,
      themePreference: 'system',
      localePref: 'en',
      quietNotifyEnabled: false,
      conversations: [],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      templates: [],
      providers: [],
      credentials: [],
      models: [],
      skills: [],
      nodes: [],
      plugins: [],
      enabledPluginIds: new Set<string>(),
      actions: [],
      pluginConfigCatalog: [],
      groupedUi: { screens: [], sidebarItems: [], workbenchPanels: [], commands: [], composerCompleters: [], toolViews: [], timelineRenderers: [], markdownCodeBlocks: [], settingsPanels: [], slotComponents: [] },
      scopedPluginCommands: [],
      globalActivity: summary,
      locale: 'en',
      t,
      setWorkbenchOpen: () => {},
      closeRightStage: () => {},
      onInvokePluginCommand: () => {},
      openTargetRaw: () => {},
      openShortcuts: () => {},
      toggleTheme: () => {},
      setLocale: () => {},
      setQuietNotify: async () => {},
    } as unknown as OmniboxDomainBuildContext

    const pageItems = shellOmniboxModule.buildPageItems!(ctx)
    assert.equal(pageItems.length, 1)
    assert.equal(pageItems[0]!.id, 'activity:plugin:builtin:workflow/library:run-7')

    const commands = shellOmniboxModule.buildCommandItems!(ctx)
    const openActivityCmd = commands.find((cmd) => cmd.id === 'builtin:open-activity')!
    assert.ok(openActivityCmd !== undefined)
    assert.deepEqual(openActivityCmd.statusBadge, { label: '1', tone: 'warn' })

    const events: HelmxShortcutDetail[] = []
    const listener = (ev: Event) => events.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    window.addEventListener('helmx:shortcut', listener)
    try {
      assert.equal(openActivityCmd.intent.type, 'run')
      if (openActivityCmd.intent.type === 'run') {
        assert.equal(openActivityCmd.intent.skipCloseAutoFocus, true)
        openActivityCmd.intent.run()
      }
      assert.equal(events.length, 1)
      assert.equal(events[0]!.action, 'toggle-activity')
    } finally {
      window.removeEventListener('helmx:shortcut', listener)
    }
  })
})
