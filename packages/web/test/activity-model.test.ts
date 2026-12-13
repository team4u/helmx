/**
 * Pure unit tests for Global Activity Overview models:
 * - `screen-status-model.ts` (`ScreenSpec.activity` + `workspaceTabs.itemStatus` unification,
 *   safe deep-link param merging, `defaultParams`-aware viewport exclusion);
 * - `quiet-notify-model.ts` (`quietNotify` opt-in gating & multi-param deep links);
 * - `attention-model.ts` & `workspace-tabs-model.ts` (`ScreenSpec.activity` alignment);
 * - `activity-model.ts` (buckets, sorting, dedup, `ownedBy === 'helmx'`, disabled plugins,
 *   optimistic unread clear, open vs activate, mobile Tabs status light, Omnibox unopened items).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { Profile, ScreenSpec } from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { QualifiedUiSpec, ResolvedTarget } from '../src/lib/types.js'
import {
  buildGlobalActivityOmniboxItems,
  buildGlobalActivitySummary,
  collectGlobalActivityDocRefs,
  resolveActivityItemNavigationAction,
  resolveTabsButtonStatusLight,
} from '../src/shell/activity-model.js'
import {
  buildScreenEntriesAttention,
  collectMobileNavAttentionDocs,
} from '../src/shell/attention-model.js'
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
  type WorkspaceTabsCatalog,
} from '../src/shell/workspace-tabs-model.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const EMPTY_BG: ConversationBackgroundIndex = new Map()

const PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]

const TERMINAL_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:terminal',
  spec: {
    id: 'workspace',
    label: { en: 'Terminals', 'zh-CN': '终端' },
    icon: 'terminal',
    workspaceTabs: {
      keyParams: ['id'],
      requiredKeyParams: ['id'],
      itemIcon: 'terminal',
      itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
    },
  },
}

const WORKFLOW_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:workflow',
  spec: {
    id: 'library',
    label: { en: 'Workflows', 'zh-CN': '工作流' },
    icon: 'git-branch',
    activity: {
      doc: 'runs-signal',
      itemsField: 'activityItems',
      itemParam: 'run',
      defaultParams: { tab: 'runs' },
      quietNotify: false,
    },
  },
}

const PORT_FORWARD_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:port-forward',
  spec: {
    id: 'main',
    label: { en: 'Port Forwards', 'zh-CN': '端口映射' },
    icon: 'network',
    activity: {
      doc: 'activity',
      itemsField: 'items',
      itemParam: 'edit',
      quietNotify: false,
    },
  },
}

const EXTERNAL_OPT_IN_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'ext:deploy',
  spec: {
    id: 'board',
    label: { en: 'Deployments', 'zh-CN': '部署' },
    icon: 'rocket',
    activity: {
      doc: 'status',
      itemsField: 'jobs',
      itemParam: 'job',
      defaultParams: { tab: 'active' },
      quietNotify: true,
    },
  },
}

const ALL_PLUGINS = [
  makePlugin({ id: 'builtin:terminal', enabled: true, status: 'active' }),
  makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }),
  makePlugin({ id: 'builtin:port-forward', enabled: true, status: 'active' }),
  makePlugin({ id: 'ext:deploy', enabled: true, status: 'active' }),
]

describe('screen-status-model & quiet-notify-model ScreenSpec.activity alignment', () => {
  test('resolveScreenActivitySource & resolveScreenActivityItems unify itemStatus and activity, reject prototype keys, and exclude calm tones', () => {
    const termSource = resolveScreenActivitySource(TERMINAL_SCREEN.spec)!
    assert.equal(termSource.kind, 'itemStatus')
    assert.equal(termSource.quietNotify, true)
    assert.equal(termSource.itemParam, 'id')

    const wfSource = resolveScreenActivitySource(WORKFLOW_SCREEN.spec)!
    assert.equal(wfSource.kind, 'activity')
    assert.equal(wfSource.quietNotify, false)
    assert.equal(wfSource.itemParam, 'run')
    assert.deepEqual(wfSource.defaultParams, { tab: 'runs' })

    const docs = collectScreenActivityDocs([TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN])
    assert.deepEqual(docs, [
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
          activityItems: [
            {
              id: 'run-42',
              title: { en: 'Nightly build', 'zh-CN': '夜间构建' },
              subtitle: { en: 'Awaiting deploy', 'zh-CN': '等待部署' },
              statusTone: 'blocked',
              statusLabel: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
              params: unsafeParams,
            },
          ],
        },
      },
      locale: 'zh-CN',
    })

    assert.equal(items.length, 2)
    assert.equal(items[0]!.itemId, 't1')
    assert.equal(items[0]!.subtitle, 'node-gpu')
    assert.deepEqual(items[0]!.target, {
      kind: 'screen',
      pluginId: 'builtin:terminal',
      screenId: 'workspace',
      params: { id: 't1' },
    })

    assert.equal(items[1]!.title, '夜间构建')
    assert.equal(items[1]!.subtitle, '等待部署')
    assert.equal(items[1]!.statusLabel, '等待审批')
    assert.deepEqual(items[1]!.target, {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { tab: 'runs', run: 'run-42', view: 'logs' },
    })
    assert.equal(Object.hasOwn(items[1]!.target.params!, '__proto__'), false)
    assert.equal(Object.hasOwn(items[1]!.target.params!, 'constructor'), false)
  })

  test('collectExcludedScreenItemIds honors defaultParams for ScreenSpec.activity (viewing Definitions does not hide Runs)', () => {
    const wfSource = resolveScreenActivitySource(WORKFLOW_SCREEN.spec)!

    // Viewing Workflow Definitions (no tab=runs): must NOT hide active/unread Runs
    const onDefinitions = collectExcludedScreenItemIds('builtin:workflow', 'library', wfSource, [
      { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'definitions' } },
    ])
    assert.equal(onDefinitions.wholeScreenViewed, false)
    assert.equal(onDefinitions.excludedItemIds.size, 0)

    // Viewing Workflow Runs list (tab=runs, no run param): wholeScreenViewed = true
    const onRunsList = collectExcludedScreenItemIds('builtin:workflow', 'library', wfSource, [
      { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs' } },
    ])
    assert.equal(onRunsList.wholeScreenViewed, true)
    assert.equal(onRunsList.excludedItemIds.size, 0)

    // Viewing specific run drawer (tab=runs&run=r1): member-level exclusion of r1 only
    const onRunDrawer = collectExcludedScreenItemIds('builtin:workflow', 'library', wfSource, [
      { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'r1' } },
    ])
    assert.equal(onRunDrawer.wholeScreenViewed, false)
    assert.deepEqual([...onRunDrawer.excludedItemIds], ['r1'])

    const agg = resolveScreenAggregateDocStatus(
      'builtin:workflow',
      wfSource,
      {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'r1', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '失败' } },
            { id: 'r2', statusTone: 'working', statusLabel: { en: 'Running', 'zh-CN': '运行中' } },
          ],
        },
      },
      'en',
      { excludedItemIds: onRunDrawer.excludedItemIds },
    )
    assert.equal(agg.statusTone, 'working')
    assert.equal(agg.activeCount, 1)
  })

  test('quiet-notify gates strictly on source.quietNotify === true and supports multi-param external plugins', () => {
    const docs = collectScreenItemStatusDocs([
      TERMINAL_SCREEN,
      WORKFLOW_SCREEN,
      PORT_FORWARD_SCREEN,
      EXTERNAL_OPT_IN_SCREEN,
    ])
    assert.deepEqual(docs, [
      { pluginId: 'builtin:terminal', doc: 'summary' },
      { pluginId: 'ext:deploy', doc: 'status' },
    ])

    const snapshot = resolveScreenItemActivitySnapshot({
      screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN, EXTERNAL_OPT_IN_SCREEN],
      pluginDocs: {
        'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', statusTone: 'failed' }] },
        'builtin:port-forward/activity': { items: [{ id: 'pf1', statusTone: 'failed' }] },
        'ext:deploy/status': {
          jobs: [
            {
              id: 'j-9',
              title: { en: 'Prod rollout', 'zh-CN': '生产发布' },
              statusTone: 'done',
              statusLabel: { en: 'Healthy', 'zh-CN': '已就绪' },
              params: { env: 'prod' },
            },
          ],
        },
      },
    })
    assert.equal(snapshot.declaredDocKeys.has('builtin:workflow/runs-signal'), false)
    assert.equal(snapshot.declaredDocKeys.has('builtin:port-forward/activity'), false)
    assert.equal(snapshot.items.size, 1)

    const job = snapshot.items.get('ext:deploy/board:j-9')!
    const draft = composeScreenItemNotification({ item: job, tone: 'done', locale: 'zh-CN', t: zhT })
    assert.equal(draft.title, '部署 已完成')
    assert.equal(draft.body, '生产发布 · 已就绪')
    assert.deepEqual(draft.target, {
      kind: 'screen',
      pluginId: 'ext:deploy',
      screenId: 'board',
      params: { tab: 'active', job: 'j-9', env: 'prod' },
    })
  })

  test('attention-model and workspace-tabs-model consult ScreenSpec.activity before sidebar badge fallback', () => {
    const screens = [WORKFLOW_SCREEN, PORT_FORWARD_SCREEN]
    const navEntries = [
      {
        pluginId: 'builtin:workflow',
        label: 'Workflows',
        target: { kind: 'screen' as const, pluginId: 'builtin:workflow', screenId: 'library' },
      },
      {
        pluginId: 'builtin:port-forward',
        label: 'Port Forwards',
        target: { kind: 'screen' as const, pluginId: 'builtin:port-forward', screenId: 'main' },
      },
    ]

    assert.deepEqual(collectMobileNavAttentionDocs(navEntries, screens), [
      { pluginId: 'builtin:workflow', doc: 'runs-signal' },
      { pluginId: 'builtin:port-forward', doc: 'activity' },
    ])

    const attention = buildScreenEntriesAttention({
      entries: navEntries,
      screens,
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'r1', statusTone: 'working', statusLabel: 'Running' }],
        },
        'builtin:port-forward/activity': {
          items: [{ id: 'pf1', statusTone: 'failed', statusLabel: 'Listen failed' }],
        },
      },
      viewedScreenTargets: [
        { kind: 'screen', pluginId: 'builtin:port-forward', screenId: 'main', params: { edit: 'pf1' } },
      ],
      locale: 'en',
    })
    // pf1 is currently viewed in drawer, so Workflow's running signal surfaces cleanly
    assert.equal(attention.tone, 'working')
    assert.ok(attention.summary.includes('Workflows'))

    const docKeys = collectScreenItemStatusDocKeys(screens)
    assert.equal(docKeys.has('builtin:workflow/runs-signal'), true)
    assert.equal(docKeys.has('builtin:port-forward/activity'), true)

    const missing = collectMissingWorkspaceTabStatusDocs(
      [{ key: 'screen:builtin:workflow/library', label: 'Workflows' }],
      screens,
      {},
    )
    assert.deepEqual(missing, [{ pluginId: 'builtin:workflow', doc: 'runs-signal' }])

    const catalog: WorkspaceTabsCatalog = {
      conversations: [],
      conversationsLoaded: true,
      plugins: ALL_PLUGINS,
      pluginsLoaded: true,
      groupedUi: { screens, sidebarItems: [] },
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'r1', statusTone: 'blocked', statusLabel: 'Awaiting approval' }],
        },
      },
      profiles: PROFILES,
      locale: 'en',
      t: enT,
    }
    const tabItem = buildWorkspaceTabItem('screen:builtin:workflow/library', catalog, false)
    assert.equal(tabItem.statusTone, 'blocked')
    assert.equal(tabItem.statusLabel, 'Awaiting approval')
  })
})

describe('activity-model pure aggregation', () => {
  test('aggregates root conversation trees + plugin items with strict bucket order, helmx silence, disabled-plugin hiding, and dedup', () => {
    const convParent = makeConversation(10, {
      title: 'Refactor shell',
      profileId: 'coder',
      status: 'working',
      updatedAt: 1000,
    })
    const convBlockedChild = makeConversation(11, {
      title: 'Subtask approval',
      profileId: 'coder',
      parentConversationId: 10,
      status: 'blocked',
      pendingAskCount: 1,
      updatedAt: 2000,
    })
    const convUnreadDone = makeConversation(12, {
      title: 'Finished report',
      profileId: 'assistant',
      status: 'done',
      unread: true,
      updatedAt: 1500,
    })
    const convHelmxRunning = makeConversation(13, {
      title: 'Cron heartbeat',
      profileId: 'assistant',
      ownedBy: 'helmx',
      status: 'working',
      updatedAt: 3000,
    })
    const convHelmxError = makeConversation(14, {
      title: 'Cron failed job',
      profileId: 'assistant',
      ownedBy: 'helmx',
      status: 'error',
      lastError: 'Connection refused',
      updatedAt: 2500,
    })

    const summary = buildGlobalActivitySummary({
      conversations: [convParent, convBlockedChild, convUnreadDone, convHelmxRunning, convHelmxError],
      background: EMPTY_BG,
      profiles: PROFILES,
      plugins: [
        makePlugin({ id: 'builtin:terminal', enabled: true, status: 'active' }),
        makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }),
        makePlugin({ id: 'builtin:port-forward', enabled: false, status: 'disabled' }),
      ],
      screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN],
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
            // Defensive dedup: bound to existing conversation 10 -> skipped
            { id: 'r-dup', title: 'Bound run', statusTone: 'working', conversationId: 10 },
          ],
        },
        // Disabled plugin doc must vanish immediately
        'builtin:port-forward/activity': {
          items: [{ id: 'pf1', title: 'db-tunnel', statusTone: 'failed' }],
        },
      },
      openTabKeys: new Set(['c/11', 'screen:builtin:terminal/workspace?id=t1']),
      locale: 'en',
      t: enT,
    })

    // Exact count: conv:14 (failed), conv:10 (blocked -> target #11), conv:12 (done), wf:r1 (done), term:t1 (working)
    assert.equal(summary.counts.total, 5)
    assert.equal(summary.counts.needsAttention, 2)
    assert.equal(summary.counts.unreadDone, 2)
    assert.equal(summary.counts.running, 1)
    assert.equal(summary.highestTone, 'failed')
    assert.deepEqual(
      summary.groups.map((g) => g.bucket),
      ['needs_attention', 'unread_done', 'running'],
    )
    assert.deepEqual(
      summary.items.map((i) => i.id),
      [
        'conv:14',
        'conv:10',
        'conv:12',
        'plugin:builtin:workflow/library:r1',
        'plugin:builtin:terminal/workspace:t1',
      ],
    )

    // conv:10 targets blocked descendant #11 and matches open tab c/11
    const conv10Item = summary.items.find((i) => i.id === 'conv:10')!
    assert.deepEqual(conv10Item.target, { kind: 'conversation', conversationId: 11 })
    assert.equal(conv10Item.openTabKey, 'c/11')
    assert.equal(conv10Item.metaText, '#10')

    // Cron running (helmx) was silenced, while Cron failed (helmx) surfaced with honest lastError
    assert.equal(summary.items.some((i) => i.id === 'conv:13'), false)
    assert.equal(summary.items[0]!.detail, 'Connection refused')

    // Disabled port-forward plugin is excluded from both items and doc refs
    const docRefs = collectGlobalActivityDocRefs(
      [TERMINAL_SCREEN, WORKFLOW_SCREEN, PORT_FORWARD_SCREEN],
      [
        makePlugin({ id: 'builtin:terminal', enabled: true, status: 'active' }),
        makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }),
        makePlugin({ id: 'builtin:port-forward', enabled: false, status: 'disabled' }),
      ],
    )
    assert.equal(docRefs.some((r) => r.pluginId === 'builtin:port-forward'), false)
  })

  test('member-level isViewed hides unread_done optimistically and drives unviewedTone without hiding running/needs_attention', () => {
    const convRunning = makeConversation(1, { title: 'Working chat', status: 'working', updatedAt: 100 })
    const summary = buildGlobalActivitySummary({
      conversations: [convRunning],
      background: EMPTY_BG,
      profiles: PROFILES,
      plugins: ALL_PLUGINS,
      screens: [WORKFLOW_SCREEN, PORT_FORWARD_SCREEN],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'r-done', title: 'Completed run', statusTone: 'done' },
            { id: 'r-run', title: 'Running run', statusTone: 'working' },
          ],
        },
        'builtin:port-forward/activity': {
          items: [{ id: 'pf-err', title: 'API tunnel', statusTone: 'failed' }],
        },
      },
      viewedConversationIds: new Set([1]),
      viewedScreenTargets: [
        { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'r-done' } },
        { kind: 'screen', pluginId: 'builtin:port-forward', screenId: 'main', params: { edit: 'pf-err' } },
      ],
      locale: 'en',
      t: enT,
    })

    // r-done is optimistically hidden while viewed; pf-err and conv:1 stay in list (not hidden)
    assert.equal(summary.items.some((i) => i.id === 'plugin:builtin:workflow/library:r-done'), false)
    assert.equal(summary.items.some((i) => i.id === 'plugin:builtin:port-forward/main:pf-err'), true)
    assert.equal(summary.items.some((i) => i.id === 'conv:1'), true)

    // highestTone includes all items (failed from viewed pf-err), while unviewedTone only reflects unviewed r-run (working)
    assert.equal(summary.highestTone, 'failed')
    assert.equal(summary.unviewedTone, 'working')
  })

  test('resolveActivityItemNavigationAction activates matching tab vs openTarget when single-page deep-link params differ', () => {
    const wfTarget: ResolvedTarget = {
      kind: 'screen',
      pluginId: 'builtin:workflow',
      screenId: 'library',
      params: { tab: 'runs', run: 'run-2' },
    }
    const workspaceTabs = {
      targetByKey: {
        'c/10': { kind: 'conversation' as const, conversationId: 10 },
        'screen:builtin:workflow/library': {
          kind: 'screen' as const,
          pluginId: 'builtin:workflow',
          screenId: 'library',
          params: { tab: 'runs', run: 'run-1' },
        },
      },
    }

    // Matching target -> activate existing tab
    assert.deepEqual(
      resolveActivityItemNavigationAction(
        { openTabKey: 'c/10', target: { kind: 'conversation', conversationId: 10 } },
        workspaceTabs,
      ),
      { kind: 'activate-tab', tabKey: 'c/10' },
    )

    // Single-page screen open on run-1, clicking run-2 -> open-target to update sp.* deep-link params
    assert.deepEqual(
      resolveActivityItemNavigationAction(
        { openTabKey: 'screen:builtin:workflow/library', target: wfTarget },
        workspaceTabs,
      ),
      { kind: 'open-target', target: wfTarget },
    )

    // Split option always requests open-split
    assert.deepEqual(
      resolveActivityItemNavigationAction(
        { openTabKey: 'c/10', target: { kind: 'conversation', conversationId: 10 } },
        workspaceTabs,
        { split: true },
      ),
      { kind: 'open-split', target: { kind: 'conversation', conversationId: 10 } },
    )
  })

  test('resolveTabsButtonStatusLight and buildGlobalActivityOmniboxItems work accurately', () => {
    assert.equal(resolveTabsButtonStatusLight(null, { unviewedTone: null, unviewedSummaryText: '' }), null)

    const combined = resolveTabsButtonStatusLight(
      { statusTone: 'working', statusLabel: 'Running' },
      { unviewedTone: 'blocked', unviewedSummaryText: '1 need attention' },
    )
    assert.deepEqual(combined, { statusTone: 'blocked', statusLabel: '1 need attention' })

    const bgWins = resolveTabsButtonStatusLight(
      { statusTone: 'failed', statusLabel: 'Error' },
      { unviewedTone: 'done', unviewedSummaryText: '1 unread completed' },
    )
    assert.deepEqual(bgWins, { statusTone: 'failed', statusLabel: 'Error' })

    const summary = buildGlobalActivitySummary({
      conversations: [makeConversation(1, { title: 'Active chat', status: 'working' })],
      background: EMPTY_BG,
      profiles: PROFILES,
      plugins: ALL_PLUGINS,
      screens: [TERMINAL_SCREEN, WORKFLOW_SCREEN],
      pluginDocs: {
        'builtin:terminal/summary': {
          terminals: [
            { id: 't-open', title: 'Open term', statusTone: 'working' },
            { id: 't-closed', title: 'Unopened term', statusTone: 'blocked', statusLabel: 'Needs confirmation' },
          ],
        },
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'r-1', title: 'Nightly sync', statusTone: 'failed', subtitle: 'Timeout' }],
        },
      },
      openTabKeys: new Set(['screen:builtin:terminal/workspace?id=t-open']),
      locale: 'en',
      t: enT,
    })

    const omniboxItems = buildGlobalActivityOmniboxItems(summary)
    // Only unopened plugin items are emitted (conv:1 and open terminal t-open are excluded)
    assert.deepEqual(
      omniboxItems.map((item) => item.id),
      [
        'activity:plugin:builtin:workflow/library:r-1',
        'activity:plugin:builtin:terminal/workspace:t-closed',
      ],
    )
    assert.equal(omniboxItems[0]!.scope, 'pages')
    assert.equal(omniboxItems[0]!.kind, 'resource')
    assert.equal(omniboxItems[0]!.workspaceTabStatusTone, 'failed')
    assert.ok(omniboxItems[0]!.searchTerms.aliases?.includes('failed'))
    assert.equal(omniboxItems[1]!.workspaceTabKey, 'screen:builtin:terminal/workspace?id=t-closed')
  })

  test('single-page screen items only set openTabKey when the open tab target matches that specific item sp.* params', () => {
    const pluginDocs = {
      'builtin:workflow/runs-signal': {
        activityItems: [
          { id: 'run-a', title: 'Deploy Check', statusTone: 'working' },
          { id: 'run-b', title: 'Nightly Report', statusTone: 'failed', subtitle: 'Exit 1' },
        ],
      },
    }
    const baseKey = 'screen:builtin:workflow/library'

    // 1. Workflow Library tab is open on Definitions (no run param) -> neither run gets openTabKey; both appear in Omnibox
    const onDefinitions = buildGlobalActivitySummary({
      conversations: [],
      background: EMPTY_BG,
      profiles: PROFILES,
      plugins: ALL_PLUGINS,
      screens: [WORKFLOW_SCREEN],
      pluginDocs,
      openTabKeys: new Set([baseKey]),
      openTabTargetsByKey: {
        [baseKey]: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' },
      },
      locale: 'en',
      t: enT,
    })
    assert.equal(onDefinitions.items.find((i) => i.id === 'plugin:builtin:workflow/library:run-a')!.openTabKey, null)
    assert.equal(onDefinitions.items.find((i) => i.id === 'plugin:builtin:workflow/library:run-b')!.openTabKey, null)
    const defOmnibox = buildGlobalActivityOmniboxItems(onDefinitions)
    assert.deepEqual(
      defOmnibox.map((i) => i.id),
      [
        'activity:plugin:builtin:workflow/library:run-b',
        'activity:plugin:builtin:workflow/library:run-a',
      ],
    )
    assert.equal(defOmnibox[0]!.workspaceTabKey, undefined)
    assert.equal(defOmnibox[1]!.workspaceTabKey, undefined)

    // 2. Workflow Library tab is open specifically on run-a -> ONLY run-a gets openTabKey; run-b stays null & surfaces in Omnibox
    const onRunA = buildGlobalActivitySummary({
      conversations: [],
      background: EMPTY_BG,
      profiles: PROFILES,
      plugins: ALL_PLUGINS,
      screens: [WORKFLOW_SCREEN],
      pluginDocs,
      openTabKeys: new Set([baseKey]),
      openTabTargetsByKey: {
        [baseKey]: {
          kind: 'screen',
          pluginId: 'builtin:workflow',
          screenId: 'library',
          params: { tab: 'runs', run: 'run-a' },
        },
      },
      locale: 'en',
      t: enT,
    })
    assert.equal(onRunA.items.find((i) => i.id === 'plugin:builtin:workflow/library:run-a')!.openTabKey, baseKey)
    assert.equal(onRunA.items.find((i) => i.id === 'plugin:builtin:workflow/library:run-b')!.openTabKey, null)
    assert.deepEqual(
      buildGlobalActivityOmniboxItems(onRunA).map((i) => i.id),
      ['activity:plugin:builtin:workflow/library:run-b'],
    )
  })
})
