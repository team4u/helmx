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
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import type { ConversationSummary, PluginUiContribution } from '@helmx/protocol/browser'
import {
  loadWorkspaceScene,
  resolveBootSceneFromUrl,
  resolveHomeLandingFromScene,
} from '../src/lib/workspace-scene-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'
import {
  actClick,
  actKey,
  actType,
  flushMicrotasks,
  mountDomRoot,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { useGlobalShortcuts } = await import('../src/lib/use-global-shortcuts.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const TERMINAL_TARGET = { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' } as const
const TRIGGERS_TARGET = { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' } as const

const SAMPLE_CONVERSATIONS: ConversationSummary[] = [
  makeConversation(1, { title: 'Alpha Task', profileId: 'coder', cwd: '/repo' }),
  makeConversation(2, { title: 'Beta Task', profileId: 'coder', cwd: '/repo' }),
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

let mounted: MountedDomRoot | null = null
let activeStore: HelmxExternalStore | null = null

afterEach(() => {
  mounted?.unmount()
  mounted = null
  activeStore?.dispose()
  activeStore = null
  document.body.innerHTML = ''
})

function resolveHomeFrom(snapshot: NonNullable<ReturnType<typeof loadWorkspaceScene>>, store: HelmxExternalStore) {
  return resolveHomeLandingFromScene(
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
}

async function openSplitMenuAndPick(triggerBtn: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    triggerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
  const item = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) =>
    el.textContent?.includes(label),
  )
  assert.ok(item !== undefined, `SplitOpenMenu lists ${label}`)
  await actClick(item)
}

test('rightLocked keeps right stage across primary switches, auto-collapses on duplicate primary & restores, and persists lockedRight in WorkspaceScene', () => {
  const uiState = new UiStateStore({
    sessionStorage: createMemoryUiStateStorage(),
    localStorage: createMemoryUiStateStorage(),
    autoBindUnload: false,
  })
  const store = makeTestStore({
    uiState,
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  store.actions.openTarget(TERMINAL_TARGET, { split: true })
  assert.equal(store.getRightOpen(), true)
  assert.equal(store.getNavSlice().rightLocked, false)

  store.actions.setRightLocked(true)
  assert.equal(store.getNavSlice().rightLocked, true)

  store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.equal(store.getRightOpen(), true)
  assert.equal(store.getNavSlice().rightLocked, true)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  // Duplicate primary auto-collapses without destroying locked frame
  store.actions.openTarget(TERMINAL_TARGET)
  assert.equal(store.getRightOpen(), false)
  assert.equal(store.getNavSlice().rightLocked, true)
  assert.equal(store.getRightStage().tabs.length, 1)

  // Leaving duplicate primary restores locked right stage
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  assert.equal(store.getRightOpen(), true)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  const snapshot = loadWorkspaceScene(uiState)
  assert.ok(snapshot?.lockedRight !== undefined)
  const boot = resolveBootSceneFromUrl(
    parseLocationHash('#/c/2?right=views%2Fbuiltin%3Aterminal%2Fworkspace'),
    snapshot,
    { inlineDesktop: true },
  )
  assert.equal(boot.rightLocked, true)
  assert.equal(boot.rightStage.tabs.length, 1)

  const home = resolveHomeFrom(snapshot, store)
  assert.ok(home !== null && home.rightLocked === true && home.rightStage.tabs.length === 1)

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

  store.actions.openTarget(TERMINAL_TARGET)
  assert.deepEqual(store.getPrimaryTarget(), TERMINAL_TARGET)
  assert.equal(store.getWorkspaceTabs().strip.tabs.length, 2)

  store.actions.moveWorkspaceTabToRightStage()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.equal(store.getRightOpen(), true)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)
  assert.equal(store.getWorkspaceTabs().strip.tabs.length, 1)
  assert.equal(store.getWorkspaceTabs().recentlyClosed.length, 0)

  store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  store.actions.moveWorkspaceTabToRightStage('c/1')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.equal(store.getWorkspaceTabs().strip.tabs.some((tab) => tab.key === 'c/1'), false)
  assert.equal(store.getWorkspaceTabs().recentlyClosed.length, 0)

  // Sole remaining tab cannot be moved out of primary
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
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Sidebar)))
  const { container } = mounted

  const termRailBtn = container.querySelector<HTMLButtonElement>(
    '.activity-rail-quick .rail-quick-btn[aria-label="终端"]')!
  await act(async () => {
    termRailBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
  })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)
  assert.equal(termRailBtn.classList.contains('rail-btn-split'), true)

  await act(async () => {
    store.actions.closeRightStage()
  })
  await actKey(termRailBtn, 'Enter', { ctrlKey: true })
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget(TRIGGERS_TARGET)
  })
  await flushMicrotasks()
  await actClick(
    container.querySelector<HTMLButtonElement>('[data-testid="sidebar-pinned-views-section"] .sidebar-split-btn')!)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget({ kind: 'profiles' })
  })
  await flushMicrotasks()
  const settingsSplitBtns = container.querySelectorAll<HTMLButtonElement>('.settings-nav .sidebar-split-btn')
  assert.equal(settingsSplitBtns.length, 5)
  await actClick(settingsSplitBtns[1]!)
  assert.deepEqual(store.getRightTarget(), { kind: 'models' })
})

test('WorkspaceTabBar SplitOpenMenu (empty -> open Terminal in split; collapsed -> expand), RightStageShell Lock button, Mod+J on non-conversation screen, and split-mode Omnibox', async () => {
  const store = makeTestStore({
    locale: 'en',
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: TRIGGERS_TARGET,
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

  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ShortcutHarness)))
  const { container } = mounted

  await openSplitMenuAndPick(
    container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-picker-btn"]')!, 'Terminals')
  assert.equal(store.getRightOpen(), true)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  const lockBtn = container.querySelector<HTMLButtonElement>('.right-stage-lock-btn')!
  assert.equal(lockBtn.getAttribute('aria-pressed'), 'false')
  await actClick(lockBtn)
  assert.equal(store.getNavSlice().rightLocked, true)
  assert.equal(lockBtn.getAttribute('aria-pressed'), 'true')

  await act(async () => {
    store.actions.collapseRightStage()
  })
  await actClick(container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-expand-btn"]')!)
  assert.equal(store.getRightOpen(), true)

  await act(async () => {
    store.actions.closeRightStage()
  })
  await actKey(window, 'j', { ctrlKey: true })
  assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', splitMode: true })

  await mounted.rerender(
    e(HostStoreProviders, { value: store },
      e(OmniboxModal, { onClose: () => store.actions.setActiveModal(null), splitMode: true })),
  )
  await waitForCondition(() => document.querySelector('[data-testid="omnibox-split-mode-badge"]') !== null)
  const searchInput = document.querySelector<HTMLInputElement>('.palette-modal input')!
  searchInput.focus()
  await actType(searchInput, 'Alpha Task')
  await waitForCondition(() =>
    [...document.querySelectorAll<HTMLElement>('.omnibox-row')].some((r) => r.textContent?.includes('Alpha Task')),
  )
  await actKey(searchInput, 'Enter')
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getPrimaryTarget(), TRIGGERS_TARGET)
})

test('review regressions: SplitOpenMenu preserves right ssp.* params, lockedRight survives duplicate cold-boot & manual collapse override, and RightStage compact switcher lists unopened views', async () => {
  const uiState = new UiStateStore({
    sessionStorage: createMemoryUiStateStorage(),
    localStorage: createMemoryUiStateStorage(),
    autoBindUnload: false,
  })
  const store = makeTestStore({
    locale: 'en',
    uiState,
    conversations: SAMPLE_CONVERSATIONS,
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  activeStore = store

  store.actions.openTarget({ ...TERMINAL_TARGET, params: { id: 'term-2' } }, { split: true })
  store.actions.openRightConversation(2)
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 2 })

  mounted = await mountDomRoot(
    e(
      HostStoreProviders,
      { value: store },
      e(RightStageShell, { inline: true, activeConversationId: 1, renderTargetPane: () => e('div', null, 'split') }),
    ),
  )
  const { container } = mounted

  await openSplitMenuAndPick(container.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!, 'Terminals')
  assert.deepEqual(store.getRightTarget(), { ...TERMINAL_TARGET, params: { id: 'term-2' } })

  await actClick(container.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!)
  await waitForCondition(() => document.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
  const triggersRow = document.querySelector<HTMLElement>('[data-section-item-key="view:builtin:triggers/triggers"]')!
  assert.ok(triggersRow !== null)
  await actClick(triggersRow.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item')!)
  assert.deepEqual(store.getRightTarget(), TRIGGERS_TARGET)

  await act(async () => {
    store.actions.closeRightStage()
    store.actions.openTarget(TERMINAL_TARGET, { split: true })
    store.actions.setRightLocked(true)
    store.actions.openTarget(TERMINAL_TARGET)
  })
  assert.equal(store.getRightOpen(), false)
  assert.equal(store.getNavSlice().rightLocked, true)

  const snapshot = loadWorkspaceScene(uiState)
  assert.ok(snapshot?.lockedRight !== undefined)
  const homeOnDup = resolveHomeFrom(snapshot, store)
  assert.ok(homeOnDup !== null && homeOnDup.rightLocked && homeOnDup.rightCollapsed &&
    homeOnDup.rightStage.tabs.length === 1)

  await act(async () => {
    store.actions.openTarget({ kind: 'overview' }, { split: true })
    store.actions.collapseRightStage()
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  })
  assert.equal(store.getRightOpen(), false)
})
