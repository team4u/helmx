/**
 * builtin:swarm 纯模型与 UI 注册契约测试（无 DOM / Happy-DOM / esbuild 依赖，归入 pure 池）。
 */
import assert from 'node:assert/strict'
import { makeConversation } from './helpers/fixtures.js'
import { describe, test } from 'vitest'
import { COMPOSER_DOCK_SLOT, parseNonEmptyLocalizedText, type HelmxPluginContext, type LocalizedText, type ToolViewSpec } from '@helmx/protocol'
import {
  SWARM_INDEX_CLOSED_GROUPS_CAP, boardProgressOf, countClosedGroupsInIndex, formatSwarmGroupOptionLabels,
  isMemberDelivered, isMemberStandby, listCoordinatorGroupOptions, mergeSwarmGroupOptions, parseBoardPost,
  parseBoardReadPage, parseBoardReportMeta, parseBoardView, parseListGroupsResponse, parseSilentExitNudgeMeta,
  summarizeBoardReportHeader,
} from '../../plugins/src/swarm/client/board-model.js'
import { findToolView } from '../src/conversation/timeline-plugins.js'
import { MAX_INDEX_CLOSED_GROUPS, postDigestLine } from '../../plugins/src/swarm/contracts.js'
import { panelMemberWorktreeSummary, panelWorktreeSummary, resolvePanelHeadlineText } from '../../plugins/src/swarm/client/copy.js'
import { linkifyPostRefs } from '../../plugins/src/swarm/client/model-post-nav.js'
import { buildSwarmTraySummary } from '../../plugins/src/swarm/client/model-tray.js'
import { resolveGroupTimingView, resolvePanelMemberTimingView, resolvePostTimeDisplay, resolveTrayMemberTimingView } from '../../plugins/src/swarm/client/model-timing.js'
import { resolveSwarmToolFacts } from '../../plugins/src/swarm/client/model-tool-view.js'
import { SWARM_WORKBENCH_PANEL_ID } from '../../plugins/src/swarm/client/models.js'
import { buildSwarmPanelModel } from '../../plugins/src/swarm/client/model-panel.js'
import { T0, makeGroup, makeMember, makePost, boardViewFixture } from './helpers/swarm-board.js'
import { registerSwarmUi } from '../../plugins/src/swarm/ui.js'

const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
describe('swarm-client-model', () => {
  test('UI 注册契约：toolView/slot/workbenchPanel/回执/补全源，零 screen 与顶栏 action，双语文案非空且无 Emoji', () => {
    const recorded: Array<{ method: string; spec: Record<string, unknown> }> = []
    const uiProxy = new Proxy({}, { get: (_t, prop: string) => (spec: Record<string, unknown>) => recorded.push({ method: prop, spec }) })
    registerSwarmUi({ ui: uiProxy } as unknown as HelmxPluginContext)
    const byMethod = (m: string) => recorded.filter((r) => r.method === m).map((r) => r.spec)

    const toolViews = byMethod('toolView') as unknown as ToolViewSpec[]
    const catalog = toolViews.map(view => ({ pluginId: 'builtin:swarm', spec: view as unknown as ToolViewSpec }))
    assert.equal(new Set(toolViews.map(view => view.id)).size, 10)
    for (const view of toolViews) {
      assert.ok(!view.placement && !view.client && !view.replaceRow && view.title)
      assert.deepEqual(view.line?.map(row => row.source), ['meta', 'input'])
      const name = `swarm_${view.actionId}`
      assert.deepEqual(view.toolNames, [name])
      for (const tool of [name, `mcp__helmx__${name}`]) assert.equal(findToolView(tool, catalog)?.spec.id, view.id)
      for (const tool of ['run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
        assert.equal(findToolView(tool, catalog, { actionId: `builtin:swarm.${view.actionId}` })?.spec.id, view.id)
      }
      assert.deepEqual(view.detailClient, { module: 'conversation.tsx', export: 'SwarmToolDetail' })
    }
    assert.deepEqual(toolViews.filter(view => view.line?.some(row => row.model)).flatMap(view => view.toolNames).sort(), ['swarm_dispatch_worker', 'swarm_switch_worker_model'])
    assert.deepEqual(toolViews.flatMap(view => view.toolNames).sort(), [
      'swarm_abort_worker', 'swarm_archive_worker', 'swarm_board_post', 'swarm_board_read', 'swarm_board_status',
      'swarm_close_group', 'swarm_create_group', 'swarm_dispatch_worker', 'swarm_inspect_worker',
      'swarm_switch_worker_model',
    ])
    assert.deepEqual(byMethod('slot').map(({ target, scope }) => ({ target, scope })), [{ target: COMPOSER_DOCK_SLOT, scope: { tags: ['swarm-coordinator'] } }])

    const panels = byMethod('workbenchPanel')
    assert.deepEqual([panels.length, panels[0]!['id'], SWARM_WORKBENCH_PANEL_ID], [1, 'groups', 'groups'])
    assert.deepEqual(panels[0]!['scope'], { tags: ['swarm-coordinator', 'swarm-coordinator-archived', 'swarm-worker', 'swarm-worker-archived'] })
    assert.deepEqual(panels[0]!['badge'], { doc: 'board-badges', byConversationField: 'byConversation' })

    for (const forbidden of ['screen', 'action', 'sidebarItem', 'command']) assert.equal(byMethod(forbidden).length, 0, forbidden)
    assert.deepEqual(byMethod('timelineRenderer').map((r) => (r['matchMeta'] as { renderer: string }).renderer), ['swarm:board-report', 'swarm:board-wakeup', 'swarm:silent-exit-nudge'])
    assert.deepEqual(byMethod('composerCompleter').map(({ id, trigger, source }) => ({ id, trigger, source })), [
      { id: 'swarm-board-members', trigger: '@', source: { kind: 'action', actionId: 'complete_board_members' } },
    ])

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

  test('纯模型抽查：严格边界解析、正交交付进度与 linkifyPostRefs', () => {
    const validView = parseBoardView(boardViewFixture())!
    assert.ok(validView !== undefined)
    assert.equal(postDigestLine('line one\nline two', 10), 'line one')
    assert.equal(postDigestLine('   \n second  line ', 40), 'second line')

    const samplePost = (boardViewFixture()['posts'] as Array<Record<string, unknown>>)[0]!
    for (const bad of [
      parseBoardView({ group: null }), parseBoardView(undefined),
      parseBoardView(boardViewFixture({ group: makeGroup({ status: 'weird' }) })),
      parseBoardPost({ ...samplePost, kind: 'invented' }), parseBoardPost({ ...samplePost, from: '' }),
      parseBoardReadPage({ groupId: 'g1', headSeq: 1, posts: [{ ...samplePost, kind: 'bad' }] }),
    ]) assert.equal(bad, undefined)

    const baseMember = validView.members[0]!
    assert.equal(isMemberDelivered({ ...baseMember, liveState: 'idle', lastOutboundEdge: { seq: 2, to: ['verifier'], kind: 'handoff' } }), true)
    assert.equal(isMemberDelivered({ ...baseMember, liveState: 'idle', lastOutboundEdge: undefined }), false)
    assert.deepEqual(
      boardProgressOf([
        { ...baseMember, liveState: 'idle', lastOutboundEdge: { seq: 2, to: ['coordinator'], kind: 'done' } },
        { ...validView.members[1]!, liveState: 'working' },
      ]),
      { done: 1, total: 2 },
    )
    assert.equal(
      linkifyPostRefs('见 #12 与（#5），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```', 20),
      '见 [#12](#swarm-post-12) 与（[#5](#swarm-post-5)），忽略 `#9` 与 [已链接 #8](https://example.com) 与自身 #20。\n```\n#7 in fence\n```',
    )
  })

  test('时间观测纯模型与边界解析：宽松解析成员耗时、结单冻结总耗时、首轮去重/多轮累计/阻塞等待与黑板时间偏移', () => {
    const NOW = T0 + 185_000
    const [baseA, baseB] = boardViewFixture()['members'] as Array<Record<string, unknown>>
    const parsed = parseBoardView(boardViewFixture({
      group: makeGroup({ id: 'grp-time', title: '耗时观测组', headSeq: 2, updatedAt: T0 + 60_000 }),
      members: [
        { ...baseA, liveState: 'done', runDurationMs: 42_500, turnCount: 3, runStartedAt: -10, pendingAskSince: 'bad' },
        { ...baseB, liveState: 'working', runDurationMs: 45_000, runStartedAt: NOW - 12_000, turnCount: 1.5 },
      ],
    }))!
    assert.deepEqual(
      [parsed.members[0]!.runDurationMs, parsed.members[0]!.turnCount, parsed.members[0]!.runStartedAt, parsed.members[0]!.pendingAskSince, parsed.members[1]!.runDurationMs, parsed.members[1]!.runStartedAt, parsed.members[1]!.turnCount],
      [42_500, 3, undefined, undefined, 45_000, NOW - 12_000, undefined],
    )

    const activeTiming = resolveGroupTimingView(parsed.group, buildSwarmPanelModel(parsed, []).rows, NOW, 'zh-CN')!
    assert.equal(activeTiming.label, '3m05s')
    for (const re of [/端到端总耗时：3m05s/, /全员累计运行：1m39s/, /创建时间：/]) assert.match(activeTiming.tooltip, re)
    assert.doesNotMatch(activeTiming.tooltip, /结单时间：/)

    const closedBoard = parseBoardView(boardViewFixture({
      group: makeGroup({ id: 'grp-closed', title: '已结单组', status: 'closed', activeWorkerCount: 0, headSeq: 2, updatedAt: T0 + 125_000, closedAt: T0 + 125_000 }),
      members: [
        { ...baseA, lifecycle: 'archived', archivedAt: T0 + 120_000, liveState: 'missing', runDurationMs: 42_500, turnCount: 2 },
        { ...baseB, lifecycle: 'archived', archivedAt: T0 + 125_000, liveState: 'missing', runDurationMs: 25_000, turnCount: 1 },
      ],
      activeWorkingMembers: [],
    }))!
    const closedTiming = resolveGroupTimingView(closedBoard.group, buildSwarmPanelModel(closedBoard, []).rows, undefined, 'zh-CN')!
    assert.equal(closedTiming.label, '2m5s')
    for (const re of [/端到端总耗时：2m5s/, /全员累计运行：1m8s/, /创建时间：/, /结单时间：/]) assert.match(closedTiming.tooltip, re)

    const panelCases: Array<[Parameters<typeof resolvePanelMemberTimingView>[0], string | undefined, string | undefined, RegExp[]]> = [
      [{ liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0 }, '12s', 'live', []],
      [{ liveState: 'working', runDurationMs: 45_000, runStartedAt: NOW - 12_000, turnCount: 2 }, '12s', undefined, [/累计运行：57s/, /本轮运行：12s/, /已完成轮次：2/, /加入时间：/]],
      [{ liveState: 'blocked', runDurationMs: 60_000, runStartedAt: NOW - 30_000, pendingAskSince: NOW - 25_000, turnCount: 1 }, '等待审批 25s', 'warn', [/累计运行：1m30s/]],
      [{ liveState: 'blocked', runDurationMs: 0, pendingAskSince: NOW - 18_000 }, '等待审批 18s', 'warn', []],
      [{ liveState: 'done', runDurationMs: 42_500, turnCount: 2 }, '42.5s', 'settled', []],
      [{ liveState: 'idle', runDurationMs: 0 }, undefined, undefined, []],
    ]
    for (const [m, label, tone, tooltipRes] of panelCases) {
      const res = resolvePanelMemberTimingView({ lifecycle: 'active', createdAt: T0, ...m }, 'active', NOW, 'zh-CN')
      if (label === undefined) { assert.equal(res, undefined); continue }
      assert.equal(res?.label, label)
      if (tone !== undefined) assert.equal(res?.tone, tone)
      for (const re of tooltipRes) assert.match(res?.tooltip ?? '', re)
    }

    const trayBlocked = resolveTrayMemberTimingView({ liveState: 'blocked', runDurationMs: 30_000, runStartedAt: NOW - 25_000, pendingAskSince: NOW - 20_000, turnCount: 1 }, NOW, 'zh-CN')
    assert.deepEqual([trayBlocked?.label, trayBlocked?.isWarn], ['等待审批 20s', true])
    for (const re of [/本轮运行：25s/, /累计运行：55s/, /已完成轮次：1/]) assert.match(trayBlocked?.tooltip ?? '', re)
    const trayWorking = resolveTrayMemberTimingView({ liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 9_000, turnCount: 0 }, NOW, 'en')
    assert.deepEqual([trayWorking?.label, trayWorking?.isWarn], ['9s', false])

    const postOffset = resolvePostTimeDisplay(T0 + 15_000, T0)
    assert.equal(postOffset?.label, '+00:15')
    assert.match(postOffset?.fullTimestamp ?? '', /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    assert.equal(resolvePostTimeDisplay(T0 + 3_735_000, T0)?.label, '+1:02:15')
    const negFallback = resolvePostTimeDisplay(T0 - 5_000, T0)
    assert.equal(negFallback?.label, negFallback?.fullTimestamp)
  })

  test('buildSwarmTraySummary：在途成员严格按 conversationId 升序固定，不因 blocked/working 或名字字典序跳动', () => {
    const view = parseBoardView(boardViewFixture({
      members: [makeMember('worker-10', 102, { liveState: 'blocked' }), makeMember('worker-2', 101, {}), makeMember('worker-3', 103, {})],
      activeWorkingMembers: ['worker-10', 'worker-2', 'worker-3'],
    }))!
    assert.deepEqual(buildSwarmTraySummary(view, []).items.map((i) => [i.name, i.conversationId]), [['worker-2', 101], ['worker-10', 102], ['worker-3', 103]])
    const flipped = { ...view, members: view.members.map((m) => ({ ...m, liveState: m.conversationId === 103 ? ('blocked' as const) : ('working' as const) })) }
    assert.deepEqual(buildSwarmTraySummary(flipped, []).items.map((i) => i.conversationId), [101, 102, 103])
  })

  test('工作台以会话当前模型展示活跃成员，归档后固定在归档模型和思考强度', () => {
    const view = parseBoardView(boardViewFixture({ members: [
      makeMember('author', 51, { model: 'provider/dispatched', thinkingLevel: 'low' }),
      makeMember('reviewer', 52, { lifecycle: 'archived', model: 'provider/archived', thinkingLevel: 'medium' }),
    ] }))!
    const conversations = [51, 52].map(id => makeConversation({ id, model: 'provider/current', thinkingLevel: 'high' }))
    assert.deepEqual(buildSwarmPanelModel(view, conversations).rows.map(m => [m.model, m.thinkingLevel]), [
      ['provider/current', 'high'], ['provider/archived', 'medium'],
    ])
  })

  test('多组列表模型：索引容量常量同步、严格边界解析、来源覆盖优先级与同名时间消歧', () => {
    assert.equal(SWARM_INDEX_CLOSED_GROUPS_CAP, MAX_INDEX_CLOSED_GROUPS)
    const indexDoc = {
      workers: [],
      groups: [
        makeGroup({ id: 'grp-closed-older', title: '常规巡检', status: 'closed', activeWorkerCount: 0, headSeq: 4, createdAt: 1000, updatedAt: 2000, closedAt: 2000 }),
        makeGroup({ id: 'grp-other-conv', title: '其他会话组', coordinatorConversationId: 99, status: 'closed', activeWorkerCount: 0, headSeq: 2, createdAt: 3000, updatedAt: 4000, closedAt: 4000 }),
        makeGroup({ id: 'grp-active', title: '常规巡检', headSeq: 5, createdAt: 5000, updatedAt: 6000 }),
      ],
    }
    assert.deepEqual([countClosedGroupsInIndex(indexDoc), countClosedGroupsInIndex(undefined)], [2, 0])
    const coordIndexOptions = listCoordinatorGroupOptions(50, indexDoc)
    assert.deepEqual(coordIndexOptions.map((g) => g.id), ['grp-active', 'grp-closed-older'])

    assert.deepEqual([parseListGroupsResponse(null), parseListGroupsResponse({ groups: 'bad' })], [undefined, undefined])
    const parsedFallback = parseListGroupsResponse({
      groups: [
        { groupId: '', title: 'bad', coordinatorConversationId: 50, status: 'closed' },
        { groupId: 'grp-evicted', title: '更早历史组', coordinatorConversationId: 50, status: 'closed', headSeq: 12, createdAt: 500, closedAt: 900 },
        { groupId: 'grp-closed-older', title: '旧快照标题', coordinatorConversationId: 50, status: 'active', headSeq: 1, createdAt: 1000 },
        { groupId: 'grp-other', title: '他会话', coordinatorConversationId: 77, status: 'closed', headSeq: 1, createdAt: 1500, closedAt: 1600 },
      ],
    })!
    assert.deepEqual(parsedFallback.map((g) => g.id), ['grp-closed-older', 'grp-other', 'grp-evicted'])

    const merged = mergeSwarmGroupOptions({
      indexGroups: coordIndexOptions, fallbackGroups: parsedFallback,
      activeBoardGroup: makeGroup({ id: 'grp-closed-older', title: '常规巡检（最新详情）', status: 'closed', activeWorkerCount: 0, headSeq: 4, createdAt: 1000, updatedAt: 2500, closedAt: 2500 }),
      placeholderGroupId: 'grp-missing-404', coordinatorConversationId: 50,
    })
    assert.deepEqual(merged.map((g) => [g.id, g.title, g.status]), [
      ['grp-active', '常规巡检', 'active'], ['grp-closed-older', '常规巡检（最新详情）', 'closed'],
      ['grp-evicted', '更早历史组', 'closed'], ['grp-missing-404', 'grp-missing-404', 'closed'],
    ])

    const labels = formatSwarmGroupOptionLabels(
      ([['g1', '唯一标题', 'active', 1000], ['g2', '重名任务', 'closed', 2000], ['g3', '重名任务', 'closed', 3000], ['g4', '同刻重名', 'closed', 4000], ['g5', '同刻重名', 'closed', 4000]] as const)
        .map(([id, title, status, ts]) => ({ id, title, status, coordinatorConversationId: 50, headSeq: 1, createdAt: ts, updatedAt: ts })),
      (ms) => `T${Math.floor(ms / 1000)}`,
    )
    assert.deepEqual(['g1', 'g2', 'g3', 'g4', 'g5'].map((id) => labels.get(id)), ['唯一标题', '重名任务 · T2', '重名任务 · T3', '同刻重名 · T4 #1', '同刻重名 · T4 #2'])
  })

  test('buildSwarmPanelModel(recentLimit: null) 完整保留 250 条帖子与 #12（不发生 slice(0, 200) 截断）', () => {
    const base = parseBoardView(boardViewFixture())!
    const posts250 = Array.from({ length: 250 }, (_, i) => ({
      ...makePost(i + 1, { groupId: base.group.id, refs: i + 1 === 250 ? [12] : [], createdAt: T0 + (i + 1) * 1000 }), kind: 'handoff' as const,
    }))
    const full = buildSwarmPanelModel({ ...base, group: { ...base.group, headSeq: 250 } }, [], { posts: posts250, recentLimit: null })
    assert.deepEqual([full.recentPosts.length, full.recentPosts[0]?.seq, full.recentPosts.at(-1)?.seq], [250, 1, 250])
    assert.ok(full.recentPosts.some((p) => p.seq === 12))
  })

  test('parseBoardReportMeta / summarizeBoardReportHeader / parseSilentExitNudgeMeta', () => {
    const makeReport = (id: number, meta: Record<string, unknown>) => ({
      id, kind: 'helmx.input', data: { origin: 'agent', text: id, meta: { renderer: 'swarm:board-report', groupId: 'grp-1', ...meta } },
    })
    const e1 = makeReport(101, {
      fromSeq: 2, toSeq: 3, postCount: 2, idleCatchup: true, activeWorkingMembers: ['verifier'],
      posts: [
        makePost(2, { to: ['coordinator'], kind: 'done', body: 'slice A', createdAt: 100 }),
        makePost(3, { from: 'verifier', to: ['coordinator'], kind: 'review', wake: false, refs: [2], body: 'old review', createdAt: 110 }),
      ],
    })
    const e2 = makeReport(102, {
      fromSeq: 3, toSeq: 5, postCount: 3, truncatedPostsCount: 1, activeWorkingMembers: [],
      posts: [
        makePost(3, { from: 'verifier', to: ['coordinator'], kind: 'review', wake: true, refs: [2], body: 'updated review', createdAt: 110 }),
        makePost(5, { from: 'fast', to: ['coordinator'], kind: 'blocker', body: 'failed test', createdAt: 120 }),
      ],
    })

    const merged = parseBoardReportMeta({ conversationId: 50, entry: e1, entries: [e1, e2] })
    assert.deepEqual([merged.groupId, merged.fromSeq, merged.toSeq, merged.truncatedPostsCount, merged.idleCatchup, merged.postCount], ['grp-1', 2, 5, 1, undefined, 4])
    assert.deepEqual(merged.activeWorkingMembers, [])
    assert.deepEqual(merged.posts.map((p) => p.seq), [2, 3, 5])
    assert.equal(merged.posts[1]!.body, 'updated review')

    const summary = summarizeBoardReportHeader(merged.posts, merged.fromSeq, merged.toSeq)
    assert.deepEqual([summary.seqRange, summary.speakers, summary.kindCounts.map((k) => k.kind)], ['#2–#5', ['author', 'verifier', 'fast'], ['blocker', 'done', 'review']])

    const single = parseBoardReportMeta({ conversationId: 50, entry: e1 })
    assert.equal(single.idleCatchup, true)

    const nudge = parseSilentExitNudgeMeta({
      conversationId: 51,
      entry: { id: 3, kind: 'helmx.input', data: { text: '<swarm_silent_exit_nudge group="grp-1" worker="author" taskSeq="4">...</swarm_silent_exit_nudge>', meta: { renderer: 'swarm:silent-exit-nudge', groupId: 'grp-1', workerName: 'author', taskSeq: 4, attempt: 1 } } },
    })
    assert.deepEqual([nudge.renderer, nudge.groupId, nudge.workerName, nudge.taskSeq, nudge.attempt], ['swarm:silent-exit-nudge', 'grp-1', 'author', 4, 1])
    assert.match(nudge.rawText, /swarm_silent_exit_nudge/)
  })

  test('standby member 与成员卡/看板 worktree 摘要契约', () => {
    const parsed = parseBoardView(boardViewFixture({
      headline: { text: '1 standby member(s) ready', tone: 'info', kind: 'normal' }, activeWorkingMembers: [],
      members: [makeMember('verifier', 201, { profileId: 'assistant', access: 'readonly', liveState: 'idle', briefPostSeq: 1, readCursorSeq: 0, pendingWakeupSeq: 0, turnCount: 0, createdAt: T0 })],
      posts: [makePost(1, { groupId: 'grp-1', from: 'coordinator', wake: false, kind: 'brief', body: 'Standby verifier brief', createdAt: T0 })],
    }))!
    assert.equal(buildSwarmPanelModel(parsed, []).status, 'idle')
    const pending = [makeConversation({ id: parsed.members[0]!.conversationId, pendingAskCount: 1 })]
    assert.equal(buildSwarmPanelModel(parsed, pending).status, 'attention')
    assert.equal(buildSwarmTraySummary(parsed, pending).blockedCount, 1)
    const closed = { ...parsed, group: { ...parsed.group, status: 'closed' as const } }
    assert.equal(buildSwarmTraySummary(closed, pending).items.length, 0)
    assert.deepEqual([parsed.members[0]!.briefPostSeq, isMemberStandby(parsed.members[0]!), buildSwarmPanelModel(parsed, []).rows[0]!.standby], [1, true, true])
    // 态势摘要去重：待命 / 执行中 / 空闲名单由成员卡承载，面板不再重复；仅无活跃成员时保留派工引导
    assert.deepEqual([resolvePanelHeadlineText(parsed, 'en'), resolvePanelHeadlineText(parsed, 'zh-CN')], ['', ''])
    const working = parseBoardView(boardViewFixture({ headline: { text: 'Active: @verifier', tone: 'info', kind: 'normal' } }))!
    assert.equal(resolvePanelHeadlineText(working, 'zh-CN'), '')
    const emptyMembers = parseBoardView(boardViewFixture({ headline: { text: 'Group ready — dispatch peer roles to start collaboration', tone: 'info', kind: 'normal' }, members: [], activeWorkingMembers: [] }))!
    assert.deepEqual([resolvePanelHeadlineText(emptyMembers, 'en'), resolvePanelHeadlineText(emptyMembers, 'zh-CN')], ['Group ready — dispatch peer roles to start collaboration', '编组已就绪 — 请派工对等成员开始协同'])

    const dispatchInput = { name: 'verifier', prompt: 'Wait for author', wake: false }
    assert.equal(resolveSwarmToolFacts('swarm_dispatch_worker', dispatchInput, { groupId: 'grp-1', memberName: 'verifier', workerConversationId: 201, seq: 1, wake: false }).wake, false)
    assert.equal(resolveSwarmToolFacts('swarm_dispatch_worker', dispatchInput, undefined).wake, false)

    assert.equal(panelMemberWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 0, dirtyCount: 0 }, 'zh-CN'), 'db6daa38')
    assert.equal(panelMemberWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 2, dirtyCount: 0, additions: 42, deletions: 8 }, 'zh-CN'), 'db6daa38 · 领先 2 提交 · +42 −8')
    assert.equal(panelMemberWorktreeSummary({ branch: 'helmx/author', commitsAhead: 1, dirtyCount: 3 }, 'en'), 'helmx/author · +1 commits · 3 uncommitted')
    assert.equal(panelWorktreeSummary({ branch: 'helmx/spawn-db6daa38', commitsAhead: 2, dirtyCount: 0 }, 'zh-CN'), 'helmx/spawn-db6daa38 · 领先 2 提交 · 未提交 0')
  })
})
