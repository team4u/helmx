/**
 * 全局并发态势（attention）测试：
 * - 纯函数契约：aggregateAttentionTrees、buildAttentionModel、collectViewedConversationIds、
 *   composeHonestTreeSummary / composeAttentionSummary、buildMobileNavAttention、buildScreenEntriesAttention；
 * - 命令面板态势优先排序与渲染：selectRecentConversationsForPalette、OmniboxModal；
 * - Sidebar 渲染与交互：Activity Rail 对话/视图空间 StatusLight、快捷入口、sidebar.item badge 声明与按需加载。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { act } from 'react'
import type {
  ConversationSummary,
  PluginUiContribution,
  ScreenSpec,
  SidebarItemBadgeSpec,
  SidebarItemSpec,
  WorkbenchPanelSpec,
} from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone, type TabStripItem } from '@helmx/ui'
import { resolveBackgroundTabsStatusLight } from '../src/shell/workspace-tabs-model.js'
import type { SidebarViewItem } from '../src/shell/sidebar-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  aggregateAttentionTrees,
  buildAttentionModel,
  buildMobileNavAttention,
  buildScreenEntriesAttention,
  collectMobileNavAttentionDocs,
  collectViewedConversationIds,
  composeAttentionSummary,
  composeHonestTreeSummary,
  type GlobalAttentionIndicator,
  type MobileNavAttentionIndicator,
} from '../src/shell/attention-model.js'
import { ScreenSidebarSlotProvider } from '../src/shell/ScreenSidebarSlotProvider.js'
import { useScreenSidebarSlot } from '../src/shell/screen-sidebar-slot-context.js'
import { useMobileNavAttention } from '../src/shell/use-attention-indicator.js'
import { buildOverviewCards, overviewBucketCounts } from '../src/overview/overview-model.js'
import { selectRecentConversationsForPalette } from '../src/shell/shortcuts-model.js'
import {
  actClick,
  flushMacrotask,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { makeTestStore, HelmxExternalStoreContext, type TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
const enT = createWebTranslator('en')

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const {
  collectSidebarBadgeDocs,
  composeSidebarBadgeLabel,
  extractRailQuickEntries,
  resolveSidebarItemBadge,
  sidebarBadgeCountLabel,
} = await import('../src/shell/sidebar-model.js')

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, {
    title: `会话 ${partial.id}`,
    profileId: 'assistant',
    cwd: '/tmp',
    model: 'zhipu/glm-4.6',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

const aggregate = (
  conversations: ConversationSummary[],
  background: ConversationBackgroundIndex = new Map(),
  overrides: {
    profiles?: Array<{ id: string; name?: string; managedByPlugin?: string }>
    plugins?: Array<{ id: string; enabled: boolean }>
  } = {},
) =>
  aggregateAttentionTrees({
    conversations,
    background,
    profiles: overrides.profiles ?? [],
    plugins: overrides.plugins ?? [],
  })

const buildIndicator = (
  conversations: ConversationSummary[],
  viewedConversationIds: ReadonlySet<number> = new Set(),
  background: ConversationBackgroundIndex = new Map(),
): GlobalAttentionIndicator =>
  buildAttentionModel({ conversations, background, profiles: [], plugins: [], viewedConversationIds })

const indicatorTuple = (i: GlobalAttentionIndicator) => [
  i.needsAttentionCount,
  i.runningCount,
  i.unreadDoneCount,
  i.totalCount,
  i.tone,
]

const withStoreElement = <T,>(
  store: HelmxExternalStore,
  el: React.ReactElement,
  fn: (mounted: MountedDomRoot) => Promise<T> | T,
): Promise<T> => withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, el), fn)

test('tree aggregation: descendants roll up to the root tree; pendingAskCount counts as waiting; working child outranks the unread-done root', () => {
  const trees = aggregate([
    conv({ id: 1, status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', updatedAt: 9100 }),
    conv({ id: 12, parentConversationId: 11, status: 'idle' }),
    conv({ id: 2, status: 'idle', createdAt: 8000 }),
    conv({ id: 21, parentConversationId: 2, pendingAskCount: 1, status: 'idle' }),
  ])
  assert.equal(trees.length, 2, 'both roots keep exactly one aggregated tree each (grandchildren roll up too)')
  const first = trees[0]!
  assert.equal(first.root.id, 1)
  assert.equal(first.hasError, false)
  assert.equal(first.bucket, 'needs_attention', 'a blocked descendant needs attention even under an unread-done root')
  assert.equal(first.representative.id, 11, 'the representative is the highest-priority member (blocked outranks done)')
  assert.equal(first.targetConversationId, 11, 'click jumps straight to the blocked descendant (the approval spot)')
  assert.equal(first.activeDescendantCount, 1, 'the blocked descendant counts; idle ones do not')
  const second = trees[1]!
  assert.equal(second.bucket, 'needs_attention', 'pendingAskCount > 0 counts as waiting for human')
  assert.equal(second.targetConversationId, 21, 'the pending-ask member is the direct target')

  const quiet = aggregate([conv({ id: 3, status: 'idle' }), conv({ id: 4, status: 'done', unread: false })])
  assert.deepEqual(quiet.map((tree) => tree.bucket), [null, null],
    'silent trees surface with a null bucket for the overview')
})

test('exposure boundaries: archived roots and disabled-plugin-managed profiles stay out; sidebarSection-tagged active conversations stay in', () => {
  assert.equal(
    aggregate([conv({ id: 1, tags: [ARCHIVED_TAG], status: 'working' }),
      conv({ id: 11, parentConversationId: 1, status: 'blocked' })]).length,
    0,
    'an archived root tree never enters attention even with active descendants',
  )
  assert.equal(
    aggregate([conv({ id: 2, status: 'working' })], new Map(), {
      profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:off' }],
      plugins: [{ id: 'builtin:off', enabled: false }],
    }).length,
    0,
    'a profile hidden behind a disabled plugin hides its tree',
  )
  assert.equal(
    aggregate([conv({ id: 3, status: 'working' })], new Map(), {
      profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:on' }],
      plugins: [{ id: 'builtin:on', enabled: true }],
    }).length,
    1,
    'an enabled managed profile keeps its tree visible',
  )
  assert.equal(
    aggregate([conv({ id: 4, tags: ['task'], status: 'working' })]).length,
    1,
    'conversations taken over by sidebar sections still surface in attention',
  )
})

test('honest summaries: lastError / doing / background summary / descendant count, in that priority; nothing is fabricated', () => {
  const summarize = (
    partial: Partial<ConversationSummary> & { id: number },
    extra: { backgroundActive?: boolean; backgroundSummary?: string; activeDescendantCount?: number } = {},
  ): string =>
    composeHonestTreeSummary({
      representative: conv(partial),
      backgroundActive: extra.backgroundActive ?? false,
      backgroundSummary: extra.backgroundSummary ?? '',
      activeDescendantCount: extra.activeDescendantCount ?? 0,
      t: enT,
    })

  assert.equal(summarize({ id: 1, status: 'error', lastError: 'model_error: boom' }), 'model_error: boom')
  assert.equal(summarize({ id: 2, status: 'working', doing: '正在重构解析器' }), '正在重构解析器')
  assert.equal(summarize({ id: 5, status: 'done', unread: true }), '',
    'an unread completion fabricates no progress text')
  assert.equal(summarize({ id: 3, status: 'idle' }, { backgroundActive: true, backgroundSummary: '2 Running' }),
    '2 Running')
  assert.equal(summarize({ id: 4, status: 'idle' }, { activeDescendantCount: 2 }), '2 sub-conversations active')

  const backgroundTree = aggregate([conv({ id: 3, status: 'idle' })],
    new Map([[3, { active: true, summary: '2 Running' }]]))[0]!
  assert.equal(backgroundTree.bucket, 'running')
  assert.equal(backgroundTree.backgroundActive, true)
  assert.equal(backgroundTree.backgroundSummary, '2 Running')
})

test('representative and target selection are deterministic on recency ties', () => {
  const tree = aggregate([
    conv({ id: 1, status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', createdAt: 9100, updatedAt: 9500 }),
    conv({ id: 12, parentConversationId: 1, status: 'blocked', createdAt: 9200, updatedAt: 9500 }),
  ])[0]!
  assert.equal(tree.representative.id, 12, 'equal updatedAt keeps the higher id (deterministic)')
  assert.equal(tree.targetConversationId, 12,
    'the most recently updated blocked conversation is the direct jump target')
})

test('collectViewedConversationIds: collects primary, active rightStage frame, and conversation-scoped modal ids', () => {
  const viewed = collectViewedConversationIds({
    primaryTarget: { kind: 'conversation', conversationId: 11 },
    rightTarget: { kind: 'conversation', conversationId: 2 },
    rightStage: {
      tabs: [{ kind: 'conversation', conversationId: 99 }, { kind: 'conversation', conversationId: 33 }],
      activeKey: 'c:33',
      mru: ['c:33', 'c:99'],
    },
    activeModal: { kind: 'workspace-file', conversationId: 44, path: 'README.md' },
  })
  assert.deepEqual([...viewed].sort((a, b) => a - b), [2, 11, 33, 44])
  assert.equal(collectViewedConversationIds({ primaryTarget: { kind: 'agent', profileId: 'assistant' },
    rightTarget: null }).size, 0)
})

test('buildAttentionModel: excludes viewed members at member granularity while overview buckets stay full-scope, and prioritizes failed > blocked > done > working/background', () => {
  const twoRunningTrees = [
    conv({ id: 555, status: 'working', createdAt: 9500, updatedAt: 9500 }),
    conv({ id: 332, status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 502, parentConversationId: 332, status: 'working', createdAt: 9100, updatedAt: 9100 }),
  ]
  const cases: Array<[number[], [number, number, number, number, GlobalAttentionIndicator['tone']]]> = [
    [[], [0, 2, 0, 2, 'working']],
    [[555], [0, 1, 0, 1, 'working']],
    [[332], [0, 2, 0, 2, 'working']],
    [[555, 332], [0, 1, 0, 1, 'working']],
    [[502], [0, 1, 0, 1, 'working']],
    [[555, 502], [0, 0, 0, 0, null]],
  ]
  for (const [ids, expected] of cases) {
    const viewed = new Set(ids)
    assert.deepEqual(indicatorTuple(buildIndicator(twoRunningTrees, viewed)), expected)
    const counts = overviewBucketCounts(
      buildOverviewCards({ conversations: twoRunningTrees, background: new Map(), profiles: [], plugins: [],
        viewedConversationIds: viewed, t: enT }),
    )
    assert.equal(counts.running, 2, 'overview running bucket stays full-scope regardless of viewed sessions')
  }

  assert.deepEqual(
    indicatorTuple(
      buildIndicator(
        [conv({ id: 1, status: 'idle', createdAt: 9000 }),
          conv({ id: 11, parentConversationId: 1, status: 'blocked', createdAt: 9100 })],
        new Set([1]),
      ),
    ),
    [1, 0, 0, 1, 'blocked'],
  )

  const mixed = [
    conv({ id: 1, status: 'error', lastError: 'boom', createdAt: 9000 }),
    conv({ id: 2, status: 'blocked', createdAt: 8900 }),
    conv({ id: 3, status: 'working', createdAt: 8800 }),
    conv({ id: 4, status: 'done', unread: true, createdAt: 8700 }),
    conv({ id: 41, parentConversationId: 4, status: 'idle', createdAt: 8750 }),
    conv({ id: 5, status: 'idle', createdAt: 8600 }),
  ]
  assert.deepEqual(indicatorTuple(buildIndicator(mixed, new Set())), [2, 1, 1, 4, 'failed'])
  assert.deepEqual(indicatorTuple(buildIndicator(mixed, new Set([1, 2, 3, 41]))), [0, 0, 1, 1, 'done'])

  const viewingUnreadRoot = new Set([4])
  assert.deepEqual(indicatorTuple(buildIndicator(mixed, viewingUnreadRoot)), [2, 1, 0, 3, 'failed'])
  const overviewAfterRead = overviewBucketCounts(
    buildOverviewCards({ conversations: mixed, background: new Map(), profiles: [], plugins: [],
      viewedConversationIds: viewingUnreadRoot, t: enT }),
  )
  assert.deepEqual([overviewAfterRead.needs_attention, overviewAfterRead.running, overviewAfterRead.unread_done],
    [2, 1, 0])

  assert.equal(buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 11, status: 'working' })]).tone,
    'blocked')
  assert.equal(buildIndicator([conv({ id: 11, status: 'working' }),
    conv({ id: 12, status: 'done', unread: true })]).tone, 'done')
  assert.equal(buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 11, status: 'working' }),
    conv({ id: 12, status: 'done', unread: true })]).tone, 'blocked')
  assert.deepEqual(buildIndicator([conv({ id: 11, status: 'working' }), conv({ id: 12, status: 'done', unread: true })],
    new Set([11])), {
    needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 1, totalCount: 1, tone: 'done',
  })
  assert.deepEqual(buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 12, status: 'done', unread: true })],
    new Set([10])), {
    needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 1, totalCount: 1, tone: 'done',
  })
  assert.equal(buildIndicator([conv({ id: 12, status: 'done', unread: true })]).tone, 'done')
  assert.equal(buildIndicator([conv({ id: 12, status: 'done', unread: true })], new Set([12])).tone, null)
  assert.equal(buildIndicator([]).tone, null)
})

test('automated helmx top-level trees stay quiet on working/done and only alert on error/blocked', () => {
  const conversations = [
    conv({ id: 1, ownedBy: 'helmx', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 2, ownedBy: 'helmx', status: 'working', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 3, ownedBy: 'helmx', status: 'error', lastError: 'cron failed', createdAt: 7000, updatedAt: 7000 }),
    conv({ id: 4, ownedBy: 'helmx', status: 'blocked', pendingAskCount: 1, createdAt: 6000, updatedAt: 6000 }),
  ]
  const byId = new Map(aggregate(conversations).map((t) => [t.root.id, t]))
  assert.equal(byId.get(1)!.bucket, null)
  assert.equal(byId.get(2)!.bucket, 'running')
  assert.equal(byId.get(3)!.bucket, 'needs_attention')
  assert.equal(byId.get(4)!.bucket, 'needs_attention')

  assert.deepEqual(indicatorTuple(buildIndicator(conversations.slice(0, 2))), [0, 0, 0, 0, null])
  assert.deepEqual(indicatorTuple(buildIndicator(conversations)), [2, 0, 0, 2, 'failed'])
})

test('composeAttentionSummary lists only non-zero buckets in priority order (needs attention, unread completed, running)', () => {
  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 1, unreadDoneCount: 3, totalCount: 6,
    tone: 'failed' }, enT), '2 need attention · 3 unread completed · 1 running')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 0, unreadDoneCount: 3, totalCount: 5,
    tone: 'failed' }, enT), '2 need attention · 3 unread completed')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 0, totalCount: 0,
    tone: null }, enT), '')
})

test('selectRecentConversationsForPalette: attention tiers first (error/blocked > done+unread > working/background), the rest stay updatedAt-descending', () => {
  const conversations = [
    conv({ id: 1, status: 'idle', updatedAt: 9000 }),
    conv({ id: 2, status: 'done', unread: true, updatedAt: 8900 }),
    conv({ id: 3, status: 'working', updatedAt: 8800 }),
    conv({ id: 4, status: 'idle', updatedAt: 8700 }),
    conv({ id: 5, status: 'blocked', updatedAt: 8600 }),
    conv({ id: 6, status: 'error', updatedAt: 8500 }),
    conv({ id: 7, status: 'idle', updatedAt: 8400 }),
  ]
  const background = new Map([[1, { active: true, summary: '1 Running' }]] as const)
  assert.deepEqual(selectRecentConversationsForPalette(conversations, undefined, 10, background).map((c) => c.id),
    [5, 6, 2, 1, 3, 4, 7])
  assert.deepEqual(selectRecentConversationsForPalette(conversations, undefined, 10).map((c) => c.id),
    [5, 6, 2, 3, 1, 4, 7])
  assert.deepEqual(selectRecentConversationsForPalette(conversations, 6, 3, background).map((c) => c.id), [5, 2, 1])

  const doneWithBg = selectRecentConversationsForPalette(
    [conv({ id: 8, status: 'done', unread: true, updatedAt: 9900 }),
      conv({ id: 9, status: 'done', unread: true, updatedAt: 8000 })],
    undefined,
    10,
    new Map([[8, { active: true, summary: '1 Running' }]]),
  )
  assert.deepEqual(doneWithBg.map((c) => c.id), [9, 8])

  const withAutomated = selectRecentConversationsForPalette([
    conv({ id: 10, status: 'idle', updatedAt: 1000 }),
    conv({ id: 11, ownedBy: 'helmx', status: 'done', unread: true, updatedAt: 9999 }),
    conv({ id: 12, ownedBy: 'helmx', status: 'working', updatedAt: 9998 }),
    conv({ id: 13, ownedBy: 'helmx', status: 'error', updatedAt: 9500 }),
    conv({ id: 14, ownedBy: 'helmx', status: 'blocked', pendingAskCount: 1, updatedAt: 9600 }),
  ], undefined, 10)
  assert.deepEqual(withAutomated.map((c) => c.id), [14, 13, 10])
})

const BASE_PROFILES = [
  { id: 'assistant', name: '个人助理' },
  { id: 'coder', name: '编码专员' },
]

const sidebarStore = (overrides: TestStoreOverrides = {}): HelmxExternalStore =>
  makeTestStore({ profiles: BASE_PROFILES, ...overrides })

const renderSidebar = (store: HelmxExternalStore): string =>
  renderToString(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))

const attentionScenarioStore = (): HelmxExternalStore =>
  sidebarStore({
    conversations: [
      conv({ id: 1, title: '出错的重构', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 1, title: '子任务', status: 'error', lastError: 'model_error: boom',
        createdAt: 9100, updatedAt: 9100 }),
      conv({ id: 12, parentConversationId: 1, title: '待审批子任务', status: 'blocked', createdAt: 9150, updatedAt: 9200 }),
      conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', doing: '正在检索文档', createdAt: 8000,
        updatedAt: 8000 }),
      conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })

test('Sidebar omits the topbar overview button and renders the numberless attention StatusLight on the conversations rail icon (other space or collapsed)', () => {
  const expandedConvHtml = renderSidebar(attentionScenarioStore())
  for (const absent of ['sidebar-conv-primary-nav', 'sidebar-overview-open-btn', 'overview-count-badge',
    'rail-space-dot', 'sidebar-attention-group', 'attention-row']) {
    assert.ok(!expandedConvHtml.includes(absent), `expanded conversations space omits ${absent}`)
  }

  const inSettingsStore = attentionScenarioStore()
  inSettingsStore.actions.openSpace('settings')
  const inSettingsHtml = renderSidebar(inSettingsStore)
  assert.ok(inSettingsHtml.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-failed rail-space-dot" ' +
      'data-tone="failed" aria-hidden="true"',
  ))
  assert.ok(inSettingsHtml.includes('aria-label="Conversations space · 1 need attention · 1 running"'))

  const viewingRunningCollapsed = attentionScenarioStore()
  viewingRunningCollapsed.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  viewingRunningCollapsed.actions.setSidebarCollapsed(true)
  const collapsedHtml = renderSidebar(viewingRunningCollapsed)
  assert.ok(collapsedHtml.includes(
    'rail-space-dot rail-space-dot-collapsed-only" data-tone="failed" aria-hidden="true"'))
  assert.ok(collapsedHtml.includes('aria-label="Conversations space · 1 need attention"'))

  const quietSettingsHtml = renderSidebar(
    sidebarStore({
      conversations: [
        conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle' }),
        conv({ id: 51, title: '安静', profileId: 'coder', status: 'done', unread: false }),
      ],
      primaryTarget: { kind: 'profiles' },
    }),
  )
  assert.ok(!quietSettingsHtml.includes('sidebar-overview-open-btn'))
  assert.ok(!quietSettingsHtml.includes('rail-space-dot'))
})

test('interaction: conversations rail icon shows numberless dot outside conversations space and restores open #/overview tab on click', async () => {
  const store = attentionScenarioStore()
  store.actions.openTarget({ kind: 'overview' }, { tabMode: 'pinned' })
  store.actions.openSpace('settings')

  await withStoreElement(store, e(Sidebar), async ({ container }) => {
    assert.ok(container.querySelector('.sidebar-overview-open-btn') === null)
    const convSpaceBtn = container.querySelector<HTMLButtonElement>('.rail-space-btn')
    assert.ok(convSpaceBtn !== null)
    const dot = convSpaceBtn.querySelector<HTMLElement>('.rail-space-dot[data-tone="failed"]')
    assert.ok(dot !== null && dot.classList.contains('helmx-status-light') &&
      dot.getAttribute('aria-hidden') === 'true')
    await actClick(convSpaceBtn)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
    assert.ok(convSpaceBtn.classList.contains('rail-btn-active'))
    assert.ok(convSpaceBtn.querySelector('.rail-space-dot') === null)
  })
})

test('Sidebar mount path: the attention hook discovers workbench badge docs and loads them on demand', async () => {
  const WORKFLOW_PANEL_SPEC: WorkbenchPanelSpec = {
    id: 'tasks',
    label: '工作流与子代理',
    badge: { doc: 'run-badges', byConversationField: 'byConversation' },
  }
  const docUrls: string[] = []
  await withFetchStub(
    async (input) => {
      docUrls.push(String(input))
      return jsonOk({ key: 'stub', value: { byConversation: {} } })
    },
    async () => {
      const store = sidebarStore({
        plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })],
        conversations: [
          conv({ id: 1, title: '主会话', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
          conv({ id: 50, title: '别处', profileId: 'coder' }),
        ],
        primaryTarget: { kind: 'conversation', conversationId: 50 },
        uiContributions: [{ pluginId: 'builtin:workflow', surface: 'workbench.panel', spec: WORKFLOW_PANEL_SPEC }],
      })
      await withStoreElement(store, e(Sidebar), () => {
        assert.deepEqual(docUrls, ['/api/plugins/builtin%3Aworkflow/docs/run-badges'])
      })
    },
  )
})

test('CommandPaletteModal: recent conversation rows render leading icon and trailing status light, ordering attention first', async () => {
  const store = sidebarStore({
    conversations: [
      conv({ id: 1, title: '报错的会话', profileId: 'assistant', status: 'error', lastError: 'model_error: boom',
        createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 8000, updatedAt: 9500 }),
      conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
  await withStoreElement(store, e(OmniboxModal, { onClose: () => {} }), () => {
    const recentRows = [...document.body.querySelectorAll('.helmx-modal .nav-item')].filter((row) =>
      row.textContent?.includes('Recent conversation #'),
    )
    assert.ok(recentRows.length >= 2)
    const [first, second] = recentRows as [Element, Element]
    assert.ok(first.textContent?.includes('Recent conversation #1'))
    assert.ok(second.textContent?.includes('Recent conversation #2'))
    assert.ok(first.querySelector('.nav-item-main .nav-status-slot, .nav-item-main .status-dot') === null)
    assert.ok(first.querySelector('.nav-item-main svg') !== null)
    assert.ok(first.querySelector('.omnibox-row-meta .status-dot-error') !== null)
    assert.ok(second.querySelector('.nav-item-main svg') !== null)
    assert.ok(second.querySelector('.status-dot') === null)
  })
})

const sidebarItemContribution = (overrides: { pluginId?: string; spec?: Record<string,
  unknown> } = {}): PluginUiContribution => ({
  pluginId: overrides.pluginId ?? 'demo-desk',
  surface: 'sidebar.item',
  spec: {
    id: 'app-center',
    label: { en: 'App Center', 'zh-CN': '应用中心' },
    icon: 'check-square',
    target: 'screen:demo-desk/board',
    order: 5,
    quickEntry: true,
    ...overrides.spec,
  },
})

const screenContribution = (overrides: { pluginId?: string; spec?: Record<string,
  unknown> } = {}): PluginUiContribution => ({
  pluginId: overrides.pluginId ?? 'demo-desk',
  surface: 'screen',
  spec: { id: 'board', label: { en: 'App Center', 'zh-CN': '应用中心' }, icon: 'check-square', ...overrides.spec },
})

test('extractRailQuickEntries: only screen-backed quickEntry items pass; missing screens and non-quick items never leak', () => {
  const conversations = [conv({ id: 1 })]
  const items = [
    sidebarItemContribution(),
    sidebarItemContribution({ pluginId: 'other',
      spec: { id: 'plain', label: { en: 'Plain' }, target: 'screen:other/view', quickEntry: false } }),
    sidebarItemContribution({ spec: { id: 'no-target', label: { en: 'No Target' }, quickEntry: false } }),
    sidebarItemContribution({ spec: { id: 'conv-target', label: { en: 'Conv' }, target: 'conversation:1',
      quickEntry: false } }),
    sidebarItemContribution({ spec: { id: 'ghost-screen', label: { en: 'Ghost' }, target: 'screen:demo-desk/ghost',
      quickEntry: false } }),
  ]
  const screens = [screenContribution(),
    screenContribution({ pluginId: 'other', spec: { id: 'view', label: { en: 'Other View' } } })]
  const qItems = items.map((i) => ({ pluginId: i.pluginId, spec: i.spec as SidebarItemSpec }))
  const qScreens = screens.map((i) => ({ pluginId: i.pluginId, spec: i.spec as ScreenSpec }))
  const entries = extractRailQuickEntries(qItems, qScreens, conversations, 'en')
  assert.equal(entries.length, 1)
  assert.equal(entries[0]!.label, 'App Center')
  assert.equal(entries[0]!.icon, 'check-square')
  assert.equal(entries[0]!.order, 5)
  assert.equal(entries[0]!.target.kind, 'screen')
  assert.equal(extractRailQuickEntries(qItems, qScreens, conversations, 'zh-CN')[0]!.label, '应用中心')
})

test('Sidebar renders rail quick entries and disables with the plugin contributions (store.live SSE path)', async () => {
  const store = sidebarStore({
    plugins: [makePlugin({ id: 'demo-desk', name: 'Apps', version: '0.0.0' })],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
    uiContributions: [sidebarItemContribution(), screenContribution()],
  })
  await withStoreElement(store, e(Sidebar), async ({ container }) => {
    const quickBtn = container.querySelector<HTMLButtonElement>('.rail-quick-btn')
    assert.ok(quickBtn !== null && quickBtn.getAttribute('aria-label') === 'App Center')
    await actClick(quickBtn)
    const primary = store.getPrimaryTarget()
    assert.ok(primary.kind === 'screen' && primary.pluginId === 'demo-desk' && primary.screenId === 'board')

    await act(async () => {
      store.updateLive((state) => ({ ...state, uiContributions: [] }))
    })
    assert.equal(container.querySelectorAll('.rail-quick-btn').length, 0)
  })
})

function stubMobileMatchMedia(): () => void {
  const original = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: query.includes('680'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  return () => {
    window.matchMedia = original
  }
}

test('conversations rail StatusLight mounts in non-conversations spaces (mobile drawer included) and stays absent when expanded in conversations space', () => {
  for (const mobile of [true, false]) {
    const restore = mobile ? stubMobileMatchMedia() : undefined
    try {
      const viewsHtml = renderSidebar(
        sidebarStore({
          conversations: [
            conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 }),
            conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle' }),
          ],
          primaryTarget: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' },
        }),
      )
      assert.ok(!viewsHtml.includes('sidebar-overview-open-btn'))
      assert.ok(viewsHtml.includes('helmx-status-light-working rail-space-dot" data-tone="working" aria-hidden="true"'))
    } finally {
      restore?.()
    }
  }
  const restoreMobile = stubMobileMatchMedia()
  try {
    const html = renderSidebar(
      sidebarStore({
        conversations: [conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000,
          updatedAt: 8000 })],
        primaryTarget: { kind: 'conversation', conversationId: 2 },
      }),
    )
    assert.ok(!html.includes('sidebar-overview-open-btn'))
    assert.ok(!html.includes('rail-space-dot'))
  } finally {
    restoreMobile()
  }
})

test('CommandPaletteModal: all plugin views are searchable rows and open via the standard routing', async () => {
  await withFetchStub(
    async () => jsonOk({ query: 'board', messages: [], pluginItems: [] }),
    async () => {
      const store = sidebarStore({
        plugins: [makePlugin({ id: 'demo-desk', name: { en: 'Apps', 'zh-CN': '应用' }, version: '0.0.0' })],
        conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
        primaryTarget: { kind: 'conversation', conversationId: 50 },
        uiContributions: [sidebarItemContribution(), screenContribution()],
      })
      await withStoreElement(store, e(OmniboxModal, { onClose: () => {} }), async () => {
        const findAppCenter = () =>
          [...document.body.querySelectorAll(
            '.helmx-modal .nav-item')].find((r) => r.textContent?.includes('App Center'))
        const row0 = findAppCenter()
        assert.ok(row0 !== undefined && row0.textContent?.includes('Apps'))

        const input = document.body.querySelector<HTMLInputElement>('.helmx-modal .search-box input')
        assert.ok(input !== null)
        await act(async () => {
          input.value = 'board'
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await flushMacrotask()
        const viewRow = findAppCenter() as HTMLElement | undefined
        assert.ok(viewRow !== undefined)
        await actClick(viewRow)
        const primary = store.getPrimaryTarget()
        assert.ok(primary.kind === 'screen' && primary.screenId === 'board')
      })
    },
  )
})

const TASK_BADGE_SPEC: SidebarItemBadgeSpec = {
  doc: 'app-center',
  countField: 'attentionCount',
  toneField: 'badgeTone',
  dotField: 'hasRunning',
  summaryField: 'badgeSummary',
}

const viewItem = (overrides: Partial<SidebarViewItem> = {}): SidebarViewItem => ({
  key: 'demo-desk/app-center',
  pluginId: 'demo-desk',
  label: 'App Center',
  icon: 'check-square',
  order: 5,
  target: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' },
  badge: TASK_BADGE_SPEC,
  ...overrides,
})

test('resolveSidebarItemBadge: count badge, tone fallback, quiet dot, LocalizedText summary, zero-noise null', () => {
  assert.deepEqual(
    resolveSidebarItemBadge(TASK_BADGE_SPEC,
      { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review' }, 'en'),
    { count: 3, tone: 'error', dot: false, summary: '2 awaiting review' },
  )
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 2.9, badgeTone: 'bogus' }, 'en'), {
    count: 2, tone: 'warn', dot: false, summary: '',
  })
  assert.deepEqual(
    resolveSidebarItemBadge(TASK_BADGE_SPEC,
      { attentionCount: 1, badgeSummary: { en: '1 needs you', 'zh-CN': '1 待处理' } }, 'zh-CN'),
    { count: 1, tone: 'warn', dot: false, summary: '1 待处理' },
  )
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 0, hasRunning: true }, 'en'), {
    count: 0, tone: 'accent', dot: true, summary: '',
  })
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 0, hasRunning: true, badgeTone: 'ok' },
    'en'), {
    count: 0, tone: 'ok', dot: true, summary: '',
  })
  for (const docValue of [undefined, null, {}, [], 5, 'text', { attentionCount: 0 }, { attentionCount: -1 },
    { attentionCount: Number.NaN }, { hasRunning: false }, { attentionCount: '3' }]) {
    assert.equal(resolveSidebarItemBadge(TASK_BADGE_SPEC, docValue, 'en'), null)
  }
  assert.equal(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 0, d: true }, 'en'), null)
  assert.deepEqual(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 4 }, 'en'),
    { count: 4, tone: 'warn', dot: false, summary: '' })
  assert.equal(sidebarBadgeCountLabel(99), '99')
  assert.equal(sidebarBadgeCountLabel(100), '99+')
  assert.equal(sidebarBadgeCountLabel(1000), '99+')
  assert.equal(composeSidebarBadgeLabel('App Center', { count: 2, tone: 'warn', dot: false, summary: '2 to review' }),
    'App Center · 2 to review')
  assert.equal(composeSidebarBadgeLabel('App Center', null), 'App Center')
  assert.equal(composeSidebarBadgeLabel('App Center', { count: 0, tone: 'accent', dot: true, summary: '' }),
    'App Center')
})

test('collectSidebarBadgeDocs: dedupes plugin/doc refs and skips badge-less items', () => {
  const refs = collectSidebarBadgeDocs([
    viewItem(),
    viewItem({ key: 'demo-desk/app-center-2' }),
    viewItem({ key: 'other/view', pluginId: 'other' }),
    viewItem({ key: 'plain/view', badge: undefined }),
  ])
  assert.deepEqual(refs.map((r) => `${r.pluginId}/${r.doc}`), ['demo-desk/app-center', 'other/app-center'])
})

function badgeScenarioStore(overrides: { doc?: Record<string, unknown>; specBadge?: Record<string,
  unknown> | null } = {}): HelmxExternalStore {
  const spec: Record<string, unknown> = overrides.specBadge === null ? {
    } : { badge: overrides.specBadge ?? TASK_BADGE_SPEC }
  return sidebarStore({
    plugins: [makePlugin({ id: 'demo-desk', name: 'Apps', version: '0.0.0' })],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
    primaryTarget: { kind: 'screen', pluginId: 'demo-desk', screenId: 'tasks' },
    uiContributions: [
      sidebarItemContribution({ spec }),
      screenContribution(),
      sidebarItemContribution({
        spec: { ...spec, id: 'tasks-view', label: { en: 'Tasks View', 'zh-CN': '任务视图' },
          target: 'screen:demo-desk/tasks', quickEntry: false, order: 10 },
      }),
      screenContribution({ spec: { id: 'tasks', label: { en: 'Tasks View', 'zh-CN': '任务视图' } } }),
    ],
    pluginDocs: overrides.doc !== undefined ? { 'demo-desk/app-center': overrides.doc } : {},
  })
}

test('Sidebar renders sidebar.item badge as a pure StatusLight dot on the rail quick entry and compact badge on the views row', () => {
  const html = renderSidebar(
    badgeScenarioStore({ doc: { attentionCount: 3, badgeTone: 'error',
      badgeSummary: '2 awaiting review · 1 needs attention' } }),
  )
  const quickBtn = html.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(quickBtn.includes('aria-label="App Center · 2 awaiting review · 1 needs attention"'))
  assert.ok(quickBtn.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-failed rail-quick-dot" ' +
      'data-tone="failed" aria-hidden="true"',
  ))
  assert.ok(!html.includes('rail-quick-badge') && !quickBtn.includes('>3<'))

  const doneHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 1, badgeTone: 'ok' } }))
  const doneQuickBtn = doneHtml.match(
    /<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(doneQuickBtn.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-done rail-quick-dot" ' +
      'data-tone="done" aria-hidden="true"',
  ))
  assert.ok(!doneQuickBtn.includes('>1<'))

  const [unpinnedSectionHtml = '', pinnedSectionHtml = ''] = html.split('data-testid="sidebar-pinned-views-section"')
  assert.equal(
    unpinnedSectionHtml.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="App Center[^"]*"[^>]*>/), null)
  assert.ok(pinnedSectionHtml.includes('title="App Center'))
  const viewBtn = html.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="Tasks View[^"]*"[^>]*>/)?.[0] ?? ''
  assert.ok(viewBtn.includes('aria-label="Tasks View · 2 awaiting review · 1 needs attention"'))
  assert.ok(html.includes('badge badge-err tabular-nums sidebar-view-badge'))
})

test('Sidebar renders the quiet StatusLight dot when the count is zero and hasRunning is true; zero noise when the badge is silent', () => {
  const dotHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 0, hasRunning: true,
    badgeTone: 'accent' } }))
  assert.ok(dotHtml.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-working rail-quick-dot" ' +
      'data-tone="working" aria-hidden="true"',
  ))
  assert.ok(dotHtml.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-working sidebar-view-badge-dot" ' +
      'data-tone="working" aria-hidden="true"',
  ))
  assert.ok(!dotHtml.includes('rail-quick-badge'))

  const silentHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 0, hasRunning: false } }))
  assert.ok(!silentHtml.includes('rail-quick-dot') && !silentHtml.includes('sidebar-view-badge') &&
    !silentHtml.includes('rail-quick-badge'))
  assert.ok(!renderSidebar(badgeScenarioStore({ specBadge: null })).includes('sidebar-view-badge'))
})

test('Sidebar surfaces ScreenSpec.activity status on rail quickEntry and views row even when sidebar.item badge is silent or lower priority', async () => {
  const workflowUi: PluginUiContribution[] = [
    sidebarItemContribution({
      pluginId: 'builtin:workflow',
      spec: {
        id: 'workflow-library',
        label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
        icon: 'workflow',
        target: 'screen:builtin:workflow/library',
        order: 21,
        quickEntry: true,
        badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' },
      },
    }),
    screenContribution({
      pluginId: 'builtin:workflow',
      spec: {
        id: 'library',
        label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
        activity: {
          doc: 'runs-signal',
          itemsField: 'activityItems',
          itemParam: 'run',
          defaultParams: { tab: 'runs' },
          quietNotify: false,
        },
      },
    }),
    // Screen with ScreenSpec.activity only (no sidebar.item badge)
    sidebarItemContribution({
      pluginId: 'ext:watcher',
      spec: {
        id: 'watcher-view',
        label: { en: 'Watcher', 'zh-CN': '监控' },
        icon: 'activity',
        target: 'screen:ext:watcher/main',
        order: 22,
        quickEntry: false,
      },
    }),
    screenContribution({
      pluginId: 'ext:watcher',
      spec: {
        id: 'main',
        label: { en: 'Watcher', 'zh-CN': '监控' },
        activity: {
          doc: 'live-items',
          itemsField: 'items',
        },
      },
    }),
  ]

  // 1) Completed standalone workflow run: badge count is 0 & tone is neutral, activityItems has done
  const doneHtml = renderSidebar(
    sidebarStore({
      plugins: [
        makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' }),
        makePlugin({ id: 'ext:watcher', name: 'Watcher', version: '0.0.0' }),
      ],
      conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
      primaryTarget: { kind: 'screen', pluginId: 'ext:watcher', screenId: 'main' },
      uiContributions: workflowUi,
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          standaloneRunningCount: 0,
          tone: 'neutral',
          activityItems: [
            { id: 'run-1', title: 'Deploy', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } },
          ],
        },
        'ext:watcher/live-items': {
          items: [
            { id: 'w-1', title: 'Build', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '失败' } },
          ],
        },
      },
    }),
  )
  const quickBtn = doneHtml.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(quickBtn.includes('aria-label="Workflow Library · Completed"'))
  assert.ok(
    quickBtn.includes(
      'class="helmx-status-light helmx-status-light-sm helmx-status-light-done rail-quick-dot" ' +
        'data-tone="done" aria-hidden="true"',
    ),
  )
  // Pinned views section row for Workflow Library and unpinned Watcher row both get their activity dots
  assert.ok(
    doneHtml.includes(
      'class="helmx-status-light helmx-status-light-sm helmx-status-light-done sidebar-view-badge-dot" ' +
        'data-tone="done" aria-hidden="true"',
    ),
  )
  assert.ok(
    doneHtml.includes(
      'class="helmx-status-light helmx-status-light-sm helmx-status-light-failed sidebar-view-badge-dot" ' +
        'data-tone="failed" aria-hidden="true"',
    ),
  )

  // 2) Running badge (working) + higher-priority unread failed activity item escalates tone to failed
  const escalatedHtml = renderSidebar(
    sidebarStore({
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })],
      conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
      primaryTarget: { kind: 'conversation', conversationId: 50 },
      uiContributions: workflowUi.slice(0, 2),
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          standaloneRunningCount: 1,
          tone: 'accent',
          activityItems: [
            { id: 'run-1', title: 'Running', statusTone: 'working' },
            { id: 'run-2', title: 'Broken', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '执行失败' } },
          ],
        },
      },
    }),
  )
  const escalatedQuickBtn =
    escalatedHtml.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(escalatedQuickBtn.includes('data-tone="failed"'))

  // 3) useSidebarBadges discovers and loads ScreenSpec.activity docs even without sidebar.item.badge
  const docUrls: string[] = []
  await withFetchStub(
    async (input) => {
      docUrls.push(String(input))
      return jsonOk({
        key: 'live-items',
        value: { items: [{ id: 'w-1', title: 'Done', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] },
      })
    },
    async () => {
      const store = sidebarStore({
        plugins: [makePlugin({ id: 'ext:watcher', name: 'Watcher', version: '0.0.0' })],
        conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
        primaryTarget: { kind: 'screen', pluginId: 'ext:watcher', screenId: 'main' },
        uiContributions: workflowUi.slice(2),
        pluginDocs: {},
      })
      await withStoreElement(store, e(Sidebar), async ({ container }) => {
        assert.deepEqual(docUrls, ['/api/plugins/ext%3Awatcher/docs/live-items'])
        assert.ok(container.querySelector('.sidebar-view-badge-dot[data-tone="done"]') !== null)
      })
    },
  )
})

test('useSidebarBadges discovers and loads the badge doc itself; plugin disable zeroes the residue', async () => {
  const docUrls: string[] = []
  await withFetchStub(
    async (input) => {
      docUrls.push(String(input))
      return jsonOk({ key: 'stub', value: { attentionCount: 2, badgeTone: 'warn' } })
    },
    async () => {
      const store = badgeScenarioStore({ doc: undefined })
      await withStoreElement(store, e(Sidebar), async ({ container }) => {
        assert.deepEqual(docUrls, ['/api/plugins/demo-desk/docs/app-center'])
        assert.ok(container.querySelector('.rail-quick-dot[data-tone="blocked"]') !== null)
        assert.ok(container.querySelector('.rail-quick-badge') === null)
        assert.ok(container.querySelector('.sidebar-view-badge') !== null)

        await act(async () => {
          store.updateLive((state) => ({ ...state, uiContributions: [] }))
        })
        assert.equal(container.querySelectorAll('.rail-quick-dot').length, 0)
        assert.equal(container.querySelectorAll('.sidebar-view-badge').length, 0)
      })
    },
  )
})

test('buildAttentionModel: a tree whose only unviewed activity is background in flight lights the hollow background ring; a working member keeps working', () => {
  const background: ConversationBackgroundIndex = new Map([[1, { active: true, summary: '2 Running' }]])
  assert.deepEqual(buildIndicator([conv({ id: 1, status: 'idle' })], new Set(), background), {
    needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0, totalCount: 1, tone: 'background',
  })
  assert.equal(
    buildIndicator([conv({ id: 1, status: 'done', unread: false })], new Set(),
      new Map([[1, { active: true, summary: 'Compacting context' }]])).tone,
    'background',
  )
  const idleBackground: ConversationBackgroundIndex = new Map([[2, { active: true, summary: '1 Running' }]])
  assert.deepEqual(
    buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'idle' })], new Set([1]), idleBackground),
    { needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0, totalCount: 1, tone: 'background' },
  )
  const mixed = buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'idle' })], new Set(),
    idleBackground)
  assert.equal(mixed.tone, 'working')
  assert.equal(mixed.runningCount, 2)
})

test('unified priority: STATUS_LIGHT_PRIORITY drives both background tab lights and the global attention tone (failed > blocked > done > working > background)', () => {
  assert.ok(STATUS_LIGHT_PRIORITY.done > STATUS_LIGHT_PRIORITY.working)
  assert.ok(STATUS_LIGHT_PRIORITY.working > STATUS_LIGHT_PRIORITY.background)
  assert.ok(STATUS_LIGHT_PRIORITY.failed > STATUS_LIGHT_PRIORITY.blocked &&
    STATUS_LIGHT_PRIORITY.blocked > STATUS_LIGHT_PRIORITY.done)
  assert.equal(STATUS_LIGHT_PRIORITY.aborted, 0)
  assert.equal(STATUS_LIGHT_PRIORITY.pending, 0)
  assert.equal(STATUS_LIGHT_PRIORITY.idle, 0)

  const tab = (key: string, statusTone: StatusLightTone): TabStripItem => ({ key, label: key, statusTone })
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'working'), tab('b', 'done')], 'active')?.statusTone, 'done')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'background'), tab('b', 'working')], 'active')?.statusTone,
    'working')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'working'), tab('b', 'blocked'), tab('c', 'done')],
    'active')?.statusTone, 'blocked')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'failed'), tab('b', 'blocked')], 'active')?.statusTone,
    'failed')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'done'), tab('b', 'failed')], 'b')?.statusTone, 'done')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'idle'), tab('b', 'pending')], 'active'), null)

  assert.equal(buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'done', unread: true })]).tone,
    'done')
  assert.equal(buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'blocked' }),
    conv({ id: 3, status: 'error' })]).tone, 'failed')
})

test('buildMobileNavAttention: merges conversations + itemStatus (member-level out-of-view exclusion) + single-page badge without polluting conversation space', () => {
  const calmConv: GlobalAttentionIndicator = { needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 0,
    totalCount: 0, tone: null }
  const workingConv: GlobalAttentionIndicator = { needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0,
    totalCount: 1, tone: 'working' }
  const runnerScreen = {
    pluginId: 'ext:runner',
    spec: {
      id: 'workspace',
      label: { en: 'Terminals', 'zh-CN': '终端' },
      workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'],
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' } },
    } satisfies ScreenSpec,
  }
  const monitorScreen = {
    pluginId: 'ext:monitor',
    spec: { id: 'dashboard', label: { en: 'Monitor', 'zh-CN': '监控' } } satisfies ScreenSpec,
  }
  const entries = [
    {
      pluginId: 'ext:runner',
      label: 'Terminals',
      target: { kind: 'screen' as const, pluginId: 'ext:runner', screenId: 'workspace' },
      badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' },
    },
    {
      pluginId: 'ext:monitor',
      label: 'Monitor',
      target: { kind: 'screen' as const, pluginId: 'ext:monitor', screenId: 'dashboard' },
      badge: { doc: 'alerts', countField: 'count', toneField: 'tone', dotField: 'active', summaryField: 'summary' },
    },
  ]
  const screens = [runnerScreen, monitorScreen]
  const mobile = (
    pluginDocs: Record<string, unknown>,
    opts: { conv?: GlobalAttentionIndicator; viewed?: Parameters<typeof buildMobileNavAttention>[
      0]['viewedScreenTargets'] } = {},
  ) =>
    buildMobileNavAttention({
      conversationIndicator: opts.conv ?? calmConv,
      entries,
      screens,
      pluginDocs,
      viewedScreenTargets: opts.viewed ?? [],
      locale: 'en',
      t: enT,
    })

  assert.deepEqual(collectMobileNavAttentionDocs(entries, screens).map((r) => `${r.pluginId}/${r.doc}`),
    ['ext:runner/summary', 'ext:monitor/alerts'])

  assert.deepEqual(
    mobile({
      'ext:runner/summary': {
        terminals: [
          { id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          { id: 't2', statusTone: 'idle', statusLabel: { en: 'Offline', 'zh-CN': '离线' } },
        ],
      },
    }),
    { tone: 'working', summary: 'Terminals · Working' },
  )
  assert.deepEqual(
    mobile(
      { 'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'working',
        statusLabel: { en: 'Working', 'zh-CN': '工作中' } }] } },
      { viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }] },
    ),
    { tone: null, summary: '' },
  )
  assert.deepEqual(
    mobile(
      {
        'ext:runner/summary': {
          terminals: [
            { id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
            { id: 't2', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
          ],
        },
      },
      { viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }] },
    ),
    { tone: 'blocked', summary: 'Terminals · Needs Attention' },
  )
  const overviewViewed = mobile(
    { 'ext:runner/summary': { terminals: [{ id: 't2', statusTone: 'failed',
      statusLabel: { en: 'Error', 'zh-CN': '错误' } }] } },
    { conv: workingConv, viewed: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' }] },
  )
  assert.equal(overviewViewed.tone, 'working')
  assert.ok(!overviewViewed.summary.includes('Terminals'))

  const mergedPriority = mobile(
    {
      'ext:runner/summary': { terminals: [{ id: 't1', statusTone: 'done',
        statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] },
      'ext:monitor/alerts': { count: 1, tone: 'error', summary: '1 alert' },
    },
    { conv: workingConv },
  )
  assert.equal(mergedPriority.tone, 'failed')
  assert.ok(mergedPriority.summary.includes('Terminals · Done') && mergedPriority.summary.includes('Monitor · 1 alert'))

  assert.deepEqual(
    mobile(
      { 'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' } },
      { viewed: [{ kind: 'screen', pluginId: 'ext:monitor', screenId: 'dashboard' }] },
    ),
    { tone: null, summary: '' },
  )
})

test('useMobileNavAttention loads itemStatus doc on demand without Sidebar mounted and keeps Activity Rail conversations icon unpolluted', async () => {
  const docUrls: string[] = []
  await withFetchStub(
    async (input) => {
      docUrls.push(String(input))
      return jsonOk({
        key: 'ext:runner/summary',
        value: {
          attentionCount: 1,
          attentionTone: 'warn',
          hasWorking: false,
          terminals: [{ id: 't1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }],
        },
      })
    },
    async () => {
      const store = sidebarStore({
        plugins: [makePlugin({ id: 'ext:runner', name: 'Runner', version: '0.0.0' })],
        conversations: [conv({ id: 1, title: 'Calm Chat', status: 'idle' })],
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        uiContributions: [
          {
            pluginId: 'ext:runner',
            surface: 'sidebar.item',
            spec: {
              id: 'runner',
              label: { en: 'Terminals', 'zh-CN': '终端' },
              icon: 'terminal',
              target: 'screen:ext:runner/workspace',
              quickEntry: true,
              badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone',
                dotField: 'hasWorking' },
            },
          },
          {
            pluginId: 'ext:runner',
            surface: 'screen',
            spec: {
              id: 'workspace',
              label: { en: 'Terminals', 'zh-CN': '终端' },
              icon: 'terminal',
              workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'],
                itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' } },
            },
          },
        ],
        pluginDocs: {},
      })
      let latest: MobileNavAttentionIndicator = { tone: null, summary: '' }
      const Probe = () => {
        latest = useMobileNavAttention()
        return e('div', { 'data-tone': latest.tone ?? '' }, latest.summary)
      }
      try {
        await withStoreElement(store, e(Probe), async () => {
          assert.deepEqual(docUrls, ['/api/plugins/ext%3Arunner/docs/summary'])
          assert.deepEqual(latest, { tone: 'blocked', summary: 'Terminals · Needs Attention' })
          assert.ok(!renderSidebar(store).includes('rail-space-dot'))

          await act(async () => {
            store.updateLive((s) => ({ ...s, uiContributions: [], pluginDocs: {} }))
          })
          assert.deepEqual(latest, { tone: null, summary: '' })
        })
      } finally {
        store.dispose()
      }
    },
  )
})

function workflowViewsScenarioStore(overrides: {
  primaryTarget?: TestStoreOverrides['primaryTarget']
  doc?: Record<string, unknown>
  sidebarCollapsed?: boolean
} = {}): HelmxExternalStore {
  const store = sidebarStore({
    plugins: [
      makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' }),
      makePlugin({ id: 'builtin:triggers', name: 'Triggers', version: '0.0.0' }),
    ],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle' })],
    primaryTarget: overrides.primaryTarget ?? { kind: 'conversation', conversationId: 50 },
    uiContributions: [
      {
        pluginId: 'builtin:workflow',
        surface: 'sidebar.item',
        spec: {
          id: 'workflow-library',
          label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
          icon: 'workflow',
          target: 'screen:builtin:workflow/library',
          order: 16,
          badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' },
        },
      },
      { pluginId: 'builtin:workflow', surface: 'screen',
        spec: { id: 'library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, icon: 'workflow' } },
      { pluginId: 'builtin:triggers', surface: 'sidebar.item',
        spec: { id: 'triggers-manager', label: { en: 'Triggers', 'zh-CN': '定时任务' }, icon: 'clock',
          target: 'screen:builtin:triggers/manager', order: 15 } },
      { pluginId: 'builtin:triggers', surface: 'screen',
        spec: { id: 'manager', label: { en: 'Triggers', 'zh-CN': '定时任务' }, icon: 'clock' } },
    ],
    pluginDocs: overrides.doc !== undefined ? { 'builtin:workflow/runs-signal': overrides.doc } : {},
  })
  if (overrides.sidebarCollapsed) store.actions.setSidebarCollapsed(true)
  return store
}

const extractRailSpaceButtons = (html: string): string[] =>
  html.match(/<button[^>]*class="rail-btn rail-space-btn[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? []

test('buildScreenEntriesAttention aggregates views-space badges by priority and respects out-of-view exclusion', () => {
  const workflowEntry = {
    pluginId: 'builtin:workflow',
    label: 'Workflow Library',
    target: { kind: 'screen' as const, pluginId: 'builtin:workflow', screenId: 'library' },
    badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' },
  }
  const monitorEntry = {
    pluginId: 'ext:monitor',
    label: 'Monitor',
    target: { kind: 'screen' as const, pluginId: 'ext:monitor', screenId: 'dashboard' },
    badge: { doc: 'alerts', countField: 'count', toneField: 'tone', summaryField: 'summary' },
  }
  const screens = [
    { pluginId: 'builtin:workflow', spec: { id: 'library', label: 'Workflow Library' } satisfies ScreenSpec },
    { pluginId: 'ext:monitor', spec: { id: 'dashboard', label: 'Monitor' } satisfies ScreenSpec },
  ]
  const evalEntries = (
    entries: Array<typeof workflowEntry | typeof monitorEntry>,
    pluginDocs: Record<string, unknown>,
    viewedScreenTargets: Parameters<typeof buildScreenEntriesAttention>[0]['viewedScreenTargets'] = [],
  ) => buildScreenEntriesAttention({ entries, screens, pluginDocs, viewedScreenTargets, locale: 'en' })

  assert.deepEqual(evalEntries([workflowEntry],
    { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' } }), { tone: 'working',
      summary: 'Workflow Library' })
  assert.deepEqual(evalEntries([workflowEntry],
    { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'warn' } }), { tone: 'blocked',
      summary: 'Workflow Library' })
  assert.deepEqual(evalEntries([workflowEntry],
    { 'builtin:workflow/runs-signal': { standaloneRunningCount: 0, tone: 'neutral' } }), { tone: null, summary: '' })
  assert.deepEqual(
    evalEntries([workflowEntry, monitorEntry], {
      'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' },
      'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' },
    }),
    { tone: 'failed', summary: 'Workflow Library · Monitor · 2 alerts' },
  )
  assert.deepEqual(
    evalEntries(
      [workflowEntry, monitorEntry],
      {
        'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' },
        'ext:monitor/alerts': { count: 1, tone: 'warn', summary: '1 warning' },
      },
      [{ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }],
    ),
    { tone: 'blocked', summary: 'Monitor · 1 warning' },
  )
})

test('Sidebar renders the views space rail StatusLight when a views-space screen (e.g. workflow) is running outside the views space or collapsed', () => {
  const [convBtn, viewsBtn, settingsBtn] = extractRailSpaceButtons(
    renderSidebar(workflowViewsScenarioStore({ doc: { standaloneRunningCount: 1, tone: 'accent' } })),
  )
  assert.ok(convBtn !== undefined && !convBtn.includes('rail-space-dot'))
  assert.ok(settingsBtn !== undefined && !settingsBtn.includes('rail-space-dot'))
  assert.ok(viewsBtn?.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-working rail-space-dot" ' +
      'data-tone="working" aria-hidden="true"',
  ))
  assert.ok(viewsBtn?.includes('aria-label="Views space · Workflow Library"'))

  const [, blockedViewsBtn] = extractRailSpaceButtons(
    renderSidebar(workflowViewsScenarioStore({ doc: { standaloneRunningCount: 1, tone: 'warn' } })),
  )
  assert.ok(blockedViewsBtn?.includes(
    'class="helmx-status-light helmx-status-light-sm helmx-status-light-blocked rail-space-dot" ' +
      'data-tone="blocked" aria-hidden="true"',
  ))

  const [, expandedViewsBtn] = extractRailSpaceButtons(
    renderSidebar(workflowViewsScenarioStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers',
      screenId: 'manager' }, doc: { standaloneRunningCount: 1, tone: 'accent' } })),
  )
  assert.ok(expandedViewsBtn !== undefined && !expandedViewsBtn.includes('rail-space-dot'))

  const [, collapsedViewsBtn] = extractRailSpaceButtons(
    renderSidebar(workflowViewsScenarioStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers',
      screenId: 'manager' }, doc: { standaloneRunningCount: 1, tone: 'accent' }, sidebarCollapsed: true })),
  )
  assert.ok(collapsedViewsBtn?.includes(
    'rail-space-dot rail-space-dot-collapsed-only" data-tone="working" aria-hidden="true"'))

  const [, selfViewsBtn] = extractRailSpaceButtons(
    renderSidebar(workflowViewsScenarioStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:workflow',
      screenId: 'library' }, doc: { standaloneRunningCount: 1, tone: 'accent' }, sidebarCollapsed: true })),
  )
  assert.ok(selfViewsBtn !== undefined && !selfViewsBtn.includes('rail-space-dot'))

  assert.ok(!renderSidebar(workflowViewsScenarioStore({ doc: { standaloneRunningCount: 0,
    tone: 'neutral' } })).includes('rail-space-dot'))
})

test('Sidebar loads views-space badge docs on demand even outside views space, handles split collapse & plugin sidebar claim, and clears on plugin disable', async () => {
  const docUrls: string[] = []
  await withFetchStub(
    async (input) => {
      docUrls.push(String(input))
      return jsonOk({
        key: 'builtin:workflow/runs-signal',
        value: { rev: 1, runningCount: 1, standaloneRunningCount: 1, tone: 'accent', updatedAt: 1000 },
      })
    },
    async () => {
      const store = workflowViewsScenarioStore({ primaryTarget: { kind: 'conversation', conversationId: 50 },
        doc: undefined })
      function ClaimPluginSidebar({ active }: { active: boolean }) {
        const setClaim = useScreenSidebarSlot()?.setClaim
        React.useEffect(() => {
          setClaim?.(active ? { pluginId: 'builtin:triggers', title: 'Triggers Sidebar' } : null)
          return () => setClaim?.(null)
        }, [active, setClaim])
        return null
      }
      const makeHarness = (claimActive: boolean) =>
        e(
          HelmxExternalStoreContext.Provider,
          { value: store },
          e(ScreenSidebarSlotProvider, null, e(ClaimPluginSidebar, { active: claimActive }), e(Sidebar)),
        )

      try {
        await withMountedRoot(makeHarness(false), async ({ container, rerender }) => {
          assert.deepEqual(docUrls, ['/api/plugins/builtin%3Aworkflow/docs/runs-signal'])
          const getViewsBtn = () => container.querySelectorAll<HTMLButtonElement>('.rail-space-btn')[1] ?? null
          assert.ok(getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)

          await act(async () => {
            store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' },
              { split: true })
          })
          assert.ok(getViewsBtn()?.querySelector('.rail-space-dot') === null)

          await act(async () => {
            store.actions.collapseRightStage()
          })
          assert.ok(getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)

          await act(async () => {
            store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' })
          })
          await rerender(makeHarness(true))
          assert.ok(getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null)

          await act(async () => {
            store.updateLive((s) => ({
              ...s,
              uiContributions: s.uiContributions.filter((c) => c.pluginId !== 'builtin:workflow'),
              pluginDocs: {},
            }))
          })
          assert.ok(getViewsBtn()?.querySelector('.rail-space-dot') === null)
        })
      } finally {
        store.dispose()
      }
    },
  )
})
