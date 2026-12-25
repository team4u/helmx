/**
 * 会话总览与侧栏工作集纯模型测试（零 happy-dom / React 依赖，归入 pure 池）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  buildArchivedOverviewCards, buildOverviewActiveFilters, buildOverviewCards, buildSidebarGroupedWorkingSet,
  filterOverviewCards, groupOverviewCards, isOverviewDescendantActive, isOverviewLongRunning, isOverviewLongWaiting,
  loadSidebarGroupBy, overviewBucketCounts, overviewDescendantMatchesQuery, overviewFilterAvailability, overviewFilterParamsRepair,
  overviewNodeKey, overviewNodeOptions, overviewProfileOptions, overviewProjectKey, overviewProjectLabel,
  overviewProjectOptions, overviewShouldShowSectionHeaders, parseOverviewFilterParams, resolveErrorJumpTarget,
  resolveOverviewCardTiming, resolveOverviewDescendantChipAnchor, resolveSidebarOverviewDescendants,
  resolveSidebarOverviewPrimaryTarget, resolveUnreadFinalResultTarget, saveSidebarGroupBy,
  OVERVIEW_DESCENDANT_LIMIT, OVERVIEW_LONG_RUNNING_THRESHOLD_MS, OVERVIEW_LONG_WAITING_THRESHOLD_MS,
  SIDEBAR_DESCENDANT_AUTO_LIMIT, SIDEBAR_GROUP_BY_STORAGE_KEY, SIDEBAR_PER_GROUP_QUIET_LIMIT, SIDEBAR_RECENT_QUIET_LIMIT,
  type OverviewCard,
} from '../src/overview/overview-model.js'
import { conversationScopeKey, readConversationDirectory, resolveConversationScope, scopedAgentTarget, scopeOverviewCards } from '../src/overview/conversation-groups.js'
import { buildAgentStandings, buildNewTopicCandidates } from '../src/shell/sidebar-model.js'
import { formatLocationHash, hashHasPrimaryTarget, parseLocationHash, shouldPushLocationHistory } from '../src/lib/url-hash-model.js'
import { spaceForTarget } from '../src/lib/types.js'

const enT = createWebTranslator('en')
const BASE_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary => ({
  title: `会话 ${partial.id}`, profileId: 'assistant', tags: [], cwd: '/tmp', model: 'zhipu/glm-4.6', thinkingLevel: '',
  status: 'idle', stateChangeSeq: 1, completionSeq: 1, unread: false, pinned: false, pendingAskCount: 0,
  createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial,
})
const buildCards = (
  conversations: ConversationSummary[], background: ConversationBackgroundIndex = new Map(),
  overrides: { profiles?: Array<{ id: string; name?: string; managedByPlugin?: string }>; plugins?: Array<{ id: string; enabled: boolean }> } = {},
) => buildOverviewCards({ conversations, background, profiles: overrides.profiles ?? [], plugins: overrides.plugins ?? [], t: enT })
const idsOf = (cards: ReadonlyArray<OverviewCard>): number[] => cards.map((c) => c.root.id)

test('conversation grouping validates public documents and keeps same-named groups isolated by provider', () => {
  const item = { pluginId: 'demo', spec: { id: 'spaces', label: 'Spaces', target: 'screen:demo/spaces', conversationGroups: { doc: 'index', label: 'Space', groupParam: 'space' } } }
  const doc = { revision: 1, groups: [{ id: 'one/two', label: 'Space A' }, { id: 'old', label: 'Old', archived: true }], byConversation: { 1: 'one/two', 2: 'old' } }
  for (const invalid of [null, {}, { ...doc, revision: '1' }, { ...doc, groups: [...doc.groups, doc.groups[0]] },
    { ...doc, groups: [{ id: 'one', label: 'One', cwd: 5 }] }, { ...doc, byConversation: [] }, { ...doc, byConversation: { 1: false } }]) {
    assert.equal(readConversationDirectory(item, invalid, 'en'), undefined)
  }
  const directory = readConversationDirectory(item, doc, 'en')!
  const other = readConversationDirectory({ ...item, pluginId: 'other' }, doc, 'en')!
  const key = conversationScopeKey(directory, 'one/two')
  assert.equal(resolveConversationScope([other], key), undefined)
  assert.equal(resolveConversationScope([directory], conversationScopeKey(directory, 'old')), undefined)
  const scope = resolveConversationScope([other, directory], key)
  const unlinked = resolveConversationScope([directory], conversationScopeKey(directory))
  const cards = buildCards([conv({ id: 1 }), conv({ id: 2 }), conv({ id: 3 })])
  assert.deepEqual(idsOf(scopeOverviewCards(cards, scope)), [1])
  assert.deepEqual(idsOf(scopeOverviewCards(cards, unlinked)), [3])
  assert.deepEqual(scopedAgentTarget('coder', scope), { kind: 'agent', profileId: 'coder', draftScope: { pluginId: 'demo', id: 'one/two' } })
  assert.deepEqual(scopedAgentTarget('coder', unlinked), { kind: 'agent', profileId: 'coder' })
  assert.deepEqual(overviewFilterParamsRepair({ group: directory.key, scope: key }), null)
})

test('buildOverviewCards：桶序+倒序、信号优先后代、memberIds 与暴露边界', () => {
  const ordered = buildCards([
    conv({ id: 1, status: 'blocked' }), conv({ id: 2, status: 'working' }), conv({ id: 3, status: 'done', unread: true }),
    conv({ id: 4, status: 'idle' }), conv({ id: 5, status: 'done', unread: false }),
  ])
  assert.deepEqual(ordered.map((c) => [c.root.id, c.bucket]), [[1, 'needs_attention'], [3, 'unread_done'], [2, 'running'], [5, 'quiet'], [4, 'quiet']])

  const members = [
    conv({ id: 1, createdAt: 9000, updatedAt: 9000 }), conv({ id: 11, parentConversationId: 1, createdAt: 9100 }),
    conv({ id: 12, parentConversationId: 1, status: 'blocked', createdAt: 9200 }), conv({ id: 13, parentConversationId: 1, status: 'working', createdAt: 9300 }),
    ...[14, 15, 16, 17].map((id, i) => conv({ id, parentConversationId: 1, createdAt: 9400 + i * 100 })),
  ]
  const [card] = buildCards(members)
  assert.equal(card!.descendants.length, members.length - 1)
  assert.deepEqual(card!.descendants.slice(0, OVERVIEW_DESCENDANT_LIMIT).map((d) => d.conv.id), [13, 12, 17, 16, 15])
  assert.deepEqual([card!.hiddenDescendantCount, card!.targetConversationId, card!.summaryText], [members.length - 1 - OVERVIEW_DESCENDANT_LIMIT, 12, '2 sub-conversations active'])

  assert.equal(buildCards([conv({ id: 1, tags: [ARCHIVED_TAG], status: 'working' })]).length, 0)
  assert.equal(buildCards([conv({ id: 2, status: 'working' })], new Map(), { profiles: [{ id: 'assistant', managedByPlugin: 'builtin:off' }], plugins: [{ id: 'builtin:off', enabled: false }] }).length, 0)
  assert.equal(buildCards([conv({ id: 3, status: 'working', profileId: 'coder' })], new Map(), { profiles: [{ id: 'coder', name: '编码专员' }] })[0]!.profileLabel, '编码专员')

  const byId = new Map(buildCards([conv({ id: 1, status: 'working' }), conv({ id: 11, parentConversationId: 1 }), conv({ id: 3, tags: [ARCHIVED_TAG] }), conv({ id: 4 })]).map((c) => [c.root.id, c]))
  assert.deepEqual([byId.get(1)!.memberIds, byId.get(4)!.memberIds, byId.has(3), byId.get(1)!.automated], [[1, 11], [4], false, false])
})

test('filterOverviewCards / overviewBucketCounts：多维 AND 组合、query 检索与上下文计数', () => {
  const cards = buildCards([
    conv({ id: 1, title: '出错的重构', status: 'blocked', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, title: '待审批子任务', status: 'blocked', createdAt: 9100, updatedAt: 9200 }),
    conv({ id: 2, title: '在跑的调研', status: 'working', profileId: 'coder', nodeId: 'remote-1', doing: '正在检索文档', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 3, title: '安静会话', profileId: 'coder', createdAt: 7000, updatedAt: 7000 }),
  ])
  const base = { bucket: 'all' as const, profileId: '', nodeId: '' }
  for (const [f, exp] of [
    [base, [1, 2, 3]], [{ bucket: 'needs_attention', profileId: '', nodeId: '' }, [1]], [{ bucket: 'all', profileId: 'coder', nodeId: '' }, [2, 3]],
    [{ bucket: 'running', profileId: 'coder', nodeId: 'remote-1' }, [2]], [{ bucket: 'running', profileId: 'coder', nodeId: 'local' }, []],
    [{ ...base, query: '重构' }, [1]], [{ ...base, query: 'REFACTOR' }, []], [{ ...base, query: '检索' }, [2]],
    [{ ...base, query: '待审批' }, [1]], [{ ...base, query: '  ' }, [1, 2, 3]], [{ ...base, query: '#11' }, [1]],
    [{ ...base, query: '2' }, [2]], [{ bucket: 'running', profileId: '', nodeId: '', query: '调研' }, [2]],
  ] as Array<[Parameters<typeof filterOverviewCards>[1], number[]]>) assert.deepEqual(idsOf(filterOverviewCards(cards, f)), exp)

  assert.deepEqual([overviewNodeKey({ nodeId: undefined }), overviewNodeKey({ nodeId: 'remote-1' })], ['local', 'remote-1'])
  assert.deepEqual(overviewProfileOptions(cards).map((o) => o.id), ['assistant', 'coder'])
  assert.deepEqual(overviewNodeOptions(cards).sort(), ['local', 'remote-1'])
  assert.deepEqual(overviewBucketCounts(cards), { all: 3, needs_attention: 1, running: 1, unread_done: 0, archived: 0 })
  assert.deepEqual(overviewBucketCounts(cards, { profileId: 'coder' }), { all: 2, needs_attention: 0, running: 1, unread_done: 0, archived: 0 })
  assert.deepEqual(overviewBucketCounts(cards, { query: '安静' }), { all: 1, needs_attention: 0, running: 0, unread_done: 0, archived: 0 })

  const archived = buildArchivedOverviewCards({
    conversations: [conv({ id: 9, title: '已归档调研', profileId: 'coder', tags: [ARCHIVED_TAG], createdAt: 5000 }), conv({ id: 10, title: '已归档助理', tags: [ARCHIVED_TAG], createdAt: 4000 })],
    background: new Map(), profiles: BASE_PROFILES, plugins: [],
  })
  assert.deepEqual(overviewBucketCounts(cards, { profileId: 'coder' }, archived), { all: 2, needs_attention: 0, running: 1, unread_done: 0, archived: 1 })
})

test('parseOverviewFilterParams / Repair / groupOverviewCards / URL hash 往返', () => {
  assert.deepEqual(parseOverviewFilterParams(undefined), { bucket: 'all', profileId: '', nodeId: '', project: '', source: 'human', query: '', groupBy: 'status' })
  assert.deepEqual(
    parseOverviewFilterParams({ bucket: 'running', profile: 'coder', node: 'local', project: '/code/helm', source: 'automated', q: '调研', group: 'profile' }),
    { bucket: 'running', profileId: 'coder', nodeId: 'local', project: '/code/helm', source: 'automated', query: '调研', groupBy: 'profile' },
  )
  for (const [p, k, v] of [
    [{ source: 'all' }, 'source', 'all'], [{ bucket: 'archived' }, 'bucket', 'archived'], [{ bucket: 'bogus' }, 'bucket', 'all'],
    [{ bucket: 'all' }, 'bucket', 'all'], [{ source: 'weird' }, 'source', 'human'], [{ group: 'status' }, 'groupBy', 'status'],
    [{ group: 'project' }, 'groupBy', 'project'], [{ group: 'weird' }, 'groupBy', 'status'], [{ group: 'node' }, 'groupBy', 'node'],
    [{ profile: 'some-stale-id' }, 'profileId', 'some-stale-id'],
  ] as const) assert.equal(parseOverviewFilterParams(p)[k], v)

  for (const [p, exp] of [
    [undefined, null], [{ bucket: 'archived' }, null], [{ bucket: 'running', profile: 'coder', project: '/code/helm', source: 'automated', q: 'x', group: 'project' }, null],
    [{ bucket: 'bogus', q: 'x' }, { bucket: undefined }], [{ bucket: 'all', source: 'human', group: 'status' }, { bucket: undefined, source: undefined, group: undefined }],
    [{ source: 'weird' }, { source: undefined }], [{ group: 'invalid' }, { group: undefined }], [{ tab: 'runs' }, { tab: undefined }],
  ] as const) assert.deepEqual(overviewFilterParamsRepair(p as Record<string, string> | undefined), exp)

  const cards = buildCards([
    conv({ id: 1, title: '卡住了', profileId: 'assistant', status: 'blocked', createdAt: 9000 }),
    conv({ id: 2, title: '在跑', profileId: 'coder', nodeId: 'remote-1', status: 'working', createdAt: 8000 }),
    conv({ id: 3, title: '未读完', profileId: 'coder', status: 'done', unread: true, createdAt: 7000 }),
    conv({ id: 4, title: '安静', profileId: 'assistant', createdAt: 6000 }),
  ], new Map(), { profiles: BASE_PROFILES })
  assert.deepEqual(groupOverviewCards(cards, 'status', enT).map((g) => [g.key, g.label, idsOf(g.cards)]), [['bucket:needs_attention', 'Needs attention', [1]], ['bucket:unread_done', 'Unread completed', [3]], ['bucket:running', 'Running', [2]], ['bucket:quiet', 'Idle', [4]]])
  assert.deepEqual(groupOverviewCards(cards.filter((c) => c.bucket !== 'unread_done'), 'status', enT).map((g) => g.key), ['bucket:needs_attention', 'bucket:running', 'bucket:quiet'])
  assert.deepEqual(groupOverviewCards(cards, 'profile', enT).map((g) => [g.key, g.label, idsOf(g.cards)]), [['profile:assistant', '个人助理', [1, 4]], ['profile:coder', '编码专员', [3, 2]]])
  assert.deepEqual(groupOverviewCards(cards, 'node', enT).map((g) => [g.key, g.label, idsOf(g.cards)]), [['node:local', 'Local', [1, 3, 4]], ['node:remote-1', 'remote-1', [2]]])
  assert.deepEqual(groupOverviewCards([], 'status', enT), [])

  for (const [f, exp] of [
    [{ groupBy: 'status', bucket: 'all', profileId: '', nodeId: '' }, true], [{ groupBy: 'status', bucket: 'running', profileId: '', nodeId: '' }, false],
    [{ groupBy: 'profile', bucket: 'running', profileId: '', nodeId: '' }, true], [{ groupBy: 'profile', bucket: 'all', profileId: 'coder', nodeId: '' }, false],
    [{ groupBy: 'node', bucket: 'all', profileId: '', nodeId: 'local' }, false], [{ groupBy: 'status', bucket: 'all', profileId: 'coder', nodeId: '' }, true],
  ] as Array<[Parameters<typeof overviewShouldShowSectionHeaders>[0], boolean]>) assert.equal(overviewShouldShowSectionHeaders(f), exp)

  const parsed = parseLocationHash('#/overview')
  assert.deepEqual([parsed.primaryTarget, hashHasPrimaryTarget('#/overview'), formatLocationHash({ ...parsed, rightFrame: null, activeModal: null }), spaceForTarget({ kind: 'overview' }), parseLocationHash('#/overview?right=overview').rightFrame], [{ kind: 'overview' }, true, '#/overview', 'conversations', { kind: 'overview' }])

  const deepUrl = '#/overview?sp.bucket=running&sp.profile=coder&sp.q=%E8%B0%83%E7%A0%94&right=overview&ssp.source=automated'
  const deepParsed = parseLocationHash(deepUrl)
  assert.deepEqual(deepParsed.primaryTarget, { kind: 'overview', params: { bucket: 'running', profile: 'coder', q: '调研' } })
  assert.deepEqual(deepParsed.rightFrame, { kind: 'overview', params: { source: 'automated' } })
  const state = { ...deepParsed, activeModal: null }
  assert.equal(formatLocationHash(state), deepUrl)
  assert.deepEqual(parseLocationHash(deepUrl), state)
  const leftOv = parseLocationHash('#/c/1?sp.bucket=running&right=overview&ssp.source=automated')
  assert.deepEqual([leftOv.primaryTarget, leftOv.rightFrame], [{ kind: 'conversation', conversationId: 1 }, { kind: 'overview', params: { source: 'automated' } }])
  assert.deepEqual(parseLocationHash('#/overview?sp.bucket=running&sp.bad%20key=v&sp.profile=').primaryTarget, { kind: 'overview', params: { bucket: 'running' } })

  const navBase = { rightFrame: null, activeModal: null }
  assert.equal(shouldPushLocationHistory({ ...navBase, primaryTarget: { kind: 'overview' } }, { ...navBase, primaryTarget: { kind: 'overview', params: { bucket: 'running' } } }), false)
  assert.equal(shouldPushLocationHistory({ ...navBase, primaryTarget: { kind: 'overview', params: { bucket: 'running' } } }, { ...navBase, primaryTarget: { kind: 'overview', params: { bucket: 'running', q: 'x' } } }), false)
  assert.equal(shouldPushLocationHistory({ ...navBase, primaryTarget: { kind: 'overview', params: { bucket: 'running' } } }, { ...navBase, primaryTarget: { kind: 'conversation', conversationId: 1 } }), true)
})

test('时间观测纯函数、项目归一化分组与错误/未读跳转目标', () => {
  const now = 100_000
  const timedCards = buildCards([
    conv({ id: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 20_000, createdAt: 1000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, createdAt: 1100 }),
    conv({ id: 2, createdAt: 2000 }),
    conv({ id: 21, parentConversationId: 2, status: 'working', runStartedAt: now - 30_000, createdAt: 2100 }),
    conv({ id: 22, parentConversationId: 2, status: 'working', runStartedAt: now - 70_000, createdAt: 2200 }),
    conv({ id: 3, status: 'working', runStartedAt: now - 15_000, createdAt: 3000 }),
    conv({ id: 31, parentConversationId: 3, status: 'working', runStartedAt: now - 90_000, createdAt: 3100 }),
    conv({ id: 4, status: 'done', unread: true, runDurationMs: 125_000, createdAt: 4000 }),
    conv({ id: 5, runDurationMs: 0, createdAt: 5000 }), conv({ id: 6, status: 'working', createdAt: 6000 }),
  ])
  const byId = new Map(timedCards.map((c) => [c.root.id, c]))
  assert.deepEqual(idsOf(timedCards), [1, 4, 6, 3, 2, 5])
  for (const [id, exp] of [[1, { waitingMs: 45_000 }], [2, { runningMs: 70_000 }], [3, { runningMs: 15_000 }], [4, { settledRunMs: 125_000 }], [5, {}], [6, {}]] as const) {
    assert.deepEqual(resolveOverviewCardTiming(byId.get(id)!, now), exp)
  }
  assert.deepEqual(resolveOverviewDescendantChipAnchor(byId.get(2)!.descendants.find((d) => d.conv.id === 21)!), { kind: 'running', since: now - 30_000 })
  assert.deepEqual(resolveOverviewDescendantChipAnchor(byId.get(1)!.descendants.find((d) => d.conv.id === 11)!), { kind: 'waiting', since: now - 45_000 })

  for (const [cwd, exp] of [[' /root/code/helm/ ', '/root/code/helm'], ['/', '/'], ['C:\\', 'C:\\'], ['   ', '']] as const) assert.equal(overviewProjectKey({ cwd }), exp)
  assert.deepEqual([overviewProjectLabel('/root/code/helm'), overviewProjectLabel('/work/a/app', ['/work/a/app', '/work/b/app'])], ['helm', 'a/app'])
  assert.deepEqual([isOverviewLongRunning(OVERVIEW_LONG_RUNNING_THRESHOLD_MS - 1), isOverviewLongRunning(OVERVIEW_LONG_RUNNING_THRESHOLD_MS), isOverviewLongWaiting(OVERVIEW_LONG_WAITING_THRESHOLD_MS - 1), isOverviewLongWaiting(OVERVIEW_LONG_WAITING_THRESHOLD_MS)], [false, true, false, true])

  const projCards = buildCards([
    conv({ id: 1, title: 'pinned-old', cwd: '/work/a/app/', pinned: true, createdAt: 1000 }),
    conv({ id: 2, title: 'unpinned-new', cwd: '/work/b/app', createdAt: 9000 }),
    conv({ id: 3, title: 'tree-err', cwd: '/work/a/app', status: 'done', unread: true, lastEntryId: 88, createdAt: 5000 }),
    conv({ id: 31, parentConversationId: 3, title: 'child-failed', status: 'error', lastError: 'exit 1', lastEntryId: 91, updatedAt: 5200 }),
    conv({ id: 4, title: 'bg-running', cwd: '', runDurationMs: 42_000, createdAt: 4000 }),
  ], new Map([[4, { active: true, summary: 'Running background job' }]]))
  assert.deepEqual(idsOf(projCards), [3, 4, 1, 2])
  assert.deepEqual(projCards[0]!.errorMembers.map((m) => m.id), [31])
  assert.deepEqual(resolveErrorJumpTarget(projCards[0]!.errorMembers[0]!), { conversationId: 31, highlightEntryId: 91 })
  assert.deepEqual(resolveUnreadFinalResultTarget(conv({ id: 7, status: 'done', unread: true, lastEntryId: 120 })), { conversationId: 7, highlightEntryId: 120, hasAssistantResult: true })
  assert.deepEqual(resolveUnreadFinalResultTarget(conv({ id: 8, status: 'done', unread: true })), { conversationId: 8, hasAssistantResult: false })
  assert.deepEqual(resolveOverviewCardTiming(projCards[1]!, 100_000), { settledRunMs: 42_000 })
  assert.deepEqual(overviewProjectOptions(projCards), [{ id: '/work/a/app', label: 'a/app' }, { id: '/work/b/app', label: 'b/app' }])
  assert.deepEqual(idsOf(filterOverviewCards(projCards, { bucket: 'all', profileId: '', nodeId: '', project: '/work/a/app' })), [3, 1])
  assert.deepEqual(groupOverviewCards(projCards, 'project', enT).map((g) => [g.key, g.label, idsOf(g.cards)]), [['project:/work/a/app', 'a/app', [3, 1]], ['project:none', 'No directory', [4]], ['project:/work/b/app', 'b/app', [2]]])
  assert.equal(overviewShouldShowSectionHeaders({ groupBy: 'project', bucket: 'all', profileId: '', nodeId: '', project: '/work/a/app' }), false)
})

test('overviewFilterAvailability / buildOverviewActiveFilters：筛选只在有效时出现，已生效条件可逐项清除', () => {
  // 单角色、单节点、无项目差异、无自动化会话：四个维度都不产生筛选效果
  const flat = buildCards([conv({ id: 1 }), conv({ id: 2 })], new Map(), { profiles: BASE_PROFILES })
  assert.deepEqual(overviewFilterAvailability(flat, { automatedCount: 0, sourceFilter: 'human' }), { project: false, profile: false, node: false, source: false })
  // 仅一个项目但仍有未指定目录的会话：项目筛选保留
  const oneProject = buildCards([conv({ id: 1, cwd: '/work/alpha' }), conv({ id: 2, cwd: '' })])
  assert.deepEqual(overviewFilterAvailability(oneProject, { automatedCount: 0, sourceFilter: 'human' }), { project: true, profile: false, node: false, source: false })
  // 全部会话同属一个项目：项目筛选无效果；归档卡片也计入已知取值
  const sameProject = buildCards([conv({ id: 1, cwd: '/work/alpha' }), conv({ id: 2, cwd: '/work/alpha/' })])
  assert.equal(overviewFilterAvailability(sameProject, { automatedCount: 0, sourceFilter: 'human' }).project, false)
  const archived = buildArchivedOverviewCards({ conversations: [conv({ id: 9, tags: [ARCHIVED_TAG], nodeId: 'remote-1', profileId: 'coder', cwd: '/work/alpha' })], background: new Map(), profiles: BASE_PROFILES, plugins: [] })
  assert.deepEqual(overviewFilterAvailability([...sameProject, ...archived], { automatedCount: 0, sourceFilter: 'human' }), { project: false, profile: true, node: true, source: false })
  // 来源：有自动化会话或深链已带入时才有效
  assert.equal(overviewFilterAvailability(flat, { automatedCount: 2, sourceFilter: 'human' }).source, true)
  assert.equal(overviewFilterAvailability(flat, { automatedCount: 0, sourceFilter: 'automated' }).source, true)

  const zhT = createWebTranslator('zh-CN')
  const profileOptions = overviewProfileOptions(buildCards([conv({ id: 1, profileId: 'coder' })], new Map(), { profiles: BASE_PROFILES }))
  assert.deepEqual(buildOverviewActiveFilters({ project: '', profileId: '', nodeId: '', source: 'human', archivedView: false, profileOptions, t: enT }), [])
  assert.deepEqual(
    buildOverviewActiveFilters({ project: '/work/alpha/app', profileId: 'coder', nodeId: 'remote-1', source: 'automated', archivedView: false, profileOptions, t: enT }).map((f) => [f.kind, f.param, f.icon, f.label, f.clearLabel]),
    [
      ['project', 'project', 'folder', 'Directory app', 'Remove filter Directory: app'],
      ['profile', 'profile', 'bot', 'Agent 编码专员', 'Remove filter Agent: 编码专员'],
      ['node', 'node', 'server', 'Node remote-1', 'Remove filter Node: remote-1'],
      ['source', 'source', 'cpu', 'Source Automated', 'Remove filter Source: Automated'],
    ],
  )
  assert.deepEqual(
    buildOverviewActiveFilters({ project: '', profileId: 'ghost', nodeId: 'local', source: 'all', archivedView: false, profileOptions, t: zhT }).map((f) => [f.label, f.clearLabel]),
    [['角色 ghost', '清除筛选 角色：ghost'], ['节点 本机', '清除筛选 节点：本机'], ['来源 全部来源', '清除筛选 来源：全部来源']],
  )
  // 归档视图不暴露来源条件（归档池不分人类/自动化）
  assert.deepEqual(buildOverviewActiveFilters({ project: '', profileId: '', nodeId: '', source: 'automated', archivedView: true, profileOptions, t: enT }), [])
})

test('resolveSidebarOverviewDescendants / PrimaryTarget：活跃与命中浮现、切换不重排及宽嵌套树上限', () => {
  const vis = (card: OverviewCard, expanded: boolean, active: number[], query?: string) =>
    resolveSidebarOverviewDescendants({ card, expanded, activeConversationIds: new Set(active), ...(query ? { query } : {}) }).visible.map((d) => d.conv.id)

  const [card] = buildCards([
    conv({ id: 10, title: '主任务', createdAt: 9000 }),
    conv({ id: 11, parentConversationId: 10, title: '审批子代理', status: 'blocked', pendingAskCount: 1, pendingAskSince: 5000, createdAt: 9200 }),
    conv({ id: 12, parentConversationId: 10, title: '历史调研子代理', createdAt: 9100 }),
    conv({ id: 13, parentConversationId: 10, title: '已完成子代理', status: 'done', createdAt: 9050 }),
  ])
  assert.deepEqual([card!.targetConversationId, isOverviewDescendantActive(card!.descendants[0]!), isOverviewDescendantActive(card!.descendants[1]!)], [11, true, false])

  const def = resolveSidebarOverviewDescendants({ card: card!, expanded: false, activeConversationIds: new Set() })
  assert.deepEqual([def.visible.map((d) => d.conv.id), def.hiddenCount, def.hasCollapsibleQuiet, resolveSidebarOverviewPrimaryTarget(card!, def.visible), resolveSidebarOverviewPrimaryTarget(card!, [])], [[11], 2, true, 10, 11])
  const viewed = resolveSidebarOverviewDescendants({ card: card!, expanded: false, activeConversationIds: new Set([12]) })
  assert.deepEqual([viewed.visible.map((d) => d.conv.id), viewed.hiddenCount], [[11, 12], 1])
  assert.deepEqual([overviewDescendantMatchesQuery(card!.descendants[1]!, '调研'), overviewDescendantMatchesQuery(card!.descendants[1]!, '#12'), overviewDescendantMatchesQuery(card!.descendants[1]!, '不存在')], [true, true, false])
  assert.deepEqual(vis(card!, false, [], '调研'), [11, 12])
  const exp = resolveSidebarOverviewDescendants({ card: card!, expanded: true, activeConversationIds: new Set() })
  assert.deepEqual([exp.visible.map((d) => d.conv.id), exp.hiddenCount, exp.hasCollapsibleQuiet], [[11, 13, 12], 0, true])

  const [quietCard] = buildCards([conv({ id: 1, createdAt: 1000 }), ...[12, 13, 14, 15].map((id) => conv({ id, parentConversationId: 1, title: `worker-${id}`, createdAt: id * 100 }))])
  assert.deepEqual(quietCard!.directDescendants.map((d) => d.conv.id), [12, 13, 14, 15])
  for (const active of [[], [13], [15], [15, 13]]) assert.deepEqual(vis(quietCard!, true, active), [12, 13, 14, 15])
  assert.deepEqual([vis(quietCard!, false, [15]), vis(quietCard!, false, [15, 13])], [[15], [13, 15]])

  const [attnCard] = buildCards([conv({ id: 2, createdAt: 2000 }), conv({ id: 21, parentConversationId: 2, status: 'error', createdAt: 2500 }), conv({ id: 22, parentConversationId: 2, status: 'blocked', pendingAskCount: 1, createdAt: 2400 }), conv({ id: 23, parentConversationId: 2, createdAt: 2300 })])
  assert.deepEqual(attnCard!.directDescendants.map((d) => d.conv.id), [22, 21, 23])
  assert.deepEqual([vis(attnCard!, false, []), vis(attnCard!, false, [21]), vis(attnCard!, false, [23]), vis(attnCard!, true, [23])], [[22, 21], [22, 21], [22, 21, 23], [22, 21, 23]])

  const [cappedCard] = buildCards([conv({ id: 3, createdAt: 3000 }), ...[31, 32, 33].map((id) => conv({ id, parentConversationId: 3, status: 'error', createdAt: id * 100 })), conv({ id: 34, parentConversationId: 3, createdAt: 3400 })])
  assert.deepEqual(vis(cappedCard!, false, []), [31, 32, 33])
  const capped = resolveSidebarOverviewDescendants({ card: cappedCard!, expanded: false, activeConversationIds: new Set([34]) })
  assert.deepEqual([capped.visible.length, capped.visible.map((d) => d.conv.id), capped.hiddenCount], [SIDEBAR_DESCENDANT_AUTO_LIMIT, [31, 32, 34], 1])

  const wideConvs = [conv({ id: 100 }), ...Array.from({ length: 18 }, (_, i) => [conv({ id: 200 + i, parentConversationId: 100, title: `worker-${i}`, status: 'working' }), conv({ id: 300 + i, parentConversationId: 200 + i, title: `nested-${i}`, status: i < 5 ? 'error' : 'working' })]).flat()]
  const [wideCard] = buildCards(wideConvs)
  assert.deepEqual([wideCard!.directDescendants.length, wideCard!.descendants.length, wideCard!.directDescendants[0]!.conv.id, wideCard!.directDescendants[0]!.subtreeDescendantCount, wideCard!.directDescendants[0]!.subtreeErrorCount], [18, 36, 200, 1, 1])
  const wideCol = resolveSidebarOverviewDescendants({ card: wideCard!, expanded: false, activeConversationIds: new Set() })
  assert.deepEqual([wideCol.visible.map((i) => i.conv.id), wideCol.hiddenCount, vis(wideCard!, false, [317]), vis(wideCard!, true, []).length], [[200, 201, 202], 15, [200, 201, 217], 18])
})

test('buildNewTopicCandidates / buildSidebarGroupedWorkingSet 与分组持久化', () => {
  assert.deepEqual(buildNewTopicCandidates({
    profiles: [...BASE_PROFILES, { id: 'writer', name: '写作助手' }, { id: 'hidden', name: '已停用插件角色', managedByPlugin: 'builtin:off' }],
    conversations: [conv({ id: 1, profileId: 'assistant', updatedAt: 5000 }), conv({ id: 2, profileId: 'coder', updatedAt: 9000 }), conv({ id: 3, profileId: 'writer', updatedAt: 12000, tags: [ARCHIVED_TAG] })],
    plugins: [{ id: 'builtin:off', enabled: false }], locale: 'zh-CN',
  }, 'writer').map((c) => c.profileId), ['writer', 'assistant', 'coder'])

  const mixedConvs = [
    conv({ id: 1, title: '人类对话', profileId: 'assistant', createdAt: 1000, updatedAt: 1000 }),
    conv({ id: 2, title: 'Cron · deploy', profileId: 'coder', ownedBy: 'helmx', tags: ['trigger', 'cron:deploy'], status: 'working', createdAt: 5000, updatedAt: 5000 }),
    conv({ id: 3, title: 'Cron · alert', profileId: 'coder', ownedBy: 'helmx', tags: ['trigger', 'cron:alert'], status: 'error', createdAt: 6000, updatedAt: 6000 }),
  ]
  assert.deepEqual(buildNewTopicCandidates({ profiles: BASE_PROFILES, plugins: [], conversations: mixedConvs, locale: 'en' }).map((c) => c.profileId), ['assistant', 'coder'])

  // 分组工作集与 group-by 存储持久化
  const mem = new Map<string, string>()
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
  assert.equal(loadSidebarGroupBy(storage), 'status')
  assert.equal(saveSidebarGroupBy('profile', storage), 'profile')
  assert.equal(loadSidebarGroupBy(storage), 'profile')
  mem.set(SIDEBAR_GROUP_BY_STORAGE_KEY, 'bogus')
  assert.equal(loadSidebarGroupBy(storage), 'status')

  const coderQuiet = Array.from({ length: SIDEBAR_PER_GROUP_QUIET_LIMIT + 3 }, (_, i) => conv({ id: 100 + i, title: `Coder 历史 ${i}`, profileId: 'coder', nodeId: i === 0 ? 'remote-gpu' : undefined, createdAt: 10_000 + i * 1000, updatedAt: 10_000 + i * 1000 }))
  const grpConvs = [conv({ id: 1, title: '助理早期会话', createdAt: 500, updatedAt: 500 }), conv({ id: 2, title: '自动任务', profileId: 'coder', ownedBy: 'helmx', status: 'error', createdAt: 99_000, updatedAt: 99_000 }), ...coderQuiet]
  const profiles = [...BASE_PROFILES, { id: 'researcher', name: '调研专员' }, { id: 'hidden-bot', name: '已停用插件角色', managedByPlugin: 'builtin:off' }]
  const plugins = [{ id: 'builtin:off', enabled: false }]
  const grpCards = buildCards(grpConvs, new Map(), { profiles, plugins })
  const agentStandings = [...buildAgentStandings({ profiles, conversations: grpConvs, plugins, locale: 'zh-CN' }), { profileId: 'non-creatable-empty', label: '空不可创建角色', order: 150, canCreateConversation: false, conversations: [], primaryConversation: null }]

  const byProfile = buildSidebarGroupedWorkingSet({ groupBy: 'profile', cards: grpCards, activeConversationIds: new Set([100]), agentStandings, t: enT })
  assert.deepEqual(byProfile.groups.map((g) => [g.profileId, g.cards.length]), [['assistant', 1], ['coder', SIDEBAR_PER_GROUP_QUIET_LIMIT + 1], ['researcher', 0]])
  assert.deepEqual([byProfile.groups[2]!.canCreateConversation, byProfile.omittedQuietCount], [true, 2])

  const popFirst = buildSidebarGroupedWorkingSet({ groupBy: 'profile', cards: buildCards(coderQuiet.slice(0, 1), new Map(), { profiles, plugins }), activeConversationIds: new Set(), agentStandings: buildAgentStandings({ profiles, conversations: coderQuiet.slice(0, 1), plugins, locale: 'zh-CN' }), t: enT })
  assert.deepEqual(popFirst.groups.map((g) => g.profileId), ['coder', 'assistant', 'researcher'])

  const profSearch = buildSidebarGroupedWorkingSet({ groupBy: 'profile', cards: grpCards, activeConversationIds: new Set(), agentStandings, query: 'Coder 历史 1', t: enT })
  assert.deepEqual([profSearch.searchActive, profSearch.omittedQuietCount, profSearch.groups.map((g) => g.profileId), idsOf(profSearch.groups[0]!.cards)], [true, 0, ['coder'], [101]])

  const byNode = buildSidebarGroupedWorkingSet({ groupBy: 'node', cards: grpCards, activeConversationIds: new Set(), agentStandings, t: enT })
  assert.deepEqual([byNode.groups.map((g) => g.nodeId).sort(), byNode.groups.find((g) => g.nodeId === 'local')!.cards.length, byNode.omittedQuietCount], [['local', 'remote-gpu'], SIDEBAR_PER_GROUP_QUIET_LIMIT, 3])
})

test('a quiet main conversation is exempt from group limits but still subject to visibility and search', () => {
  const cards = buildCards([conv({ id: 1 }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 4, ownedBy: 'helmx' })])
  for (const groupBy of ['status', 'date', 'node', 'project', 'profile'] as const) {
    const input = { groupBy, cards, recentLimit: 1, perGroupQuietLimit: 1, activeConversationIds: new Set<number>(), t: enT }
    const result = buildSidebarGroupedWorkingSet({ ...input, mainConversationId: 1 })
    assert.deepEqual([result.totalRootCount, result.omittedQuietCount, idsOf(result.groups.flatMap(g => g.cards))], [3, 1, [1, 3]])
    const baseline = buildSidebarGroupedWorkingSet(input)
    for (const mainConversationId of [4, 999]) assert.deepEqual(buildSidebarGroupedWorkingSet({ ...input, mainConversationId }), baseline)
    assert.deepEqual(buildSidebarGroupedWorkingSet({ ...input, mainConversationId: 1, query: '#2' }).groups.map(g => idsOf(g.cards)), [[2]])
  }
})
