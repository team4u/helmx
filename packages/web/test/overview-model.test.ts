import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import type { ConversationSummary, ConversationTreeQuery } from '@helmx/protocol'
import { archiveQueryResponse, BASE_PROFILES, conv } from './helpers/overview-harness.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { MAX_ANCESTRY_DEPTH } from '../src/conversation/ancestry-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { collectAttentionTrees } from '../src/shell/attention-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  buildOverviewActiveFilters, cardFromTree, compareOverviewCards, conversationSections,
  isOverviewLongRunning, isOverviewLongWaiting, overviewDescendantRows, overviewFilterParamsRepair,
  overviewGroupFromQuery, overviewRowId, parseOverviewFilterParams, resolveErrorJumpTarget,
  resolveOverviewCardTiming, resolveOverviewDescendantChipAnchor, resolveUnreadFinalResultTarget,
  OVERVIEW_DESCENDANT_LIMIT, OVERVIEW_LONG_RUNNING_THRESHOLD_MS, OVERVIEW_LONG_WAITING_THRESHOLD_MS,
} from '../src/overview/overview-model.js'
import { conversationScopeKey, readConversationDirectory, resolveConversationScope, groupDraftScope, conversationRootFilter } from '../src/overview/conversation-groups.js'
import { buildNewTopicCandidates } from '../src/shell/sidebar-model.js'
import { formatLocationHash, hashHasPrimaryTarget, parseLocationHash, shouldPushLocationHistory } from '../src/lib/url-hash-model.js'
import { spaceForTarget } from '../src/lib/types.js'

const enT = createWebTranslator('en')

function localCards(conversations: ConversationSummary[], background: ConversationBackgroundIndex = new Map()) {
  return collectAttentionTrees({ conversations, background, profiles: BASE_PROFILES, plugins: [] })
    .map(tree => cardFromTree(tree, background, tree.root.profileId, enT)).sort(compareOverviewCards)
}

function queryGroups(conversations: ConversationSummary[], input: ConversationTreeQuery) {
  const result = archiveQueryResponse(input, { conversations })
  return result.groups.map(group => {
    const { page } = archiveQueryResponse({ ...input, groupKey: group.key, rowsRevision: result.rowsRevision }, { conversations })
    return [group.key, overviewGroupFromQuery(group, enT)?.label, page!.rows.map(row => row.rowId)]
  })
}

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
  assert.ok(resolveConversationScope([directory], conversationScopeKey(directory, 'old'))?.group?.archived)
  const scope = resolveConversationScope([other, directory], key)
  assert.ok(scope)
  assert.equal(resolveConversationScope([directory], conversationScopeKey(directory)), undefined)
  const conversations = [conv({ id: 1 }), conv({ id: 2 }), conv({ id: 3 }), conv({ id: 4, parentConversationId: 1 })]
  const fixture = { conversations, activePlugins: new Set(['demo']), pluginDocs: { 'demo/index': doc },
    uiContributions: [{ ...item, surface: 'sidebar.item' as const }] }
  const scoped = archiveQueryResponse({ scope: key, groupBy: directory.key }, fixture)
  assert.deepEqual(scoped.page!.rows.map(row => [row.root.id, row.descendantCount]), [[1, 1]])
  assert.equal(overviewGroupFromQuery(scoped.groups[0]!, enT), undefined)
  const linked = archiveQueryResponse({ groupBy: directory.key, q: 'Space A' }, fixture)
  assert.deepEqual(overviewGroupFromQuery(linked.groups[0]!, enT), { key, kind: 'linked', label: 'Space A' })
  assert.equal(archiveQueryResponse({ q: 'Space A', rootsOnly: true, includeDirectoryMatches: false }, fixture).counts.all, 0)
  const roots = localCards(conversations).map(card => card.root)
  assert.deepEqual(roots.filter(conversationRootFilter(scope)!).map(c => c.id), [1])
  assert.deepEqual(groupDraftScope(scope), { pluginId: 'demo', id: 'one/two' })
  assert.deepEqual(overviewFilterParamsRepair({ group: directory.key, scope: key }), null)
})

test('关联卡片按状态和最近交流时间排序，来源单列且保留折叠状态', () => {
  const ordered = localCards([
    conv({ id: 1, status: 'blocked' }), conv({ id: 2, status: 'working' }), conv({ id: 3, status: 'done', unread: true }),
    conv({ id: 4, status: 'idle', touchedAt: 12_000 }), conv({ id: 5, status: 'done', unread: false }),
  ])
  assert.deepEqual(ordered.map(c => [c.root.id, c.bucket]), [[1, 'needs_attention'], [3, 'unread_done'], [2, 'running'], [4, 'idle'], [5, 'idle']])
  const sections = conversationSections(ordered, enT, {
    sources: new Set([2]), collapsed: new Set(['bucket:idle']),
  })
  assert.deepEqual(sections.map(s => [s.key, s.items.map(c => c.root.id), s.collapsed]), [
    ['source', [2], false], ['bucket:needs_attention', [1], false], ['bucket:unread_done', [3], false],
    ['bucket:idle', [4, 5], true],
  ])
})

test('关联卡片保留整树，优先展示活动后代并定位待处理会话', () => {
  const members = [
    conv({ id: 1, createdAt: 9000, updatedAt: 9000 }), conv({ id: 11, parentConversationId: 1, createdAt: 9100, touchedAt: 10_000 }),
    conv({ id: 12, parentConversationId: 1, status: 'blocked', createdAt: 9200 }), conv({ id: 13, parentConversationId: 1, status: 'working', createdAt: 9300 }),
    ...[14, 15, 16, 17].map((id, i) => conv({ id, parentConversationId: 1, createdAt: 9400 + i * 100 })),
  ]
  const card = localCards(members)[0]!
  const descendants = overviewDescendantRows(card).all
  assert.equal(descendants.length, members.length - 1)
  assert.deepEqual(descendants.slice(0, OVERVIEW_DESCENDANT_LIMIT).map(d => d.conv.id), [13, 12, 11, 17, 16])
  assert.deepEqual(overviewDescendantRows(card).direct.map(d => d.conv.id), [12, 13, 11, 17, 16, 15, 14])
  assert.deepEqual([overviewRowId(card), card.targetConversationId, card.summaryText], [1, 12, '2 sub-conversations active'])
  assert.equal(overviewRowId({ root: card.root, childMatch: descendants[0] }), 13)
})

test('深层会话的投影组只有一个后代时保留计数和后代入口', () => {
  const depth = MAX_ANCESTRY_DEPTH + 2
  const conversations = Array.from({ length: depth }, (_, i) => conv({ id: i + 1, parentConversationId: i || undefined }))
  const background = new Map([[depth, { active: true, summary: 'Running' }]])
  const tree = collectAttentionTrees({ conversations, background, profiles: [], plugins: [] }).find(c => c.root.id === 2)!
  const card = cardFromTree(tree, background, 'assistant', enT)
  assert.equal(card.bucket, 'running')
  assert.deepEqual(card.tree.members.map(c => c.id), [depth])
  assert.equal(card.tree.descendantCount, 1)
  assert.deepEqual(overviewDescendantRows(card).all.map(row => [row.conv.id, row.backgroundActive]), [[depth, true]])
})

test('总览按根角色、节点与状态组合查询，计数和筛选选项覆盖归档', () => {
  const conversations = [
    conv({ id: 1, title: '出错的重构', status: 'blocked', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, title: '待审批子任务', status: 'blocked', createdAt: 9100, updatedAt: 9200 }),
    conv({ id: 2, title: '在跑的调研', status: 'working', profileId: 'coder', nodeId: 'remote-1', doing: '正在检索文档', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 3, title: '安静会话', profileId: 'coder', createdAt: 7000, updatedAt: 7000 }),
  ]
  const query = (input: ConversationTreeQuery) => archiveQueryResponse(input, { conversations })
  assert.deepEqual(query({}).counts, { all: 3, needs_attention: 1, running: 1, unread_done: 0, idle: 1, archived: 0 })
  assert.deepEqual(query({ q: '安静' }).counts, { all: 1, needs_attention: 0, running: 0, unread_done: 0, idle: 1, archived: 0 })
  for (const [q, ids] of [['重构', [1]], ['REFACTOR', []], ['检索', [2]], ['待审批', [11]], ['#11', [11]], ['2', [2]]] as const) {
    assert.deepEqual(query({ q }).page?.rows.map(row => row.rowId) ?? [], ids)
  }
  assert.equal(query({ q: '  ' }).counts.all, 3)
  assert.equal(query({ bucket: 'running', profileId: 'coder', nodeId: 'local' }).page, null)
  assert.deepEqual(queryGroups(conversations, { bucket: 'running', profileId: 'coder', nodeId: 'remote-1', q: '调研' }), [['flat', undefined, [2]]])
  assert.deepEqual(queryGroups(conversations, { groupBy: 'profile', bucket: 'running' }), [['profile:coder', '编码专员', [2]]])
  assert.deepEqual(queryGroups(conversations, { groupBy: 'node', nodeId: 'local' }), [['flat', undefined, [1, 3]]])
  conversations.push(conv({ id: 9, profileId: 'coder', tags: [ARCHIVED_TAG] }), conv({ id: 10, tags: [ARCHIVED_TAG] }))
  const { counts, options } = archiveQueryResponse({ profileId: 'coder' }, {
    conversations, profiles: BASE_PROFILES.map(p => ({ ...p, name: '同名' })),
  })
  assert.deepEqual(counts, { all: 2, needs_attention: 0, running: 1, unread_done: 0, idle: 1, archived: 1 })
  assert.deepEqual(options!.profiles, [{ id: 'assistant', label: '同名 · @assistant' }, { id: 'coder', label: '同名 · @coder' }])
  assert.deepEqual(options!.nodes, ['local', 'remote-1'])
})

test('总览按根角色和工作目录筛选，搜索命中子会话时独立打开并返回祖先路径', () => {
  const conversations = [
    conv({ id: 1, title: '版本排期', cwd: '/work/release', pinned: true }),
    conv({ id: 2, parentConversationId: 1, title: '整理需求', profileId: 'coder' }),
    conv({ id: 3, parentConversationId: 2, title: '确认上线日期', profileId: 'coder', ownedBy: 'helmx' }),
    conv({ id: 4, parentConversationId: 2, title: '确认上线时间', status: 'blocked' }),
    conv({ id: 5, parentConversationId: 1, title: '确认上线方式' }),
    conv({ id: 6, profileId: 'coder', title: '确认上线 #3' }),
  ]
  const base = { profileId: 'assistant', project: '/work/release' }
  const query = (input: ConversationTreeQuery) => archiveQueryResponse(input, { conversations })
  const results = query({ ...base, q: ' 上线 ' })
  assert.deepEqual(results.page!.rows.map(row => [row.root.id, row.rowId, row.targetConversationId]), [[1, 4, 4], [1, 5, 5], [1, 3, 3]])
  assert.deepEqual(results.page!.rows[0]!.ancestorPath.map(c => c.id), [1, 2])
  assert.deepEqual(queryGroups(conversations, { ...base, groupBy: 'profile', q: '上线' }), [['flat', undefined, [4, 5, 3]]])
  assert.equal(query({ ...base, q: '期' }).counts.needs_attention, 2)
  assert.equal(query({ ...base, q: '#2' }).page!.rows[0]!.childMatch?.id, 2)
  assert.equal(query({}).page!.rows[0]!.targetConversationId, 4)
  assert.equal(query(base).page!.rows[0]!.targetConversationId, 1)
  assert.equal(query({ ...base, q: '上线', rootsOnly: true }).counts.all, 0)
  assert.equal(query({ q: '#3', rootsOnly: true }).counts.all, 0)
  assert.equal(query({ profileId: 'coder', q: '3', rootsOnly: true }).page!.rows[0]!.rowId, 6)
})

test('子会话错误只命中自身，侧栏数字可匹配标题和目录，井号精确匹配根', () => {
  const conversations = [
    conv({ id: 1, title: 'Design', cwd: '/srv/release-2025' }),
    conv({ id: 2, title: 'Log service', parentConversationId: 1, status: 'error', lastError: 'HTTP 502' }),
    conv({ id: 3, title: '502 guide' }),
    conv({ id: 4, parentConversationId: 404, title: 'Detached child' }),
  ]
  const hits = (q: string, rootsOnly = true) => archiveQueryResponse({ q, rootsOnly, includeOptions: false }, { conversations })
    .page?.rows.map(row => row.rowId) ?? []
  assert.deepEqual(hits('HTTP', false), [2])
  assert.deepEqual(hits('HTTP'), [])
  assert.deepEqual(hits('2025'), [1])
  assert.deepEqual(hits('502'), [3])
  assert.deepEqual(hits('#502'), [])
  assert.deepEqual(hits('#4'), [])
})

test('parseOverviewFilterParams / Repair / URL hash 往返', () => {
  assert.deepEqual(parseOverviewFilterParams(undefined), { bucket: 'all', profileId: '', nodeId: '', project: '', source: 'human', query: '', groupBy: 'status' })
  assert.deepEqual(
    parseOverviewFilterParams({ bucket: 'running', profile: 'coder', node: 'local', project: '/code/helm', source: 'automated', q: '调研', group: 'profile' }),
    { bucket: 'running', profileId: 'coder', nodeId: 'local', project: '/code/helm', source: 'automated', query: '调研', groupBy: 'profile' },
  )
  for (const [p, k, v] of [
    [{ source: 'all' }, 'source', 'all'], [{ bucket: 'archived' }, 'bucket', 'archived'], [{ bucket: 'bogus' }, 'bucket', 'all'],
    [{ bucket: 'all' }, 'bucket', 'all'], [{ source: 'weird' }, 'source', 'human'], [{ group: 'status' }, 'groupBy', 'status'],
    [{ group: 'date' }, 'groupBy', 'date'], [{ group: 'project' }, 'groupBy', 'project'], [{ group: 'weird' }, 'groupBy', 'status'], [{ group: 'node' }, 'groupBy', 'node'],
    [{ profile: 'some-stale-id' }, 'profileId', 'some-stale-id'],
  ] as const) assert.equal(parseOverviewFilterParams(p)[k], v)

  for (const [p, exp] of [
    [{ fixed: '1', scope: 'invalid', group: 'date' }, null], [{ fixed: '1' }, null], [{ fixed: 'no' }, { fixed: undefined }],
    [undefined, null], [{ bucket: 'archived' }, null], [{ bucket: 'running', profile: 'coder', project: '/code/helm', source: 'automated', q: 'x', group: 'project' }, null],
    [{ bucket: 'bogus', q: 'x' }, { bucket: undefined }], [{ bucket: 'all', source: 'human', group: 'status' }, { bucket: undefined, source: undefined, group: undefined }],
    [{ source: 'weird' }, { source: undefined }], [{ group: 'invalid' }, { group: undefined }], [{ tab: 'runs' }, { tab: undefined }],
  ] as const) assert.deepEqual(overviewFilterParamsRepair(p as Record<string, string> | undefined), exp)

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

test('服务端决定分组和顺序，Web 展示状态、角色和节点名称', () => {
  const conversations = [conv({ id: 1, status: 'blocked' }), conv({ id: 2, profileId: 'coder', nodeId: 'remote-1', status: 'working' }),
    conv({ id: 3, profileId: 'coder', status: 'done', unread: true }), conv({ id: 4 })]
  assert.deepEqual(queryGroups(conversations, {}), [
    ['bucket:unread_done', 'Completed', [3]], ['bucket:needs_attention', 'Needs attention', [1]],
    ['bucket:running', 'Running', [2]], ['bucket:idle', 'Idle', [4]],
  ])
  const mixed = [...conversations, conv({ id: 5, pinned: true }), conv({ id: 6, pinned: true, status: 'done', unread: true })]
  assert.deepEqual(queryGroups(mixed, {}), [['pinned', 'Pinned', [6, 5]], ...queryGroups(conversations, {})])
  assert.deepEqual(queryGroups(mixed, { bucket: 'unread_done' }), [['flat', undefined, [6, 3]]])
  const first = archiveQueryResponse({ limit: 1 }, { conversations: mixed })
  assert.equal(first.groups[0]?.unreadRootCount, 1)
  assert.deepEqual(first.page?.rows.map(row => [row.rowId, row.bucket]), [[6, 'unread_done']])
  assert.ok(first.page?.nextCursor)
  const next = archiveQueryResponse({ groupKey: 'pinned', after: first.page.nextCursor, rowsRevision: first.rowsRevision, selectionOnly: true }, { conversations: mixed })
  assert.deepEqual(next.page?.selection?.map(row => row.root?.id), [5])
  assert.deepEqual(queryGroups(conversations, { groupBy: 'profile' }), [['profile:assistant', '个人助理', [1, 4]], ['profile:coder', '编码专员', [3, 2]]])
  assert.deepEqual(queryGroups(conversations, { groupBy: 'node' }), [['node:local', 'Local', [1, 3, 4]], ['node:remote-1', 'remote-1', [2]]])
  assert.deepEqual(queryGroups([], {}), [])
})

test('时间观测与错误、未读跳转目标', () => {
  const now = 100_000
  const timedCards = localCards([
    conv({ id: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 20_000, createdAt: 1000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, createdAt: 1100 }),
    conv({ id: 2, createdAt: 2000 }),
    conv({ id: 21, parentConversationId: 2, status: 'working', runStartedAt: now - 30_000, createdAt: 2100 }),
    conv({ id: 22, parentConversationId: 2, status: 'working', quiet: true, runStartedAt: now - 70_000, createdAt: 2200 }),
    conv({ id: 3, status: 'working', runStartedAt: now - 15_000, createdAt: 3000 }),
    conv({ id: 31, parentConversationId: 3, status: 'working', runStartedAt: now - 90_000, createdAt: 3100 }),
    conv({ id: 4, status: 'done', unread: true, runDurationMs: 125_000, createdAt: 4000 }),
    conv({ id: 5, runDurationMs: 0, createdAt: 5000 }), conv({ id: 6, status: 'working', createdAt: 6000 }),
  ])
  const byId = new Map(timedCards.map((c) => [c.root.id, c]))
  assert.deepEqual(timedCards.map(c => c.root.id), [1, 4, 6, 3, 2, 5])
  for (const [id, exp] of [[1, { waitingMs: 45_000 }], [2, { runningMs: 70_000 }], [3, { runningMs: 15_000 }], [4, { settledRunMs: 125_000 }], [5, {}], [6, {}]] as const) {
    assert.deepEqual(resolveOverviewCardTiming(byId.get(id)!, now), exp)
  }
  assert.deepEqual(resolveOverviewDescendantChipAnchor(overviewDescendantRows(byId.get(2)!).all.find((d) => d.conv.id === 21)!), { kind: 'running', since: now - 30_000 })
  assert.deepEqual(resolveOverviewDescendantChipAnchor(overviewDescendantRows(byId.get(1)!).all.find((d) => d.conv.id === 11)!), { kind: 'waiting', since: now - 45_000 })

  assert.deepEqual([isOverviewLongRunning(OVERVIEW_LONG_RUNNING_THRESHOLD_MS - 1), isOverviewLongRunning(OVERVIEW_LONG_RUNNING_THRESHOLD_MS), isOverviewLongWaiting(OVERVIEW_LONG_WAITING_THRESHOLD_MS - 1), isOverviewLongWaiting(OVERVIEW_LONG_WAITING_THRESHOLD_MS)], [false, true, false, true])

  const conversations = [
    conv({ id: 1, title: 'pinned-old', cwd: '/work/a/app/', pinned: true, createdAt: 1000 }),
    conv({ id: 2, title: 'unpinned-new', cwd: '/work/b/app', createdAt: 9000 }),
    conv({ id: 3, title: 'tree-err', cwd: '/work/a/app', status: 'done', unread: true, lastEntryId: 88, createdAt: 5000 }),
    conv({ id: 31, parentConversationId: 3, title: 'child-failed', status: 'error', lastError: 'exit 1', lastEntryId: 91, updatedAt: 5200 }),
    conv({ id: 4, title: 'bg-running', cwd: '', runDurationMs: 42_000, createdAt: 4000 }),
  ]
  const projCards = localCards(conversations, new Map([[4, { active: true, summary: 'Running background job' }]]))
  assert.deepEqual(projCards.map(c => c.root.id), [3, 4, 1, 2])
  assert.deepEqual(projCards[0]!.errorMembers.map((m) => m.id), [31])
  assert.deepEqual(resolveErrorJumpTarget(projCards[0]!.errorMembers[0]!), { conversationId: 31, highlightEntryId: 91 })
  assert.deepEqual(resolveUnreadFinalResultTarget(conv({ id: 7, status: 'done', unread: true, lastEntryId: 120 })), { conversationId: 7, highlightEntryId: 120, hasAssistantResult: true })
  assert.deepEqual(resolveUnreadFinalResultTarget(conv({ id: 8, status: 'done', unread: true })), { conversationId: 8, hasAssistantResult: false })
  assert.deepEqual(resolveOverviewCardTiming(projCards[1]!, 100_000), { settledRunMs: 42_000 })
  assert.deepEqual(queryGroups(conversations, { groupBy: 'project', project: '/work/a/app' }), [['flat', undefined, [3, 1]]])
})

test('日期分组按指定时区跨日，置顶不改变日期组的顺序', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-13T15:59:59Z'))
  try {
    const conversations = [
      conv({ id: 1, touchedAt: Date.parse('2026-12-12T16:00:00Z'), updatedAt: Date.now() }),
      conv({ id: 2, touchedAt: Date.parse('2026-12-12T15:59:59Z'), updatedAt: Date.now() }),
      conv({ id: 3, touchedAt: Date.parse('2026-12-11T15:59:59Z'), updatedAt: Date.now(), pinned: true }),
      conv({ id: 4, parentConversationId: 2, touchedAt: Date.now(), updatedAt: Date.now() }),
    ]
    assert.deepEqual(queryGroups(conversations, { groupBy: 'date', timeZone: 'Asia/Shanghai', q: '#4' }), [['date:today', 'Today', [4]]])
    const dates = () => queryGroups(conversations, { groupBy: 'date', timeZone: 'Asia/Shanghai' })
    assert.deepEqual(dates(), [['date:today', 'Today', [1]], ['date:yesterday', 'Yesterday', [2]], ['date:earlier', 'Earlier', [3]]])
    clock.mockReturnValue(Date.parse('2026-12-13T16:00:00Z'))
    assert.deepEqual(dates(), [['date:yesterday', 'Yesterday', [1]], ['date:earlier', 'Earlier', [3, 2]]])
  } finally { clock.mockRestore() }
})

test('工作目录按规范路径分组，同名目录带父级，空路径只参与分组', () => {
  const conversations = ['/work/app/', '/personal/app', '', '/', 'C:\\', 'D:\\play\\app\\', '/solo/pinned', ' /work/app/// ']
    .map((cwd, i) => conv({ id: i + 1, cwd, pinned: i === 6 }))
  assert.deepEqual(queryGroups(conversations, { groupBy: 'project' }), [
    ['project:/solo/pinned', 'pinned', [7]], ['project:/work/app', 'work/app', [8, 1]], ['project:D:\\play\\app', 'play/app', [6]],
    ['project:C:\\', 'C:', [5]], ['project:/', '/', [4]], ['project', 'No directory', [3]], ['project:/personal/app', 'personal/app', [2]],
  ])
  const { options } = archiveQueryResponse({ q: '#1' }, { conversations })
  assert.equal(options!.hasUnspecifiedProject, true)
  assert.equal(options!.projects.length, 6)
  assert.deepEqual(options!.projects[1], { id: '/work/app', label: 'work/app' })
})

test('筛选选项包含归档和自动化来源，已生效条件可逐项清除', () => {
  const conversations = [conv({ id: 1 }), conv({ id: 2, ownedBy: 'helmx', status: 'error' }),
    conv({ id: 9, tags: [ARCHIVED_TAG], nodeId: 'remote-1', profileId: 'coder' })]
  const { options } = archiveQueryResponse({ source: 'human', q: '#1' }, { conversations })
  assert.deepEqual(options!.sources, { human: 1, automated: 1, archived: 1 })
  assert.equal(options!.automatedNeedsAttention, 1)
  assert.deepEqual(options!.nodes, ['local', 'remote-1'])
  assert.deepEqual(queryGroups(conversations, { source: 'all' }), [['bucket:idle', 'Idle', [1]], ['partition:automated', undefined, [2]]])
  const zhT = createWebTranslator('zh-CN')
  const profileOptions = options!.profiles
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

test('overviewDescendantRows 展示宽树分支和后代状态', () => {
  const conversations = [conv({ id: 100 })]
  for (let i = 0; i < 18; i++) {
    conversations.push(conv({ id: 200 + i, parentConversationId: 100, status: 'working' }),
      conv({ id: 300 + i, parentConversationId: 200 + i, status: i < 5 ? 'error' : 'working' }))
  }
  conversations.push(conv({ id: 400, parentConversationId: 317, pendingAskCount: 1 }), conv({ id: 500, parentConversationId: 400 }))
  const [card] = localCards(conversations, new Map([[500, { active: true, summary: 'Upload' }]]))
  const { all, direct } = overviewDescendantRows(card!)
  assert.equal(direct.length, 18)
  assert.equal(all.length, 38)
  const waiting = direct[0]!, failed = direct[5]!
  assert.deepEqual([failed.conv.id, failed.subtreeDescendantCount, failed.subtreeErrorCount], [200, 1, 1])
  assert.deepEqual([waiting.conv.id, waiting.subtreeDescendantCount, waiting.subtreeWaitingCount, waiting.subtreeActiveCount], [217, 3, 1, 3])
  assert.equal(all.find(row => row.conv.id === 500)?.backgroundActive, true)
})

test('新话题候选遵守角色可见性和最近选择，忽略归档与自动化会话', () => {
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
})
