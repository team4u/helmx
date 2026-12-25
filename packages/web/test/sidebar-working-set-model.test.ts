import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationDetail, ConversationLive, ConversationSummary, Profile } from '@helmx/protocol/browser'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  SIDEBAR_GROUP_BY_STORAGE_KEY, SIDEBAR_PER_GROUP_QUIET_LIMIT, SIDEBAR_RECENT_QUIET_LIMIT,
  buildOverviewCards, buildSidebarGroupedWorkingSet, loadSidebarGroupBy, overviewProjectKey,
  overviewProjectLabel, saveSidebarGroupBy,
} from '../src/overview/overview-model.js'
import {
  buildConversationHoverPreview, extractCachedConversationSnippet, isConversationPinnable,
  isConversationRenamable, resolveDateBucket, resolveLocateConversationTarget, resolveShiftRangeIds,
} from '../src/shell/sidebar-model.js'
import { makeConversation } from './helpers/fixtures.js'

const zhT = createWebTranslator('zh-CN')
const enT = createWebTranslator('en')
const PROFILES: Profile[] = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, { title: `会话 ${partial.id}`, cwd: '/workspace/default', model: 'openai/gpt-5', thinkingLevel: '', completionSeq: 0, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

test('isConversationPinnable, isConversationRenamable, and persistent pinning across groupBy modes', () => {
  assert.ok(isConversationPinnable(conv({ id: 1 })) && !isConversationPinnable(conv({ id: 2, parentConversationId: 1 })) && !isConversationPinnable(conv({ id: 3, ownedBy: 'helmx' })))
  assert.ok(isConversationRenamable(conv({ id: 1 })) && isConversationRenamable(conv({ id: 2, parentConversationId: 1 })) && !isConversationRenamable(conv({ id: 3, ownedBy: 'helmx' })))

  const quietList = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 3 }, (_, i) =>
    conv({ id: 100 + i, title: `普通会话 ${i}`, profileId: 'coder', cwd: '/repo/alpha', updatedAt: 50_000 + i * 1000, createdAt: 50_000 + i * 1000 }))
  const pinnedQuiet = conv({ id: 1, title: '长期置顶项目', profileId: 'coder', cwd: '/repo/alpha', pinned: true, updatedAt: 100, createdAt: 100 })
  const pinnedRunning = conv({ id: 2, title: '置顶进行中', profileId: 'coder', status: 'working', pinned: true, cwd: '/repo/beta', updatedAt: 200, createdAt: 200 })
  const cards = buildOverviewCards({ conversations: [pinnedQuiet, pinnedRunning, ...quietList], background: new Map(), profiles: PROFILES, plugins: [], t: zhT })

  const statusWs = buildSidebarGroupedWorkingSet({ groupBy: 'status', cards, activeConversationIds: new Set(), t: zhT })
  assert.ok(statusWs.groups[0]?.key === 'pinned' && statusWs.groups[0]?.label === '已置顶' && statusWs.omittedQuietCount === 3)
  assert.deepEqual(statusWs.groups[0]?.cards.map((c) => c.root.id), [2, 1])
  assert.equal(statusWs.groups.slice(1).some((g) => g.cards.some((c) => c.root.id === 1 || c.root.id === 2)), false)

  const coderGroup = buildSidebarGroupedWorkingSet({ groupBy: 'profile', cards, activeConversationIds: new Set(), t: zhT }).groups.find((g) => g.profileId === 'coder')!
  assert.deepEqual(coderGroup.cards.slice(0, 2).map((c) => c.root.id), [2, 1])
  assert.equal(coderGroup.cards.length, SIDEBAR_PER_GROUP_QUIET_LIMIT + 2)
})

test('sidebar promotes main, pinned and active trees before splitting quiet roots by follow-up', () => {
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
  const input = { groupBy: 'status' as const, cards, mainConversationId: 1, tracking, recentLimit: 1, activeConversationIds: new Set([90]), t: (key: string) => key }
  const ws = buildSidebarGroupedWorkingSet(input)
  assert.deepEqual(ws.groups.map(g => [g.key, g.cards.map(c => c.root.id)]), [
    ['main', [1]], ['pinned', [2]], ['bucket:needs_attention', [3]], ['bucket:unread_done', [4]],
    ['bucket:running', [5]], ['bucket:following', [6, 8]], ['bucket:quiet', [11, 9]], ['bucket:resolved', [7]],
  ])
  assert.deepEqual(ws.groups.slice(-3).map(g => g.label), ['shell.sidebar.following', 'shell.sidebar.recent', 'shell.sidebar.resolved'])
  assert.deepEqual([ws.totalRootCount, ws.omittedQuietCount, ws.groups.at(-2)?.totalGroupCount], [11, 1, 3])
  assert.deepEqual(ws.groups.slice(0, 5).map(g => tracking.get(g.cards[0]!.root.id)), ['resolved', 'open', 'resolved', 'open', 'resolved'])
  const noRecent = buildSidebarGroupedWorkingSet({ ...input, recentLimit: 0, activeConversationIds: new Set() })
  assert.deepEqual(noRecent.groups.slice(-2).map(g => g.key), ['bucket:following', 'bucket:resolved'])
  assert.equal(noRecent.omittedQuietCount, 3)
  const search = buildSidebarGroupedWorkingSet({ ...input, query: '会话' })
  assert.deepEqual(search.groups.at(-2)?.cards.map(c => c.root.id), [11, 10, 9])
  assert.equal(search.omittedQuietCount, 0)
  for (const groupBy of ['profile', 'node', 'project', 'date'] as const) {
    assert.deepEqual(buildSidebarGroupedWorkingSet({ ...input, groupBy }), buildSidebarGroupedWorkingSet({ ...input, groupBy, tracking: undefined }))
  }
})

test('project and date grouping: storage, path normalization, basename disambiguation, and date buckets', () => {
  const mem = new Map<string, string>()
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
  assert.ok(saveSidebarGroupBy('project', storage) === 'project' && loadSidebarGroupBy(storage) === 'project')
  assert.ok(saveSidebarGroupBy('date', storage) === 'date' && loadSidebarGroupBy(storage) === 'date')
  mem.set(SIDEBAR_GROUP_BY_STORAGE_KEY, 'unknown')
  assert.equal(loadSidebarGroupBy(storage), 'status')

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

  assert.deepEqual(
    buildSidebarGroupedWorkingSet({ groupBy: 'project', cards, activeConversationIds: new Set(), t: enT }).groups.map((g) => [g.key, g.label, g.cards.map((c) => c.root.id)]),
    [['pinned', 'Pinned', [7]], ['project:/work/app', 'work/app', [1]], ['project:/personal/app', 'personal/app', [2]], ['project:/', '/', [4]], ['project:C:\\', 'C:', [5]], ['project:D:\\play\\app', 'play/app', [6]], ['project:none', 'No directory', [3]]],
  )
  assert.deepEqual(
    buildSidebarGroupedWorkingSet({ groupBy: 'date', cards, activeConversationIds: new Set(), nowMs: now, t: enT }).groups.map((g) => [g.dateBucket ?? g.kind, g.label, g.cards.map((c) => c.root.id)]),
    [['pinned', 'Pinned', [7]], ['today', 'Today', [1]], ['yesterday', 'Yesterday', [2]], ['earlier', 'Earlier', [3, 4, 5, 6]]],
  )
  const statusWs = buildSidebarGroupedWorkingSet({ groupBy: 'status', cards, activeConversationIds: new Set(), t: enT })
  assert.ok(statusWs.groups[0]?.kind === 'pinned' && statusWs.groups[0]?.cards.map((c) => c.root.id)[0] === 7)
  assert.equal(buildSidebarGroupedWorkingSet({ groupBy: 'profile', cards, activeConversationIds: new Set(), t: enT }).groups[0]?.cards[0]?.root.id, 7)
  assert.equal(buildSidebarGroupedWorkingSet({ groupBy: 'node', cards, activeConversationIds: new Set(), t: enT }).groups[0]?.cards[0]?.root.id, 7)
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
    preview.cwd === '/repo/auth' && preview.turnsText === '4 turns' && preview.subCountText === '1 sub-tasks' && preview.snippetText === 'Checked signature verification and expiry checks.')

  const conversations = [
    conv({ id: 10, title: 'Root', status: 'idle', updatedAt: 5000 }),
    conv({ id: 11, parentConversationId: 10, title: 'Child', status: 'idle', updatedAt: 5100 }),
    conv({ id: 20, title: 'Archived', tags: [ARCHIVED_TAG], updatedAt: 4000 }),
    conv({ id: 30, title: 'Cron', ownedBy: 'helmx', updatedAt: 3000 }),
  ]
  const allCards = buildOverviewCards({ conversations, background: new Map(), profiles: PROFILES, plugins: [], t: zhT })
  const ws = buildSidebarGroupedWorkingSet({ groupBy: 'status', cards: allCards, activeConversationIds: new Set([11]), t: zhT })
  const baseLoc = { allCards, groups: ws.groups, expandedCardIds: new Set<number>(), searchActive: false, conversations }
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, activeConversationIds: new Set([11]), focusedConversationId: 11, collapsedKeys: new Set(['bucket:quiet']) }),
    { kind: 'locate', targetId: 11, rootId: 10, groupKey: 'bucket:quiet', needsClearSearch: false, needsUncollapseGroup: true, needsExpandTree: true })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, activeConversationIds: new Set([20]), focusedConversationId: 20, collapsedKeys: new Set() }), { kind: 'archived', conversationId: 20 })
  assert.deepEqual(resolveLocateConversationTarget({ ...baseLoc, activeConversationIds: new Set([30]), focusedConversationId: 30, collapsedKeys: new Set() }), { kind: 'automated', conversationId: 30 })

  assert.deepEqual(resolveShiftRangeIds([1, 2, 3, 4, 5], 2, 4, new Set([1, 2, 4, 5])), [2, 4])
  assert.deepEqual(resolveShiftRangeIds([1, 2, 3, 4, 5], 4, 1, new Set([1, 2, 3, 4, 5])), [1, 2, 3, 4])
})
