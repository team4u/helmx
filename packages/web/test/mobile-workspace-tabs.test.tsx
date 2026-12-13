/**
 * Mobile workspace tab controls (`MobileWorkspaceTabControls`), `[N]` `<TabCountButton>`,
 * stable-order `<TabSwitcherDialog>`, mobile preview-tab protection (`<= 860px`), and mobile
 * conversation topbar decluttering (`<= 680px`) tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildWorkspaceTabGroups,
  buildWorkspaceTabMruKeys,
  resolveBackgroundTabsStatusLight,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from '../src/shell/workspace-tabs-model.js'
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
  if (mounted) mounted.unmount()
  mounted = await mountDomRoot(element)
  return mounted.container
}

function mountMobileScreen(store: HelmxExternalStore, title: string, children?: React.ReactNode): Promise<HTMLElement> {
  return mount(
    <HostStoreProviders value={store}>
      <TooltipProvider>
        <MobileWorkspaceTabControls inlineDialog>
          {children ?? (
            <ScreenFrame title={title}>
              <div>Body</div>
            </ScreenFrame>
          )}
        </MobileWorkspaceTabControls>
      </TooltipProvider>
    </HostStoreProviders>,
  )
}

async function clickAndFlush(el: HTMLElement): Promise<void> {
  await actClick(el)
  await flushMacrotask(0)
}

async function openPointerMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await flushMacrotask(0)
}

async function dispatchWinEvent(type: 'popstate' | 'hashchange'): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event(type))
  })
  await flushMacrotask(0)
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '',
    allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]

const NOTES_PLUGIN = [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true,
  status: 'active' } as never]
const NOTES_MULTI_DOC_UI: PluginUiContribution[] = [
  {
    pluginId: 'builtin:notes',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Notes', 'zh-CN': '笔记' },
      icon: 'book-open',
      workspaceTabs: {
        keyParams: ['vault', 'path'],
        requiredKeyParams: ['path'],
        itemIcon: 'file-text',
        titleParam: 'path',
      },
      client: { module: 'client.tsx', export: 'NotesScreen' },
    },
  },
]

const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Topic ${id}`, createdAt: id * 1000, updatedAt: id * 1000, ...overrides })

describe('mobile-workspace-tabs', () => {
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

  test('pure helpers: background status priority, MRU ordering with active first, and subtitle derivation', () => {
    assert.deepEqual(
      resolveBackgroundTabsStatusLight(
        [
          { key: 'c/1', label: 'Active Err', statusTone: 'failed', statusLabel: 'Error' },
          { key: 'c/2', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
          { key: 'c/3', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
          { key: 'c/4', label: 'Bg Blocked', statusTone: 'blocked', statusLabel: 'Blocked' },
        ],
        'c/1',
      ),
      { statusTone: 'blocked', statusLabel: 'Blocked' },
    )
    assert.deepEqual(
      resolveBackgroundTabsStatusLight(
        [
          { key: 'c/2', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
          { key: 'c/3', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
          { key: 'c/4', label: 'Bg Background', statusTone: 'background', statusLabel: 'Idle · background task' },
        ],
        'c/1',
      ),
      { statusTone: 'done', statusLabel: 'Done' },
    )
    assert.deepEqual(
      resolveBackgroundTabsStatusLight(
        [{ key: 'c/2', label: 'Bg Background', statusTone: 'background' },
          { key: 'c/3', label: 'Bg Working', statusTone: 'working' }],
        'c/1',
      ),
      { statusTone: 'working' },
    )
    assert.deepEqual(
      resolveBackgroundTabsStatusLight(
        [{ key: 'c/2', label: 'Bg Blocked', statusTone: 'blocked' },
          { key: 'c/3', label: 'Bg Failed', statusTone: 'failed' }],
        'c/1',
      ),
      { statusTone: 'failed' },
    )
    assert.equal(resolveBackgroundTabsStatusLight([{ key: 'c/1', label: 'Active Working', statusTone: 'working' }],
      'c/1'), null)

    assert.deepEqual(
      buildWorkspaceTabMruKeys({
        tabs: [{ key: 'c/1', label: '1' }, { key: 'c/2', label: '2' }, { key: 'c/3', label: '3' }],
        activeKey: 'c/2',
        mru: ['c/3', 'c/2', 'c/1'],
      }),
      ['c/2', 'c/3', 'c/1'],
    )

    const catalog: WorkspaceTabsCatalog = {
      conversations: [makeConv(1, { profileId: 'coder' })],
      conversationsLoaded: true,
      plugins: [{ id: 'builtin:notes', enabled: true, status: 'active' }],
      pluginsLoaded: true,
      groupedUi: groupUiContributions(NOTES_MULTI_DOC_UI),
      profiles: DEFAULT_PROFILES,
      locale: 'en',
      t: createWebTranslator('en'),
    }

    const groups = buildWorkspaceTabGroups(
      [
        { key: 'settings:models', label: 'Models' },
        { key: 'overview', label: 'Overview' },
        { key: 'screen:builtin:notes/library?path=b.md&vault=default', label: 'b.md' },
        { key: 'c/2', label: 'Chat 2' },
        { key: 'screen:builtin:notes/library?path=a.md&vault=default', label: 'a.md' },
        { key: 'c/1', label: 'Chat 1' },
      ],
      catalog,
    )
    assert.deepEqual(
      groups.map((g) => ({ id: g.id, itemKeys: g.itemKeys })),
      [
        { id: 'conversations', itemKeys: ['c/2', 'c/1'] },
        {
          id: 'screen:builtin:notes/library',
          itemKeys: [
            'screen:builtin:notes/library?path=b.md&vault=default',
            'screen:builtin:notes/library?path=a.md&vault=default',
          ],
        },
        { id: 'views', itemKeys: ['overview'] },
        { id: 'settings', itemKeys: ['settings:models'] },
      ],
    )
    assert.equal(resolveWorkspaceTabSubtitle('c/1', catalog), 'Coder')
    assert.equal(resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=inbox%2Fwelcome.md&vault=default',
      catalog), 'Notes · inbox')
    assert.equal(resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=root.md&vault=default', catalog),
      'Notes')
    assert.equal(resolveWorkspaceTabSubtitle('settings:profiles', catalog), undefined)
  })

  test('mobile viewport (<= 860px) opens tabs as pinned by default so Conversations & Notes accumulate cleanly in [N]', () => {
    setViewportWidth(390)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      profiles: DEFAULT_PROFILES,
      plugins: NOTES_PLUGIN,
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'default', path: 'inbox/a.md' } })
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'default', path: 'inbox/b.md' } })

    const tabs = store.getWorkspaceTabs().strip.tabs
    assert.deepEqual(tabs.map((t) => t.key), [
      'c/1',
      'c/2',
      'screen:builtin:notes/library?path=inbox%2Fa.md&vault=default',
      'screen:builtin:notes/library?path=inbox%2Fb.md&vault=default',
    ])
    assert.ok(tabs.every((t) => t.preview !== true))
  })

  test('[N] button renders in primary ScreenFrame & AgentStandbyPane on mobile, surfaces background status, and opens stable-order TabSwitcherDialog (>= 6 search without autoFocus)', async () => {
    setViewportWidth(390, true)
    const conversations = [1, 2, 3, 4, 5, 6].map((id) =>
      makeConv(id, {
        title: `Chat ${id}`,
        status: id === 2 ? 'blocked' : id === 3 ? 'working' : 'idle',
        pendingAskCount: id === 2 ? 1 : 0,
      }),
    )
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations,
      profiles: DEFAULT_PROFILES,
      plugins: NOTES_PLUGIN,
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.activateWorkspaceTab('c/1')

    let host = await mountMobileScreen(store, 'Primary Center')
    const countBtn = host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.ok(countBtn !== null && countBtn.getAttribute('data-count') === '3')
    const statusDot = countBtn.querySelector<HTMLElement>('.helmx-tab-count-status')
    assert.ok(statusDot !== null && statusDot.getAttribute('data-tone') === 'blocked')

    // Click [N] (< 6 tabs -> no search box, stable order)
    await clickAndFlush(countBtn)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null && switcher.querySelector('.helmx-tab-switcher-search') === null)
    const getRowKeys = (root: HTMLElement) =>
      [...root.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')].map((el) => el.getAttribute('data-tab-key'))
    assert.deepEqual(getRowKeys(switcher), ['c/1', 'c/2', 'c/3'])
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic') !== null)

    // Activate c/3 -> switches active tab, closes dialog, and reopening keeps c/3 in place
    await clickAndFlush(switcher.querySelector<HTMLButtonElement>('[data-tab-key="c/3"] .helmx-tab-switcher-item')!)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!)
    const reopened = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.deepEqual(getRowKeys(reopened), ['c/1', 'c/2', 'c/3'])
    assert.equal(reopened.querySelector('.helmx-tab-switcher-row[data-active="true"]')?.getAttribute('data-tab-key'),
      'c/3')
    await dispatchWinEvent('popstate')

    // Reach 6 tabs -> search box appears WITHOUT mobile autoFocus
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 4 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 5 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 6 })
    })
    const countBtn6 = host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.equal(countBtn6.getAttribute('data-count'), '6')
    await clickAndFlush(countBtn6)
    const searchInput = host.querySelector<HTMLInputElement>(
      '.mobile-workspace-tab-switcher .helmx-tab-switcher-search input')
    assert.ok(searchInput !== null && document.activeElement !== searchInput)

    // AgentStandbyPane consumes [N] in primary mode and suppresses in split mode
    host = await mountMobileScreen(
      store,
      '',
      <>
        <div data-pane="primary"><AgentStandbyPane profileId="assistant" /></div>
        <div data-pane="split"><AgentStandbyPane profileId="assistant" isSplit /></div>
      </>,
    )
    assert.ok(host.querySelector('[data-pane="primary"] .pane-topbar .pane-actions .helmx-tab-count-btn') !== null)
    assert.ok(host.querySelector('[data-pane="split"] .helmx-tab-count-btn') === null)

    // Desktop viewport (> 860px): MobileWorkspaceTabControls does NOT inject [N]
    setViewportWidth(1280, false)
    host = await mountMobileScreen(store, 'Desktop Center')
    assert.ok(host.querySelector('.helmx-tab-count-btn') === null)
  })

  test('ConversationPaneActions renders [N] on primary mobile, keeps direct .conv-new-topic-btn, and omits New topic from ConversationMoreMenu', async () => {
    setViewportWidth(390, true)
    const conv = makeConv(1, { title: 'Mobile Chat' })
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store

    let newThreadCount = 0
    function ActionsHost(): React.JSX.Element {
      const [moreOpen, setMoreOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <MobileWorkspaceTabControls inlineDialog>
              <div className="pane-topbar conversation-topbar">
                <ConversationPaneActions
                  conversation={conv}
                  isCompacting={false}
                  compactPending={false}
                  actionPending={null}
                  canCreateThread
                  archived={false}
                  canManageArchive
                  outline={{
                    open: false,
                    onOpenChange: () => {},
                    badgeCount: 0,
                    nodes: [],
                    activeNodeKey: undefined,
                    hasEarlierHistory: false,
                    loadingEarlierHistory: false,
                    loadEarlierHistory: () => {},
                    onSelectTarget: () => {},
                    scrollRequest: null,
                    onActiveAnchorChange: () => {},
                    close: () => {},
                  }}
                  showOutline={false}
                  timelineHasItems={false}
                  workbench={{
                    tabs: [],
                    badge: { totalCount: 0, tone: 'neutral' },
                    hasPanel: false,
                    active: false,
                    hasAnyArtifacts: false,
                  }}
                  moreOpen={moreOpen}
                  onMoreOpenChange={setMoreOpen}
                  runAction={async () => {}}
                  onToggleArchive={() => {}}
                  onRename={() => {}}
                  onNewThread={() => { newThreadCount += 1 }}
                  onOpenWorkbench={() => {}}
                  onRequestReset={() => {}}
                  onRequestDelete={() => {}}
                />
              </div>
            </MobileWorkspaceTabControls>
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    const host = await mount(<ActionsHost />)
    const newTopicBtn = host.querySelector<HTMLButtonElement>('.pane-actions .conv-new-topic-btn')!
    assert.ok(newTopicBtn !== null)
    assert.ok(host.querySelector('.pane-actions .helmx-tab-count-btn') !== null)
    await actClick(newTopicBtn)
    assert.equal(newThreadCount, 1)

    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    assert.ok(moreBtn !== null)
    await openPointerMenu(moreBtn)

    const menuItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    assert.equal(menuItems.find((el) => el.classList.contains('conv-more-new-topic-item')), undefined)
    assert.equal(menuItems.some((el) => (el.textContent ?? '').includes('New topic')), false)
    assert.ok(menuItems.some((el) => (el.textContent ?? '').includes('Rename')))
    assert.ok(menuItems.some((el) => (el.textContent ?? '').includes('Compact')))
  })

  test('TabSwitcherDialog auto-dismisses when closing a dirty background tab is vetoed by close guard', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
        params: { vault: 'default', path: 'dirty.md' } },
      conversations: [makeConv(1, { title: 'Clean Chat' })],
      profiles: DEFAULT_PROFILES,
      plugins: NOTES_PLUGIN,
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    const dirtyKey = 'screen:builtin:notes/library?path=dirty.md&vault=default'
    store.setWorkspaceTabDynamicMeta(dirtyKey, { title: 'Unsaved Note', dirty: true })
    store.registerWorkspaceTabCloseGuard(dirtyKey, async () => false)
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')

    const host = await mountMobileScreen(store, 'Clean Chat')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') !== null)

    const closeDirtyBtn = host.querySelector<HTMLButtonElement>(
      `[data-tab-key="${dirtyKey}"] .helmx-tab-switcher-close`)!
    assert.ok(closeDirtyBtn !== null)
    await act(async () => {
      closeDirtyBtn.click()
      await flushMacrotask(0)
    })
    await flushMacrotask(0)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, dirtyKey)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
  })

  test('Mobile [N] TabSwitcherDialog auto-closes on browser back (popstate / hashchange)', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Chat 1' }), makeConv(2, { title: 'Chat 2' })],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })

    const host = await mountMobileScreen(store, 'Primary Center')
    const countBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    assert.ok(countBtn !== null)

    for (const evType of ['popstate', 'hashchange'] as const) {
      await clickAndFlush(countBtn)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') !== null)
      assert.equal(countBtn.getAttribute('aria-pressed'), 'true')
      await dispatchWinEvent(evType)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
      assert.equal(countBtn.getAttribute('aria-pressed'), 'false')
    }
  })

  test('Mobile slot deduplication & adaptive grouped [N] switcher: base dir turns into child doc, settings replace in-place, canonical stable group headers, directory shortcut, and guarded group close', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Chat Alpha' }), makeConv(2, { title: 'Chat Beta' })],
      plugins: NOTES_PLUGIN,
      uiContributions: NOTES_MULTI_DOC_UI,
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store

    // 1. Mobile settings navigation shares a single replaceable settings slot
    store.actions.openTarget({ kind: 'models' })
    store.actions.openTarget({ kind: 'plugins' })
    store.actions.openTarget({ kind: 'skills' })
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/1', 'settings:skills'])

    // 2. Opening Notes base directory then drilling into a note replaces the directory tab in-place
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key),
      ['c/1', 'settings:skills', 'screen:builtin:notes/library'])
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'default', path: 'docs/arch.md' } })
    const archKey = 'screen:builtin:notes/library?path=docs%2Farch.md&vault=default'
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/1', 'settings:skills', archKey])

    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'default', path: 'docs/plan.md' } })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.activateWorkspaceTab('settings:skills')

    const host = await mountMobileScreen(store, 'Skills')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)

    assert.deepEqual(
      [...host.querySelectorAll<HTMLElement>(
        '.helmx-tab-switcher-group')].map((el) => el.getAttribute('data-group-id')),
      ['conversations', 'screen:builtin:notes/library', 'settings'],
    )
    assert.deepEqual(
      [...host.querySelectorAll<HTMLElement>('[data-group-id="conversations"] .helmx-tab-switcher-row')].map((el) =>
        el.getAttribute('data-tab-key'),
      ),
      ['c/1', 'c/2'],
    )
    assert.equal(host.querySelector(`[data-tab-key="${archKey}"] .helmx-tab-switcher-subtitle`)?.textContent, 'docs')
    assert.ok(host.querySelector('[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)
    const notesGroupSel = '[data-group-id="screen:builtin:notes/library"]'
    assert.ok(host.querySelector(`${notesGroupSel} .helmx-tab-switcher-group-dir-btn`) !== null)
    const notesCloseGroupBtn = host.querySelector<HTMLButtonElement>(
      `${notesGroupSel} .helmx-tab-switcher-group-close`)!
    assert.ok(notesCloseGroupBtn !== null)

    // Register a close guard veto on one note -> Close Group closes clean note,
    // auto-activates dirty note, and dismisses switcher
    store.setWorkspaceTabDynamicMeta(archKey, { title: 'arch.md', dirty: true })
    store.registerWorkspaceTabCloseGuard(archKey, async () => false)
    await act(async () => {
      notesCloseGroupBtn.click()
      await flushMacrotask(0)
    })
    await flushMacrotask(0)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, archKey)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((tab) => tab.key.includes('plan.md')))

    // Reopen switcher and click Notes Directory shortcut -> opens base Notes Library target & closes switcher
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'default', path: 'docs/plan.md' } })
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    await clickAndFlush(host.querySelector<HTMLButtonElement>(`${notesGroupSel} .helmx-tab-switcher-group-dir-btn`)!)
    assert.deepEqual(store.getLocationState().primaryTarget,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
  })

  test('Mobile TabSwitcherDialog folds reopen/close-others/close-all into header `...` menu, hides redundant Close all on single tab, and renders no footer', async () => {
    setViewportWidth(360, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Chat 1' }), makeConv(2, { title: 'Chat 2' }),
        makeConv(3, { title: 'Chat 3' })],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store

    const host = await mountMobileScreen(store, 'Primary')

    // 1. Single open tab with no recently closed history: NO `...` menu and NO footer
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const switcherSingle = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.equal(
      switcherSingle.querySelector('.helmx-tab-switcher-modes .helmx-tab-count')?.textContent?.trim(),
      '1',
    )
    assert.ok(switcherSingle.querySelector('.helmx-tab-switcher-footer') === null)
    assert.ok(switcherSingle.querySelector('.helmx-tab-switcher-more-btn') === null)

    await dispatchWinEvent('popstate')
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.closeWorkspaceTab('c/3')
    })

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const switcherMulti = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.equal(
      switcherMulti.querySelector('.helmx-tab-switcher-modes .helmx-tab-count')?.textContent?.trim(),
      '2',
    )
    assert.ok(switcherMulti.querySelector('.helmx-tab-switcher-footer') === null)

    const moreBtn = switcherMulti.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    assert.equal(moreBtn.getAttribute('aria-label'), 'Tab actions')
    await openPointerMenu(moreBtn)

    const menuItems = [...switcherMulti.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')]
    assert.deepEqual(menuItems.map((el) => el.textContent?.trim()), [
      'Move to right panel',
      'Reopen closed tab',
      'Close others',
      'Close all',
    ])
    assert.ok(menuItems.every((el) => !el.classList.contains('helmx-dropdown-item-danger')))

    // Trigger "Reopen closed tab" -> reopens c/3 and closes switcher
    await clickAndFlush(menuItems[1]!)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)

    // Reopen switcher and trigger "Close others" -> keeps only active c/3
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    await openPointerMenu(
      host.querySelector<HTMLButtonElement>('.mobile-workspace-tab-switcher .helmx-tab-switcher-more-btn')!)
    const closeOthers = [...host.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')].find(
      (el) => el.textContent?.trim() === 'Close others',
    )!
    assert.ok(closeOthers !== undefined)
    await clickAndFlush(closeOthers)
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/3'])
  })

  test('supports controlled open/onOpenChange and portalContainer for host gesture integration', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    const portalShell = document.createElement('div')
    portalShell.className = 'controlled-portal-shell'
    document.body.appendChild(portalShell)
    const transitions: boolean[] = []

    const Controlled = ({ open }: { open: boolean }) => (
      <HostStoreProviders value={store}>
        <TooltipProvider delayDuration={0}>
          <MobileWorkspaceTabControls
            open={open}
            onOpenChange={(next) => transitions.push(next)}
            portalContainer={portalShell}
          >
            <ScreenFrame title="Controlled Host"><div>body</div></ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>
    )

    try {
      const host = await mount(<Controlled open={false} />)
      assert.ok(portalShell.querySelector('.mobile-workspace-tab-switcher') === null)
      await actClick(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
      assert.deepEqual(transitions, [true])

      await mount(<Controlled open={true} />)
      await flushMacrotask(0)
      assert.ok(portalShell.querySelector('.mobile-workspace-tab-switcher') !== null)
    } finally {
      portalShell.remove()
    }
  })

  test('hideTopbarTabCount suppresses topbar [N] while keeping TabSwitcherDialog openable at 0 tabs', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Chat 1' })],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store
    ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({
      workspaceTabs: createEmptyWorkspaceTabsState(),
    })

    const host = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open>
            <ScreenFrame title="Empty Tabs Host"><div>body</div></ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )
    assert.ok(host.querySelector('.helmx-tab-count-btn') === null)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null)
    assert.equal(
      switcher.querySelector('.helmx-tab-switcher-modes .helmx-tab-count')?.textContent?.trim(),
      '0',
    )
    assert.ok(switcher.textContent?.includes('No open tabs') === true)
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic') !== null)
  })
})
