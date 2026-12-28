import './helpers/register-happy-dom.js'
import { shellConversation, zhShellProfiles } from './helpers/shell-catalog.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { ROW_LONG_PRESS_DELAY_MS, ROW_TOUCH_CLICK_SUPPRESS_MS } from '../src/shell/sidebar-gesture-model.js'
import {
  actClick, actEvent, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks,
  mockMatchMedia, resetHappyDom, waitForCondition,
} from './helpers/dom-harness.js'
import {
  actDoubleClick, actHover, actTouch, getByRole, openMenuAndClick, queryByRole,
} from './helpers/dom-interactions.js'
import { getStandbyFocusRequest } from '../src/conversation/standby-focus.js'
import { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeTestStore } from './helpers/fixtures.js'
import { cardById, groupDirectoryFixture, withOverview } from './helpers/overview-harness.js'
import { withMobileApp } from './helpers/mobile-app.js'
import { sendEvent } from './helpers/shell-api.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createShellRoot } = await import('./helpers/shell-root.js')
const { SidebarConversationBrowser, SidebarScopeTabs } = await import('../src/shell/SidebarConversationGroups.js')
const { useSidebarNavigation } = await import('../src/shell/use-sidebar-navigation.js')
const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')

const DEFAULT_PROFILES: Profile[] = zhShellProfiles()
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  shellConversation({ model: 'openai/gpt-5', ...partial })

function ConnectedList({ onNavigate }: { onNavigate?: () => void }): React.ReactElement {
  const store = useHelmxStore()
  const { background, viewedConversationIds } = useGlobalAttention()
  const navigation = useSidebarNavigation(store.primaryTarget)
  const props = { store, background, viewedConversationIds, onNavigate, navigation }
  return <>{!!navigation.directories.length && <SidebarScopeTabs {...props} />}<SidebarConversationBrowser {...props} /></>
}

const { render, dispose } = createShellRoot()
const renderList = (store: HelmxExternalStore, onNavigate?: () => void) => render(store, <ConnectedList onNavigate={onNavigate} />, true)

afterEach(() => {
  dispose()
  resetStandbyDrafts()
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

const tab = (container: HTMLElement, index: number) => container.querySelectorAll<HTMLButtonElement>('.sidebar-scope-tabs [role="tab"]')[index]!
const enter = async (container: HTMLElement, id: string) => {
  await actClick(tab(container, 1))
  await actClick(groupRow(container, id)!.querySelector('.sidebar-directory-browse'))
}

test('独立会话与项目列表互斥，下钻不导航，项目名、项目操作与归档按目标范围打开', async () => {
  const fixture = groupDirectoryFixture()
  Object.assign(fixture.uiContributions[0]!.spec.conversationGroups, { homeParams: { tab: 'home' }, links: [{ icon: 'settings', label: 'Team settings', params: { dialog: 'settings' } }] })
  const open = vi.fn()
  const navigate = vi.fn()
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 1 }), conv({ id: 11, parentConversationId: 1, status: 'blocked' }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 4, tags: [ARCHIVED_TAG] })],
    actionOverrides: { openTarget: open },
  })
  const container = await renderList(store, navigate)
  assert.deepEqual(rootIds(container), [3])
  assert.equal(tab(container, 1).querySelector('.sidebar-directory-pending')?.textContent, '1')
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { scope: 'independent', fixed: '1' } })
  assert.equal(container.querySelector('.sidebar-view-all-btn')?.textContent, 'All independent conversations')
  await actClick(buttonByText(container, 'Global overview'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview' })
  await actClick(tab(container, 1))
  assert.deepEqual(rootIds(container), [])
  assert.deepEqual(store.getSidebarWorkingSet(), [])
  assert.ok(!groupRow(container, 'c'))
  const screen = { kind: 'screen', pluginId: 'demo:teams', screenId: 'list' }
  await actClick(buttonByText(container, 'New Team'))
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all', dialog: 'create' } })
  await openMenuAndClick(container.querySelector('.sidebar-directory-manage'), 'Archived (1)')
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all', archived: '1' } })
  await openMenuAndClick(groupRow(container, 'a')!.querySelector('.sidebar-directory-menu'), 'View all conversations')
  const overview = { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a', fixed: '1' } }
  assert.deepEqual(open.mock.lastCall?.[0], overview)
  navigate.mockClear()
  await actClick(groupRow(container, 'a')!.querySelector('.sidebar-directory-name'))
  assert.equal(navigate.mock.calls.length, 1)
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'home', teamId: 'a' } })
  await actClick(container.querySelector('.sidebar-directory-back'))
  await actClick(groupRow(container, 'a')!.querySelector('.sidebar-directory-browse'))
  assert.equal(navigate.mock.calls.length, 1)
  assert.equal(container.querySelector('.sidebar-view-all-btn')?.textContent, 'All Team conversations')
  assert.deepEqual(rootIds(container), [1])
  assert.deepEqual(store.getSidebarWorkingSet(), [11])
  const alpha = groupRow(container, 'a')!
  await actClick(alpha.querySelector('.sidebar-directory-name'))
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'home', teamId: 'a' } })
  await openMenuAndClick(alpha.querySelector('.sidebar-directory-menu'), 'Team settings')
  assert.deepEqual(open.mock.lastCall?.[0], { ...screen, params: { tab: 'all', teamId: 'a', dialog: 'settings' } })
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(open.mock.lastCall?.[0], overview)
  await actClick(buttonByText(container, 'Global overview'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview' })
  await act(async () => store.updateLive(prev => ({ ...prev, plugins: prev.plugins.map(p => ({ ...p, enabled: false })) })))
  assert.deepEqual(rootIds(container).sort(), [1, 2, 3])
  assert.ok(!container.querySelector('.sidebar-scope-tabs, .sidebar-directory-heading'))
})

async function filterByProfile(container: HTMLElement, role: string) {
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  await actClick(getByRole(container, 'combobox', { name: 'Filter by agent' }))
  await actClick(getByRole(document.body, 'option', { name: role }))
}

test('角色筛选按根会话匹配，保留各范围的关键字并传给总览，定位能清除冲突条件', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 1 }), conv({ id: 4, profileId: 'coder', title: 'Deploy' }),
      conv({ id: 3, pinned: true }), conv({ id: 5, profileId: 'coder' }),
      conv({ id: 6, parentConversationId: 5, title: 'Deploy report' }), conv({ id: 7, profileId: 'coder' })],
  })
  const container = await renderList(store)
  await filterByProfile(container, '编码专员')
  assert.deepEqual(rootIds(container), [7, 5])
  await actType(container.querySelector<HTMLInputElement>('.sidebar-search-input')!, 'Deploy')
  assert.deepEqual(rootIds(container), [6])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'independent', fixed: '1', profile: 'coder', q: 'Deploy' } })
  await enter(container, 'a')
  assert.deepEqual(rootIds(container), [4, 1])
  await filterByProfile(container, '个人助理')
  assert.deepEqual(rootIds(container), [1])
  await actKey(container.querySelector<HTMLInputElement>('.sidebar-search-input')!, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a', fixed: '1', profile: 'assistant' } })
  act(() => store.actions.openTarget('conversation:3'))
  assert.deepEqual(rootIds(container), [6])
  await actClick(container.querySelector('[data-sidebar-action="locate"]'))
  assert.deepEqual(rootIds(container), [3, 7, 5])
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="3"] .nav-open'))
})

test('收起筛选保留条件，新话题优先选中筛选角色，固定总览与侧栏同步清除', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 3 }), conv({ id: 5, profileId: 'coder', title: 'Release plan' }), conv({ id: 6, profileId: 'coder', title: 'Release notes' }),
      conv({ id: 1 }), conv({ id: 4, profileId: 'coder' })],
  })
  const container = await renderList(store)
  const toggle = () => actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = () => container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  const newTopic = () => actClick(container.querySelector('.sidebar-new-topic-btn'))
  const chips = () => [...container.querySelectorAll('.sidebar-filter-chips button')].map(el => el.textContent)
  await filterByProfile(container, '编码专员')
  await actType(input(), 'Release')
  await toggle()
  assert.deepEqual(chips(), ['编码专员', 'Release'])
  await newTopic()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
  await actClick(buttonByText(container.querySelector('.sidebar-filter-chips')!, 'Release'))
  assert.deepEqual(chips(), ['编码专员'])
  await toggle()
  await actType(input(), 'missing')
  assert.deepEqual(rootIds(container), [])
  await actClick(buttonByText(container, 'Clear filter'))
  assert.deepEqual(rootIds(container), [6, 5, 3])
  assert.ok(document.activeElement === input())
  await toggle()
  await filterByProfile(container, '编码专员')
  await actType(input(), 'Release')
  await actKey(input(), 'Enter')
  const params = { scope: 'independent', fixed: '1' }
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { ...params, profile: 'coder', q: 'Release' } })
  await withOverview(store, async ({ container: overview }) => {
    await actType(input(), 'notes')
    assert.equal(overview.querySelector<HTMLInputElement>('.overview-search-box input')?.value, 'notes')
    await actClick(overview.querySelector('.overview-clear-filters-inline'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params })
    assert.equal(input().value, '')
  })
  act(() => store.actions.openTarget('conversation:3'))
  assert.deepEqual(rootIds(container), [6, 5, 3])
  await enter(container, 'a')
  await filterByProfile(container, '个人助理')
  await newTopic()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', nodeId: 'remote', cwd: '/work/tools', draftScope: { pluginId: 'demo:teams', id: 'a' } })
})

test('总览与侧栏比较实际新建目标，显式选中默认角色也视为相同', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'overview', params: { profile: 'assistant' } }, conversations: [conv({ id: 3 }), conv({ id: 5, profileId: 'coder' })] })
  const container = await renderList(store)
  const same = () => container.querySelector('.sidebar-new-topic-btn')!.classList.contains('is-overview-topic')
  assert.ok(same())
  await filterByProfile(container, '编码专员')
  assert.ok(!same())
  act(() => store.actions.setScreenParams({ profile: 'coder' }))
  assert.ok(same())
  await enter(container, 'a')
  assert.ok(!same())
  act(() => store.actions.setScreenParams({ scope: 'groups:demo:teams/roster/a' }))
  assert.ok(same())
})

test('筛选的角色不能新建时提示并提供其他可用角色，避免误用另一个角色', async () => {
  const store = makeTestStore({ profiles: [DEFAULT_PROFILES[0]!], primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1 }), conv({ id: 2, profileId: 'gone' })] })
  const container = await renderList(store)
  await filterByProfile(container, 'gone')
  await flushMacrotask()
  await actClick(container.querySelector('.sidebar-new-topic-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.match(store.getNotices().at(-1)?.title ?? '', /@gone/)
  const alternate = () => document.querySelector('[role="option"][data-profile-id="assistant"]')
  await waitForCondition(() => alternate() !== null)
  await actClick(alternate())
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
})

test('按角色和编号查找会话时，孙会话的审批不会接管根行与总览卡片的跳转', async () => {
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, conversations: [
    conv({ id: 1, title: 'Release' }), conv({ id: 2, parentConversationId: 1 }),
    conv({ id: 3, parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }), conv({ id: 4, profileId: 'coder' }),
  ] })
  const container = await renderList(store)
  const openRoot = () => actClick(container.querySelector('[data-conversation-id="1"] .nav-open'))
  const current = () => store.getPrimaryTarget()
  await openRoot()
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 3 })
  act(() => store.actions.openTarget('conversation:4'))
  await filterByProfile(container, '个人助理')
  assert.deepEqual(store.getSidebarWorkingSet(), [1])
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, '#1')
  await openRoot()
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getSidebarWorkingSet(), [1])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  await withOverview(store, async ({ container: overview }) => {
    await actClick(cardById(overview, 1))
    assert.deepEqual(current(), { kind: 'conversation', conversationId: 1 })
  })
  await actType(input, '#2')
  await actClick(container.querySelector('[data-conversation-id="2"] .nav-open'))
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 2 })
  await actType(input, '#3')
  assert.deepEqual(store.getSidebarWorkingSet(), [3])
  await actKey(input, 'Enter')
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 3 })
})

test('置顶独立分组，最近仅列八条，搜索、当前会话和项目总览可到达范围内其余会话', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, pluginDocs: { 'demo:teams/roster': {
    ...directory, groups: [directory.groups[0]], byConversation: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, 'a'])),
  } }, conversations: [
    conv({ id: 1, title: 'Design', pinned: true }), conv({ id: 13, title: 'Approval', parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }),
    ...Array.from({ length: 11 }, (_, i) => conv({ id: i + 2, title: `Build ${i + 2}` })), conv({ id: 20, title: 'Outside' }),
  ] })
  const container = await renderList(store)
  await enter(container, 'a')
  const ids = [1, 2, 12, 11, 10, 9, 8, 7, 6, 5]
  assert.deepEqual(rootIds(container), ids)
  const pinned = findRowByTitle(container, 'Design')
  assert.ok(pinned.querySelector('.sidebar-pin-indicator'))
  await actClick(pinned.querySelector('.nav-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'Build')
  assert.equal(rootIds(container).length, 11)
  await actType(input, 'Build 3')
  assert.deepEqual(rootIds(container), [3])
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: 'Build 3', fixed: '1', scope: 'groups:demo:teams/roster/a' } })
  await actType(input, 'Approval')
  assert.deepEqual(rootIds(container), [13])
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="13"] .nav-open'))
  await actKey(input, 'Escape')
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  assert.deepEqual(rootIds(container), ids)
  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 3 }) })
  assert.deepEqual(rootIds(container), [...ids, 3])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a', fixed: '1' } })
  await withOverview(store, ({ container: overview }) => {
    assert.equal(overview.querySelectorAll('.overview-card').length, 12)
    assert.ok(cardById(overview, 3) && !cardById(overview, 20))
  })
  await actClick(tab(container, 0))
  assert.deepEqual(rootIds(container), [20])
  await actClick(tab(container, 1))
  assert.deepEqual(rootIds(container), ids)
})

test('按根树统计两侧提醒，右侧对照不改变新话题范围', async () => {
  const fixture = groupDirectoryFixture()
  const doc = fixture.pluginDocs['demo:teams/roster']
  const directory = {
    ...doc,
    byConversation: { ...doc.byConversation, 3: 'a', 5: 'a', 11: 'a', 12: 'a' },
  }
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES,
    pluginDocs: { 'demo:teams/roster': directory },
    primaryTarget: { kind: 'overview' }, rightTarget: { kind: 'conversation', conversationId: 2 }, focusedPanel: 'split',
    conversations: [conv({ id: 1 }), conv({ id: 11, parentConversationId: 1, status: 'blocked' }),
      conv({ id: 12, parentConversationId: 1, pendingAskCount: 2 }), conv({ id: 2 }), conv({ id: 6, status: 'working' }),
      conv({ id: 3, status: 'done', unread: true }), conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, status: 'error' })],
  })
  const container = await renderList(store)
  assert.ok(tab(container, 0).querySelector('[data-tone="working"]'))
  assert.equal(tab(container, 1).querySelector('.sidebar-directory-pending')?.textContent, '2')
  await actClick(tab(container, 1))
  const alpha = groupRow(container, 'a')!
  assert.equal(alpha.querySelector('.sidebar-directory-pending')?.textContent, '2')
  await actClick(alpha.querySelector('.sidebar-directory-name'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a', fixed: '1' } })
  await actClick(container.querySelector('.sidebar-new-topic-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder', nodeId: 'remote', cwd: '/work/tools', draftScope: { pluginId: 'demo:teams', id: 'a' } })
  await act(async () => { store.actions.openRightConversation(2) })
  assert.ok(groupRow(container, 'a'))
  await actClick(findRowByTitle(container, '会话 3').querySelector('.nav-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
  assert.deepEqual(rootIds(container).sort(), [1, 3, 5])
  await actClick(tab(container, 0))
  await actClick(container.querySelector('.sidebar-new-topic-btn'))
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'agent' && !target.draftScope)
})

test('各范围独立记住筛选、折叠和滚动，独立会话的搜索结果与总览一致', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, conversations: [
    conv({ id: 1, title: 'Design' }), conv({ id: 2, title: 'Other' }), conv({ id: 3, title: 'Tools review' }),
    conv({ id: 4, title: 'Build', pinned: true }), conv({ id: 11, parentConversationId: 1, title: 'Tools QA' }),
  ] })
  const container = await renderList(store)
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = () => container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input(), 'tools')
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: 'tools', scope: 'independent', fixed: '1' } })
  await withOverview(store, ({ container: overview }) => {
    assert.equal(overview.querySelectorAll('.overview-card').length, 1)
    assert.ok(cardById(overview, 3))
  })
  assert.deepEqual(rootIds(container), [3])
  await enter(container, 'a')
  await actClick(container.querySelector('[data-group-key="bucket:quiet"] .sidebar-overview-section-toggle'))
  assert.deepEqual(rootIds(container), [4])
  await actClick(container.querySelector('.sidebar-directory-back'))
  await actClick(groupRow(container, 'b')!.querySelector('.sidebar-directory-browse'))
  assert.deepEqual(rootIds(container), [2])
  await actClick(container.querySelector('.sidebar-directory-back'))
  await actClick(groupRow(container, 'a')!.querySelector('.sidebar-directory-browse'))
  assert.ok(container.querySelector('[data-group-key="bucket:quiet"] [aria-expanded="false"]'))
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  await actType(input(), 'Build')
  const scroller = () => container.querySelector<HTMLElement>('.sidebar-working-set-scroll')!
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
  try {
    scroller().scrollTop = 126
    await actEvent(scroller(), new Event('scroll'))
    await actClick(tab(container, 0))
    assert.equal(input().value, 'tools')
    assert.equal(scroller().scrollTop, 0)
    await actClick(tab(container, 1))
    assert.equal(input().value, 'Build')
    assert.deepEqual(rootIds(container), [4])
    assert.equal(scroller().scrollTop, 126)
  } finally { height.mockRestore() }
})

test('切换主标签与成员归属时跟随首页、待命与子会话，右侧焦点不抢范围', async () => {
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
  const current = () => [...container.querySelectorAll('.sidebar-directory-heading .sidebar-directory-name')].map(el => el.textContent)
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.setFocusedPanel('split'))
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.openTarget(agent, { split: true }))
  assert.deepEqual(current(), ['Team 1'])
  await act(async () => store.actions.openTarget(agent))
  assert.deepEqual(current(), ['Team 3'])
  await act(async () => store.actions.openTarget(child))
  assert.deepEqual(current(), ['Team 1'])
  const move = (id?: string) => act(async () => store.updateLive(s => ({ ...s, pluginDocs: { 'demo:teams/roster': { revision: 2, groups, byConversation: id ? { 1: id } : {} } } })))
  await move('3')
  assert.deepEqual(current(), ['Team 3'])
  await move()
  assert.deepEqual(current(), [])
  assert.ok(rootIds(container).includes(1))
  await move('1')
  assert.deepEqual(current(), ['Team 1'])
  assert.ok(container.querySelector('[data-conversation-id="11"] .nav-open[aria-current="page"]'))
})

test('侧栏保留并定位最近八条之外的当前会话', async () => {
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: Array.from({ length: 12 }, (_, index) => conv({ id: index + 1, updatedAt: index + 1 })),
  })
  const container = await renderList(store)
  assert.ok(rootIds(container).includes(1))
  await actClick(container.querySelector('[data-sidebar-action="locate"]'))
  assert.equal(document.activeElement?.closest('[data-conversation-id]')?.getAttribute('data-conversation-id'), '1')
})

test('完整项目目录展示跨范围状态，支持置顶、键盘筛选与右键', async () => {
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
  assert.ok(container.querySelector('[data-conversation-id="12"] .nav-open'))
  await actClick(container.querySelector('.sidebar-directory-back'))
  const names = () => [...container.querySelectorAll('.sidebar-directory-name')].map(el => el.textContent)
  assert.deepEqual(names(), groups.map(group => group.label).reverse())
  assert.ok(groupRow(container, '6')?.querySelector('[data-tone="done"]'))
  assert.ok(groupRow(container, '7')?.querySelector('[data-tone="working"]'))
  const row = groupRow(container, '1')!
  const name = row.querySelector<HTMLButtonElement>('.sidebar-directory-name')!
  name.focus()
  const click = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 42 })
  await actEvent(name, click)
  assert.ok(click.defaultPrevented && row.matches('[data-context-menu-open="true"]'))
  assert.ok(queryByRole(document, 'menuitem', { name: 'View all conversations' }))
  await actKey(document.querySelector('[role="menu"]'), 'Escape')
  await flushMacrotask(0)
  assert.ok(document.activeElement === name)
  await openMenuAndClick(row.querySelector('.sidebar-directory-menu'), 'Pin Team')
  assert.equal(names()[0], 'Team 1')
  await openMenuAndClick(groupRow(container, '1')!.querySelector('.sidebar-directory-menu'), 'Unpin Team')
  assert.equal(names()[0], 'Team 9')
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search input')!
  await actType(input, 'Team 3')
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === groupRow(container, '3')?.querySelector('.sidebar-directory-name'))
  await actClick(document.activeElement)
  assert.deepEqual(rootIds(container), [3])
  await actClick(container.querySelector('.sidebar-directory-back'))
  assert.deepEqual(names(), ['Team 3'])
})

test('空目录可新建，加载中和损坏的目录不会误判独立会话，项目草稿可找回', async () => {
  const media = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 })
  try {
    const fixture = groupDirectoryFixture()
    const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' }, cwd: '/first' }
    const store = makeTestStore({ ...fixture, pluginDocs: {}, profiles: [{ id: 'coder', name: 'Coder' }], conversations: [conv({ id: 1 }), conv({ id: 2 })],
      actionOverrides: { ensurePluginDoc: async () => undefined },
    })
    const container = await renderList(store)
    const update = (doc: unknown) => act(async () => store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': doc } })))
    assert.deepEqual(rootIds(container), [])
    await update({ revision: 1, groups: [], byConversation: {} })
    await actClick(tab(container, 1))
    await actClick(buttonByText(container, 'New Team'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', dialog: 'create' } })
    await act(async () => store.actions.openTarget(old))
    await act(async () => { updateStandbyDraft(standbyDraftKey({ panel: 'primary', ...old }), { text: 'previous' }) })
    const directory = fixture.pluginDocs['demo:teams/roster']
    await update(directory)
    await actClick(container.querySelector('.sidebar-new-topic-btn'))
    assert.deepEqual(store.getPrimaryTarget(), { ...old, nodeId: 'remote', cwd: '/work/tools' })
    assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
    await act(async () => { await store.getNotices().at(-1)!.action!.onAction() })
    assert.deepEqual(store.getPrimaryTarget(), old)
    await update({ ...directory, groups: directory.groups.map(g => ({ ...g, archived: true })) })
    assert.ok(!container.querySelector('.sidebar-new-topic-btn'))
    await actClick(tab(container, 0))
    assert.deepEqual(rootIds(container), [])
    await update({ ...directory, groups: [null] })
    assert.ok(!container.querySelector('.sidebar-directory'))
    assert.deepEqual(rootIds(container), [])
  } finally { media.restore() }
})

test('pinning via row menu and trimmed duplicate meta + honest running status', async () => {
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
    // 空闲行的角色与时间都在标题行。
    const quietRole = findRowByTitle(container, '昨日调研')
    assert.ok(quietRole.querySelector('.helmx-working-set-row-head .sidebar-overview-meta-profile')?.textContent === '编码专员' && quietRole.querySelector('.helmx-working-set-row-meta') === null && quietRole.querySelector('.helmx-working-set-row-head time') !== null)
    // 活跃会话保留第二行：角色（多角色时不可推导）+ 进度摘要 + 运行计时
    const runningMeta = pinnedRow.querySelector('.helmx-working-set-row-meta')!
    assert.ok(runningMeta.querySelector('.sidebar-overview-meta-profile')?.textContent === '编码专员' && pinnedRow.querySelector('.helmx-working-set-row-head time') === null)

    await openMenuAndClick(dupRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]'), '置顶会话', { clickTrigger: true })
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 1, body: { pinned: true } })
  } finally { restore() }
})

test('inline rename via double-click, menu, and F2 with IME & Escape guards and drawer preservation', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({ locale: 'zh-CN', profiles: DEFAULT_PROFILES, conversations: [conv({ id: 7, title: '旧标题', updatedAt: 9000 })], primaryTarget: { kind: 'conversation', conversationId: 7 } })
  let navigateCount = 0
  try {
    const container = await renderList(store, () => { navigateCount += 1 })
    const button = () => container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    const editor = () => {
      const input = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')
      assert.ok(input && document.activeElement === input)
      return input
    }
    await actDoubleClick(button())
    const first = editor()
    assert.equal(navigateCount, 0)
    await actType(first, '新标题草案')
    await actKey(first, 'Enter', { isComposing: true })
    assert.equal(patches.length, 0)
    assert.ok(editor() === first)
    await actKey(first, 'Escape')
    await flushMicrotasks()
    assert.ok(!patches.length && !container.querySelector('input.sidebar-rename-input') && document.activeElement === button())

    await actKey(button(), 'F2')
    const second = editor()
    await actType(second, '  新会话名称  ')
    await actKey(second, 'Enter')
    await flushMicrotasks()
    assert.deepEqual(patches, [{ id: 7, body: { title: '新会话名称' } }])
    await openMenuAndClick(findRowByTitle(container, '旧标题').querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]'), '重命名', { exact: true, clickTrigger: true })
    await flushMacrotask(0)
    editor()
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
  await actClick(container.querySelector('[data-sidebar-action="locate"]'))
  await flushMicrotasks()
  const childRow = container.querySelector<HTMLElement>('[data-conversation-id="11"]')!
  assert.ok(quietToggle.getAttribute('aria-expanded') === 'true' && childRow?.dataset.located === 'true' && scrolled && document.activeElement === childRow.querySelector('.nav-open'))

  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 20 }) })
  await actClick(container.querySelector('[data-sidebar-action="locate"]'))
  assert.ok(store.getNotices().some((n) => n.title.includes('已归档')))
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
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'overview' },
    conversations: [
      conv({ id: 1, title: '唯一的安静会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 2, title: '唯一角色在跑', status: 'working', doing: 'thinking...', updatedAt: 6000 }),
      conv({ id: 3, title: '未读完的会话', status: 'done', unread: true, updatedAt: 7000 }),
    ],
  })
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
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  let pushSse: ((chunk: Uint8Array) => void) | undefined
  const conv1 = conv({ id: 1, title: '激活对话', updatedAt: 2000 })
  const conv2 = conv({ id: 2, title: '待归档会话', stateChangeSeq: 4, updatedAt: 1000 })
  await withMobileApp({
    bootId: 'mobile-swipe-boot', conversations: [conv1, conv2], profiles: DEFAULT_PROFILES,
    models: 'unconfigured', appProps: { connectionBannerDelayMs: 60_000 },
    onSseSend: send => { pushSse = send },
    extraRoutes: [{
      match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
      respond: ({ url, json }: RecordedFetchCall) => {
        const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
        const body = (json ?? {}) as Record<string, unknown>
        patches.push({ id, body })
        const updated = { ...conv2, ...body, stateChangeSeq: patches.length === 1 ? 5 : 6 }
        sendEvent(pushSse, patches.length + 1, { type: 'conversation.upsert', conversation: updated })
        return updated
      },
    }],
  }, async ({ container }) => {
    await waitForCondition(() => container.querySelector('.mobile-nav-toggle') !== null)
    await actClick(container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => findRowByTitle(container, '待归档会话') !== null)

    const row = findRowByTitle(container, '待归档会话')
    await touch(row, 'touchstart', 210, 140)
    await touch(row, 'touchmove', 90, 141)
    await touch(row, 'touchend', 90, 141)
    await flushMicrotasks()
    assert.equal(patches[0]?.id, 2)
    assert.deepEqual(patches[0]?.body.tags, [ARCHIVED_TAG])
    assert.ok(container.querySelector('.helmx-shell')!.classList.contains('sidebar-open'))

    const toastOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
    const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('button.toast-custom-action-btn')!
    assert.ok(undoBtn !== null && (undoBtn.textContent?.includes('Undo') || undoBtn.textContent?.includes('撤销')))
    await act(async () => { undoBtn.focus() })
    const focusableWhileDrawerOpen = document.activeElement === undoBtn
    await actClick(undoBtn)
    await flushMicrotasks()
    assert.equal(patches.length, 2)
    assert.deepEqual(patches[1]?.body.tags, [])
    assert.ok(toastOverlay.getAttribute('aria-hidden') === null && !toastOverlay.hasAttribute('inert') && focusableWhileDrawerOpen)
  })
})

test('万条会话默认显示最近八条和当前会话，搜索时恢复全量虚拟列表和跨窗口键盘导航', async () => {
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(680)
  const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32)
  try {
    const count = 10_000
    const store = makeTestStore({ locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: Array.from({ length: count }, (_, i) => conv({ id: i + 1 })),
    })
    const container = await renderList(store)
    const mountedIds = () => rootIds(container)
    assert.deepEqual(store.getSidebarWorkingSet(), [10000, 9999, 9998, 9997, 9996, 9995, 9994, 9993, 1])
    await actClick(container.querySelector('.sidebar-filter-toggle'))
    const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
    await actType(input, '会话')
    assert.equal(store.getSidebarWorkingSet().length, count)
    assert.ok(mountedIds().includes(count) && !mountedIds().includes(1) && mountedIds().length < 80)
    await actClick(container.querySelector('[data-sidebar-action="locate"]'))
    await flushMicrotasks()
    const activeId = () => document.activeElement?.closest<HTMLElement>('[data-conversation-id]')?.dataset.conversationId
    assert.equal(activeId(), '1')
    await actKey(document.activeElement!, 'ArrowUp')
    assert.equal(activeId(), '2')
    await actKey(document.activeElement!, 'Home')
    assert.ok(document.activeElement?.matches('.sidebar-overview-section-toggle'))
    const heading = document.activeElement!
    await actKey(heading, 'ArrowLeft')
    assert.ok(document.activeElement === heading && heading.getAttribute('aria-expanded') === 'false')
    await actKey(heading, 'ArrowRight')
    assert.ok(document.activeElement === heading && heading.getAttribute('aria-expanded') === 'true')
    const first = findRowByTitle(container, `会话 ${count}`)
    await actKey(first.querySelector('.nav-open'), 'End')
    assert.equal(activeId(), '1')
    assert.ok(mountedIds().length < 80)
    await actKey(input, 'Escape')
    assert.equal(mountedIds().length, 9)
  } finally { height.mockRestore(); rowHeight.mockRestore() }
})
