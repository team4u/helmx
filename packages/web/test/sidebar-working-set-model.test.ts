import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationDetail, ConversationLive, ConversationSummary, Profile } from '@helmx/protocol/browser'
import { extractOmniboxPreviewTurns } from '../src/omnibox/preview-model.js'
import { resolveUnreadFinalResultTarget } from '../src/overview/overview-actions-model.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildOverviewCards, buildSidebarGroupedWorkingSet, filterOverviewCards, groupOverviewCards, overviewBucketCounts, resolveDateBucket, overviewProjectKey,
  overviewProjectLabel,
} from '../src/overview/overview-model.js'
import {
  buildConversationHoverPreview, extractCachedConversationSnippet, isConversationPinnable,
  isConversationRenamable, resolveLocateConversationTarget, resolveShiftRangeIds,
} from '../src/shell/sidebar-model.js'
import { makeConversation } from './helpers/fixtures.js'

const zhT = createWebTranslator('zh-CN')
const enT = createWebTranslator('en')
const PROFILES: Profile[] = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, { title: `会话 ${partial.id}`, cwd: '/workspace/default', model: 'openai/gpt-5', thinkingLevel: '', completionSeq: 0, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

test('isConversationPinnable, isConversationRenamable, and pinning in quick access', () => {
  assert.ok(isConversationPinnable(conv({ id: 1 })) && !isConversationPinnable(conv({ id: 2, parentConversationId: 1 })) && !isConversationPinnable(conv({ id: 3, ownedBy: 'helmx' })))
  assert.ok(isConversationRenamable(conv({ id: 1 })) && isConversationRenamable(conv({ id: 2, parentConversationId: 1 })) && !isConversationRenamable(conv({ id: 3, ownedBy: 'helmx' })))

  const quietList = Array.from({ length: 11 }, (_, i) =>
    conv({ id: 100 + i, title: `普通会话 ${i}`, profileId: 'coder', cwd: '/repo/alpha', updatedAt: 50_000 + i * 1000, createdAt: 50_000 + i * 1000 }))
  const pinnedQuiet = conv({ id: 1, title: '长期置顶项目', profileId: 'coder', cwd: '/repo/alpha', pinned: true, updatedAt: 100, createdAt: 100 })
  const pinnedRunning = conv({ id: 2, title: '置顶进行中', profileId: 'coder', status: 'working', pinned: true, cwd: '/repo/beta', updatedAt: 200, createdAt: 200 })
  const cards = buildOverviewCards({ conversations: [pinnedQuiet, pinnedRunning, ...quietList], background: new Map(), profiles: PROFILES, plugins: [], t: zhT })

  const statusWs = buildSidebarGroupedWorkingSet({ cards, t: zhT })
  assert.ok(statusWs.groups[0]?.key === 'pinned' && statusWs.groups[0]?.label === '已置顶')
  assert.deepEqual(statusWs.groups[0]?.cards.map((c) => c.root.id), [2, 1])
  assert.equal(statusWs.groups.slice(1).some((g) => g.cards.some((c) => c.root.id === 1 || c.root.id === 2)), false)

  assert.equal(statusWs.groups[1]?.cards.length, 8)
})

test('sidebar promotes pinned and active trees before splitting quiet roots by follow-up', () => {
  const tracking = new Map<number, 'open' | 'resolved'>([
    [1, 'resolved'], [2, 'open'], [3, 'resolved'], [4, 'open'], [5, 'resolved'], [6, 'open'], [7, 'resolved'], [8, 'open'],
  ])
  const cards = buildOverviewCards({
    conversations: [
      conv({ id: 1, pinned: true }), conv({ id: 2, pinned: true, status: 'working' }),
      conv({ id: 3, status: 'blocked' }), conv({ id: 4, status: 'done', unread: true }),
      conv({ id: 5 }), conv({ id: 50, parentConversationId: 5, status: 'working' }),
      conv({ id: 6, updatedAt: 50_000 }), conv({ id: 7 }), conv({ id: 8 }),
      conv({ id: 9 }), conv({ id: 10 }), conv({ id: 11 }), conv({ id: 90, parentConversationId: 9 }),
    ],
    background: new Map(), profiles: PROFILES, plugins: [], t: enT,
  })
  const input = { cards, tracking, t: (key: string) => key }
  const ws = buildSidebarGroupedWorkingSet(input)
  assert.deepEqual(ws.groups.map(g => [g.key, g.cards.map(c => c.root.id)]), [
    ['pinned', [2, 1]], ['bucket:needs_attention', [3]], ['bucket:unread_done', [4]],
    ['bucket:running', [5]], ['bucket:following', [6, 8]], ['bucket:quiet', [11, 10, 9, 7]],
  ])
  assert.deepEqual(ws.groups.slice(-2).map(g => g.label), ['shell.sidebar.following', 'shell.sidebar.recent'])
  assert.equal(ws.totalRootCount, 11)
  assert.deepEqual(ws.groups.slice(0, 5).map(g => tracking.get(g.cards[0]!.root.id)), ['open', 'resolved', 'open', 'resolved', 'open'])
  const search = buildSidebarGroupedWorkingSet({ ...input, query: '会话' })
  assert.deepEqual(search.groups.at(-1)?.cards.map(c => c.root.id), [11, 10, 9, 7])
  const runningRoot = buildSidebarGroupedWorkingSet({ ...input, query: '#5' })
  assert.equal(runningRoot.groups[0]?.key, 'bucket:running')
  assert.equal(runningRoot.singleMatchId, 5)
  assert.equal(runningRoot.groups[0]?.cards[0]?.summaryText, '1 sub-conversations active')
  assert.deepEqual(buildSidebarGroupedWorkingSet({ ...input, query: 'sub-conversations active' }).groups, [])
})

test('open blockers outrank unread completions in overview filters, counts and the sidebar', () => {
  const tracking = new Map<number, 'open' | 'resolved'>([1, 2, 3, 4, 5, 6, 7].map(id => [id, 'open']))
  tracking.set(8, 'resolved')
  const input = {
    conversations: [1, 2, 3, 4, 5, 6, 7, 8].map(id => conv({ id, status: 'done', unread: id <= 4 }))
      .concat(conv({ id: 60, parentConversationId: 6, status: 'working' }), conv({ id: 9, status: 'done', unread: true })),
    background: new Map([[7, { active: true, summary: 'workflow' }]]), profiles: PROFILES, plugins: [], t: enT,
  }
  const attention = new Set([1, 2, 3, 4, 6, 7])
  const base = buildOverviewCards(input)
  assert.equal(overviewBucketCounts(base).unread_done, 5)
  const cards = buildOverviewCards({ ...input, attention })
  assert.deepEqual(overviewBucketCounts(cards), { all: 9, needs_attention: 4, running: 2, unread_done: 1, archived: 0 })
  const pending = filterOverviewCards(cards, { bucket: 'needs_attention', profileId: '', nodeId: '' })
  assert.deepEqual(pending.map(c => c.root.id), [4, 3, 2, 1])
  assert.ok(pending.every(c => !c.hasWaiting && !c.hasError && c.targetConversationId === c.root.id))
  assert.equal(overviewBucketCounts(cards, { query: '#1' }).needs_attention, 1)
  const overview = groupOverviewCards(cards, 'status', enT, { tracking })
  const sidebar = buildSidebarGroupedWorkingSet({ cards, tracking, t: enT }).groups
  assert.equal(overview.at(-1)?.key, 'bucket:resolved')
  assert.equal(sidebar.at(-1)?.key, 'bucket:quiet')
  for (const groups of [overview, sidebar]) {
    assert.deepEqual(groups.map(g => [g.key, g.cards.map(c => c.root.id)]), [
      ['bucket:needs_attention', [4, 3, 2, 1]], ['bucket:unread_done', [9]], ['bucket:running', [7, 6]], ['bucket:following', [5]], [groups === overview ? 'bucket:resolved' : 'bucket:quiet', [8]],
    ])
  }
  assert.equal(overviewBucketCounts(base).needs_attention, 0)
  assert.deepEqual(buildOverviewCards(input), base)
})

test('quiet caps retain opened roots and nested children, while search and all active sections are complete', () => {
  const tracking = new Map<number, 'resolved' | 'open'>()
  const conversations = Array.from({ length: 84 }, (_, i) => {
    const id = i + 1
    if (id <= 12) tracking.set(id, 'resolved')
    else if (id <= 24) tracking.set(id, 'open')
    return conv({ id, ...(
      id <= 36 ? {} : id <= 48 ? { pinned: true } : id <= 60 ? { status: 'working' as const } :
        id <= 72 ? { status: 'blocked' as const } : { status: 'done' as const, unread: true }) })
  })
  conversations.push(conv({ id: 100, parentConversationId: 25 }), conv({ id: 101, parentConversationId: 100 }))
  const cards = buildOverviewCards({ conversations, background: new Map(), profiles: PROFILES, plugins: [], t: zhT })
  const list = (query = '') => buildSidebarGroupedWorkingSet({ cards, tracking, query, retainedIds: new Set([1, 101, 36]), t: zhT })
  const { groups, totalRootCount } = list('  ')
  assert.equal(totalRootCount, 84)
  assert.deepEqual(groups.map(g => g.cards.length), [12, 12, 12, 12, 12, 10])
  assert.deepEqual(groups.at(-1)?.cards.map(c => c.root.id), [36, 35, 34, 33, 32, 31, 30, 29, 25, 1])
  assert.deepEqual(list('会话').groups.map(g => g.cards.length), [12, 12, 12, 12, 12, 24])
  const overview = groupOverviewCards(cards, 'status', zhT, { tracking })
  assert.deepEqual(overview.slice(-3).map(g => [g.label, g.cards.length]), [['跟进中', 12], ['空闲', 24], ['已解决', 12]])
  assert.deepEqual(list('#26').groups.flatMap(g => g.cards.map(c => c.root.id)), [26])
})

test('project and date grouping: path normalization, basename disambiguation, and date buckets', () => {
  for (const [cwd, exp] of [
    ['/Users/me/code/app///', '/Users/me/code/app'], ['/', '/'], ['///', '/'], ['C:\\', 'C:\\'],
    ['c:\\\\', 'C:\\'], ['C:/', 'C:/'], ['C:\\work\\app\\', 'C:\\work\\app'], ['  ', ''], [undefined, ''],
  ] as const) assert.equal(overviewProjectKey({ cwd }), exp)

  const keys = ['/work/app', '/personal/app', '/solo/docs', '/', 'C:\\', 'D:\\play\\app', 'C:\\work\\repo\\app']
  for (const [k, exp] of [['/work/app', 'work/app'], ['/personal/app', 'personal/app'], ['D:\\play\\app', 'play/app'], ['/solo/docs', 'docs'], ['/', '/'], ['C:\\', 'C:'], ['', '']] as const) {
    assert.equal(overviewProjectLabel(k, keys), exp)
  }

  const now = new Date(2026, 11, 13, 15, 30, 0).getTime()
  const todayTs = new Date(2026, 11, 13, 9, 0, 0).getTime()
  const yesterdayTs = new Date(2026, 11, 12, 23, 50, 0).getTime()
  const earlierTs = new Date(2026, 11, 11, 23, 59, 0).getTime()
  assert.ok(resolveDateBucket(todayTs, now) === 'today' && resolveDateBucket(yesterdayTs, now) === 'yesterday' && resolveDateBucket(earlierTs, now) === 'earlier')

  const cards = buildOverviewCards({
    conversations: [
      conv({ id: 1, title: 'Work App Chat', cwd: '/work/app/', updatedAt: todayTs, createdAt: todayTs }),
      conv({ id: 2, title: 'Personal App Chat', cwd: '/personal/app', updatedAt: yesterdayTs, createdAt: yesterdayTs }),
      conv({ id: 3, title: 'Old No Cwd', cwd: '', updatedAt: earlierTs, createdAt: earlierTs }),
      conv({ id: 4, title: 'Root Chat', cwd: '/', updatedAt: earlierTs - 1000, createdAt: earlierTs - 1000 }),
      conv({ id: 5, title: 'Win Root Chat', cwd: 'C:\\', updatedAt: earlierTs - 2000, createdAt: earlierTs - 2000 }),
      conv({ id: 6, title: 'Win App Chat', cwd: 'D:\\play\\app\\', updatedAt: earlierTs - 3000, createdAt: earlierTs - 3000 }),
      conv({ id: 7, title: 'Pinned Project Chat', cwd: '/solo/pinned', pinned: true, updatedAt: earlierTs - 4000, createdAt: earlierTs - 4000 }),
    ],
    background: new Map(), profiles: PROFILES, plugins: [], t: enT,
  })

  const labels = groupOverviewCards(cards, 'project', enT).map(g => g.label)
  assert.deepEqual(labels.sort(), ['work/app', 'personal/app', 'No directory', '/', 'C:', 'play/app', 'pinned'].sort())
  const dates = (time: number) => groupOverviewCards(cards, 'date', enT, { nowMs: time })
    .map(g => [g.label, g.cards.map(c => c.root.id).sort()])
  assert.deepEqual(dates(now), [['Today', [1]], ['Yesterday', [2]], ['Earlier', [3, 4, 5, 6, 7]]])
  assert.deepEqual(dates(now + 86_400_000), [['Yesterday', [1]], ['Earlier', [2, 3, 4, 5, 6, 7]]])
})

test('hover preview, cached snippet extraction, resolveLocateConversationTarget, and resolveShiftRangeIds', () => {
  const targetConv = conv({ id: 42, title: 'Build Auth Flow', profileId: 'coder', nodeId: 'gpu-1', cwd: '/repo/auth', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'medium', completionSeq: 4, pinned: true, updatedAt: 1700000000000 })
  const cards = buildOverviewCards({ conversations: [targetConv, conv({ id: 43, parentConversationId: 42, title: 'Worker', status: 'working' })], background: new Map(), profiles: PROFILES, plugins: [], t: enT })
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
  assert.ok(preview.idText === '#42' && preview.pinned && preview.nodeLabel === '@gpu-1' && preview.modelText === 'anthropic/claude-sonnet-4 (medium)' &&
    preview.cwd === '/repo/auth' && preview.turnsText === '4 turns' && preview.snippetText === 'Checked signature verification and expiry checks.')

  const conversations = [
    conv({ id: 10, title: 'Root', status: 'idle', updatedAt: 5000 }),
    conv({ id: 11, parentConversationId: 10, title: 'Child', status: 'idle', updatedAt: 5100 }),
    conv({ id: 20, title: 'Archived', tags: [ARCHIVED_TAG], updatedAt: 4000 }),
    conv({ id: 30, title: 'Cron', ownedBy: 'helmx', updatedAt: 3000 }),
  ]
  const allCards = buildOverviewCards({ conversations, background: new Map(), profiles: PROFILES, plugins: [], t: zhT })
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
