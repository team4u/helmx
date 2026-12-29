/**
 * 全局并发态势（attention）测试：
 * 纯函数契约、OmniboxModal 态势优先排序与视图搜索、Sidebar Activity Rail StatusLight /
 * 快捷入口 / sidebar.item badge / ScreenSpec.activity / MobileNavAttention / views 空间点。
 */
import './helpers/register-happy-dom.js'
import { shellConversation, zhShellProfiles } from './helpers/shell-catalog.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary, PluginUiContribution, ScreenSpec, SidebarItemBadgeSpec, SidebarItemSpec, WorkbenchPanelSpec } from '@helmx/protocol'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { resolveBackgroundTabsStatusLight } from '../src/shell/workspace-tabs-model.js'
import type { SidebarViewItem } from '../src/shell/sidebar-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  collectAttentionTrees, summarizeAttentionTrees, buildScreenEntriesAttention,
  collectMobileNavAttentionDocs, collectViewedConversationIds, composeAttentionSummary, composeHonestTreeSummary,
  mergeConversationAndScreenAttention,
  type GlobalAttentionIndicator, type MobileNavAttentionIndicator,
} from '../src/shell/attention-model.js'
import { ScreenSidebarSlotProvider } from '../src/shell/ScreenSidebarSlotProvider.js'
import { useScreenSidebarSlot } from '../src/shell/screen-sidebar-slot-context.js'
import { useMobileNavAttention } from '../src/shell/use-attention-indicator.js'
import { cardFromTree, projectViewedOverviewCards } from '../src/overview/overview-model.js'
import { archiveQueryResponse } from './helpers/overview-harness.js'
import { selectRecentConversationsForPalette } from '../src/shell/shortcuts-model.js'
import { actClick, flushMacrotask, mockMatchMedia, mustQuery, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson, withFetchStub } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore, HelmxExternalStoreContext, type TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
const enT = createWebTranslator('en')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { collectSidebarBadgeDocs, composeSidebarBadgeLabel, extractRailQuickEntries, resolveSidebarItemBadge, sidebarBadgeCountLabel } = await import('../src/shell/sidebar-model.js')

const BASE_PROFILES = zhShellProfiles()
const conv = (id: number, status: ConversationSummary['status'] = 'idle', partial: Partial<ConversationSummary> = {}): ConversationSummary =>
  shellConversation({ id, status, ...partial })

const aggregate = (conversations: ConversationSummary[], background: ConversationBackgroundIndex = new Map(), overrides: { profiles?: Array<{ id: string; name?: string; managedByPlugin?: string }>; plugins?: Array<{ id: string; enabled: boolean }> } = {}) =>
  collectAttentionTrees({ conversations, background, profiles: overrides.profiles ?? [], plugins: overrides.plugins ?? [] })
const indicator = (conversations: ConversationSummary[], viewed: ReadonlySet<number> = new Set(), background: ConversationBackgroundIndex = new Map()): GlobalAttentionIndicator =>
  summarizeAttentionTrees(aggregate(conversations, background), background, viewed)
const tuple = (i: GlobalAttentionIndicator) => [i.needsAttentionCount, i.runningCount, i.unreadDoneCount, i.totalCount, i.tone]
const sidebarStore = (overrides: TestStoreOverrides = {}) => makeTestStore({ profiles: BASE_PROFILES, ...overrides })
const renderSidebar = (store: HelmxExternalStore) => renderToString(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
const withStoreEl = <T,>(store: HelmxExternalStore, el: React.ReactElement, fn: (m: MountedDomRoot) => Promise<T> | T) =>
  withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, el), fn)

const sidebarItem = (overrides: { pluginId?: string; spec?: Record<string, unknown> } = {}): PluginUiContribution => ({
  pluginId: overrides.pluginId ?? 'demo-desk', surface: 'sidebar.item',
  spec: { id: 'app-center', label: { en: 'App Center', 'zh-CN': '应用中心' }, icon: 'check-square', target: 'screen:demo-desk/board', order: 5, quickEntry: true, ...overrides.spec },
})
const screenContrib = (overrides: { pluginId?: string; spec?: Record<string, unknown> } = {}): PluginUiContribution => ({
  pluginId: overrides.pluginId ?? 'demo-desk', surface: 'screen',
  spec: { id: 'board', label: { en: 'App Center', 'zh-CN': '应用中心' }, icon: 'check-square', ...overrides.spec },
})
const TASK_BADGE: SidebarItemBadgeSpec = { doc: 'app-center', countField: 'attentionCount', toneField: 'badgeTone', dotField: 'hasRunning', summaryField: 'badgeSummary' }

const attentionStore = () => sidebarStore({
  conversations: [
    conv(1, 'idle', { title: '出错的重构', createdAt: 9000, updatedAt: 9000 }),
    conv(11, 'error', { parentConversationId: 1, title: '子任务', lastError: 'model_error: boom', createdAt: 9100, updatedAt: 9100 }),
    conv(12, 'blocked', { parentConversationId: 1, title: '待审批子任务', createdAt: 9150, updatedAt: 9200 }),
    conv(2, 'working', { title: '在跑的调研', profileId: 'coder', doing: '正在检索文档', createdAt: 8000, updatedAt: 8000 }),
    conv(50, 'idle', { title: '当前查看', profileId: 'coder', createdAt: 7000, updatedAt: 7000 }),
  ],
  primaryTarget: { kind: 'conversation', conversationId: 50 },
})

const badgeStore = (overrides: { doc?: Record<string, unknown>; specBadge?: Record<string, unknown> | null; inConversation?: boolean } = {}) => {
  const spec: Record<string, unknown> = overrides.specBadge === null ? {} : { badge: overrides.specBadge ?? TASK_BADGE }
  return sidebarStore({
    plugins: [makePlugin({ id: 'demo-desk', name: 'Apps', version: '0.0.0' })],
    conversations: [conv(50, 'idle', { title: '当前查看', profileId: 'coder' })],
    // 缺省停在视图空间（侧栏展开「快捷栏视图」分区）；inConversation 切到会话空间，侧栏目录不可见。
    primaryTarget: overrides.inConversation ? { kind: 'conversation', conversationId: 50 } : { kind: 'screen', pluginId: 'demo-desk', screenId: 'tasks' },
    uiContributions: [
      sidebarItem({ spec }), screenContrib(),
      sidebarItem({ spec: { ...spec, id: 'tasks-view', label: { en: 'Tasks View', 'zh-CN': '任务视图' }, target: 'screen:demo-desk/tasks', quickEntry: false, order: 10 } }),
      screenContrib({ spec: { id: 'tasks', label: { en: 'Tasks View', 'zh-CN': '任务视图' } } }),
    ],
    pluginDocs: overrides.doc !== undefined ? { 'demo-desk/app-center': overrides.doc } : {},
  })
}

const workflowViewsStore = (overrides: { primaryTarget?: TestStoreOverrides['primaryTarget']; doc?: Record<string, unknown>; sidebarCollapsed?: boolean } = {}) => {
  const store = sidebarStore({
    plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' }), makePlugin({ id: 'builtin:triggers', name: 'Triggers', version: '0.0.0' })],
    conversations: [conv(50, 'idle', { title: '当前查看', profileId: 'coder' })],
    primaryTarget: overrides.primaryTarget ?? { kind: 'conversation', conversationId: 50 },
    uiContributions: [
      { pluginId: 'builtin:workflow', surface: 'sidebar.item', spec: { id: 'workflow-library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, icon: 'workflow', target: 'screen:builtin:workflow/library', order: 16, badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' } } },
      { pluginId: 'builtin:workflow', surface: 'screen', spec: { id: 'library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, icon: 'workflow' } },
      { pluginId: 'builtin:triggers', surface: 'sidebar.item', spec: { id: 'triggers-manager', label: { en: 'Triggers', 'zh-CN': '定时任务' }, icon: 'clock', target: 'screen:builtin:triggers/manager', order: 15 } },
      { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'manager', label: { en: 'Triggers', 'zh-CN': '定时任务' }, icon: 'clock' } },
    ],
    pluginDocs: overrides.doc !== undefined ? { 'builtin:workflow/runs-signal': overrides.doc } : {},
  })
  if (overrides.sidebarCollapsed) store.actions.setSidebarCollapsed(true)
  return store
}

const railButtons = (html: string) => html.match(/<button[^>]*class="rail-btn rail-space-btn[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? []
const quickBtnHtml = (html: string) => html.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''

test('viewing a completed conversation only changes that overview card, and model calls read fresh background activity', () => {
  const conversations = [conv(1, 'done', { unread: true }), conv(2, 'idle'), conv(3, 'working')]
  const background = new Map<number, { active: boolean; summary: string }>()
  const cards = aggregate(conversations, background).map(tree => cardFromTree(tree, background, 'Assistant', enT))
  assert.equal(projectViewedOverviewCards(cards, new Set([2])), cards)
  const viewed = projectViewedOverviewCards(cards, new Set([1]))
  assert.deepEqual(viewed.map(({ root, bucket }) => [root.id, bucket]), [[3, 'running'], [2, 'quiet'], [1, 'quiet']])
  assert.equal(viewed[0], cards.find(({ root }) => root.id === 3))
  assert.equal(cards.find(({ root }) => root.id === 1)?.bucket, 'unread_done')

  assert.equal(indicator(conversations, new Set(), background).runningCount, 1)
  background.set(2, { active: true, summary: 'Active' })
  assert.equal(indicator(conversations, new Set(), background).runningCount, 2)
})

test('collectAttentionTrees: rollup, boundaries, honest summaries, recency ties, helmx silence, and viewed collection', () => {
  const trees = aggregate([
    conv(1, 'done', { unread: true, createdAt: 9000, updatedAt: 9000 }), conv(11, 'blocked', { parentConversationId: 1, updatedAt: 9100 }),
    conv(12, 'idle', { parentConversationId: 11 }), conv(2, 'idle', { createdAt: 8000 }), conv(21, 'idle', { parentConversationId: 2, pendingAskCount: 1 }),
  ])
  assert.ok(trees.length === 2 && trees[0]!.root.id === 1 && !trees[0]!.hasError && trees[0]!.bucket === 'needs_attention' && trees[0]!.representative.id === 11 && trees[0]!.targetConversationId === 11 && trees[0]!.activeDescendantCount === 1)
  assert.ok(trees[1]!.bucket === 'needs_attention' && trees[1]!.targetConversationId === 21)
  assert.deepEqual(aggregate([conv(3), conv(4, 'done', { unread: false })]).map((t) => t.bucket), [null, null])

  assert.equal(aggregate([conv(1, 'working', { tags: [ARCHIVED_TAG] }), conv(11, 'blocked', { parentConversationId: 1 })]).length, 0)
  assert.equal(aggregate([conv(2, 'working')], new Map(), { profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:off' }], plugins: [{ id: 'builtin:off', enabled: false }] }).length, 0)
  assert.equal(aggregate([conv(3, 'working')], new Map(), { profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:on' }], plugins: [{ id: 'builtin:on', enabled: true }] }).length, 1)
  assert.equal(aggregate([conv(4, 'working', { tags: ['task'] })]).length, 1)

  const sum = (c: ConversationSummary, extra: { backgroundActive?: boolean; backgroundSummary?: string; activeDescendantCount?: number } = {}) =>
    composeHonestTreeSummary({ root: c, representative: c, backgroundActive: extra.backgroundActive ?? false, backgroundSummary: extra.backgroundSummary ?? '', activeDescendantCount: extra.activeDescendantCount ?? 0, t: enT })
  assert.equal(sum(conv(1, 'error', { lastError: 'model_error: boom' })), 'model_error: boom')
  assert.equal(sum(conv(2, 'working', { doing: 'thinking...' })), '')
  assert.equal(sum(conv(5, 'done', { unread: true })), '')
  assert.equal(sum(conv(3), { backgroundActive: true, backgroundSummary: '2 Running' }), '2 Running')
  assert.equal(sum(conv(4), { activeDescendantCount: 2 }), '2 sub-conversations active')
  const bgTree = aggregate([conv(3)], new Map([[3, { active: true, summary: '2 Running' }]]))[0]!
  assert.ok(bgTree.bucket === 'running' && bgTree.backgroundActive && bgTree.backgroundSummary === '2 Running')

  const tied = aggregate([conv(1, 'idle', { createdAt: 9000, updatedAt: 9000 }), conv(11, 'blocked', { parentConversationId: 1, createdAt: 9100, updatedAt: 9500 }), conv(12, 'blocked', { parentConversationId: 1, createdAt: 9200, updatedAt: 9500 })])[0]!
  assert.ok(tied.representative.id === 12 && tied.targetConversationId === 12)

  const viewed = collectViewedConversationIds({
    primaryTarget: { kind: 'conversation', conversationId: 11 }, rightTarget: { kind: 'conversation', conversationId: 2 },
    rightStage: { tabs: [{ kind: 'conversation', conversationId: 99 }, { kind: 'conversation', conversationId: 33 }], activeKey: 'c:33', mru: ['c:33', 'c:99'] },
    activeModal: { kind: 'workspace-file', conversationId: 44, path: 'README.md' },
  })
  assert.deepEqual([...viewed].sort((a, b) => a - b), [2, 11, 33, 44])
  assert.equal(collectViewedConversationIds({ primaryTarget: { kind: 'agent', profileId: 'assistant' }, rightTarget: null }).size, 0)

  const helmxConvs = [
    conv(1, 'done', { ownedBy: 'helmx', unread: true, createdAt: 9000, updatedAt: 9000 }),
    conv(2, 'working', { ownedBy: 'helmx', createdAt: 8000, updatedAt: 8000 }),
    conv(3, 'error', { ownedBy: 'helmx', lastError: 'cron failed', createdAt: 7000, updatedAt: 7000 }),
    conv(4, 'blocked', { ownedBy: 'helmx', pendingAskCount: 1, createdAt: 6000, updatedAt: 6000 }),
  ]
  const byId = new Map(aggregate(helmxConvs).map((t) => [t.root.id, t.bucket]))
  assert.deepEqual([byId.get(1), byId.get(2), byId.get(3), byId.get(4)], [null, 'running', 'needs_attention', 'needs_attention'])
  assert.deepEqual(tuple(indicator(helmxConvs.slice(0, 2))), [0, 0, 0, 0, null])
  assert.deepEqual(tuple(indicator(helmxConvs)), [2, 0, 0, 2, 'failed'])
})

test('summarizeAttentionTrees, composeAttentionSummary, palette sorting, background tone, and STATUS_LIGHT_PRIORITY', () => {
  const twoRunning = [conv(555, 'working', { createdAt: 9500, updatedAt: 9500 }), conv(332, 'idle', { createdAt: 9000, updatedAt: 9000 }), conv(502, 'working', { parentConversationId: 332, createdAt: 9100, updatedAt: 9100 })]
  for (const [ids, expected] of [
    [[], [0, 2, 0, 2, 'working']], [[555], [0, 1, 0, 1, 'working']], [[332], [0, 2, 0, 2, 'working']],
    [[555, 332], [0, 1, 0, 1, 'working']], [[502], [0, 1, 0, 1, 'working']], [[555, 502], [0, 0, 0, 0, null]],
  ] as Array<[number[], ReturnType<typeof tuple>]>) {
    const viewed = new Set(ids)
    assert.deepEqual(tuple(indicator(twoRunning, viewed)), expected)
    assert.equal(archiveQueryResponse({ viewedConversationIds: ids }, { conversations: twoRunning }).counts.running, 2)
  }

  assert.deepEqual(tuple(indicator([conv(1, 'idle', { createdAt: 9000 }), conv(11, 'blocked', { parentConversationId: 1, createdAt: 9100 })], new Set([1]))), [1, 0, 0, 1, 'blocked'])
  const mixed = [conv(1, 'error', { lastError: 'boom', createdAt: 9000 }), conv(2, 'blocked', { createdAt: 8900 }), conv(3, 'working', { createdAt: 8800 }), conv(4, 'done', { unread: true, createdAt: 8700 }), conv(41, 'idle', { parentConversationId: 4, createdAt: 8750 }), conv(5, 'idle', { createdAt: 8600 })]
  assert.deepEqual(tuple(indicator(mixed)), [2, 1, 1, 4, 'failed'])
  assert.deepEqual(tuple(indicator(mixed, new Set([1, 2, 3, 41]))), [0, 0, 1, 1, 'done'])
  assert.deepEqual(tuple(indicator(mixed, new Set([4]))), [2, 1, 0, 3, 'failed'])
  const afterRead = archiveQueryResponse({ viewedConversationIds: [4] }, { conversations: mixed }).counts
  assert.deepEqual([afterRead.needs_attention, afterRead.running, afterRead.unread_done], [2, 1, 0])

  assert.equal(indicator([conv(10, 'blocked'), conv(11, 'working')]).tone, 'blocked')
  assert.equal(indicator([conv(11, 'working'), conv(12, 'done', { unread: true })]).tone, 'done')
  assert.equal(indicator([conv(10, 'blocked'), conv(11, 'working'), conv(12, 'done', { unread: true })]).tone, 'blocked')
  assert.deepEqual(tuple(indicator([conv(11, 'working'), conv(12, 'done', { unread: true })], new Set([11]))), [0, 0, 1, 1, 'done'])
  assert.deepEqual(tuple(indicator([conv(10, 'blocked'), conv(12, 'done', { unread: true })], new Set([10]))), [0, 0, 1, 1, 'done'])
  assert.ok(indicator([conv(12, 'done', { unread: true })]).tone === 'done' && indicator([conv(12, 'done', { unread: true })], new Set([12])).tone === null && indicator([]).tone === null)

  assert.deepEqual(tuple(indicator([conv(1)], new Set(), new Map([[1, { active: true, summary: '2 Running' }]]))), [0, 1, 0, 1, 'background'])
  assert.equal(indicator([conv(1, 'done', { unread: false })], new Set(), new Map([[1, { active: true, summary: 'Compacting context' }]])).tone, 'background')
  const bg2: ConversationBackgroundIndex = new Map([[2, { active: true, summary: '1 Running' }]])
  assert.deepEqual(tuple(indicator([conv(1, 'working'), conv(2)], new Set([1]), bg2)), [0, 1, 0, 1, 'background'])
  assert.deepEqual(tuple(indicator([conv(1, 'working'), conv(2)], new Set(), bg2)), [0, 2, 0, 2, 'working'])

  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 1, unreadDoneCount: 3, totalCount: 6, tone: 'failed' }, enT), '2 need attention · 3 unread completed · 1 running')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 0, unreadDoneCount: 3, totalCount: 5, tone: 'failed' }, enT), '2 need attention · 3 unread completed')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 0, totalCount: 0, tone: null }, enT), '')

  const palConvs = [conv(1, 'idle', { updatedAt: 9000 }), conv(2, 'done', { unread: true, updatedAt: 8900 }), conv(3, 'working', { updatedAt: 8800 }), conv(4, 'idle', { updatedAt: 8700 }), conv(5, 'blocked', { updatedAt: 8600 }), conv(6, 'error', { updatedAt: 8500 }), conv(7, 'idle', { updatedAt: 8400 })]
  const bg1 = new Map([[1, { active: true, summary: '1 Running' }]] as const)
  assert.deepEqual(selectRecentConversationsForPalette(palConvs, undefined, 10, bg1).map((c) => c.id), [5, 6, 2, 1, 3, 4, 7])
  assert.deepEqual(selectRecentConversationsForPalette(palConvs, undefined, 10).map((c) => c.id), [5, 6, 2, 3, 1, 4, 7])
  assert.deepEqual(selectRecentConversationsForPalette(palConvs, 6, 3, bg1).map((c) => c.id), [5, 2, 1])
  assert.deepEqual(selectRecentConversationsForPalette([
    conv(1, 'working', { quiet: true, unread: true, updatedAt: 10 }), conv(2, 'working', { updatedAt: 20 }), conv(3, 'working', { pendingAskCount: 1 }),
  ], undefined).map(c => c.id), [3, 1, 2])
  assert.deepEqual(selectRecentConversationsForPalette([conv(8, 'done', { unread: true, updatedAt: 9900 }), conv(9, 'done', { unread: true, updatedAt: 8000 })], undefined, 10, new Map([[8, { active: true, summary: '1 Running' }]])).map((c) => c.id), [9, 8])
  assert.deepEqual(selectRecentConversationsForPalette([conv(10, 'idle', { updatedAt: 1000 }), conv(11, 'done', { ownedBy: 'helmx', unread: true, updatedAt: 9999 }), conv(12, 'working', { ownedBy: 'helmx', updatedAt: 9998 }), conv(13, 'error', { ownedBy: 'helmx', updatedAt: 9500 }), conv(14, 'blocked', { ownedBy: 'helmx', pendingAskCount: 1, updatedAt: 9600 })], undefined, 10).map((c) => c.id), [14, 13, 10])

  assert.ok(STATUS_LIGHT_PRIORITY.failed > STATUS_LIGHT_PRIORITY.blocked && STATUS_LIGHT_PRIORITY.blocked > STATUS_LIGHT_PRIORITY.done && STATUS_LIGHT_PRIORITY.done > STATUS_LIGHT_PRIORITY.working && STATUS_LIGHT_PRIORITY.working > STATUS_LIGHT_PRIORITY.background && STATUS_LIGHT_PRIORITY.aborted === 0 && STATUS_LIGHT_PRIORITY.pending === 0 && STATUS_LIGHT_PRIORITY.idle === 0)
  assert.equal(indicator([conv(1, 'working'), conv(2, 'blocked'), conv(3, 'error')]).tone, 'failed')
})

test('background tab light prioritizes unviewed work and preserves the winning status label', () => {
  for (const [tones, active, expected] of [
    [['working', 'done'], -1, 'done'],
    [['background', 'working'], -1, 'working'],
    [['working', 'blocked', 'done'], -1, 'blocked'],
    [['failed', 'blocked'], -1, 'failed'],
    [['blocked', 'failed'], -1, 'failed'],
    [['done', 'failed'], 1, 'done'],
    [['idle', 'pending'], -1, null],
    [['working'], 0, null],
  ] as const) {
    const tabs = tones.map((statusTone, i) => ({ key: `c/${i}`, label: statusTone, statusTone }))
    assert.deepEqual(resolveBackgroundTabsStatusLight(tabs, `c/${active}`), expected ? { statusTone: expected } : null, tones.join(', '))
  }
  const tab = (key: string, statusTone: StatusLightTone, statusLabel: string) => ({ key, label: key, statusTone, statusLabel })
  const running = tab('c/2', 'working', 'Running'), done = tab('c/3', 'done', 'Done')
  assert.deepEqual(resolveBackgroundTabsStatusLight([tab('c/1', 'failed', 'Error'), done, running, tab('c/4', 'blocked', 'Blocked')], 'c/1'),
    { statusTone: 'blocked', statusLabel: 'Blocked' })
  assert.deepEqual(resolveBackgroundTabsStatusLight([running, done, tab('c/4', 'background', 'Idle · background task')], 'c/1'),
    { statusTone: 'done', statusLabel: 'Done' })
})

test('Sidebar rail attention StatusLight, overview restore click, workbench doc hydration, and OmniboxModal attention/view search', async () => {
  const expandedHtml = renderSidebar(attentionStore())
  for (const absent of ['sidebar-conv-primary-nav', 'sidebar-overview-open-btn', 'overview-count-badge', 'rail-space-dot', 'sidebar-attention-group', 'attention-row']) assert.ok(!expandedHtml.includes(absent))

  const inSettings = attentionStore(); inSettings.actions.openSpace('settings')
  const settingsHtml = renderSidebar(inSettings)
  assert.ok(settingsHtml.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-failed rail-space-dot" data-tone="failed" aria-hidden="true"') && settingsHtml.includes('aria-label="Conversations space · 1 need attention · 1 running"'))

  const collapsed = attentionStore(); collapsed.actions.openTarget({ kind: 'conversation', conversationId: 2 }); collapsed.actions.setSidebarCollapsed(true)
  const colHtml = renderSidebar(collapsed)
  assert.ok(colHtml.includes('rail-space-dot rail-space-dot-collapsed-only" data-tone="failed" aria-hidden="true"') && colHtml.includes('aria-label="Conversations space · 1 need attention"'))

  const quietHtml = renderSidebar(sidebarStore({ conversations: [conv(50, 'idle', { profileId: 'coder' }), conv(51, 'done', { profileId: 'coder', unread: false })], primaryTarget: { kind: 'profiles' } }))
  assert.ok(!quietHtml.includes('sidebar-overview-open-btn') && !quietHtml.includes('rail-space-dot'))

  for (const mobile of [true, false]) {
    const mm = mobile ? mockMatchMedia((q) => q.includes('680')) : undefined
    try {
      const html = renderSidebar(sidebarStore({ conversations: [conv(2, 'working', { profileId: 'coder', createdAt: 8000, updatedAt: 8000 }), conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' } }))
      assert.ok(!html.includes('sidebar-overview-open-btn') && html.includes('helmx-status-light-working rail-space-dot" data-tone="working" aria-hidden="true"'))
    } finally { mm?.restore() }
  }
  const mmMob = mockMatchMedia((q) => q.includes('680'))
  try {
    const html = renderSidebar(sidebarStore({ conversations: [conv(2, 'working', { profileId: 'coder', createdAt: 8000, updatedAt: 8000 })], primaryTarget: { kind: 'conversation', conversationId: 2 } }))
    assert.ok(!html.includes('sidebar-overview-open-btn') && !html.includes('rail-space-dot'))
  } finally { mmMob.restore() }

  const navStore = attentionStore(); navStore.actions.openTarget({ kind: 'overview' }, { tabMode: 'pinned' }); navStore.actions.openSpace('settings')
  await withStoreEl(navStore, e(Sidebar), async ({ container }) => {
    assert.ok(container.querySelector('.sidebar-overview-open-btn') === null)
    const convBtn = mustQuery<HTMLButtonElement>(container, '.rail-space-btn')
    const dot = mustQuery<HTMLElement>(convBtn, '.rail-space-dot[data-tone="failed"]')
    assert.ok(dot.classList.contains('helmx-status-light') && dot.getAttribute('aria-hidden') === 'true')
    await actClick(convBtn)
    assert.deepEqual(navStore.getPrimaryTarget(), { kind: 'overview' })
    assert.ok(convBtn.classList.contains('rail-btn-active') && convBtn.querySelector('.rail-space-dot') === null)
  })

  await withFetchJson({ '/api/plugins/builtin%3Aworkflow/docs/run-badges': { key: 'stub', value: { byConversation: {} } } }, async (stub) => {
    const spec: WorkbenchPanelSpec = { id: 'tasks', label: '工作流与子代理', badge: { doc: 'run-badges', byConversationField: 'byConversation' } }
    await withStoreEl(sidebarStore({ plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })], conversations: [conv(1, 'idle', { createdAt: 9000, updatedAt: 9000 }), conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, uiContributions: [{ pluginId: 'builtin:workflow', surface: 'workbench.panel', spec }] }), e(Sidebar), () => {
      assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/builtin%3Aworkflow/docs/run-badges'])
    })
  })

  await withStoreEl(sidebarStore({ conversations: [conv(1, 'error', { title: '报错的会话', lastError: 'model_error: boom', createdAt: 9000, updatedAt: 9000 }), conv(2, 'idle', { title: '安静会话', profileId: 'coder', createdAt: 8000, updatedAt: 9500 }), conv(50, 'idle', { profileId: 'coder', createdAt: 7000, updatedAt: 7000 })], primaryTarget: { kind: 'conversation', conversationId: 50 } }), e(OmniboxModal, { onClose: () => {} }), () => {
    const rows = [...document.body.querySelectorAll('.helmx-modal .nav-item')].filter((r) => r.textContent?.includes('Recent conversation #'))
    assert.ok(rows.length >= 2 && rows[0]!.textContent?.includes('#1') && rows[1]!.textContent?.includes('#2'))
    assert.ok(rows[0]!.querySelector('.nav-item-main .nav-status-slot, .nav-item-main .status-dot') === null && rows[0]!.querySelector('.nav-item-main svg') !== null && rows[0]!.querySelector('.omnibox-row-meta .status-dot-error') !== null && rows[1]!.querySelector('.nav-item-main svg') !== null && rows[1]!.querySelector('.status-dot') === null)
  })

  await withFetchStub(async () => jsonOk({ query: 'board', messages: [], pluginItems: [] }), async () => {
    const viewStore = sidebarStore({ plugins: [makePlugin({ id: 'demo-desk', name: { en: 'Apps', 'zh-CN': '应用' }, version: '0.0.0' })], conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, uiContributions: [sidebarItem(), screenContrib()] })
    await withStoreEl(viewStore, e(OmniboxModal, { onClose: () => {} }), async () => {
      const findRow = () => [...document.body.querySelectorAll('.helmx-modal .nav-item')].find((r) => r.textContent?.includes('App Center')) as HTMLElement | undefined
      assert.ok(findRow()?.textContent?.includes('Apps'))
      const input = mustQuery<HTMLInputElement>(document.body, '.helmx-modal .search-box input')
      await act(async () => { input.value = 'board'; input.dispatchEvent(new Event('input', { bubbles: true })) })
      await flushMacrotask(); await actClick(findRow()!)
      const p = viewStore.getPrimaryTarget(); assert.ok(p.kind === 'screen' && p.screenId === 'board')
    })
  })
})

test('rail quick entries, sidebar.item badge pure/DOM contracts, and ScreenSpec.activity escalation', async () => {
  const qItems = [
    sidebarItem(),
    sidebarItem({ pluginId: 'other', spec: { id: 'plain', label: { en: 'Plain' }, target: 'screen:other/view', quickEntry: false } }),
    sidebarItem({ spec: { id: 'no-target', label: { en: 'No Target' }, quickEntry: false } }),
    sidebarItem({ spec: { id: 'conv-target', label: { en: 'Conv' }, target: 'conversation:1', quickEntry: false } }),
    sidebarItem({ spec: { id: 'ghost-screen', label: { en: 'Ghost' }, target: 'screen:demo-desk/ghost', quickEntry: false } }),
  ].map((i) => ({ pluginId: i.pluginId, spec: i.spec as SidebarItemSpec }))
  const qScreens = [screenContrib(), screenContrib({ pluginId: 'other', spec: { id: 'view', label: { en: 'Other View' } } })].map((i) => ({ pluginId: i.pluginId, spec: i.spec as ScreenSpec }))
  const quick = extractRailQuickEntries(qItems, qScreens, [conv(1)], 'en')
  assert.ok(quick.length === 1 && quick[0]!.label === 'App Center' && quick[0]!.icon === 'check-square' && quick[0]!.order === 5 && quick[0]!.target.kind === 'screen')
  assert.equal(extractRailQuickEntries(qItems, qScreens, [conv(1)], 'zh-CN')[0]!.label, '应用中心')

  const quickStore = sidebarStore({ plugins: [makePlugin({ id: 'demo-desk', name: 'Apps', version: '0.0.0' })], conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, uiContributions: [sidebarItem(), screenContrib()] })
  await withStoreEl(quickStore, e(Sidebar), async ({ container }) => {
    const btn = mustQuery<HTMLButtonElement>(container, '.rail-quick-btn')
    assert.equal(btn.getAttribute('aria-label'), 'App Center')
    await actClick(btn)
    const p = quickStore.getPrimaryTarget(); assert.ok(p.kind === 'screen' && p.pluginId === 'demo-desk' && p.screenId === 'board')
    await act(async () => { quickStore.updateLive((s) => ({ ...s, uiContributions: [] })) })
    assert.equal(container.querySelectorAll('.rail-quick-btn').length, 0)
  })

  // resolveSidebarItemBadge & collectSidebarBadgeDocs
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE, { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review' }, 'en'), { count: 3, tone: 'error', dot: false, summary: '2 awaiting review' })
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE, { attentionCount: 2.9, badgeTone: 'bogus' }, 'en'), { count: 2, tone: 'warn', dot: false, summary: '' })
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE, { attentionCount: 1, badgeSummary: { en: '1 needs you', 'zh-CN': '1 待处理' } }, 'zh-CN'), { count: 1, tone: 'warn', dot: false, summary: '1 待处理' })
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE, { attentionCount: 0, hasRunning: true }, 'en'), { count: 0, tone: 'accent', dot: true, summary: '' })
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE, { attentionCount: 0, hasRunning: true, badgeTone: 'ok' }, 'en'), { count: 0, tone: 'ok', dot: true, summary: '' })
  for (const v of [undefined, null, {}, [], 5, 'text', { attentionCount: 0 }, { attentionCount: -1 }, { attentionCount: Number.NaN }, { hasRunning: false }, { attentionCount: '3' }]) assert.equal(resolveSidebarItemBadge(TASK_BADGE, v, 'en'), null)
  assert.equal(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 0, d: true }, 'en'), null)
  assert.deepEqual(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 4 }, 'en'), { count: 4, tone: 'warn', dot: false, summary: '' })
  assert.deepEqual([sidebarBadgeCountLabel(99), sidebarBadgeCountLabel(100), sidebarBadgeCountLabel(1000)], ['99', '99+', '99+'])
  assert.equal(composeSidebarBadgeLabel('App Center', { count: 2, tone: 'warn', dot: false, summary: '2 to review' }), 'App Center · 2 to review')
  assert.ok(composeSidebarBadgeLabel('App Center', null) === 'App Center' && composeSidebarBadgeLabel('App Center', { count: 0, tone: 'accent', dot: true, summary: '' }) === 'App Center')

  const vItem = (overrides: Partial<SidebarViewItem> = {}): SidebarViewItem => ({ key: 'demo-desk/app-center', pluginId: 'demo-desk', label: 'App Center', icon: 'check-square', order: 5, target: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' }, badge: TASK_BADGE, ...overrides })
  assert.deepEqual(collectSidebarBadgeDocs([vItem(), vItem({ key: 'demo-desk/app-center-2' }), vItem({ key: 'other/view', pluginId: 'other' }), vItem({ key: 'plain/view', badge: undefined })]).map((r) => `${r.pluginId}/${r.doc}`), ['demo-desk/app-center', 'other/app-center'])

  // Sidebar badge SSR & on-demand load
  // 视图空间目录可见：固定分区行带徽标，轨道同一项不再重复画状态点（标签仍带摘要供读屏）。
  const errHtml = renderSidebar(badgeStore({ doc: { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review · 1 needs attention' } }))
  const errQuick = quickBtnHtml(errHtml)
  assert.ok(errQuick.includes('aria-label="App Center · 2 awaiting review · 1 needs attention"') && !errQuick.includes('rail-quick-dot') && !errHtml.includes('rail-quick-badge') && !errQuick.includes('>3<'))
  const [unpinned = '', pinned = ''] = errHtml.split('data-testid="sidebar-pinned-views-section"')
  assert.ok(unpinned.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="App Center[^"]*"[^>]*>/) === null && pinned.includes('title="App Center'))
  assert.ok((errHtml.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="Tasks View[^"]*"[^>]*>/)?.[0] ?? '').includes('aria-label="Tasks View · 2 awaiting review · 1 needs attention"') && errHtml.includes('badge badge-err tabular-nums sidebar-view-badge'))
  assert.ok(quickBtnHtml(renderSidebar(badgeStore({ inConversation: true, doc: { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review · 1 needs attention' } }))).includes('helmx-status-light-failed rail-quick-dot" data-tone="failed" aria-hidden="true"'))

  const okQuick = quickBtnHtml(renderSidebar(badgeStore({ inConversation: true, doc: { attentionCount: 1, badgeTone: 'ok' } })))
  assert.ok(okQuick.includes('helmx-status-light-done rail-quick-dot" data-tone="done" aria-hidden="true"') && !okQuick.includes('>1<') && !renderSidebar(badgeStore({ inConversation: true, doc: { attentionCount: 1, badgeTone: 'ok' } })).includes('sidebar-view-badge'))
  const dotCatalogHtml = renderSidebar(badgeStore({ doc: { attentionCount: 0, hasRunning: true, badgeTone: 'accent' } }))
  assert.ok(!quickBtnHtml(dotCatalogHtml).includes('rail-quick-dot') && dotCatalogHtml.includes('helmx-status-light-working sidebar-view-badge-dot" data-tone="working" aria-hidden="true"') && !dotCatalogHtml.includes('rail-quick-badge'))
  assert.ok(quickBtnHtml(renderSidebar(badgeStore({ inConversation: true, doc: { attentionCount: 0, hasRunning: true, badgeTone: 'accent' } }))).includes('helmx-status-light-working rail-quick-dot" data-tone="working" aria-hidden="true"'))
  const silentHtml = renderSidebar(badgeStore({ doc: { attentionCount: 0, hasRunning: false } }))
  assert.ok(!silentHtml.includes('rail-quick-dot') && !silentHtml.includes('sidebar-view-badge') && !silentHtml.includes('rail-quick-badge') && !renderSidebar(badgeStore({ specBadge: null })).includes('sidebar-view-badge'))

  await withFetchJson({ '/api/plugins/demo-desk/docs/app-center': { key: 'stub', value: { attentionCount: 2, badgeTone: 'warn' } } }, async (stub) => {
    const store = badgeStore({ inConversation: true, doc: undefined })
    await withStoreEl(store, e(Sidebar), async ({ container }) => {
      assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/demo-desk/docs/app-center'])
      assert.ok(container.querySelector('.rail-quick-dot[data-tone="blocked"]') !== null && container.querySelector('.rail-quick-badge') === null)
      await act(async () => { store.updateLive((s) => ({ ...s, uiContributions: [] })) })
      assert.ok(container.querySelectorAll('.rail-quick-dot').length === 0 && container.querySelectorAll('.sidebar-view-badge').length === 0)
    })
  })

  // ScreenSpec.activity escalation & on-demand doc load
  const wfUi: PluginUiContribution[] = [
    sidebarItem({ pluginId: 'builtin:workflow', spec: { id: 'workflow-library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, icon: 'workflow', target: 'screen:builtin:workflow/library', order: 21, quickEntry: true, badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' } } }),
    screenContrib({ pluginId: 'builtin:workflow', spec: { id: 'library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false } } }),
    sidebarItem({ pluginId: 'ext:watcher', spec: { id: 'watcher-view', label: { en: 'Watcher', 'zh-CN': '监控' }, icon: 'activity', target: 'screen:ext:watcher/main', order: 22, quickEntry: false } }),
    screenContrib({ pluginId: 'ext:watcher', spec: { id: 'main', label: { en: 'Watcher', 'zh-CN': '监控' }, activity: { doc: 'live-items', itemsField: 'items' } } }),
  ]
  const doneHtml = renderSidebar(sidebarStore({
    plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' }), makePlugin({ id: 'ext:watcher', name: 'Watcher', version: '0.0.0' })],
    conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'screen', pluginId: 'ext:watcher', screenId: 'main' }, uiContributions: wfUi,
    pluginDocs: {
      'builtin:workflow/runs-signal': { standaloneRunningCount: 0, tone: 'neutral', activityItems: [{ id: 'run-1', title: 'Deploy', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } }] },
      'ext:watcher/live-items': { items: [{ id: 'w-1', title: 'Build', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '失败' } }] },
    },
  }))
  // 主屏停在 Watcher 视图（视图空间目录可见）：固定项状态点只画在分区行，轨道不重复。
  const doneQuick = quickBtnHtml(doneHtml)
  assert.ok(doneQuick.includes('aria-label="Workflow Library · Completed"') && !doneQuick.includes('rail-quick-dot') && doneHtml.includes('helmx-status-light-done sidebar-view-badge-dot" data-tone="done" aria-hidden="true"') && doneHtml.includes('helmx-status-light-failed sidebar-view-badge-dot" data-tone="failed" aria-hidden="true"'))
  assert.ok(quickBtnHtml(renderSidebar(sidebarStore({
    plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })], conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, uiContributions: wfUi.slice(0, 2),
    pluginDocs: { 'builtin:workflow/runs-signal': { standaloneRunningCount: 0, tone: 'neutral', activityItems: [{ id: 'run-1', title: 'Deploy', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } }] } },
  }))).includes('helmx-status-light-done rail-quick-dot" data-tone="done" aria-hidden="true"'))

  const escHtml = renderSidebar(sidebarStore({
    plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })], conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, uiContributions: wfUi.slice(0, 2),
    pluginDocs: { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent', activityItems: [{ id: 'run-1', title: 'Running', statusTone: 'working' }, { id: 'run-2', title: 'Broken', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '执行失败' } }] } },
  }))
  assert.ok(quickBtnHtml(escHtml).includes('data-tone="failed"'))

  await withFetchJson({ '/api/plugins/ext%3Awatcher/docs/live-items': { key: 'live-items', value: { items: [{ id: 'w-1', title: 'Done', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] } } }, async (stub) => {
    await withStoreEl(sidebarStore({ plugins: [makePlugin({ id: 'ext:watcher', name: 'Watcher', version: '0.0.0' })], conversations: [conv(50, 'idle', { profileId: 'coder' })], primaryTarget: { kind: 'screen', pluginId: 'ext:watcher', screenId: 'main' }, uiContributions: wfUi.slice(2), pluginDocs: {} }), e(Sidebar), ({ container }) => {
      assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/ext%3Awatcher/docs/live-items'])
      assert.ok(container.querySelector('.sidebar-view-badge-dot[data-tone="done"]') !== null)
    })
  })
})

test('mergeConversationAndScreenAttention, useMobileNavAttention, buildScreenEntriesAttention, and Sidebar views-space StatusLight', async () => {
  const calmConv: GlobalAttentionIndicator = { needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 0, totalCount: 0, tone: null }
  const workingConv: GlobalAttentionIndicator = { needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0, totalCount: 1, tone: 'working' }
  const runnerScreen = { pluginId: 'ext:runner', spec: { id: 'workspace', label: { en: 'Terminals', 'zh-CN': '终端' }, workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' } } } satisfies ScreenSpec }
  const monitorScreen = { pluginId: 'ext:monitor', spec: { id: 'dashboard', label: { en: 'Monitor', 'zh-CN': '监控' } } satisfies ScreenSpec }
  const entries = [
    { pluginId: 'ext:runner', label: 'Terminals', target: { kind: 'screen' as const, pluginId: 'ext:runner', screenId: 'workspace' }, badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' } },
    { pluginId: 'ext:monitor', label: 'Monitor', target: { kind: 'screen' as const, pluginId: 'ext:monitor', screenId: 'dashboard' }, badge: { doc: 'alerts', countField: 'count', toneField: 'tone', dotField: 'active', summaryField: 'summary' } },
  ]
  const screens = [runnerScreen, monitorScreen]
  const mobile = (pluginDocs: Record<string, unknown>, opts: { conv?: GlobalAttentionIndicator; viewed?: Parameters<typeof buildScreenEntriesAttention>[0]['viewedScreenTargets'] } = {}) =>
    mergeConversationAndScreenAttention(opts.conv ?? calmConv, buildScreenEntriesAttention({ entries, screens, pluginDocs, viewedScreenTargets: opts.viewed ?? [], locale: 'en' }), enT)

  assert.deepEqual(collectMobileNavAttentionDocs(entries, screens).map((r) => `${r.pluginId}/${r.doc}`), ['ext:runner/summary', 'ext:monitor/alerts'])
  assert.deepEqual(mobile({ 'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }, { id: 't2', statusTone: 'idle', statusLabel: { en: 'Offline', 'zh-CN': '离线' } }] } }), { tone: 'working', summary: 'Terminals · Working' })
  assert.deepEqual(mobile({ 'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }] } }, { viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }] }), { tone: null, summary: '' })
  assert.deepEqual(mobile({ 'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }, { id: 't2', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }] } }, { viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }] }), { tone: 'blocked', summary: 'Terminals · Needs Attention' })
  const ov = mobile({ 'ext:runner/summary': { terminals: [{ id: 't2', statusTone: 'failed', statusLabel: { en: 'Error', 'zh-CN': '错误' } }] } }, { conv: workingConv, viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' }] })
  assert.ok(ov.tone === 'working' && !ov.summary.includes('Terminals'))
  const merged = mobile({ 'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] }, 'ext:monitor/alerts': { count: 1, tone: 'error', summary: '1 alert' } }, { conv: workingConv })
  assert.ok(merged.tone === 'failed' && merged.summary.includes('Terminals · Done') && merged.summary.includes('Monitor · 1 alert'))
  assert.deepEqual(mobile({ 'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' } }, { viewed: [{ kind: 'screen', pluginId: 'ext:monitor', screenId: 'dashboard' }] }), { tone: null, summary: '' })

  await withFetchJson({ '/api/plugins/ext%3Arunner/docs/summary': { key: 'ext:runner/summary', value: { attentionCount: 1, attentionTone: 'warn', hasWorking: false, terminals: [{ id: 't1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }] } } }, async (stub) => {
    const store = sidebarStore({
      plugins: [makePlugin({ id: 'ext:runner', name: 'Runner', version: '0.0.0' })], conversations: [conv(1, 'idle', { title: 'Calm Chat' })], primaryTarget: { kind: 'conversation', conversationId: 1 },
      uiContributions: [{ pluginId: 'ext:runner', surface: 'sidebar.item', spec: { id: 'runner', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal', target: 'screen:ext:runner/workspace', quickEntry: true, badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' } } }, { pluginId: 'ext:runner', surface: 'screen', spec: runnerScreen.spec }],
      pluginDocs: {},
    })
    let latest: MobileNavAttentionIndicator = { tone: null, summary: '' }
    const Probe = () => { latest = useMobileNavAttention(); return e('div', { 'data-tone': latest.tone ?? '' }, latest.summary) }
    try {
      await withStoreEl(store, e(Probe), async () => {
        assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/ext%3Arunner/docs/summary'])
        assert.deepEqual(latest, { tone: 'blocked', summary: 'Terminals · Needs Attention' })
        assert.ok(!renderSidebar(store).includes('rail-space-dot'))
        await act(async () => { store.updateLive((s) => ({ ...s, uiContributions: [], pluginDocs: {} })) })
        assert.deepEqual(latest, { tone: null, summary: '' })
      })
    } finally { store.dispose() }
  })

  const wfEntry = { pluginId: 'builtin:workflow', label: 'Workflow Library', target: { kind: 'screen' as const, pluginId: 'builtin:workflow', screenId: 'library' }, badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' } }
  const monEntry = { pluginId: 'ext:monitor', label: 'Monitor', target: { kind: 'screen' as const, pluginId: 'ext:monitor', screenId: 'dashboard' }, badge: { doc: 'alerts', countField: 'count', toneField: 'tone', summaryField: 'summary' } }
  const sList = [{ pluginId: 'builtin:workflow', spec: { id: 'library', label: 'Workflow Library' } satisfies ScreenSpec }, { pluginId: 'ext:monitor', spec: { id: 'dashboard', label: 'Monitor' } satisfies ScreenSpec }]
  const evalE = (ents: typeof wfEntry[], docs: Record<string, unknown>, viewed: Parameters<typeof buildScreenEntriesAttention>[0]['viewedScreenTargets'] = []) =>
    buildScreenEntriesAttention({ entries: ents, screens: sList, pluginDocs: docs, viewedScreenTargets: viewed, locale: 'en' })
  assert.deepEqual(evalE([wfEntry], { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' } }), { tone: 'working', summary: 'Workflow Library' })
  assert.deepEqual(evalE([wfEntry], { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'warn' } }), { tone: 'blocked', summary: 'Workflow Library' })
  assert.deepEqual(evalE([wfEntry], { 'builtin:workflow/runs-signal': { standaloneRunningCount: 0, tone: 'neutral' } }), { tone: null, summary: '' })
  assert.deepEqual(evalE([wfEntry, monEntry], { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' }, 'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' } }), { tone: 'failed', summary: 'Workflow Library · Monitor · 2 alerts' })
  assert.deepEqual(evalE([wfEntry, monEntry], { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' }, 'ext:monitor/alerts': { count: 1, tone: 'warn', summary: '1 warning' } }, [{ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }]), { tone: 'blocked', summary: 'Monitor · 1 warning' })

  const [convBtn, viewsBtn, settingsBtn] = railButtons(renderSidebar(workflowViewsStore({ doc: { standaloneRunningCount: 1, tone: 'accent' } })))
  assert.ok(convBtn && !convBtn.includes('rail-space-dot') && settingsBtn && !settingsBtn.includes('rail-space-dot'))
  assert.ok(viewsBtn?.includes('helmx-status-light-working rail-space-dot" data-tone="working" aria-hidden="true"') && viewsBtn.includes('aria-label="Views space · Workflow Library"'))
  assert.ok(railButtons(renderSidebar(workflowViewsStore({ doc: { standaloneRunningCount: 1, tone: 'warn' } })))[1]?.includes('helmx-status-light-blocked rail-space-dot" data-tone="blocked" aria-hidden="true"'))
  assert.ok(!railButtons(renderSidebar(workflowViewsStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' }, doc: { standaloneRunningCount: 1, tone: 'accent' } })))[1]?.includes('rail-space-dot'))
  assert.ok(railButtons(renderSidebar(workflowViewsStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' }, doc: { standaloneRunningCount: 1, tone: 'accent' }, sidebarCollapsed: true })))[1]?.includes('rail-space-dot rail-space-dot-collapsed-only" data-tone="working" aria-hidden="true"'))
  assert.ok(!railButtons(renderSidebar(workflowViewsStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }, doc: { standaloneRunningCount: 1, tone: 'accent' }, sidebarCollapsed: true })))[1]?.includes('rail-space-dot'))
  assert.ok(!renderSidebar(workflowViewsStore({ doc: { standaloneRunningCount: 0, tone: 'neutral' } })).includes('rail-space-dot'))

  await withFetchJson({ '/api/plugins/builtin%3Aworkflow/docs/runs-signal': { key: 'builtin:workflow/runs-signal', value: { rev: 1, runningCount: 1, standaloneRunningCount: 1, tone: 'accent', updatedAt: 1000 } } }, async (stub) => {
    const store = workflowViewsStore({ primaryTarget: { kind: 'conversation', conversationId: 50 }, doc: undefined })
    const ClaimSidebar = ({ active }: { active: boolean }) => {
      const setClaim = useScreenSidebarSlot()?.setOwnedClaim
      React.useEffect(() => {
        const owner = Symbol()
        setClaim?.(owner, active ? { pluginId: 'builtin:triggers', title: 'Triggers Sidebar' } : null)
        return () => setClaim?.(owner, null)
      }, [active, setClaim])
      return null
    }
    const harness = (active: boolean) => e(HelmxExternalStoreContext.Provider, { value: store }, e(ScreenSidebarSlotProvider, null, e(ClaimSidebar, { active }), e(Sidebar)))
    try {
      await withMountedRoot(harness(false), async ({ container, rerender }) => {
        assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/builtin%3Aworkflow/docs/runs-signal'])
        const viewsRail = () => container.querySelectorAll<HTMLButtonElement>('.rail-space-btn')[1] ?? null
        assert.ok(viewsRail()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)
        await act(async () => { store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }, { split: true }) })
        assert.ok(viewsRail()?.querySelector('.rail-space-dot') === null)
        await act(async () => { store.actions.collapseRightStage() })
        assert.ok(viewsRail()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)
        await act(async () => { store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' }) })
        await rerender(harness(true))
        assert.ok(viewsRail()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)
        await act(async () => { store.updateLive((s) => ({ ...s, uiContributions: s.uiContributions.filter((c) => c.pluginId !== 'builtin:workflow'), pluginDocs: {} })) })
        assert.ok(viewsRail()?.querySelector('.rail-space-dot') === null)
      })
    } finally { store.dispose() }
  })
})
