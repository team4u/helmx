/**
 * 全局并发态势（attention）测试：
 * - 纯函数契约：aggregateAttentionTrees（根树聚合、三桶归属、unread_done 乐观
 *   已读、代表位与直达目标、暴露边界——已归档根树/停用插件托管 Profile 不进态势、
 *   sidebarSection 接管的会话仍纳入）、buildAttentionModel（成员级视野外排除、
 *   灯色复用 @helmx/ui StatusLightTone，跨树按 STATUS_LIGHT_PRIORITY：
 *   需处理 failed > blocked > 有新结果 done > 运行中 working > background）、
 *   与 resolveBackgroundTabsStatusLight 共用同一张优先级表；
 *   collectViewedConversationIds、composeHonestTreeSummary / composeAttentionSummary；
 * - 命令面板态势优先排序：selectRecentConversationsForPalette 可选 background
 *   索引（需处理 > 未读完成 > 运行中 > 其余按 updatedAt 倒序）；
 * - Sidebar 渲染与交互：顶栏无常驻会话总览按钮，Activity Rail 对话空间图标在跨空间浏览或桌面折叠时
 *   展示无数字状态灯（@helmx/ui StatusLight .rail-space-dot，自带 data-tone），aria-label/Tooltip 明细按视野外口径
 *   排除当前正在查看的会话、全安静时零圆点、空间切换可恢复 #/overview 记忆；
 * - 挂载路径：useGlobalAttention 自洽发现并按需加载 workbench badge doc
 *   （移动端合着抽屉也不漏后台任务）；
 * - 命令面板渲染：会话行（最近 + 匹配）行首灯槽对齐展示 ConversationStatusDot。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConversationSummary, PluginUiContribution, ScreenSpec, SidebarItemBadgeSpec, SidebarItemSpec, WorkbenchPanelSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone, type TabStripItem } from '@helmx/ui'
import { resolveBackgroundTabsStatusLight } from '../src/shell/workspace-tabs-model.js'

const enT = createWebTranslator('en')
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
import { makeTestStore, HelmxExternalStoreContext, type TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

function conv(partial: Partial<ConversationSummary> & { id: number }): ConversationSummary {
  return {
    title: `会话 ${partial.id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'zhipu/glm-4.6',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  }
}

/** 无翻译器调用（英文桥接）时的根树聚合捷径。 */
function aggregate(
  conversations: ConversationSummary[],
  background: ConversationBackgroundIndex = new Map(),
  overrides: {
    profiles?: Array<{ id: string; name?: string; managedByPlugin?: string }>
    plugins?: Array<{ id: string; enabled: boolean }>
  } = {},
) {
  return aggregateAttentionTrees({
    conversations,
    background,
    profiles: overrides.profiles ?? [],
    plugins: overrides.plugins ?? [],
  })
}

/** 微标构建捷径（全局态势口径，仅 unread_done 随 viewedConversationIds 乐观已读）。 */
function buildIndicator(
  conversations: ConversationSummary[],
  viewedConversationIds: ReadonlySet<number> = new Set(),
  background: ConversationBackgroundIndex = new Map(),
): GlobalAttentionIndicator {
  return buildAttentionModel({
    conversations,
    background,
    profiles: [],
    plugins: [],
    viewedConversationIds,
  })
}

// ---------------------------------------------------------------------------
// 纯函数：三桶归属与根树聚合
// ---------------------------------------------------------------------------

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
  // 安静树（bucket === null）也产出：总览「全部」视图需要，绝不失明。
  const quiet = aggregate([conv({ id: 3, status: 'idle' }), conv({ id: 4, status: 'done', unread: false })])
  assert.deepEqual(quiet.map((tree) => tree.bucket), [null, null], 'silent trees surface with a null bucket for the overview')
})

test('exposure boundaries: archived roots and disabled-plugin-managed profiles stay out; sidebarSection-tagged active conversations stay in', () => {
  const archived = aggregate([
    conv({ id: 1, tags: [ARCHIVED_TAG], status: 'working' }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked' }),
  ])
  assert.equal(archived.length, 0, 'an archived root tree never enters attention even with active descendants')

  const hiddenByPlugin = aggregate(
    [conv({ id: 2, status: 'working' })],
    new Map(),
    {
      profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:off' }],
      plugins: [{ id: 'builtin:off', enabled: false }],
    },
  )
  assert.equal(hiddenByPlugin.length, 0, 'a profile hidden behind a disabled plugin hides its tree')

  const shownByPlugin = aggregate(
    [conv({ id: 3, status: 'working' })],
    new Map(),
    {
      profiles: [{ id: 'assistant', name: '个人助理', managedByPlugin: 'builtin:on' }],
      plugins: [{ id: 'builtin:on', enabled: true }],
    },
  )
  assert.equal(shownByPlugin.length, 1, 'an enabled managed profile keeps its tree visible')

  const sectionTagged = aggregate([conv({ id: 4, tags: ['task'], status: 'working' })])
  assert.equal(sectionTagged.length, 1, 'conversations taken over by sidebar sections still surface in attention')
})

test('honest summaries: lastError / doing / background summary / descendant count, in that priority; nothing is fabricated', () => {
  const summarize = (partial: Partial<ConversationSummary> & { id: number }): string =>
    composeHonestTreeSummary({
      representative: conv(partial),
      backgroundActive: false,
      backgroundSummary: '',
      activeDescendantCount: 0,
      t: enT,
    })
  assert.equal(summarize({ id: 1, status: 'error', lastError: 'model_error: boom' }), 'model_error: boom')
  assert.equal(summarize({ id: 2, status: 'working', doing: '正在重构解析器' }), '正在重构解析器')
  assert.equal(summarize({ id: 5, status: 'done', unread: true }), '', 'an unread completion fabricates no progress text')

  // 后台摘要：代表位安静且后台在途时如实呈现 badge footer。
  assert.equal(
    composeHonestTreeSummary({
      representative: conv({ id: 3, status: 'idle' }),
      backgroundActive: true,
      backgroundSummary: '2 Running',
      activeDescendantCount: 0,
      t: enT,
    }),
    '2 Running',
  )
  // 后代运行计数：无 doing 文本的工作后代回退到真实计数（英文桥接文案）。
  assert.equal(
    composeHonestTreeSummary({
      representative: conv({ id: 4, status: 'idle' }),
      backgroundActive: false,
      backgroundSummary: '',
      activeDescendantCount: 2,
      t: enT,
    }),
    '2 sub-conversations active',
  )
  // 聚合链路：idle 根 + 后台在途后代 → bucket=running 且摘要取后台事实。
  const background = new Map([[3, { active: true, summary: '2 Running' }]] as const)
  const backgroundTree = aggregate([conv({ id: 3, status: 'idle' })], background)[0]!
  assert.equal(backgroundTree.bucket, 'running')
  assert.equal(backgroundTree.backgroundActive, true)
  assert.equal(backgroundTree.backgroundSummary, '2 Running')
})

test('representative and target selection are deterministic on recency ties', () => {
  const trees = aggregate([
    conv({ id: 1, status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', createdAt: 9100, updatedAt: 9500 }),
    conv({ id: 12, parentConversationId: 1, status: 'blocked', createdAt: 9200, updatedAt: 9500 }),
  ])
  const tree = trees[0]!
  assert.equal(tree.representative.id, 12, 'equal updatedAt keeps the higher id (deterministic)')
  assert.equal(tree.targetConversationId, 12, 'the most recently updated blocked conversation is the direct jump target')
})

// ---------------------------------------------------------------------------
// 纯函数：indicator（微标聚合）与摘要
// ---------------------------------------------------------------------------

test('collectViewedConversationIds: collects primary, active rightStage frame, and conversation-scoped modal ids', () => {
  const viewed = collectViewedConversationIds({
    primaryTarget: { kind: 'conversation', conversationId: 11 },
    rightTarget: { kind: 'conversation', conversationId: 2 },
    rightStage: {
      tabs: [
        { kind: 'conversation', conversationId: 99 },
        { kind: 'conversation', conversationId: 33 },
      ],
      activeKey: 'c:33',
      mru: ['c:33', 'c:99'],
    },
    activeModal: { kind: 'workspace-file', conversationId: 44, path: 'README.md' },
  })
  assert.deepEqual([...viewed].sort((a, b) => a - b), [2, 11, 33, 44], 'only primary, rightTarget, active rightStage frame, and modal conversation ids are marked viewed')
  const nonConversation = collectViewedConversationIds({
    primaryTarget: { kind: 'agent', profileId: 'assistant' },
    rightTarget: null,
  })
  assert.equal(nonConversation.size, 0, 'agent/screen targets mark no conversation as viewed')
})

test('buildAttentionModel: excludes viewed members at member granularity while overview buckets stay full-scope, and prioritizes failed > blocked > done > working/background', () => {
  // Root #555 is working itself, while root #332 is idle with working child #502.
  // Overview running bucket always stays 2; the entry indicator excludes viewed members
  // at member granularity (viewing root #332 keeps unviewed working child #502 visible).
  const twoRunningTrees = [
    conv({ id: 555, status: 'working', createdAt: 9500, updatedAt: 9500 }),
    conv({ id: 332, status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 502, parentConversationId: 332, status: 'working', createdAt: 9100, updatedAt: 9100 }),
  ]
  const cases: Array<{ viewed: Set<number>; expected: [number, number, number, number, GlobalAttentionIndicator['tone']] }> = [
    { viewed: new Set(), expected: [0, 2, 0, 2, 'working'] },
    { viewed: new Set([555]), expected: [0, 1, 0, 1, 'working'] },
    { viewed: new Set([332]), expected: [0, 2, 0, 2, 'working'] },
    { viewed: new Set([555, 332]), expected: [0, 1, 0, 1, 'working'] },
    { viewed: new Set([502]), expected: [0, 1, 0, 1, 'working'] },
    { viewed: new Set([555, 502]), expected: [0, 0, 0, 0, null] },
  ]
  for (const { viewed, expected } of cases) {
    const indicator = buildIndicator(twoRunningTrees, viewed)
    const counts = overviewBucketCounts(
      buildOverviewCards({
        conversations: twoRunningTrees,
        background: new Map(),
        profiles: [],
        plugins: [],
        viewedConversationIds: viewed,
        t: enT,
      }),
    )
    assert.deepEqual(
      [indicator.needsAttentionCount, indicator.runningCount, indicator.unreadDoneCount, indicator.totalCount, indicator.tone],
      expected,
      `entry indicator reflects unviewed running trees for viewed=[${[...viewed].join(',')}]`,
    )
    assert.equal(counts.running, 2, 'overview running bucket stays full-scope regardless of viewed sessions')
  }

  // Member-level exclusion keeps unviewed blocked/error descendants visible when viewing their root.
  const nestedBlocked = [
    conv({ id: 1, status: 'idle', createdAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', createdAt: 9100 }),
  ]
  const rootViewedNested = buildIndicator(nestedBlocked, new Set([1]))
  assert.deepEqual(
    [rootViewedNested.needsAttentionCount, rootViewedNested.runningCount, rootViewedNested.unreadDoneCount, rootViewedNested.totalCount, rootViewedNested.tone],
    [1, 0, 0, 1, 'blocked'],
  )

  // Mixed trees: failed > blocked > done > working > null, with member-level viewed exclusion.
  const mixed = [
    conv({ id: 1, status: 'error', lastError: 'boom', createdAt: 9000 }),
    conv({ id: 2, status: 'blocked', createdAt: 8900 }),
    conv({ id: 3, status: 'working', createdAt: 8800 }),
    conv({ id: 4, status: 'done', unread: true, createdAt: 8700 }),
    conv({ id: 41, parentConversationId: 4, status: 'idle', createdAt: 8750 }),
    conv({ id: 5, status: 'idle', createdAt: 8600 }),
  ]
  const allUnviewed = buildIndicator(mixed, new Set())
  assert.deepEqual(
    [allUnviewed.needsAttentionCount, allUnviewed.runningCount, allUnviewed.unreadDoneCount, allUnviewed.totalCount, allUnviewed.tone],
    [2, 1, 1, 4, 'failed'],
  )
  // Viewing #1, #2, #3, and idle child #41 leaves only unviewed unread_done root #4.
  const viewingActiveAndChild = buildIndicator(mixed, new Set([1, 2, 3, 41]))
  assert.deepEqual(
    [
      viewingActiveAndChild.needsAttentionCount,
      viewingActiveAndChild.runningCount,
      viewingActiveAndChild.unreadDoneCount,
      viewingActiveAndChild.totalCount,
      viewingActiveAndChild.tone,
    ],
    [0, 0, 1, 1, 'done'],
  )
  // Viewing unread_done root #4 optimistically clears it in BOTH indicator and overview buckets.
  const viewingUnreadRoot = new Set([4])
  const afterRead = buildIndicator(mixed, viewingUnreadRoot)
  const overviewAfterRead = overviewBucketCounts(
    buildOverviewCards({
      conversations: mixed,
      background: new Map(),
      profiles: [],
      plugins: [],
      viewedConversationIds: viewingUnreadRoot,
      t: enT,
    }),
  )
  assert.deepEqual(
    [afterRead.needsAttentionCount, afterRead.runningCount, afterRead.unreadDoneCount, afterRead.totalCount, afterRead.tone],
    [2, 1, 0, 3, 'failed'],
  )
  assert.deepEqual(
    [overviewAfterRead.needs_attention, overviewAfterRead.running, overviewAfterRead.unread_done],
    [2, 1, 0],
    'overview unread_done bucket clears optimistically when root #4 is viewed',
  )

  // Tone hierarchy verification: failed > blocked > done > working > null.
  assert.equal(buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 11, status: 'working' })]).tone, 'blocked')
  assert.equal(buildIndicator([conv({ id: 11, status: 'working' }), conv({ id: 12, status: 'done', unread: true })]).tone, 'done', 'an unread fresh result outranks an in-flight working tree')
  assert.equal(buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 11, status: 'working' }), conv({ id: 12, status: 'done', unread: true })]).tone, 'blocked')
  assert.deepEqual(
    buildIndicator([conv({ id: 11, status: 'working' }), conv({ id: 12, status: 'done', unread: true })], new Set([11])),
    { needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 1, totalCount: 1, tone: 'done' },
  )
  assert.deepEqual(
    buildIndicator([conv({ id: 10, status: 'blocked' }), conv({ id: 12, status: 'done', unread: true })], new Set([10])),
    { needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 1, totalCount: 1, tone: 'done' },
  )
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
  const trees = aggregate(conversations)
  const byId = new Map(trees.map((t) => [t.root.id, t]))
  assert.equal(byId.get(1)!.bucket, null, 'automated done+unread never enters unread_done')
  assert.equal(byId.get(2)!.bucket, 'running', 'automated working retains running bucket for the Automated overview tab')
  assert.equal(byId.get(3)!.bucket, 'needs_attention')
  assert.equal(byId.get(4)!.bucket, 'needs_attention')

  // Global attention badge counts only error/blocked automated trees (silent on working & done)
  const quietAuto = buildIndicator([conversations[0]!, conversations[1]!], new Set())
  assert.equal(quietAuto.totalCount, 0)
  assert.equal(quietAuto.runningCount, 0)
  assert.equal(quietAuto.unreadDoneCount, 0)
  assert.equal(quietAuto.tone, null)

  const alertingAuto = buildIndicator(conversations, new Set())
  assert.equal(alertingAuto.needsAttentionCount, 2)
  assert.equal(alertingAuto.runningCount, 0)
  assert.equal(alertingAuto.unreadDoneCount, 0)
  assert.equal(alertingAuto.totalCount, 2)
  assert.equal(alertingAuto.tone, 'failed')
})

test('composeAttentionSummary lists only non-zero buckets in priority order (needs attention, unread completed, running)', () => {
  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 1, unreadDoneCount: 3, totalCount: 6, tone: 'failed' }, enT), '2 need attention · 3 unread completed · 1 running')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 2, runningCount: 0, unreadDoneCount: 3, totalCount: 5, tone: 'failed' }, enT), '2 need attention · 3 unread completed')
  assert.equal(composeAttentionSummary({ needsAttentionCount: 0, runningCount: 0, unreadDoneCount: 0, totalCount: 0, tone: null }, enT), '')
})

// ---------------------------------------------------------------------------
// 命令面板态势优先排序（纯函数）
// ---------------------------------------------------------------------------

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
  const ordered = selectRecentConversationsForPalette(conversations, undefined, 10, background)
  assert.deepEqual(
    ordered.map((c) => c.id),
    [5, 6, 2, 1, 3, 4, 7],
    'error and blocked lead (recency within the tier), then unread completion, then background-in-flight and working, then plain recency',
  )
  const withoutBackground = selectRecentConversationsForPalette(conversations, undefined, 10)
  assert.deepEqual(
    withoutBackground.map((c) => c.id),
    [5, 6, 2, 3, 1, 4, 7],
    'without a background index the idle conversation falls back to plain recency (compatible signature)',
  )
  const excluded = selectRecentConversationsForPalette(conversations, 6, 3, background)
  assert.deepEqual(
    excluded.map((c) => c.id),
    [5, 2, 1],
    'the active conversation is excluded and the limit applies after ordering',
  )

  // A done+unread conversation with background work still in flight stays in the running tier after pure unread_done
  const doneWithBackground = selectRecentConversationsForPalette(
    [
      conv({ id: 8, status: 'done', unread: true, updatedAt: 9900 }),
      conv({ id: 9, status: 'done', unread: true, updatedAt: 8000 }),
    ],
    undefined,
    10,
    new Map([[8, { active: true, summary: '1 Running' }]]),
  )
  assert.deepEqual(
    doneWithBackground.map((c) => c.id),
    [9, 8],
    'done+unread with background in flight sorts in the running tier behind pure unread completions',
  )

  // Automated top-level roots are omitted when quiet/working/done+unread, but kept when error/blocked
  const withAutomated = selectRecentConversationsForPalette([
    conv({ id: 10, status: 'idle', updatedAt: 1000 }),
    conv({ id: 11, ownedBy: 'helmx', status: 'done', unread: true, updatedAt: 9999 }),
    conv({ id: 12, ownedBy: 'helmx', status: 'working', updatedAt: 9998 }),
    conv({ id: 13, ownedBy: 'helmx', status: 'error', updatedAt: 9500 }),
    conv({ id: 14, ownedBy: 'helmx', status: 'blocked', pendingAskCount: 1, updatedAt: 9600 }),
  ], undefined, 10)
  assert.deepEqual(
    withAutomated.map((c) => c.id),
    [14, 13, 10],
    'only error/blocked automated roots surface in palette recent list',
  )
})

// ---------------------------------------------------------------------------
// Sidebar 渲染：会话总览脉冲入口与 Rail 微标
// ---------------------------------------------------------------------------

const BASE_PROFILES = [
  { id: 'assistant', name: '个人助理' },
  { id: 'coder', name: '编码专员' },
]

function sidebarStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  return makeTestStore({ profiles: BASE_PROFILES, ...overrides })
}

function renderSidebar(store: HelmxExternalStore): string {
  return renderToString(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
}

function attentionScenarioStore(): HelmxExternalStore {
  return sidebarStore({
    conversations: [
      conv({ id: 1, title: '出错的重构', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 1, title: '子任务', status: 'error', lastError: 'model_error: boom', createdAt: 9100, updatedAt: 9100 }),
      conv({ id: 12, parentConversationId: 1, title: '待审批子任务', status: 'blocked', createdAt: 9150, updatedAt: 9200 }),
      conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', doing: '正在检索文档', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
}

test('Sidebar omits the topbar overview button and renders the numberless attention StatusLight on the conversations rail icon (other space or collapsed)', () => {
  const expandedConvHtml = renderSidebar(attentionScenarioStore())
  assert.ok(!expandedConvHtml.includes('sidebar-conv-primary-nav'), 'the legacy top overview nav row block is gone')
  assert.ok(!expandedConvHtml.includes('sidebar-overview-open-btn'), 'the topbar overview button is removed')
  assert.ok(!expandedConvHtml.includes('overview-count-badge'), 'numeric overview count badge is removed')
  assert.ok(!expandedConvHtml.includes('rail-space-dot'), 'expanded conversations space omits duplicate rail dot')

  // Viewing another space (settings): conversations rail icon surfaces the numberless error dot + summary aria-label
  const inSettingsStore = attentionScenarioStore()
  inSettingsStore.actions.openSpace('settings')
  const inSettingsHtml = renderSidebar(inSettingsStore)
  assert.ok(
    inSettingsHtml.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-failed rail-space-dot" data-tone="failed" aria-hidden="true"'),
    'conversations rail button renders the numberless StatusLight with top tone (failed) in another space',
  )
  assert.ok(
    inSettingsHtml.includes('aria-label="Conversations space · 1 need attention · 1 running"'),
    'conversations rail button aria-label carries the honest bucket summary',
  )

  // Collapsed desktop sidebar while viewing active running root (#2): #2 is excluded from entry indicator while unviewed #1 error remains
  const viewingRunningCollapsed = attentionScenarioStore()
  viewingRunningCollapsed.actions.openTarget({ kind: 'conversation', conversationId: 2 })
  viewingRunningCollapsed.actions.setSidebarCollapsed(true)
  const collapsedHtml = renderSidebar(viewingRunningCollapsed)
  assert.ok(
    collapsedHtml.includes('rail-space-dot rail-space-dot-collapsed-only" data-tone="failed" aria-hidden="true"'),
    'collapsed conversations rail button renders the collapsed-only numberless StatusLight',
  )
  assert.ok(
    collapsedHtml.includes('aria-label="Conversations space · 1 need attention"'),
    'viewing an active running conversation excludes it from the collapsed rail summary while preserving unviewed errors',
  )

  const quietSettingsHtml = renderSidebar(
    sidebarStore({
      conversations: [
        conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle' }),
        conv({ id: 51, title: '安静', profileId: 'coder', status: 'done', unread: false }),
      ],
      primaryTarget: { kind: 'profiles' },
    }),
  )
  assert.ok(!quietSettingsHtml.includes('sidebar-overview-open-btn'), 'no header overview button')
  assert.ok(!quietSettingsHtml.includes('rail-space-dot'), 'no status light without any signal (honest quiet)')
  assert.ok(!expandedConvHtml.includes('sidebar-attention-group'), 'the legacy flat attention group is gone for good')
  assert.ok(!expandedConvHtml.includes('attention-row'), 'no legacy attention row residue')
})

test('interaction: conversations rail icon shows numberless dot outside conversations space and restores open #/overview tab on click', async () => {
  const store = attentionScenarioStore()
  store.actions.openTarget({ kind: 'overview' }, { tabMode: 'pinned' })
  store.actions.openSpace('settings')
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
    })
    assert.ok(container.querySelector('.sidebar-overview-open-btn') === null)
    const convSpaceBtn = container.querySelector<HTMLButtonElement>('.rail-space-btn')
    assert.ok(convSpaceBtn !== null)
    const dot = convSpaceBtn.querySelector<HTMLElement>('.rail-space-dot[data-tone="failed"]')
    assert.ok(dot !== null && dot.classList.contains('helmx-status-light') && dot.getAttribute('aria-hidden') === 'true')
    await act(async () => {
      convSpaceBtn.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' }, 'clicking conversations rail restores remembered #/overview')
    assert.ok(convSpaceBtn.classList.contains('rail-btn-active'), 'conversations rail lights active on #/overview')
    assert.ok(convSpaceBtn.querySelector('.rail-space-dot') === null, 'dot clears once back in expanded conversations space')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 挂载路径：useGlobalAttention 自洽发现并按需加载 badge doc
// ---------------------------------------------------------------------------

test('Sidebar mount path: the attention hook discovers workbench badge docs and loads them on demand', async () => {
  const WORKFLOW_PANEL_SPEC: WorkbenchPanelSpec = {
    id: 'tasks',
    label: '工作流与子代理',
    badge: { doc: 'run-badges', byConversationField: 'byConversation' },
  }
  const contribution: PluginUiContribution = {
    pluginId: 'builtin:workflow',
    surface: 'workbench.panel',
    spec: WORKFLOW_PANEL_SPEC,
  }
  const docUrls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    docUrls.push(url)
    return new Response(JSON.stringify({ key: 'stub', value: { byConversation: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const store = sidebarStore({
    plugins: [{ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
    conversations: [
      conv({ id: 1, title: '主会话', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 50, title: '别处', profileId: 'coder' }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
    uiContributions: [contribution],
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
    })
    assert.deepEqual(docUrls, ['/api/plugins/builtin%3Aworkflow/docs/run-badges'], 'the hook loads the needed badge doc itself (drawer-independent)')
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 命令面板渲染：会话行行首灯槽对齐展示状态点
// ---------------------------------------------------------------------------

test('CommandPaletteModal: recent conversation rows render leading icon and trailing status light, ordering attention first', async () => {
  const store = sidebarStore({
    conversations: [
      conv({ id: 1, title: '报错的会话', profileId: 'assistant', status: 'error', lastError: 'model_error: boom', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 8000, updatedAt: 9500 }),
      conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(
        e(HelmxExternalStoreContext.Provider, { value: store }, e(OmniboxModal, { onClose: () => {} })),
      )
    })
    const recentRows = [...document.body.querySelectorAll('.helmx-modal .nav-item')].filter((row) =>
      row.textContent?.includes('Recent conversation #'),
    )
    assert.ok(recentRows.length >= 2, 'both recent rows render inside the dialog portal')
    const first = recentRows[0]!
    const second = recentRows[1]!
    assert.ok(first.textContent?.includes('Recent conversation #1'), 'the error conversation leads regardless of the newer updatedAt on the idle one')
    assert.ok(second.textContent?.includes('Recent conversation #2'))
    assert.ok(
      first.querySelector('.nav-item-main .nav-status-slot, .nav-item-main .status-dot') === null,
      'leading main area renders the entity icon only (no status light on the left)',
    )
    assert.ok(
      first.querySelector('.nav-item-main svg') !== null,
      'leading main area keeps the message-square entity icon',
    )
    assert.ok(
      first.querySelector('.omnibox-row-meta .status-dot-error') !== null,
      'the trailing meta area renders the error status dot',
    )
    assert.ok(
      second.querySelector('.nav-item-main svg') !== null,
      'idle conversation row also renders the leading entity icon',
    )
    assert.ok(
      second.querySelector('.status-dot') === null,
      'an idle conversation without background work renders no status dot (no fabricated light)',
    )
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 插件全局快捷入口（sidebar.item quickEntry → Activity Rail）
// ---------------------------------------------------------------------------

const { extractRailQuickEntries } = await import('../src/shell/sidebar-model.js')

function sidebarItemContribution(overrides: { pluginId?: string; spec?: Record<string, unknown> } = {}): PluginUiContribution {
  return {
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
  }
}

function screenContribution(overrides: { pluginId?: string; spec?: Record<string, unknown> } = {}): PluginUiContribution {
  return {
    pluginId: overrides.pluginId ?? 'demo-desk',
    surface: 'screen',
    spec: { id: 'board', label: { en: 'App Center', 'zh-CN': '应用中心' }, icon: 'check-square', ...overrides.spec },
  }
}

test('extractRailQuickEntries: only screen-backed quickEntry items pass; missing screens and non-quick items never leak', () => {
  const conversations = [conv({ id: 1 })]
  const items = [
    sidebarItemContribution(),
    sidebarItemContribution({
      pluginId: 'other',
      spec: { id: 'plain', label: { en: 'Plain' }, target: 'screen:other/view', quickEntry: false },
    }),
    sidebarItemContribution({ spec: { id: 'no-target', label: { en: 'No Target' }, quickEntry: false } }),
    sidebarItemContribution({ spec: { id: 'conv-target', label: { en: 'Conv' }, target: 'conversation:1', quickEntry: false } }),
    sidebarItemContribution({ spec: { id: 'ghost-screen', label: { en: 'Ghost' }, target: 'screen:demo-desk/ghost', quickEntry: false } }),
  ]
  const screens = [screenContribution(), screenContribution({ pluginId: 'other', spec: { id: 'view', label: { en: 'Other View' } } })]
  const qualifiedItems = items.map((item) => ({ pluginId: item.pluginId, spec: item.spec as SidebarItemSpec }))
  const qualifiedScreens = screens.map((item) => ({ pluginId: item.pluginId, spec: item.spec as ScreenSpec }))
  const entries = extractRailQuickEntries(qualifiedItems, qualifiedScreens, conversations, 'en')
  assert.equal(entries.length, 1, 'only the screen-backed quickEntry item surfaces (non-quick screen items and quick items without a real screen never leak)')
  assert.equal(entries[0]!.label, 'App Center')
  assert.equal(entries[0]!.icon, 'check-square')
  assert.equal(entries[0]!.order, 5)
  assert.equal(entries[0]!.target.kind, 'screen')
  const zhEntries = extractRailQuickEntries(qualifiedItems, qualifiedScreens, conversations, 'zh-CN')
  assert.equal(zhEntries[0]!.label, '应用中心', 'labels resolve per locale')
})

test('Sidebar renders rail quick entries and disables with the plugin contributions (store.live SSE path)', async () => {
  const store = sidebarStore({
    plugins: [{ id: 'demo-desk', name: 'Apps', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
    uiContributions: [sidebarItemContribution(), screenContribution()],
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
    })
    const quickBtn = container.querySelector<HTMLButtonElement>('.rail-quick-btn')
    assert.ok(quickBtn !== null, 'the quick entry renders in the activity rail')
    assert.ok(quickBtn.getAttribute('aria-label') === 'App Center', 'the entry uses the plugin-provided localized label')
    await act(async () => {
      quickBtn.click()
    })
    const primary = store.getPrimaryTarget()
    assert.ok(primary.kind === 'screen' && primary.pluginId === 'demo-desk' && primary.screenId === 'board', 'clicking navigates via the standard store routing')

    // Simulate the SSE path of a disabled plugin: contributions vanish from the live state -> zero residue.
    await act(async () => {
      store.updateLive((state) => ({ ...state, uiContributions: [] }))
    })
    assert.equal(container.querySelectorAll('.rail-quick-btn').length, 0, 'a disabled plugin leaves no phantom quick entry')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 移动端抽屉：对话空间顶部保留总览脉冲入口（拉开汉堡即可一键行动）
// ---------------------------------------------------------------------------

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
    dispatchEvent() {
      return false
    },
  })) as typeof window.matchMedia
  return () => {
    window.matchMedia = original
  }
}

test('conversations rail StatusLight mounts in non-conversations spaces (mobile drawer included) and stays absent when expanded in conversations space', () => {
  const htmlInViewsSpace = (mobile: boolean): string => {
    const restore = mobile ? stubMobileMatchMedia() : undefined
    try {
      return renderSidebar(
        sidebarStore({
          conversations: [
            conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 }),
            conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle' }),
          ],
          primaryTarget: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' },
        }),
      )
    } finally {
      restore?.()
    }
  }
  for (const mobile of [true, false]) {
    const viewsHtml = htmlInViewsSpace(mobile)
    assert.ok(!viewsHtml.includes('sidebar-overview-open-btn'), `mobile=${mobile}: views space renders no overview button`)
    assert.ok(
      viewsHtml.includes('helmx-status-light-working rail-space-dot" data-tone="working" aria-hidden="true"'),
      `mobile=${mobile}: views space surfaces the numberless working StatusLight on the conversations rail icon`,
    )
  }
  const restoreMobile = stubMobileMatchMedia()
  try {
    const html = renderSidebar(
      sidebarStore({
        conversations: [conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 })],
        primaryTarget: { kind: 'conversation', conversationId: 2 },
      }),
    )
    assert.ok(!html.includes('sidebar-overview-open-btn'), 'conversations space omits the topbar overview button on mobile too')
    assert.ok(!html.includes('rail-space-dot'), 'expanded conversations space omits duplicate rail dot')
  } finally {
    restoreMobile()
  }
})

// ---------------------------------------------------------------------------
// 命令面板：全部插件视图可搜、可直达
// ---------------------------------------------------------------------------

test('CommandPaletteModal: all plugin views are searchable rows and open via the standard routing', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ query: 'board', messages: [], pluginItems: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  const store = sidebarStore({
    plugins: [{ id: 'demo-desk', name: { en: 'Apps', 'zh-CN': '应用' }, version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
    uiContributions: [sidebarItemContribution(), screenContribution()],
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(OmniboxModal, { onClose: () => {} })))
    })
    let viewRow = [...document.body.querySelectorAll('.helmx-modal .nav-item')].find((row) => row.textContent?.includes('App Center'))
    assert.ok(viewRow !== undefined, 'the plugin view row renders in the empty-query palette')
    assert.ok(viewRow.textContent?.includes('Apps'), 'the row hints the owning plugin display name')

    // Search narrows to the view row (Cmd+K finds every plugin view).
    const input = document.body.querySelector<HTMLInputElement>('.helmx-modal .search-box input')
    assert.ok(input !== null)
    await act(async () => {
      input.value = 'board'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    viewRow = [...document.body.querySelectorAll('.helmx-modal .nav-item')].find((row) => row.textContent?.includes('App Center'))
    assert.ok(viewRow !== undefined, 'typing the view name keeps the view row visible')

    const rowElement = viewRow as HTMLElement
    await act(async () => {
      rowElement.click()
    })
    const primary = store.getPrimaryTarget()
    assert.ok(primary.kind === 'screen' && primary.screenId === 'board', 'selecting the view row navigates to the screen')
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 侧栏视图徽标（sidebar.item badge 声明：纯函数 + Activity Rail / 视图行渲染）
// ---------------------------------------------------------------------------

const {
  collectSidebarBadgeDocs,
  composeSidebarBadgeLabel,
  resolveSidebarItemBadge,
  sidebarBadgeCountLabel,
} = await import('../src/shell/sidebar-model.js')

const TASK_BADGE_SPEC: SidebarItemBadgeSpec = {
  doc: 'app-center',
  countField: 'attentionCount',
  toneField: 'badgeTone',
  dotField: 'hasRunning',
  summaryField: 'badgeSummary',
}

function viewItem(overrides: Partial<SidebarViewItem> = {}): SidebarViewItem {
  return {
    key: 'demo-desk/app-center',
    pluginId: 'demo-desk',
    label: 'App Center',
    icon: 'check-square',
    order: 5,
    target: { kind: 'screen', pluginId: 'demo-desk', screenId: 'app-center' },
    badge: TASK_BADGE_SPEC,
    ...overrides,
  }
}

test('resolveSidebarItemBadge: count badge, tone fallback, quiet dot, LocalizedText summary, zero-noise null', () => {
  // 计数 > 0：count 徽标，tone 用 doc 提供的合法值
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review' }, 'en'), {
    count: 3,
    tone: 'error',
    dot: false,
    summary: '2 awaiting review',
  })
  // tone 非法/缺省回落 warn；summary 缺省为空串；小数计数向下取整
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 2.9, badgeTone: 'bogus' }, 'en'), {
    count: 2,
    tone: 'warn',
    dot: false,
    summary: '',
  })
  // LocalizedText summary 按 locale 解析
  assert.deepEqual(
    resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 1, badgeSummary: { en: '1 needs you', 'zh-CN': '1 待处理' } }, 'zh-CN'),
    { count: 1, tone: 'warn', dot: false, summary: '1 待处理' },
  )
  // count 为 0 且 dotField 为 true：静默灯点（tone 回落 accent）
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 0, hasRunning: true }, 'en'), {
    count: 0,
    tone: 'accent',
    dot: true,
    summary: '',
  })
  // dot 模式下 doc 提供合法 tone 时尊重之
  assert.deepEqual(resolveSidebarItemBadge(TASK_BADGE_SPEC, { attentionCount: 0, hasRunning: true, badgeTone: 'ok' }, 'en'), {
    count: 0,
    tone: 'ok',
    dot: true,
    summary: '',
  })
  // 全部无信号：null（含 doc 未加载 undefined、空对象、非对象、数组、负数/NaN 计数、dotField false）
  for (const docValue of [undefined, null, {}, [], 5, 'text', { attentionCount: 0 }, { attentionCount: -1 }, { attentionCount: Number.NaN }, { hasRunning: false }, { attentionCount: '3' }]) {
    assert.equal(
      resolveSidebarItemBadge(TASK_BADGE_SPEC, docValue, 'en'),
      null,
      `docValue=${JSON.stringify(docValue) ?? String(docValue)}`,
    )
  }
  // 未声明 dotField 时 count 为 0 一律 null（无灯点通道）
  assert.equal(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 0, d: true }, 'en'), null)
  // 未声明 toneField/summaryField 时只读计数
  assert.deepEqual(resolveSidebarItemBadge({ doc: 'd', countField: 'c' }, { c: 4 }, 'en'), { count: 4, tone: 'warn', dot: false, summary: '' })
  // 99+ 上限折叠为文本标签（纯展示层，不造假计数）
  assert.equal(sidebarBadgeCountLabel(99), '99')
  assert.equal(sidebarBadgeCountLabel(100), '99+')
  assert.equal(sidebarBadgeCountLabel(1000), '99+')
  // label 与 summary 合成（summary 为空原样返回）
  assert.equal(composeSidebarBadgeLabel('App Center', { count: 2, tone: 'warn', dot: false, summary: '2 to review' }), 'App Center · 2 to review')
  assert.equal(composeSidebarBadgeLabel('App Center', null), 'App Center')
  assert.equal(composeSidebarBadgeLabel('App Center', { count: 0, tone: 'accent', dot: true, summary: '' }), 'App Center')
})

test('collectSidebarBadgeDocs: dedupes plugin/doc refs and skips badge-less items', () => {
  const refs = collectSidebarBadgeDocs([
    viewItem(),
    viewItem({ key: 'demo-desk/app-center-2' }), // 同插件同 doc：去重
    viewItem({ key: 'other/view', pluginId: 'other' }),
    viewItem({ key: 'plain/view', badge: undefined }),
  ])
  assert.deepEqual(
    refs.map((r) => `${r.pluginId}/${r.doc}`),
    ['demo-desk/app-center', 'other/app-center'],
  )
})

function badgeScenarioStore(overrides: { doc?: Record<string, unknown>; specBadge?: Record<string, unknown> | null } = {}): HelmxExternalStore {
  const spec: Record<string, unknown> = {}
  if (overrides.specBadge !== null) {
    spec.badge = overrides.specBadge ?? {
      doc: 'app-center',
      countField: 'attentionCount',
      toneField: 'badgeTone',
      dotField: 'hasRunning',
      summaryField: 'badgeSummary',
    }
  }
  return sidebarStore({
    plugins: [{ id: 'demo-desk', name: 'Apps', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
    conversations: [conv({ id: 50, title: '当前查看', profileId: 'coder' })],
    primaryTarget: { kind: 'screen', pluginId: 'demo-desk', screenId: 'tasks' },
    uiContributions: [
      sidebarItemContribution({ spec }),
      screenContribution(),
      sidebarItemContribution({
        spec: {
          ...spec,
          id: 'tasks-view',
          label: { en: 'Tasks View', 'zh-CN': '任务视图' },
          target: 'screen:demo-desk/tasks',
          quickEntry: false,
          order: 10,
        },
      }),
      screenContribution({
        spec: { id: 'tasks', label: { en: 'Tasks View', 'zh-CN': '任务视图' } },
      }),
    ],
    pluginDocs: overrides.doc !== undefined ? { 'demo-desk/app-center': overrides.doc } : {},
  })
}

test('Sidebar renders sidebar.item badge as a pure StatusLight dot on the rail quick entry and compact badge on the views row', () => {
  const html = renderSidebar(
    badgeScenarioStore({ doc: { attentionCount: 3, badgeTone: 'error', badgeSummary: '2 awaiting review · 1 needs attention' } }),
  )
  // Rail 快捷入口：与会话空间一致，只渲染无数字 StatusLight 圆点，明细留在 aria/tooltip
  const quickBtn = html.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(quickBtn.includes('aria-label="App Center · 2 awaiting review · 1 needs attention"'), `rail quick button carries the badge summary (got: ${quickBtn})`)
  assert.ok(
    quickBtn.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-failed rail-quick-dot" data-tone="failed" aria-hidden="true"'),
    'the rail quick entry renders a pure StatusLight dot matching the conversations rail indicator',
  )
  assert.ok(!html.includes('rail-quick-badge'), 'the rail quick entry never renders a numeric count badge')
  assert.ok(!quickBtn.includes('>3<'), 'the rail quick button omits numeric counts')

  // 完成态（count > 0, tone = ok）：同样只亮绿色 done 状态灯，无数字
  const doneHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 1, badgeTone: 'ok' } }))
  const doneQuickBtn = doneHtml.match(/<button[^>]*class="rail-btn rail-quick-btn[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  assert.ok(
    doneQuickBtn.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-done rail-quick-dot" data-tone="done" aria-hidden="true"'),
    'completed attention renders a pure done StatusLight dot on the rail quick entry',
  )
  assert.ok(!doneQuickBtn.includes('>1<'), 'completed attention omits numeric counts on the rail quick entry')

  // quickEntry 项不进入未固定视图区，而是在底部的快捷栏视图分区中保留分屏入口
  const unpinnedSectionHtml = html.split('data-testid="sidebar-pinned-views-section"')[0] ?? ''
  const pinnedSectionHtml = html.split('data-testid="sidebar-pinned-views-section"')[1] ?? ''
  assert.equal(unpinnedSectionHtml.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="App Center[^"]*"[^>]*>/), null)
  assert.ok(pinnedSectionHtml.includes('title="App Center'), 'pinned views section exposes App Center with split access')
  // 普通视图行（views 空间）：紧凑语义徽标 + summary aria
  const viewBtn = html.match(/<button[^>]*class="nav-item-main nav-open"[^>]*title="Tasks View[^"]*"[^>]*>/)?.[0] ?? ''
  assert.ok(viewBtn.includes('aria-label="Tasks View · 2 awaiting review · 1 needs attention"'), `the views row button carries the badge summary (got: ${viewBtn})`)
  assert.ok(html.includes('badge badge-err tabular-nums sidebar-view-badge'), 'the views row renders the compact semantic badge pill')
})

test('Sidebar renders the quiet StatusLight dot when the count is zero and hasRunning is true; zero noise when the badge is silent', () => {
  const dotHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 0, hasRunning: true, badgeTone: 'accent' } }))
  assert.ok(
    dotHtml.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-working rail-quick-dot" data-tone="working" aria-hidden="true"'),
    'the rail quick entry renders the unified sm StatusLight dot',
  )
  assert.ok(
    dotHtml.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-working sidebar-view-badge-dot" data-tone="working" aria-hidden="true"'),
    'the views row renders the unified sm StatusLight dot',
  )
  assert.ok(!dotHtml.includes('rail-quick-badge'), 'no count badge on the rail quick entry')

  const silentHtml = renderSidebar(badgeScenarioStore({ doc: { attentionCount: 0, hasRunning: false } }))
  assert.ok(!silentHtml.includes('rail-quick-dot'), 'no dot when the doc is silent')
  assert.ok(!silentHtml.includes('sidebar-view-badge'), 'no badge pill when the doc is silent')
  assert.ok(!silentHtml.includes('rail-quick-badge'), 'no rail badge when the doc is silent')

  // 无 badge 声明的项：完全零徽标渲染
  const noBadgeHtml = renderSidebar(badgeScenarioStore({ specBadge: null }))
  assert.ok(!noBadgeHtml.includes('sidebar-view-badge'), 'a badge-less item renders no badge residue')
})

test('useSidebarBadges discovers and loads the badge doc itself; plugin disable zeroes the residue', async () => {
  const docUrls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    docUrls.push(url)
    return new Response(JSON.stringify({ key: 'stub', value: { attentionCount: 2, badgeTone: 'warn' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const store = badgeScenarioStore({ doc: undefined }) // doc 未预置：Hook 需自行发现并加载
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
    })
    assert.deepEqual(docUrls, ['/api/plugins/demo-desk/docs/app-center'], 'the sidebar hook loads the declared badge doc on demand')
    assert.ok(container.querySelector('.rail-quick-dot[data-tone="blocked"]') !== null, 'the fetched doc drives the rendered rail quick StatusLight dot')
    assert.ok(container.querySelector('.rail-quick-badge') === null, 'the rail quick entry never renders a numeric count badge')
    assert.ok(container.querySelector('.sidebar-view-badge') !== null, 'the fetched doc drives the rendered views row badge')

    // Simulate the SSE path of a disabled plugin: contributions vanish -> badge residue zeroed.
    await act(async () => {
      store.updateLive((state) => ({ ...state, uiContributions: [] }))
    })
    assert.equal(container.querySelectorAll('.rail-quick-dot').length, 0, 'a disabled plugin leaves no phantom rail dot')
    assert.equal(container.querySelectorAll('.sidebar-view-badge').length, 0, 'a disabled plugin leaves no phantom view badge')
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 灯色口径：只有后台在途 → background 空心蓝环；统一聚合优先级（需处理 > 有新结果 > 运行中）
// ---------------------------------------------------------------------------

test('buildAttentionModel: a tree whose only unviewed activity is background in flight lights the hollow background ring; a working member keeps working', () => {
  const background: ConversationBackgroundIndex = new Map([[1, { active: true, summary: '2 Running' }]])
  const backgroundOnly = buildIndicator([conv({ id: 1, status: 'idle' })], new Set(), background)
  assert.deepEqual(backgroundOnly, { needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0, totalCount: 1, tone: 'background' })
  // Compaction reaches this model only through the background index (summarizeConversationBackgroundActivity
  // folds `contextUsage.compacting` into it), so it is exercised through the same index entry.
  const compactingIndexed: ConversationBackgroundIndex = new Map([[1, { active: true, summary: 'Compacting context' }]])
  assert.equal(
    buildIndicator([conv({ id: 1, status: 'done', unread: false })], new Set(), compactingIndexed).tone,
    'background',
    'a compaction entry in the background index lights the same hollow background ring',
  )
  // The viewed member is excluded: only the background-in-flight member remains -> background.
  const idleBackground: ConversationBackgroundIndex = new Map([[2, { active: true, summary: '1 Running' }]])
  const workingPlusBackground = buildIndicator(
    [conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'idle' })],
    new Set([1]),
    idleBackground,
  )
  assert.deepEqual(workingPlusBackground, { needsAttentionCount: 0, runningCount: 1, unreadDoneCount: 0, totalCount: 1, tone: 'background' })
  // An unviewed working member outranks the hollow ring across trees (and counts the same way).
  const mixed = buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'idle' })], new Set(), idleBackground)
  assert.equal(mixed.tone, 'working')
  assert.equal(mixed.runningCount, 2, 'count semantics are unchanged: both trees count as running')
})

test('unified priority: STATUS_LIGHT_PRIORITY drives both background tab lights and the global attention tone (failed > blocked > done > working > background)', () => {
  assert.ok(STATUS_LIGHT_PRIORITY.done > STATUS_LIGHT_PRIORITY.working, 'a fresh result outranks an in-flight run')
  assert.ok(STATUS_LIGHT_PRIORITY.working > STATUS_LIGHT_PRIORITY.background)
  assert.ok(STATUS_LIGHT_PRIORITY.failed > STATUS_LIGHT_PRIORITY.blocked && STATUS_LIGHT_PRIORITY.blocked > STATUS_LIGHT_PRIORITY.done)
  assert.equal(STATUS_LIGHT_PRIORITY.aborted, 0)
  assert.equal(STATUS_LIGHT_PRIORITY.pending, 0)
  assert.equal(STATUS_LIGHT_PRIORITY.idle, 0)

  // Background workspace tabs: unread done beats working; failed beats everything; the active tab is excluded.
  const tab = (key: string, statusTone: StatusLightTone): TabStripItem => ({ key, label: key, statusTone })
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'working'), tab('b', 'done')], 'active')?.statusTone, 'done')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'background'), tab('b', 'working')], 'active')?.statusTone, 'working')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'working'), tab('b', 'blocked'), tab('c', 'done')], 'active')?.statusTone, 'blocked')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'failed'), tab('b', 'blocked')], 'active')?.statusTone, 'failed')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'done'), tab('b', 'failed')], 'b')?.statusTone, 'done', 'the active failed tab is excluded from the background verdict')
  assert.equal(resolveBackgroundTabsStatusLight([tab('a', 'idle'), tab('b', 'pending')], 'active'), null, 'resting tones never light')

  // Same verdict on the attention side: one working tree + one unread done tree -> done; failed > blocked > working.
  assert.equal(
    buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'done', unread: true })]).tone,
    'done',
    'the hamburger agrees with the tab count button: fresh result first',
  )
  assert.equal(
    buildIndicator([conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'blocked' }), conv({ id: 3, status: 'error' })]).tone,
    'failed',
  )
})

test('buildMobileNavAttention: merges conversations + itemStatus (member-level out-of-view exclusion) + single-page badge without polluting conversation space', () => {
  const calmConv: GlobalAttentionIndicator = {
    needsAttentionCount: 0,
    runningCount: 0,
    unreadDoneCount: 0,
    totalCount: 0,
    tone: null,
  }
  const workingConv: GlobalAttentionIndicator = {
    needsAttentionCount: 0,
    runningCount: 1,
    unreadDoneCount: 0,
    totalCount: 1,
    tone: 'working',
  }
  const runnerScreen = {
    pluginId: 'ext:runner',
    spec: {
      id: 'workspace',
      label: { en: 'Terminals', 'zh-CN': '终端' },
      workspaceTabs: {
        keyParams: ['id'],
        requiredKeyParams: ['id'],
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
      },
    } satisfies ScreenSpec,
  }
  const monitorScreen = {
    pluginId: 'ext:monitor',
    spec: {
      id: 'dashboard',
      label: { en: 'Monitor', 'zh-CN': '监控' },
    } satisfies ScreenSpec,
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

  // Doc collector picks itemStatus.doc and single-page badge.doc with deduplication
  assert.deepEqual(
    collectMobileNavAttentionDocs(entries, [runnerScreen, monitorScreen]).map((r) => `${r.pluginId}/${r.doc}`),
    ['ext:runner/summary', 'ext:monitor/alerts'],
  )

  // 1. Background terminal working while viewing a conversation -> lights working without needing conversation totalCount > 0
  const bgWorking = buildMobileNavAttention({
    conversationIndicator: calmConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:runner/summary': {
        terminals: [
          { id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          { id: 't2', statusTone: 'idle', statusLabel: { en: 'Offline', 'zh-CN': '离线' } },
        ],
      },
    },
    viewedScreenTargets: [],
    locale: 'en',
    t: enT,
  })
  assert.equal(bgWorking.tone, 'working')
  assert.equal(bgWorking.summary, 'Terminals · Working')

  // 2. Member-level out-of-view exclusion: viewing the ONLY working terminal t1 -> calm (zero false alarm!)
  const selfViewed = buildMobileNavAttention({
    conversationIndicator: calmConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:runner/summary': {
        terminals: [{ id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }],
      },
    },
    viewedScreenTargets: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }],
    locale: 'en',
    t: enT,
  })
  assert.deepEqual(selfViewed, { tone: null, summary: '' })

  // 3. Viewing t1 while unviewed t2 is blocked -> hamburger STILL surfaces t2's blocked light!
  const siblingBlocked = buildMobileNavAttention({
    conversationIndicator: calmConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:runner/summary': {
        terminals: [
          { id: 't1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          { id: 't2', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        ],
      },
    },
    viewedScreenTargets: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 't1' } }],
    locale: 'en',
    t: enT,
  })
  assert.equal(siblingBlocked.tone, 'blocked')
  assert.equal(siblingBlocked.summary, 'Terminals · Needs Attention')

  // 4. Viewing the directory overview (no id param) -> all items of that screen are in view, while background conversation still shows
  const overviewViewed = buildMobileNavAttention({
    conversationIndicator: workingConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:runner/summary': {
        terminals: [{ id: 't2', statusTone: 'failed', statusLabel: { en: 'Error', 'zh-CN': '错误' } }],
      },
    },
    viewedScreenTargets: [{ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' }],
    locale: 'en',
    t: enT,
  })
  assert.equal(overviewViewed.tone, 'working')
  assert.ok(!overviewViewed.summary.includes('Terminals'))

  // 5. Priority merge across conversation + itemStatus + single-page badge: failed > blocked > done > working
  const mergedPriority = buildMobileNavAttention({
    conversationIndicator: workingConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:runner/summary': {
        terminals: [{ id: 't1', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }],
      },
      'ext:monitor/alerts': { count: 1, tone: 'error', summary: '1 alert' },
    },
    viewedScreenTargets: [],
    locale: 'en',
    t: enT,
  })
  assert.equal(mergedPriority.tone, 'failed')
  assert.ok(mergedPriority.summary.includes('Terminals · Done'))
  assert.ok(mergedPriority.summary.includes('Monitor · 1 alert'))

  // 6. Single-page screen viewed -> excluded; resting neutral tone -> ignored
  const singlePageViewed = buildMobileNavAttention({
    conversationIndicator: calmConv,
    entries,
    screens: [runnerScreen, monitorScreen],
    pluginDocs: {
      'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' },
    },
    viewedScreenTargets: [{ kind: 'screen', pluginId: 'ext:monitor', screenId: 'dashboard' }],
    locale: 'en',
    t: enT,
  })
  assert.deepEqual(singlePageViewed, { tone: null, summary: '' })
})

test('useMobileNavAttention loads itemStatus doc on demand without Sidebar mounted and keeps Activity Rail conversations icon unpolluted', async () => {
  const docUrls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    docUrls.push(String(input))
    return new Response(
      JSON.stringify({
        key: 'ext:runner/summary',
        value: {
          attentionCount: 1,
          attentionTone: 'warn',
          hasWorking: false,
          terminals: [{ id: 't1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const store = sidebarStore({
    plugins: [{ id: 'ext:runner', name: 'Runner', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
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
          badge: { doc: 'summary', countField: 'attentionCount', toneField: 'attentionTone', dotField: 'hasWorking' },
        },
      },
      {
        pluginId: 'ext:runner',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
          },
        },
      },
    ],
    pluginDocs: {},
  })

  let latest: MobileNavAttentionIndicator = { tone: null, summary: '' }
  function Probe() {
    latest = useMobileNavAttention()
    return e('div', { 'data-tone': latest.tone ?? '' }, latest.summary)
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HelmxExternalStoreContext.Provider, { value: store }, e(Probe)))
    })
    assert.deepEqual(docUrls, ['/api/plugins/ext%3Arunner/docs/summary'])
    assert.equal(latest.tone, 'blocked')
    assert.equal(latest.summary, 'Terminals · Needs Attention')

    // Activity Rail Conversations space icon remains calm (zero cross-space pollution)
    const sidebarHtml = renderSidebar(store)
    assert.ok(!sidebarHtml.includes('rail-space-dot'), 'conversation space icon stays calm when only a plugin screen has attention')

    // Disabling plugin zeroes mobile nav indicator immediately
    await act(async () => {
      store.updateLive((s) => ({ ...s, uiContributions: [], pluginDocs: {} }))
    })
    assert.deepEqual(latest, { tone: null, summary: '' })
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    store.dispose()
  }
})

// ---------------------------------------------------------------------------
// Activity Rail「视图空间」状态灯：非 quickEntry 视图项聚合（工作流等）
// ---------------------------------------------------------------------------

function workflowViewsScenarioStore(overrides: {
  primaryTarget?: TestStoreOverrides['primaryTarget']
  doc?: Record<string, unknown>
  sidebarCollapsed?: boolean
  extraContributions?: PluginUiContribution[]
  extraDocs?: Record<string, unknown>
} = {}): HelmxExternalStore {
  const store = sidebarStore({
    plugins: [
      { id: 'builtin:workflow', name: 'Workflow', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] },
      { id: 'builtin:triggers', name: 'Triggers', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [] },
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
          badge: {
            doc: 'runs-signal',
            countField: 'standaloneRunningCount',
            toneField: 'tone',
          },
        },
      },
      {
        pluginId: 'builtin:workflow',
        surface: 'screen',
        spec: {
          id: 'library',
          label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
          icon: 'workflow',
        },
      },
      {
        pluginId: 'builtin:triggers',
        surface: 'sidebar.item',
        spec: {
          id: 'triggers-manager',
          label: { en: 'Triggers', 'zh-CN': '定时任务' },
          icon: 'clock',
          target: 'screen:builtin:triggers/manager',
          order: 15,
        },
      },
      {
        pluginId: 'builtin:triggers',
        surface: 'screen',
        spec: {
          id: 'manager',
          label: { en: 'Triggers', 'zh-CN': '定时任务' },
          icon: 'clock',
        },
      },
      ...(overrides.extraContributions ?? []),
    ],
    pluginDocs: {
      ...(overrides.doc !== undefined ? { 'builtin:workflow/runs-signal': overrides.doc } : {}),
      ...(overrides.extraDocs ?? {}),
    },
  })
  if (overrides.sidebarCollapsed) {
    store.actions.setSidebarCollapsed(true)
  }
  return store
}

function extractRailSpaceButtons(html: string): string[] {
  return html.match(/<button[^>]*class="rail-btn rail-space-btn[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? []
}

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

  assert.deepEqual(
    buildScreenEntriesAttention({
      entries: [workflowEntry],
      screens,
      pluginDocs: { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' } },
      viewedScreenTargets: [],
      locale: 'en',
    }),
    { tone: 'working', summary: 'Workflow Library' },
  )

  assert.deepEqual(
    buildScreenEntriesAttention({
      entries: [workflowEntry],
      screens,
      pluginDocs: { 'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'warn' } },
      viewedScreenTargets: [],
      locale: 'en',
    }),
    { tone: 'blocked', summary: 'Workflow Library' },
  )

  assert.deepEqual(
    buildScreenEntriesAttention({
      entries: [workflowEntry],
      screens,
      pluginDocs: { 'builtin:workflow/runs-signal': { standaloneRunningCount: 0, tone: 'neutral' } },
      viewedScreenTargets: [],
      locale: 'en',
    }),
    { tone: null, summary: '' },
  )

  assert.deepEqual(
    buildScreenEntriesAttention({
      entries: [workflowEntry, monitorEntry],
      screens,
      pluginDocs: {
        'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' },
        'ext:monitor/alerts': { count: 2, tone: 'error', summary: '2 alerts' },
      },
      viewedScreenTargets: [],
      locale: 'en',
    }),
    { tone: 'failed', summary: 'Workflow Library · Monitor · 2 alerts' },
  )

  // Viewing workflow library excludes it while preserving other unviewed views
  assert.deepEqual(
    buildScreenEntriesAttention({
      entries: [workflowEntry, monitorEntry],
      screens,
      pluginDocs: {
        'builtin:workflow/runs-signal': { standaloneRunningCount: 1, tone: 'accent' },
        'ext:monitor/alerts': { count: 1, tone: 'warn', summary: '1 warning' },
      },
      viewedScreenTargets: [{ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }],
      locale: 'en',
    }),
    { tone: 'blocked', summary: 'Monitor · 1 warning' },
  )
})

test('Sidebar renders the views space rail StatusLight when a views-space screen (e.g. workflow) is running outside the views space or collapsed', () => {
  // 1. In conversations space while a standalone workflow is running -> views space icon lights working, conversations stays calm
  const inConvHtml = renderSidebar(
    workflowViewsScenarioStore({ doc: { standaloneRunningCount: 1, tone: 'accent' } }),
  )
  const [convBtn, viewsBtn, settingsBtn] = extractRailSpaceButtons(inConvHtml)
  assert.ok(convBtn !== undefined && !convBtn.includes('rail-space-dot'), 'conversations space stays calm')
  assert.ok(settingsBtn !== undefined && !settingsBtn.includes('rail-space-dot'), 'settings space stays calm')
  assert.ok(
    viewsBtn !== undefined &&
      viewsBtn.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-working rail-space-dot" data-tone="working" aria-hidden="true"'),
    `views rail button renders the working StatusLight when workflow is running (got: ${viewsBtn})`,
  )
  assert.ok(
    viewsBtn.includes('aria-label="Views space · Workflow Library"'),
    `views rail button carries the active view summary in aria-label (got: ${viewsBtn})`,
  )

  // 2. Workflow awaiting approval -> yellow blocked dot on views space icon
  const blockedHtml = renderSidebar(
    workflowViewsScenarioStore({ doc: { standaloneRunningCount: 1, tone: 'warn' } }),
  )
  const [, blockedViewsBtn] = extractRailSpaceButtons(blockedHtml)
  assert.ok(
    blockedViewsBtn !== undefined &&
      blockedViewsBtn.includes('class="helmx-status-light helmx-status-light-sm helmx-status-light-blocked rail-space-dot" data-tone="blocked" aria-hidden="true"'),
    'views rail button switches to blocked tone when workflow awaits approval',
  )

  // 3. Expanded in views space (viewing triggers) -> omits duplicate rail dot because ViewNavGroup is visible beside it
  const expandedViewsHtml = renderSidebar(
    workflowViewsScenarioStore({
      primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
      doc: { standaloneRunningCount: 1, tone: 'accent' },
    }),
  )
  const [, expandedViewsBtn] = extractRailSpaceButtons(expandedViewsHtml)
  assert.ok(expandedViewsBtn !== undefined && !expandedViewsBtn.includes('rail-space-dot'), 'expanded views space omits duplicate rail dot')

  // 4. Collapsed in views space while viewing another view (triggers) -> collapsed-only dot lights on views rail button
  const collapsedOtherViewHtml = renderSidebar(
    workflowViewsScenarioStore({
      primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
      doc: { standaloneRunningCount: 1, tone: 'accent' },
      sidebarCollapsed: true,
    }),
  )
  const [, collapsedViewsBtn] = extractRailSpaceButtons(collapsedOtherViewHtml)
  assert.ok(
    collapsedViewsBtn !== undefined &&
      collapsedViewsBtn.includes('rail-space-dot rail-space-dot-collapsed-only" data-tone="working" aria-hidden="true"'),
    'collapsed views space surfaces the collapsed-only StatusLight for unviewed running views',
  )

  // 5. Collapsed in views space while actively viewing Workflow Library itself -> excluded (already in view)
  const collapsedSelfViewHtml = renderSidebar(
    workflowViewsScenarioStore({
      primaryTarget: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' },
      doc: { standaloneRunningCount: 1, tone: 'accent' },
      sidebarCollapsed: true,
    }),
  )
  const [, selfViewsBtn] = extractRailSpaceButtons(collapsedSelfViewHtml)
  assert.ok(selfViewsBtn !== undefined && !selfViewsBtn.includes('rail-space-dot'), 'viewing the only running view keeps views rail dot calm')

  // 6. Quiet doc -> zero dot residue
  const quietHtml = renderSidebar(
    workflowViewsScenarioStore({ doc: { standaloneRunningCount: 0, tone: 'neutral' } }),
  )
  assert.ok(!quietHtml.includes('rail-space-dot'), 'no rail-space-dot when views are quiet')
})

test('Sidebar loads views-space badge docs on demand even outside views space, handles split collapse & plugin sidebar claim, and clears on plugin disable', async () => {
  const docUrls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    docUrls.push(String(input))
    return new Response(
      JSON.stringify({
        key: 'builtin:workflow/runs-signal',
        value: { rev: 1, runningCount: 1, standaloneRunningCount: 1, tone: 'accent', updatedAt: 1000 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const store = workflowViewsScenarioStore({
    primaryTarget: { kind: 'conversation', conversationId: 50 },
    doc: undefined, // not preloaded: ActivityRail's useViewsSpaceAttention must discover and load it even though ViewNavGroup is not mounted
  })

  function ClaimPluginSidebar({ active }: { active: boolean }) {
    const setClaim = useScreenSidebarSlot()?.setClaim
    React.useEffect(() => {
      if (setClaim === undefined) return
      setClaim(active ? { pluginId: 'builtin:triggers', title: 'Triggers Sidebar' } : null)
      return () => setClaim(null)
    }, [active, setClaim])
    return null
  }

  let claimActive = false
  function Harness() {
    return e(
      HelmxExternalStoreContext.Provider,
      { value: store },
      e(
        ScreenSidebarSlotProvider,
        null,
        e(ClaimPluginSidebar, { active: claimActive }),
        e(Sidebar),
      ),
    )
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(Harness))
    })
    assert.deepEqual(docUrls, ['/api/plugins/builtin%3Aworkflow/docs/runs-signal'])
    const getViewsBtn = (): HTMLButtonElement | null => {
      const buttons = container.querySelectorAll<HTMLButtonElement>('.rail-space-btn')
      return buttons[1] ?? null
    }
    assert.ok(
      getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null,
      'views rail icon lights up in conversations space once runs-signal loads',
    )

    // Opening workflow library in right split pane brings it into view -> views rail dot clears; collapsing right split restores it
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' }, { split: true })
    })
    assert.ok(
      getViewsBtn()?.querySelector('.rail-space-dot') === null,
      'views rail dot clears while workflow library is visible in right split',
    )
    await act(async () => {
      store.actions.collapseRightStage()
    })
    assert.ok(
      getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null,
      'collapsing right split restores views rail dot because workflow library is out of view again',
    )

    // Entering views space on triggers with a plugin sidebar claim hiding ViewNavGroup -> views rail dot surfaces running workflow
    claimActive = true
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' })
      root?.render(e(Harness))
    })
    assert.ok(
      getViewsBtn()?.querySelector('.rail-space-dot[data-tone="working"]') !== null,
      'views rail dot remains visible when another plugin sidebar hides ViewNavGroup',
    )

    // Disabling workflow plugin zeroes views rail dot immediately
    await act(async () => {
      store.updateLive((s) => ({
        ...s,
        uiContributions: s.uiContributions.filter((c) => c.pluginId !== 'builtin:workflow'),
        pluginDocs: {},
      }))
    })
    assert.ok(
      getViewsBtn()?.querySelector('.rail-space-dot') === null,
      'disabling the plugin leaves no phantom views rail dot',
    )
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    store.dispose()
  }
})
