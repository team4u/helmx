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
  isMemberStandby,
  listCoordinatorGroupOptions,
  mergeSwarmGroupOptions,
  parseBoardPost,
  parseBoardReadPosts,
  parseBoardReportMeta,
  parseBoardView,
  parseListGroupsResponse,
  parseSilentExitNudgeMeta,
  postDigestLine,
  summarizeBoardReportHeader,
} from '../../plugins/src/swarm/client/board-model.js'
import { MAX_INDEX_CLOSED_GROUPS } from '../../plugins/src/swarm/contracts.js'
import {
  panelMemberWorktreeSummary,
  panelWorktreeSummary,
  resolvePanelHeadlineText,
} from '../../plugins/src/swarm/client/copy.js'
import { linkifyPostRefs } from '../../plugins/src/swarm/client/model-post-nav.js'
import { buildSwarmTraySummary } from '../../plugins/src/swarm/client/model-tray.js'
import {
  resolveGroupTimingView,
  resolvePanelMemberTimingView,
  resolvePostTimeDisplay,
  resolveTrayMemberTimingView,
} from '../../plugins/src/swarm/client/model-timing.js'
import { resolveSwarmToolFacts } from '../../plugins/src/swarm/client/model-tool-view.js'
import { SWARM_WORKBENCH_PANEL_ID } from '../../plugins/src/swarm/client/models.js'
import { buildSwarmPanelModel } from '../../plugins/src/swarm/client/model-panel.js'
import { registerSwarmUi } from '../../plugins/src/swarm/ui.js'

const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const T0 = 1_700_000_000_000

function makeGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: 'grp-live',
    title: '协同审改组',
    objective: '零回归完成鉴权改造',
    coordinatorConversationId: 50,
    status: 'active' as const,
    activeWorkerCount: 2,
    headSeq: 3,
    createdAt: T0,
    updatedAt: T0 + 2000,
    ...overrides,
  }
}

function makeMember(name: string, conversationId: number, overrides: Record<string, unknown> = {}) {
  return {
    name,
    conversationId,
    profileId: 'coder',
    access: 'readwrite',
    isolation: 'inherit',
    nodeId: 'local',
    cwd: '/repo',
    lifecycle: 'active',
    readCursorSeq: 1,
    pendingWakeupSeq: 1,
    createdAt: 1000,
    liveState: 'working',
    ...overrides,
  }
}

function makePost(seq: number, overrides: Record<string, unknown> = {}) {
  const to = (overrides['to'] as string[] | undefined) ?? ['verifier']
  return {
    seq,
    groupId: 'grp-live',
    from: 'author',
    to,
    resolvedTargets: to,
    wake: true,
    kind: 'handoff',
    refs: [],
    body: `Post #${seq}`,
    createdAt: 1000 + seq * 100,
    ...overrides,
  }
}

function boardViewFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    group: makeGroup(),
    headline: { text: 'author handoff #2 awaiting verifier', tone: 'info', kind: 'normal' },
    members: [
      makeMember('author', 51, {
        isolation: 'worktree',
        cwd: '/repo-wt/author',
        worktreeId: 'wt-author-1',
        lastPostSeq: 2,
        liveState: 'done',
        model: 'openai/gpt-5',
      }),
      makeMember('verifier', 52, {
        profileId: 'reviewer',
        access: 'readonly',
        pendingWakeupSeq: 2,
        model: 'anthropic/claude-sonnet-4-5',
      }),
    ],
    posts: [
      makePost(
        1,
        { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Implement token refresh in isolated worktree.' },
      ),
      makePost(2, {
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
      }),
    ],
    activeWorkingMembers: ['verifier'],
    ...overrides,
  }
}

describe('swarm-client-model', () => {
  test('UI 注册契约：toolView/slot/workbenchPanel/回执/补全源，零 screen 与顶栏 action，双语文案非空且无 Emoji', () => {
    const recorded: Array<{ method: string; spec: Record<string, unknown> }> = []
    const uiProxy = new Proxy({}, { get: (_t, prop: string) => (spec: Record<string, unknown>) => recorded.push({ method: prop, spec }) })
    registerSwarmUi({ ui: uiProxy } as unknown as HelmxPluginContext)

    const toolViews = recorded.filter((r) => r.method === 'toolView')
    assert.equal(toolViews.length, 1)
    assert.equal(toolViews[0]!.spec['replaceRow'], true)
    assert.deepEqual([...(toolViews[0]!.spec['toolNames'] as string[])].sort(), [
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
    ])

    assert.deepEqual(
      recorded.filter((r) => r.method === 'slot').map((s) => ({ target: s.spec['target'], scope: s.spec['scope'] })),
      [{ target: COMPOSER_DOCK_SLOT, scope: { tags: ['swarm-coordinator'] } }],
    )

    const panels = recorded.filter((r) => r.method === 'workbenchPanel').map((r) => r.spec)
    assert.equal(panels.length, 1)
    assert.equal(panels[0]!['id'], 'groups')
    assert.deepEqual(panels[0]!['scope'], {
      tags: ['swarm-coordinator', 'swarm-coordinator-archived', 'swarm-worker', 'swarm-worker-archived'],
    })
    assert.deepEqual(panels[0]!['badge'], { doc: 'board-badges', byConversationField: 'byConversation' })
    assert.equal(SWARM_WORKBENCH_PANEL_ID, 'groups')

    for (const forbidden of ['screen', 'action', 'sidebarItem', 'command']) {
      assert.equal(recorded.filter((r) => r.method === forbidden).length, 0, forbidden)
    }

    assert.deepEqual(
      recorded.filter((r) => r.method === 'timelineRenderer').map((r) => (r.spec['matchMeta'] as { renderer: string }).renderer),
      ['swarm:board-report', 'swarm:board-wakeup', 'swarm:silent-exit-nudge'],
    )
    assert.deepEqual(
      recorded.filter((r) => r.method === 'composerCompleter').map((r) => ({
        id: r.spec['id'],
        trigger: r.spec['trigger'],
        source: r.spec['source'],
      })),
      [{ id: 'swarm-board-members', trigger: '@', source: { kind: 'action', actionId: 'complete_board_members' } }],
    )

    for (const { method, spec } of recorded) {
      for (const field of ['label', 'title', 'description'] as const) {
        if (spec[field] === undefined) continue
        assert.notEqual(parseNonEmptyLocalizedText(spec[field] as LocalizedText), undefined, `${method}.${field}`)
        const map = spec[field] as Record<string, string>
        assert.ok((map['en'] ?? '').trim().length > 0 && (map['zh-CN'] ?? '').trim().length > 0)
        assert.equal(EMOJI_RE.test(map['en'] ?? '') || EMOJI_RE.test(map['zh-CN'] ?? ''), false)
      }
    }
  })

  test('纯模型抽查：严格边界解析与正交交付进度', () => {
    const validView = parseBoardView(boardViewFixture())!
    assert.ok(validView !== undefined)
    assert.equal(postDigestLine('line one\nline two', 10), 'line one')
    assert.equal(postDigestLine('   \n second  line ', 40), 'second line')
    assert.equal(parseBoardView({ group: null }), undefined)
    assert.equal(parseBoardView(undefined), undefined)
    assert.equal(parseBoardView(boardViewFixture({ group: makeGroup({ status: 'weird' }) })), undefined)

    const samplePost = (boardViewFixture()['posts'] as Array<Record<string, unknown>>)[0]!
    assert.equal(parseBoardPost({ ...samplePost, kind: 'invented' }), undefined)
    assert.equal(parseBoardPost({ ...samplePost, from: '' }), undefined)
    assert.equal(parseBoardReadPosts({ posts: [{ ...samplePost, kind: 'bad' }] }), undefined)

    const baseMember = validView.members[0]!
    assert.equal(
      isMemberDelivered({
        ...baseMember,
        liveState: 'idle',
        lastOutboundEdge: { seq: 2, to: ['verifier'], kind: 'handoff' },
      }),
      true,
    )
    assert.equal(isMemberDelivered({ ...baseMember, liveState: 'idle', lastOutboundEdge: undefined }), false)
    assert.deepEqual(
      boardProgressOf([
        { ...baseMember, liveState: 'idle', lastOutboundEdge: { seq: 2, to: ['coordinator'], kind: 'done' } },
        { ...validView.members[1]!, liveState: 'working' },
      ]),
      { done: 1, total: 2 },
    )
  })

  test('linkifyPostRefs 保留代码块、行内代码与既有链接，仅转正文引用并跳过自身 seq', () => {
    assert.equal(
      linkifyPostRefs('见 #12 与（#5），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```', 20),
      '见 [#12](#swarm-post-12) 与（[#5](#swarm-post-5)），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```',
    )
  })

  test('时间观测纯模型与边界解析：宽松解析成员耗时、结单冻结总耗时、首轮去重/多轮累计/阻塞等待与黑板时间偏移', () => {
    const NOW = T0 + 185_000
    const [baseA, baseB] = boardViewFixture()['members'] as Array<Record<string, unknown>>
    const parsed = parseBoardView(
      boardViewFixture({
        group: makeGroup({ id: 'grp-time', title: '耗时观测组', headSeq: 2, updatedAt: T0 + 60_000 }),
        members: [
          {
            ...baseA,
            liveState: 'done',
            runDurationMs: 42_500,
            turnCount: 3,
            runStartedAt: -10,
            pendingAskSince: 'bad',
          },
          { ...baseB, liveState: 'working', runDurationMs: 45_000, runStartedAt: NOW - 12_000, turnCount: 1.5 },
        ],
      }),
    )!
    assert.ok(parsed !== undefined)
    assert.equal(parsed.members[0]!.runDurationMs, 42_500)
    assert.equal(parsed.members[0]!.turnCount, 3)
    assert.equal(parsed.members[0]!.runStartedAt, undefined)
    assert.equal(parsed.members[0]!.pendingAskSince, undefined)
    assert.equal(parsed.members[1]!.runDurationMs, 45_000)
    assert.equal(parsed.members[1]!.runStartedAt, NOW - 12_000)
    assert.equal(parsed.members[1]!.turnCount, undefined)

    const activeTiming = resolveGroupTimingView(parsed, [], NOW, 'zh-CN')!
    assert.equal(activeTiming.label, '3m05s')
    assert.match(activeTiming.tooltip, /端到端总耗时：3m05s/)
    assert.match(activeTiming.tooltip, /全员累计运行：1m39s/)
    assert.match(activeTiming.tooltip, /创建时间：/)
    assert.doesNotMatch(activeTiming.tooltip, /结单时间：/)

    const closedBoard = parseBoardView(
      boardViewFixture({
        group: makeGroup({
          id: 'grp-closed',
          title: '已结单组',
          status: 'closed',
          activeWorkerCount: 0,
          headSeq: 2,
          updatedAt: T0 + 125_000,
          closedAt: T0 + 125_000,
        }),
        members: [
          {
            ...baseA,
            lifecycle: 'archived',
            archivedAt: T0 + 120_000,
            liveState: 'missing',
            runDurationMs: 42_500,
            turnCount: 2,
          },
          {
            ...baseB,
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
    const closedTiming = resolveGroupTimingView(closedBoard, [], undefined, 'zh-CN')!
    assert.equal(closedTiming.label, '2m5s')
    assert.match(closedTiming.tooltip, /端到端总耗时：2m5s/)
    assert.match(closedTiming.tooltip, /全员累计运行：1m8s/)
    assert.match(closedTiming.tooltip, /创建时间：/)
    assert.match(closedTiming.tooltip, /结单时间：/)

    const panelTiming = (m: Parameters<typeof resolvePanelMemberTimingView>[0]) =>
      resolvePanelMemberTimingView({ lifecycle: 'active', createdAt: T0, ...m }, 'active', NOW, 'zh-CN')

    assert.equal(
      panelTiming({ liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0 })?.label,
      '12s',
    )
    assert.equal(
      panelTiming({ liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0 })?.tone,
      'live',
    )

    const multiTurn = panelTiming({
      liveState: 'working',
      runDurationMs: 45_000,
      runStartedAt: NOW - 12_000,
      turnCount: 2,
    })
    assert.equal(multiTurn?.label, '12s')
    for (const re of [/累计运行：57s/, /本轮运行：12s/, /已完成轮次：2/, /加入时间：/]) assert.match(multiTurn?.tooltip ?? '', re)

    const blockedWithTotal = panelTiming({
      liveState: 'blocked',
      runDurationMs: 60_000,
      runStartedAt: NOW - 30_000,
      pendingAskSince: NOW - 25_000,
      turnCount: 1,
    })
    assert.equal(blockedWithTotal?.label, '等待审批 25s')
    assert.match(blockedWithTotal?.tooltip ?? '', /累计运行：1m30s/)
    assert.equal(blockedWithTotal?.tone, 'warn')

    const blockedNoPrior = panelTiming({ liveState: 'blocked', runDurationMs: 0, pendingAskSince: NOW - 18_000 })
    assert.equal(blockedNoPrior?.label, '等待审批 18s')
    assert.equal(blockedNoPrior?.tone, 'warn')

    const settledDone = panelTiming({ liveState: 'done', runDurationMs: 42_500, turnCount: 2 })
    assert.equal(settledDone?.label, '42.5s')
    assert.equal(settledDone?.tone, 'settled')
    assert.equal(panelTiming({ liveState: 'idle', runDurationMs: 0 }), undefined)

    const trayBlocked = resolveTrayMemberTimingView(
      {
        liveState: 'blocked',
        runDurationMs: 30_000,
        runStartedAt: NOW - 25_000,
        pendingAskSince: NOW - 20_000,
        turnCount: 1,
      },
      NOW,
      'zh-CN',
    )
    assert.equal(trayBlocked?.label, '等待审批 20s')
    assert.equal(trayBlocked?.isWarn, true)
    for (const re of [/本轮运行：25s/, /累计运行：55s/, /已完成轮次：1/]) assert.match(trayBlocked?.tooltip ?? '', re)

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
    assert.equal(resolvePostTimeDisplay(T0 + 3_735_000, T0)?.label, '+1:02:15')
    const negFallback = resolvePostTimeDisplay(T0 - 5_000, T0)
    assert.equal(negFallback?.label, negFallback?.fullTimestamp)
  })

  test('buildSwarmTraySummary：在途成员严格按 conversationId 升序固定，不因 blocked/working 或名字字典序跳动', () => {
    const view = parseBoardView(
      boardViewFixture({
        members: [
          makeMember('worker-10', 102, { liveState: 'blocked' }),
          makeMember('worker-2', 101, { liveState: 'working' }),
          makeMember('worker-3', 103, { liveState: 'working' }),
        ],
        activeWorkingMembers: ['worker-10', 'worker-2', 'worker-3'],
      }),
    )!
    assert.deepEqual(
      buildSwarmTraySummary(view, []).items.map((i) => [i.name, i.conversationId]),
      [
        ['worker-2', 101],
        ['worker-10', 102],
        ['worker-3', 103],
      ],
    )
    const flipped = {
      ...view,
      members: view.members.map((m) => ({
        ...m,
        liveState: m.conversationId === 103 ? ('blocked' as const) : ('working' as const),
      })),
    }
    assert.deepEqual(buildSwarmTraySummary(flipped, []).items.map((i) => i.conversationId), [101, 102, 103])
  })

  test('多组列表模型：索引容量常量同步、严格边界解析、来源覆盖优先级与同名时间消歧', () => {
    assert.equal(SWARM_INDEX_CLOSED_GROUPS_CAP, MAX_INDEX_CLOSED_GROUPS)

    const indexDoc = {
      workers: [],
      groups: [
        makeGroup({
          id: 'grp-closed-older',
          title: '常规巡检',
          status: 'closed',
          activeWorkerCount: 0,
          headSeq: 4,
          createdAt: 1000,
          updatedAt: 2000,
          closedAt: 2000,
        }),
        makeGroup({
          id: 'grp-other-conv',
          title: '其他会话组',
          coordinatorConversationId: 99,
          status: 'closed',
          activeWorkerCount: 0,
          headSeq: 2,
          createdAt: 3000,
          updatedAt: 4000,
          closedAt: 4000,
        }),
        makeGroup({ id: 'grp-active', title: '常规巡检', headSeq: 5, createdAt: 5000, updatedAt: 6000 }),
      ],
    }
    assert.equal(countClosedGroupsInIndex(indexDoc), 2)
    assert.equal(countClosedGroupsInIndex(undefined), 0)

    const coordIndexOptions = listCoordinatorGroupOptions(50, indexDoc)
    assert.deepEqual(coordIndexOptions.map((g) => g.id), ['grp-active', 'grp-closed-older'])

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
          createdAt: 1000,
        },
        {
          groupId: 'grp-other',
          title: '他会话',
          coordinatorConversationId: 77,
          status: 'closed',
          headSeq: 1,
          createdAt: 1500,
          closedAt: 1600,
        },
      ],
    })!
    assert.deepEqual(parsedFallback.map((g) => g.id), ['grp-closed-older', 'grp-other', 'grp-evicted'])

    const merged = mergeSwarmGroupOptions({
      indexGroups: coordIndexOptions,
      fallbackGroups: parsedFallback,
      activeBoardGroup: makeGroup({
        id: 'grp-closed-older',
        title: '常规巡检（最新详情）',
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 4,
        createdAt: 1000,
        updatedAt: 2500,
        closedAt: 2500,
      }),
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
    )

    const labels = formatSwarmGroupOptionLabels(
      [
        {
          id: 'g1',
          title: '唯一标题',
          coordinatorConversationId: 50,
          status: 'active',
          headSeq: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'g2',
          title: '重名任务',
          coordinatorConversationId: 50,
          status: 'closed',
          headSeq: 1,
          createdAt: 2000,
          updatedAt: 2000,
        },
        {
          id: 'g3',
          title: '重名任务',
          coordinatorConversationId: 50,
          status: 'closed',
          headSeq: 1,
          createdAt: 3000,
          updatedAt: 3000,
        },
        {
          id: 'g4',
          title: '同刻重名',
          coordinatorConversationId: 50,
          status: 'closed',
          headSeq: 1,
          createdAt: 4000,
          updatedAt: 4000,
        },
        {
          id: 'g5',
          title: '同刻重名',
          coordinatorConversationId: 50,
          status: 'closed',
          headSeq: 1,
          createdAt: 4000,
          updatedAt: 4000,
        },
      ],
      (ms) => `T${Math.floor(ms / 1000)}`,
    )
    assert.deepEqual(
      ['g1', 'g2', 'g3', 'g4', 'g5'].map((id) => labels.get(id)),
      ['唯一标题', '重名任务 · T2', '重名任务 · T3', '同刻重名 · T4 #1', '同刻重名 · T4 #2'],
    )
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
      createdAt: T0 + (i + 1) * 1000,
    }))
    const full = buildSwarmPanelModel({ ...base, group: { ...base.group, headSeq: 250 }, posts: posts250 }, [], {
      recentLimit: null,
    })
    assert.equal(full.recentPosts.length, 250)
    assert.equal(full.recentPosts[0]?.seq, 1)
    assert.equal(full.recentPosts.at(-1)?.seq, 250)
    assert.ok(full.recentPosts.some((p) => p.seq === 12))
  })

  test('parseBoardReportMeta & summarizeBoardReportHeader: 合并相邻看板消息去重排序并按紧急度汇总', () => {
    const makeReport = (id: string, meta: Record<string, unknown>) => ({
      id,
      kind: 'helmx.input',
      data: { origin: 'agent', text: id, meta: { renderer: 'swarm:board-report', groupId: 'grp-1', ...meta } },
    })
    const e1 = makeReport('rep-1', {
      fromSeq: 2,
      toSeq: 3,
      postCount: 2,
      idleCatchup: true,
      activeWorkingMembers: ['verifier'],
      posts: [
        makePost(2, { to: ['coordinator'], kind: 'done', body: 'slice A', createdAt: 100 }),
        makePost(
          3,
          {
            from: 'verifier',
            to: ['coordinator'],
            kind: 'review',
            wake: false,
            refs: [2],
            body: 'old review',
            createdAt: 110,
          },
        ),
      ],
    })
    const e2 = makeReport('rep-2', {
      fromSeq: 3,
      toSeq: 5,
      postCount: 3,
      truncatedPostsCount: 1,
      activeWorkingMembers: [],
      posts: [
        makePost(
          3,
          {
            from: 'verifier',
            to: ['coordinator'],
            kind: 'review',
            wake: true,
            refs: [2],
            body: 'updated review',
            createdAt: 110,
          },
        ),
        makePost(5, { from: 'fast', to: ['coordinator'], kind: 'blocker', body: 'failed test', createdAt: 120 }),
      ],
    })

    const merged = parseBoardReportMeta({ conversationId: 50, entry: e1, entries: [e1, e2] })
    assert.equal(merged.reportCount, 2)
    assert.equal(merged.groupId, 'grp-1')
    assert.equal(merged.fromSeq, 2)
    assert.equal(merged.toSeq, 5)
    assert.equal(merged.truncatedPostsCount, 1)
    assert.equal(merged.idleCatchup, undefined)
    assert.deepEqual(merged.activeWorkingMembers, [])
    assert.deepEqual(merged.posts.map((p) => p.seq), [2, 3, 5])
    assert.equal(merged.posts[1]!.body, 'updated review')
    assert.equal(merged.postCount, 4)

    const summary = summarizeBoardReportHeader(merged.posts, merged.fromSeq, merged.toSeq, merged.reportCount)
    assert.equal(summary.isAggregated, true)
    assert.deepEqual(summary.speakers, ['author', 'verifier', 'fast'])
    assert.deepEqual(summary.kindCounts.map((k) => k.kind), ['blocker', 'done', 'review'])
    assert.equal(summary.seqRange, '#2–#5')

    const single = parseBoardReportMeta({ conversationId: 50, entry: e1 })
    assert.equal(single.reportCount, 1)
    assert.equal(single.idleCatchup, true)
  })

  test('parseSilentExitNudgeMeta: 提取 groupId / workerName / taskSeq 并容忍缺失字段', () => {
    const entry = {
      id: 'nudge-1',
      kind: 'helmx.input',
      data: {
        text: '<swarm_silent_exit_nudge group="grp-1" worker="author" taskSeq="4">...</swarm_silent_exit_nudge>',
        meta: { renderer: 'swarm:silent-exit-nudge', groupId: 'grp-1', workerName: 'author', taskSeq: 4, attempt: 1 },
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

  test('standby member: parseBoardView 保留 briefPostSeq、panel 模型与工具事实识别待命态', () => {
    const parsed = parseBoardView(
      boardViewFixture({
        headline: { text: '1 standby member(s) ready', tone: 'info', kind: 'normal' },
        activeWorkingMembers: [],
        members: [
          makeMember('verifier', 201, {
            profileId: 'assistant',
            access: 'readonly',
            liveState: 'idle',
            briefPostSeq: 1,
            readCursorSeq: 0,
            pendingWakeupSeq: 0,
            turnCount: 0,
            createdAt: T0,
          }),
        ],
        posts: [makePost(
          1,
          {
            groupId: 'grp-1',
            from: 'coordinator',
            wake: false,
            kind: 'brief',
            body: 'Standby verifier brief',
            createdAt: T0,
          },
        )],
      }),
    )!
    assert.equal(parsed.members[0]!.briefPostSeq, 1)
    assert.equal(isMemberStandby(parsed.members[0]!), true)
    assert.equal(buildSwarmPanelModel(parsed, []).rows[0]!.standby, true)
    assert.equal(resolvePanelHeadlineText(parsed, 'en'), '1 standby member ready')
    assert.equal(resolvePanelHeadlineText(parsed, 'zh-CN'), '1 名待命成员已就绪')

    assert.equal(
      resolveSwarmToolFacts(
        'swarm_dispatch_worker',
        { name: 'verifier', prompt: 'Wait for author', wake: false },
        { groupId: 'grp-1', memberName: 'verifier', workerConversationId: 201, seq: 1, wake: false },
      ).wake,
      false,
    )
    assert.equal(
      resolveSwarmToolFacts(
        'swarm_dispatch_worker',
        { name: 'verifier', prompt: 'Wait for author', wake: false },
        undefined,
      ).wake,
      false,
    )
  })

  test('成员卡 worktree 紧凑摘要剥离 helmx/spawn- 前缀并隐藏零值噪音，看板审计摘要保留完整事实', () => {
    assert.equal(
      panelMemberWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 0, dirtyCount: 0 }, 'zh-CN'),
      'db6daa38',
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
    )
    assert.equal(
      panelWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 2, dirtyCount: 0 }, 'zh-CN'),
      'helmx/spawn-db6daa38 · 领先 2 提交 · 未提交 0',
    )
  })
})
