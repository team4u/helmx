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
import type { Root } from 'react-dom/client'
import type { ConversationSummary, PluginUiContribution, Profile } from '@helmx/protocol'
import { ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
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
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { ScreenFrame, TooltipProvider } = await import('@helmx/ui')
const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { ConversationPaneActions } = await import('../src/conversation/conversation-pane/ConversationPaneActions.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth

let root: Root | undefined
let host: HTMLElement | undefined
let activeStore: HelmxExternalStore | undefined

function setViewportWidth(width: number, coarse = width <= 860): void {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  })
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

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Topic ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/repo',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...overrides,
  }
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]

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

describe('mobile-workspace-tabs', () => {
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
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', {
      value: origInnerWidth,
      configurable: true,
      writable: true,
    })
  })

  test('pure helpers: background status priority, MRU ordering with active first, and subtitle derivation', () => {
    const bg1 = resolveBackgroundTabsStatusLight(
      [
        { key: 'c/1', label: 'Active Err', statusTone: 'failed', statusLabel: 'Error' },
        { key: 'c/2', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
        { key: 'c/3', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
        { key: 'c/4', label: 'Bg Blocked', statusTone: 'blocked', statusLabel: 'Blocked' },
      ],
      'c/1',
    )
    assert.deepEqual(bg1, { statusTone: 'blocked', statusLabel: 'Blocked' }, 'excludes active tab and picks blocked > done > working (shared STATUS_LIGHT_PRIORITY)')

    // Intentional change: an unread fresh result (done) now outranks an in-flight run (working / background).
    const bgDoneOverWorking = resolveBackgroundTabsStatusLight(
      [
        { key: 'c/2', label: 'Bg Working', statusTone: 'working', statusLabel: 'Running' },
        { key: 'c/3', label: 'Bg Done', statusTone: 'done', statusLabel: 'Done' },
        { key: 'c/4', label: 'Bg Background', statusTone: 'background', statusLabel: 'Idle · background task' },
      ],
      'c/1',
    )
    assert.deepEqual(bgDoneOverWorking, { statusTone: 'done', statusLabel: 'Done' }, 'done beats working and background')
    const bgWorkingOverBackground = resolveBackgroundTabsStatusLight(
      [{ key: 'c/2', label: 'Bg Background', statusTone: 'background' }, { key: 'c/3', label: 'Bg Working', statusTone: 'working' }],
      'c/1',
    )
    assert.deepEqual(bgWorkingOverBackground, { statusTone: 'working' }, 'working beats the hollow background ring')
    const bgFailedTop = resolveBackgroundTabsStatusLight(
      [
        { key: 'c/2', label: 'Bg Blocked', statusTone: 'blocked' },
        { key: 'c/3', label: 'Bg Failed', statusTone: 'failed' },
      ],
      'c/1',
    )
    assert.deepEqual(bgFailedTop, { statusTone: 'failed' }, 'failed is the top priority')

    const bgNone = resolveBackgroundTabsStatusLight(
      [{ key: 'c/1', label: 'Active Working', statusTone: 'working' }],
      'c/1',
    )
    assert.equal(bgNone, null, 'no background tabs yields null status')

    const mru = buildWorkspaceTabMruKeys({
      tabs: [
        { key: 'c/1', label: '1' },
        { key: 'c/2', label: '2' },
        { key: 'c/3', label: '3' },
      ],
      activeKey: 'c/2',
      mru: ['c/3', 'c/2', 'c/1'],
    })
    assert.deepEqual(mru, ['c/2', 'c/3', 'c/1'], 'active tab pinned at index 0 followed by MRU')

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

    // buildWorkspaceTabGroups uses deterministic category order (conversations -> multi-doc screens -> views -> settings)
    // and preserves strip.tabs order inside every group even when settings/notes were opened first.
    const groupsOutOfOrder = buildWorkspaceTabGroups(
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
      groupsOutOfOrder.map((g) => ({ id: g.id, itemKeys: g.itemKeys })),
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
      'tab groups use canonical category order and preserve strip.tabs item order',
    )
    assert.equal(resolveWorkspaceTabSubtitle('c/1', catalog), 'Coder')
    assert.equal(
      resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=inbox%2Fwelcome.md&vault=default', catalog),
      'Notes · inbox',
    )
    assert.equal(
      resolveWorkspaceTabSubtitle('screen:builtin:notes/library?path=root.md&vault=default', catalog),
      'Notes',
    )
    assert.equal(resolveWorkspaceTabSubtitle('settings:profiles', catalog), undefined)
  })

  test('mobile viewport (<= 860px) opens tabs as pinned by default so Conversations & Notes accumulate cleanly in [N]', () => {
    setViewportWidth(390)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      profiles: DEFAULT_PROFILES,
      plugins: [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    // Default single-click opens on mobile must NOT overwrite a hidden preview slot
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'default', path: 'inbox/a.md' },
    })
    store.actions.openTarget({
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'default', path: 'inbox/b.md' },
    })

    const tabs = store.getWorkspaceTabs().strip.tabs
    assert.deepEqual(
      tabs.map((t) => t.key),
      [
        'c/1',
        'c/2',
        'screen:builtin:notes/library?path=inbox%2Fa.md&vault=default',
        'screen:builtin:notes/library?path=inbox%2Fb.md&vault=default',
      ],
      'mobile default navigation accumulates all 4 tabs instead of replacing a single hidden preview slot',
    )
    assert.ok(tabs.every((t) => t.preview !== true), 'all tabs opened on mobile are pinned')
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
      plugins: [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    // Open 3 tabs initially (< 6 -> no search box yet)
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.activateWorkspaceTab('c/1')

    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Primary Center">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )

    const countBtn = host!.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.ok(countBtn !== null, '[N] TabCountButton injected into ScreenFrame .pane-actions on mobile')
    assert.equal(countBtn.getAttribute('data-count'), '3')
    const statusDot = countBtn.querySelector<HTMLElement>('.helmx-tab-count-status')
    assert.ok(statusDot !== null, 'background blocked status light surfaces on [N]')
    assert.equal(statusDot.getAttribute('data-tone'), 'blocked', 'blocked takes priority over working')

    // Click [N] to open TabSwitcherDialog (< 6 tabs -> no search box, stable tab order: c/1, c/2, c/3)
    await act(async () => {
      countBtn.click()
    })
    await flushMacrotask(0)

    const switcher = host!.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null, 'TabSwitcherDialog opens on [N] click')
    assert.ok(switcher.querySelector('.helmx-tab-switcher-search') === null, 'search hidden when < 6 tabs')
    const rowKeys = [...switcher.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')].map((el) =>
      el.getAttribute('data-tab-key'),
    )
    assert.deepEqual(rowKeys, ['c/1', 'c/2', 'c/3'], 'stable strip.tabs order without MRU reshuffling')
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic') !== null, '+ New topic action rendered')

    // Activate c/3 from switcher -> switches active tab, closes dialog, and reopening keeps c/3 in place
    await act(async () => {
      switcher.querySelector<HTMLButtonElement>('[data-tab-key="c/3"] .helmx-tab-switcher-item')!.click()
    })
    await flushMacrotask(0)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') === null, 'activating tab closes switcher')

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!.click()
    })
    await flushMacrotask(0)
    const reopenedSwitcher = host!.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.deepEqual(
      [...reopenedSwitcher.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')].map((el) =>
        el.getAttribute('data-tab-key'),
      ),
      ['c/1', 'c/2', 'c/3'],
      'activating c/3 does not jump it to the top when reopening [N]',
    )
    assert.equal(
      reopenedSwitcher.querySelector('.helmx-tab-switcher-row[data-active="true"]')?.getAttribute('data-tab-key'),
      'c/3',
    )
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    await flushMacrotask(0)

    // Open 3 more tabs to reach 6 total -> search box appears WITHOUT mobile autoFocus
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 4 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 5 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 6 })
    })
    const countBtn6 = host!.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.equal(countBtn6.getAttribute('data-count'), '6')

    await act(async () => {
      countBtn6.click()
    })
    await flushMacrotask(0)

    const switcher6 = host!.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    const searchInput = switcher6.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')
    assert.ok(searchInput !== null, 'search box appears at >= 6 tabs')
    assert.ok(
      document.activeElement !== searchInput,
      'search input must NOT be auto-focused on mobile so virtual keyboard stays closed',
    )

    // Verify AgentStandbyPane also consumes [N] in primary mode and suppresses in split mode
    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <div data-pane="primary">
              <AgentStandbyPane profileId="assistant" />
            </div>
            <div data-pane="split">
              <AgentStandbyPane profileId="assistant" isSplit />
            </div>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )
    assert.ok(
      host!.querySelector('[data-pane="primary"] .pane-topbar .pane-actions .helmx-tab-count-btn') !== null,
      'AgentStandbyPane renders [N] in primary mode on mobile',
    )
    assert.ok(
      host!.querySelector('[data-pane="split"] .helmx-tab-count-btn') === null,
      'AgentStandbyPane omits [N] in split mode',
    )

    // Desktop viewport (> 860px): MobileWorkspaceTabControls does NOT inject [N]
    setViewportWidth(1280, false)
    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Desktop Center">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )
    assert.ok(
      host!.querySelector('.helmx-tab-count-btn') === null,
      '[N] button never renders on desktop (> 860px)',
    )
  })

  test('ConversationPaneActions renders [N] on primary mobile, tags .conv-new-topic-btn, and exposes New topic inside ConversationMoreMenu', async () => {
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
                  onRename={() => {}}
                  onNewThread={() => {
                    newThreadCount += 1
                  }}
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

    mount(<ActionsHost />)
    assert.ok(
      host!.querySelector('.pane-actions .conv-new-topic-btn') !== null,
      'standalone New topic button carries .conv-new-topic-btn class for <= 680px CSS decluttering',
    )
    assert.ok(
      host!.querySelector('.pane-actions .helmx-tab-count-btn') !== null,
      'ConversationPaneActions renders [N] button on primary mobile',
    )

    // Open ConversationMoreMenu (...) and verify New topic menu item works
    const moreBtn = host!.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    assert.ok(moreBtn !== null)
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await flushMacrotask(0)

    const menuNewTopic = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find(
      (el) => el.classList.contains('conv-more-new-topic-item'),
    )
    assert.ok(menuNewTopic !== undefined, 'ConversationMoreMenu exposes New topic item')
    assert.ok((menuNewTopic.textContent ?? '').includes('New topic'))
    await act(async () => {
      menuNewTopic.click()
    })
    assert.equal(newThreadCount, 1, 'clicking New topic inside ConversationMoreMenu triggers onNewThread')
  })

  test('TabSwitcherDialog auto-dismisses when closing a dirty background tab is vetoed by close guard', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: {
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { vault: 'default', path: 'dirty.md' },
      },
      conversations: [makeConv(1, { title: 'Clean Chat' })],
      profiles: DEFAULT_PROFILES,
      plugins: [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      uiContributions: NOTES_MULTI_DOC_UI,
    })
    activeStore = store

    const dirtyKey = 'screen:builtin:notes/library?path=dirty.md&vault=default'
    store.setWorkspaceTabDynamicMeta(dirtyKey, { title: 'Unsaved Note', dirty: true })
    store.registerWorkspaceTabCloseGuard(dirtyKey, async () => false)
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')

    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Clean Chat">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )

    const countBtn = host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    await act(async () => {
      countBtn.click()
    })
    await flushMacrotask(0)
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') !== null, 'switcher opens')

    const closeDirtyBtn = host!.querySelector<HTMLButtonElement>(
      `[data-tab-key="${dirtyKey}"] .helmx-tab-switcher-close`,
    )!
    assert.ok(closeDirtyBtn !== null)
    await act(async () => {
      closeDirtyBtn.click()
      await flushMacrotask(0)
    })
    await flushMacrotask(0)

    assert.equal(store.getWorkspaceTabs().strip.activeKey, dirtyKey, 'vetoed dirty tab auto-activates')
    assert.ok(
      host!.querySelector('.mobile-workspace-tab-switcher') === null,
      'switcher auto-dismisses so vetoed tab ConfirmDialog is unobstructed',
    )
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

    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Primary Center">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )

    const countBtn = host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    assert.ok(countBtn !== null)

    // Open via [N] -> popstate closes switcher cleanly.
    await act(async () => {
      countBtn.click()
    })
    await flushMacrotask(0)
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') !== null, 'switcher opens on [N] click')
    assert.equal(countBtn.getAttribute('aria-pressed'), 'true')

    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    await flushMacrotask(0)
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') === null, 'switcher auto-closes on popstate')
    assert.equal(countBtn.getAttribute('aria-pressed'), 'false')

    // Reopen via [N] -> hashchange closes switcher cleanly.
    await act(async () => {
      countBtn.click()
    })
    await flushMacrotask(0)
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') !== null, 'switcher reopens on [N] click')

    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    await flushMacrotask(0)
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') === null, 'switcher auto-closes on hashchange')
    assert.equal(countBtn.getAttribute('aria-pressed'), 'false')
  })

  test('Mobile slot deduplication & adaptive grouped [N] switcher: base dir turns into child doc, settings replace in-place, canonical stable group headers, directory shortcut, and guarded group close', async () => {
    setViewportWidth(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Chat Alpha' }),
        makeConv(2, { title: 'Chat Beta' }),
      ],
      plugins: [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
      uiContributions: NOTES_MULTI_DOC_UI,
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store

    // 1. Mobile settings navigation shares a single replaceable settings slot (never accumulates 5 settings tabs)
    store.actions.openTarget({ kind: 'models' })
    store.actions.openTarget({ kind: 'plugins' })
    store.actions.openTarget({ kind: 'skills' })
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key),
      ['c/1', 'settings:skills'],
      'settings centers replace each other in-place on mobile without touching c/1',
    )

    // 2. Opening Notes base directory then drilling into a note replaces the directory tab in-place
    store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key),
      ['c/1', 'settings:skills', 'screen:builtin:notes/library'],
      'Notes directory opens without replacing settings tab',
    )
    store.actions.openTarget({
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'default', path: 'docs/arch.md' },
    })
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key),
      ['c/1', 'settings:skills', 'screen:builtin:notes/library?path=docs%2Farch.md&vault=default'],
      'drilling from base directory into child note replaces base directory in-place',
    )

    // Open a 2nd note and a 2nd conversation -> 5 tabs across 3 groups (>= 4 threshold activates grouping!)
    store.actions.openTarget({
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'default', path: 'docs/plan.md' },
    })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })

    // Activate settings:skills before opening [N] -> Settings must NOT jump above Conversations or Notes!
    store.actions.activateWorkspaceTab('settings:skills')

    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Skills">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )

    const countBtn = host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    await act(async () => {
      countBtn.click()
    })
    await flushMacrotask(0)

    const groups = Array.from(host!.querySelectorAll<HTMLElement>('.helmx-tab-switcher-group'))
    assert.deepEqual(
      groups.map((el) => el.getAttribute('data-group-id')),
      ['conversations', 'screen:builtin:notes/library', 'settings'],
      'groups stay in canonical category order even when Settings is active',
    )
    assert.deepEqual(
      Array.from(host!.querySelectorAll<HTMLElement>('[data-group-id="conversations"] .helmx-tab-switcher-row')).map(
        (el) => el.getAttribute('data-tab-key'),
      ),
      ['c/1', 'c/2'],
      'tabs inside Conversations group stay in stable strip.tabs order',
    )

    // Notes subtitle is deduplicated to parent dir only ('docs', without repeating 'Notes Library · ')
    const archKey = 'screen:builtin:notes/library?path=docs%2Farch.md&vault=default'
    assert.equal(
      host!.querySelector(`[data-tab-key="${archKey}"] .helmx-tab-switcher-subtitle`)?.textContent,
      'docs',
    )

    // Settings group has only 1 tab -> no redundant Close Group icon; Notes group has 2 -> shows Directory & Close Group
    assert.ok(host!.querySelector('[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)
    const notesDirBtn = host!.querySelector<HTMLButtonElement>(
      '[data-group-id="screen:builtin:notes/library"] .helmx-tab-switcher-group-dir-btn',
    )!
    assert.ok(notesDirBtn !== null)
    const notesCloseGroupBtn = host!.querySelector<HTMLButtonElement>(
      '[data-group-id="screen:builtin:notes/library"] .helmx-tab-switcher-group-close',
    )!
    assert.ok(notesCloseGroupBtn !== null)

    // Register a close guard veto on one note -> Close Group closes the clean note, auto-activates dirty note, and dismisses switcher!
    store.setWorkspaceTabDynamicMeta(archKey, { title: 'arch.md', dirty: true })
    store.registerWorkspaceTabCloseGuard(archKey, async () => false)
    await act(async () => {
      notesCloseGroupBtn.click()
      await flushMacrotask(0)
    })
    await flushMacrotask(0)

    assert.equal(store.getWorkspaceTabs().strip.activeKey, archKey, 'vetoed dirty tab auto-activates')
    assert.ok(
      host!.querySelector('.mobile-workspace-tab-switcher') === null,
      'switcher auto-dismisses when group close is vetoed by a dirty tab',
    )
    assert.ok(
      !store
        .getWorkspaceTabs()
        .strip.tabs.some((tab) => tab.key.includes('plan.md')),
      'clean note in the closed group was closed',
    )

    // Reopen switcher and click Notes Directory shortcut -> opens base Notes Library target & closes switcher
    store.actions.openTarget({
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'default', path: 'docs/plan.md' },
    })
    const reopenCountBtn = host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    await act(async () => {
      reopenCountBtn.click()
    })
    await flushMacrotask(0)
    const dirBtn2 = host!.querySelector<HTMLButtonElement>(
      '[data-group-id="screen:builtin:notes/library"] .helmx-tab-switcher-group-dir-btn',
    )!
    await act(async () => {
      dirBtn2.click()
    })
    await flushMacrotask(0)
    assert.deepEqual(store.getLocationState().primaryTarget, {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
    })
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') === null)
  })

  test('Mobile TabSwitcherDialog folds reopen/close-others/close-all into header `...` menu, hides redundant Close all on single tab, and renders no footer', async () => {
    setViewportWidth(360, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Chat 1' }),
        makeConv(2, { title: 'Chat 2' }),
        makeConv(3, { title: 'Chat 3' }),
      ],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = store

    mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <MobileWorkspaceTabControls inlineDialog>
            <ScreenFrame title="Primary">
              <div>Body</div>
            </ScreenFrame>
          </MobileWorkspaceTabControls>
        </TooltipProvider>
      </HostStoreProviders>,
    )

    // 1. Single open tab with no recently closed history: NO `...` menu and NO footer.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!.click()
    })
    await flushMacrotask(0)

    const switcherSingle = host!.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcherSingle !== null)
    assert.equal(switcherSingle.querySelector('.helmx-tab-switcher-count')?.textContent, '1')
    assert.ok(switcherSingle.querySelector('.helmx-tab-switcher-footer') === null, 'zero bottom footer')
    assert.ok(
      switcherSingle.querySelector('.helmx-tab-switcher-more-btn') === null,
      'single closable tab without reopen history omits redundant `...` menu',
    )

    // Dismiss switcher, open 2 more tabs, close c/3 so reopen history exists, then reopen switcher.
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    await flushMacrotask(0)
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.closeWorkspaceTab('c/3')
    })

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!.click()
    })
    await flushMacrotask(0)

    const switcherMulti = host!.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcherMulti !== null)
    assert.equal(switcherMulti.querySelector('.helmx-tab-switcher-count')?.textContent, '2')
    assert.ok(switcherMulti.querySelector('.helmx-tab-switcher-footer') === null, 'zero bottom footer')

    const moreBtn = switcherMulti.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    assert.ok(moreBtn !== null, 'header `...` button renders for reopen + batch close actions')
    assert.equal(moreBtn.getAttribute('aria-label'), 'Tab actions')

    // Open header `...` menu and verify items + neutral semantics (zero danger classes).
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await flushMacrotask(0)

    const menuItems = Array.from(
      switcherMulti.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]'),
    )
    assert.deepEqual(
      menuItems.map((el) => el.textContent?.trim()),
      ['Move to right panel', 'Reopen closed tab', 'Close others', 'Close all'],
    )
    assert.ok(
      menuItems.every((el) => !el.classList.contains('helmx-dropdown-item-danger')),
      'closing tabs never deletes underlying data and must not misuse danger styling',
    )

    // Trigger "Reopen closed tab" -> reopens c/3 and closes switcher.
    await act(async () => {
      menuItems[1]!.click()
    })
    await flushMacrotask(0)
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    assert.ok(host!.querySelector('.mobile-workspace-tab-switcher') === null)

    // Reopen switcher and trigger "Close others" -> keeps only active c/3.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!.click()
    })
    await flushMacrotask(0)
    const moreBtn2 = host!.querySelector<HTMLButtonElement>('.mobile-workspace-tab-switcher .helmx-tab-switcher-more-btn')!
    await act(async () => {
      moreBtn2.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await flushMacrotask(0)
    const closeOthersItem = Array.from(
      host!.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === 'Close others')!
    assert.ok(closeOthersItem !== undefined)
    await act(async () => {
      closeOthersItem.click()
    })
    await flushMacrotask(0)
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key),
      ['c/3'],
    )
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

    function ControlledHarness({ open }: { open: boolean }) {
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider delayDuration={0}>
            <MobileWorkspaceTabControls
              open={open}
              onOpenChange={(next) => transitions.push(next)}
              portalContainer={portalShell}
            >
              <ScreenFrame title="Controlled Host">
                <div>body</div>
              </ScreenFrame>
            </MobileWorkspaceTabControls>
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    try {
      mount(<ControlledHarness open={false} />)
      assert.ok(portalShell.querySelector('.mobile-workspace-tab-switcher') === null)

      await act(async () => {
        host!.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!.click()
      })
      assert.deepEqual(transitions, [true])

      mount(<ControlledHarness open={true} />)
      await flushMacrotask(0)
      assert.ok(
        portalShell.querySelector('.mobile-workspace-tab-switcher') !== null,
        'controlled dialog portals into portalContainer',
      )
    } finally {
      portalShell.remove()
    }
  })
})
