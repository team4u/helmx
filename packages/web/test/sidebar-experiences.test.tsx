import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import { TooltipProvider } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { SIDEBAR_GROUP_BY_STORAGE_KEY } from '../src/overview/overview-model.js'
import { ROW_LONG_PRESS_DELAY_MS, ROW_TOUCH_CLICK_SUPPRESS_MS } from '../src/shell/sidebar-gesture-model.js'
import {
  actClick, actEvent, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks,
  mockMatchMedia, mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot,
} from './helpers/dom-harness.js'
import {
  actDoubleClick, actHover, actTouch, getByLabel, openMenuAndClick, queryByRole,
} from './helpers/dom-interactions.js'
import { getStandbyFocusRequest, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame, makeTestStore } from './helpers/fixtures.js'
import { cardById, clickSidebarManageMenuItem, groupDirectoryFixture, setSidebarBatchMode, withOverview } from './helpers/overview-harness.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App } = await import('../src/App.js')

const DEFAULT_PROFILES: Profile[] = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({ title: `会话 ${partial.id}`, model: 'openai/gpt-5', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

function ConnectedList({ onNavigate }: { onNavigate?: () => void }): React.ReactElement {
  const store = useHelmxStore()
  const { background, viewedConversationIds } = useGlobalAttention()
  return e(SidebarConversationList, { store, background, viewedConversationIds, onNavigate })
}

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | null = null

async function renderList(store: HelmxExternalStore, onNavigate?: () => void): Promise<HTMLElement> {
  mounted?.unmount(); activeStore?.dispose(); activeStore = store
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConnectedList, { onNavigate }))))
  return mounted.container
}

afterEach(() => {
  mounted?.unmount(); mounted = undefined
  activeStore?.dispose(); activeStore = null
  resetStandbyDrafts()
  window.localStorage.removeItem(SIDEBAR_GROUP_BY_STORAGE_KEY)
  resetHappyDom()
})

const touch = (target: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', clientX: number, clientY: number) =>
  actTouch(target, type, [{ clientX, clientY }])

const findRowByTitle = (c: HTMLElement, title: string): HTMLElement =>
  c.querySelector<HTMLButtonElement>(`button.sidebar-overview-open[title="${title}"]`)!.closest<HTMLElement>('.nav-item.sidebar-overview-item')!

function stubConvPatch(onPatch?: (id: number, body: Record<string, unknown>) => Promise<unknown> | unknown) {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const stub = stubFetchJson([{
    match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
    respond: async ({ url, json }: RecordedFetchCall) => {
      const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
      const body = (json ?? {}) as Record<string, unknown>
      if (onPatch) { const res = await onPatch(id, body); patches.push({ id, body }); return res ?? { id, ...body } }
      patches.push({ id, body })
      return { id, ...body }
    },
  }], { fallback: {} })
  return { patches, restore: stub.restore }
}

const groupRow = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`[data-sidebar-group="groups:demo:teams/roster/${id}"]`)
const rootIds = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.sidebar-overview-item')].map(row => Number(row.dataset.conversationId))

test('通用项目目录保留会话树和状态，收展不切换页面，项目与全局入口各自导航', async () => {
  const fixture = groupDirectoryFixture()
  const open = vi.fn()
  const navigate = vi.fn()
  const store = makeTestStore({
    ...fixture, profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 2 }, rightTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 1 }), conv({ id: 11, parentConversationId: 1, status: 'blocked' }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 4, tags: [ARCHIVED_TAG] })],
    actionOverrides: { openTarget: open },
  })
  const container = await renderList(store, navigate)
  const alpha = groupRow(container, 'a')!
  assert.ok(alpha.querySelector('.status-dot-blocked'))
  assert.ok(!groupRow(container, 'c'))
  assert.deepEqual(rootIds(container), [2, 3])
  await actClick(alpha.querySelector('.sidebar-directory-toggle'))
  assert.deepEqual(rootIds(container), [1, 2, 3])
  assert.ok(alpha.querySelector('[data-conversation-id="11"]'))
  assert.deepEqual(store.getSidebarWorkingSet(), [11, 2, 3])
  assert.ok(open.mock.calls.length === 0 && navigate.mock.calls.length === 0)
  await actClick(alpha.querySelector('.sidebar-directory-new-topic'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'agent', profileId: 'coder', nodeId: 'remote', cwd: '/work/tools', draftScope: { pluginId: 'demo:teams', id: 'a' } })
  assert.equal(navigate.mock.calls.length, 1)
  const screen = { kind: 'screen', pluginId: 'demo:teams', screenId: 'list' }
  await actClick(alpha.querySelector('.sidebar-directory-name'))
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all', teamId: 'a' } })
  await actClick(getByLabel(container, 'New Team', { selector: 'button', exact: true }))
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all', dialog: 'create' } })
  await actClick(buttonByText(container, 'Team list'))
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all' } })
  await openMenuAndClick(alpha.querySelector('.sidebar-directory-menu'), 'View in conversation overview')
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a' } })
  await waitForCondition(() => !document.querySelector('[role="menu"]'))
  await flushMacrotask(0)
  await clickSidebarManageMenuItem('[data-group-by-option="groups:demo:teams/roster"]')
  assert.deepEqual([...container.querySelectorAll('.sidebar-overview-section-title')].map(e => e.textContent), ['Unlinked'])
  await actClick(container.querySelector('.sidebar-topic-actions button'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { group: 'groups:demo:teams/roster' } })
  await actClick(container.querySelector('.sidebar-view-archived-btn'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { bucket: 'archived' } })
  await act(async () => store.updateLive(prev => ({ ...prev, plugins: prev.plugins.map(p => ({ ...p, enabled: false })) })))
  assert.deepEqual(rootIds(container).sort(), [1, 2, 3])
  assert.ok(!container.querySelector('.sidebar-directory'))
})

test('项目主会话在前，按树最近活动排序，只预览五条，搜索与批量处理能覆盖其余成员', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, pluginDocs: { 'demo:teams/roster': {
    ...directory, groups: [{ ...directory.groups[0], mainConversationId: 1 }], byConversation: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, 'a'])),
  } }, conversations: [
    conv({ id: 1, title: 'Design', pinned: true }), conv({ id: 11, title: 'Approval', parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }),
    ...Array.from({ length: 9 }, (_, i) => conv({ id: i + 2, title: `Build ${i + 2}` })), conv({ id: 20, title: 'Outside' }),
  ] })
  const container = await renderList(store)
  assert.deepEqual(rootIds(container), [20])
  const alpha = groupRow(container, 'a')!
  const name = alpha.querySelector<HTMLButtonElement>('.sidebar-directory-name')!
  name.focus()
  await actKey(name, 'ArrowRight')
  assert.ok(document.activeElement === alpha.querySelector('.sidebar-directory-toggle'))
  await actClick(document.activeElement)
  assert.deepEqual(rootIds(container), [1, 2, 10, 9, 8, 20])
  assert.deepEqual(store.getSidebarWorkingSet(), [1, 11, 10, 9, 8, 20])
  const main = findRowByTitle(container, 'Design')
  assert.ok(main.textContent?.includes('Main') && main.querySelector('.sidebar-pin-indicator'))
  await actKey(name, 'ArrowDown')
  assert.ok(document.activeElement === main.querySelector('.nav-open'))
  await actClick(name)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.equal(container.querySelectorAll('[data-conversation-id="1"] .nav-open[aria-current="page"]').length, 1)
  await actClick(alpha.querySelector('.sidebar-directory-more'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a' } })
  await openMenuAndClick(alpha.querySelector('.sidebar-directory-menu'), 'Open Team')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', teamId: 'a' } })
  assert.equal(name.getAttribute('aria-current'), 'page')
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'tools')
  assert.ok(groupRow(container, 'a')?.textContent?.includes('Alpha'))
  assert.deepEqual(rootIds(container).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  await actType(input, 'Build 3')
  assert.deepEqual(rootIds(container), [3])
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: 'Build 3' } })
  await actType(input, 'Approval')
  assert.deepEqual(rootIds(container), [2])
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="2"] .nav-open'))
  await actKey(document.activeElement!, 'ArrowDown')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="11"] .nav-open'))
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  await setSidebarBatchMode(true)
  assert.equal(new Set(rootIds(container)).size, 11)
  assert.equal(rootIds(container).length, 11)
  await actClick(findRowByTitle(container, 'Build 5'))
  await actClick(findRowByTitle(container, 'Build 3'), { shiftKey: true })
  assert.equal(container.querySelectorAll('.sidebar-overview-open[aria-pressed="true"]').length, 3)
  await setSidebarBatchMode(false)
  assert.deepEqual(rootIds(container), [1, 2, 10, 9, 8, 20])
})

test('分组校验主会话归属和可见性，按根树统计需处理数量，分屏焦点不改变左侧入口', async () => {
  const fixture = groupDirectoryFixture()
  const doc = fixture.pluginDocs['demo:teams/roster']
  const directory = (mainConversationId: number) => ({
    ...doc, groups: [{ ...doc.groups[0], mainConversationId }, doc.groups[1]],
    byConversation: { ...doc.byConversation, 3: 'a', 5: 'a', 11: 'a', 12: 'a' },
  })
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES,
    pluginDocs: { 'demo:teams/roster': directory(1) },
    primaryTarget: { kind: 'overview' }, rightTarget: { kind: 'conversation', conversationId: 2 }, focusedPanel: 'split',
    conversations: [conv({ id: 1 }), conv({ id: 11, parentConversationId: 1, status: 'blocked' }),
      conv({ id: 12, parentConversationId: 1, pendingAskCount: 2 }), conv({ id: 2 }),
      conv({ id: 3, status: 'done', unread: true }), conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, status: 'error' })],
  })
  const container = await renderList(store)
  const alpha = groupRow(container, 'a')!
  assert.equal(alpha.querySelector('.sidebar-directory-pending')?.textContent, '2')
  await actClick(alpha.querySelector('.sidebar-directory-new-topic'))
  assert.equal(store.getPrimaryTarget().kind, 'agent')
  await actClick(alpha.querySelector('.sidebar-directory-name'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  await act(async () => { store.actions.openRightConversation(2) })
  await actClick(alpha.querySelector('.sidebar-directory-toggle'))
  await actClick(findRowByTitle(container, '会话 3').querySelector('.nav-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
  for (const invalid of [2, 4, 11, 99]) {
    await act(async () => { store.updateLive(state => ({ ...state, pluginDocs: { 'demo:teams/roster': directory(invalid) } })) })
    await actClick(alpha.querySelector('.sidebar-directory-name'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', teamId: 'a' } })
  }
  await act(async () => { store.updateLive(state => ({ ...state, conversations: [conv({ id: 1, status: 'done', unread: true })] })) })
  assert.ok(!alpha.querySelector('.sidebar-directory-pending'))
})

test('项目名称、默认节点和目录在侧栏、回车总览与批量模式中命中同一批根会话', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, conversations: [
    conv({ id: 1, title: 'Design' }), conv({ id: 2, title: 'Other' }), conv({ id: 3, title: 'Tools review' }),
    conv({ id: 4, title: 'Build', pinned: true }), conv({ id: 11, parentConversationId: 1, title: 'Tools QA' }),
  ] })
  const container = await renderList(store)
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  for (const [query, ids] of [['Alpha', [1, 4]], ['  REMOTE ', [1, 4]], ['/work/tools', [1, 4]], ['tools', [1, 3, 4]]] as const) {
    await actType(input, query)
    assert.ok(groupRow(container, 'a'))
    await actKey(input, 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: query.trim() } })
    await withOverview(store, ({ container: overview }) => {
      assert.equal(overview.querySelectorAll('.overview-card').length, ids.length, query)
      for (const id of ids) assert.ok(cardById(overview, id))
    })
    assert.deepEqual(rootIds(container).sort(), ids)
  }
  await setSidebarBatchMode(true)
  await actType(input, 'Alpha')
  assert.ok(!container.querySelector('.sidebar-directory'))
  assert.deepEqual(rootIds(container).sort(), [1, 4])
  await actClick(findRowByTitle(container, 'Design'))
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: 'tools' } })
  assert.equal(container.querySelectorAll('.sidebar-overview-open[aria-pressed="true"]').length, 1)
})

test('右侧分屏和阅读窗格切换时，最近五项之外的项目跟随首页、待命与子会话焦点', async () => {
  const groups = Array.from({ length: 8 }, (_, i) => ({ id: String(i + 1), label: `Team ${i + 1}` }))
  const home = (teamId: string) => ({ kind: 'screen' as const, pluginId: 'demo:teams', screenId: 'list', params: { teamId } })
  const agent = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: '3' } }
  const child = { kind: 'conversation' as const, conversationId: 11 }
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES,
    pluginDocs: { 'demo:teams/roster': { revision: 1, groups, byConversation: Object.fromEntries(groups.map(g => [g.id, g.id])) } },
    primaryTarget: home('1'), rightTarget: home('2'),
    conversations: [...groups.map(g => conv({ id: Number(g.id) })), conv({ id: 11, parentConversationId: 1, updatedAt: 10 })],
  })
  const container = await renderList(store)
  const current = () => [...container.querySelectorAll('.sidebar-directory-name[aria-current="page"]')].map(el => el.textContent)
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.setFocusedPanel('split'))
  assert.deepEqual(current(), ['Team 2'])
  assert.ok(!groupRow(container, '1'))
  await act(async () => store.actions.openTarget(agent, { split: true }))
  assert.deepEqual(current(), ['Team 3'])
  await act(async () => store.actions.setFocusedPanel('primary'))
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.openTarget(child, { split: true }))
  assert.deepEqual(current(), [])
  assert.ok(groupRow(container, '1')?.querySelector('[data-conversation-id="11"] .nav-open[aria-current="page"]'))
  await act(async () => store.actions.collapseRightStage())
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.createSplitGroup([home('2'), child]))
  assert.equal(store.getPrimaryTarget().kind, 'group')
  const { WorkspacePanes, SplitGroupStage } = await import('../src/shell/WorkspacePanes.js')
  await withStoreRoot(store, <WorkspacePanes><SplitGroupStage /></WorkspacePanes>, async ({ container: stage }) => {
    const [projectPane, conversationPane] = stage.querySelectorAll<HTMLElement>('.workspace-pane-slot')
    await act(async () => projectPane!.focus())
    assert.deepEqual(current(), ['Team 2'])
    await act(async () => conversationPane!.focus())
    assert.ok(!groupRow(container, '2'))
    assert.ok(groupRow(container, '1')?.querySelector('[data-conversation-id="11"] .nav-open[aria-current="page"]'))
    await act(async () => projectPane!.focus())
    assert.deepEqual(current(), ['Team 2'])
    assert.ok(!groupRow(container, '1'))
  }, { tooltip: true })
})

test('最近项目保留焦点和待审批树，置顶菜单支持键盘与右键，定位能重新展开手动收起的项目', async () => {
  const fixture = groupDirectoryFixture()
  const groups = Array.from({ length: 9 }, (_, i) => ({ id: String(i + 1), label: `Team ${i + 1}` }))
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 12 },
    pluginDocs: { 'demo:teams/roster': { revision: 1, groups, byConversation: Object.fromEntries(groups.map(g => [g.id, g.id])) } },
    conversations: [
      ...groups.filter(g => !['6', '7'].includes(g.id)).map(g => conv({ id: Number(g.id) })),
      conv({ id: 11, parentConversationId: 1, updatedAt: 10 }), conv({ id: 12, parentConversationId: 11, updatedAt: 20 }),
      conv({ id: 13, parentConversationId: 2, status: 'blocked', updatedAt: 30 }),
      conv({ id: 6, status: 'done', unread: true }), conv({ id: 7, status: 'working' }),
    ],
  })
  const container = await renderList(store)
  const names = () => [...container.querySelectorAll('.sidebar-directory-name')].map(el => el.textContent)
  assert.deepEqual(names(), ['Team 9', 'Team 8', 'Team 7', 'Team 6', 'Team 5', 'Team 2', 'Team 1'])
  assert.ok(groupRow(container, '6')?.querySelector('[data-tone="done"]'))
  assert.ok(groupRow(container, '7')?.querySelector('[data-tone="working"]'))
  const row = groupRow(container, '1')!
  const name = row.querySelector<HTMLButtonElement>('.sidebar-directory-name')!
  const child = () => row.querySelector('[data-conversation-id="12"] .nav-open')
  assert.ok(child())
  await actClick(row.querySelector('.sidebar-directory-toggle'))
  assert.ok(!child())
  name.focus()
  const click = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 42 })
  await actEvent(name, click)
  assert.ok(click.defaultPrevented && row.querySelector('[data-context-menu-open="true"]'))
  assert.ok(queryByRole(document, 'menuitem', { name: 'Open Team' }))
  await actKey(document.querySelector('[role="menu"]'), 'Escape')
  await flushMacrotask(0)
  assert.ok(document.activeElement === name)
  const pinMenu = row.querySelector('.sidebar-directory-menu')!
  await openMenuAndClick(pinMenu, 'Pin Team')
  // Radix returns focus asynchronously after the pinned row moves to the front.
  await waitForCondition(() => document.activeElement === pinMenu)
  assert.equal(names()[0], 'Team 1')
  assert.ok(!child())
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  assert.ok(child() && document.activeElement === child())
  await openMenuAndClick(row.querySelector('.sidebar-directory-menu'), 'Unpin Team')
  assert.equal(names()[0], 'Team 9')
  await actClick(row.querySelector('.sidebar-directory-toggle'))
  await act(async () => store.actions.openTarget({ kind: 'conversation', conversationId: 11 }))
  assert.ok(row.querySelector('[data-conversation-id="11"]'))
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'Team 3')
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === groupRow(container, '3')?.querySelector('.sidebar-directory-name'))
  await openMenuAndClick(groupRow(container, '3')!.querySelector('.sidebar-directory-menu'), 'Pin Team')
  await actType(input, 'unrelated')
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="11"] .nav-open'))
  assert.equal(names()[0], 'Team 3')
})

test('项目目录变化不锁定列表，空目录可新建，归档和损坏的目录不吞掉成员，项目草稿可找回', async () => {
  const media = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 })
  try {
    const fixture = groupDirectoryFixture()
    const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' }, cwd: '/first' }
    const store = makeTestStore({ ...fixture, pluginDocs: {}, profiles: [{ id: 'coder', name: 'Coder' }], conversations: [conv({ id: 1 }), conv({ id: 2 })],
      actionOverrides: { ensurePluginDoc: async () => undefined },
    })
    const container = await renderList(store)
    const update = (doc: unknown) => act(async () => store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': doc } })))
    assert.deepEqual(rootIds(container), [2, 1])
    await update({ revision: 1, groups: [], byConversation: {} })
    await actClick(buttonByText(container, 'New Team'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', dialog: 'create' } })
    await act(async () => store.actions.openTarget(old))
    await act(async () => { updateStandbyDraft(standbyDraftKey({ panel: 'primary', ...old }), { text: 'previous' }) })
    const directory = fixture.pluginDocs['demo:teams/roster']
    await update(directory)
    await actClick(groupRow(container, 'a')!.querySelector('.sidebar-directory-new-topic'))
    assert.deepEqual(store.getPrimaryTarget(), { ...old, nodeId: 'remote', cwd: '/work/tools' })
    assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
    await act(async () => { await store.getNotices().at(-1)!.action!.onAction() })
    assert.deepEqual(store.getPrimaryTarget(), old)
    await update({ ...directory, groups: directory.groups.map(g => ({ ...g, archived: true })) })
    assert.ok(!groupRow(container, 'a'))
    assert.deepEqual(rootIds(container), [2, 1])
    await update({ ...directory, groups: [null] })
    assert.ok(!container.querySelector('.sidebar-directory'))
    assert.deepEqual(rootIds(container), [2, 1])
  } finally { media.restore() }
})

test('date grouping rolls over when the sidebar updates across local midnight', async () => {
  const beforeMidnight = new Date(2025, 7, 1, 23, 59).getTime()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(beforeMidnight)
  window.localStorage.setItem(SIDEBAR_GROUP_BY_STORAGE_KEY, 'date')
  try {
    const store = makeTestStore({
      profiles: DEFAULT_PROFILES,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv({ id: 1, status: 'idle', createdAt: beforeMidnight, updatedAt: beforeMidnight })],
    })
    const container = await renderList(store)
    const group = () => findRowByTitle(container, '会话 1').closest<HTMLElement>('[data-group-key]')?.dataset.groupKey
    assert.equal(group(), 'date:today')

    clock.mockReturnValue(new Date(2025, 7, 2, 0, 1).getTime())
    await act(async () => { store.actions.setActiveModal({ kind: 'command-palette' }) })
    assert.equal(group(), 'date:yesterday')
  } finally { clock.mockRestore() }
})

test('pinning via row menu, project & date grouping, and trimmed duplicate meta + honest running status', async () => {
  const { patches, restore } = stubConvPatch()
  const now = Date.now()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '个人助理', cwd: '/work/app', updatedAt: now - 1000, createdAt: now - 1000 }),
      conv({ id: 2, title: '后台构建', profileId: 'coder', cwd: '/personal/app', status: 'working', doing: '', pinned: true, updatedAt: now - 2000, createdAt: now - 2000 }),
      conv({ id: 3, title: '昨日调研', profileId: 'coder', cwd: '/solo/docs', updatedAt: now - 86_400_000, createdAt: now - 86_400_000 }),
      conv({ id: 4, title: '个人项目', profileId: 'coder', cwd: '/personal/app', updatedAt: now - 3000, createdAt: now - 3000 }),
    ],
  })
  try {
    const container = await renderList(store)
    assert.equal(container.querySelector<HTMLElement>('.sidebar-overview-section')?.dataset.groupKey, 'pinned')
    const pinnedRow = findRowByTitle(container, '后台构建')
    assert.ok(pinnedRow.classList.contains('sidebar-overview-item-pinned') && pinnedRow.querySelector('.sidebar-pin-indicator') !== null && pinnedRow.querySelector('.sidebar-overview-meta-time')?.textContent?.match(/^[0-9]+s$/) !== null && pinnedRow.querySelector('.conv-activity-line') === null)

    // 空闲且无补充信息的会话单行：标题行内直接带更新时间，不再有第二行元信息
    const dupRow = findRowByTitle(container, '个人助理')
    assert.ok(dupRow.querySelector('.sidebar-overview-meta-profile') === null && dupRow.querySelector('.helmx-working-set-row-head time') !== null && dupRow.querySelector('.helmx-working-set-row-meta') === null)
    // 多角色且未按角色分组时角色名不可推导：空闲行仍以第二行补充角色 + 更新时间
    const quietRole = findRowByTitle(container, '昨日调研')
    assert.ok(quietRole.querySelector('.helmx-working-set-row-meta .sidebar-overview-meta-profile')?.textContent === '编码专员' && quietRole.querySelector('.helmx-working-set-row-meta time') !== null && quietRole.querySelector('.helmx-working-set-row-head time') === null)
    // 活跃会话保留第二行：角色（多角色时不可推导）+ 进度摘要 + 运行计时
    const runningMeta = pinnedRow.querySelector('.helmx-working-set-row-meta')!
    assert.ok(runningMeta.querySelector('.sidebar-overview-meta-profile')?.textContent === '编码专员' && pinnedRow.querySelector('.helmx-working-set-row-head time') === null)

    await openMenuAndClick(dupRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]'), '置顶会话', { clickTrigger: true })
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 1, body: { pinned: true } })

    assert.ok(container.querySelector('.sidebar-group-by-btn') === null && container.querySelector('button.sidebar-batch-toggle') === null && container.querySelector('button.sidebar-locate-btn') === null)
    await clickSidebarManageMenuItem('[data-group-by-option="project"]')
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'project')
    const projLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(['已置顶', 'work/app', 'docs'].every((l) => projLabels.includes(l)))
    await actClick(getByLabel(container, '会话总览', { selector: 'button', exact: true }))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'project' } })

    await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    await clickSidebarManageMenuItem('[data-group-by-option="date"]')
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'date')
    const dateLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(['已置顶', '今天', '昨天'].every((l) => dateLabels.includes(l)))
    await actClick(getByLabel(container, '会话总览', { selector: 'button', exact: true }))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  } finally { restore() }
})

test('inline rename via double-click, menu, and F2 with IME & Escape guards and drawer preservation', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({ locale: 'zh-CN', profiles: DEFAULT_PROFILES, conversations: [conv({ id: 7, title: '旧标题', updatedAt: 9000 })], primaryTarget: { kind: 'conversation', conversationId: 7 } })
  let navigateCount = 0
  try {
    const container = await renderList(store, () => { navigateCount += 1 })
    const openBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    await actDoubleClick(openBtn)
    const input1 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(navigateCount === 0 && input1 !== null && document.activeElement === input1)

    await actType(input1, '新标题草案')
    await actKey(input1, 'Enter', { isComposing: true })
    assert.ok(patches.length === 0 && container.querySelector('input.sidebar-rename-input') !== null)

    await actKey(input1, 'Escape')
    await flushMicrotasks()
    const restoredBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    assert.ok(patches.length === 0 && container.querySelector('input.sidebar-rename-input') === null && document.activeElement === restoredBtn)

    await actKey(restoredBtn, 'F2')
    const input2 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input2 !== null && document.activeElement === input2)
    await actType(input2, '  新会话名称  ')
    await actKey(input2, 'Enter')
    await flushMicrotasks()
    assert.deepEqual(patches, [{ id: 7, body: { title: '新会话名称' } }])

    await openMenuAndClick(findRowByTitle(container, '旧标题').querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]'), '重命名', { exact: true, clickTrigger: true })
    await flushMacrotask(0)
    const input3 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input3 !== null && document.activeElement === input3)
  } finally { restore() }
})

test('locate active conversation uncollapses group, expands tree, clears search, and warns on archived', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 11 },
    conversations: [
      conv({ id: 10, title: '父任务', status: 'idle', updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '深层子任务', status: 'idle', updatedAt: 9100 }),
      conv({ id: 20, title: '归档会话', tags: [ARCHIVED_TAG], updatedAt: 8000 }),
    ],
  })
  const container = await renderList(store)
  const quietToggle = container.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(quietToggle)
  assert.equal(quietToggle.getAttribute('aria-expanded'), 'false')

  let scrolled = false
  HTMLElement.prototype.scrollIntoView = function () { scrolled = true }
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  await flushMicrotasks()
  const childRow = container.querySelector<HTMLElement>('[data-conversation-id="11"]')!
  assert.ok(quietToggle.getAttribute('aria-expanded') === 'true' && childRow?.dataset.located === 'true' && scrolled && document.activeElement === childRow.querySelector('.nav-open'))

  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 20 }) })
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  assert.ok(store.getNotices().some((n) => n.title.includes('已归档')))
  // 管理菜单：无法定位（已归档）时焦点交还菜单触发器
  assert.ok(document.activeElement === container.querySelector('.sidebar-manage-btn'))
})

test('batch organize: Shift+Click range selection, group select toggle, batch pin & mark read', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 2 },
    conversations: [
      conv({ id: 1, title: '任务一', status: 'done', unread: true, updatedAt: 3000 }),
      conv({ id: 2, title: '任务二', status: 'idle', updatedAt: 2000 }),
      conv({ id: 3, title: '任务三', status: 'idle', updatedAt: 1000 }),
    ],
  })
  try {
    const container = await renderList(store)
    await setSidebarBatchMode(true)
    assert.ok(container.querySelector<HTMLButtonElement>('.sidebar-manage-btn')?.classList.contains('is-active') === true)
    const groupChecks = [...container.querySelectorAll<HTMLButtonElement>('.sidebar-group-batch-check')]
    assert.ok(groupChecks.length >= 2)
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 2 项'))
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 0 项'))

    await actClick(findRowByTitle(container, '任务一'))
    await actClick(findRowByTitle(container, '任务三'), { shiftKey: true })
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 3 项'))

    await actClick(buttonByText(container.querySelector<HTMLElement>('.sidebar-batch-quick-actions')!, /置顶 \(3\)/))
    await flushMicrotasks()
    assert.equal(patches.filter((p) => p.body.pinned === true).length, 3)

    await setSidebarBatchMode(false)
    assert.ok(container.querySelector('.sidebar-batch-bar') === null)
    await setSidebarBatchMode(true)
    await actClick(findRowByTitle(container, '任务一'))
    await actClick(buttonByText(container.querySelector('.sidebar-batch-quick-actions')!, /标为已读 \(1\)/))
    await flushMicrotasks()
    assert.ok(patches.some((p) => p.id === 1 && p.body.unread === false))
  } finally { restore() }
})

test('hover preview tooltip preserves button title attribute and shows conversation context', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 50 },
    conversations: [conv({ id: 50, title: '预览测试会话', profileId: 'coder', nodeId: 'gpu-1', cwd: '/repo/preview', model: 'anthropic/claude-sonnet-4', completionSeq: 3 })],
  })
  const container = await renderList(store)
  assert.equal(container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="预览测试会话"]')!.getAttribute('title'), '预览测试会话')
  const row = findRowByTitle(container, '预览测试会话')
  await actHover(row)
  await waitForCondition(() => document.body.querySelector('.sidebar-hover-preview-tooltip .conversation-preview-card') !== null, 1500)
  const card = document.body.querySelector('.sidebar-hover-preview-tooltip .conversation-preview-card')!
  assert.ok(card.textContent?.includes('#50') && card.textContent?.includes('/repo/preview') && card.textContent?.includes('anthropic/claude-sonnet-4'))
})

test('touch gestures: long-press opens quick menu without click leak; left-swipe archives, right-swipe pins', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '会话一', updatedAt: 2000 }), conv({ id: 2, title: '触屏目标会话', updatedAt: 1000 })],
  })
  let navigateCount = 0
  try {
    const container = await renderList(store, () => { navigateCount += 1 })
    const row = findRowByTitle(container, '触屏目标会话')
    assert.equal(row.getAttribute('data-swipe-ignore'), 'true')

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      await touch(row, 'touchstart', 140, 120)
      act(() => vi.advanceTimersByTime(ROW_LONG_PRESS_DELAY_MS))
      await touch(row, 'touchend', 140, 120)
      const menu = queryByRole(document.body, 'menu')!
      assert.ok(row.getAttribute('data-context-menu-open') === 'true' && menu !== null)
      await actClick(row)
      assert.equal(navigateCount, 0)
      await actKey(menu, 'Escape')
      act(() => vi.advanceTimersByTime(ROW_TOUCH_CLICK_SUPPRESS_MS))
      assert.ok(queryByRole(document.body, 'menu') === null)
    } finally { vi.useRealTimers() }

    await touch(row, 'touchstart', 160, 120)
    await touch(row, 'touchmove', 130, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left') !== null)
    await touch(row, 'touchend', 130, 121)
    assert.equal(patches.length, 0)

    await touch(row, 'touchstart', 80, 120)
    await touch(row, 'touchmove', 190, 122)
    assert.ok(container.querySelector('.sidebar-swipe-right.is-ready') !== null)
    await touch(row, 'touchend', 190, 122)
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 2, body: { pinned: true } })

    await touch(row, 'touchstart', 200, 120)
    await touch(row, 'touchmove', 90, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left.is-ready') !== null)
    await touch(row, 'touchend', 90, 121)
    await flushMicrotasks()
    assert.deepEqual(patches[1], { id: 2, body: { tags: [ARCHIVED_TAG] } })
    assert.equal(store.getNotices().find((n) => n.tag === 'archive-single:2')?.action?.label, '撤销')
  } finally { restore() }
})

test('idle rows are single-line; role label only when ambiguous; remote node kept on attention rows; local node hidden in hover preview', async () => {
  const single = makeTestStore({
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'profile' },
    conversations: [
      conv({ id: 1, title: '唯一的安静会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 2, title: '唯一角色在跑', status: 'working', doing: 'thinking...', updatedAt: 6000 }),
      conv({ id: 3, title: '未读完的会话', status: 'done', unread: true, updatedAt: 7000 }),
    ],
  } as never)
  try {
    const container = await renderList(single)
    assert.ok(container.querySelector('.sidebar-overview-meta-profile') === null)
    for (const title of ['唯一的安静会话', '未读完的会话']) {
      const row = findRowByTitle(container, title)
      assert.ok(row.querySelector('.helmx-working-set-row-meta') === null && row.querySelector('.helmx-working-set-row-head time') !== null, title)
    }
    const unreadRow = findRowByTitle(container, '未读完的会话')
    assert.ok(unreadRow.querySelector('.helmx-working-set-row-head-meta .sidebar-status-slot .status-dot-done') !== null && unreadRow.querySelector('.helmx-working-set-row-head-meta-actions-only') === null)
    const runningRow = findRowByTitle(container, '唯一角色在跑')
    // A running root with no role, node or timer collapses to a single line: no live activity row, no second meta line.
    assert.ok(runningRow.querySelector('.conv-activity-line') === null && runningRow.querySelector('.helmx-working-set-row-meta') === null && runningRow.querySelector('.sidebar-overview-head-meta .status-dot-working') !== null)
  } finally { single.dispose() }

  const multi = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 5 },
    conversations: [
      conv({ id: 4, title: '远端出错会话', profileId: 'coder', nodeId: 'gpu-1', status: 'error', lastError: 'boom', updatedAt: 9000 }),
      conv({ id: 5, title: '本地空闲会话', profileId: 'coder', updatedAt: 8000 }),
      conv({ id: 6, title: '有子会话的空闲根', profileId: 'coder', updatedAt: 7000 }),
      conv({ id: 61, parentConversationId: 6, title: '安静的子会话', updatedAt: 7100 }),
    ],
  })
  const container = await renderList(multi)
  const errRow = findRowByTitle(container, '远端出错会话')
  assert.ok(errRow.querySelector('.helmx-working-set-row-meta .sidebar-overview-meta-node')?.textContent === '@gpu-1' && errRow.querySelector('.sidebar-overview-meta-err') !== null)
  const localRow = findRowByTitle(container, '本地空闲会话')
  assert.ok(localRow.querySelector('.sidebar-overview-meta-node') === null && localRow.querySelector('.helmx-working-set-row-meta') === null && localRow.querySelector('.sidebar-overview-meta-profile') === null)
  // 子会话折叠保留在单行标题行
  const treeRow = findRowByTitle(container, '有子会话的空闲根')
  assert.ok(treeRow.querySelector('.helmx-working-set-row-head-meta .sidebar-overview-desc-toggle') !== null && treeRow.querySelector('.helmx-working-set-row-meta') === null)
  await actClick(treeRow.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')!)
  assert.ok(container.querySelector('[data-conversation-id="61"]') !== null)

  // 悬停预览：本机不再是常驻信息，远程节点仍可见
  await actHover(localRow)
  await waitForCondition(() => document.body.querySelector('.sidebar-hover-preview-tooltip .conversation-preview-card') !== null, 1500)
  assert.ok(!document.body.querySelector('.sidebar-hover-preview-tooltip .conversation-preview-card')!.textContent!.includes('本机'))
})

test('desktop double-click sequence: preceding clicks never mutate wrong conversation even on unread_done or cross-row rename', async () => {
  const firstPatchGate = deferred<void>()
  let patchCount = 0
  const { patches, restore } = stubConvPatch(async () => {
    patchCount += 1
    if (patchCount === 1) await firstPatchGate.promise
  })
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '当前激活会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 7, title: '未读会话七', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 8, title: '未读会话八', status: 'done', unread: true, createdAt: 8000, updatedAt: 8000 }),
    ],
  })
  try {
    const container = await renderList(store)
    const slot0 = () => container.querySelectorAll<HTMLButtonElement>('[data-group-key="bucket:unread_done"] button.sidebar-overview-open')[0]!
    assert.equal(slot0().getAttribute('title'), '未读会话七')

    await actClick(slot0())
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    assert.ok(container.querySelector('input.sidebar-rename-input') === null && patches.length === 0)
    await act(async () => {
      store.updateLive((s) => ({ ...s, conversations: s.conversations.map((c) => c.id === 7 ? { ...c, unread: false, stateChangeSeq: c.stateChangeSeq + 1 } : c) }))
    })
    assert.ok(container.querySelector('.sidebar-overview-item-unread_done[data-conversation-id="7"]') !== null && slot0().getAttribute('title') === '未读会话七')

    await actClick(slot0())
    assert.ok(container.querySelector('input.sidebar-rename-input') === null && patches.length === 0 && slot0().getAttribute('title') === '未读会话七')
    await actDoubleClick(slot0())
    const input7 = container.querySelector<HTMLInputElement>('[data-conversation-id="7"] input.sidebar-rename-input')!
    assert.ok(input7 !== null && document.activeElement === input7 && container.querySelector('[data-conversation-id="8"] input.sidebar-rename-input') === null)

    await actType(input7, '已重命名七')
    const btn8 = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="未读会话八"]')!
    await act(async () => { input7.blur(); btn8.focus() })
    await actClick(btn8)
    await actClick(btn8)
    await actDoubleClick(btn8)
    assert.equal(container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')?.disabled, false)

    firstPatchGate.resolve()
    await waitForCondition(() => patches.length === 1)
    assert.deepEqual(patches, [{ id: 7, body: { title: '已重命名七' } }])
    assert.equal(container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')?.disabled, false)
  } finally { firstPatchGate.resolve(); restore() }
})

test('App mobile drawer swipe-left archive keeps Undo toast reachable and restores on Undo', async () => {
  const [origMatchMedia, origWidth, origHeight, origHash] = [window.matchMedia, window.innerWidth, window.innerHeight, window.location.hash]
  const hd = window as Window & { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  let pushSse: ((chunk: Uint8Array) => void) | null = null

  hd.happyDOM?.setViewport?.({ width: 390, height: 800 })
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((media: string) => ({ matches: media.includes('max-width'), media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')
  resetStandbyDrafts()

  const conv1 = conv({ id: 1, title: '激活对话', updatedAt: 2000 })
  const conv2 = conv({ id: 2, title: '待归档会话', stateChangeSeq: 4, updatedAt: 1000 })
  const fetchStub = stubFetchJson([
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    {
      match: '/api/events',
      respond: ({ signal }: RecordedFetchCall) => new Response(
        hangingEventStream((send) => {
          pushSse = send
          send(encoder.encode(makeSnapshotFrame({ bootId: 'mobile-swipe-boot', seq: 1, conversations: [conv1, conv2] })))
        }, { signal }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    },
    { match: '/api/profiles', respond: DEFAULT_PROFILES },
    {
      match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
      respond: ({ url, json }: RecordedFetchCall) => {
        const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
        const body = (json ?? {}) as Record<string, unknown>
        patches.push({ id, body })
        const updated = { ...conv2, ...body, stateChangeSeq: patches.length === 1 ? 5 : 6 }
        pushSse?.(encoder.encode(`event: conversation.upsert\ndata: ${JSON.stringify({ seq: patches.length + 1, event: { type: 'conversation.upsert', conversation: updated } })}\n\n`))
        return updated
      },
    },
  ], { fallback: [] })

  try {
    const mobileRoot = await mountDomRoot(e(App, { connectionBannerDelayMs: 60_000 }))
    try {
      await waitForCondition(() => mobileRoot.container.querySelector('.mobile-nav-toggle') !== null)
      await actClick(mobileRoot.container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!)
      await waitForCondition(() => findRowByTitle(mobileRoot.container, '待归档会话') !== null)

      const row = findRowByTitle(mobileRoot.container, '待归档会话')
      await touch(row, 'touchstart', 210, 140)
      await touch(row, 'touchmove', 90, 141)
      await touch(row, 'touchend', 90, 141)
      await flushMicrotasks()
      assert.equal(patches[0]?.id, 2)
      assert.deepEqual(patches[0]?.body.tags, [ARCHIVED_TAG])
      assert.ok(mobileRoot.container.querySelector('.helmx-shell')!.classList.contains('sidebar-open'))

      const toastOverlay = mobileRoot.container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('button.toast-custom-action-btn')!
      assert.ok(undoBtn !== null && (undoBtn.textContent?.includes('Undo') || undoBtn.textContent?.includes('撤销')))
      await act(async () => { undoBtn.focus() })
      const focusableWhileDrawerOpen = document.activeElement === undoBtn
      await actClick(undoBtn)
      await flushMicrotasks()
      assert.equal(patches.length, 2)
      assert.deepEqual(patches[1]?.body.tags, [])
      assert.ok(toastOverlay.getAttribute('aria-hidden') === null && !toastOverlay.hasAttribute('inert') && focusableWhileDrawerOpen)
    } finally { mobileRoot.unmount() }
  } finally {
    resetStandbyDrafts(); fetchStub.restore()
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true })
    hd.happyDOM?.setViewport?.({ width: origWidth, height: origHeight })
    window.history.replaceState(null, '', origHash || '#')
  }
})
