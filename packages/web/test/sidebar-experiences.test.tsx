import './helpers/register-happy-dom.js'
import { shellConversation, zhShellProfiles } from './helpers/shell-catalog.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { type ConversationSummary, type ConversationTreeQuery, type Profile } from '@helmx/protocol'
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
import { jsonOk, stubFetchJson, type FetchJsonRouteHandler, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeSnapshot, makeTestStore } from './helpers/fixtures.js'
import { archiveQueryFixture, cardById, groupDirectoryFixture, withOverview } from './helpers/overview-harness.js'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { patchOverviewSearchDebounceMs } from '../src/overview/overview-timing.js'
import { withMobileApp } from './helpers/mobile-app.js'
import { sendEvent } from './helpers/shell-api.js'
import type { SidebarLocateRequest } from '../src/shell/SidebarConversationList.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createShellRoot } = await import('./helpers/shell-root.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')

const DEFAULT_PROFILES: Profile[] = zhShellProfiles()
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  shellConversation({ model: 'openai/gpt-5', ...partial })

function ConnectedList({ onNavigate, locateRequest }: { onNavigate?: () => void; locateRequest?: SidebarLocateRequest }): React.ReactElement {
  const store = useHelmxStore()
  const { viewedConversationIds } = useGlobalAttention()
  return <SidebarConversationList store={store} viewedConversationIds={viewedConversationIds} onNavigate={onNavigate} locateRequest={locateRequest} />
}

const { mount, unmount, dispose } = createShellRoot()
let requestLocate: (id: number) => Promise<void>
let queryStore: HelmxExternalStore
let queryReply: FetchJsonRouteHandler | undefined
let stub: ReturnType<typeof stubFetchJson>
const renderList = async (store: HelmxExternalStore, onNavigate?: () => void) => {
  queryStore = store
  const root = await mount(<ConnectedList onNavigate={onNavigate} />, store, true)
  const { rerender } = root
  requestLocate = async conversationId => {
    await rerender(<ConnectedList onNavigate={onNavigate} locateRequest={{ conversationId, onHandled: () => {} }} />)
    await rerender(<ConnectedList onNavigate={onNavigate} />)
  }
  return root.host
}

beforeEach(() => {
  patchOverviewSearchDebounceMs(0)
  queryReply = undefined
  const fetchBefore = globalThis.fetch
  stub = stubFetchJson({
    'POST /api/conversations/query': (call: RecordedFetchCall) => queryReply
      ? queryReply(call) : archiveQueryFixture(queryStore, call.json as ConversationTreeQuery),
  }, { fallback: ({ input, init }: RecordedFetchCall) => fetchBefore(input, init) })
})

afterEach(() => {
  dispose()
  stub.restore()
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

const rootIds = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.sidebar-overview-item')].map(row => Number(row.dataset.conversationId))
const filterToggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('.sidebar-filter-toggle')!
const openFilters = async (container: HTMLElement) => {
  const toggle = filterToggle(container)
  if (toggle.getAttribute('aria-expanded') === 'false') await actClick(toggle)
}
async function selectFilter(container: HTMLElement, label: string, value: string) {
  await openFilters(container)
  const trigger = getByRole(container, 'combobox', { name: label })
  await actClick(trigger)
  await actClick(getByRole(document.body, 'option', { name: value }))
  await waitForCondition(() => document.activeElement === trigger)
}
const filterByProject = (container: HTMLElement, project: string) => selectFilter(container, 'Filter by project', project)
const filterByProfile = (container: HTMLElement, role: string) => selectFilter(container, 'Filter by agent', role)

function withHomeProject() {
  const fixture = groupDirectoryFixture()
  const roster = fixture.pluginDocs['demo:teams/roster']
  return { ...fixture, pluginDocs: { 'demo:teams/roster': { ...roster, defaultGroupId: 'home',
    groups: [...roster.groups, { id: 'home', label: 'Home' }], byConversation: { ...roster.byConversation, 3: 'home', 5: 'home' },
  } } }
}

test('只有个人空间时侧栏不重复显示归属和项目筛选，创建项目后可直接切换', async () => {
  const fixture = withHomeProject()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, conversations: [conv({ id: 3 })],
    pluginDocs: { 'demo:teams/roster': { ...directory, groups: directory.groups.filter(g => g.id === 'home') } } })
  const container = await renderList(store)
  await openFilters(container)
  assert.ok(!queryByRole(container, 'combobox', { name: 'Filter by project' }))
  assert.ok(!container.querySelector('.sidebar-project-tag'))
  await actClick(container.querySelector('.sidebar-new-topic-btn'))
  const target = store.getPrimaryTarget()
  assert.ok(target.kind === 'agent' && target.draftScope?.id === 'home')
  await act(async () => store.updateLive(s => ({ ...s, pluginDocs: fixture.pluginDocs })))
  assert.equal(container.querySelector('.sidebar-project-tag')?.textContent, 'Home')
  await filterByProject(container, 'Alpha')
  assert.deepEqual(rootIds(container), [])
})

test('统一侧栏展示个人空间和其他项目会话，项目标签原位筛选，底部直达全局总览', async () => {
  const navigate = vi.fn()
  const initial = { kind: 'conversation' as const, conversationId: 3 }
  const store = makeTestStore({ ...withHomeProject(), profiles: DEFAULT_PROFILES, primaryTarget: initial,
    conversations: [conv({ id: 1 }), conv({ id: 11, parentConversationId: 1, status: 'blocked' }), conv({ id: 2 }), conv({ id: 3 })],
  })
  const container = await renderList(store, navigate)
  assert.deepEqual(rootIds(container).sort(), [1, 2, 3])
  assert.equal(container.querySelector('[data-conversation-id="3"] .sidebar-project-tag')?.textContent, 'Home')
  const projectTag = container.querySelector<HTMLButtonElement>('[data-conversation-id="1"] .sidebar-project-tag')!
  assert.equal(projectTag.textContent, 'Alpha')
  await actClick(projectTag)
  assert.deepEqual(rootIds(container), [1])
  assert.deepEqual(store.getSidebarWorkingSet(), [1])
  assert.deepEqual(store.getPrimaryTarget(), initial)
  assert.equal(navigate.mock.calls.length, 0)
  assert.ok(container.querySelector('.sidebar-project-tag') === null)
  assert.ok(document.activeElement === filterToggle(container))
  const footer = container.querySelector('.sidebar-view-all-btn')!
  assert.equal(footer.textContent, 'All conversations')
  await actClick(footer)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  assert.deepEqual(rootIds(container), [1])
  await actClick(getByRole(container, 'button', { name: 'Remove filter Project: Alpha' }))
  assert.deepEqual(rootIds(container).sort(), [1, 2, 3])
  await filterByProject(container, 'Home')
  assert.deepEqual(rootIds(container), [3])
  await act(async () => store.updateLive(prev => ({ ...prev, plugins: prev.plugins.map(p => ({ ...p, enabled: false })) })))
  assert.deepEqual(rootIds(container).sort(), [1, 2, 3])
  assert.ok(!queryByRole(container, 'combobox', { name: 'Filter by project' }))
})

test('项目筛选中的侧栏菜单按展示版本标记已读，置顶和滑动操作保留项目范围', async () => {
  const { patches, restore } = stubConvPatch()
  try {
    const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' },
      conversations: [conv({ id: 1, status: 'done', unread: true, stateChangeSeq: 42 })] })
    const container = await renderList(store)
    await filterByProject(container, 'Alpha')
    const button = () => container.querySelector<HTMLButtonElement>('[data-conversation-id="1"] .nav-item-row-actions button[aria-haspopup="menu"]')
    await openMenuAndClick(button(), 'Mark read', { clickTrigger: true })
    await openMenuAndClick(button(), 'Pin', { clickTrigger: true })
    const expectedScope = 'groups:demo:teams/roster/a'
    const row = container.querySelector<HTMLElement>('[data-conversation-id="1"]')!
    await touch(row, 'touchstart', 80, 120)
    await touch(row, 'touchmove', 190, 120)
    await touch(row, 'touchend', 190, 120)
    await flushMicrotasks()
    assert.deepEqual(patches.map(p => p.body), [{ unread: false, expectedStateSeq: 42, expectedScope }, { pinned: true, expectedScope }, { pinned: true, expectedScope }])
  } finally { restore() }
})

test('侧栏按项目、角色和关键词叠加筛选根会话', async () => {
  const store = makeTestStore({ ...withHomeProject(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 1 }), conv({ id: 4, profileId: 'coder', title: 'Deploy' }), conv({ id: 3, pinned: true }),
      conv({ id: 5, profileId: 'coder', title: 'Deploy notes' }), conv({ id: 6, parentConversationId: 5, title: 'Deploy report' }),
      conv({ id: 7, parentConversationId: 4, title: 'Deploy checks' })],
  })
  const container = await renderList(store)
  await filterByProfile(container, '编码专员')
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'Deploy checks')
  await filterByProject(container, 'Alpha')
  assert.deepEqual(rootIds(container), [])
  assert.equal(input.value, 'Deploy checks')
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
  await actType(input, 'Deploy')
  assert.deepEqual(rootIds(container), [4])
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 4 })
  await filterByProject(container, 'Home')
  assert.deepEqual(rootIds(container), [5])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  assert.deepEqual(rootIds(container), [5])
  await withOverview(store, ({ container: overview }) => {
    assert.ok(cardById(overview, 1) && cardById(overview, 3) && cardById(overview, 4))
  })
})

test('侧栏通过服务端搜索快照外的根会话，保留审批、工作台和定位', async () => {
  const cold = conv({ id: 42, title: 'Cold release', profileId: 'coder', pendingAskCount: 1, createdAt: 10, updatedAt: 10 })
  const warm = conv({ id: 1, title: 'Warm release mentions #42' })
  const other = conv({ id: 2, profileId: 'coder', title: 'Other project' })
  const project = groupDirectoryFixture()
  const roster = project.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 }, kernelBootId: 'sidebar-boot' })
  const snapshot = makeSnapshot({ bootId: 'sidebar-boot', conversationCoverage: 'sparse', conversations: [warm, other], plugins: project.plugins,
    ui: project.uiContributions, pluginDocs: [
      { pluginId: project.plugins[0]!.id, name: 'roster', value: { ...roster, byConversation: { ...roster.byConversation, 42: 'a' } } },
    ],
  })
  store.observeConversationSnapshot(snapshot, snapshot.conversations)
  store.updateLive(prev => applySnapshot(prev, snapshot))
  let server = [warm, other, cold, conv({ id: 43, parentConversationId: 42, title: 'child only' }),
    conv({ id: 44, title: 'Cold release archived', tags: [ARCHIVED_TAG] }), conv({ id: 45, title: 'Cold release automated', ownedBy: 'helmx' }),
    conv({ id: 46, title: 'Maintenance', contextUsage: { tokens: null, compacting: true } }),
    conv({ id: 47, title: 'Another release', createdAt: 5, updatedAt: 5 })]
  const oldReply = deferred<void>()
  let changeRows = true
  queryReply = async ({ json }) => {
    const input = json as ConversationTreeQuery
    if (changeRows && input.q === 'release' && input.after) {
      changeRows = false
      return jsonOk({ error: { message: 'Rows changed', code: 'conversation_query_rows_changed' } }, 409)
    }
    const reply = { ...archiveQueryFixture(store, { ...input, limit: 1 }, server), seq: store.getLiveState().seq }
    if (input.q === 'warm') await oldReply.promise
    return reply
  }
  const fetchBefore = globalThis.fetch
  const retained = stubFetchJson({
    'GET /api/conversations?*': ({ search }: RecordedFetchCall) => {
      const ids: number[] = JSON.parse(new URLSearchParams(search).get('conversationIds') ?? '[]')
      return { conversations: server.filter(c => ids.includes(c.id)), watermark: { bootId: snapshot.bootId, seq: store.getLiveState().seq } }
    },
  }, { fallback: ({ input, init }: RecordedFetchCall) => fetchBefore(input, init) })
  try {
    const container = await renderList(store)
    assert.deepEqual(rootIds(container), [2, 1])
    await openFilters(container)
    const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
    await actType(input, 'warm')
    const superseded = stub.calls.find(call => (call.json as ConversationTreeQuery | undefined)?.q === 'warm')
    assert.ok(superseded?.signal && !superseded.signal.aborted)
    await actKey(input, 'Enter')
    assert.equal(store.getPrimaryTarget().kind, 'conversation')
    await actType(input, '#42')
    await waitForCondition(() => rootIds(container)[0] === 42)
    assert.ok(superseded.signal.aborted)
    oldReply.resolve()
    await flushMicrotasks()
    assert.deepEqual(store.getSidebarWorkingSet(), [42])
    assert.ok(container.querySelector('[data-conversation-id="42"] .status-dot-blocked'))
    assert.deepEqual(store.getConversationWorkingSet().map(c => c.id).sort(), [1, 2])
    const request = stub.calls.find(call => (call.json as ConversationTreeQuery | undefined)?.q === '#42')?.json as ConversationTreeQuery
    assert.deepEqual([request.rootsOnly, request.source, request.bucket, request.includeDirectoryMatches], [true, 'human', 'all', false])

    await actType(input, 'release')
    const more = () => [...container.querySelectorAll('button')].find(button => /Load more conversations|加载更多会话/.test(button.textContent))
    await waitForCondition(() => more() !== undefined)
    assert.ok(!stub.calls.some(call => { const input = call.json as ConversationTreeQuery | undefined; return input?.q === 'release' && input.after }))
    await actKey(input, 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    await actClick(more())
    await waitForCondition(() => more() !== undefined)
    await actClick(more())
    await waitForCondition(() => rootIds(container).length === 3)
    assert.deepEqual(store.getSidebarWorkingSet(), [42, 1, 47])
    const releaseCalls = stub.calls.map(call => call.json as ConversationTreeQuery | undefined).filter(call => call?.q === 'release')
    assert.equal(releaseCalls.filter(call => !call?.groupKey).length, 2)
    assert.ok(releaseCalls.some(call => call?.groupKey === 'bucket:idle' && call.after))
    await filterByProject(container, 'Alpha')
    await filterByProfile(container, '编码专员')
    await waitForCondition(() => rootIds(container).join() === '42')
    assert.ok(stub.calls.some(call => (call.json as ConversationTreeQuery | undefined)?.scope === 'groups:demo:teams/roster/a' &&
      (call.json as ConversationTreeQuery).profileId === 'coder'))
    await actKey(input, 'ArrowDown')
    const coldTrigger = container.querySelector('[data-conversation-id="42"] .nav-open')
    assert.ok(document.activeElement === coldTrigger)
    await actKey(coldTrigger, 'Enter', { ctrlKey: true })
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 42 })
    await actKey(input, 'Escape')
    await requestLocate(42)
    await waitForCondition(() => !!container.querySelector('[data-conversation-id="42"][data-located="true"]'))
    assert.equal(store.getConversationSummary(42), undefined)

    await actType(input, '#42')
    await waitForCondition(() => rootIds(container).join() === '42')
    server = server.filter(c => c.id !== cold.id && c.parentConversationId !== cold.id)
    await act(() => store.runInBatch(() => {
      store.updateLive(prev => applyEventFrame(prev, { seq: 2, event: { type: 'conversation.deleted', conversationId: cold.id } }))
      store.observeConversationDeletion(cold.id, 2)
      store.requestActions.conversationSummaries.observeFrame(cold.id, 2, true)
    }))
    await waitForCondition(() => store.getSidebarWorkingSet().length === 0)
    await actType(input, '#46')
    await waitForCondition(() => !!container.querySelector('[data-conversation-id="46"] .status-dot-working'))
    await actKey(input, 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 46 })
    assert.equal(store.getConversationSummary(46), undefined)
  } finally {
    oldReply.resolve()
    retained.restore()
  }
})

test('侧栏查询失败时显示重试，结果齐全前不会用 Enter 打开唯一命中', async () => {
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, profiles: DEFAULT_PROFILES,
    conversations: [conv({ id: 1, title: 'Release' })],
  })
  const gate = deferred<void>()
  let first = true
  queryReply = async ({ json }) => {
    if (first) {
      first = false
      await gate.promise
      return jsonOk({ error: { message: 'Search temporarily unavailable', code: 'test_unavailable' } }, 503)
    }
    return archiveQueryFixture(store, json as ConversationTreeQuery)
  }
  const container = await renderList(store)
  await openFilters(container)
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'Release')
  await actKey(input, 'Enter')
  assert.equal(store.getPrimaryTarget().kind, 'overview')
  gate.resolve()
  await waitForCondition(() => !!queryByRole(container, 'button', { name: 'Retry' }))
  assert.ok(container.textContent?.includes('Search temporarily unavailable'))
  await actKey(input, 'Enter')
  assert.equal(store.getPrimaryTarget().kind, 'overview')
  await actClick(getByRole(container, 'button', { name: 'Retry' }))
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
})

test('收起筛选保留条件，新话题使用选中的角色和项目', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 3 },
    conversations: [conv({ id: 3 }), conv({ id: 5, profileId: 'coder', title: 'Release plan' }), conv({ id: 6, profileId: 'coder', title: 'Release notes' }),
      conv({ id: 1 }), conv({ id: 4, profileId: 'coder' })],
  })
  const container = await renderList(store)
  const input = () => container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  const newTopic = () => actClick(container.querySelector('.sidebar-new-topic-btn'))
  await filterByProfile(container, '编码专员')
  await actType(input(), 'Release')
  await actClick(filterToggle(container))
  assert.ok(buttonByText(container.querySelector('.sidebar-filter-chips')!, '编码专员'))
  await newTopic()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder', draftId: standbyDraftKey({ panel: 'primary', profileId: 'coder' }) })
  await actClick(buttonByText(container.querySelector('.sidebar-filter-chips')!, 'Release'))
  await filterByProject(container, 'Alpha')
  await filterByProfile(container, '个人助理')
  await newTopic()
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftScope: { pluginId: 'demo:teams', id: 'a' }, draftId: standbyDraftKey({ panel: 'primary', ...{ kind: 'agent', profileId: 'assistant', draftScope: { pluginId: 'demo:teams', id: 'a' } } }) })
  await actClick(filterToggle(container))
  await actClick(buttonByText(container.querySelector('.sidebar-filter-chips')!, 'Alpha'))
  assert.ok(getByRole(document.body, 'option', { name: 'Beta' }))
  await actClick(getByRole(document.body, 'option', { name: 'Beta' }))
  assert.equal(getByRole(container, 'combobox', { name: 'Filter by project' }).textContent, 'Beta')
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
  await filterByProject(container, 'Alpha')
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
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftId: standbyDraftKey({ panel: 'primary', profileId: 'assistant' }) })
})

test('侧栏按编号只打开根会话，总览仍可预览深层子会话', async () => {
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, conversations: [
    conv({ id: 1, title: 'Release' }), conv({ id: 2, parentConversationId: 1 }),
    conv({ id: 3, parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }), conv({ id: 4, profileId: 'coder' }),
  ] })
  const container = await renderList(store)
  const openRoot = () => actClick(container.querySelector('[data-conversation-id="1"] .nav-open'))
  const current = () => store.getPrimaryTarget()
  await openRoot()
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 1 })
  await act(async () => { store.actions.openTarget('conversation:4') })
  await filterByProfile(container, '个人助理')
  assert.deepEqual(store.getSidebarWorkingSet(), [1])
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, '#1')
  await openRoot()
  assert.deepEqual(current(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getSidebarWorkingSet(), [1])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  for (const query of ['#2', '#3']) {
    await actType(input, query)
    assert.deepEqual(store.getSidebarWorkingSet(), [])
    await actKey(input, 'Enter')
    assert.deepEqual(current(), { kind: 'overview' })
  }
  unmount()
  await act(() => store.actions.setScreenParams({ q: '#3' }))
  await withOverview(store, async ({ container: overview }) => {
    await actClick(cardById(overview, 3))
    assert.equal(document.querySelector('.conversation-preview .text-muted.mono')?.textContent, '#3')
    assert.equal(current().kind, 'overview')
  })
})

test('项目筛选保留会话上限、编号搜索和全局总览', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, pluginDocs: { 'demo:teams/roster': {
    ...directory, byConversation: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, 'a'])),
  } }, conversations: [
    conv({ id: 1, title: 'Design', pinned: true }), conv({ id: 13, title: 'Approval', parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }),
    ...Array.from({ length: 11 }, (_, i) => conv({ id: i + 2, title: `Build ${i + 2}` })), conv({ id: 20, title: 'Outside' }),
  ] })
  const container = await renderList(store)
  await filterByProject(container, 'Alpha')
  const ids = [1, 2, 12, 11, 10, 9, 8, 7, 6, 5]
  assert.deepEqual(rootIds(container), ids)
  assert.ok(findRowByTitle(container, 'Design').querySelector('.sidebar-pin-indicator'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, 'Build')
  assert.equal(rootIds(container).length, 11)
  await actType(input, 'Approval')
  assert.deepEqual(rootIds(container), [])
  await actType(input, '#2')
  assert.deepEqual(rootIds(container), [2])
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="2"] .nav-open'))
  await actType(input, '')
  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 3 }) })
  assert.deepEqual(rootIds(container), [...ids, 3])
  await actClick(container.querySelector('.sidebar-view-all-btn'))
  await withOverview(store, ({ container: overview }) => {
    assert.equal(overview.querySelectorAll('.overview-card').length, 13)
    assert.ok(cardById(overview, 3) && cardById(overview, 20))
  })
})

test('定位冷会话在点查归属完成后才决定是否清除项目筛选', async () => {
  const fixture = groupDirectoryFixture()
  const { pluginId, surface, spec } = fixture.uiContributions[0]!
  const cold = conv({ id: 42, title: 'Cold Alpha' })
  const lookup = deferred<void>()
  const requested = vi.fn()
  const onHandled = vi.fn()
  const store = makeTestStore({ ...fixture, conversations: [], profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, kernelBootId: 'locate-boot',
    uiContributions: [{ pluginId, surface, spec: { ...spec, conversationGroups: { ...spec.conversationGroups, membershipDoc: 'membership', membershipField: 'teamId' } } }],
    pluginDocs: { 'demo:teams/roster': { groups: fixture.pluginDocs['demo:teams/roster'].groups, revision: 1, membership: 'session' } },
  })
  const snapshot = makeSnapshot({ bootId: 'locate-boot', conversationCoverage: 'sparse', conversations: [], plugins: fixture.plugins,
    ui: store.getLiveState().uiContributions, pluginDocs: [{ pluginId, name: 'roster', value: store.getLiveState().pluginDocs['demo:teams/roster'] }],
  })
  store.observeConversationSnapshot(snapshot, snapshot.conversations)
  store.updateLive(prev => applySnapshot(prev, snapshot))
  const fetchBefore = globalThis.fetch
  const reads = stubFetchJson({
    'GET /api/conversations?*': () => ({ conversations: [cold], watermark: { bootId: 'locate-boot', seq: store.getLiveState().seq } }),
    'POST /api/plugins/group-memberships': async ({ json }: RecordedFetchCall) => {
      assert.deepEqual(json, { pluginId, name: 'roster', conversationIds: [cold.id] })
      requested()
      await lookup.promise
      return { items: [{ conversationId: cold.id, status: 'known', groupId: 'a' }] }
    },
  }, { fallback: ({ input, init }: RecordedFetchCall) => fetchBefore(input, init) })
  try {
    queryStore = store
    const { host, rerender } = await mount(<ConnectedList />, store, true)
    await filterByProject(host, 'Alpha')
    await actClick(host.querySelector('.sidebar-filter-toggle'))
    assert.match(host.querySelector('.sidebar-filter-chips')?.textContent ?? '', /Alpha/)
    await rerender(<ConnectedList locateRequest={{ conversationId: cold.id, onHandled }} />)
    await waitForCondition(() => requested.mock.calls.length > 0)
    assert.equal(onHandled.mock.calls.length, 0)
    assert.deepEqual(rootIds(host), [])
    assert.match(host.querySelector('.sidebar-filter-chips')?.textContent ?? '', /Alpha/)
    await act(async () => lookup.resolve())
    await waitForCondition(() => !!host.querySelector('[data-conversation-id="42"][data-located="true"]'))
    assert.equal(onHandled.mock.calls.length, 1)
    assert.match(host.querySelector('.sidebar-filter-chips')?.textContent ?? '', /Alpha/)
  } finally { reads.restore() }
})

test('稀疏快照按项目读取最近八个空闲根，保留置顶和定位目标', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const outside = Array.from({ length: 8 }, (_, index) => conv({ id: index + 1, updatedAt: 1_000 + index }))
  const scoped = Array.from({ length: 10 }, (_, index) => conv({ id: index + 20, createdAt: index + 1, touchedAt: 100 - index, updatedAt: 200 + index }))
  const pinned = conv({ id: 40, pinned: true })
  const child = conv({ id: 42, parentConversationId: 29, title: 'Cold child' })
  const archived = conv({ id: 43, tags: [ARCHIVED_TAG], updatedAt: 700 })
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'overview' }, kernelBootId: 'recent-boot' })
  const snapshot = makeSnapshot({ bootId: 'recent-boot', conversationCoverage: 'sparse', conversations: [...outside, pinned],
    plugins: fixture.plugins, ui: fixture.uiContributions, pluginDocs: [
      { pluginId: fixture.plugins[0]!.id, name: 'roster', value: { ...directory,
        byConversation: Object.fromEntries([...scoped, pinned, child, archived].map(c => [c.id, 'a'])) } },
    ],
  })
  store.observeConversationSnapshot(snapshot, snapshot.conversations)
  store.updateLive(prev => applySnapshot(prev, snapshot))
  const server = [...snapshot.conversations, ...scoped, child, archived]
  queryReply = ({ json }) => archiveQueryFixture(store, json as ConversationTreeQuery, server)
  const fetchBeforeRetained = globalThis.fetch
  const retained = stubFetchJson({
    'GET /api/conversations?*': ({ search }: RecordedFetchCall) => {
      const params = new URLSearchParams(search)
      assert.equal(params.get('withWatermark'), 'true')
      const ids: number[] = JSON.parse(params.get('conversationIds') ?? '[]')
      return { conversations: server.filter(c => ids.includes(c.id)), watermark: { bootId: snapshot.bootId, seq: store.getLiveState().seq } }
    },
  }, { fallback: ({ input, init }: RecordedFetchCall) => fetchBeforeRetained(input, init) })
  try {
    const container = await renderList(store)
    assert.deepEqual(rootIds(container), [40, 8, 7, 6, 5, 4, 3, 2, 1])
    assert.equal(stub.calls.length, 0)
    await filterByProject(container, 'Alpha')
    assert.deepEqual(rootIds(container), [40, 20, 21, 22, 23, 24, 25, 26, 27])
    assert.deepEqual(stub.calls[0]?.json, { scope: 'groups:demo:teams/roster/a', locale: 'en', rootsOnly: true, recentIdle: true, limit: 8 })
    await requestLocate(child.id)
    await waitForCondition(() => !!container.querySelector('[data-conversation-id="29"][data-located="true"]'))
    assert.deepEqual(rootIds(container), [40, 20, 21, 22, 23, 24, 25, 26, 27, 29])
    assert.ok(document.activeElement === container.querySelector('[data-conversation-id="29"] .nav-open'))
    assert.deepEqual(store.getConversationWorkingSet().map(c => c.id).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 40])
    const retainedIds = retained.calls.flatMap(call => JSON.parse(new URLSearchParams(call.search).get('conversationIds') ?? '[]') as number[])
    assert.deepEqual(retainedIds, [42, 29])

    const liveChild = conv({ id: 44, parentConversationId: 28, ownedBy: 'helmx' })
    await act(() => store.updateLive(prev => applyEventFrame(prev, { seq: prev.seq + 1, event: { type: 'conversation.upsert', conversation: liveChild } })))
    assert.ok(!rootIds(container).includes(liveChild.id))
    await requestLocate(liveChild.id)
    await waitForCondition(() => document.activeElement === container.querySelector('[data-conversation-id="28"] .nav-open'))
    assert.deepEqual(rootIds(container), [40, 20, 21, 22, 23, 24, 25, 26, 27, 28])
  } finally { retained.restore() }
})

test('主栏和工作台导航保留项目筛选，项目归属变化更新会话列表', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const initial = { kind: 'overview' as const }
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, primaryTarget: initial,
    conversations: [conv({ id: 1 }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 11, parentConversationId: 1 })],
  })
  const container = await renderList(store)
  await filterByProject(container, 'Alpha')
  await act(async () => store.actions.openRightConversation(2))
  await act(async () => store.actions.openTarget({ kind: 'conversation', conversationId: 11 }))
  assert.deepEqual(rootIds(container), [1])
  const move = (team: string) => act(async () => store.updateLive(s => ({ ...s, pluginDocs: { 'demo:teams/roster': {
    ...directory, revision: 2, byConversation: { ...directory.byConversation, 1: team },
  } } })))
  await move('b')
  assert.deepEqual(rootIds(container), [])
  await move('a')
  assert.deepEqual(rootIds(container), [1])
  assert.ok(!container.querySelector('[data-conversation-id="11"]'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 11 })
})

test('项目筛选分别记住折叠与滚动位置', async () => {
  const store = makeTestStore({ ...groupDirectoryFixture(), profiles: DEFAULT_PROFILES, conversations: [conv({ id: 1 }), conv({ id: 2 })] })
  const container = await renderList(store)
  const scroller = () => container.querySelector<HTMLElement>('.sidebar-working-set-scroll')!
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)
  try {
    await filterByProject(container, 'Alpha')
    scroller().scrollTop = 126
    await actEvent(scroller(), new Event('scroll'))
    await filterByProject(container, 'Beta')
    assert.equal(scroller().scrollTop, 0)
    await filterByProject(container, 'Alpha')
    assert.equal(scroller().scrollTop, 126)
    await actClick(container.querySelector('[data-group-key="bucket:idle"] .sidebar-overview-section-toggle'))
    await filterByProject(container, 'Beta')
    assert.deepEqual(rootIds(container), [2])
    await filterByProject(container, 'Alpha')
    assert.ok(container.querySelector('[data-group-key="bucket:idle"] [aria-expanded="false"]'))
  } finally { height.mockRestore() }
})

test('侧栏保留并定位最近八条之外的当前会话', async () => {
  const store = makeTestStore({ profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: Array.from({ length: 12 }, (_, index) => conv({ id: index + 1, updatedAt: index + 1 })),
  })
  const container = await renderList(store)
  assert.ok(rootIds(container).includes(1))
  await requestLocate(1)
  assert.equal(document.activeElement?.closest('[data-conversation-id]')?.getAttribute('data-conversation-id'), '1')
})

test('筛选项目可搜索工作目录，置顶排在最近项目之前', async () => {
  const fixture = groupDirectoryFixture()
  const doc = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, pluginDocs: { 'demo:teams/roster': { ...doc,
    groups: [...doc.groups, { id: 'd', label: 'Delta' }, { id: 'home', label: 'Home' }],
  } },
    conversations: [conv({ id: 1, updatedAt: 1 }), conv({ id: 2, updatedAt: 2, status: 'working' })],
  })
  const container = await renderList(store)
  await openFilters(container)
  const picker = () => getByRole(container, 'combobox', { name: 'Filter by project' })
  const options = () => [...document.body.querySelectorAll('[role="option"]')]
  await actClick(picker())
  assert.deepEqual(options().map(el => el.querySelector('.helmx-select-option-label')?.textContent), ['All projects', 'Beta', 'Alpha', 'Delta', 'Home'])
  assert.ok(options()[1]?.querySelector('[data-tone="working"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.helmx-select-popover input')!, '/work/tools')
  assert.deepEqual(options().map(el => el.querySelector('.helmx-select-option-label')?.textContent), ['Alpha'])
  await actClick(options()[0])
  await actClick(getByRole(container, 'button', { name: 'Pin Alpha' }))
  await actClick(picker())
  assert.deepEqual(options().map(el => el.querySelector('.helmx-select-option-label')?.textContent), ['All projects', 'Alpha', 'Beta', 'Delta', 'Home'])
})

test('目录未就绪时仍显示全部会话，已选项目不会失去草稿或误开其他项目', async () => {
  const fixture = groupDirectoryFixture()
  const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' }, cwd: '/first' }
  const store = makeTestStore({ ...fixture, pluginDocs: {}, profiles: [{ id: 'coder', name: 'Coder' }], conversations: [conv({ id: 1 }), conv({ id: 2 })],
    actionOverrides: { ensurePluginDoc: async () => undefined },
  })
  const container = await renderList(store)
  const update = (doc: unknown) => act(async () => store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': doc } })))
  assert.deepEqual(rootIds(container).sort(), [1, 2])
  await openFilters(container)
  await actClick(getByRole(container, 'combobox', { name: 'Filter by project' }))
  assert.ok(getByRole(document.body, 'option', { name: 'All projects' }))
  await actKey(getByRole(document.body, 'listbox', { name: 'Filter by project' }), 'Escape')
  const directory = fixture.pluginDocs['demo:teams/roster']
  await update(directory)
  await filterByProject(container, 'Alpha')
  await act(async () => store.actions.openTarget(old))
  await act(async () => { updateStandbyDraft(standbyDraftKey({ panel: 'primary', ...old }), { text: 'previous' }) })
  await actClick(container.querySelector('.sidebar-new-topic-btn'))
  const current = { kind: old.kind, profileId: old.profileId, draftScope: old.draftScope }
  assert.deepEqual(store.getPrimaryTarget(), { ...current, draftId: standbyDraftKey({ panel: 'primary', ...current }) })
  assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
  const draftId = standbyDraftKey({ panel: 'primary', ...old })
  await act(async () => store.actions.activateWorkspaceTab(`agent:draft:${draftId}`))
  assert.deepEqual(store.getPrimaryTarget(), { ...old, draftId })
  await update({ ...directory, groups: directory.groups.map(g => ({ ...g, archived: true })) })
  assert.ok(!container.querySelector('.sidebar-new-topic-btn'))
  await update({ ...directory, groups: [null] })
  assert.deepEqual(rootIds(container), [])
  assert.ok(buttonByText(container, 'Retry'))
})

test('pinning via row menu and trimmed duplicate meta + honest running status', async () => {
  const { patches, restore } = stubConvPatch()
  const now = Date.now()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '个人助理', cwd: '/work/app', updatedAt: now, touchedAt: now - 1000, createdAt: now - 5000 }),
      conv({ id: 2, title: '后台构建', profileId: 'coder', cwd: '/personal/app', status: 'working', quiet: true, unread: true,
        doing: 'Internal build', runStartedAt: now - 2000, pinned: true, updatedAt: now - 2000, createdAt: now - 2000 }),
      conv({ id: 3, title: '昨日调研', profileId: 'coder', cwd: '/solo/docs', updatedAt: now - 86_400_000, createdAt: now - 86_400_000 }),
      conv({ id: 4, title: '个人项目', profileId: 'coder', cwd: '/personal/app', updatedAt: now - 3000, createdAt: now - 3000 }),
    ],
  })
  try {
    const container = await renderList(store)
    assert.equal(container.querySelector<HTMLElement>('.sidebar-overview-section')?.dataset.groupKey, 'pinned')
    const pinnedRow = findRowByTitle(container, '后台构建')
    assert.ok(pinnedRow.classList.contains('sidebar-overview-item-pinned') && pinnedRow.querySelector('.sidebar-pin-indicator'))
    assert.ok(pinnedRow.querySelector('.status-dot-working') && !pinnedRow.querySelector('.status-dot-done, .conv-activity-line'))
    assert.match(pinnedRow.querySelector('.sidebar-overview-meta-time')?.textContent ?? '', /^\d+s$/)
    assert.doesNotMatch(pinnedRow.textContent!, /Internal build/)

    // 空闲且无补充信息的会话单行：标题行内直接带最近交流时间，不再有第二行元信息
    const dupRow = findRowByTitle(container, '个人助理')
    assert.equal(dupRow.querySelector('time')?.getAttribute('datetime'), new Date(now - 1000).toISOString())
    assert.match(dupRow.querySelector('time')!.title, /^最近交流 /)
    assert.ok(dupRow.querySelector('.sidebar-overview-meta-profile') === null && dupRow.querySelector('.helmx-working-set-row-head time') !== null && dupRow.querySelector('.helmx-working-set-row-meta') === null)
    // 空闲行的角色与时间都在标题行。
    const idleRole = findRowByTitle(container, '昨日调研')
    assert.ok(idleRole.querySelector('.helmx-working-set-row-head .sidebar-overview-meta-profile')?.textContent === '编码专员' && idleRole.querySelector('.helmx-working-set-row-meta') === null && idleRole.querySelector('.helmx-working-set-row-head time') !== null)
    // 活跃会话保留第二行：角色（多角色时不可推导）+ 进度摘要 + 运行计时
    const runningMeta = pinnedRow.querySelector('.helmx-working-set-row-meta')!
    assert.ok(runningMeta.querySelector('.sidebar-overview-meta-profile')?.textContent === '编码专员' && pinnedRow.querySelector('.helmx-working-set-row-head time') === null)

    await openMenuAndClick(dupRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]'), '置顶', { clickTrigger: true })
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

test('locating a child focuses its root in a collapsed group and warns on archived', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 11 },
    conversations: [
      conv({ id: 10, title: '父任务', status: 'idle', updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '深层子任务', status: 'idle', updatedAt: 9100 }),
      conv({ id: 20, title: '归档会话', tags: [ARCHIVED_TAG], updatedAt: 8000 }),
    ],
  })
  const container = await renderList(store)
  const idleToggle = container.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(idleToggle)
  assert.equal(idleToggle.getAttribute('aria-expanded'), 'false')

  let scrolled = false
  HTMLElement.prototype.scrollIntoView = function () { scrolled = true }
  await requestLocate(11)
  await flushMicrotasks()
  const rootRow = container.querySelector<HTMLElement>('[data-conversation-id="10"]')!
  assert.ok(idleToggle.getAttribute('aria-expanded') === 'true' && rootRow.dataset.located === 'true' && scrolled && document.activeElement === rootRow.querySelector('.nav-open'))
  assert.deepEqual(rootIds(container), [10])
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 11 })

  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 20 }) })
  await requestLocate(20)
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
    assert.deepEqual(patches[1], { id: 2, body: { tags: [ARCHIVED_TAG], expectedStateSeq: 1 } })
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
  const parentRow = findRowByTitle(container, '有子会话的空闲根')
  assert.ok(parentRow.querySelector('.helmx-working-set-row-head time') && !parentRow.querySelector('.helmx-working-set-row-meta'))
  assert.equal(parentRow.querySelectorAll('button').length, localRow.querySelectorAll('button').length)
  assert.ok(!container.querySelector('[data-conversation-id="61"]'))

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

test('万条会话默认保留工作集，搜索随滚动续页并支持跨窗口键盘导航', async () => {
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
    assert.equal(store.getSidebarWorkingSet().length, 100)
    assert.ok(mountedIds().includes(count) && !mountedIds().includes(1) && mountedIds().length < 80)
    const scroll = container.querySelector<HTMLElement>('.sidebar-working-set-scroll')!
    scroll.scrollTop = 4000
    await actEvent(scroll, new Event('scroll'))
    await waitForCondition(() => store.getSidebarWorkingSet().length === 200)
    const activeId = () => document.activeElement?.closest<HTMLElement>('[data-conversation-id]')?.dataset.conversationId
    await actKey(input, 'ArrowDown')
    await actKey(document.activeElement!, 'End')
    assert.equal(activeId(), '9801')
    await actKey(document.activeElement!, 'ArrowUp')
    assert.equal(activeId(), '9802')
    await actKey(document.activeElement!, 'Home')
    assert.ok(document.activeElement?.matches('.sidebar-overview-section-toggle'))
    const heading = document.activeElement!
    await actKey(heading, 'ArrowLeft')
    assert.ok(document.activeElement === heading && heading.getAttribute('aria-expanded') === 'false')
    await actKey(heading, 'ArrowRight')
    assert.ok(document.activeElement === heading && heading.getAttribute('aria-expanded') === 'true')
    const first = findRowByTitle(container, `会话 ${count}`)
    await actKey(first.querySelector('.nav-open'), 'End')
    assert.equal(activeId(), '9801')
    assert.ok(mountedIds().length < 80)
    await requestLocate(1)
    await flushMicrotasks()
    assert.equal(activeId(), '1')
    assert.equal(mountedIds().length, 9)
  } finally { height.mockRestore(); rowHeight.mockRestore() }
})
