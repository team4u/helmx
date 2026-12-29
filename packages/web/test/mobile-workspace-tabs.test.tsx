import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { clickAndFlush } from './helpers/shell-interactions.js'
import { shellProfiles, notesLibrary } from './helpers/shell-catalog.js'
import { createViewport } from './helpers/shell-viewport.js'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { CONVERSATION_THREADS_SLOT, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { actClick, actEvent, actKey, actType, ensureHappyDom, flushMacrotask, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeUserEntry, makeTestStore, type TestStoreOverrides } from './helpers/fixtures.js'
import {
  buildWorkspaceTabGroups, buildWorkspaceTabMruKeys, createEmptyWorkspaceTabsState,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from '../src/shell/workspace-tabs-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'

ensureHappyDom()
const { createShellRoot } = await import('./helpers/shell-root.js')
const { Button, ScreenFrame, TooltipProvider } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { useTaskTabControls } = await import('../src/shell/use-task-tab-controls.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { seedPluginClientModule, resetPluginClientCache } = await import('../src/lib/plugin-client.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationPaneActions } = await import('../src/conversation/conversation-pane/ConversationPaneActions.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const { set: setViewportWidth, restore } = createViewport()
const { mount, render, dispose } = createShellRoot()

const mountMobileScreen = (store: HelmxExternalStore, title: string, children?: React.ReactNode) => render(store,
  <MobileWorkspaceTabControls inlineDialog>{children ?? <ScreenFrame title={title}><div>Body</div></ScreenFrame>}</MobileWorkspaceTabControls>,
  true,
)

const dispatchWinEvent = async (type: 'popstate' | 'hashchange') => { await actEvent(window, new Event(type)); await flushMacrotask(0) }

const DEFAULT_PROFILES = shellProfiles()
const NOTES_PLUGIN = [{ id: 'builtin:notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never]
const { contributions, target: noteTarget } = notesLibrary('builtin:notes', 'client.tsx')
const NOTES_MULTI_DOC_UI = contributions.slice(0, 1)
const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Topic ${id}`, createdAt: id * 1000, updatedAt: id * 1000, ...overrides })

const makeMobileStore = (overrides: TestStoreOverrides, width = 390) => {
  setViewportWidth(width)
  return makeTestStore({ localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, profiles: DEFAULT_PROFILES, ...overrides })
}

describe('mobile-workspace-tabs', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })

  afterEach(() => {
    dispose()
    restore()
    resetHappyDom()
  })

  test('pure helpers: MRU ordering with active first, and subtitle derivation', () => {
    assert.deepEqual(buildWorkspaceTabMruKeys({
      tabs: [{ key: 'c/1', label: '1' }, { key: 'c/2', label: '2' }, { key: 'c/3', label: '3' }],
      activeKey: 'c/2', mru: ['c/3', 'c/2', 'c/1'],
    }), ['c/2', 'c/3', 'c/1'])

    const catalog: WorkspaceTabsCatalog = {
      conversations: [makeConv(1, { profileId: 'coder' })],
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

  test('[N] button renders in primary ScreenFrame & AgentStandbyPane on mobile, surfaces background status, and opens TaskView in Open scope with stable tab order', async () => {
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
    const switcher = host.querySelector<HTMLElement>('.task-view')!
    assert.ok(switcher.querySelector('.helmx-tab-switcher-title:not(.sr-only)') === null)
    for (const scope of ['Activity', 'Open']) {
      assert.ok([...switcher.querySelectorAll('button')].some((button) => button.textContent?.includes(scope)))
    }
    assert.ok(switcher.matches('.helmx-mobile-sheet.helmx-tab-switcher'))
    assert.ok(switcher.querySelector('.helmx-tab-switcher-search') === null)
    for (const value of ['activity', 'open']) {
      await clickAndFlush(switcher.querySelector<HTMLElement>(`[data-task-scope="${value}"]`)!)
      assert.equal(switcher.dataset.mode, value)
    }
    const getRowKeys = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row[data-tab-key]')].map((el) => el.getAttribute('data-tab-key'))
    assert.deepEqual(getRowKeys(switcher), ['c/1', 'c/2', 'c/3'])

    await clickAndFlush(switcher.querySelector<HTMLButtonElement>('[data-tab-key="c/3"] .helmx-tab-switcher-item')!)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === 'c/3' && host.querySelector('.task-view') === null)

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!)
    const reopened = host.querySelector<HTMLElement>('.task-view')!
    assert.deepEqual(getRowKeys(reopened), ['c/1', 'c/2', 'c/3'])
    await dispatchWinEvent('popstate')

    await act(async () => {
      for (const id of [4, 5, 6]) store.actions.openTarget({ kind: 'conversation', conversationId: id })
    })
    const countBtn6 = host.querySelector<HTMLButtonElement>('.pane-topbar .pane-actions .helmx-tab-count-btn')!
    assert.equal(countBtn6.getAttribute('data-count'), '6')
    await clickAndFlush(countBtn6)
    const searchInput = host.querySelector<HTMLInputElement>('.task-view input:not([type]), .task-view input[type="text"], .task-view input[type="search"]')
    assert.ok(searchInput !== null && document.activeElement !== searchInput)
    await actType(searchInput, 'Chat 5')
    const sheet = host.querySelector<HTMLElement>('.helmx-tab-switcher')!
    assert.deepEqual(getRowKeys(sheet), ['c/5'])
    await clickAndFlush(sheet.querySelector<HTMLElement>('[data-task-scope="activity"]')!)
    assert.ok(sheet.querySelector('.helmx-tab-switcher-search') === null)
    await clickAndFlush(sheet.querySelector<HTMLElement>('[data-task-scope="open"]')!)
    assert.equal(sheet.querySelector('input')?.value, 'Chat 5')
    assert.deepEqual(getRowKeys(sheet), ['c/5'])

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

  test('Open shows cold main and workbench conversation tabs using their explicit IDs', async t => {
    const cold = [
      makeConv(21, { title: 'Older main topic', profileId: 'coder' }),
      makeConv(22, { title: 'Older workbench topic', parentConversationId: 21, status: 'blocked', pendingAskCount: 1 }),
    ]
    const requestedIds: number[] = []
    t.onTestFinished(stubFetch(async input => {
      const url = new URL(String(input), 'http://localhost')
      assert.equal(url.pathname, '/api/conversations')
      const ids = JSON.parse(url.searchParams.get('conversationIds') ?? 'null') as number[]
      assert.ok(Array.isArray(ids))
      requestedIds.push(...ids)
      return jsonOk({ conversations: cold.filter(summary => ids.includes(summary.id)), watermark: { bootId: 'test', seq: 1 } })
    }))
    const store = makeMobileStore({ conversations: [makeConv(1)], primaryTarget: { kind: 'conversation', conversationId: 1 } })
    store.actions.openTarget({ kind: 'conversation', conversationId: 21 })
    store.actions.activateWorkspaceTab('c/1')
    store.actions.openTarget({ kind: 'conversation', conversationId: 22 }, { split: true })

    const host = await mountMobileScreen(store, 'Primary Center')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const row = (key: string) => host.querySelector(`.task-view [data-tab-key="${key}"]`)
    const rightKey = 'right:c:22'
    await waitForCondition(() => row('c/21')?.textContent?.includes('Older main topic') === true &&
      row(rightKey)?.textContent?.includes('Older workbench topic') === true)
    assert.equal(row('c/21')?.querySelector('.helmx-tab-switcher-subtitle')?.textContent, 'Coder')
    assert.ok(row(rightKey)?.textContent?.includes('Older main topic'))
    assert.ok(row(rightKey)?.querySelector('[data-tone="blocked"]'))
    assert.deepEqual(requestedIds.sort((a, b) => a - b), [21, 22])
    assert.deepEqual(store.getConversationWorkingSet().map(summary => summary.id), [1])
  })

  test('320px 会话顶栏保留讨论锚点、关联和大纲，标签数上移时可从菜单恢复工作台', async t => {
    const conv = makeConv(1, { title: 'Long conversation title' })
    const pluginId = 'test:discussion'
    const store = makeMobileStore({
      conversations: [conv, makeConv(2)],
      conversationDetails: { 1: { ...conv, entries: [makeUserEntry('Question', { id: 11 })] } },
      rightTarget: { kind: 'conversation', conversationId: 2 }, rightCollapsed: true,
      plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
      uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'discussion', target: CONVERSATION_THREADS_SLOT,
        client: { module: 'threads.tsx', export: 'Discussion' } } }],
    }, 320)
    function Discussion({ mode, registerAnchors, entryIds }: ConversationThreadsSlotProps) {
      React.useEffect(() => registerAnchors?.({ entryIds: [11], callIds: [] }), [registerAnchors])
      if (mode === 'header') return <Button size="sm" variant="ghost" icon="corner-up-left">Bring back</Button>
      return entryIds?.includes(11) ? <span data-related="11">Discussion</span> : null
    }
    seedPluginClientModule(pluginId, 'threads.tsx', { Discussion })
    t.onTestFinished(resetPluginClientCache)
    const host = await mountMobileScreen(store, '', <ConversationPane conversationId={1} />)
    await waitForCondition(() => !!host.querySelector('[data-entry-id="11"] [data-related="11"]'))
    const header = host.querySelector('.conversation-topbar')!
    assert.equal(header.querySelector('.pane-title')?.textContent, conv.title)
    assert.equal(header.querySelector('.conversation-header-slot button')?.textContent, 'Bring back')
    const changes = header.querySelector<HTMLButtonElement>('.pane-actions > button[aria-label*="Related" i]')
    const outline = header.querySelector<HTMLButtonElement>('.pane-actions > .conversation-outline-trigger')
    assert.ok(changes && outline && changes.nextElementSibling === outline && header.querySelector('.helmx-tab-count-btn'))
    assert.ok(changes.querySelector('.pane-action-label') && outline.querySelector('.pane-action-label'))
    assert.ok(header.querySelector('.conv-workbench-btn') && !header.querySelector('.conv-right-stage-restore-btn'))
    await actClick(outline)
    assert.equal(outline.getAttribute('aria-expanded'), 'true')
    await actClick(outline)
    await actClick(changes)
    assert.equal(changes.getAttribute('aria-expanded'), 'true')
    await actKey(document, 'Escape')
    await waitForCondition(() => changes.getAttribute('aria-expanded') === 'false')
    await flushMacrotask(0)
    await openMenuAndClick(header.querySelector('.pane-more-menu button'), 'Restore workbench', { scope: document })
    assert.ok(store.getRightOpen())
  })

  test('ConversationPaneActions keeps Related, workbench and [N] without an outline, and leads the more menu with New topic', async () => {
    const conv = makeConv(1, { title: 'Mobile Chat' })
    const store = makeMobileStore({ conversations: [conv] })
    let workbenchCount = 0
    let newTopicCount = 0

    function ActionsHost(): React.JSX.Element {
      const [moreOpen, setMoreOpen] = React.useState(false)
      return (
        <div className="pane-topbar conversation-topbar">
          <ConversationPaneActions
            conversation={conv} isCompacting={false} compactPending={false} actionPending={null}
            archived={false} canManageArchive timelineHasItems={false}
            outline={{ open: false, onOpenChange: () => {}, nodes: [], activeNodeKey: undefined, source: undefined, paged: false, onSelectTarget: () => {}, scrollRequest: null, onActiveAnchorChange: () => {}, close: () => {} }}
            workbench={{ tabs: [], active: false }}
            moreOpen={moreOpen} onMoreOpenChange={setMoreOpen}
            runAction={async () => {}} onToggleArchive={() => {}} onRename={() => {}}
            onNewThread={() => { newTopicCount += 1 }} onOpenWorkbench={() => { workbenchCount += 1 }} onRequestReset={() => {}} onRequestDelete={() => {}}
          />
        </div>
      )
    }

    const host = await mountMobileScreen(store, '', <ActionsHost />)
    // New topic is a menu entry, not a second top bar button next to the bottom-nav entry; the workbench
    // toggle stays reachable even with no panel and no artifact (it is the mobile entry to the right stage).
    assert.ok(host.querySelector('.pane-actions .conv-new-topic-btn') === null && host.querySelector('.pane-actions button[aria-label="New topic"]') === null)
    assert.ok(host.querySelector('.pane-actions .helmx-tab-count-btn') !== null)
    assert.ok(host.querySelector('.pane-actions > button[aria-label*="Related" i]') && !host.querySelector('.conversation-outline-trigger'))
    const workbenchBtn = host.querySelector<HTMLButtonElement>('.pane-actions button[aria-label="Workbench"]')!
    assert.ok(workbenchBtn !== null && workbenchBtn.getAttribute('data-badge-tone') === null && workbenchBtn.querySelector('.badge') === null)
    await actClick(workbenchBtn)
    assert.equal(workbenchCount, 1)

    await actPointerDown(host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]'))
    await flushMacrotask(0)
    const menuItems = queryAllByRole<HTMLElement>(document, 'menuitem', { selector: '.pane-more-popover [role="menuitem"]' })
    // "New topic (/new)" leads the menu and commits through the same handler as `/new`; outline stays out
    // of the menu when there is nothing to outline.
    assert.equal(menuItems[0]?.textContent, 'New topic (/new)')
    assert.equal(menuItems.some((el) => el.classList.contains('conv-more-outline-item')), false)
    assert.ok(menuItems.some((el) => (el.textContent ?? '').includes('Rename')) && menuItems.some((el) => (el.textContent ?? '').includes('Compact')))
    await clickAndFlush(menuItems[0]!)
    assert.equal(newTopicCount, 1)
  })

  test('Open closes individual right tabs without navigating, including a primary-relative workbench and a running conversation', async () => {
    const store = makeMobileStore({
      conversations: [makeConv(1), makeConv(2, { parentConversationId: 1, status: 'working' })],
      rightStage: {
        tabs: [{ kind: 'workbench', tab: 'artifacts' }, { kind: 'conversation', conversationId: 2 }],
        activeKey: 'c:2', mru: ['c:2', 'wb:primary:artifacts'],
      },
      rightCollapsed: true,
    })
    const host = await mountMobileScreen(store, 'Primary')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const sheet = host.querySelector<HTMLElement>('.task-view')!
    const closeButtons = () => sheet.querySelectorAll<HTMLButtonElement>('.helmx-tab-switcher-close')
    assert.equal(closeButtons().length, 3)
    assert.ok(!sheet.querySelector('.helmx-tab-switcher-group'))
    await clickAndFlush(closeButtons()[1]!)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 2 }])
    assert.ok(!store.getNavSlice().rightOpen && !sheet.querySelector('.helmx-tab-switcher-group-close'))
    await clickAndFlush(closeButtons()[1]!)
    assert.equal(store.getRightStage().tabs.length, 0)
    assert.equal(store.getConversationWorkingSet().find((conv) => conv.id === 2)?.status, 'working')
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
    assert.ok(!store.getNavSlice().rightOpen && sheet.isConnected && closeButtons().length === 1)
  })

  test('Open closes only the listed right tabs when a background workspace tab already represents another one', async () => {
    const store = makeMobileStore({ conversations: [1, 2, 3].map((id) => makeConv(id)) })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.activateWorkspaceTab('c/1')
    store.actions.openRightConversation(2)
    store.actions.openRightConversation(3)
    store.actions.openRightWorkbench({ tab: 'artifacts' })
    store.actions.collapseRightStage()
    const host = await mountMobileScreen(store, 'Primary')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const group = host.querySelector<HTMLElement>('[data-group-id="right"]')!
    assert.equal(group.querySelectorAll('.helmx-tab-switcher-row').length, 2)
    const close = group.querySelector<HTMLButtonElement>('.helmx-tab-switcher-group-close')
    assert.ok(close)
    await clickAndFlush(close)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 2 }])
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/1', 'c/2'])
    assert.ok(host.querySelector('.task-view') && !group.isConnected)
  })

  test('Open yields to a dirty workbench document when its close guard vetoes the request', async () => {
    const store = makeMobileStore({ conversations: [makeConv(1)], plugins: NOTES_PLUGIN, uiContributions: NOTES_MULTI_DOC_UI })
    store.actions.openTarget(noteTarget('draft.md'), { split: true })
    const key = store.getRightStage().activeKey
    store.setWorkspaceTabDynamicMeta(key, { title: 'Unsaved note', dirty: true }, 'split')
    let requested = false
    store.registerWorkspaceTabCloseGuard(key, async () => { requested = true; return false }, 'split')
    store.actions.collapseRightStage()
    const host = await mountMobileScreen(store, 'Primary')
    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const row = host.querySelector<HTMLElement>(`[data-tab-key="right:${key}"]`)!
    assert.ok(row.dataset.dirty === 'true' && row.textContent?.includes('Unsaved note'))
    await clickAndFlush(row.querySelector<HTMLButtonElement>('.helmx-tab-switcher-close')!)
    assert.ok(requested && host.querySelector('.task-view') === null)
    assert.ok(store.getRightOpen() && store.getRightStage().activeKey === key)
  })

  test('TaskView auto-dismisses when closing a dirty background tab is vetoed by close guard', async () => {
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
    await clickAndFlush(closeDirtyBtn)
    await flushMacrotask(0)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === dirtyKey && host.querySelector('.task-view') === null)
  })

  test('Mobile [N] TaskView auto-closes on browser back (popstate / hashchange)', async () => {
    const store = makeMobileStore({ conversations: [makeConv(1, { title: 'Chat 1' }), makeConv(2, { title: 'Chat 2' })] })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    const host = await mountMobileScreen(store, 'Primary Center')
    const countBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    for (const evType of ['popstate', 'hashchange'] as const) {
      await clickAndFlush(countBtn)
      assert.ok(host.querySelector('.task-view') !== null && countBtn.getAttribute('aria-pressed') === 'true')
      await dispatchWinEvent(evType)
      assert.ok(host.querySelector('.task-view') === null && countBtn.getAttribute('aria-pressed') === 'false')
    }
  })

  test('Mobile slot deduplication & TaskView groups: base dir turns into child doc, settings replace in-place, stable group order, directory shortcut, and guarded group close', async () => {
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

    let closed = false
    let controls!: ReturnType<typeof useTaskTabControls>
    function ControlsHost() {
      controls = useTaskTabControls(() => { closed = true })
      return null
    }
    await render(store, <ControlsHost />)
    assert.deepEqual(controls.groups.map((group) => group.id), ['conversations', 'screen:builtin:notes/library', 'settings'])
    assert.deepEqual(controls.groups[0]?.itemKeys, ['c/1', 'c/2'])
    const arch = store.getWorkspaceTabs().strip.tabs.find((tab) => tab.key === archKey)!
    assert.equal(controls.subtitle(arch, true), 'docs')
    assert.equal(controls.subtitle(arch, false), 'Notes · docs')
    const notesGroup = () => controls.groups.find((group) => group.id === 'screen:builtin:notes/library')!
    assert.ok(notesGroup().onOpenDirectory)

    await act(async () => {
      store.setWorkspaceTabDynamicMeta(archKey, { title: 'arch.md', dirty: true })
      store.registerWorkspaceTabCloseGuard(archKey, async () => false)
      notesGroup().onCloseGroup!()
    })
    await flushMacrotask(0)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === archKey && closed &&
      !store.getWorkspaceTabs().strip.tabs.some((tab) => tab.key.includes('plan.md')))

    closed = false
    await act(async () => notesGroup().onOpenDirectory!())
    assert.deepEqual(store.getLocationState().primaryTarget, noteTarget())
    assert.ok(closed)
  })

  test('Mobile TaskView offers reopen/close-others/close-all in the Open menu when applicable', async () => {
    const store = makeMobileStore({ conversations: [1, 2, 3].map((id) => makeConv(id, { title: `Chat ${id}` })) }, 360)
    const host = await mountMobileScreen(store, 'Primary')

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const sw1 = host.querySelector<HTMLElement>('.task-view')!
    assert.equal(sw1.querySelectorAll('.helmx-tab-switcher-row[data-tab-key]').length, 1)
    const singleMenu = sw1.querySelector('.helmx-tab-switcher-more-btn')
    if (singleMenu) {
      await actPointerDown(singleMenu)
      await flushMacrotask(0)
      assert.ok(queryAllByRole(document, 'menuitem').every((item) => item.textContent?.trim() !== 'Close all'))
    }

    await dispatchWinEvent('popstate')
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.closeWorkspaceTab('c/3')
    })

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    const sw2 = host.querySelector<HTMLElement>('.task-view')!
    assert.equal(sw2.querySelectorAll('.helmx-tab-switcher-row[data-tab-key]').length, 2)

    const moreBtn = sw2.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    await actPointerDown(moreBtn)
    await flushMacrotask(0)
    const menuItems = queryAllByRole<HTMLElement>(document, 'menuitem')
    const labels = menuItems.map((el) => el.textContent?.trim())
    assert.ok(!labels.includes('Move to workbench'))
    for (const label of ['Reopen closed tab', 'Close others', 'Close all']) assert.ok(labels.includes(label))
    assert.ok(menuItems.every((el) => !el.classList.contains('helmx-dropdown-item-danger')))

    await clickAndFlush(menuItems[labels.indexOf('Reopen closed tab')]!)
    assert.ok(store.getWorkspaceTabs().strip.activeKey === 'c/3' && host.querySelector('.task-view') === null)

    await clickAndFlush(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
    await openMenuAndClick(host.querySelector('.task-view .helmx-tab-switcher-more-btn'), 'Close others', { scope: document, exact: true })
    await flushMacrotask(0)
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key), ['c/3'])
  })

  test('supports controlled open/onOpenChange and portalContainer for host gesture integration', async () => {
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
      const { host } = await mount(<Controlled open={false} />)
      assert.ok(portalShell.querySelector('.task-view') === null)
      await actClick(host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!)
      assert.deepEqual(transitions, [true])
      await mount(<Controlled open={true} />)
      await flushMacrotask(0)
      assert.ok(portalShell.querySelector('.task-view') !== null)
    } finally { portalShell.remove() }
  })

  test('hideTopbarTabCount suppresses topbar [N] while keeping TaskView openable at 0 tabs', async () => {
    const store = makeMobileStore({ conversations: [makeConv(1, { title: 'Chat 1' })] })
    store.commit({ workspaceTabs: createEmptyWorkspaceTabsState() })
    const host = await render(store,
      <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open>
        <ScreenFrame title="Empty Tabs Host"><div>body</div></ScreenFrame>
      </MobileWorkspaceTabControls>, true,
    )
    assert.ok(host.querySelector('.helmx-tab-count-btn') === null)
    const switcher = host.querySelector<HTMLElement>('.task-view')!
    assert.ok(switcher.querySelector('.helmx-mobile-sheet-body') !== null)
    assert.equal(switcher.querySelectorAll('.helmx-tab-switcher-row[data-tab-key]').length, 0)
    assert.ok(switcher.textContent?.includes('No open tabs'))
  })
})
