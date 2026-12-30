/**
 * 会话总览（#/overview）渲染、筛选、分组、导航与计时展示测试（纯模型单测见 overview-model.test.ts）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import type { ConversationTreeQuery } from '@helmx/protocol/browser'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import { getStandbyFocusRequest } from '../src/conversation/standby-focus.js'
import { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { patchOverviewSearchDebounceMs } from '../src/overview/overview-model.js'
import { applyEventFrame, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { parseLocationHash, shouldPushLocationHistory } from '../src/lib/url-hash-model.js'
import { actClick, actKey, actType, buttonByText, flushMacrotask, makeRect, waitForCondition, mockMatchMedia, withMountedRoot } from './helpers/dom-harness.js'
import { archiveQueryFixture, cardById, clickOverviewViewMenuItem, closeOverviewPreview as closePreview, conv, disposeOverviewTestEnv, groupDirectoryFixture, openDropdownTrigger, openOverviewFilters, overviewPreview as previewDialog, overviewScenarioStore, overviewSettle, overviewStore, runAct, setOverviewBatchMode, withArchiveOverview, withOverview, withQueryOverview } from './helpers/overview-harness.js'
import { clickMenuItem, openMenuAndClick } from './helpers/dom-interactions.js'
import { deferred, makeAsk, makeAssistantEntry, makeConversationDetail, makePlugin } from './helpers/fixtures.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { HelmxExternalStoreContext } from './helpers/store.js'

const e = React.createElement
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT } = await import('@helmx/protocol/browser')
import type { SidebarProps } from '../src/shell/Sidebar.js'
const { Sidebar } = await import('../src/shell/Sidebar.js')

afterEach(disposeOverviewTestEnv)

const statusTab = (scope: ParentNode, match: string, startsWith = false) =>
  [...scope.querySelectorAll<HTMLElement>('.overview-toolbar [role="tab"]')].find((b) => (startsWith ? b.textContent?.startsWith(match) : b.textContent?.includes(match)))
const sectionGroupKeys = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>('.overview-section')].map((el) => el.getAttribute('data-group-key'))
const applyHash = async (store: ReturnType<typeof overviewStore>, hash: string) => { await runAct(() => store.navActions.applyExternalLocation(parseLocationHash(hash))); await overviewSettle() }
const cardsCount = (root: ParentNode) => root.querySelectorAll('.overview-card').length
const expectPreview = (id: number) => assert.equal(previewDialog()?.querySelector('.text-muted.mono')?.textContent, `#${id}`)

test('contributed overview groups, URL scope and bucket totals track directory changes independently of cwd', async () => {
  const fixture = groupDirectoryFixture()
  const roster = fixture.pluginDocs['demo:teams/roster']
  Object.assign(roster, { defaultGroupId: 'home', groups: [...roster.groups, { id: 'home', label: 'Home' }], byConversation: { ...roster.byConversation, 3: 'home', 5: 'home' } })
  const store = overviewStore({
    ...fixture, primaryTarget: { kind: 'overview' },
    conversations: [conv({ id: 1, status: 'working' }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, tags: [ARCHIVED_TAG] })],
  })
  await withArchiveOverview(store, async ({ container }) => {
    await clickOverviewViewMenuItem(container, '[data-group-by-option="groups:demo:teams/roster"]')
    assert.deepEqual(sectionGroupKeys(container).sort(), ['groups:demo:teams/roster/a', 'groups:demo:teams/roster/b', 'groups:demo:teams/roster/home'])
    assert.ok(container.textContent?.includes('Alpha') && container.textContent.includes('Home'))
    const filters = await openOverviewFilters(container)
    await actClick(filters.querySelector<HTMLButtonElement>('button[aria-label="Team"]')!)
    const home = [...filters.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === 'Home')!
    await actClick(home)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'groups:demo:teams/roster', scope: 'groups:demo:teams/roster/home' } })
    assert.ok(cardsCount(container) === 1 && cardById(container, 3))
    await actClick(container.querySelector<HTMLButtonElement>('.overview-filter-trigger')!)
    await applyHash(store, '#/overview?sp.scope=groups%3Ademo%3Ateams%2Froster%2Fa&sp.group=groups%3Ademo%3Ateams%2Froster')
    assert.equal(cardsCount(container), 1)
    assert.ok(cardById(container, 1) && statusTab(container, 'Running')?.textContent?.includes('1'))
    assert.deepEqual(sectionGroupKeys(container), [])
    assert.equal(container.querySelector('.overview-filter-chip')?.textContent, 'Team Alpha')
    assert.ok(container.querySelector('.overview-scoped-newtopic-btn'))
    const doc = fixture.pluginDocs['demo:teams/roster']
    await runAct(() => store.updateLive((prev) => ({ ...prev, pluginDocs: { 'demo:teams/roster': { ...doc, revision: 3, byConversation: { 1: 'home', 2: 'a', 3: 'home', 4: 'a', 5: 'home' } } } })))
    assert.ok(cardById(container, 2) && !cardById(container, 1))
    await actClick(statusTab(container, 'Archived')!)
    assert.ok(cardById(container, 4) && !cardById(container, 5))
    assert.deepEqual(sectionGroupKeys(container), [])
    await actClick(container.querySelector<HTMLButtonElement>('.overview-filter-chip')!)
    assert.deepEqual(sectionGroupKeys(container).sort(), ['groups:demo:teams/roster/a', 'groups:demo:teams/roster/home'])
    assert.ok(!container.querySelector('.overview-sections .screen-section-head .helmx-status-light'))
    await actClick(buttonByText(container, /^Load more archived/))
    assert.equal(cardsCount(container), 2)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'groups:demo:teams/roster', bucket: 'archived' } })
    await runAct(() => store.updateLive((prev) => ({ ...prev, uiContributions: [] })))
    assert.ok(!container.textContent?.includes('Alpha'))
  })
})

test('固定项目按状态排列，已完成入口只显示该项目的未读结果', async () => {
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a', source: 'all' }
  const store = overviewStore({
    ...groupDirectoryFixture(), primaryTarget: { kind: 'overview', params },
    conversations: [conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'done', unread: true, pinned: true }), conv({ id: 4, status: 'done', unread: true, pinned: true })],
  })
  await withArchiveOverview(store, async ({ container }) => {
    assert.deepEqual(sectionGroupKeys(container), ['pinned', 'bucket:running'])
    assert.ok(cardsCount(container) === 2 && cardById(container, 4) && !cardById(container, 2))
    assert.match(statusTab(container, 'Completed')!.textContent!, /1/)
    await actClick(statusTab(container, 'Completed'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { ...params, bucket: 'unread_done' } })
    assert.ok(cardsCount(container) === 1 && cardById(container, 4))
  })
})

test('固定范围隐藏切换和重复分组，清空搜索、筛选和切换归档保留范围', async () => {
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a' }
  const store = overviewStore({
    ...groupDirectoryFixture(), primaryTarget: { kind: 'overview', params: { ...params, group: 'groups:demo:teams/roster', source: 'all' } },
    conversations: [conv({ id: 1 }), conv({ id: 2 }), conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, tags: [ARCHIVED_TAG] })],
  })
  patchOverviewSearchDebounceMs(5)
  await withArchiveOverview(store, async ({ container }) => {
    assert.match(container.querySelector('.pane-title')!.textContent!, /Team Alpha/)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { ...params, source: 'all' } })
    assert.equal(container.querySelectorAll('.overview-filter-chip').length, 1)
    const filters = await openOverviewFilters(container)
    assert.ok(!filters.querySelector('[aria-label="Team"]'))
    await actKey(filters, 'Escape')
    await actClick(container.querySelector('.overview-clear-filters-inline'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params })
    assert.ok(!container.querySelector('.overview-filter-trigger, .overview-filter-chip'))
    assert.ok(cardsCount(container) === 1 && cardById(container, 1))
    await actType(container.querySelector<HTMLInputElement>('.overview-search-box input')!, 'unknown')
    await waitForCondition(() => { const target = store.getPrimaryTarget(); return target.kind === 'overview' && target.params?.q === 'unknown' })
    await actClick(container.querySelector('.overview-clear-filters'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params })
    await actClick(statusTab(container, 'Archived'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { ...params, bucket: 'archived' } })
    assert.ok(cardsCount(container) === 1 && cardById(container, 4))
    await openDropdownTrigger(container.querySelector<HTMLButtonElement>('.overview-view-menu-btn')!)
    assert.ok(!document.querySelector('[data-group-by-option="groups:demo:teams/roster"]'))
    await clickMenuItem(document.querySelector('[data-group-by-option="date"]'))
    assert.deepEqual(sectionGroupKeys(container), ['date:earlier'])
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Restore (1)'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { ...params, bucket: 'archived', group: 'date' } })
  })
})

test('总览角色筛选直达根会话，错误入口和归档编号搜索仍指向对应的后代', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview', params: { profile: 'assistant' } }, conversations: [
    conv({ id: 1 }), conv({ id: 2, parentConversationId: 1, status: 'error', lastError: 'Build failed' }),
    conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, parentConversationId: 4, profileId: 'coder' }),
  ] })
  await withArchiveOverview(store, async ({ container }) => {
    await actClick(cardById(container, 1))
    expectPreview(1)
    await closePreview()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { profile: 'assistant' } })
    await actClick(container.querySelector('.overview-error-jump-btn'))
    expectPreview(2)
    await closePreview()
    await applyHash(store, '#/overview?sp.bucket=archived&sp.profile=assistant&sp.q=%235')
    await actClick(cardById(container, 5))
    expectPreview(5)
    assert.equal(store.getPrimaryTarget().kind, 'overview')
  })
})

test('切换固定项目与全局总览时重置选择和待提交的搜索，失效范围只允许显式退出', async () => {
  const fixture = groupDirectoryFixture()
  const store = overviewStore({
    ...fixture, primaryTarget: { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/a' } },
    conversations: [conv({ id: 1 }), conv({ id: 2 }), conv({ id: 3 })],
  })
  await withOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await actClick(cardById(container, 1))
    const search = () => container.querySelector<HTMLInputElement>('.overview-search-box input')!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await actType(search(), 'Alpha')
      await runAct(() => store.actions.openTarget({ kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/b' } }))
      await runAct(() => { vi.advanceTimersByTime(500) })
      assert.ok(cardsCount(container) === 1 && cardById(container, 2))
      assert.equal(search().value, '')
      assert.ok(!container.querySelector('.overview-batch-bar'))
    } finally { vi.useRealTimers() }
    for (const suffix of ['', '&sp.scope=a&sp.scope=b']) {
      await applyHash(store, `#/overview?sp.fixed=1${suffix}`)
      assert.ok(cardsCount(container) === 0 && !container.querySelector('.overview-view-menu-btn'))
      assert.match(container.textContent!, /no longer exists/)
    }
    await actClick(buttonByText(container, 'All conversations'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
    assert.ok(cardsCount(container) === 3 && !container.querySelector('.overview-batch-bar'))
    await applyHash(store, '#/overview?sp.scope=groups:demo:teams/roster/a&sp.fixed=1')
    await runAct(() => store.updateLive(prev => ({ ...prev, uiContributions: [] })))
    assert.equal(cardsCount(container), 0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope: 'groups:demo:teams/roster/a', fixed: '1' } })
    await actClick(buttonByText(container, 'All conversations'))
    assert.ok(cardsCount(container) === 3)
  })
})

test('项目总览独立保留标签与历史，空项目复用带项目范围的草稿', async () => {
  const fixture = groupDirectoryFixture()
  const roster = fixture.pluginDocs['demo:teams/roster']
  const alpha = { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/a' } } as const
  const beta = { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/b' } } as const
  Object.assign(fixture.uiContributions[0]!.spec.conversationGroups, { links: [
    { icon: 'settings', label: 'Team settings' },
    { icon: 'link', label: 'Move here', params: { dialog: 'move' }, activeOnly: true },
  ] })
  const store = overviewStore({ ...fixture, primaryTarget: alpha,
    pluginDocs: { 'demo:teams/roster': { ...roster, byConversation: { 2: 'b' } } }, conversations: [conv({ id: 2 })],
  })
  const location = { primaryTarget: alpha, activeModal: null, rightFrame: null }
  assert.ok(shouldPushLocationHistory(location, { ...location, primaryTarget: beta }))
  assert.ok(!shouldPushLocationHistory(location, { ...location, primaryTarget: { ...alpha, params: { ...alpha.params, q: 'keyword' } } }))
  await withOverview(store, async ({ container }) => {
    const editor = () => container.querySelector<HTMLTextAreaElement>('.agent-standby-embedded textarea.composer-textarea')
    assert.ok(editor())
    const draft = standbyDraftKey({ panel: 'primary', profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' } })
    await runAct(() => { updateStandbyDraft(draft, { text: 'First topic draft' }) })
    assert.equal(editor()?.value, 'First topic draft')
    await actClick(container.querySelector('[aria-label="Team settings"]'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', teamId: 'a' } })
    await runAct(() => store.actions.openTarget(beta))
    assert.ok(cardById(container, 2) && !editor())
    const projectTabs = store.getWorkspaceTabs().strip.tabs.filter(tab => tab.key.startsWith('overview?'))
    assert.deepEqual(projectTabs.map(tab => tab.label), ['Alpha', 'Beta'])
    await runAct(() => { store.actions.activateWorkspaceTab(projectTabs[0]!.key) })
    assert.deepEqual(store.getPrimaryTarget(), alpha)
    assert.equal(editor()?.value, 'First topic draft')
    await runAct(() => store.updateLive(state => ({ ...state, pluginDocs: { 'demo:teams/roster': {
      ...roster, revision: 3, byConversation: { 1: 'a', 2: 'b' },
    } }, conversations: [conv({ id: 1 }), conv({ id: 2 })] })))
    assert.ok(cardById(container, 1) && !editor())
    await openMenuAndClick(container.querySelector('.overview-view-menu-btn'), 'Move here')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', teamId: 'a', dialog: 'move' } })
  })
})

test('分屏固定项目删除后保留参数并明确提示，返回全局只作用于分屏', async () => {
  const fixture = groupDirectoryFixture()
  const params = { scope: 'groups:demo:teams/roster/a', fixed: '1' }
  const store = overviewStore({ ...fixture, rightTarget: { kind: 'overview', params }, conversations: [conv({ id: 1 }), conv({ id: 2 })] })
  await withOverview(store, async ({ container }) => {
    await actClick(statusTab(container, 'Running'))
    await actClick(container.querySelector('.overview-clear-filters'))
    await setOverviewBatchMode(container, true)
    await actClick(cardById(container, 1))
    await runAct(() => store.actions.setScreenParams({ q: 'Alpha' }, { split: true }))
    const doc = fixture.pluginDocs['demo:teams/roster']
    await runAct(() => store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': { ...doc, groups: doc.groups.slice(1) } } })))
    assert.ok(!container.querySelector('.overview-card, .overview-batch-bar, .overview-view-menu-btn'))
    assert.match(container.textContent!, /no longer exists/)
    assert.equal(container.querySelector('.pane-title')?.textContent, 'Conversation overview')
    assert.deepEqual(store.getRightTarget(), { kind: 'overview', params: { ...params, q: 'Alpha' } })
    await actClick(buttonByText(container, 'All conversations'))
    assert.deepEqual(store.getRightTarget(), { kind: 'overview' })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(cardsCount(container), 2)
  }, true)
})

test('按日期分组在本地午夜更新，跨日不依赖新会话或活动秒表', async () => {
  const now = new Date(2026, 6, 12, 23, 59, 59)
  const store = overviewStore({ conversations: [conv({ id: 1, touchedAt: now.getTime(), updatedAt: now.getTime() }),
    conv({ id: 2, touchedAt: new Date(2026, 6, 11, 18).getTime(), updatedAt: new Date(2026, 6, 11, 18).getTime() })],
    primaryTarget: { kind: 'overview', params: { group: 'date' } } })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now })
  try {
    await withOverview(store, async ({ container }) => {
      assert.deepEqual(sectionGroupKeys(container), ['date:today', 'date:yesterday'])
      await runAct(() => { vi.advanceTimersByTime(1000) })
      assert.deepEqual(sectionGroupKeys(container), ['date:yesterday', 'date:earlier'])
    })
  } finally { vi.useRealTimers() }
})

test('项目搜索同步运行和归档计数，目录更新及显式范围仍约束结果', async () => {
  const fixture = groupDirectoryFixture()
  const store = overviewStore({ ...fixture, primaryTarget: { kind: 'overview', params: { q: 'Alpha' } }, conversations: [
    conv({ id: 1, status: 'working' }), conv({ id: 2, title: 'Alpha notes' }), conv({ id: 3 }),
    conv({ id: 4, tags: [ARCHIVED_TAG] }), conv({ id: 5, tags: [ARCHIVED_TAG] }),
  ] })
  await withArchiveOverview(store, async ({ container }) => {
    assert.equal(cardsCount(container), 2)
    assert.ok(statusTab(container, 'Running')?.textContent?.includes('1'))
    assert.ok(statusTab(container, 'Archived')?.textContent?.includes('1'))
    await actClick(statusTab(container, 'Archived')!)
    assert.ok(cardsCount(container) === 1 && cardById(container, 4))
    await applyHash(store, '#/overview?sp.q=Alpha&sp.scope=groups%3Ademo%3Ateams%2Froster%2Fa')
    assert.ok(cardsCount(container) === 1 && cardById(container, 1))
    const doc = fixture.pluginDocs['demo:teams/roster']
    const updated = {
      ...doc, revision: 3, byConversation: { ...doc.byConversation, 3: 'c' },
      groups: doc.groups.map(g => g.id === 'a' ? { ...g, label: 'Renamed' } : g),
    }
    await runAct(() => store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': updated } })))
    assert.equal(cardsCount(container), 0)
    await applyHash(store, '#/overview?sp.q=Alpha')
    assert.ok(cardsCount(container) === 1 && cardById(container, 2))
    await applyHash(store, '#/overview?sp.q=Closed')
    assert.equal(cardsCount(container), 0)
  })
})

test('总览加载、失败和项目归档都保留分屏范围，归档后关闭新话题入口', async () => {
  const fixture = groupDirectoryFixture()
  const scope = 'groups:demo:teams/roster/a'
  const right = { kind: 'overview' as const, params: { scope, source: 'all' } }
  const store = overviewStore({
    ...fixture, rightTarget: right, conversations: [conv({ id: 1 }), conv({ id: 2 })],
    actionOverrides: { ensurePluginDoc: async () => undefined },
  })
  await withOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await runAct(() => store.updateLive((prev) => ({ ...prev, pluginDocs: {} })))
    const assertLocked = () => {
      assert.equal(cardsCount(container), 0)
      assert.ok(!container.querySelector('.overview-batch-bar, .overview-newtopic-btn, .overview-scoped-newtopic-btn, .overview-view-menu-btn'))
      assert.deepEqual(store.getRightTarget(), right)
    }
    assertLocked()
    await runAct(() => store.reportLoad('doc:demo:teams/roster', new Error('offline')))
    assertLocked()
    assert.ok(buttonByText(container, 'Retry'))
    const doc = fixture.pluginDocs['demo:teams/roster']
    await runAct(() => store.updateLive((prev) => ({ ...prev, pluginDocs: { 'demo:teams/roster': { ...doc, groups: doc.groups.map(g => ({ ...g, archived: true })) } } })))
    assert.ok(!container.querySelector('.overview-batch-bar'))
    assert.deepEqual(store.getRightTarget(), right)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.ok(cardsCount(container) === 1 && cardById(container, 1))
    assert.ok(!container.querySelector('.overview-scoped-newtopic-btn'))
  }, true)
})

test('手机总览从分屏新建项目会话，聚焦该范围并保留前一目录的草稿入口', async () => {
  const media = mockMatchMedia((q) => q.includes('max-width'), { innerWidth: 390 })
  try {
    const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' }, cwd: '/before' }
    const store = overviewStore({ ...groupDirectoryFixture(), profiles: [{ id: 'coder', name: 'Coder' }] })
    store.actions.openTarget(old, { split: true })
    updateStandbyDraft(standbyDraftKey({ panel: 'split', ...old }), { text: 'earlier' })
    store.actions.openTarget({ kind: 'overview', params: { scope: 'groups:demo:teams/roster/a' } }, { split: true })
    await withOverview(store, async ({ container }) => {
      await actClick(container.querySelector<HTMLButtonElement>('.overview-scoped-newtopic-btn')!)
      const current = { kind: old.kind, profileId: old.profileId, draftScope: old.draftScope }
      assert.deepEqual(store.getRightTarget(), { ...current, draftId: standbyDraftKey({ panel: 'split', ...current }) })
      assert.equal(getStandbyFocusRequest()?.panel, 'split')
      assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
      const draftId = standbyDraftKey({ panel: 'split', ...old })
      await runAct(async () => store.actions.activateRightTab(`a:draft:${draftId}`))
      assert.deepEqual(store.getRightTarget(), { ...old, draftId })
    }, true)
  } finally { media.restore(); resetStandbyDrafts() }
})

test('ConversationOverview：后台执行状态灯、网格渲染、主/分屏打开与未读已看清零', async () => {
  await withOverview(overviewStore({
    conversations: [conv({ id: 5, title: '后台在跑', profileId: 'coder', createdAt: 9000 }), conv({ id: 51, parentConversationId: 5, title: '后台子代理', status: 'working', createdAt: 9100, updatedAt: 9200 })],
    primaryTarget: { kind: 'overview' },
    uiContributions: [{ pluginId: 'builtin:workflow', surface: 'workbench.panel' as const, spec: { id: 'runs', label: { en: 'Runs' }, badge: { doc: 'run-badges', byConversationField: 'byConversation' } } }],
    pluginDocs: { 'builtin:workflow/run-badges': { byConversation: { '5': { count: 1, tone: 'accent', footerText: '1 Running' } } } },
  }), ({ container }) => {
    const card = container.querySelector<HTMLElement>('.overview-card')!
    assert.ok(card.querySelector('.overview-card-head-meta .overview-card-status-slot .status-dot-working') !== null)
    assert.ok(card.querySelector('.overview-card-open .status-dot') === null && card.querySelectorAll('.overview-card-head .status-dot').length === 1)
    assert.match(card.textContent!, /Running in background/)
    assert.doesNotMatch(card.textContent!, /后台子代理|sub-conversations?/)
    assert.ok(!card.querySelector('.overview-chip, .helmx-list-row'))
  })

  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    const cards = container.querySelectorAll('.overview-card')
    assert.equal(cards.length, 3)
    assert.ok(cards[0]!.textContent?.includes('出错的重构'))
    assert.ok(cards[0]!.querySelector('.overview-card-head .status-dot-blocked'))
    const reason = cards[0]!.querySelector('.overview-card-attention')!
    assert.equal(reason.textContent, 'Waiting for you')
    assert.equal(cards[0]!.querySelector('.overview-card-open')?.getAttribute('aria-describedby'), reason.id)
    assert.ok(cards[1]!.querySelector('.overview-card-head .status-dot-working') !== null && cards[1]!.querySelector('.conv-activity-line')?.textContent === 'Generating' && container.textContent?.includes('3 conversation groups'))

    await actClick(cards[0] as HTMLElement)
    expectPreview(11)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' })
    assert.equal(store.getNavSlice().activeModal, null)
    await closePreview()
    const menuTrigger = cards[0]!.querySelector<HTMLButtonElement>('.overview-card-actions button[aria-haspopup="menu"]')!
    const findOpenRight = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Open in workbench'))!
    await openDropdownTrigger(menuTrigger)
    assert.ok(document.querySelectorAll('[role="separator"]').length > 0)
    await actClick(findOpenRight())
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])

    await runAct(() => flushMacrotask(0))
    await openDropdownTrigger(menuTrigger)
    await actClick(findOpenRight())
    assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 11 })
  })

  const done = conv({ id: 8, status: 'done', unread: true, lastEntryId: 45, runDurationMs: 3000 })
  const unreadStore = overviewStore({ conversations: [done, conv({ id: 9, status: 'done', unread: false })], primaryTarget: { kind: 'overview' },
    conversationDetails: { 8: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Build completed successfully.', { id: 45 })] }) } })
  await withOverview(unreadStore, async ({ container }) => {
    const card = cardById(container, 8)!
    assert.ok(card.querySelector('.status-dot-done') && !cardById(container, 9)?.querySelector('.status-dot-done'))
    assert.equal(card.querySelector('.overview-card-result')?.textContent, 'Build completed successfully.')
    await actClick(buttonByText(card, 'View result'))
    expectPreview(8)
    assert.ok(previewDialog()?.querySelector('textarea'))
    assert.ok(statusTab(container, 'Completed')?.textContent?.includes('1'))
    assert.equal(unreadStore.getPrimaryTarget().kind, 'overview')
    await actClick(previewDialog()?.querySelector('button[aria-label="Open in workbench"]'))
    assert.deepEqual(unreadStore.getRightTarget(), { kind: 'conversation', conversationId: 8, entryId: 45 })
    assert.ok(cardById(container, 8)?.querySelector('.status-dot-done') === null && statusTab(container, 'Completed')?.textContent?.includes('0'))
  })
})

test('ConversationOverview：深链 sp.* 恢复/修复与来源筛选横幅', async () => {
  const deepStore = overviewStore({
    conversations: [conv({ id: 1, title: '出错的重构', status: 'error', createdAt: 9000 }), conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000 }), conv({ id: 3, title: '安静会话', profileId: 'coder', createdAt: 7000 })],
    primaryTarget: { kind: 'overview', params: { profile: 'coder' } },
  })
  await withOverview(deepStore, async ({ container }) => {
    assert.ok(cardsCount(container) === 2 && container.textContent?.includes('2 of 3 conversation groups'))
    await applyHash(deepStore, '#/overview?sp.bucket=bogus&sp.q=%E8%B0%83%E7%A0%94')
    assert.deepEqual(deepStore.getNavSlice().primaryTarget, { kind: 'overview', params: { q: '调研' } })
    assert.ok(cardsCount(container) === 1 && container.querySelector('.overview-card')?.textContent?.includes('在跑的调研'))
  })

  await withOverview(overviewStore({ conversations: [conv({ id: 2, cwd: '/work/alpha', createdAt: 9000 }), conv({ id: 3, createdAt: 8000 })], primaryTarget: { kind: 'overview' } }), async ({ container }) => {
    // 仅一个项目但仍有未指定目录的会话：项目筛选保留
    const popover = await openOverviewFilters(container)
    assert.deepEqual([...popover.querySelectorAll<HTMLElement>('.overview-filter-select .helmx-select-trigger')].map((el) => el.getAttribute('aria-label')), ['Filter by directory'])
  })

  const mixed = overviewStore({
    conversations: [
      conv({ id: 10, title: '人类主线对话', createdAt: 9000 }),
      conv({ id: 11, title: 'Cron · morning', ownedBy: 'helmx', tags: ['trigger', 'cron:morning'], status: 'done', unread: true, createdAt: 9500 }),
      conv({ id: 12, title: 'Cron · broken', ownedBy: 'helmx', tags: ['trigger', 'cron:broken'], status: 'error', lastError: 'network timeout', createdAt: 9600 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(mixed, async ({ container }) => {
    assert.ok(cardsCount(container) === 1 && container.querySelector('.overview-card')?.textContent?.includes('人类主线对话') && container.querySelector('.overview-active-filters') === null)
    await actClick(container.querySelector<HTMLButtonElement>('.overview-automated-banner .overview-automated-banner-btn')!)
    assert.deepEqual(mixed.getNavSlice().primaryTarget, { kind: 'overview', params: { source: 'automated', bucket: 'needs_attention' } })
    const trigger = (await openOverviewFilters(container)).querySelector<HTMLElement>('[aria-label="Filter by source"]')!
    assert.match(trigger.textContent ?? '', /Automated \(2\)/)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('Cron · broken') && container.querySelector('.overview-automated-banner') === null)

    // 已生效条件可见可清除：条件标签显示来源，点击即清除该维度（仍写回 sp.* 单一状态）
    const chips = container.querySelector<HTMLElement>('.overview-active-filters')!
    const sourceChip = chips.querySelector<HTMLButtonElement>('.overview-filter-chip')!
    assert.ok(sourceChip.getAttribute('aria-pressed') === 'true' && sourceChip.textContent === 'Source Automated' && chips.textContent?.includes('Clear filters') && sourceChip.getAttribute('aria-label') === 'Remove filter Source: Automated')
    await actClick(sourceChip)
    assert.deepEqual(mixed.getNavSlice().primaryTarget, { kind: 'overview', params: { bucket: 'needs_attention' } })
    assert.ok(container.querySelector('.overview-active-filters') === null && container.querySelector('.overview-automated-banner') !== null)
    // 芯片移除后焦点落到仍可见的「筛选」入口而不是 body
    assert.ok(document.activeElement === container.querySelector<HTMLButtonElement>('.overview-filter-trigger'))
    await runAct(() => mixed.actions.openTarget({ kind: 'overview', params: { project: '/tmp', profile: 'assistant', node: 'local' } }))
    assert.deepEqual([...container.querySelectorAll<HTMLElement>('.overview-filter-chip')].map((el) => el.textContent), ['Directory tmp', 'Agent 个人助理', 'Node Local'])
    assert.ok(container.querySelector<HTMLElement>('[aria-label="Active filters"]') !== null && cardsCount(container) === 1)
    await actClick(container.querySelector<HTMLButtonElement>('.overview-clear-filters-inline')!)
    assert.deepEqual(mixed.getNavSlice().primaryTarget, { kind: 'overview' })
    assert.ok(container.querySelector('.overview-active-filters') === null && document.activeElement === container.querySelector<HTMLButtonElement>('.overview-filter-trigger'))
  })

  await withOverview(overviewStore({ locale: 'zh-CN', primaryTarget: { kind: 'overview', params: { source: 'automated' } }, conversations: [conv({ id: 10 }), conv({ id: 11, ownedBy: 'helmx', status: 'done' }), conv({ id: 12, ownedBy: 'helmx' })] }), async ({ container }) => {
    assert.match((await openOverviewFilters(container)).querySelector<HTMLElement>('[aria-label="按来源筛选"]')?.textContent ?? '', /自动化会话 \(2\)/)
    assert.equal(container.querySelector<HTMLElement>('.overview-filter-chip')?.textContent, '来源 自动化会话')
  })
  // 深链带入的来源筛选即使当前无自动化会话也保留控件供清除
  await withOverview(overviewStore({ locale: 'zh-CN', primaryTarget: { kind: 'overview', params: { source: 'automated' } }, conversations: [conv({ id: 10 })] }), async ({ container }) => {
    assert.equal((await openOverviewFilters(container)).querySelector<HTMLElement>('[aria-label="按来源筛选"]')?.textContent?.trim(), '自动化会话')
    assert.ok(container.querySelector('.overview-filter-chip') !== null && cardsCount(container) === 0)
    // 清掉唯一无效果维度后筛选入口一并消失，焦点顺延到视图菜单按钮
    await actClick(container.querySelector<HTMLButtonElement>('.overview-filter-chip')!)
    assert.ok(container.querySelector('.overview-filter-trigger') === null && container.querySelector('.overview-filter-chip') === null && document.activeElement === container.querySelector<HTMLButtonElement>('.overview-view-menu-btn'))
  })
})

test('an open overview recovers after a failed refresh and moves the last background run to unread', async () => {
  const root = conv({ id: 1, status: 'working', runStartedAt: Date.now() - 1000 })
  const child = conv({ id: 2, parentConversationId: 1, status: 'working' })
  const done = { ...root, status: 'done' as const, unread: true, stateChangeSeq: 2, runStartedAt: undefined }
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [root, child] })
  let fail = false
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
    if (fail) return Response.json({ error: { code: 'unavailable', message: 'Network interrupted' } }, { status: 503 })
    return archiveQueryFixture(store, json as ConversationTreeQuery)
  } }, () => withQueryOverview(store, async ({ container }) => {
    const update = (conversations: typeof root[]) => act(async () => store.updateLive(s => ({ ...s, seq: s.seq + 1, conversations })))
    await update([done, child])
    assert.deepEqual(sectionGroupKeys(container), ['bucket:running'])
    fail = true
    await update([{ ...done, title: 'Updated' }, child])
    assert.match(container.textContent!, /Network interrupted/)
    assert.match(container.textContent!, /Syncing conversations/)
    assert.ok(!container.querySelector('.overview-running-activity'))
    fail = false
    await update([done, { ...child, status: 'idle', stateChangeSeq: 2 }])
    assert.deepEqual(sectionGroupKeys(container), ['bucket:unread_done'])
    assert.match(statusTab(container, 'Running')!.textContent!, /0/)
    assert.match(statusTab(container, 'Completed')!.textContent!, /1/)
    assert.doesNotMatch(container.textContent!, /Network interrupted|Running in background/)
    assert.ok(cardById(container, 1) && !container.querySelector('.overview-running-activity'))
    assert.ok(container.querySelector('.overview-unread-mark-btn'))
    fail = true
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [makeAsk({ conversationId: done.id })] })))
    assert.ok(!container.querySelector('.overview-unread-mark-btn, .overview-mark-all-read-btn'))
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [] })))
    await update([done, { ...child, status: 'working', quiet: true, stateChangeSeq: 3 }])
    assert.ok(!container.querySelector('.overview-unread-mark-btn, .overview-mark-all-read-btn'))
    assert.match(container.textContent!, /Syncing conversations/)
  }))
})

test('失去前台期间暂停取页，恢复时两个总览共享目录和卡片请求，即使没有新的 SSE 事件', async () => {
  const root = conv({ id: 1, status: 'working' })
  let server = [root]
  const target = { kind: 'overview' } as const
  const store = overviewStore({ primaryTarget: target, rightTarget: target, conversations: [root] })
  const hidden = vi.spyOn(document, 'hidden', 'get')
  const show = (value: boolean) => act(async () => {
    hidden.mockReturnValue(!value)
    document.dispatchEvent(new Event('visibilitychange'))
  })
  try {
    await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => archiveQueryFixture(store, json as ConversationTreeQuery, server) },
      ({ calls }) => withQueryOverview(store, ({ container: main }) => withQueryOverview(store, async ({ container: split }) => {
        const before = calls.length
        await show(false)
        await act(async () => store.updateLive(s => ({ ...s, conversations: [{ ...root, title: 'Renamed' }] })))
        assert.equal(calls.length, before)
        server = [{ ...root, stateChangeSeq: 2, status: 'done', unread: true }]
        await show(true)
        for (const container of [main, split]) {
          assert.deepEqual(sectionGroupKeys(container), ['bucket:unread_done'])
          assert.ok(cardById(container, 1)?.querySelector('.status-dot-done'))
        }
        const reads = () => calls.slice(before).filter(call => call.pathname === '/api/conversations/query')
        assert.equal(reads().length, 2)
        await show(false)
        server = [{ ...root, stateChangeSeq: 3, status: 'idle' }]
        await show(true)
        for (const container of [main, split]) assert.deepEqual(sectionGroupKeys(container), ['bucket:idle'])
        assert.equal(reads().length, 4)
      }, true)))
  } finally { hidden.mockRestore() }
})

test('保活总览恢复后继续提交切走前未完成的搜索', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const { KeepAliveBoundary } = await import('@helmx/ui')
  const store = overviewScenarioStore()
  const view = (active: boolean) => e(HostStoreProviders, { value: store },
    e(KeepAliveBoundary, { active, children: e(ConversationOverview, { active }) }))
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => archiveQueryFixture(store, json as ConversationTreeQuery) },
    () => withMountedRoot(view(true), async ({ container, rerender }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await actType(container.querySelector<HTMLInputElement>('.overview-search-box input'), '#2')
        await rerender(view(false))
        await runAct(() => { vi.advanceTimersByTime(500) })
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
        await rerender(view(true))
        await runAct(() => { vi.advanceTimersByTime(500) })
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: '#2' } })
        assert.ok(cardById(container, 2) && cardsCount(container) === 1)
      } finally { vi.useRealTimers() }
    }))
})

test('查询期间多次变更合并为一次追赶，旧返回不能覆盖完成事件', async () => {
  const root = conv({ id: 1, status: 'working' })
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [root] })
  const release = deferred<void>()
  let catalogs = 0
  await withFetchJson({ 'POST /api/conversations/query': async ({ json }: RecordedFetchCall) => {
    const query = json as ConversationTreeQuery
    const reply = archiveQueryFixture(store, query)
    if (query.groupsOnly && ++catalogs === 2) await release.promise
    return reply
  } }, () => withQueryOverview(store, async ({ container }) => {
    for (const seq of [2, 3, 4]) {
      await act(async () => store.updateLive(s => ({ ...s, seq, conversations: [{ ...root, title: `Title ${seq}`, stateChangeSeq: seq,
        status: seq === 4 ? 'done' : 'working', unread: seq === 4 }] })))
    }
    assert.equal(catalogs, 2)
    await act(async () => release.resolve())
    assert.equal(catalogs, 3)
    assert.deepEqual(sectionGroupKeys(container), ['bucket:unread_done'])
    assert.match(cardById(container, 1)!.textContent!, /Title 4/)
  }))
})

test('首次查询失败自动退避，网络恢复立即重试，成功后停止计时', async () => {
  const store = overviewScenarioStore()
  let attempts = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
      const input = json as ConversationTreeQuery
      if (input.groupsOnly && ++attempts < 3) throw new TypeError('Offline')
      return archiveQueryFixture(store, input)
    } }, () => withQueryOverview(store, async ({ container }) => {
      assert.match(container.textContent!, /Offline/)
      await runAct(() => { vi.advanceTimersByTime(1000) })
      assert.equal(attempts, 2)
      await runAct(() => { vi.advanceTimersByTime(1500) })
      assert.equal(attempts, 2)
      await act(async () => { window.dispatchEvent(new Event('online')) })
      assert.equal(cardsCount(container), 3)
      await runAct(() => { vi.advanceTimersByTime(30_000) })
      assert.equal(attempts, 3)
    }))
  } finally { vi.useRealTimers() }
})

test('running overview shows one active call with its original name independently of plugin progress', async () => {
  const pluginId = 'demo-progress'
  const module = 'progress.tsx'
  seedPluginClientModule(pluginId, module, {
    Progress: ({ conversation }: { conversation: { id: number } }) => e('span', null, `Checklist #${conversation.id}`),
  })
  const now = Date.now()
  const store = overviewStore({
    locale: 'zh-CN',
    primaryTarget: { kind: 'overview' },
    conversations: [conv({ id: 1, status: 'working', runStartedAt: now - 60_000 }),
      conv({ id: 2, status: 'working', quiet: true, runStartedAt: now - 10_000, doing: 'Private review' }),
      ...[21, 22].map(id => conv({ id, parentConversationId: 2, status: 'working', quiet: true }))],
    conversationLives: { 1: { conversationId: 1, text: '', updatedAt: now, tools: [
      { callId: 'verify', toolName: 'bash', input: { command: 'cd /work/helm && pnpm verify' }, status: 'running', startedAt: now - 6000, result: 'Running 15/30 tests' },
      { callId: 'read', toolName: 'read', input: { path: '/work/helm/AGENTS.md' }, status: 'done' },
      { callId: 'edit', toolName: 'edit', input: { path: '/work/helm/packages/web/results.ts' }, status: 'done' },
    ] } },
    plugins: [{ id: pluginId, name: 'Demo', version: '1.0.0', enabled: true, hooks: [], actions: [], tools: [], clientHashes: { [module]: 'seeded' } }],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'progress', target: OVERVIEW_CARD_PROGRESS_SLOT, client: { module, export: 'Progress' } } }],
  })
  await withOverview(store, async ({ container }) => {
    const card = cardById(container, 1)!
    const activity = card.querySelector('.overview-running-activity')!
    assert.equal(card.querySelector('.overview-card-progress-slot')?.textContent, 'Checklist #1')
    const review = cardById(container, 2)!
    assert.equal(review.querySelector('.overview-card-progress-slot')?.textContent, 'Checklist #2')
    assert.doesNotMatch(review.textContent!, /Private review/)
    assert.match(review.textContent!, /2 个子会话运行中/)
    assert.match(review.textContent!, /已运行/)
    const toolNames = () => Array.from(activity.querySelectorAll('.conv-activity-label'), label => label.textContent)
    assert.deepEqual(toolNames(), ['bash'])
    assert.equal(activity.querySelector('.conv-activity-text')?.textContent, 'pnpm verify')
    assert.match(activity.querySelector('.conv-activity-elapsed')?.textContent ?? '', /\d+s/)
    assert.doesNotMatch(activity.textContent!, /15\/30|AGENTS\.md|results\.ts/)
    await runAct(() => store.updateLive(s => {
      const live = s.conversationLives[1]!
      return { ...s, uiContributions: [], plugins: s.plugins.map(plugin => ({ ...plugin, enabled: false })),
        conversationLives: { ...s.conversationLives, 1: { ...live, tools: live.tools.map(tool => tool.callId === 'edit'
          ? { ...tool, status: 'running', startedAt: now } : { ...tool, status: 'done' }) } },
      }
    }))
    assert.ok(!card.querySelector('.overview-card-progress-slot'))
    assert.ok(card.querySelector('.overview-running-activity') === activity)
    assert.deepEqual(toolNames(), ['edit'])
    assert.equal(activity.querySelector('.conv-activity-text')?.textContent, '…/web/results.ts')
  })
})

test('总览在手机弹层内选中指定子会话审批并保留原页', async () => {
  const media = mockMatchMedia(query => query.includes('max-width'))
  const child = conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 2 })
  const target = { kind: 'overview' as const, params: { bucket: 'needs_attention' } }
  const detail = makeConversationDetail(child)
  const store = overviewStore({ primaryTarget: target, conversations: [conv({ id: 1 }), child],
    conversationDetails: { 11: detail },
    pendingAsks: [makeAsk({ id: 'first', conversationId: 11 }), makeAsk({ id: 'second', conversationId: 11, createdAt: 2 })],
  })
  try {
    await withFetchJson({ 'GET /api/conversations/11': () => detail }, () => withOverview(store, async ({ container }) => {
      await actClick(buttonByText(container, /1 more pending/i))
      await actClick(buttonByText(container, /Ask second/))
      expectPreview(11)
      assert.ok(previewDialog()?.classList.contains('helmx-mobile-sheet'))
      assert.match(previewDialog()?.querySelector('.ask-dock-panel:not([hidden])')?.textContent ?? '', /Ask second/)
      assert.deepEqual(store.getPrimaryTarget(), target)
      assert.equal(store.getNavSlice().requestedAsk, undefined)
      await closePreview()
      const request = buttonByText(container, /Ask second/)
      await actClick(request)
      const openInWorkbench = () => previewDialog()?.querySelector('button[aria-label="Open in workbench"]')
      await waitForCondition(() => !!openInWorkbench())
      const firstAsk = [...previewDialog()!.querySelectorAll('[role="tab"]')].find(tab => tab.textContent?.includes('Ask first'))
      await actClick(firstAsk)
      assert.match(previewDialog()?.querySelector('.ask-dock-panel:not([hidden])')?.textContent ?? '', /Ask first/)
      await actClick(openInWorkbench())
      assert.deepEqual(store.getPrimaryTarget(), target)
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 11 })
      assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 11, id: 'first' })
    }))
  } finally { media.restore() }
})

test('纯用量与流式更新不重绘侧栏或无关卡片，不重查总览，版本变化仍复核', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const running = conv({ id: 1, status: 'working' })
  const { ConversationActivityLine } = await import('../src/conversation/ConversationActivityLine.js')
  const rendered: number[] = []
  seedPluginClientModule('demo:counts', 'counter.tsx', {
    Counter: ({ rootConversation }: { rootConversation: typeof running }) => {
      rendered.push(rootConversation.id)
      return e('span', { className: 'usage-count' }, rootConversation.contextUsage?.tokens)
    },
  })
  const idle = conv({ id: 2 })
  const fixture = groupDirectoryFixture()
  const store = overviewStore({ ...fixture, conversations: [idle, running], conversationDetails: { 1: makeConversationDetail(running) },
    primaryTarget: { kind: 'overview' }, rightTarget: { kind: 'conversation', conversationId: 1 },
    plugins: [...fixture.plugins, makePlugin({ id: 'demo:counts', clientHashes: { 'counter.tsx': 'seeded' } })],
    uiContributions: [...fixture.uiContributions, { pluginId: 'demo:counts', surface: 'plugin.slot',
      spec: { id: 'counter', target: OVERVIEW_CARD_META_SLOT, client: { module: 'counter.tsx', export: 'Counter' } } }],
  })
  store.updateLive(live => ({ ...live, seq: 0 }))
  let queries = 0, sidebar = 0, activity = 0
  const upsert = (conversation: typeof running) => runAct(() => store.updateLive(live => applyEventFrame(live, {
    seq: live.seq + 1, event: { type: 'conversation.upsert', conversation },
  })))
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    queries++
    return archiveQueryFixture(store, call.json as ConversationTreeQuery)
  } }, () => withMountedRoot(e(HostStoreProviders, { value: store },
    e(React.Profiler, { id: 'sidebar', onRender: () => { sidebar++ } }, e(Sidebar)),
    e(React.Profiler, { id: 'activity', onRender: () => { activity++ } }, e(ConversationActivityLine, { conversationId: 1, status: 'working' })),
    e(ConversationOverview)), async ({ container }) => {
    assert.deepEqual(new Set(rendered), new Set([1, 2]))
    const initial = queries
    assert.ok(initial > 0)
    sidebar = 0
    rendered.length = 0
    for (let i = 1; i <= 5; i++) {
      activity = 0
      await upsert({ ...running, tags: [], contextUsage: { tokens: i, contextWindow: 1000 } })
      assert.equal(activity, 0)
      await runAct(() => store.updateLive(s => applyTransientLiveFrame(s, { live: {
        conversationId: 1, text: `output ${i}`, tools: [], updatedAt: i,
      } })))
    }
    assert.ok(activity > 0)
    assert.equal(store.getConversationDetail(1)?.contextUsage?.tokens, 5)
    assert.equal(store.getConversationSummary(1)?.contextUsage?.tokens, 5)
    assert.equal(cardById(container, 1)!.querySelector('.usage-count')?.textContent, '5')
    assert.match(cardById(container, 1)!.textContent!, /output 5/)
    assert.deepEqual([sidebar, rendered.filter(id => id === 2).length, queries], [0, 0, initial])
    rendered.length = 0
    await upsert({ ...running, stateChangeSeq: 2, title: 'Renamed' })
    assert.ok(queries > initial)
    assert.equal(cardById(container, 1)!.querySelector('.overview-card-title')?.textContent, 'Renamed')
    assert.ok(!rendered.includes(2))
    const afterRename = queries
    await upsert({ ...idle, touchedAt: 9000 })
    assert.ok(queries > afterRename)
    assert.equal(cardById(container, 2)!.querySelector('time')?.getAttribute('datetime'), new Date(9000).toISOString())
  }))
})

test('ConversationOverview：卡片 meta slot 卸载零残留与侧栏总览入口/rail 状态点契约', async () => {
  const received: Array<Record<string, unknown>> = []
  seedPluginClientModule('demo-desk', 'overview-meta.tsx', {
    AppOverviewCardMeta: (props: Record<string, unknown>) => {
      received.push(props)
      return e('button', { type: 'button', className: 'app-overview-pill-stub', onClick: (ev: React.SyntheticEvent) => ev.stopPropagation() }, `A-1 @${(props['rootConversation'] as { id: number }).id}`)
    },
  })
  const slotStore = overviewStore({
    conversations: [conv({ id: 1, title: '应用会话', tags: ['app'], status: 'working', createdAt: 9000 }), conv({ id: 11, parentConversationId: 1, createdAt: 9100 }), conv({ id: 2, title: '常规会话', profileId: 'coder', createdAt: 8000 })],
    plugins: [{ id: 'demo-desk', name: 'Apps', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [], clientHashes: { 'overview-meta.tsx': 'seeded' } }],
    primaryTarget: { kind: 'overview' },
    uiContributions: [{ pluginId: 'demo-desk', surface: 'plugin.slot' as const, spec: { id: 'overview-card-meta', target: OVERVIEW_CARD_META_SLOT, scope: { tags: ['app'] }, client: { module: 'overview-meta.tsx', export: 'AppOverviewCardMeta' } } }],
  })
  await withOverview(slotStore, async ({ container }) => {
    const byText = (t: string) => [...container.querySelectorAll<HTMLElement>('.overview-card')].find((c) => c.textContent?.includes(t))
    assert.ok(byText('常规会话')?.querySelector('.overview-card-meta-slot') === null)
    const appCard = byText('应用会话')!
    const pill = appCard.querySelector<HTMLElement>('.overview-card-meta-slot .app-overview-pill-stub')!
    assert.ok(pill.textContent?.includes('A-1 @1'))
    assert.deepEqual([(received.at(-1)!['rootConversation'] as { id: number }).id, received.at(-1)!['memberIds']], [1, [1, 11]])
    await actClick(pill)
    assert.equal(slotStore.getNavSlice().activeModal, null)
    await runAct(() => slotStore.updateLive((s) => ({ ...s, uiContributions: [] })))
    assert.ok(appCard.querySelector('.overview-card-meta-slot') === null)
  })

  const sidebarStore = overviewStore({
    conversations: [conv({ id: 2, profileId: 'coder', status: 'working', createdAt: 8000 }), conv({ id: 50, profileId: 'coder', createdAt: 7000 }), conv({ id: 60, tags: [ARCHIVED_TAG], createdAt: 6000 })],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
  await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: sidebarStore }, e(Sidebar)), async ({ container }) => {
    for (const sel of ['.rail-overview-btn', '.sidebar-overview-entry', '.sidebar-overview-open-btn', '.overview-count-badge']) assert.ok(container.querySelector(sel) === null)
    await actClick(container.querySelector('.sidebar-filter-toggle'))
    await actType(container.querySelector<HTMLInputElement>('.sidebar-search-input')!, '会话 60')
    await actClick(container.querySelector('.sidebar-view-all-btn'))
    assert.deepEqual(sidebarStore.getPrimaryTarget(), { kind: 'overview' })
    await withArchiveOverview(sidebarStore, async ({ container: overview }) => {
      await actClick(statusTab(overview, 'Archived'))
      assert.ok(cardById(overview, 60))
    })
    assert.deepEqual(sidebarStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })

    const convBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Conversations space"]')!
    assert.ok(convBtn.classList.contains('rail-btn-active') && convBtn.querySelector('.rail-space-dot') === null)

    await runAct(() => { sidebarStore.actions.pinWorkspaceTab('overview'); sidebarStore.actions.openSpace('settings') })
    assert.equal(sidebarStore.getPrimaryTarget().kind, 'profiles')
    const railInSettings = container.querySelector<HTMLButtonElement>('.rail-space-btn')!
    const railDot = railInSettings.querySelector<HTMLElement>('.helmx-status-light.rail-space-dot[data-tone="working"]')!
    assert.ok(railDot.textContent === '' && railDot.getAttribute('aria-hidden') === 'true' && railInSettings.getAttribute('aria-label')?.includes('1 running'))

    await runAct(() => sidebarStore.actions.openSpace('conversations'))
    assert.deepEqual(sidebarStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
    assert.ok(container.querySelector('.rail-space-dot') === null)

    await runAct(() => sidebarStore.actions.setSidebarCollapsed(true))
    const colDot = container.querySelector<HTMLElement>('.helmx-status-light.rail-space-dot.rail-space-dot-collapsed-only[data-tone="working"]')!
    assert.ok(colDot.textContent === '' && colDot.getAttribute('aria-hidden') === 'true')
  })

  const quietHtml = renderToString(e(HelmxExternalStoreContext.Provider, { value: overviewStore({ conversations: [conv({ id: 50, profileId: 'coder' })], primaryTarget: { kind: 'profiles' } }) }, e(Sidebar)))
  for (const token of ['rail-overview-btn', 'sidebar-overview-open-btn', 'rail-space-dot']) assert.ok(!quietHtml.includes(token))
})

test('ConversationOverview：数据就绪门控、空态清除、紧凑卡片与分屏预览', async () => {
  const loadingStore = overviewStore({ conversations: [], profilesLoaded: false, assetsLoaded: false, sseConnected: false, primaryTarget: { kind: 'overview' } })
  await withOverview(loadingStore, ({ container }) => {
    assert.ok(container.textContent?.includes('Loading conversations') && !container.textContent?.includes('No conversations yet'))
  })
  const emptyStore = overviewStore({ conversations: [], primaryTarget: { kind: 'overview' } })
  await withOverview(emptyStore, async ({ container }) => {
    assert.ok(container.textContent?.includes('No conversations yet') && !container.textContent?.includes('Loading conversations'))
    await runAct(() => emptyStore.updateLive(live => ({ ...live, conversations: [conv({ id: 1 })] })))
    assert.equal(cardsCount(container), 1)
    assert.ok(!container.querySelector('.overview-filter-trigger, .overview-automated-banner, .overview-active-filters'))
    await runAct(() => emptyStore.actions.setScreenParams({ q: '不存在的词' }, {}))
    await overviewSettle()
    assert.ok(cardsCount(container) === 0 && container.textContent?.includes('No conversations match') && !container.textContent?.includes('No conversations yet'))
    const clearBtn = container.querySelector<HTMLButtonElement>('.overview-clear-filters')!
    assert.equal(clearBtn.textContent, 'Clear filters')
    await actClick(clearBtn)
    assert.deepEqual(emptyStore.getPrimaryTarget(), { kind: 'overview' })
    assert.equal(cardsCount(container), 1)
  })

  const descStore = overviewStore({
    conversations: [
      conv({ id: 1, title: '多子代理任务', status: 'working', createdAt: 9000 }), ...Array.from({ length: 7 }, (_, i) => conv({ id: 11 + i, parentConversationId: 1, title: `子任务 ${i + 1}`, createdAt: 9100 + i })),
      conv({ id: 2, title: '安静重构', createdAt: 8000 }), ...Array.from({ length: 7 }, (_, i) => conv({ id: 21 + i, parentConversationId: 2, title: `静默 ${i + 1}`, createdAt: 8100 + i })),
      conv({ id: 3, title: '单子会话树', createdAt: 7000 }), conv({ id: 31, parentConversationId: 3, title: '唯一子任务', createdAt: 7100 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(descStore, async ({ container }) => {
    assert.equal(cardsCount(container), 3)
    for (const card of container.querySelectorAll('.overview-card')) {
      assert.ok(!card.querySelector('.overview-chip, .overview-running-descendants, .helmx-list-row-trigger'))
      assert.doesNotMatch(card.textContent!, /sub-conversation|子任务/)
    }
  })

  const splitStore = overviewStore({ profiles: [{ id: 'assistant', name: '个人助理' }], conversations: [conv({ id: 1, title: '出错的重构', createdAt: 9000 })], primaryTarget: { kind: 'conversation', conversationId: 99 }, rightTarget: { kind: 'overview' } })
  await withOverview(splitStore, async ({ container }) => {
    await actClick(container.querySelector<HTMLElement>('.overview-card')!)
    expectPreview(1)
    assert.deepEqual([splitStore.getNavSlice().rightTarget, splitStore.getNavSlice().primaryTarget], [{ kind: 'overview' }, { kind: 'conversation', conversationId: 99 }])
    await closePreview()
    await actClick(container.querySelector<HTMLButtonElement>('.overview-newtopic-btn')!)
    assert.deepEqual(splitStore.getNavSlice().rightTarget, { kind: 'agent', profileId: 'assistant', draftId: standbyDraftKey({ panel: 'split', profileId: 'assistant' }) })
  }, true)
})

test('普通总览从服务端读取完整计数、小页和冷卡片，滚动续接组内游标', async () => {
  const roots = Array.from({ length: 53 }, (_, index) => conv({ id: index + 1, cwd: index < 2 ? '/work/cold' : '/work/warm' }))
  const done = conv({ id: 100, status: 'done', unread: true, lastEntryId: 42 })
  const waiting = conv({ id: 201, parentConversationId: 200, status: 'blocked', pendingAskCount: 1 })
  const failed = conv({ id: 202, parentConversationId: 200, status: 'error', lastError: 'Cold failure', lastEntryId: 43 })
  const secondWait = conv({ id: 203, parentConversationId: 200, status: 'blocked', pendingAskCount: 1 })
  const secondFailure = conv({ id: 204, parentConversationId: 200, status: 'error', lastError: 'Second cold failure' })
  const automatic = conv({ id: 300, ownedBy: 'helmx', status: 'error', profileId: 'coder', nodeId: 'remote-node' })
  const server = [...roots, done, conv({ id: 200 }), waiting, failed, secondWait, secondFailure, automatic, conv({ id: 400, tags: [ARCHIVED_TAG] })]
  const bootId = 'sparse-overview'
  const localOnly = conv({ id: 999 })
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, kernelBootId: bootId, conversations: [localOnly],
    pendingAsks: [makeAsk({ id: 'cold-request', conversationId: waiting.id, title: 'Approve cold task?' }),
      makeAsk({ id: 'second-cold-request', conversationId: secondWait.id, title: 'Approve second task?' })] })
  store.observeConversationSnapshot({ bootId, seq: 1, conversationCoverage: 'sparse' }, [localOnly])
  const requests: ConversationTreeQuery[] = []
  let intersect: (() => void) | undefined
  vi.stubGlobal('IntersectionObserver', class {
    constructor(notify: (entries: Array<{ isIntersecting: boolean }>) => void) { intersect = () => notify([{ isIntersecting: true }]) }
    observe() {}
    disconnect() {}
  })
  try {
    await withFetchJson({
      'POST /api/conversations/query': (call: RecordedFetchCall) => {
        const input = call.json as ConversationTreeQuery
        requests.push(input)
        return { ...archiveQueryFixture(store, input, server), seq: 2 }
      },
      'GET /api/conversations': ({ search }: RecordedFetchCall) => {
        const ids = JSON.parse(new URLSearchParams(search).get('conversationIds') ?? '[]') as number[]
        return { conversations: server.filter(summary => ids.includes(summary.id)), watermark: { bootId, seq: 2 } }
      },
      'GET /api/conversations/1': makeConversationDetail({ ...roots[0]!, entries: [] }),
      'GET /api/conversations/100': makeConversationDetail({ ...done, entries: [makeAssistantEntry('Cold result.', { id: 42 })] }),
    }, () => withQueryOverview(store, async ({ container }) => {
      assert.deepEqual(requests.map(r => [r.groupsOnly, r.groupKey]), [
        [true, undefined], [undefined, 'bucket:unread_done'], [undefined, 'bucket:needs_attention'], [undefined, 'bucket:idle'],
      ])
      assert.match(container.querySelector('.screen-subtitle')?.textContent ?? '', /55 conversation groups/)
      assert.match(container.querySelector('[data-group-key="bucket:idle"] .screen-section-head')?.textContent ?? '', /53/)
      assert.match(statusTab(container, 'Archived')?.textContent ?? '', /1/)
      assert.ok(container.querySelector('.overview-automated-banner'))
      const attentionCard = cardById(container, 200)!
      assert.equal(attentionCard.querySelectorAll('.overview-error-jump-btn').length, 2)
      assert.match(attentionCard.textContent ?? '', /1 more pending/i)
      await actClick(buttonByText(attentionCard, /1 more pending/i))
      assert.match(attentionCard.textContent ?? '', /Approve cold task/)
      assert.match(attentionCard.textContent ?? '', /Approve second task/)
      for (const source of [waiting, failed, secondWait, secondFailure]) assert.equal(store.getConversationSummary(source.id), undefined)
      assert.equal(cardById(container, 100)?.querySelector('.overview-card-result')?.textContent, 'Cold result.')
      assert.ok(!container.querySelector('[data-conversation-id="999"], [data-conversation-id="1"]'))
      const filterPopover = await openOverviewFilters(container)
      assert.ok(filterPopover.querySelector('[aria-label="Filter by directory"]'))
      await actClick(filterPopover.querySelector('[aria-label="Filter by source"]'))
      const sources = document.querySelector('[role="listbox"]')
      assert.match(sources?.textContent ?? '', /Automated \(1\)/)
      await actKey(document.activeElement, 'Escape')
      if (filterPopover.isConnected) await actKey(filterPopover, 'Escape')
      const version = requests.at(-1)?.rowsRevision
      assert.ok(version && intersect)
      await runAct(() => { intersect?.(); intersect?.() })
      assert.equal(requests.length, 5)
      assert.equal(requests[4]?.groupKey, 'bucket:idle')
      assert.equal(requests[4]?.rowsRevision, version)
      assert.ok(requests[4]?.after && !requests[4]?.before && container.querySelector('[data-conversation-id="1"]'))
      assert.equal(store.getConversationSummary(1), undefined)
      assert.doesNotMatch(container.textContent ?? '', /Load more conversations/)
      await actClick(container.querySelector('[data-conversation-id="1"] .overview-card-open'))
      expectPreview(1)
      await closePreview()
      assert.equal(requests.length, 5)
      await applyHash(store, '#/overview?sp.q=%23201')
      assert.equal(container.querySelector('.conversation-ancestor-path')?.textContent, '会话 200')
      assert.match(container.querySelector('.ask-reminder')?.textContent ?? '', /Approve cold task/)
      await applyHash(store, '#/overview?sp.bucket=archived&sp.source=all')
      assert.match(container.querySelector('.screen-subtitle')?.textContent ?? '', /1 archived/)
      assert.match(statusTab(container, 'All', true)?.textContent ?? '', /56$/)
      assert.equal(container.querySelector('.overview-card-id')?.textContent, '#400')
      assert.equal(store.getConversationSummary(400), undefined)
      assert.ok((await openOverviewFilters(container)).querySelector('[aria-label="Filter by directory"]'))
    }))
  } finally { vi.unstubAllGlobals() }
})

test('仅插件徽标变化也会刷新冷卡片的运行分组', async () => {
  const cold = conv({ id: 9, profileId: 'coder' })
  const key = 'builtin:workflow/run-badges'
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [],
    plugins: [makePlugin({ id: 'builtin:workflow' })],
    uiContributions: [{ pluginId: 'builtin:workflow', surface: 'workbench.panel', spec: { id: 'cold-runs', label: 'Runs',
      scope: { conversationIds: [cold.id] }, badge: { doc: 'run-badges', byConversationField: 'byConversation' } } }],
    pluginDocs: { [key]: { byConversation: {} } },
  })
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) =>
    archiveQueryFixture(store, json as ConversationTreeQuery, [cold]),
  }, () => withQueryOverview(store, async ({ container }) => {
    assert.ok(cardById(container, cold.id))
    assert.match(statusTab(container, 'Running')?.textContent ?? '', /0/)
    await runAct(() => store.updateLive(live => ({ ...live, seq: live.seq + 1,
      pluginDocs: { ...live.pluginDocs, [key]: { byConversation: { [cold.id]: { tone: 'accent', count: 1 } } } },
    })))
    assert.match(statusTab(container, 'Running')?.textContent ?? '', /1/)
    assert.ok(cardById(container, cold.id)?.querySelector('.status-dot-working'))
    assert.equal(store.getConversationSummary(cold.id), undefined)
  }))
})

test('总览复用打开的工作台会话并保留定位和临时标签', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [conv({ id: 42 })] })
  const target = { kind: 'conversation' as const, conversationId: 42, entryId: 77 }
  store.actions.openTarget(target, { split: true, tabMode: 'preview' })
  await withOverview(store, async ({ container }) => {
    await actClick(cardById(container, 42)?.querySelector('.overview-card-open'))
    assert.ok(!previewDialog())
    assert.deepEqual(store.getRightTarget(), target)
    assert.equal(store.getRightStage().previewKey, 'c:42')
  })
})

test('ConversationOverview：窄容器搜索按需展开（点开聚焦、空检索词 Esc 收起、外部带入检索词直接展开且深链不抢焦点）', async () => {
  const store = overviewStore({ conversations: [conv({ id: 2, title: '在跑的调研', status: 'working' })], primaryTarget: { kind: 'overview' } })
  await withOverview(store, async ({ container }) => {
    const entries = () => container.querySelector<HTMLElement>('.overview-toolbar-entries')!
    const searchInput = () => container.querySelector<HTMLInputElement>('.overview-search-box input')
    const toggle = container.querySelector<HTMLButtonElement>('.overview-search-toggle[data-search-toggle="true"]')!
    assert.ok(entries().dataset.searchOpen === undefined && toggle.getAttribute('aria-label') === 'Search overview' && searchInput() !== null && !(document.activeElement instanceof HTMLInputElement))
    await actClick(toggle)
    assert.ok(entries().dataset.searchOpen === 'true' && document.activeElement === searchInput())
    await actKey(searchInput()!, 'Escape')
    // 收起后焦点回到已显示的搜索图标，而不是 body
    assert.ok(entries().dataset.searchOpen === undefined && document.activeElement === toggle)
    await actClick(toggle)
    await actType(searchInput()!, '调研')
    await waitForCondition(() => cardsCount(container) === 1)
    assert.equal(entries().dataset.searchOpen, 'true')
    await actClick(container.querySelector<HTMLButtonElement>('.overview-search-box .search-box-clear')!)
    assert.equal(store.getNavSlice().primaryTarget.kind, 'overview')
    // 侧栏「在总览中查看匹配」等外部导航带入检索词时直接展开
    await actKey(searchInput()!, 'Escape')
    await runAct(() => store.actions.openTarget({ kind: 'overview', params: { q: '调研' } }))
    await overviewSettle()
    assert.ok(entries().dataset.searchOpen === 'true' && searchInput()?.value === '调研' && cardsCount(container) === 1)
  })
  await withOverview(overviewStore({ conversations: [conv({ id: 2, title: '在跑的调研', status: 'working' })], primaryTarget: { kind: 'overview', params: { q: '调研' } } }), ({ container }) => {
    assert.ok(container.querySelector<HTMLElement>('.overview-toolbar-entries')?.dataset.searchOpen === 'true' && !(document.activeElement instanceof HTMLInputElement))
  })
})

test('ConversationOverview：卡片结构语义、单行元信息、分组切换与键盘跨节网格导航', async () => {
  const scenStore = overviewScenarioStore()
  await withOverview(scenStore, async ({ container }) => {
    const wCard = cardById(container, 2)!; const iCard = cardById(container, 3)!
    const open = wCard.querySelector<HTMLButtonElement>('.overview-card-open')!
    assert.ok(open.tagName === 'BUTTON' && wCard.querySelectorAll('button button').length === 0 && open.querySelector('.nav-status-slot, .status-dot') === null)
    assert.deepEqual([open.children.length, open.children[0]?.textContent, open.children[1]?.textContent], [2, '#2', '在跑的调研'])

    const wMeta = wCard.querySelector('.overview-card-head-meta')!
    const wLight = wMeta.querySelector('.overview-card-status-slot .helmx-status-light-working[role="status"][aria-label]')!
    assert.ok(wLight.querySelector('.status-dot-working') !== null && (wLight.getAttribute('aria-label') ?? '').length > 0 && !wMeta.classList.contains('overview-card-head-meta-actions-only') && wCard.querySelector('.overview-card-peek-btn') === null)
    const iMeta = iCard.querySelector('.overview-card-head-meta')!
    assert.ok(iMeta.querySelector('.overview-card-status-slot') === null && iMeta.classList.contains('overview-card-head-meta-actions-only'))

    assert.equal(open.getAttribute('aria-pressed'), null)
    await runAct(() => open.focus()); assert.ok(document.activeElement === open)
    await actClick(open)
    expectPreview(2)
    assert.deepEqual(scenStore.getNavSlice().primaryTarget, { kind: 'overview' })
    await closePreview()

    await setOverviewBatchMode(container, true)
    assert.ok(cardById(container, 2)?.querySelector('.overview-card-actions') === null && cardById(container, 2)?.querySelector('.overview-card-head-meta .overview-card-status-slot .status-dot-working') !== null && cardById(container, 3)?.querySelector('.overview-card-head-meta') === null)
    assert.ok(container.querySelector<HTMLButtonElement>('.overview-view-menu-btn')?.classList.contains('is-active') === true)
    const batchOpen = container.querySelector<HTMLButtonElement>('.overview-card-open')!
    assert.equal(batchOpen.getAttribute('aria-pressed'), 'false')
    await actClick(batchOpen)
    assert.ok(container.querySelector<HTMLElement>('.overview-card')?.classList.contains('is-selected') && container.querySelector<HTMLButtonElement>('.overview-card-open')?.getAttribute('aria-pressed') === 'true')
  })

  const grpStore = overviewStore({
    conversations: [
      conv({ id: 1, status: 'blocked', createdAt: 9000 }),
      conv({ id: 2, profileId: 'coder', nodeId: 'remote-1', status: 'working', doing: 'thinking...', createdAt: 8000 }),
      conv({ id: 3, profileId: 'coder', createdAt: 7000 }),
    ],
    conversationLives: { 2: { conversationId: 2, text: '', thinking: 'researching docs', tools: [], updatedAt: 9001 } },
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(grpStore, async ({ container }) => {
    const sub = cardById(container, 2)!.querySelector('.overview-card-sub')!
    assert.match(sub.querySelector('.overview-running-metadata')?.textContent ?? '', /编码专员.*@remote-1/)
    assert.equal(sub.querySelector('.overview-running-activity')?.textContent, 'Thinking')
    assert.ok(!sub.textContent?.includes('researching docs'))
    const labels = [...container.querySelectorAll('.overview-toolbar [role="tab"]')].map(b => b.textContent?.trim())
    for (const [idx, prefix] of ['All', 'Needs attention', 'Completed', 'Running', 'Idle'].entries()) assert.ok(labels[idx]?.startsWith(prefix))
    const sections = [...container.querySelectorAll<HTMLElement>('.overview-section')]
    assert.deepEqual(sectionGroupKeys(container), ['bucket:needs_attention', 'bucket:running', 'bucket:idle'])
    assert.deepEqual(sections.map((s) => s.querySelector('.screen-section-head .helmx-status-light')?.getAttribute('data-tone')), ['blocked', 'working', undefined])
    for (const l of container.querySelectorAll('.overview-sections .screen-section-head .helmx-status-light')) assert.ok(l.classList.contains('helmx-status-light-sm') && l.getAttribute('aria-hidden') === 'true')

    const cards = [1, 2, 3].map((id) => cardById(container, id)!)
    const openBtns = cards.map((c) => c.querySelector<HTMLButtonElement>('.overview-card-open')!)
    const menuBtns = cards.map((c) => c.querySelector<HTMLButtonElement>('.overview-card-actions button')!)
    openBtns.forEach((btn, idx) => { btn.getBoundingClientRect = () => makeRect({ left: 0, top: idx * 120, width: 300, height: 80 }) })
    for (const m of menuBtns) assert.equal(m.tabIndex, -1)
    await runAct(() => openBtns[0]!.focus())
    await actKey(openBtns[0]!, 'ArrowDown'); assert.ok(document.activeElement === openBtns[1])
    await actKey(openBtns[1]!, 'End'); assert.ok(document.activeElement === openBtns[2])
    await actKey(openBtns[2]!, 'ArrowRight'); assert.ok(document.activeElement === menuBtns[2])
    await actKey(menuBtns[2]!, 'ArrowLeft'); assert.ok(document.activeElement === openBtns[2])

    const runningTab = statusTab(container, 'Running')!
    await actClick(runningTab)
    assert.equal(container.querySelectorAll('.overview-section').length, 0)
    assert.ok(cardsCount(container) === 1 && cardById(container, 2))
    assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'running' } })
    await actClick(statusTab(container, 'Idle')!)
    assert.ok(cardsCount(container) === 1 && cardById(container, 3))
    assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'idle' } })
    await actClick(statusTab(container, 'All', true)!)
    assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'overview' })
    assert.equal(cardsCount(container), 3)
    await clickOverviewViewMenuItem(container, '[data-group-by-option="profile"]')
    assert.deepEqual(grpStore.getNavSlice().primaryTarget, { kind: 'overview', params: { group: 'profile' } })
    assert.deepEqual(sectionGroupKeys(container), ['profile:assistant', 'profile:coder'])
    await actClick(runningTab); assert.deepEqual(sectionGroupKeys(container), ['profile:coder'])
    await applyHash(grpStore, '#/overview?sp.group=node'); assert.deepEqual(sectionGroupKeys(container), ['node:local', 'node:remote-1'])
    await applyHash(grpStore, '#/overview?sp.group=bogus'); assert.deepEqual(grpStore.getNavSlice().primaryTarget, { kind: 'overview' })
  })
})

test('ConversationOverview：实时秒表/0-1共享定时器门控、长耗时提示、项目分组与后台自动化分区', async () => {
  const { resetServerClock } = await import('../src/lib/server-clock.js')
  resetServerClock()
  const origSetInterval = globalThis.setInterval
  let intervalCount = 0
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { intervalCount += 1; return origSetInterval(...args) }) as typeof setInterval
  try {
    await withOverview(overviewStore({
      locale: 'zh-CN', primaryTarget: { kind: 'overview' },
      conversations: [
        conv({ id: 4, title: '已完成卡片', status: 'done', unread: true, runDurationMs: 125_000, createdAt: new Date(2026, 10, 10, 14, 0, 0).getTime(), touchedAt: new Date(2026, 10, 10, 14, 5, 0).getTime(), updatedAt: new Date(2026, 10, 10, 15).getTime() }),
        conv({ id: 5, title: '纯安静卡片', runDurationMs: 0, createdAt: 5000 }), conv({ id: 51, parentConversationId: 5, createdAt: 5100 }),
      ],
    }), ({ container }) => {
      assert.equal(intervalCount, 0)
      const doneTime = cardById(container, 4)!.querySelector<HTMLElement>('.overview-card-sub-time')!
      const interaction = cardById(container, 4)!.querySelector('time')!
      assert.equal(interaction.getAttribute('aria-label'), '最近交流 2026-11-10 14:05:00')
      assert.match(interaction.textContent ?? '', /14:05$/)
      assert.equal(doneTime.textContent, '累计 2m5s')
      assert.match(doneTime.getAttribute('title') ?? '', /创建于 2026-11-10 14:00:00[\s\S]*最近交流 2026-11-10 14:05:00/)
      assert.ok(cardById(container, 5)?.querySelector('.overview-card-sub-time') === null)
    })

    const now = Date.now()
    await withOverview(overviewStore({
      locale: 'zh-CN', primaryTarget: { kind: 'overview' },
      conversations: [
        conv({ id: 1, title: '等审批根', createdAt: 9000 }), conv({ id: 11, parentConversationId: 1, title: '待批子代理', status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 18_400, createdAt: 9100 }),
        conv({ id: 2, title: '运行根', status: 'working', runStartedAt: now - 65_400, createdAt: 8000 }), conv({ id: 21, parentConversationId: 2, title: '在跑子代理', status: 'working', runStartedAt: now - 12_400, createdAt: 8100 }), conv({ id: 22, parentConversationId: 2, title: '已完成子代理', status: 'done', runDurationMs: 9000, createdAt: 8050 }),
      ],
    }), ({ container }) => {
      assert.equal(intervalCount, 1)
      assert.match(cardById(container, 1)!.querySelector('.overview-card-sub-time-warn')?.textContent ?? '', /已等待 18s/)
      const rCard = cardById(container, 2)!
      assert.match(rCard.querySelector('.overview-card-sub-time')?.textContent ?? '', /1m05s/)
      assert.doesNotMatch(rCard.textContent!, /在跑子代理|已完成子代理/)
      assert.equal(intervalCount, 1)
    })
  } finally { globalThis.setInterval = origSetInterval; resetServerClock() }

  const now = Date.now()
  const partStore = overviewStore({
    locale: 'zh-CN', primaryTarget: { kind: 'overview' },
    conversations: [
      conv({ id: 1, title: '长耗时构建任务', profileId: 'coder', cwd: '/workspace/alpha', status: 'working', runStartedAt: now - 135_000, runDurationMs: 25_000, createdAt: 9000 }),
      conv({ id: 2, title: 'Beta 项目空闲', cwd: '/workspace/beta', pinned: true, createdAt: 8000 }),
      conv({ id: 3, title: 'Cron · nightly', profileId: 'coder', ownedBy: 'helmx', tags: ['trigger', 'cron:nightly'], status: 'error', lastError: 'worker timeout', lastEntryId: 77, createdAt: 9500 }),
    ],
  })
  await withOverview(partStore, async ({ container }) => {
    const longTime = cardById(container, 1)!.querySelector<HTMLElement>('.overview-card-sub-time')!
    assert.ok(longTime.getAttribute('data-long') === 'true' && /已运行 2m15s/.test(longTime.textContent ?? '') && /此前累计 25\.0s/.test(longTime.getAttribute('title') ?? '') && /长耗时任务/.test(longTime.getAttribute('title') ?? ''))
    assert.ok(cardById(container, 2)?.querySelector('.overview-card-pin') !== null && cardsCount(container) === 2 && container.querySelector('.overview-automation-partition') === null && container.querySelector('.overview-automated-banner') !== null)

    await runAct(() => partStore.actions.openTarget({ kind: 'overview', params: { source: 'all' } }))
    assert.ok(cardsCount(container) === 3 && container.querySelector('.screen-subtitle')?.textContent?.includes('3 / 3 个会话组'))
    const autoSec = container.querySelector<HTMLElement>('.overview-automation-partition')!
    assert.ok(autoSec.textContent?.includes('后台自动化') && autoSec.textContent?.includes('Cron · nightly'))
    await actClick(autoSec.querySelector<HTMLButtonElement>('.overview-error-jump-btn')!)
    expectPreview(3)
    assert.equal(partStore.getPrimaryTarget().kind, 'overview')
    await closePreview()

    await runAct(() => partStore.actions.openTarget({ kind: 'overview', params: { source: 'automated' } }))
    assert.ok(container.querySelector('.overview-automation-partition') === null && cardById(container, 3) !== undefined)

    await runAct(() => partStore.actions.openTarget({ kind: 'overview', params: { source: 'all', bucket: 'needs_attention' } }))
    assert.ok(container.querySelector('.overview-empty') === null && container.querySelector('.overview-automation-partition') !== null && container.querySelector('.screen-subtitle')?.textContent?.includes('1 / 3 个会话组'))

    await runAct(() => partStore.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } }))
    assert.ok(container.querySelector('.overview-empty') !== null && container.querySelector('.overview-automation-partition') === null && container.querySelector('.overview-automated-banner') !== null)

    await runAct(() => partStore.actions.openTarget({ kind: 'overview' }))
    assert.ok(!cardById(container, 2)?.querySelector('.overview-card-project'))

    await applyHash(partStore, '#/overview?sp.source=all&sp.group=project')
    assert.deepEqual(sectionGroupKeys(container), ['project:/workspace/alpha', 'project:/workspace/beta', 'partition:automated'])
  })
})

test('总览卡片显示真实项目归属，标题标签筛选同项目的不同工作目录', async () => {
  const fixture = groupDirectoryFixture()
  const scope = 'groups:demo:teams/roster/a'
  const store = overviewStore({ ...fixture, primaryTarget: { kind: 'overview' }, conversations: [
    conv({ id: 1, title: 'Build', cwd: '/repo/helm' }),
    conv({ id: 4, title: 'Review', cwd: '/repo/.worktrees/other' }),
    conv({ id: 3, title: 'Standalone', cwd: '/repo/helm' }),
    conv({ id: 11, title: 'Child hit', parentConversationId: 1, cwd: '/another/path' }),
  ] })
  await withOverview(store, async ({ container }) => {
    const tag = (id: number) => cardById(container, id)?.querySelector<HTMLButtonElement>('.overview-card-head .overview-card-project')
    assert.equal(tag(1)?.textContent, 'Alpha')
    assert.equal(tag(4)?.textContent, 'Alpha')
    assert.ok(!tag(3))
    await actClick(tag(1))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope } })
    assert.ok(cardById(container, 1) && cardById(container, 4) && !cardById(container, 3))
    assert.ok(!tag(1) && !tag(4))
    await applyHash(store, '#/overview?sp.group=groups%3Ademo%3Ateams%2Froster')
    assert.ok(sectionGroupKeys(container).includes(scope) && !tag(1))
    await applyHash(store, '#/overview?sp.group=project&sp.project=%2Frepo%2Fhelm')
    assert.equal(tag(1)?.textContent, 'Alpha')
    assert.ok(cardById(container, 3) && !cardById(container, 4))
    await applyHash(store, '#/overview?sp.q=Child%20hit')
    assert.equal(tag(11)?.textContent, 'Alpha')
  })
})

const releaseTree = [
  conv({ id: 1, title: '版本排期' }),
  conv({ id: 2, title: '整理需求', profileId: 'coder', parentConversationId: 1 }),
  conv({ id: 3, title: '确认上线日期', parentConversationId: 2, ownedBy: 'helmx', profileId: 'coder', touchedAt: 12_000, updatedAt: 20_000 }),
  conv({ id: 4, title: '确认上线范围', parentConversationId: 2 }),
  conv({ id: 5, title: '审批', parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }),
]

test('总览同树命中可独立打开，标题路径、工作台、菜单和批量操作各自对应命中会话', async () => {
  const store = overviewStore({ conversations: releaseTree, primaryTarget: { kind: 'overview', params: { q: '上线', profile: 'assistant' } } })
  await withOverview(store, async ({ container }) => {
    assert.equal(cardsCount(container), 2)
    const hit = cardById(container, 3)!
    assert.equal(hit.querySelector('.overview-card-title')?.textContent, '确认上线日期')
    assert.equal(hit.querySelector('.conversation-ancestor-path')?.textContent, '版本排期 / 整理需求')
    assert.equal(hit.querySelector('time')?.getAttribute('datetime'), new Date(12_000).toISOString())
    assert.match(hit.querySelector('time')!.title, /^Last interaction at /)
    assert.ok(!container.querySelector('.overview-chips, .ask-reminder'))
    await actKey(hit.querySelector('.overview-card-open'), 'Enter', { ctrlKey: true })
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 3 })
    const other = cardById(container, 4)!
    const trigger = other.querySelector<HTMLButtonElement>('.overview-card-actions button')!
    assert.ok(trigger.getAttribute('aria-label')?.includes('4'))
    await openDropdownTrigger(trigger)
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.ok(!items.some(el => /^(Archive|Pin)$/.test(el.textContent?.trim() ?? '')))
    await clickMenuItem(items.find(el => el.textContent?.includes('Open in workbench'))!)
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 4 })
    await runAct(() => (document.activeElement as HTMLElement | null)?.blur())
    await actClick(hit.querySelector('.conversation-ancestor-path'))
    expectPreview(3)
    assert.equal(store.getPrimaryTarget().kind, 'overview')
    await closePreview()
    await waitForCondition(() => document.activeElement === hit.querySelector('.overview-card-open'))
    await applyHash(store, '#/overview?sp.q=期')
    assert.equal(cardsCount(container), 2)
    await setOverviewBatchMode(container, true)
    assert.ok(cardById(container, 3)?.querySelector('button.overview-card-open:disabled'))
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(container.querySelector('.overview-batch-bar')?.textContent?.includes('1 selected'))
    await applyHash(store, '#/overview?sp.q=%233')
    assert.ok(!container.querySelector('.overview-card-batch-check, .overview-group-batch-check'))
    assert.ok(!container.querySelector('.overview-batch-bar')?.textContent?.includes('1 selected'))
  })
})

test('总览搜索框 Enter 打开唯一命中，保留修饰键和输入法组词', async () => {
  const store = overviewStore({ ...groupDirectoryFixture(), conversations: releaseTree,
    primaryTarget: { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/a', q: '上线' } } })
  await withOverview(store, async ({ container }) => {
    const input = container.querySelector<HTMLInputElement>('.overview-search-box input')!
    await actKey(input, 'Enter')
    assert.equal(store.getPrimaryTarget().kind, 'overview')
    await actType(input, '#3')
    await actKey(input, 'Enter', { isComposing: true })
    await actKey(input, 'Enter', { shiftKey: true })
    assert.equal(store.getPrimaryTarget().kind, 'overview')
    await actKey(input, 'Enter')
    expectPreview(3)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/a', q: '#3' } })
  })
})

test('侧栏定位子会话时聚焦根会话并按需清除筛选', async () => {
  const store = overviewStore({ conversations: releaseTree, primaryTarget: { kind: 'conversation', conversationId: 3 } })
  patchOverviewSearchDebounceMs(0)
  const render = () => withMountedRoot(e(HostStoreProviders, { value: store }, e(Sidebar)), async ({ container, rerender }) => {
    const locate = async (conversationId: number) => {
      await rerender(e(HostStoreProviders, { value: store }, e<SidebarProps>(Sidebar, { locateRequest: { conversationId, onHandled() {} } })))
      await rerender(e(HostStoreProviders, { value: store }, e(Sidebar)))
    }
    await actClick(container.querySelector('.sidebar-filter-toggle'))
    const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
    const rootTrigger = () => container.querySelector('[data-conversation-id="1"] .nav-open')
    await actType(input, '版本排期')
    assert.deepEqual(store.getSidebarWorkingSet(), [1])
    await actClick(container.querySelector('.sidebar-overview-section-toggle'))
    assert.deepEqual(store.getSidebarWorkingSet(), [])
    await locate(3)
    assert.ok(document.activeElement === rootTrigger() && input.value === '版本排期')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
    await actType(input, '上线')
    assert.deepEqual(store.getSidebarWorkingSet(), [])
    await runAct(() => store.actions.openTarget('conversation:5'))
    await locate(5)
    assert.ok(document.activeElement === rootTrigger())
    assert.deepEqual(store.getSidebarWorkingSet(), [1])
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 5 })
    assert.ok(!container.querySelector('.sidebar-search-input'))
  })
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => archiveQueryFixture(store, json as ConversationTreeQuery) }, render)
})
