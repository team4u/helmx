import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import { actClick, ensureHappyDom, flushMacrotask, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makeTestStore, type TestStoreOverrides } from './helpers/fixtures.js'
import {
  buildWorkspaceTabGroups, buildWorkspaceTabMruKeys, createEmptyWorkspaceTabsState,
  resolveBackgroundTabsStatusLight, resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog, type WorkspaceTabsControllerState,
} from '../src/shell/workspace-tabs-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'

ensureHappyDom()
const { ScreenFrame, TooltipProvider } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { ConversationPaneActions } = await import('../src/conversation/conversation-pane/ConversationPaneActions.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth
let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined

function setViewportWidth(width: number, coarse = width <= 860): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.matchMedia = ((query: string) => {
    let matches = false
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxMatch !== null) matches = width <= Number(maxMatch[1])
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minMatch !== null) matches = width >= Number(minMatch[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return { matches, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  if (mounted) mounted.unmount()
  mounted = await mountDomRoot(element)
  return mounted.container
}

const mountMobileScreen = (store: HelmxExternalStore, title: string, children?: React.ReactNode) => mount(
  <HostStoreProviders value={store}><TooltipProvider>
    <MobileWorkspaceTabControls inlineDialog>{children ?? <ScreenFrame title={title}><div>Body</div></ScreenFrame>}</MobileWorkspaceTabControls>
  </TooltipProvider></HostStoreProviders>,
)

const clickAndFlush = async (el: HTMLElement) => { await actClick(el); await flushMacrotask(0) }
const openPointerMenu = async (trigger: HTMLElement) => {
  await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await flushMacrotask(0)
}
const dispatchWinEvent = async (type: 'popstate' | 'hashchange') => {
  await act(async () => { window.dispatchEvent(new Event(type)) })
  await flushMacrotask(0)
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]
const NOTES_PLUGIN = [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never]
const NOTES_MULTI_DOC_UI: PluginUiContribution[] = [{
  pluginId: 'builtin:notes', surface: 'screen',
  spec: {
    id: 'library', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'book-open',
    workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
    client: { module: 'client.tsx', export: 'NotesScreen' },
  },
}]
const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Topic ${id}`, createdAt: id * 1000, updatedAt: id * 1000, ...overrides })

const makeMobileStore = (overrides: TestStoreOverrides) => {
  const s = makeTestStore({ localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, profiles: DEFAULT_PROFILES, ...overrides })
  activeStore = s
  return s
}

const noteTarget = (path?: string) => ({
  kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library',
  ...(path ? { params: { vault: 'default', path } } : {}),
})

describe('mobile-workspace-tabs', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })

  afterEach(async () => {
    if (mounted) { await mounted.unmount(); mounted = undefined }
    activeStore?.dispose()
    activeStore = undefined
    document.body.innerHTML = ''
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  })

  test('pure helpers: background status priority, MRU ordering with active first, and subtitle derivation', () => {
    assert.deepEqual(resolveBackgroundTabsStatusLight([
      { key: 'c/1', label: 'Active Err', statusTone: 'failed', statusLabel: 'Error' },
      { key: 'c/2', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
      { key: 'c/3', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
      { key: 'c/4', label: 'Bg Blocked', statusTone: 'blocked', statusLabel: 'Blocked' },
    ], 'c/1'), { statusTone: 'blocked', statusLabel: 'Blocked' })
    assert.deepEqual(resolveBackgroundTabsStatusLight([
      { key: 'c/2', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
      { key: 'c/3', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
      { key: 'c/4', label: 'Bg Background', statusTone: 'background', statusLabel: 'Idle · background task' },
    ], 'c/1'), { statusTone: 'done', statusLabel: 'Done' })
    assert.deepEqual(resolveBackgroundTabsStatusLight([
      { key: 'c/2', label: 'Bg Background', statusTone: 'background' },
      { key: 'c/3', label: 'Bg Working', statusTone: 'working' },
    ], 'c/1'), { statusTone: 'working' })
    assert.deepEqual(resolveBackgroundTabsStatusLight([
      { key: 'c/2', label: 'Bg Blocked', statusTone: 'blocked' },
      { key: 'c/3', label: 'Bg Failed', statusTone: 'failed' },
    ], 'c/1'), { statusTone: 'failed' })
    assert.equal(resolveBackgroundTabsStatusLight([{ key: 'c/1', label: 'Active Working', statusTone: 'working' }], 'c/1'), null)

    assert.deepEqual(buildWorkspaceTabMruKeys({
      tabs: [{ key: 'c/1', label: '1' }, { key: 'c/2', label: '2' }, { key: 'c/3', label: '3' }],
      activeKey: 'c/2', mru: ['c/3', 'c/2', 'c/1'],
    }), ['c/2', 'c/3', 'c/1'])

    const catalog: WorkspaceTabsCatalog = {
      conversations: [makeConv(1, { profileId: 'coder' })], conversationsLoaded: true,
      plugins: [{ id: 'builtin:notes', enabled: true, status: 'active' }], pluginsLoaded: true,
      groupedUi: groupUiContributions(NOTES_MULTI_DOC_UI), profiles: DEFAULT_PROFILES,
      locale: 'en', t: createWebTranslator('en'),
    }
    const groups = buildWorkspaceTabGroups([
      { key: 'settings:models', label: 'Models' }, { key: 'overview', label: 'Overview' },
      { key: 'screen:builtin:notes/library?path=b.md&vault=default', label: 'b.md' }, { key: 'c/2', label: 'Chat 2' },
      { key: 'screen:builtin:notes/library?path=a.md&vault=default', label: 'a.md' }, { key: 'c/1', label: 'Chat 1' },
    ], catalog)
    assert.deepEqual(groups.map((g) => ({ id: g.id, itemKeys: g.itemKeys })), [
      { id: 'conversations', itemKeys: ['c/2', 'c/1'] },
      { id: 'screen:builtin:notes/library', itemKeys: ['screen:builtin:notes/library?path=b.md&vault=default', 'screen:builtin:notes/library?path=a.md&vault=default'] },
      { id: 'views', itemKeys: ['overview'] },
      { id: 'settings', itemKeys: ['settings:models'] },
    ])
    assert.equal(resolveWorkspaceTabSubtitle('c/1', catalog), 'Coder')
    assert.equal(resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=inbox%2Fwelcome.md&vault=default', catalog), 'Notes · inbox')
    assert.equal(resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=root.md&vault=default', catalog), 'Notes')
    assert.equal(resolveWorkspaceTabSubtitle('settings:profiles', catalog), undefined)
  })

  test('mobile viewport (<= 860px) opens tabs as pinned by default so Conversations & Notes accumulate cleanly in [N]', () => {
    setViewportWidth(390)
    const store = makeMobileStore({ conversations: [makeConv(1), makeConv(2)], plugins: NOTES_PLUGIN, uiContributions: NOTES_MULTI_DOC_UI })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget(noteTarget('inbox/a.md'))
    store.actions.openTarget(noteTarget('inbox/b.md'))
    const tabs = store.getWorkspaceTabs().strip.tabs
    assert.deepEqual(tabs.map((t) => t.key), [
      'c/1', 'c/2',
      'screen:builtin:notes/library?path=inbox%2Fa.md&vault=default',
      'screen:builtin:notes/library?path=inbox%2Fb.md&vault=default',
    ])
    assert.ok(tabs.every((t) => t.preview !== true))
  })

  test('[N] button renders in primary ScreenFrame & AgentStandbyPane on mobile, surfaces background status, and opens stable-order TabSwitcherDialog (>= 6 search without autoFocus)', async () => {
    setViewportWidth(390, true)
    const conversations = [1, 2, 3, 4, 5, 6].map((id) =>
      makeConv(id, { title: `Chat ${id}`, status: id === 2 ? 'blocked' : id === 3 ? 'working' : 'idle', pendingAskCount: id === 2 ? 1 : 0 }))
    const store = makeMobileStore({ conversations, plugins: NOTES_PLUGIN, uiContributions: NOTES_MULTI_DOC_UI })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.activateWorkspaceTab('c/1')

    let host = await mountMobileScreen(store, 'Primary Center')
    const countBtn = host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.ok(countBtn !== null && countBtn.getAttribute('data-count') === '3')
    assert.equal(countBtn.querySelector('.helmx-tab-count-status')?.getAttribute('data-tone'), 'blocked')

    await clickAndFlush(countBtn)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null && switcher.querySelector('.helmx-tab-switcher-search') === null && switcher.querySelector('.helmx-tab-switcher-leading [data-testid="workspace-activity-trigger"]') !== null)
    const getRowKeys = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')].map((el) => el.getAttribute('data-tab-key'))
    assert.deepEqual(getRowKeys(switcher), ['c/1', 'c/2', 'c/3'])

    await clickAndFlush(switcher.querySelector<HTMLButtonElement>('[data-tab-key="c/3"] .helmx-tab-switcher-item')!)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === 'c/3' && host.querySelector('.mobile-workspace-tab-switcher') === null)

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!)
    const reopened = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.deepEqual(getRowKeys(reopened), ['c/1', 'c/2', 'c/3'])
    assert.equal(reopened.querySelector('.helmx-tab-switcher-row[data-active="true"]')?.getAttribute('data-tab-key'), 'c/3')
    await dispatchWinEvent('popstate')

    await act(async () => {
      for (const id of [4, 5, 6]) store.actions.openTarget({ kind: 'conversation', conversationId: id })
    })
    const countBtn6 = host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.equal(countBtn6.getAttribute('data-count'), '6')
    await clickAndFlush(countBtn6)
    const searchInput = host.querySelector<HTMLInputElement>('.mobile-workspace-tab-switcher .helmx-tab-switcher-search input')
    assert.ok(searchInput !== null && document.activeElement !== searchInput)

    host = await mountMobileScreen(store, '', <>
      <div data-pane="primary"><AgentStandbyPane profileId="assistant" /></div>
      <div data-pane="split"><AgentStandbyPane profileId="assistant" isSplit /></div>
    </>)
    assert.ok(host.querySelector('[data-pane="primary"] .pane-topbar .pane-actions .helmx-tab-count-btn') !== null)
    assert.ok(host.querySelector('[data-pane="split"] .helmx-tab-count-btn') === null)

    setViewportWidth(1280, false)
    host = await mountMobileScreen(store, 'Desktop Center')
    assert.ok(host.querySelector('.helmx-tab-count-btn') === null)
  })

  test('ConversationPaneActions renders [N] on primary mobile, keeps the workbench toggle as the only top bar entry, and leads the more menu with New topic', async () => {
    setViewportWidth(390, true)
    const conv = makeConv(1, { title: 'Mobile Chat' })
    const store = makeMobileStore({ conversations: [conv] })
    let workbenchCount = 0
    let newTopicCount = 0

    function ActionsHost(): React.JSX.Element {
      const [moreOpen, setMoreOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}><TooltipProvider><MobileWorkspaceTabControls inlineDialog>
          <div className="pane-topbar conversation-topbar">
            <ConversationPaneActions
              conversation={conv} isCompacting={false} compactPending={false} actionPending={null}
              archived={false} canManageArchive showOutline={false} timelineHasItems={false}
              outline={{ open: false, onOpenChange: () => {}, nodes: [], activeNodeKey: undefined, hasEarlierHistory: false, loadingEarlierHistory: false, loadEarlierHistory: () => {}, onSelectTarget: () => {}, scrollRequest: null, onActiveAnchorChange: () => {}, close: () => {} }}
              workbench={{ tabs: [], active: false }}
              moreOpen={moreOpen} onMoreOpenChange={setMoreOpen}
              runAction={async () => {}} onToggleArchive={() => {}} onRename={() => {}}
              onNewThread={() => { newTopicCount += 1 }} onOpenWorkbench={() => { workbenchCount += 1 }} onRequestReset={() => {}} onRequestDelete={() => {}}
            />
          </div>
        </MobileWorkspaceTabControls></TooltipProvider></HostStoreProviders>
      )
    }

    const host = await mount(<ActionsHost />)
    // New topic is a menu entry, not a second top bar button next to the bottom-nav entry; the workbench
    // toggle stays reachable even with no panel and no artifact (it is the mobile entry to the right stage).
    assert.ok(host.querySelector('.pane-actions .conv-new-topic-btn') === null && host.querySelector('.pane-actions button[aria-label="New topic"]') === null)
    assert.ok(host.querySelector('.pane-actions .helmx-tab-count-btn') !== null)
    const workbenchBtn = host.querySelector<HTMLButtonElement>('.pane-actions button[aria-label="Workbench"]')!
    assert.ok(workbenchBtn !== null && workbenchBtn.getAttribute('data-badge-tone') === null && workbenchBtn.querySelector('.badge') === null)
    await actClick(workbenchBtn)
    assert.equal(workbenchCount, 1)

    await openPointerMenu(host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!)
    const menuItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    // "New topic (/new)" leads the menu and commits through the same handler as `/new`; outline stays out
    // of the menu when there is nothing to outline.
    assert.equal(menuItems[0]?.textContent, 'New topic (/new)')
    assert.equal(menuItems.some((el) => el.classList.contains('conv-more-outline-item')), false)
    assert.ok(menuItems.some((el) => (el.textContent ?? '').includes('Rename')) && menuItems.some((el) => (el.textContent ?? '').includes('Compact')))
    await clickAndFlush(menuItems[0]!)
    assert.equal(newTopicCount, 1)
  })

  test('TabSwitcherDialog auto-dismisses when closing a dirty background tab is vetoed by close guard', async () => {
    setViewportWidth(390, true)
    const store = makeMobileStore({
      primaryTarget: noteTarget('dirty.md'), conversations: [makeConv(1, { title: 'Clean Chat' })],
      plugins: NOTES_PLUGIN, uiContributions: NOTES_MULTI_DOC_UI,
    })
    const dirtyKey = 'screen:builtin:notes/library?path=dirty.md&vault=default'
    store.setWorkspaceTabDynamicMeta(dirtyKey, { title: 'Unsaved Note', dirty: true })
    store.registerWorkspaceTabCloseGuard(dirtyKey, async () => false)
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')

    const host = await mountMobileScreen(store, 'Clean Chat')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const closeDirtyBtn = host.querySelector<HTMLButtonElement>(`[data-tab-key="${dirtyKey}"] .helmx-tab-switcher-close`)!
    await act(async () => { closeDirtyBtn.click(); await flushMacrotask(0) })
    await flushMacrotask(0)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === dirtyKey && host.querySelector('.mobile-workspace-tab-switcher') === null)
  })

  test('Mobile [N] TabSwitcherDialog auto-closes on browser back (popstate / hashchange)', async () => {
    setViewportWidth(390, true)
    const store = makeMobileStore({ conversations: [makeConv(1, { title: 'Chat 1' }), makeConv(2, { title: 'Chat 2' })] })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    const host = await mountMobileScreen(store, 'Primary Center')
    const countBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    for (const evType of ['popstate', 'hashchange'] as const) {
      await clickAndFlush(countBtn)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') !== null && countBtn.getAttribute('aria-pressed') === 'true')
      await dispatchWinEvent(evType)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null && countBtn.getAttribute('aria-pressed') === 'false')
    }
  })

  test('Mobile slot deduplication & adaptive grouped [N] switcher: base dir turns into child doc, settings replace in-place, canonical stable group headers, directory shortcut, and guarded group close', async () => {
    setViewportWidth(390, true)
    const store = makeMobileStore({
      conversations: [makeConv(1, { title: 'Chat Alpha' }), makeConv(2, { title: 'Chat Beta' })],
      plugins: NOTES_PLUGIN, uiContributions: NOTES_MULTI_DOC_UI,
    })

    for (const kind of ['models', 'plugins', 'skills'] as const) store.actions.openTarget({ kind })
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1', 'settings:skills'])

    store.actions.openTarget(noteTarget())
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1', 'settings:skills', 'screen:builtin:notes/library'])
    store.actions.openTarget(noteTarget('docs/arch.md'))
    const archKey = 'screen:builtin:notes/library?path=docs%2Farch.md&vault=default'
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1', 'settings:skills', archKey])

    store.actions.openTarget(noteTarget('docs/plan.md'))
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.activateWorkspaceTab('settings:skills')

    const host = await mountMobileScreen(store, 'Skills')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)

    assert.deepEqual([...host.querySelectorAll<HTMLElement>('.helmx-tab-switcher-group')].map((el) => el.getAttribute('data-group-id')),
      ['conversations', 'screen:builtin:notes/library', 'settings'])
    assert.deepEqual([...host.querySelectorAll<HTMLElement>('[data-group-id="conversations"] .helmx-tab-switcher-row')].map((el) => el.getAttribute('data-tab-key')), ['c/1', 'c/2'])
    assert.equal(host.querySelector(`[data-tab-key="${archKey}"] .helmx-tab-switcher-subtitle`)?.textContent, 'docs')
    assert.ok(host.querySelector('[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)
    const notesGroupSel = '[data-group-id="screen:builtin:notes/library"]'
    assert.ok(host.querySelector(`${notesGroupSel} .helmx-tab-switcher-group-dir-btn`) !== null)

    store.setWorkspaceTabDynamicMeta(archKey, { title: 'arch.md', dirty: true })
    store.registerWorkspaceTabCloseGuard(archKey, async () => false)
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`${notesGroupSel} .helmx-tab-switcher-group-close`)!.click()
      await flushMacrotask(0)
    })
    await flushMacrotask(0)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === archKey && host.querySelector('.mobile-workspace-tab-switcher') === null &&
      !store.getWorkspaceTabs().strip.tabs.some((tab) => tab.key.includes('plan.md')))

    store.actions.openTarget(noteTarget('docs/plan.md'))
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    await clickAndFlush(host.querySelector<HTMLButtonElement>(`${notesGroupSel} .helmx-tab-switcher-group-dir-btn`)!)
    assert.deepEqual(store.getLocationState().primaryTarget, noteTarget())
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
  })

  test('Mobile TabSwitcherDialog folds reopen/close-others/close-all into header `...` menu, hides redundant Close all on single tab, and renders no footer', async () => {
    setViewportWidth(360, true)
    const store = makeMobileStore({ conversations: [1, 2, 3].map((id) => makeConv(id, { title: `Chat ${id}` })) })
    const host = await mountMobileScreen(store, 'Primary')

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const sw1 = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.equal(sw1.querySelector('.helmx-tab-switcher-count')?.textContent?.trim(), '1')
    assert.ok(sw1.querySelector('.helmx-tab-switcher-footer') === null && sw1.querySelector('.helmx-tab-switcher-more-btn') === null)

    await dispatchWinEvent('popstate')
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.closeWorkspaceTab('c/3')
    })

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const sw2 = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(sw2.querySelector('.helmx-tab-switcher-count')?.textContent?.trim() === '2' && sw2.querySelector('.helmx-tab-switcher-footer') === null)

    const moreBtn = sw2.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    assert.equal(moreBtn.getAttribute('aria-label'), 'Tab actions')
    await openPointerMenu(moreBtn)
    const menuItems = [...sw2.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')]
    assert.deepEqual(menuItems.map((el) => el.textContent?.trim()), ['Move to right panel', 'Reopen closed tab', 'Close others', 'Close all'])
    assert.ok(menuItems.every((el) => !el.classList.contains('helmx-dropdown-item-danger')))

    await clickAndFlush(menuItems[1]!)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === 'c/3' && host.querySelector('.mobile-workspace-tab-switcher') === null)

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    await openPointerMenu(host.querySelector<HTMLButtonElement>('.mobile-workspace-tab-switcher .helmx-tab-switcher-more-btn')!)
    await clickAndFlush([...host.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')].find((el) => el.textContent?.trim() === 'Close others')!)
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/3'])
  })

  test('supports controlled open/onOpenChange and portalContainer for host gesture integration', async () => {
    setViewportWidth(390, true)
    const store = makeMobileStore({ conversations: [makeConv(1), makeConv(2)] })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    const portalShell = Object.assign(document.createElement('div'), { className: 'controlled-portal-shell' })
    document.body.appendChild(portalShell)
    const transitions: boolean[] = []
    const Controlled = ({ open }: { open: boolean }) => (
      <HostStoreProviders value={store}><TooltipProvider delayDuration={0}>
        <MobileWorkspaceTabControls open={open} onOpenChange={(next) => transitions.push(next)} portalContainer={portalShell}>
          <ScreenFrame title="Controlled Host"><div>body</div></ScreenFrame>
        </MobileWorkspaceTabControls>
      </TooltipProvider></HostStoreProviders>
    )
    try {
      const host = await mount(<Controlled open={false} />)
      assert.ok(portalShell.querySelector('.mobile-workspace-tab-switcher') === null)
      await actClick(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
      assert.deepEqual(transitions, [true])
      await mount(<Controlled open={true} />)
      await flushMacrotask(0)
      assert.ok(portalShell.querySelector('.mobile-workspace-tab-switcher') !== null)
    } finally { portalShell.remove() }
  })

  test('hideTopbarTabCount suppresses topbar [N] while keeping TabSwitcherDialog openable at 0 tabs', async () => {
    setViewportWidth(390, true)
    const store = makeMobileStore({ conversations: [makeConv(1, { title: 'Chat 1' })] })
    ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({ workspaceTabs: createEmptyWorkspaceTabsState() })
    const host = await mount(
      <HostStoreProviders value={store}><TooltipProvider>
        <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open>
          <ScreenFrame title="Empty Tabs Host"><div>body</div></ScreenFrame>
        </MobileWorkspaceTabControls>
      </TooltipProvider></HostStoreProviders>,
    )
    assert.ok(host.querySelector('.helmx-tab-count-btn') === null)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null && switcher.querySelector('.helmx-tab-switcher-count')?.textContent?.trim() === '0')
    assert.ok(switcher.textContent?.includes('No open tabs') === true && switcher.querySelector('.helmx-tab-switcher-leading [data-testid="workspace-activity-trigger"]') !== null)
  })
})
