/**
 * Pure unit tests for Global Activity Overview models:
 * `screen-status-model.ts`, `quiet-notify-model.ts`, `attention-model.ts`,
 * `workspace-tabs-model.ts`, and `activity-model.ts`.
 */
import assert from 'node:assert/strict'
import { shellProfiles } from './helpers/shell-catalog.js'
import { describe, test } from 'vitest'
import type { ScreenSpec } from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { QualifiedUiSpec, ResolvedTarget } from '../src/lib/types.js'
import {
  buildGlobalActivityOmniboxItems,
  buildGlobalActivitySummary,
  collectGlobalActivityDocRefs,
  resolveActivityItemNavigationAction,
  resolveTabsButtonStatusLight,
} from '../src/shell/activity-model.js'
import { buildScreenEntriesAttention, collectMobileNavAttentionDocs } from '../src/shell/attention-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  collectScreenItemStatusDocs,
  composeScreenItemNotification,
  resolveScreenItemActivitySnapshot,
} from '../src/shell/quiet-notify-model.js'
import {
  collectExcludedScreenItemIds,
  collectScreenActivityDocs,
  resolveScreenActivityItems,
  resolveScreenActivitySource,
  resolveScreenAggregateDocStatus,
} from '../src/shell/screen-status-model.js'
import {
  buildWorkspaceTabItem,
  collectMissingWorkspaceTabStatusDocs,
  collectScreenItemStatusDocKeys,
} from '../src/shell/workspace-tabs-model.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const EMPTY_BG: ConversationBackgroundIndex = new Map()
const PROFILES = shellProfiles()

const TERMINAL_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:terminal',
  spec: {
    id: 'workspace',
    label: { en: 'Terminals', 'zh-CN': '终端' },
    icon: 'terminal',
    workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' } },
  },
}
const WORKFLOW_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:workflow',
  spec: {
    id: 'library',
    label: { en: 'Workflows', 'zh-CN': '工作流' },
    icon: 'git-branch',
    activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false },
  },
}
const PORT_FORWARD_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:port-forward',
  spec: {
    id: 'main',
    label: { en: 'Port Forwards', 'zh-CN': '端口映射' },
    icon: 'network',
    activity: { doc: 'activity', itemsField: 'items', itemParam: 'edit', quietNotify: false },
  },
}
const EXTERNAL_OPT_IN_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'ext:deploy',
  spec: {
    id: 'board',
    label: { en: 'Deployments', 'zh-CN': '部署' },
    icon: 'rocket',
    activity: { doc: 'status', itemsField: 'jobs', itemParam: 'job', defaultParams: { tab: 'active' }, quietNotify: true },
  },
}
const ALL_PLUGINS = ['builtin:terminal', 'builtin:workflow', 'builtin:port-forward', 'ext:deploy'].map((id) =>
  makePlugin({ id, enabled: true, status: 'active' }),
)

const buildSummary = (overrides: Partial<Parameters<typeof buildGlobalActivitySummary>[0]> = {}) =>
  buildGlobalActivitySummary({
    conversations: [],
    background: EMPTY_BG,
    profiles: PROFILES,
    plugins: ALL_PLUGINS,
    screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN],
    pluginDocs: {},
    locale: 'en',
    t: enT,
    ...overrides,
  })

describe('screen-status-model & quiet-notify-model ScreenSpec.activity alignment', () => {
  test('resolveScreenActivitySource & resolveScreenActivityItems unify itemStatus/activity, reject prototype keys, and exclude calm tones', () => {
    const termSrc = resolveScreenActivitySource(TERMINAL_SCREEN.spec)!
    assert.ok(termSrc.kind === 'itemStatus' && termSrc.quietNotify === true && termSrc.itemParam === 'id')
    const wfSrc = resolveScreenActivitySource(WORKFLOW_SCREEN.spec)!
    assert.ok(wfSrc.kind === 'activity' && wfSrc.quietNotify === false && wfSrc.itemParam === 'run')
    assert.deepEqual(wfSrc.defaultParams, { tab: 'runs' })

    assert.deepEqual(collectScreenActivityDocs([TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN]), [
      { pluginId: 'builtin:terminal', doc: 'summary' },
      { pluginId: 'builtin:workflow', doc: 'runs-signal' },
      { pluginId: 'builtin:port-forward', doc: 'activity' },
    ])

    const unsafeParams = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"bad","view":"logs"}')
    const items = resolveScreenActivityItems({
      screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN],
      pluginDocs: {
        'builtin:terminal/summary': {
          terminals: [
            { id: 't1', title: 'dev-shell', subtitle: 'node-gpu', statusTone: 'working' },
            { id: 't2', title: 'idle-shell', statusTone: 'idle' },
            { id: 't3', title: 'aborted-shell', statusTone: 'aborted' },
            { id: 't1', title: 'duplicate-ignored', statusTone: 'failed' },
          ],
        },
        'builtin:workflow/runs-signal': {
          activityItems: [{
            id: 'run-42',
            title: { en: 'Nightly build', 'zh-CN': '夜间构建' },
            subtitle: { en: 'Awaiting deploy', 'zh-CN': '等待部署' },
            statusTone: 'blocked',
            statusLabel: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
            params: unsafeParams,
          }],
        },
      },
      locale: 'zh-CN',
    })
    assert.equal(items.length, 2)
    assert.ok(items[0]!.itemId === 't1' && items[0]!.subtitle === 'node-gpu')
    assert.deepEqual(items[0]!.target, { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 't1' } })
    assert.ok(items[1]!.title === '夜间构建' && items[1]!.subtitle === '等待部署' && items[1]!.statusLabel === '等待审批')
    assert.deepEqual(items[1]!.target, {
      kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'run-42', view: 'logs' },
    })
    assert.equal(Object.hasOwn(items[1]!.target.params!, '__proto__'), false)
    assert.equal(Object.hasOwn(items[1]!.target.params!, 'constructor'), false)
  })

  test('collectExcludedScreenItemIds honors defaultParams for ScreenSpec.activity', () => {
    const wfSrc = resolveScreenActivitySource(WORKFLOW_SCREEN.spec)!
    const check = (params: Record<string, string>) =>
      collectExcludedScreenItemIds('builtin:workflow', 'library', wfSrc, [
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params },
      ])

    const onDrawer = check({ tab: 'runs', run: 'r1' })
    for (const [result, wholeScreenViewed, excluded] of [
      [check({ tab: 'definitions' }), false, []], [check({ tab: 'runs' }), true, []], [onDrawer, false, ['r1']],
    ] as const) {
      assert.equal(result.wholeScreenViewed, wholeScreenViewed)
      assert.deepEqual([...result.excludedItemIds], excluded)
    }

    const agg = resolveScreenAggregateDocStatus(
      'builtin:workflow',
      wfSrc,
      {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'r1', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '失败' } },
            { id: 'r2', statusTone: 'working', statusLabel: { en: 'Running', 'zh-CN': '运行中' } },
          ],
        },
      },
      'en',
      { excludedItemIds: onDrawer.excludedItemIds },
    )
    assert.ok(agg.statusTone === 'working' && agg.activeCount === 1)
  })

  test('quiet-notify gates strictly on source.quietNotify === true and supports multi-param external plugins', () => {
    const screens = [TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN, EXTERNAL_OPT_IN_SCREEN]
    assert.deepEqual(collectScreenItemStatusDocs(screens), [
      { pluginId: 'builtin:terminal', doc: 'summary' },
      { pluginId: 'ext:deploy', doc: 'status' },
    ])

    const snapshot = resolveScreenItemActivitySnapshot({
      screens,
      pluginDocs: {
        'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', statusTone: 'failed' }] },
        'builtin:port-forward/activity': { items: [{ id: 'pf1', statusTone: 'failed' }] },
        'ext:deploy/status': {
          jobs: [{ id: 'j-9', title: { en: 'Prod rollout', 'zh-CN': '生产发布' }, statusTone: 'done', statusLabel: { en: 'Healthy', 'zh-CN': '已就绪' }, params: { env: 'prod' } }],
        },
      },
    })
    assert.ok(!snapshot.declaredDocKeys.has('builtin:workflow/runs-signal') && !snapshot.declaredDocKeys.has('builtin:port-forward/activity') && snapshot.items.size === 1)

    const draft = composeScreenItemNotification({ item: snapshot.items.get('ext:deploy/board:j-9')!, tone: 'done', locale: 'zh-CN', t: zhT })
    assert.ok(draft.title === '部署 已完成' && draft.body === '生产发布 · 已就绪')
    assert.deepEqual(draft.target, { kind: 'screen', pluginId: 'ext:deploy', screenId: 'board', params: { tab: 'active', job: 'j-9', env: 'prod' } })
  })

  test('attention-model and workspace-tabs-model consult ScreenSpec.activity before sidebar badge fallback', () => {
    const screens = [WORKFLOW_SCREEN, PORT_FORWARD_SCREEN]
    const entries = [
      { pluginId: 'builtin:workflow', label: 'Workflows', target: { kind: 'screen' as const, pluginId: 'builtin:workflow', screenId: 'library' } },
      { pluginId: 'builtin:port-forward', label: 'Port Forwards', target: { kind: 'screen' as const, pluginId: 'builtin:port-forward', screenId: 'main' } },
    ]
    assert.deepEqual(collectMobileNavAttentionDocs(entries, screens), [
      { pluginId: 'builtin:workflow', doc: 'runs-signal' },
      { pluginId: 'builtin:port-forward', doc: 'activity' },
    ])

    const attention = buildScreenEntriesAttention({
      entries,
      screens,
      pluginDocs: {
        'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', statusTone: 'working', statusLabel: 'Running' }] },
        'builtin:port-forward/activity': { items: [{ id: 'pf1', statusTone: 'failed', statusLabel: 'Listen failed' }] },
      },
      viewedScreenTargets: [{ kind: 'screen', pluginId: 'builtin:port-forward', screenId: 'main', params: { edit: 'pf1' } }],
      locale: 'en',
    })
    assert.ok(attention.tone === 'working' && attention.summary.includes('Workflows'))

    const docKeys = collectScreenItemStatusDocKeys(screens)
    assert.ok(docKeys.has('builtin:workflow/runs-signal') && docKeys.has('builtin:port-forward/activity'))
    assert.deepEqual(collectMissingWorkspaceTabStatusDocs([{ key: 'screen:builtin:workflow/library', label: 'Workflows' }], screens, {}), [
      { pluginId: 'builtin:workflow', doc: 'runs-signal' },
    ])

    const tabItem = buildWorkspaceTabItem(
      'screen:builtin:workflow/library',
      {
        conversations: [], plugins: ALL_PLUGINS, pluginsLoaded: true,
        groupedUi: { screens, sidebarItems: [] },
        pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', statusTone: 'blocked', statusLabel: 'Awaiting approval' }] } },
        profiles: PROFILES, locale: 'en', t: enT,
      },
      false,
    )
    assert.ok(tabItem.statusTone === 'blocked' && tabItem.statusLabel === 'Awaiting approval')
  })
})

describe('activity-model pure aggregation', () => {
  test('progress in a root or child updates the preview time without moving the tree', () => {
    for (const [rootTime, childTime] of [[10, 20], [40, 20], [40, 50]] as const) {
      const summary = buildSummary({ conversations: [
        makeConversation(9, { status: 'working', createdAt: 1, updatedAt: rootTime }),
        makeConversation(8, { status: 'working', createdAt: 2, updatedAt: 30 }),
        makeConversation(10, { status: 'working', createdAt: 2, updatedAt: 30 }),
        makeConversation(11, { parentConversationId: 9, status: 'working', createdAt: 3, updatedAt: childTime }),
      ] })
      assert.deepEqual(summary.items.map(item => item.id), ['conv:10', 'conv:8', 'conv:9'])
      assert.equal(summary.items[2]!.updatedAt, Math.max(rootTime, childTime))
    }
  })

  test('a change within the attention group preserves creation order and raises the signal', () => {
    for (const status of ['working', 'blocked', 'error'] as const) {
      const summary = buildSummary({ conversations: [
        makeConversation(1, { createdAt: 1, status }),
        makeConversation(2, { createdAt: 2, status: 'blocked' }),
      ] })
      assert.deepEqual(summary.groups.map(group => group.items.map(item => item.id)),
        status === 'working' ? [['conv:2'], ['conv:1']] : [['conv:2', 'conv:1']])
      assert.equal(summary.highestTone, status === 'error' ? 'failed' : 'blocked')
      assert.equal(summary.unviewedTone, summary.highestTone)
    }
  })

  test('aggregates root trees + plugin items with strict bucket order, helmx silence, disabled-plugin hiding, and dedup', () => {
    const plugins = [
      makePlugin({ id: 'builtin:terminal', enabled: true, status: 'active' }),
      makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }),
      makePlugin({ id: 'builtin:port-forward', enabled: false, status: 'disabled' }),
    ]
    const summary = buildSummary({
      conversations: [
        makeConversation(10, { title: 'Refactor shell', profileId: 'coder', status: 'working', updatedAt: 1000 }),
        makeConversation(11, { title: 'Subtask approval', profileId: 'coder', parentConversationId: 10, status: 'blocked', pendingAskCount: 1, updatedAt: 2000 }),
        makeConversation(12, { title: 'Finished report', profileId: 'assistant', status: 'done', unread: true, updatedAt: 1500 }),
        makeConversation(13, { title: 'Cron heartbeat', profileId: 'assistant', ownedBy: 'helmx', status: 'working', updatedAt: 3000 }),
        makeConversation(14, { title: 'Cron failed job', profileId: 'assistant', ownedBy: 'helmx', status: 'error', lastError: 'Connection refused', updatedAt: 2500 }),
      ],
      plugins,
      pluginDocs: {
        'builtin:terminal/summary': {
          terminals: [
            { id: 't1', title: 'build-watch', subtitle: 'remote-box', statusTone: 'working' },
            { id: 't2', title: 'idle-term', statusTone: 'idle' },
          ],
        },
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'r1', title: 'Deploy staging', statusTone: 'done', subtitle: 'Deployed v2.4' },
            { id: 'r-dup', title: 'Bound run', statusTone: 'working', conversationId: 10 },
          ],
        },
        'builtin:port-forward/activity': { items: [{ id: 'pf1', title: 'db-tunnel', statusTone: 'failed' }] },
      },
      openTabKeys: new Set(['c/11', 'screen:builtin:terminal/workspace?id=t1']),
    })

    assert.deepEqual(summary.counts, { total: 5, needsAttention: 2, unreadDone: 2, running: 1 })
    assert.equal(summary.highestTone, 'failed')
    assert.deepEqual(summary.groups.map((g) => g.bucket), ['needs_attention', 'running', 'unread_done'])
    assert.deepEqual(summary.items.map((i) => i.id), [
      'conv:14', 'conv:10', 'plugin:builtin:terminal/workspace:t1', 'conv:12', 'plugin:builtin:workflow/library:r1',
    ])

    const conv10 = summary.items.find((i) => i.id === 'conv:10')!
    assert.deepEqual(conv10.target, { kind: 'conversation', conversationId: 11 })
    assert.ok(conv10.openTabKey === 'c/11' && conv10.metaText === '#10')
    assert.equal(summary.items.some((i) => i.id === 'conv:13'), false)
    assert.equal(summary.items[0]!.detail, 'Connection refused')
    assert.equal(collectGlobalActivityDocRefs([TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN], plugins).some((r) => r.pluginId === 'builtin:port-forward'), false)
  })

  test('quiet foreground work keeps the size of its active subtree visible', () => {
    const summary = buildSummary({ conversations: [
      makeConversation(1, { status: 'working', quiet: true }),
      ...[2, 3].map(id => makeConversation(id, { parentConversationId: 1, status: 'working' })),
    ] })
    assert.equal(summary.items[0]?.detail, '2 sub-conversations active')
  })

  test('a viewed failure keeps its row while the unviewed indicator reflects the quiet worker', () => {
    const summary = buildSummary({ conversations: [
      makeConversation(1, { status: 'error' }),
      makeConversation(2, { parentConversationId: 1, status: 'working', quiet: true }),
    ], viewedConversationIds: new Set([1]) })
    assert.equal(summary.highestTone, 'failed')
    assert.equal(summary.unviewedTone, 'working')
    assert.match(summary.unviewedSummaryText, /running/i)
  })

  test('member-level isViewed hides unread_done optimistically and drives unviewedTone without hiding running/needs_attention', () => {
    const summary = buildSummary({
      conversations: [makeConversation(1, { title: 'Working chat', status: 'working', updatedAt: 100 })],
      screens: [WORKFLOW_SCREEN, PORT_FORWARD_SCREEN],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'r-done', title: 'Completed run', statusTone: 'done' },
            { id: 'r-run', title: 'Running run', statusTone: 'working' },
          ],
        },
        'builtin:port-forward/activity': { items: [{ id: 'pf-err', title: 'API tunnel', statusTone: 'failed' }] },
      },
      viewedConversationIds: new Set([1]),
      viewedScreenTargets: [
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'r-done' } },
        { kind: 'screen', pluginId: 'builtin:port-forward', screenId: 'main', params: { edit: 'pf-err' } },
      ],
    })
    assert.equal(summary.items.some((i) => i.id === 'plugin:builtin:workflow/library:r-done'), false)
    assert.equal(summary.items.some((i) => i.id === 'plugin:builtin:port-forward/main:pf-err'), true)
    assert.equal(summary.items.some((i) => i.id === 'conv:1'), true)
    assert.ok(summary.highestTone === 'failed' && summary.unviewedTone === 'working')
  })

  test('resolveActivityItemNavigationAction, resolveTabsButtonStatusLight, buildGlobalActivityOmniboxItems, and single-page openTabKey matching', () => {
    const wfTarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'run-2' } }
    const tabs = {
      targetByKey: {
        'c/10': { kind: 'conversation' as const, conversationId: 10 },
        'screen:builtin:workflow/library': { kind: 'screen' as const, pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'run-1' } },
      },
    }
    assert.deepEqual(resolveActivityItemNavigationAction({ openTabKey: 'c/10', target: { kind: 'conversation', conversationId: 10 } }, tabs), { kind: 'activate-tab', tabKey: 'c/10' })
    assert.deepEqual(resolveActivityItemNavigationAction({ openTabKey: 'screen:builtin:workflow/library', target: wfTarget }, tabs), { kind: 'open-target', target: wfTarget })
    assert.deepEqual(resolveActivityItemNavigationAction({ openTabKey: 'c/10', target: { kind: 'conversation', conversationId: 10 } }, tabs, { split: true }), { kind: 'open-split', target: { kind: 'conversation', conversationId: 10 } })

    assert.equal(resolveTabsButtonStatusLight(null, { unviewedTone: null, unviewedSummaryText: '' }), null)
    assert.deepEqual(
      resolveTabsButtonStatusLight({ statusTone: 'working', statusLabel: 'Running' }, { unviewedTone: 'blocked', unviewedSummaryText: '1 need attention' }),
      { statusTone: 'blocked', statusLabel: '1 need attention' },
    )
    assert.deepEqual(
      resolveTabsButtonStatusLight({ statusTone: 'failed', statusLabel: 'Error' }, { unviewedTone: 'done', unviewedSummaryText: '1 unread completed' }),
      { statusTone: 'failed', statusLabel: 'Error' },
    )

    const omniboxItems = buildGlobalActivityOmniboxItems(buildSummary({
      conversations: [makeConversation(1, { title: 'Active chat', status: 'working' })],
      screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN],
      pluginDocs: {
        'builtin:terminal/summary': {
          terminals: [
            { id: 't-open', title: 'Open term', statusTone: 'working' },
            { id: 't-closed', title: 'Unopened term', statusTone: 'blocked', statusLabel: 'Needs confirmation' },
          ],
        },
        'builtin:workflow/runs-signal': { activityItems: [{ id: 'r-1', title: 'Nightly sync', statusTone: 'failed', subtitle: 'Timeout' }] },
      },
      openTabKeys: new Set(['screen:builtin:terminal/workspace?id=t-open']),
    }))
    assert.deepEqual(omniboxItems.map((i) => i.id), [
      'activity:plugin:builtin:workflow/library:r-1',
      'activity:plugin:builtin:terminal/workspace:t-closed',
    ])
    assert.ok(omniboxItems[0]!.scope === 'pages' && omniboxItems[0]!.kind === 'resource' && omniboxItems[0]!.workspaceTabStatusTone === 'failed')
    assert.ok(omniboxItems[0]!.searchTerms.aliases?.includes('failed'))
    assert.equal(omniboxItems[1]!.workspaceTabKey, 'screen:builtin:terminal/workspace?id=t-closed')

    // Single-page openTabKey matching
    const baseKey = 'screen:builtin:workflow/library'
    const wfDocs = {
      'builtin:workflow/runs-signal': {
        activityItems: [
          { id: 'run-a', title: 'Deploy Check', statusTone: 'working' },
          { id: 'run-b', title: 'Nightly Report', statusTone: 'failed', subtitle: 'Exit 1' },
        ],
      },
    }
    const workflow = { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' } as const
    for (const [target, openA, results] of [
      [workflow, null, ['run-b', 'run-a']],
      [{ ...workflow, params: { tab: 'runs', run: 'run-a' } }, baseKey, ['run-b']],
    ] as const) {
      const summary = buildSummary({ screens: [WORKFLOW_SCREEN], pluginDocs: wfDocs,
        openTabKeys: new Set([baseKey]), openTabTargetsByKey: { [baseKey]: target } })
      const key = (id: string) => summary.items.find(i => i.id.endsWith(`:${id}`))!.openTabKey
      assert.deepEqual([key('run-a'), key('run-b')], [openA, null])
      const items = buildGlobalActivityOmniboxItems(summary)
      assert.deepEqual(items.map(item => item.id), results.map(id => `activity:plugin:builtin:workflow/library:${id}`))
      assert.ok(items.every(item => item.workspaceTabKey === undefined))
    }
  })
})
