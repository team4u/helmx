/**
 * builtin:swarm 纯模型与 UI 注册契约测试（无 DOM / Happy-DOM / esbuild 依赖，归入 pure 池）。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  COMPOSER_DOCK_SLOT,
  parseNonEmptyLocalizedText,
  type HelmxPluginContext,
  type LocalizedText,
} from '@helmx/protocol'
import {
  SWARM_INDEX_CLOSED_GROUPS_CAP,
  boardProgressOf,
  countClosedGroupsInIndex,
  formatSwarmGroupOptionLabels,
  isMemberDelivered,
  listCoordinatorGroupOptions,
  mergeSwarmGroupOptions,
  parseBoardPost,
  parseBoardReadPosts,
  parseBoardReportMeta,
  parseBoardView,
  parseListGroupsResponse,
  postDigestLine,
  summarizeBoardReportHeader,
} from '../../plugins/src/swarm/client/board-model.js'
import { MAX_INDEX_CLOSED_GROUPS } from '../../plugins/src/swarm/contracts.js'
import { linkifyPostRefs } from '../../plugins/src/swarm/client/model-post-nav.js'
import { buildSwarmTraySummary } from '../../plugins/src/swarm/client/model-tray.js'
import {
  resolveGroupTimingView,
  resolvePanelMemberTimingView,
  resolvePostTimeDisplay,
  resolveTrayMemberTimingView,
} from '../../plugins/src/swarm/client/model-timing.js'
import { SWARM_WORKBENCH_PANEL_ID } from '../../plugins/src/swarm/client/models.js'
import { buildSwarmPanelModel } from '../../plugins/src/swarm/client/model-panel.js'
import { registerSwarmUi } from '../../plugins/src/swarm/ui.js'

const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

function boardViewFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    group: {
      id: 'grp-live',
      title: '协同审改组',
      objective: '零回归完成鉴权改造',
      coordinatorConversationId: 50,
      status: 'active',
      activeWorkerCount: 2,
      headSeq: 3,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_002_000,
    },
    headline: {
      text: 'author handoff #2 awaiting verifier',
      tone: 'info',
      kind: 'normal',
    },
    members: [
      {
        name: 'author',
        conversationId: 51,
        profileId: 'coder',
        access: 'readwrite',
        isolation: 'worktree',
        nodeId: 'local',
        cwd: '/repo-wt/author',
        worktreeId: 'wt-author-1',
        lifecycle: 'active',
        readCursorSeq: 1,
        pendingWakeupSeq: 1,
        lastPostSeq: 2,
        createdAt: 1000,
        liveState: 'done',
        model: 'openai/gpt-5',
      },
      {
        name: 'verifier',
        conversationId: 52,
        profileId: 'reviewer',
        access: 'readonly',
        isolation: 'inherit',
        nodeId: 'local',
        cwd: '/repo',
        lifecycle: 'active',
        readCursorSeq: 1,
        pendingWakeupSeq: 2,
        createdAt: 1000,
        liveState: 'working',
        model: 'anthropic/claude-sonnet-4-5',
      },
    ],
    posts: [
      {
        seq: 1,
        groupId: 'grp-live',
        from: 'coordinator',
        to: ['author'],
        resolvedTargets: ['author'],
        wake: true,
        kind: 'brief',
        refs: [],
        body: 'Implement token refresh in isolated worktree.',
        createdAt: 1100,
      },
      {
        seq: 2,
        groupId: 'grp-live',
        from: 'author',
        to: ['verifier'],
        resolvedTargets: ['verifier'],
        wake: true,
        kind: 'handoff',
        refs: [1],
        body: 'Token refresh implemented, ready for review.',
        worktreeSnapshot: {
          worktreeId: 'wt-author-1',
          branch: 'helmx/author',
          commitsAhead: 2,
          dirtyCount: 1,
          changedFilesPreview: ['src/auth.ts'],
        },
        createdAt: 1500,
      },
    ],
    activeWorkingMembers: ['verifier'],
    ...overrides,
  }
}

describe('swarm-client-model', () => {
  test('UI 注册契约：toolView/slot/workbenchPanel/回执/补全源，零 screen 与顶栏 action，双语文案非空且无 Emoji', () => {
    const recorded: Array<{ method: string; spec: Record<string, unknown> }> = []
    const uiProxy = new Proxy(
      {},
      {
        get(_target, prop: string) {
          return (spec: Record<string, unknown>) => {
            recorded.push({ method: prop, spec })
          }
        },
      },
    )
    registerSwarmUi({ ui: uiProxy } as unknown as HelmxPluginContext)

    const toolViews = recorded.filter((r) => r.method === 'toolView')
    assert.equal(toolViews.length, 1, '仅注册一个统一 toolView')
    const toolViewSpec = toolViews[0]!.spec
    assert.equal(toolViewSpec['replaceRow'], true, '必须整行替换默认工具轨迹行')
    assert.deepEqual(
      [...(toolViewSpec['toolNames'] as string[])].sort(),
      [
        'swarm_abort_worker',
        'swarm_archive_worker',
        'swarm_board_post',
        'swarm_board_read',
        'swarm_board_status',
        'swarm_close_group',
        'swarm_create_group',
        'swarm_dispatch_worker',
        'swarm_inspect_worker',
        'swarm_switch_worker_model',
        'swarm_update_group',
      ],
      '覆盖当前全部 swarm_* 模型工具',
    )

    const slots = recorded.filter((r) => r.method === 'slot')
    assert.deepEqual(
      slots.map((s) => ({ target: s.spec['target'], scope: s.spec['scope'] })),
      [{ target: COMPOSER_DOCK_SLOT, scope: { tags: ['swarm-coordinator'] } }],
      'COMPOSER_DOCK_SLOT 活动托盘仅对主控会话挂载',
    )

    const panels = recorded.filter((r) => r.method === 'workbenchPanel').map((r) => r.spec)
    assert.equal(panels.length, 1, '仅注册一个会话作用域工作台面板')
    assert.equal(panels[0]!['id'], 'groups')
    assert.deepEqual(
      panels[0]!['scope'],
      { tags: ['swarm-coordinator', 'swarm-coordinator-archived', 'swarm-worker', 'swarm-worker-archived'] },
      '普通会话不出现该 Tab；结单历史主控与已归档成员仍可访问历史编组',
    )
    assert.deepEqual(panels[0]!['badge'], { doc: 'board-badges', byConversationField: 'byConversation' })
    assert.equal(SWARM_WORKBENCH_PANEL_ID, 'groups', '客户端短面板 ID 与注册 id 锁定一致')

    assert.equal(recorded.filter((r) => r.method === 'screen').length, 0, '删除独立全屏 Board 控制台')
    assert.equal(recorded.filter((r) => r.method === 'action').length, 0, '删除顶栏独立 board action 入口')
    assert.equal(recorded.filter((r) => r.method === 'sidebarItem').length, 0, '不注册侧边栏入口')
    assert.equal(recorded.filter((r) => r.method === 'command').length, 0, '不注册 ui.command')

    const renderers = recorded
      .filter((r) => r.method === 'timelineRenderer')
      .map((r) => (r.spec['matchMeta'] as { renderer: string }).renderer)
    assert.deepEqual(
      renderers,
      ['swarm:board-report', 'swarm:board-wakeup', 'swarm:silent-exit-nudge'],
      '后端仍写入的回执行保留极简渲染器',
    )

    const completers = recorded.filter((r) => r.method === 'composerCompleter').map((r) => ({
      id: r.spec['id'],
      trigger: r.spec['trigger'],
      source: r.spec['source'],
    }))
    assert.deepEqual(completers, [
      { id: 'swarm-board-members', trigger: '@', source: { kind: 'action', actionId: 'complete_board_members' } },
    ])

    for (const { method, spec } of recorded) {
      for (const field of ['label', 'title', 'description'] as const) {
        if (spec[field] !== undefined) {
          const parsed = parseNonEmptyLocalizedText(spec[field] as LocalizedText)
          assert.notEqual(parsed, undefined, `${method}#${String(spec['id'])}.${field} 必须是非空双语 LocalizedText`)
          const map = spec[field] as Record<string, string>
          assert.ok((map['en'] ?? '').trim().length > 0)
          assert.ok((map['zh-CN'] ?? '').trim().length > 0)
          assert.equal(EMOJI_RE.test(map['en'] ?? ''), false)
          assert.equal(EMOJI_RE.test(map['zh-CN'] ?? ''), false)
        }
      }
    }
  })

  test('纯模型抽查：严格边界解析与正交交付进度', () => {
    const validView = parseBoardView(boardViewFixture())
    assert.ok(validView !== undefined)
    assert.equal(postDigestLine('line one\nline two', 10), 'line one')
    assert.equal(postDigestLine('   \n second  line ', 40), 'second line', '空白折叠取首行')
    assert.equal(parseBoardView({ group: null }), undefined, '非法结构显式拒绝')
    assert.equal(parseBoardView(undefined), undefined)

    const badStatus = boardViewFixture()
    ;(badStatus.group as { status: string }).status = 'weird'
    assert.equal(parseBoardView(badStatus), undefined)

    const badKindPost = (boardViewFixture().posts as Array<Record<string, unknown>>)[0]!
    assert.equal(parseBoardPost({ ...badKindPost, kind: 'invented' }), undefined)
    assert.equal(parseBoardPost({ ...badKindPost, from: '' }), undefined)
    assert.equal(parseBoardReadPosts({ posts: [{ ...badKindPost, kind: 'bad' }] }), undefined)

    const baseMember = validView!.members[0]!
    assert.equal(
      isMemberDelivered({
        ...baseMember,
        liveState: 'idle',
        lastOutboundEdge: { seq: 2, to: ['verifier'], kind: 'handoff' },
      }),
      true,
    )
    assert.equal(
      isMemberDelivered({
        ...baseMember,
        liveState: 'idle',
        lastOutboundEdge: undefined,
      }),
      false,
    )
    assert.deepEqual(
      boardProgressOf([
        { ...baseMember, liveState: 'idle', lastOutboundEdge: { seq: 2, to: ['coordinator'], kind: 'done' } },
        { ...validView!.members[1]!, liveState: 'working' },
      ]),
      { done: 1, total: 2 },
    )
  })

  test('linkifyPostRefs 保留代码块、行内代码与既有链接，仅转正文引用并跳过自身 seq', () => {
    assert.equal(
      linkifyPostRefs(
        '见 #12 与（#5），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```',
        20,
      ),
      '见 [#12](#swarm-post-12) 与（[#5](#swarm-post-5)），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```',
    )
  })

  test('时间观测纯模型与边界解析：宽松解析成员耗时、结单冻结总耗时、首轮去重/多轮累计/阻塞等待与黑板时间偏移', () => {
    const T0 = 1_700_000_000_000
    const NOW = T0 + 185_000 // +3m05s

    const rawWithMixedTiming = boardViewFixture({
      group: {
        id: 'grp-time',
        title: '耗时观测组',
        coordinatorConversationId: 50,
        status: 'active',
        activeWorkerCount: 2,
        headSeq: 2,
        createdAt: T0,
        updatedAt: T0 + 60_000,
      },
      members: [
        {
          ...(boardViewFixture().members as Array<Record<string, unknown>>)[0]!,
          liveState: 'done',
          runDurationMs: 42_500,
          turnCount: 3,
          runStartedAt: -10,
          pendingAskSince: 'bad',
        },
        {
          ...(boardViewFixture().members as Array<Record<string, unknown>>)[1]!,
          liveState: 'working',
          runDurationMs: 45_000,
          runStartedAt: NOW - 12_000,
          turnCount: 1.5,
        },
      ],
    })
    const parsed = parseBoardView(rawWithMixedTiming)
    assert.ok(parsed !== undefined, '非法可选耗时字段不得导致整张看板被拒')
    assert.equal(parsed!.members[0]!.runDurationMs, 42_500)
    assert.equal(parsed!.members[0]!.turnCount, 3)
    assert.equal(parsed!.members[0]!.runStartedAt, undefined)
    assert.equal(parsed!.members[0]!.pendingAskSince, undefined)
    assert.equal(parsed!.members[1]!.runDurationMs, 45_000)
    assert.equal(parsed!.members[1]!.runStartedAt, NOW - 12_000)
    assert.equal(parsed!.members[1]!.turnCount, undefined)

    const activeGroupTiming = resolveGroupTimingView(parsed!, [], NOW, 'zh-CN')
    assert.ok(activeGroupTiming !== undefined)
    assert.equal(activeGroupTiming!.label, '3m05s')
    assert.match(activeGroupTiming!.tooltip, /端到端总耗时：3m05s/)
    assert.match(activeGroupTiming!.tooltip, /全员累计运行：1m39s/)
    assert.match(activeGroupTiming!.tooltip, /创建时间：/)
    assert.doesNotMatch(activeGroupTiming!.tooltip, /结单时间：/)

    const closedBoard = parseBoardView(
      boardViewFixture({
        group: {
          id: 'grp-closed',
          title: '已结单组',
          coordinatorConversationId: 50,
          status: 'closed',
          activeWorkerCount: 0,
          headSeq: 2,
          createdAt: T0,
          updatedAt: T0 + 125_000,
          closedAt: T0 + 125_000,
        },
        members: [
          {
            ...(boardViewFixture().members as Array<Record<string, unknown>>)[0]!,
            lifecycle: 'archived',
            archivedAt: T0 + 120_000,
            liveState: 'missing',
            runDurationMs: 42_500,
            turnCount: 2,
          },
          {
            ...(boardViewFixture().members as Array<Record<string, unknown>>)[1]!,
            lifecycle: 'archived',
            archivedAt: T0 + 125_000,
            liveState: 'missing',
            runDurationMs: 25_000,
            turnCount: 1,
          },
        ],
        activeWorkingMembers: [],
      }),
    )!
    const closedGroupTiming = resolveGroupTimingView(closedBoard, [], undefined, 'zh-CN')
    assert.ok(closedGroupTiming !== undefined, '结单组必须继续冻结展示总耗时，不再消失')
    assert.equal(closedGroupTiming!.label, '2m5s')
    assert.match(closedGroupTiming!.tooltip, /端到端总耗时：2m5s/)
    assert.match(closedGroupTiming!.tooltip, /全员累计运行：1m8s/)
    assert.match(closedGroupTiming!.tooltip, /创建时间：/)
    assert.match(closedGroupTiming!.tooltip, /结单时间：/)

    const firstTurn = resolvePanelMemberTimingView(
      { liveState: 'working', lifecycle: 'active', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0, createdAt: T0 },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(firstTurn?.label, '12s', '首轮 working 去重仅显示本轮秒表')
    assert.equal(firstTurn?.tone, 'live')

    const multiTurn = resolvePanelMemberTimingView(
      { liveState: 'working', lifecycle: 'active', runDurationMs: 45_000, runStartedAt: NOW - 12_000, turnCount: 2, createdAt: T0 },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(multiTurn?.label, '12s', '行内只显主时钟防挤压模型名，累计明细留在 tooltip')
    assert.match(multiTurn?.tooltip ?? '', /累计运行：57s/)
    assert.match(multiTurn?.tooltip ?? '', /本轮运行：12s/)
    assert.match(multiTurn?.tooltip ?? '', /已完成轮次：2/)
    assert.match(multiTurn?.tooltip ?? '', /加入时间：/)

    const blockedWithTotal = resolvePanelMemberTimingView(
      {
        liveState: 'blocked',
        lifecycle: 'active',
        runDurationMs: 60_000,
        runStartedAt: NOW - 30_000,
        pendingAskSince: NOW - 25_000,
        turnCount: 1,
        createdAt: T0,
      },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(blockedWithTotal?.label, '等待审批 25s')
    assert.match(blockedWithTotal?.tooltip ?? '', /累计运行：1m30s/)
    assert.equal(blockedWithTotal?.tone, 'warn')

    const blockedNoPriorRun = resolvePanelMemberTimingView(
      { liveState: 'blocked', lifecycle: 'active', runDurationMs: 0, pendingAskSince: NOW - 18_000, createdAt: T0 },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(blockedNoPriorRun?.label, '等待审批 18s')
    assert.equal(blockedNoPriorRun?.tone, 'warn')

    const settledDone = resolvePanelMemberTimingView(
      { liveState: 'done', lifecycle: 'active', runDurationMs: 42_500, turnCount: 2, createdAt: T0 },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(settledDone?.label, '42.5s')
    assert.equal(settledDone?.tone, 'settled')

    const idleZero = resolvePanelMemberTimingView(
      { liveState: 'idle', lifecycle: 'active', runDurationMs: 0, createdAt: T0 },
      'active',
      NOW,
      'zh-CN',
    )
    assert.equal(idleZero, undefined, '空闲且累计为 0 时诚实省略')

    const trayBlocked = resolveTrayMemberTimingView(
      { liveState: 'blocked', runDurationMs: 30_000, runStartedAt: NOW - 25_000, pendingAskSince: NOW - 20_000, turnCount: 1 },
      NOW,
      'zh-CN',
    )
    assert.equal(trayBlocked?.label, '等待审批 20s')
    assert.equal(trayBlocked?.isWarn, true)
    assert.match(trayBlocked?.tooltip ?? '', /本轮运行：25s/)
    assert.match(trayBlocked?.tooltip ?? '', /累计运行：55s/)
    assert.match(trayBlocked?.tooltip ?? '', /已完成轮次：1/)

    const trayWorking = resolveTrayMemberTimingView(
      { liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 9_000, turnCount: 0 },
      NOW,
      'en',
    )
    assert.equal(trayWorking?.label, '9s')
    assert.equal(trayWorking?.isWarn, false)

    const postOffset = resolvePostTimeDisplay(T0 + 15_000, T0)
    assert.equal(postOffset?.label, '+00:15')
    assert.match(postOffset?.fullTimestamp ?? '', /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    const postHourOffset = resolvePostTimeDisplay(T0 + 3_735_000, T0)
    assert.equal(postHourOffset?.label, '+1:02:15')

    const postNegativeFallback = resolvePostTimeDisplay(T0 - 5_000, T0)
    assert.equal(postNegativeFallback?.label, postNegativeFallback?.fullTimestamp, '负偏移回退紧凑时刻')
  })

  test('buildSwarmTraySummary：在途成员严格按 conversationId 升序固定，不因 blocked/working 或名字字典序跳动', () => {
    const view = parseBoardView(
      boardViewFixture({
        members: [
          {
            ...(boardViewFixture().members as Array<Record<string, unknown>>)[0]!,
            name: 'worker-10',
            conversationId: 102,
            liveState: 'blocked',
          },
          {
            ...(boardViewFixture().members as Array<Record<string, unknown>>)[1]!,
            name: 'worker-2',
            conversationId: 101,
            liveState: 'working',
          },
          {
            ...(boardViewFixture().members as Array<Record<string, unknown>>)[0]!,
            name: 'worker-3',
            conversationId: 103,
            liveState: 'working',
          },
        ],
        activeWorkingMembers: ['worker-10', 'worker-2', 'worker-3'],
      }),
    )!

    const summary1 = buildSwarmTraySummary(view, [])
    assert.deepEqual(
      summary1.items.map((i) => [i.name, i.conversationId]),
      [
        ['worker-2', 101],
        ['worker-10', 102],
        ['worker-3', 103],
      ],
      '托盘应按 conversationId 数字升序固定，不因 blocked 置顶或 worker-10 字典序前移',
    )

    // 翻转状态后顺序仍保持一致
    const flipped = {
      ...view,
      members: view.members.map((m) => ({
        ...m,
        liveState: m.conversationId === 103 ? ('blocked' as const) : ('working' as const),
      })),
    }
    const summary2 = buildSwarmTraySummary(flipped, [])
    assert.deepEqual(
      summary2.items.map((i) => i.conversationId),
      [101, 102, 103],
    )
  })

  test('多组列表模型：索引容量常量同步、严格边界解析、来源覆盖优先级与同名时间消歧', () => {
    assert.equal(SWARM_INDEX_CLOSED_GROUPS_CAP, MAX_INDEX_CLOSED_GROUPS, '客户端上限常量与后端保持一致')

    const indexDoc = {
      workers: [],
      groups: [
        {
          id: 'grp-closed-older',
          title: '常规巡检',
          coordinatorConversationId: 50,
          status: 'closed' as const,
          activeWorkerCount: 0,
          headSeq: 4,
          createdAt: 1_000,
          updatedAt: 2_000,
          closedAt: 2_000,
        },
        {
          id: 'grp-other-conv',
          title: '其他会话组',
          coordinatorConversationId: 99,
          status: 'closed' as const,
          activeWorkerCount: 0,
          headSeq: 2,
          createdAt: 3_000,
          updatedAt: 4_000,
          closedAt: 4_000,
        },
        {
          id: 'grp-active',
          title: '常规巡检',
          coordinatorConversationId: 50,
          status: 'active' as const,
          activeWorkerCount: 2,
          headSeq: 5,
          createdAt: 5_000,
          updatedAt: 6_000,
        },
      ],
    }

    assert.equal(countClosedGroupsInIndex(indexDoc), 2)
    assert.equal(countClosedGroupsInIndex(undefined), 0)

    const coordIndexOptions = listCoordinatorGroupOptions(50, indexDoc)
    assert.deepEqual(
      coordIndexOptions.map((g) => g.id),
      ['grp-active', 'grp-closed-older'],
      '仅筛选当前主控会话且活跃组置顶',
    )

    assert.equal(parseListGroupsResponse(null), undefined)
    assert.equal(parseListGroupsResponse({ groups: 'bad' }), undefined)
    const parsedFallback = parseListGroupsResponse({
      groups: [
        { groupId: '', title: 'bad', coordinatorConversationId: 50, status: 'closed' },
        {
          groupId: 'grp-evicted',
          title: '更早历史组',
          coordinatorConversationId: 50,
          status: 'closed',
          headSeq: 12,
          createdAt: 500,
          closedAt: 900,
        },
        {
          groupId: 'grp-closed-older',
          title: '旧快照标题',
          coordinatorConversationId: 50,
          status: 'active',
          headSeq: 1,
          createdAt: 1_000,
        },
        {
          groupId: 'grp-other',
          title: '他会话',
          coordinatorConversationId: 77,
          status: 'closed',
          headSeq: 1,
          createdAt: 1_500,
          closedAt: 1_600,
        },
      ],
    })
    assert.ok(parsedFallback !== undefined)
    assert.deepEqual(
      parsedFallback.map((g) => g.id),
      ['grp-closed-older', 'grp-other', 'grp-evicted'],
    )

    const merged = mergeSwarmGroupOptions({
      indexGroups: coordIndexOptions,
      fallbackGroups: parsedFallback,
      activeBoardGroup: {
        id: 'grp-closed-older',
        title: '常规巡检（最新详情）',
        coordinatorConversationId: 50,
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 4,
        createdAt: 1_000,
        updatedAt: 2_500,
        closedAt: 2_500,
      },
      placeholderGroupId: 'grp-missing-404',
      coordinatorConversationId: 50,
    })
    assert.deepEqual(
      merged.map((g) => [g.id, g.title, g.status]),
      [
        ['grp-active', '常规巡检', 'active'],
        ['grp-closed-older', '常规巡检（最新详情）', 'closed'],
        ['grp-evicted', '更早历史组', 'closed'],
        ['grp-missing-404', 'grp-missing-404', 'closed'],
      ],
      '合并优先级 activeBoardGroup > indexGroups > fallbackGroups，并保留占位项',
    )

    const labels = formatSwarmGroupOptionLabels(
      [
        { id: 'g1', title: '唯一标题', coordinatorConversationId: 50, status: 'active', headSeq: 1, createdAt: 1_000, updatedAt: 1_000 },
        { id: 'g2', title: '重名任务', coordinatorConversationId: 50, status: 'closed', headSeq: 1, createdAt: 2_000, updatedAt: 2_000 },
        { id: 'g3', title: '重名任务', coordinatorConversationId: 50, status: 'closed', headSeq: 1, createdAt: 3_000, updatedAt: 3_000 },
        { id: 'g4', title: '同刻重名', coordinatorConversationId: 50, status: 'closed', headSeq: 1, createdAt: 4_000, updatedAt: 4_000 },
        { id: 'g5', title: '同刻重名', coordinatorConversationId: 50, status: 'closed', headSeq: 1, createdAt: 4_000, updatedAt: 4_000 },
      ],
      (ms) => `T${Math.floor(ms / 1000)}`,
    )
    assert.equal(labels.get('g1'), '唯一标题')
    assert.equal(labels.get('g2'), '重名任务 · T2')
    assert.equal(labels.get('g3'), '重名任务 · T3')
    assert.equal(labels.get('g4'), '同刻重名 · T4 #1')
    assert.equal(labels.get('g5'), '同刻重名 · T4 #2')
  })

  test('buildSwarmPanelModel(recentLimit: null) 完整保留 250 条帖子与 #12（不发生 slice(0, 200) 截断）', () => {
    const base = parseBoardView(boardViewFixture())!
    const posts250 = Array.from({ length: 250 }, (_, i) => ({
      seq: i + 1,
      groupId: base.group.id,
      from: 'author',
      to: ['verifier'],
      resolvedTargets: ['verifier'],
      wake: true,
      kind: 'handoff' as const,
      refs: i + 1 === 250 ? [12] : [],
      body: `Post #${i + 1}`,
      createdAt: 1_700_000_000_000 + (i + 1) * 1000,
    }))
    const view250 = {
      ...base,
      group: { ...base.group, headSeq: 250 },
      posts: posts250,
    }
    const full = buildSwarmPanelModel(view250, [], { recentLimit: null })
    assert.equal(full.recentPosts.length, 250, 'recentLimit=null 不得截断 250 条记录')
    assert.equal(full.recentPosts[0]?.seq, 1)
    assert.equal(full.recentPosts.at(-1)?.seq, 250)
    assert.ok(full.recentPosts.some((p) => p.seq === 12), '早期帖 #12 必须完整保留')
  })

  test('parseBoardReportMeta & summarizeBoardReportHeader: 合并相邻看板消息去重排序并按紧急度汇总', () => {
    const e1 = {
      id: 'rep-1',
      kind: 'helmx.input',
      data: {
        origin: 'agent',
        text: 'report 1',
        meta: {
          renderer: 'swarm:board-report',
          groupId: 'grp-1',
          fromSeq: 2,
          toSeq: 3,
          postCount: 2,
          idleCatchup: true,
          activeWorkingMembers: ['verifier'],
          posts: [
            { seq: 2, from: 'author', to: ['coordinator'], kind: 'done', wake: true, refs: [], body: 'slice A', createdAt: 100 },
            { seq: 3, from: 'verifier', to: ['coordinator'], kind: 'review', wake: false, refs: [2], body: 'old review', createdAt: 110 },
          ],
        },
      },
    }
    const e2 = {
      id: 'rep-2',
      kind: 'helmx.input',
      data: {
        origin: 'agent',
        text: 'report 2',
        meta: {
          renderer: 'swarm:board-report',
          groupId: 'grp-1',
          fromSeq: 3,
          toSeq: 5,
          postCount: 3,
          truncatedPostsCount: 1,
          activeWorkingMembers: [],
          posts: [
            { seq: 3, from: 'verifier', to: ['coordinator'], kind: 'review', wake: true, refs: [2], body: 'updated review', createdAt: 110 },
            { seq: 5, from: 'fast', to: ['coordinator'], kind: 'blocker', wake: true, refs: [], body: 'failed test', createdAt: 120 },
          ],
        },
      },
    }

    const merged = parseBoardReportMeta({ conversationId: 50, entry: e1, entries: [e1, e2] })
    assert.equal(merged.reportCount, 2)
    assert.equal(merged.groupId, 'grp-1')
    assert.equal(merged.fromSeq, 2)
    assert.equal(merged.toSeq, 5)
    assert.equal(merged.truncatedPostsCount, 1)
    assert.equal(merged.idleCatchup, undefined, '任一条目非 idleCatchup 时整体不标 idleCatchup')
    assert.deepEqual(merged.activeWorkingMembers, [])
    assert.deepEqual(
      merged.posts.map((p) => p.seq),
      [2, 3, 5],
    )
    assert.equal(merged.posts[1]!.body, 'updated review', '重复 seq 保留最新记录')
    assert.equal(merged.postCount, 4, '去重后 3 条内含帖子 + 1 条截断省略 = 4')

    const summary = summarizeBoardReportHeader(merged.posts, merged.fromSeq, merged.toSeq, merged.reportCount)
    assert.equal(summary.isAggregated, true)
    assert.deepEqual(summary.speakers, ['author', 'verifier', 'fast'])
    assert.deepEqual(
      summary.kindCounts.map((k) => k.kind),
      ['blocker', 'done', 'review'],
      'blocker 必须排在首位防止被折叠截断',
    )
    assert.equal(summary.seqRange, '#2–#5')

    const single = parseBoardReportMeta({ conversationId: 50, entry: e1 })
    assert.equal(single.reportCount, 1)
    assert.equal(single.idleCatchup, true)
  })

  test('parseSilentExitNudgeMeta: 提取 groupId / workerName / taskSeq 并容忍缺失字段', async () => {
    const { parseSilentExitNudgeMeta } = await import(
      new URL('../../plugins/src/swarm/client/board-model.ts', import.meta.url).href
    )
    const entry = {
      id: 'nudge-1',
      kind: 'helmx.input',
      data: {
        text: '<swarm_silent_exit_nudge group="grp-1" worker="author" taskSeq="4">...</swarm_silent_exit_nudge>',
        meta: {
          renderer: 'swarm:silent-exit-nudge',
          groupId: 'grp-1',
          workerName: 'author',
          taskSeq: 4,
          attempt: 1,
        },
      },
    }
    const parsed = parseSilentExitNudgeMeta({ conversationId: 51, entry })
    assert.equal(parsed.renderer, 'swarm:silent-exit-nudge')
    assert.equal(parsed.groupId, 'grp-1')
    assert.equal(parsed.workerName, 'author')
    assert.equal(parsed.taskSeq, 4)
    assert.equal(parsed.attempt, 1)
    assert.match(parsed.rawText, /swarm_silent_exit_nudge/)
  })

  test('standby member: parseBoardView 保留 briefPostSeq、panel 模型与工具事实识别待命态', async () => {
    const { isMemberStandby, parseBoardView } = await import(
      new URL('../../plugins/src/swarm/client/board-model.ts', import.meta.url).href
    )
    const { buildSwarmPanelModel } = await import(
      new URL('../../plugins/src/swarm/client/model-panel.ts', import.meta.url).href
    )
    const { resolveSwarmToolFacts } = await import(
      new URL('../../plugins/src/swarm/client/model-tool-view.ts', import.meta.url).href
    )
    const { resolvePanelHeadlineText } = await import(
      new URL('../../plugins/src/swarm/client/copy.ts', import.meta.url).href
    )

    const standbyRaw = boardViewFixture({
      headline: { text: '1 standby member(s) ready', tone: 'info', kind: 'normal' },
      activeWorkingMembers: [],
      members: [
        {
          name: 'verifier',
          conversationId: 201,
          profileId: 'assistant',
          access: 'readonly',
          isolation: 'inherit',
          nodeId: 'local',
          cwd: '/repo',
          lifecycle: 'active',
          liveState: 'idle',
          briefPostSeq: 1,
          readCursorSeq: 0,
          pendingWakeupSeq: 0,
          turnCount: 0,
          createdAt: 1_700_000_000_000,
        },
      ],
      posts: [
        {
          seq: 1,
          groupId: 'grp-1',
          from: 'coordinator',
          to: ['verifier'],
          resolvedTargets: ['verifier'],
          wake: false,
          kind: 'brief',
          refs: [],
          body: 'Standby verifier brief',
          createdAt: 1_700_000_000_000,
        },
      ],
    })

    const parsed = parseBoardView(standbyRaw)!
    assert.ok(parsed !== undefined)
    assert.equal(parsed.members[0]!.briefPostSeq, 1)
    assert.equal(isMemberStandby(parsed.members[0]!), true)

    const panel = buildSwarmPanelModel(parsed, [])
    assert.equal(panel.rows[0]!.standby, true)
    assert.equal(resolvePanelHeadlineText(parsed, 'en'), '1 standby member ready')
    assert.equal(resolvePanelHeadlineText(parsed, 'zh-CN'), '1 名待命成员已就绪')

    const toolFactsFromMeta = resolveSwarmToolFacts(
      'swarm_dispatch_worker',
      { name: 'verifier', prompt: 'Wait for author', wake: false },
      { groupId: 'grp-1', memberName: 'verifier', workerConversationId: 201, seq: 1, wake: false },
    )
    assert.equal(toolFactsFromMeta.wake, false)

    const toolFactsFromInput = resolveSwarmToolFacts(
      'swarm_dispatch_worker',
      { name: 'verifier', prompt: 'Wait for author', wake: false },
      undefined,
    )
    assert.equal(toolFactsFromInput.wake, false)
  })

  test('成员卡 worktree 紧凑摘要剥离 helmx/spawn- 前缀并隐藏零值噪音，看板审计摘要保留完整事实', async () => {
    const { panelMemberWorktreeSummary, panelWorktreeSummary } = await import(
      new URL('../../plugins/src/swarm/client/copy.ts', import.meta.url).href
    )

    assert.equal(
      panelMemberWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 0, dirtyCount: 0 }, 'zh-CN'),
      'db6daa38',
      '托管分支收敛为短号，0 领先与 0 未提交不在成员卡重复占宽',
    )
    assert.equal(
      panelMemberWorktreeSummary(
        { branch: 'helmx/spawn-db6daa38', commitsAhead: 2, dirtyCount: 0, additions: 42, deletions: 8 },
        'zh-CN',
      ),
      'db6daa38 · 领先 2 提交 · +42 −8',
    )
    assert.equal(
      panelMemberWorktreeSummary({ branch: 'helmx/author', commitsAhead: 1, dirtyCount: 3 }, 'en'),
      'helmx/author · +1 commits · 3 uncommitted',
      '自定义分支名保留全名，非零提交与未提交保留展示',
    )
    assert.equal(
      panelWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 2, dirtyCount: 0 }, 'zh-CN'),
      'helmx/spawn-db6daa38 · 领先 2 提交 · 未提交 0',
      '看板交接帖审计行与 tooltip 保留完整分支名与未提交 0 事实',
    )
  })
})
