import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import type { ConversationSummary, PluginUiContribution } from '@helmx/protocol/browser'
import { loadWorkspaceScene, resolveBootSceneFromUrl, resolveHomeLandingFromScene } from '../src/lib/workspace-scene-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { createMemoryUiStateStorage, makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { actClick, actKey, actType, flushMicrotasks, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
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
  { pluginId: 'builtin:terminal', surface: 'screen', spec: { id: 'workspace', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal' } },
  { pluginId: 'builtin:terminal', surface: 'sidebar.item', spec: { id: 'terminal-workspace', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal', target: 'screen:builtin:terminal/workspace', order: 10, quickEntry: true } },
  { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'triggers', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock' } },
  { pluginId: 'builtin:triggers', surface: 'sidebar.item', spec: { id: 'triggers-manager', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock', target: 'screen:builtin:triggers/triggers', order: 20 } },
]

let mounted: MountedDomRoot | null = null
let activeStore: HelmxExternalStore | null = null

afterEach(() => {
  mounted?.unmount(); mounted = null
  activeStore?.dispose(); activeStore = null
  document.body.innerHTML = ''
})

const makeStore = (overrides: TestStoreOverrides = {}) => {
  const s = makeTestStore({ conversations: SAMPLE_CONVERSATIONS, uiContributions: SAMPLE_UI, primaryTarget: { kind: 'conversation', conversationId: 1 }, ...overrides })
  activeStore = s
  return s
}

const makeUiState = () => new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: createMemoryUiStateStorage(), autoBindUnload: false })

const resolveHomeFrom = (snapshot: NonNullable<ReturnType<typeof loadWorkspaceScene>>, store: HelmxExternalStore) =>
  resolveHomeLandingFromScene(
    snapshot,
    { conversations: SAMPLE_CONVERSATIONS, conversationsLoaded: true, background: new Map(), plugins: [], pluginsLoaded: false, groupedUi: store.getGroupedUi(), profiles: [], profilesReady: true, locale: 'en', t: (k) => k },
    { conversations: SAMPLE_CONVERSATIONS, profiles: [], plugins: [], assetsLoaded: true, grouped: store.getGroupedUi() },
    { inlineDesktop: true },
  )

async function openSplitMenuAndPick(triggerBtn: HTMLElement, label: string): Promise<void> {
  await act(async () => { triggerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
  const item = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) => el.textContent?.includes(label))!
  assert.ok(item !== undefined, `SplitOpenMenu lists ${label}`)
  await actClick(item)
}

test('rightLocked keeps right stage across primary switches, auto-collapses on duplicate primary & restores, persists in WorkspaceScene, and moves tabs to right', () => {
  const uiState = makeUiState()
  const store = makeStore({ uiState })

  store.actions.openTarget(TERMINAL_TARGET, { split: true })
  assert.ok(store.getRightOpen() && !store.getNavSlice().rightLocked)
  store.actions.setRightLocked(true)
  store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.ok(store.getRightOpen() && store.getNavSlice().rightLocked)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  store.actions.openTarget(TERMINAL_TARGET)
  assert.ok(!store.getRightOpen() && store.getNavSlice().rightLocked && store.getRightStage().tabs.length === 1)
  store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  assert.ok(store.getRightOpen())
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  const snapshot = loadWorkspaceScene(uiState)!
  assert.ok(snapshot?.lockedRight !== undefined)
  const boot = resolveBootSceneFromUrl(parseLocationHash('#/c/2?right=views%2Fbuiltin%3Aterminal%2Fworkspace'), snapshot, { inlineDesktop: true })
  assert.ok(boot.rightLocked && boot.rightStage.tabs.length === 1)
  const home = resolveHomeFrom(snapshot, store)
  assert.ok(home !== null && home.rightLocked && home.rightStage.tabs.length === 1)
  store.actions.closeRightStage()
  assert.equal(store.getNavSlice().rightLocked, false)
  store.dispose()

  const s2 = makeStore()
  s2.actions.openTarget(TERMINAL_TARGET)
  assert.equal(s2.getWorkspaceTabs().strip.tabs.length, 2)
  s2.actions.moveWorkspaceTabToRightStage()
  assert.deepEqual(s2.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(s2.getRightTarget(), TERMINAL_TARGET)
  assert.ok(s2.getRightOpen() && s2.getWorkspaceTabs().strip.tabs.length === 1 && s2.getWorkspaceTabs().recentlyClosed.length === 0)

  s2.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  s2.actions.moveWorkspaceTabToRightStage('c/1')
  assert.deepEqual(s2.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(s2.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.ok(!s2.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'c/1') && s2.getWorkspaceTabs().recentlyClosed.length === 0)
  s2.actions.moveWorkspaceTabToRightStage()
  assert.deepEqual(s2.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
})

test('Sidebar outer split entries: Activity Rail Shift+Click & Mod+Enter, rail-btn-split, pinned Views, and Settings split buttons', async () => {
  const store = makeStore({ locale: 'zh-CN' })
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Sidebar)))
  const { container } = mounted

  const termRailBtn = container.querySelector<HTMLButtonElement>('.activity-rail-quick .rail-quick-btn[aria-label="终端"]')!
  await act(async () => { termRailBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })) })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)
  assert.equal(termRailBtn.classList.contains('rail-btn-split'), true)

  await act(async () => { store.actions.closeRightStage() })
  await actKey(termRailBtn, 'Enter', { ctrlKey: true })
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  await act(async () => { store.actions.closeRightStage(); store.actions.openTarget(TRIGGERS_TARGET) })
  await flushMicrotasks()
  await actClick(container.querySelector<HTMLButtonElement>('[data-testid="sidebar-pinned-views-section"] .sidebar-split-btn')!)
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  await act(async () => { store.actions.closeRightStage(); store.actions.openTarget({ kind: 'profiles' }) })
  await flushMicrotasks()
  const settingsSplitBtns = container.querySelectorAll<HTMLButtonElement>('.settings-nav .sidebar-split-btn')
  assert.equal(settingsSplitBtns.length, 5)
  await actClick(settingsSplitBtns[1]!)
  assert.deepEqual(store.getRightTarget(), { kind: 'models' })
})

test('WorkspaceTabBar SplitOpenMenu, RightStageShell Lock, Mod+J split-mode Omnibox, ssp.* preservation, and cold-boot duplicate lock', async () => {
  const store = makeStore({ locale: 'en', primaryTarget: TRIGGERS_TARGET })
  function ShortcutHarness(): React.JSX.Element {
    useGlobalShortcuts(store)
    return e(React.Fragment, null,
      e(WorkspaceTabBar),
      e(RightStageShell, { inline: true, activeConversationId: undefined, renderTargetPane: () => e('div', { 'data-testid': 'mock-right-pane' }, 'split') }))
  }
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ShortcutHarness)))
  const { container } = mounted

  await openSplitMenuAndPick(container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-picker-btn"]')!, 'Terminals')
  assert.ok(store.getRightOpen())
  assert.deepEqual(store.getRightTarget(), TERMINAL_TARGET)

  const lockBtn = container.querySelector<HTMLButtonElement>('.right-stage-lock-btn')!
  assert.equal(lockBtn.getAttribute('aria-pressed'), 'false')
  await actClick(lockBtn)
  assert.ok(store.getNavSlice().rightLocked && lockBtn.getAttribute('aria-pressed') === 'true')

  await act(async () => { store.actions.collapseRightStage() })
  await actClick(container.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-split-expand-btn"]')!)
  assert.equal(store.getRightOpen(), true)

  await act(async () => { store.actions.closeRightStage() })
  await actKey(window, 'j', { ctrlKey: true })
  assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', splitMode: true })

  await mounted.rerender(e(HostStoreProviders, { value: store }, e(OmniboxModal, { onClose: () => store.actions.setActiveModal(null), splitMode: true })))
  await waitForCondition(() => document.querySelector('[data-testid="omnibox-split-mode-badge"]') !== null)
  const searchInput = document.querySelector<HTMLInputElement>('.palette-modal input')!
  searchInput.focus()
  await actType(searchInput, 'Alpha Task')
  await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('.omnibox-row')].some((r) => r.textContent?.includes('Alpha Task')))
  await actKey(searchInput, 'Enter')
  assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getPrimaryTarget(), TRIGGERS_TARGET)
  mounted.unmount(); store.dispose()

  const uiState = makeUiState()
  const s2 = makeStore({ locale: 'en', uiState })
  s2.actions.openTarget({ ...TERMINAL_TARGET, params: { id: 'term-2' } }, { split: true })
  s2.actions.openRightConversation(2)
  assert.deepEqual(s2.getRightTarget(), { kind: 'conversation', conversationId: 2 })

  mounted = await mountDomRoot(e(HostStoreProviders, { value: s2 }, e(RightStageShell, { inline: true, activeConversationId: 1, renderTargetPane: () => e('div', null, 'split') })))
  await openSplitMenuAndPick(mounted.container.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!, 'Terminals')
  assert.deepEqual(s2.getRightTarget(), { ...TERMINAL_TARGET, params: { id: 'term-2' } })

  await actClick(mounted.container.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!)
  await waitForCondition(() => document.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
  await actClick(document.querySelector<HTMLElement>('[data-section-item-key="view:builtin:triggers/triggers"] .helmx-tab-switcher-item')!)
  assert.deepEqual(s2.getRightTarget(), TRIGGERS_TARGET)

  await act(async () => {
    s2.actions.closeRightStage()
    s2.actions.openTarget(TERMINAL_TARGET, { split: true })
    s2.actions.setRightLocked(true)
    s2.actions.openTarget(TERMINAL_TARGET)
  })
  assert.ok(!s2.getRightOpen() && s2.getNavSlice().rightLocked)
  const snap = loadWorkspaceScene(uiState)!
  const homeOnDup = resolveHomeFrom(snap, s2)
  assert.ok(homeOnDup !== null && homeOnDup.rightLocked && homeOnDup.rightCollapsed && homeOnDup.rightStage.tabs.length === 1)

  await act(async () => {
    s2.actions.openTarget({ kind: 'overview' }, { split: true })
    s2.actions.collapseRightStage()
    s2.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  })
  assert.equal(s2.getRightOpen(), false)
})
