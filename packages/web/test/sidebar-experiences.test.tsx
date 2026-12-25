import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import { TooltipProvider } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { SIDEBAR_GROUP_BY_STORAGE_KEY } from '../src/overview/overview-model.js'
import { ROW_LONG_PRESS_DELAY_MS } from '../src/shell/sidebar-gesture-model.js'
import {
  actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks,
  mockMatchMedia, mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot,
} from './helpers/dom-harness.js'
import {
  actDoubleClick, actHover, actTouch, getByLabel, openMenuAndClick, queryByRole,
} from './helpers/dom-interactions.js'
import { getStandbyFocusRequest, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame, makeTestStore } from './helpers/fixtures.js'
import { clickSidebarManageMenuItem, groupDirectoryFixture, setSidebarBatchMode } from './helpers/overview-harness.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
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

test('contributed grouping and scope keep complete attention trees, leave both panes alone and seed scoped drafts', async () => {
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
  const picker = () => container.querySelector<HTMLButtonElement>('.sidebar-scope-trigger')!
  const rows = () => [...container.querySelectorAll<HTMLElement>('.sidebar-overview-item[data-conversation-id]')].map((row) => row.dataset.conversationId)
  const nav = store.getNavSlice()
  await clickSidebarManageMenuItem('[data-group-by-option="groups:demo:teams/roster"]')
  assert.deepEqual([...container.querySelectorAll('.sidebar-overview-section-title')].map((e) => e.textContent).sort(), ['Alpha', 'Beta', 'Unlinked'])
  await actClick(picker())
  const options = document.querySelector('.sidebar-scope-options')!
  assert.ok(buttonByText(options, /Alpha/).querySelector('.status-dot-blocked'))
  assert.ok(!options.textContent?.includes('Closed'))
  const input = document.querySelector<HTMLInputElement>('.sidebar-scope-search input')!
  await actType(input, 'tools')
  assert.equal(options.querySelectorAll('[role="option"]').length, 1)
  await actKey(input, 'Enter')
  assert.equal(picker().textContent, 'Alpha')
  assert.deepEqual(rows(), ['1'])
  assert.ok(container.querySelector('[data-conversation-id="11"]'))
  assert.deepEqual(store.getNavSlice().primaryTarget, nav.primaryTarget)
  assert.deepEqual(store.getNavSlice().rightTarget, nav.rightTarget)
  assert.ok(open.mock.calls.length === 0 && navigate.mock.calls.length === 0)
  await actClick(container.querySelector<HTMLButtonElement>('.sidebar-topic-actions button')!)
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { group: 'groups:demo:teams/roster', scope: 'groups:demo:teams/roster/a' } })
  await actClick(container.querySelector<HTMLButtonElement>('.sidebar-view-archived-btn')!)
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'overview', params: { bucket: 'archived', scope: 'groups:demo:teams/roster/a' } })
  await actClick(container.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!)
  const firstProfile = document.querySelector<HTMLButtonElement>('.agent-standby-profile-item')!
  assert.equal(firstProfile.dataset.profileId, 'coder')
  assert.ok(firstProfile.textContent?.includes('/work/tools') && firstProfile.textContent.includes('@remote'))
  await actClick(firstProfile)
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'agent', profileId: 'coder', nodeId: 'remote', cwd: '/work/tools', draftScope: { pluginId: 'demo:teams', id: 'a' } })
  await actClick(picker())
  await actClick(buttonByText(document, 'Manage Team'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', teamId: 'a' } })
  await actClick(picker())
  await actClick(buttonByText(document, 'New Team'))
  assert.deepEqual(open.mock.lastCall?.[0], { kind: 'screen', pluginId: 'demo:teams', screenId: 'list', params: { tab: 'all', dialog: 'create' } })
  await actClick(picker())
  await actClick(buttonByText(document, 'Unlinked'))
  assert.deepEqual(rows(), ['3'])
  assert.ok(!container.querySelector('.sidebar-view-archived-btn'))
  await act(async () => store.updateLive((prev) => ({ ...prev, plugins: prev.plugins.map((p) => ({ ...p, enabled: false })) })))
  assert.ok(!picker())
  assert.deepEqual(rows().sort(), ['1', '2', '3'])
  assert.ok(!container.textContent?.includes('Alpha'))
})

test('a scoped main tree leads the working set once, including keyboard, search and batch selection', async () => {
  const fixture = groupDirectoryFixture()
  const directory = fixture.pluginDocs['demo:teams/roster']
  const store = makeTestStore({ ...fixture, profiles: DEFAULT_PROFILES, pluginDocs: { 'demo:teams/roster': {
    ...directory, groups: [{ ...directory.groups[0], mainConversationId: 1 }], byConversation: { 1: 'a', 2: 'a', 4: 'a' },
  } }, conversations: [
    conv({ id: 1, title: 'Design', pinned: true }), conv({ id: 11, title: 'Approval', parentConversationId: 1, status: 'blocked', pendingAskCount: 1 }),
    conv({ id: 2, title: 'Build', pinned: true }), conv({ id: 3, title: 'Outside' }), conv({ id: 4, title: 'Review' }),
  ] })
  const container = await renderList(store)
  const picker = () => container.querySelector<HTMLButtonElement>('.sidebar-scope-trigger')!
  const rows = () => [...container.querySelectorAll<HTMLElement>('[data-conversation-id]')].map(row => Number(row.dataset.conversationId))
  const root = () => findRowByTitle(container, 'Design')
  assert.ok(!root().textContent?.includes('Main'))
  await actClick(picker())
  await actClick(buttonByText(document, /Alpha/))
  assert.deepEqual(rows(), [1, 11, 2, 4])
  assert.deepEqual(store.getSidebarWorkingSet(), [11, 2, 4])
  assert.ok(root().textContent?.includes('Main') && root().querySelector('.sidebar-pin-indicator'))
  assert.ok(findRowByTitle(container, 'Build').closest('[data-group-key="pinned"]'))
  await actClick(container.querySelector('.sidebar-filter-toggle'))
  const input = container.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === root().querySelector('.nav-open'))
  await actKey(document.activeElement!, 'ArrowDown')
  assert.ok(document.activeElement === container.querySelector('[data-conversation-id="11"] .nav-open'))
  await actType(input, 'Build')
  assert.deepEqual(rows(), [2])
  await actType(input, 'Approval')
  assert.deepEqual(rows(), [1, 11])
  await actType(input, '')
  await setSidebarBatchMode(true)
  await actClick(root())
  await actClick(findRowByTitle(container, 'Review'), { shiftKey: true })
  assert.equal(container.querySelectorAll('.sidebar-overview-open[aria-pressed="true"]').length, 3)
  await setSidebarBatchMode(false)
  await actClick(picker())
  await actClick(buttonByText(document, 'Unlinked'))
  assert.deepEqual(rows(), [3])
  assert.ok(!container.textContent?.includes('Main'))
})

test('手机侧栏恢复所选范围，加载失败时锁定列表并可重试，新建会话聚焦同一范围且能找回旧草稿', async () => {
  const media = mockMatchMedia((q) => q.includes('max-width'), { innerWidth: 390 })
  try {
    const fixture = groupDirectoryFixture()
    const scope = 'groups:demo:teams/roster/a'
    const address = { owner: 'host', key: 'sidebar-conversation-scope' }
    const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'demo:teams', id: 'a' }, cwd: '/first' }
    const store = makeTestStore({
      ...fixture, pluginDocs: {}, profiles: [{ id: 'coder', name: 'Coder' }], conversations: [conv({ id: 1 }), conv({ id: 2 })],
      actionOverrides: {
        ensurePluginDoc: async () => undefined,
        retryPluginDoc: async (id, name) => {
          assert.deepEqual([id, name], ['demo:teams', 'roster'])
          store.reportLoad('doc:demo:teams/roster')
          store.updateLive((prev) => ({ ...prev, pluginDocs: fixture.pluginDocs }))
        },
      },
    })
    store.uiState.set(address, scope, { tier: 'session' })
    store.actions.openTarget(old)
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', ...old }), { text: 'previous' })
    const container = await renderList(store)
    const assertLocked = () => {
      assert.deepEqual(store.getSidebarWorkingSet(), [])
      assert.ok(!container.querySelector('.sidebar-overview-item, .sidebar-new-topic-btn, .sidebar-manage-btn, .sidebar-batch-bar'))
    }
    assertLocked()
    await actClick(container.querySelector<HTMLButtonElement>('.sidebar-topic-actions button')!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { scope } })
    await act(async () => store.reportLoad('doc:demo:teams/roster', new Error('offline')))
    assertLocked()
    await actClick(buttonByText(container, 'Retry'))
    assert.deepEqual(store.getSidebarWorkingSet(), [1])
    await actClick(container.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!)
    assert.deepEqual(store.getPrimaryTarget(), { ...old, nodeId: 'remote', cwd: '/work/tools' })
    assert.equal(getStandbyFocusRequest()?.panel, 'primary')
    assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
    await act(async () => { await store.getNotices().at(-1)!.action!.onAction() })
    assert.deepEqual(store.getPrimaryTarget(), old)
    await act(async () => store.updateLive((prev) => ({ ...prev, pluginDocs: {} })))
    assertLocked()
    await actClick(buttonByText(container, 'All conversations'))
    assert.equal(store.getSidebarWorkingSet().length, 2)
    assert.equal(store.uiState.get(address, '', { tier: 'session' }), '')
  } finally { media.restore() }
})

test('empty directory stays quiet, live updates enable a compact mobile scope sheet and retire stale selections', async () => {
  const media = mockMatchMedia((q) => q.includes('max-width'), { innerWidth: 390 })
  try {
    const fixture = groupDirectoryFixture()
    const empty = { revision: 1, groups: [], byConversation: {} }
    const store = makeTestStore({ ...fixture, locale: 'zh-CN', pluginDocs: { 'demo:teams/roster': empty }, profiles: DEFAULT_PROFILES, conversations: [conv({ id: 1 }), conv({ id: 2 })] })
    const container = await renderList(store)
    const picker = () => container.querySelector<HTMLButtonElement>('.sidebar-scope-trigger')!
    assert.ok(!picker())
    await act(async () => store.updateLive((prev) => ({ ...prev, pluginDocs: fixture.pluginDocs })))
    assert.ok(picker().getAttribute('aria-label')?.includes('切换团队'))
    await actClick(picker())
    const sheet = document.querySelector('.helmx-mobile-sheet')!
    assert.ok(sheet && document.activeElement !== sheet.querySelector('input'))
    await actClick(buttonByText(sheet, 'Beta'))
    assert.equal(picker().textContent, 'Beta')
    await act(async () => store.updateLive((prev) => ({ ...prev, pluginDocs: { 'demo:teams/roster': { ...fixture.pluginDocs['demo:teams/roster'], revision: 3, groups: [{ id: 'a', label: 'New' }] } } })))
    assert.equal(picker().textContent, '全部会话')
    await act(async () => store.updateLive((prev) => ({ ...prev, pluginDocs: fixture.pluginDocs })))
    assert.equal(picker().textContent, '全部会话')
    assert.equal(container.querySelectorAll('.sidebar-overview-item').length, 2)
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

    await touch(row, 'touchstart', 140, 120)
    await act(async () => { await new Promise((r) => setTimeout(r, ROW_LONG_PRESS_DELAY_MS + 40)) })
    await touch(row, 'touchend', 140, 120)
    const menu = queryByRole(document.body, 'menu')!
    assert.ok(row.getAttribute('data-context-menu-open') === 'true' && menu !== null)
    await actClick(row)
    assert.equal(navigateCount, 0)
    await actKey(menu, 'Escape')
    await waitForCondition(() => queryByRole(document.body, 'menu') === null)
    await flushMacrotask(0)
    await act(async () => { await new Promise((r) => setTimeout(r, 460)) })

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
