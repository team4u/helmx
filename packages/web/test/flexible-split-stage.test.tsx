/**
 * Flexible split-stage entry points, tab-to-split transfer, and stage lock tests:
 * - `rightLocked` persistence in `WorkspaceScene`, stability across primary switches,
 *   temporary auto-collapse on exact duplicate primary & auto-restore on leaving, and
 *   auto-unlock when the right stage empties;
 * - `moveWorkspaceTabToRightStage` for both active tabs (MRU fallback on primary) and
 *   background tabs, respecting dirty close guards;
 * - Outer sidebar split entries: Activity Rail `Shift+Click` / `Mod+Enter` + `.rail-btn-split`,
 *   `ViewNavGroup` pinned views section split button, and `SettingsNavGroup` split button;
 * - Unified `SplitOpenMenu` in `<WorkspaceTabBar trailing>` (empty -> picker, collapsed -> expand)
 *   and `<RightStageTabBar>` (plus `LockRightStageButton`);
 * - Global `Mod+J` on non-conversation screens opens split-mode Omnibox (`splitMode: true`),
 *   and plain `Enter` in split-mode Omnibox opens the selected target in the right stage.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { UiStateStore } from '@helmx/ui'
import type { ConversationSummary, PluginUiContribution } from '@helmx/protocol/browser'
import {
  loadWorkspaceScene,
  resolveBootSceneFromUrl,
  resolveHomeLandingFromScene,
} from '../src/lib/workspace-scene-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'
import { flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
;(globalThis as Record<string, unknown>).React = React
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { useGlobalShortcuts } = await import('../src/lib/use-global-shortcuts.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

const SAMPLE_CONVERSATIONS: ConversationSummary[] = [
  {
    id: 1,
    title: 'Alpha Task',
    profileId: 'coder',
    ownedBy: 'human',
    state: 'idle',
    cwd: '/repo',
    tags: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:01:00Z',
    entryCount: 2,
  } as unknown as ConversationSummary,
  {
    id: 2,
    title: 'Beta Task',
    profileId: 'coder',
    ownedBy: 'human',
    state: 'idle',
    cwd: '/repo',
    tags: [],
    createdAt: '2026-01-01T00:02:00Z',
    updatedAt: '2026-01-01T00:03:00Z',
    entryCount: 2,
  } as unknown as ConversationSummary,
]

const SAMPLE_UI: PluginUiContribution[] = [
  {
    pluginId: 'builtin:terminal',
    surface: 'screen',
    spec: { id: 'workspace', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal' },
  },
  {
    pluginId: 'builtin:terminal',
    surface: 'sidebar.item',
    spec: {
      id: 'terminal-workspace',
      label: { en: 'Terminals', 'zh-CN': '终端' },
      icon: 'terminal',
      target: 'screen:builtin:terminal/workspace',
      order: 10,
      quickEntry: true,
    },
  },
  {
    pluginId: 'builtin:triggers',
    surface: 'screen',
    spec: { id: 'triggers', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock' },
  },
  {
    pluginId: 'builtin:triggers',
    surface: 'sidebar.item',
    spec: {
      id: 'triggers-manager',
      label: { en: 'Triggers', 'zh-CN': '触发器' },
      icon: 'clock',
      target: 'screen:builtin:triggers/triggers',
      order: 20,
    },
  },
]

let root: ReturnType<typeof createRoot> | null = null
let activeStore: HelmxExternalStore | null = null

afterEach(async () => {
  if (root !== null) {
    await act(async () => {
      root?.unmount()
    })
    root = null
  }
  activeStore?.dispose()
  activeStore = null
  document.body.innerHTML = ''
})

test('rightLocked keeps right stage across primary switches, auto-collapses on duplicate primary & restores, and persists lockedRight in WorkspaceScene', () => {
  const sessionStorage = createMemoryUiStateStorage()
  const localStorage = createMemoryUiStateStorage()
  const uiState = new UiStateStore({ sessionStorage, localStorage, autoBindUnload: false })

  const store = makeTestStore({
    uiState,
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  // Open Terminal in right stage while on Conversation #1, then lock the right stage
  store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' }, { split: true })
  assert.equal(store.getRightOpen(), true)
  assert.equal(store.getNavSlice().rightLocked, false)

  store.actions.setRightLocked(true)
  assert.equal(store.getNavSlice().rightLocked, true)

  // Switch primary to Conversation #2: locked Terminal stays open & visible!
  store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.equal(store.getRightOpen(), true)
  assert.equal(store.getNavSlice().rightLocked, true)
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })

  // Switch primary to Terminal itself (duplicate of locked right stage): auto-collapses without destroying locked frame
  store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  assert.equal(store.getRightOpen(), false, 'duplicate primary auto-collapses locked right stage')
  assert.equal(store.getNavSlice().rightLocked, true, 'lock remains enabled while auto-collapsed')
  assert.equal(store.getRightStage().tabs.length, 1, 'locked frame is preserved non-destructively')

  // Leave Terminal back to Conversation #1: locked Terminal auto-restores!
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  assert.equal(store.getRightOpen(), true, 'leaving duplicate primary restores locked right stage')
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })

  // Persisted WorkspaceScene carries lockedRight and hydrates cleanly on reload / home landing
  const snapshot = loadWorkspaceScene(uiState)
  assert.ok(snapshot !== undefined)
  assert.ok(snapshot.lockedRight !== undefined, 'lockedRight is serialized in WorkspaceSceneSnapshot')
  const boot = resolveBootSceneFromUrl(
    parseLocationHash('#/c/2?right=views%2Fbuiltin%3Aterminal%2Fworkspace'),
    snapshot,
    { inlineDesktop: true },
  )
  assert.equal(boot.rightLocked, true)
  assert.equal(boot.rightStage.tabs.length, 1)

  const home = resolveHomeLandingFromScene(
    snapshot,
    {
      conversations: SAMPLE_CONVERSATIONS,
      conversationsLoaded: true,
      background: new Map(),
      plugins: [],
      pluginsLoaded: false,
      groupedUi: store.getGroupedUi(),
      profiles: [],
      profilesReady: true,
      locale: 'en',
      t: (k) => k,
    },
    {
      conversations: SAMPLE_CONVERSATIONS,
      profiles: [],
      plugins: [],
      assetsLoaded: true,
      grouped: store.getGroupedUi(),
    },
    { inlineDesktop: true },
  )
  assert.ok(home !== null)
  assert.equal(home.rightLocked, true)
  assert.equal(home.rightStage.tabs.length, 1)

  // Closing the right stage automatically clears rightLocked
  store.actions.closeRightStage()
  assert.equal(store.getNavSlice().rightLocked, false)
})

test('moveWorkspaceTabToRightStage moves active tab to right with MRU primary fallback, moves background tab cleanly, and honors close guards', () => {
  const store = makeTestStore({
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  // Open Terminal as second primary tab (Conv #1 is now MRU #2)
  store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  assert.equal(store.getWorkspaceTabs().strip.tabs.length, 2)

  // Move active Terminal tab to right split -> Conv #1 restores on left, Terminal opens on right!
  store.actions.moveWorkspaceTabToRightStage()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.equal(store.getRightOpen(), true)
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  assert.equal(store.getWorkspaceTabs().strip.tabs.length, 1)
  assert.equal(
    store.getWorkspaceTabs().recentlyClosed.length,
    0,
    'moving active tab to right split must NOT pollute recentlyClosed',
  )

  // Open Conv #2 as primary, then move background Conv #1 into right stage while staying on Conv #2
  store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  store.actions.moveWorkspaceTabToRightStage('c/1')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.equal(
    store.getWorkspaceTabs().strip.tabs.some((tab) => tab.key === 'c/1'),
    false,
    'moved background tab is detached from primary strip',
  )
  assert.equal(
    store.getWorkspaceTabs().recentlyClosed.length,
    0,
    'moving background tab to right split must NOT pollute recentlyClosed',
  )

  // Sole remaining tab cannot be moved out of primary (would leave primary empty)
  assert.equal(store.getWorkspaceTabs().strip.tabs.length, 1)
  store.actions.moveWorkspaceTabToRightStage()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
})

test('Sidebar outer split entries: Activity Rail Shift+Click & Mod+Enter, rail-btn-split indicator, pinned Views section, and Settings hover split button', async () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(e(HostStoreProviders, { value: store }, e(Sidebar)))
  })

  // 1. Activity Rail quickEntry Terminal: Shift+Click opens in right split without switching primary
  const termRailBtn = container.querySelector<HTMLButtonElement>('.activity-rail-quick .rail-quick-btn[aria-label="终端"]')!
  assert.ok(termRailBtn !== null)
  await act(async () => {
    termRailBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
  })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  assert.equal(termRailBtn.classList.contains('rail-btn-split'), true, 'split-open quickEntry shows .rail-btn-split')

  // 2. Activity Rail quickEntry Mod+Enter also opens in right split
  await act(async () => {
    store.actions.closeRightStage()
  })
  await act(async () => {
    termRailBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })

  // 3. ViewNavGroup renders pinned views section with split button
  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' })
  })
  await flushMicrotasks()
  const pinnedSplitBtn = container.querySelector<HTMLButtonElement>(
    '[data-testid="sidebar-pinned-views-section"] .sidebar-split-btn',
  )
  assert.ok(pinnedSplitBtn !== null, 'pinned views section exposes split button for Terminal')
  await act(async () => {
    pinnedSplitBtn.click()
  })
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })

  // 4. SettingsNavGroup exposes split button on every setting center row
  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget({ kind: 'profiles' })
  })
  await flushMicrotasks()
  const settingsSplitBtns = container.querySelectorAll<HTMLButtonElement>('.settings-nav .sidebar-split-btn')
  assert.equal(settingsSplitBtns.length, 5, 'all 5 settings centers expose hover split button')
  await act(async () => {
    settingsSplitBtns[1]!.click() // Models center
  })
  assert.deepEqual(store.getRightTarget(), { kind: 'models' })
})

test('WorkspaceTabBar SplitOpenMenu (empty -> open Terminal in split; collapsed -> expand), RightStageShell Lock button, Mod+J on non-conversation screen, and split-mode Omnibox', async () => {
  const store = makeTestStore({
    locale: 'en',
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' },
  })
  activeStore = store

  function ShortcutHarness(): React.JSX.Element {
    useGlobalShortcuts(store)
    return e(
      React.Fragment,
      null,
      e(WorkspaceTabBar),
      e(RightStageShell, {
        inline: true,
        activeConversationId: undefined,
        renderTargetPane: () => e('div', { 'data-testid': 'mock-right-pane' }, 'split'),
      }),
    )
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(e(HostStoreProviders, { value: store }, e(ShortcutHarness)))
  })

  // 1. Empty right stage on non-conversation screen: WorkspaceTabBar renders SplitOpenMenu trigger
  const barPickerBtn = container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-picker-btn"]')
  assert.ok(barPickerBtn !== null, 'WorkspaceTabBar renders split picker when right stage is empty')
  await act(async () => {
    barPickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
  const termMenuItem = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) =>
    el.textContent?.includes('Terminals'),
  )
  assert.ok(termMenuItem !== undefined, 'SplitOpenMenu lists pinned Terminal view')
  await act(async () => {
    termMenuItem.click()
  })
  assert.equal(store.getRightOpen(), true)
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })

  // 2. RightStageShell renders LockRightStageButton and toggles rightLocked
  const lockBtn = container.querySelector<HTMLButtonElement>('.right-stage-lock-btn')
  assert.ok(lockBtn !== null)
  assert.equal(lockBtn.getAttribute('aria-pressed'), 'false')
  await act(async () => {
    lockBtn.click()
  })
  assert.equal(store.getNavSlice().rightLocked, true)
  assert.equal(lockBtn.getAttribute('aria-pressed'), 'true')

  // 3. Collapse right stage -> WorkspaceTabBar renders expand button -> clicking expands right stage
  await act(async () => {
    store.actions.collapseRightStage()
  })
  const expandBtn = container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-expand-btn"]')
  assert.ok(expandBtn !== null, 'collapsed right stage shows expand trigger in WorkspaceTabBar')
  await act(async () => {
    expandBtn.click()
  })
  assert.equal(store.getRightOpen(), true)

  // 4. Close right stage -> Mod+J on non-conversation screen opens split-mode Omnibox
  await act(async () => {
    store.actions.closeRightStage()
  })
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', splitMode: true })

  // 5. OmniboxModal with splitMode=true shows badge and opens selected item in right split on plain Enter
  await act(async () => {
    root!.render(
      e(
        HostStoreProviders,
        { value: store },
        e(OmniboxModal, { onClose: () => store.actions.setActiveModal(null), splitMode: true }),
      ),
    )
  })
  await waitForCondition(() => document.querySelector('[data-testid="omnibox-split-mode-badge"]') !== null)
  const searchInput = document.querySelector<HTMLInputElement>('.palette-modal input')!
  assert.ok(searchInput !== null)
  await act(async () => {
    searchInput.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(searchInput, 'Alpha Task')
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await waitForCondition(() =>
    [...document.querySelectorAll<HTMLElement>('.omnibox-row')].some((row) =>
      row.textContent?.includes('Alpha Task'),
    ),
  )
  await act(async () => {
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' })
})

test('review regressions: SplitOpenMenu preserves right ssp.* params, lockedRight survives duplicate cold-boot & manual collapse override, and RightStage compact switcher lists unopened views', async () => {
  const sessionStorage = createMemoryUiStateStorage()
  const localStorage = createMemoryUiStateStorage()
  const uiState = new UiStateStore({ sessionStorage, localStorage, autoBindUnload: false })
  const store = makeTestStore({
    locale: 'en',
    uiState,
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  // 1. Open parameterized Terminal in right split, switch to Conv #2 in right split, then pick Terminals from SplitOpenMenu -> ssp.id=term-2 MUST be preserved!
  store.actions.openTarget(
    { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 'term-2' } },
    { split: true },
  )
  store.actions.openRightConversation(2)
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 2 })

  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(
      e(
        HostStoreProviders,
        { value: store },
        e(RightStageShell, {
          inline: true,
          activeConversationId: 1,
          renderTargetPane: () => e('div', null, 'split'),
        }),
      ),
    )
  })

  const pickerBtn = container.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
  assert.ok(pickerBtn !== null)
  await act(async () => {
    pickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
  const termItem = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) =>
    el.textContent?.includes('Terminals'),
  )!
  assert.ok(termItem !== undefined)
  await act(async () => {
    termItem.click()
  })
  assert.deepEqual(
    store.getRightTarget(),
    { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 'term-2' } },
    'selecting an already-open view in SplitOpenMenu must activate it without wiping ssp.* params',
  )

  // 2. RightStage compact switcher includes unopened Views section (Triggers)
  const compactTrigger = container.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!
  await act(async () => {
    compactTrigger.click()
  })
  await waitForCondition(() => document.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
  const triggersRow = document.querySelector<HTMLElement>('[data-section-item-key="view:builtin:triggers/triggers"]')
  assert.ok(triggersRow !== null, 'RightStage compact switcher lists unopened plugin views')
  await act(async () => {
    triggersRow.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item')!.click()
  })
  assert.deepEqual(store.getRightTarget(), { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' })

  // 3. rightLocked duplicate cold-boot preservation & manual collapse override
  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' }, { split: true })
    store.actions.setRightLocked(true)
    // Switch primary to duplicate Terminal -> auto-collapses without destroying locked stage
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
  })
  assert.equal(store.getRightOpen(), false)
  assert.equal(store.getNavSlice().rightLocked, true)

  // Cold-boot home landing while landing on duplicate Terminal must preserve lockedRight collapsed (not wipe it!)
  const snapshot = loadWorkspaceScene(uiState)
  assert.ok(snapshot?.lockedRight !== undefined)
  const homeOnDup = resolveHomeLandingFromScene(
    snapshot,
    {
      conversations: SAMPLE_CONVERSATIONS,
      conversationsLoaded: true,
      background: new Map(),
      plugins: [],
      pluginsLoaded: false,
      groupedUi: store.getGroupedUi(),
      profiles: [],
      profilesReady: true,
      locale: 'en',
      t: (k) => k,
    },
    {
      conversations: SAMPLE_CONVERSATIONS,
      profiles: [],
      plugins: [],
      assetsLoaded: true,
      grouped: store.getGroupedUi(),
    },
    { inlineDesktop: true },
  )
  assert.ok(homeOnDup !== null)
  assert.equal(homeOnDup.rightLocked, true, 'cold boot on duplicate primary must preserve rightLocked')
  assert.equal(homeOnDup.rightCollapsed, true, 'cold boot on duplicate primary stays collapsed without duplicate render')
  assert.equal(homeOnDup.rightStage.tabs.length, 1, 'cold boot on duplicate primary preserves locked frame')

  // Manual expand + manual collapse on duplicate primary overrides lockedAutoCollapsed so leaving stays collapsed
  await act(async () => {
    store.actions.openTarget({ kind: 'overview' }, { split: true })
    store.actions.collapseRightStage()
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  })
  assert.equal(store.getRightOpen(), false, 'manual collapse must not be overridden when leaving duplicate primary')
})
