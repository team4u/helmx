import assert from 'node:assert/strict'
import { test } from 'vitest'
import { type ConversationDetail, type ConversationLive, type ConversationSummary } from '@helmx/protocol/browser'
import { extractOmniboxPreviewTurns } from '../src/omnibox/preview-model.js'
import { resolveUnreadFinalResultTarget } from '../src/overview/overview-actions-model.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildSidebarGroupedWorkingSet, overviewGroupFromQuery } from '../src/overview/overview-model.js'
import { overviewProjectKey, overviewProjectLabel } from '../src/overview/project-path-model.js'
import type { PendingRequests } from '../src/shell/conversation-status-model.js'
import { collectAttentionTrees, projectAttentionTree } from '../src/shell/attention-model.js'
import { querySummaries } from '../src/lib/store/conversation-query.js'
import { buildSidebarLiveCards, mergeSidebarSearchCards } from '../src/shell/sidebar-search-model.js'
import { makeAsk } from './helpers/fixtures.js'
import { archiveQueryResponse, BASE_PROFILES, conv } from './helpers/overview-harness.js'
import {
  buildConversationHoverPreview, extractCachedConversationSnippet, isConversationPinnable,
  isConversationRenamable, resolveLocateConversationTarget, resolveShiftRangeIds,
} from '../src/shell/sidebar-model.js'

const zhT = createWebTranslator('zh-CN')
const enT = createWebTranslator('en')

function liveCards(conversations: ConversationSummary[], overrides: Partial<Parameters<typeof buildSidebarLiveCards>[0]> & { asks?: PendingRequests } = {}) {
  const background = overrides.background ?? new Map()
  return buildSidebarLiveCards({
    trees: collectAttentionTrees({ conversations, background, profiles: BASE_PROFILES, plugins: [] }).map(tree => projectAttentionTree(tree, overrides.asks)),
    background, profileLabels: new Map(BASE_PROFILES.map(p => [p.id, p.name])), hiddenProfileIds: new Set(),
    viewed: new Set(), heldUnreadIds: new Set(), retainedIds: new Set(), queryIds: new Set(), t: enT,
    ...overrides,
  })
}

test('isConversationPinnable, isConversationRenamable, and pinning in quick access', () => {
  assert.ok(isConversationPinnable(conv({ id: 1 })) && !isConversationPinnable(conv({ id: 2, parentConversationId: 1 })) && !isConversationPinnable(conv({ id: 3, ownedBy: 'helmx' })))
  assert.ok(isConversationRenamable(conv({ id: 1 })) && isConversationRenamable(conv({ id: 2, parentConversationId: 1 })) && !isConversationRenamable(conv({ id: 3, ownedBy: 'helmx' })))

  const idleList = Array.from({ length: 11 }, (_, i) =>
    conv({ id: 100 + i, title: `普通会话 ${i}`, profileId: 'coder', cwd: '/repo/alpha', updatedAt: 50_000 + i * 1000, createdAt: 50_000 + i * 1000 }))
  const pinnedIdle = conv({ id: 1, title: '长期置顶项目', profileId: 'coder', cwd: '/repo/alpha', pinned: true, updatedAt: 100, createdAt: 100 })
  const pinnedRunning = conv({ id: 2, title: '置顶进行中', profileId: 'coder', status: 'working', pinned: true, cwd: '/repo/beta', updatedAt: 200, createdAt: 200 })
  const cards = liveCards([pinnedIdle, pinnedRunning, ...idleList], { t: zhT })
  assert.equal(cards.length, 10)
  assert.ok(cards.every(card => card.profileLabel === '编码专员'))

  const statusWs = buildSidebarGroupedWorkingSet({ cards, t: zhT })
  assert.ok(statusWs.groups[0]?.key === 'pinned' && statusWs.groups[0]?.label === '已置顶')
  assert.deepEqual(statusWs.groups[0]?.cards.map((c) => c.root.id), [2, 1])
  assert.equal(statusWs.groups.slice(1).some((g) => g.cards.some((c) => c.root.id === 1 || c.root.id === 2)), false)

  assert.equal(statusWs.groups[1]?.cards.length, 8)
})

test('sidebar promotes pinned and active trees and orders idle roots by last interaction', () => {
  const cards = liveCards([
    conv({ id: 1, pinned: true }), conv({ id: 2, pinned: true, status: 'working' }),
    conv({ id: 3, status: 'blocked' }), conv({ id: 4, status: 'done', unread: true }),
    conv({ id: 5 }), conv({ id: 50, parentConversationId: 5, status: 'working' }),
    conv({ id: 6, touchedAt: 50_000 }), conv({ id: 7, updatedAt: 60_000 }), conv({ id: 8 }),
    conv({ id: 9 }), conv({ id: 10 }), conv({ id: 11 }), conv({ id: 90, parentConversationId: 9 }),
  ])
  const ws = buildSidebarGroupedWorkingSet({ cards, t: enT })
  assert.deepEqual(ws.groups.map(g => [g.key, g.cards.map(c => c.root.id)]), [
    ['pinned', [2, 1]], ['bucket:needs_attention', [3]], ['bucket:unread_done', [4]],
    ['bucket:running', [5]], ['bucket:idle', [6, 11, 10, 9, 8, 7]],
  ])
  assert.equal(ws.groups.at(-1)?.label, 'Recent')
  assert.equal(ws.totalRootCount, 11)
  assert.equal(ws.singleMatchId, undefined)
})

test('侧栏、搜索合并和总览按交流、创建、编号降序，最近只展示八条', () => {
  const roots = Array.from({ length: 10 }, (_, i) => conv({ id: i + 1, createdAt: 100 + i, touchedAt: 200 - i, updatedAt: 300 + i }))
  const pinned = [
    conv({ id: 11, pinned: true, touchedAt: 30_000, updatedAt: 30_000 }),
    conv({ id: 12, pinned: true, touchedAt: 25_000, updatedAt: 50_000 }),
    conv({ id: 13, pinned: true, touchedAt: 25_000, updatedAt: 40_000 }),
    conv({ id: 14, pinned: true, touchedAt: 25_000, createdAt: 13_000, updatedAt: 35_000 }),
    conv({ id: 15, pinned: true, status: 'working', touchedAt: 20_000 }),
  ]
  const conversations = [...roots, ...pinned]
  const ids = (cards: ReturnType<typeof liveCards>, query?: string) => buildSidebarGroupedWorkingSet({ cards, query, t: enT })
    .groups.map(group => group.cards.map(card => card.root.id))
  const pinnedOrder = [15, 11, 14, 13, 12]
  assert.deepEqual(ids(liveCards(conversations)), [pinnedOrder, [1, 2, 3, 4, 5, 6, 7, 8]])
  const { page, seq, bootId } = archiveQueryResponse({ bucket: 'idle', rootsOnly: true }, { conversations: roots })
  assert.deepEqual(page!.rows.map(row => row.rowId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  const recent = archiveQueryResponse({ recentIdle: true, limit: 8 }, { conversations })
  assert.deepEqual(recent.page!.rows.map(row => row.rowId), [1, 2, 3, 4, 5, 6, 7, 8])
  const latest = { ...roots[9]!, touchedAt: 250, stateChangeSeq: 2 }
  const retained = new Map([[latest.id, latest]])
  const merged = mergeSidebarSearchCards({ liveCards: liveCards([latest]), retained, background: new Map(), t: enT,
    result: { bootId, rows: page!.rows.map(row => ({ row, seq })), total: 10, latest: querySummaries(retained, seq + 1) } })
  assert.deepEqual(merged.map(card => card.root.id), [10, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(ids(merged), [[10, 1, 2, 3, 4, 5, 6, 7]])
  assert.deepEqual(ids(merged, '会话'), [[10, 1, 2, 3, 4, 5, 6, 7, 8, 9]])
})

test('侧栏和总览各状态组按最近交流倒序，技术更新不影响组内位置', () => {
  const conversations = (['blocked', 'working', 'done', 'idle'] as const).flatMap((status, i) => [
    conv({ id: i * 2 + 1, status, unread: status === 'done', createdAt: 1, touchedAt: 30, updatedAt: 30 }),
    conv({ id: i * 2 + 2, status, unread: status === 'done', createdAt: 2, touchedAt: 20, updatedAt: 40 }),
  ])
  const sidebar = buildSidebarGroupedWorkingSet({ cards: liveCards(conversations), t: enT })
  assert.equal(sidebar.groups.length, 4)
  for (const group of sidebar.groups) {
    const { page } = archiveQueryResponse({ groupKey: group.key }, { conversations })
    assert.deepEqual(group.cards.map(card => card.root.touchedAt), [30, 20])
    assert.deepEqual(page!.rows.map(row => row.rowId), group.cards.map(card => card.root.id))
  }
})

test('sidebar keeps server root matches while refreshing live display fields and tree activity', () => {
  const root = conv({ id: 5, title: 'Release', profileId: 'coder' })
  const conversations = [root, conv({ id: 50, title: 'Worker', parentConversationId: 5, status: 'working', quiet: true, runStartedAt: 1234 }),
    conv({ id: 6, title: 'Release', ownedBy: 'helmx' }), conv({ id: 7, title: 'Release', tags: [ARCHIVED_TAG] })]
  const latest = { ...root, title: 'Updated', stateChangeSeq: root.stateChangeSeq + 1 }
  const find = (query: string, profileId?: string) => {
    const { page, counts, seq, bootId } = archiveQueryResponse({ q: query, profileId, rootsOnly: true, includeDirectoryMatches: false,
      source: 'human', includeOptions: false }, { conversations })
    const rows = page?.rows.map(row => ({ row, seq })) ?? []
    assert.equal(rows.length, counts.all)
    const cards = mergeSidebarSearchCards({ liveCards: [],
      result: { bootId, rows, total: counts.all, latest: querySummaries(new Map([[5, latest]]), seq + 1) }, background: new Map(), t: enT })
    return buildSidebarGroupedWorkingSet({ cards, query, profileId, t: enT })
  }
  const match = find('Release')
  assert.equal(match.singleMatchId, 5)
  assert.equal(match.groups[0]?.key, 'bucket:running')
  assert.equal(match.groups[0]?.cards[0]?.root.title, 'Updated')
  assert.equal(match.groups[0]?.cards[0]?.runningSince, 1234)
  assert.equal(match.groups[0]?.cards[0]?.summaryText, '1 sub-conversations active')
  assert.equal(find('  ', 'coder').singleMatchId, 5)
  assert.equal(find(' #5 ').singleMatchId, 5)
  for (const q of ['Worker', 'sub-conversations active', '#50', 'missing']) assert.deepEqual(find(q).groups, [])
  assert.deepEqual(find('Release', 'assistant').groups, [])
})

test('sidebar search respects a newer child projection even when the local tree has the same size', () => {
  const root = conv({ id: 1, status: 'done', unread: true })
  const child = conv({ id: 2, parentConversationId: 1, status: 'idle', stateChangeSeq: 2 })
  const running: ConversationSummary = { ...child, status: 'working', quiet: true, stateChangeSeq: 3 }
  const { page, seq, bootId } = archiveQueryResponse({ rootsOnly: true }, { conversations: [root, running] })
  const rows = page!.rows.map(row => ({ row, seq }))
  const retained = new Map([[1, root], [2, child]])
  const latest = querySummaries(retained, seq)
  const [card] = mergeSidebarSearchCards({ liveCards: liveCards([root, child]), retained, result: { bootId, latest, rows, total: 1, stale: true }, background: new Map(), t: enT })
  assert.equal(card?.bucket, 'running')
  assert.equal(card?.activeSource?.id, child.id)
  assert.equal(card?.activeDescendantCount, 1)
  const finished = { ...child, stateChangeSeq: 4 }
  retained.set(child.id, finished)
  const [updated] = mergeSidebarSearchCards({ liveCards: liveCards([root, finished]), retained,
    result: { bootId, latest: querySummaries(retained, seq + 1), rows, total: 1, stale: true }, background: new Map(), t: enT })
  assert.equal(updated?.bucket, 'unread_done')
})

test('a stale sparse sidebar page cannot hide new child activity or withdraw an unseen error', () => {
  const root = conv({ id: 1, status: 'done', unread: true })
  const child = conv({ id: 2, parentConversationId: 1, status: 'idle' })
  const other = conv({ id: 3, parentConversationId: 1 })
  const running = conv({ ...child, status: 'working', quiet: true, stateChangeSeq: child.stateChangeSeq + 1 })
  const merge = (remaining = other, ask = false) => {
    const { page, seq, bootId } = archiveQueryResponse({ rootsOnly: true }, { conversations: [root, child, remaining] })
    const rows = page!.rows.map(row => ({ row, seq, stale: ask }))
    const retained = new Map([[1, root], [2, running]])
    const asks = ask ? new Map([[2, [makeAsk({ conversationId: 2 })]]]) : undefined
    return mergeSidebarSearchCards({ liveCards: liveCards([root, running], { asks }), retained,
      result: { bootId, latest: querySummaries(retained, seq + 1), rows, total: 1, stale: !ask }, background: new Map(), t: enT })[0]!
  }
  assert.equal(merge().bucket, 'running')
  assert.equal(merge().activeDescendantCount, 1)
  assert.equal(merge(other, true).bucket, 'needs_attention')
  const mixed = merge({ ...other, status: 'error' }, true)
  assert.ok(mixed.hasError && mixed.hasWaiting)
  assert.equal(mixed.activeDescendantCount, 1)
})

test('pending approvals outrank running and completed trees in overview and sidebar', () => {
  const conversations = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id => conv({ id, status: 'done', unread: id <= 4 || id === 9,
    contextUsage: id === 7 ? { tokens: 1, compacting: true } : undefined }))
  conversations.push(conv({ id: 60, parentConversationId: 6, status: 'working' }))
  const pendingAsks = [1, 2, 3, 4, 6].map(conversationId => makeAsk({ id: `ask-${conversationId}`, conversationId }))
  const fixture = { conversations, pendingAsks }
  const overview = archiveQueryResponse({}, fixture)
  assert.equal(archiveQueryResponse({}, { conversations }).counts.unread_done, 5)
  assert.deepEqual(overview.counts, { all: 10, needs_attention: 5, running: 1, unread_done: 1, idle: 3, archived: 0 })
  const pending = archiveQueryResponse({ bucket: 'needs_attention' }, fixture).page!.rows
  assert.deepEqual(pending.map(row => row.rowId), [6, 4, 3, 2, 1])
  assert.ok(pending.every(row => row.hasWaiting && !row.hasError && row.targetConversationId === row.root.id))
  assert.equal(archiveQueryResponse({ q: '#1' }, fixture).counts.needs_attention, 1)
  assert.deepEqual(overview.groups.map(g => [overviewGroupFromQuery(g, enT)?.label, g.count]), [
    ['Completed', 1], ['Needs attention', 5], ['Running', 1], ['Idle', 3],
  ])
  const asks = new Map(pendingAsks.map(ask => [ask.conversationId, [ask]]))
  const background = new Map([[7, { active: true, summary: 'Compacting' }]])
  const base = liveCards(conversations, { background })
  const cards = liveCards(conversations, { asks, background })
  const sidebar = buildSidebarGroupedWorkingSet({ cards, t: enT })
  assert.deepEqual(sidebar.groups.map(g => [g.key, g.cards.map(c => c.root.id)]), [
    ['bucket:needs_attention', [6, 4, 3, 2, 1]], ['bucket:unread_done', [9]],
    ['bucket:running', [7]], ['bucket:idle', [10, 8, 5]],
  ])
  const idle = { groupKey: 'bucket:idle', limit: 2 }
  const first = archiveQueryResponse(idle, fixture).page!
  assert.ok(first.nextCursor)
  const next = archiveQueryResponse({ ...idle, after: first.nextCursor }, fixture).page!
  assert.deepEqual([...first.rows, ...next.rows].map(row => row.rowId), [10, 8, 5])
  assert.equal(base.some(c => c.bucket === 'needs_attention'), false)
  assert.deepEqual(liveCards(conversations, { background }), base)
})

test('recent caps retain opened roots and nested children, while search and all active sections are complete', () => {
  const conversations = Array.from({ length: 84 }, (_, i) => {
    const id = i + 1
    return conv({ id, ...(
      id <= 36 ? {} : id <= 48 ? { pinned: true } : id <= 60 ? { status: 'working' as const } :
        id <= 72 ? { status: 'blocked' as const } : { status: 'done' as const, unread: true }) })
  })
  conversations.push(conv({ id: 100, parentConversationId: 25 }), conv({ id: 101, parentConversationId: 100 }))
  const retainedIds = new Set([1, 101, 36])
  const cards = liveCards(conversations, { retainedIds })
  const { groups, searchActive } = buildSidebarGroupedWorkingSet({ cards, query: '  ', retainedIds, t: zhT })
  assert.equal(searchActive, false)
  assert.deepEqual(groups.map(g => g.cards.length), [12, 12, 12, 12, 10])
  assert.deepEqual(groups.at(-1)?.cards.map(c => c.root.id), [36, 35, 34, 33, 32, 31, 30, 29, 25, 1])
  const queryIds = new Set(conversations.filter(c => c.parentConversationId === undefined).map(c => c.id))
  const matches = liveCards(conversations, { queryIds })
  const search = buildSidebarGroupedWorkingSet({ cards: matches, query: '会话', t: zhT })
  assert.equal(search.totalRootCount, 84)
  assert.equal(search.singleMatchId, undefined)
  assert.deepEqual(search.groups.map(g => g.cards.length), [12, 12, 12, 12, 36])
})

test('project keys preserve drive roots and labels distinguish duplicate basenames', () => {
  for (const [cwd, exp] of [
    ['/Users/me/code/app///', '/Users/me/code/app'], ['/', '/'], ['///', '/'], ['C:\\', 'C:\\'],
    ['c:\\\\', 'C:\\'], ['C:/', 'C:/'], ['C:\\work\\app\\', 'C:\\work\\app'], ['  ', ''], [undefined, ''],
  ] as const) assert.equal(overviewProjectKey({ cwd }), exp)

  const keys = ['/work/app', '/personal/app', '/solo/docs', '/', 'C:\\', 'D:\\play\\app', 'C:\\work\\repo\\app']
  for (const [k, exp] of [['/work/app', 'work/app'], ['/personal/app', 'personal/app'], ['D:\\play\\app', 'play/app'], ['/solo/docs', 'docs'], ['/', '/'], ['C:\\', 'C:'], ['', '']] as const) {
    assert.equal(overviewProjectLabel(k, keys), exp)
  }
})

test('hover preview, cached snippet extraction, resolveLocateConversationTarget, and resolveShiftRangeIds', () => {
  const targetConv = conv({ id: 42, title: 'Build Auth Flow', profileId: 'coder', nodeId: 'gpu-1', cwd: '/repo/auth', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'medium', completionSeq: 4, pinned: true, touchedAt: new Date(2026, 10, 10, 14, 5).getTime(), updatedAt: new Date(2026, 10, 10, 15).getTime() })
  const cards = liveCards([targetConv, conv({ id: 43, parentConversationId: 42, title: 'Worker', status: 'working' })])
  const detail = {
    ...targetConv,
    entries: [
      { id: 1, kind: 'helmx.input', data: { text: 'Please audit JWT verification' } },
      { id: 2, kind: 'pi.message', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Checked signature verification and expiry checks.' }] }] },
    ],
  } as unknown as ConversationDetail
  const live: ConversationLive = { conversationId: 42, text: 'Streaming latest token...', tools: [], updatedAt: 1700000001000 }
  assert.equal(extractCachedConversationSnippet(detail, undefined), 'Checked signature verification and expiry checks.')
  assert.equal(extractCachedConversationSnippet(detail, live), 'Streaming latest token...')
  const preview = buildConversationHoverPreview({ card: cards[0]!, statusText: 'Running', detail, live: undefined, t: enT })
  assert.equal(preview.interactionText, '2026-11-10 14:05:00')
  assert.ok(preview.idText === '#42' && preview.pinned && preview.nodeLabel === '@gpu-1' && preview.modelText === 'anthropic/claude-sonnet-4 (medium)' &&
    preview.cwd === '/repo/auth' && preview.turnsText === '4 turns' && preview.snippetText === 'Checked signature verification and expiry checks.')

  const conversations = [
    conv({ id: 10, title: 'Root', status: 'idle', updatedAt: 5000 }),
    conv({ id: 11, parentConversationId: 10, title: 'Child', status: 'idle', updatedAt: 5100 }),
    conv({ id: 20, title: 'Archived', tags: [ARCHIVED_TAG], updatedAt: 4000 }),
    conv({ id: 30, title: 'Cron', ownedBy: 'helmx', updatedAt: 3000 }),
  ]
  const allCards = liveCards(conversations)
  assert.deepEqual(allCards.map(card => card.root.id), [10])
  const baseLoc = { allCards, hasRow: (id: number) => id === 10, searchActive: false, conversations }
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, conversationId: 11 }),
    { kind: 'locate', targetId: 10, needsClearSearch: false })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, conversationId: 11, searchActive: true }),
    { kind: 'locate', targetId: 10, needsClearSearch: false })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, conversationId: 11, searchActive: true, hasRow: () => false }),
    { kind: 'locate', targetId: 10, needsClearSearch: true })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, conversationId: 20 }), { kind: 'archived', conversationId: 20 })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, conversationId: 30 }), { kind: 'automated', conversationId: 30 })

  assert.deepEqual(resolveShiftRangeIds([1, 2, 3, 4, 5], 2, 4, new Set([1, 2, 4, 5])), [2, 4])
  assert.deepEqual(resolveShiftRangeIds([1, 2, 3, 4, 5], 4, 1, new Set([1, 2, 3, 4, 5])), [1, 2, 3, 4])
})


test('quiet wakeups keep the previous unread answer as the preview and jump target until a published reply arrives', () => {
  const source = conv({ id: 1, status: 'done', lastEntryId: 3, unread: true })
  const reply = (id: number, content: string) => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', content }] })
  const entries = [reply(1, 'Original'), { id: 2, kind: 'helmx.input', data: { text: 'Internal wake' }, quiet: true as const },
    { ...reply(3, 'Internal reply'), quiet: true as const }]
  const detail = { ...source, entries, quiet: true as const }
  assert.equal(extractCachedConversationSnippet(detail, { conversationId: 1, text: 'Internal stream', tools: [], updatedAt: 5 }), 'Original')
  assert.deepEqual(extractOmniboxPreviewTurns(entries).map(item => item.text), ['Original'])
  assert.equal(resolveUnreadFinalResultTarget(source, detail).highlightEntryId, 1)
  const published = [...entries, reply(4, 'Ready')]
  assert.deepEqual(extractOmniboxPreviewTurns(published).map(item => item.text), ['Original', 'Ready'])
  assert.equal(resolveUnreadFinalResultTarget({ ...source, lastEntryId: 4 }, { entries: published }).highlightEntryId, 4)
})
