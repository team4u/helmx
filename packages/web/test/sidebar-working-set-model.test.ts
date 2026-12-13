/**
 * Pure unit tests for Direction 2 sidebar models:
 * persistent pinning, project/date grouping, hover context preview,
 * locate active conversation, and batch range selection.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationDetail, ConversationLive, ConversationSummary, Profile } from '@helmx/protocol/browser'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  SIDEBAR_GROUP_BY_STORAGE_KEY,
  SIDEBAR_PER_GROUP_QUIET_LIMIT,
  SIDEBAR_RECENT_QUIET_LIMIT,
  buildOverviewCards,
  buildSidebarGroupedWorkingSet,
  loadSidebarGroupBy,
  overviewProjectKey,
  overviewProjectLabel,
  saveSidebarGroupBy,
} from '../src/overview/overview-model.js'
import {
  buildConversationHoverPreview,
  extractCachedConversationSnippet,
  isConversationPinnable,
  isConversationRenamable,
  resolveDateBucket,
  resolveLocateConversationTarget,
  resolveShiftRangeIds,
} from '../src/shell/sidebar-model.js'

const zhT = createWebTranslator('zh-CN')
const enT = createWebTranslator('en')

const PROFILES: Profile[] = [
  { id: 'assistant', name: '个人助理' },
  { id: 'coder', name: '编码专员' },
]

function conv(partial: Partial<ConversationSummary> & { id: number }): ConversationSummary {
  const { id, ...rest } = partial
  return {
    id,
    title: partial.title ?? `会话 ${id}`,
    profileId: partial.profileId ?? 'assistant',
    tags: partial.tags ?? [],
    cwd: partial.cwd ?? '/workspace/default',
    model: partial.model ?? 'openai/gpt-5',
    thinkingLevel: partial.thinkingLevel ?? '',
    status: partial.status ?? 'idle',
    stateChangeSeq: 1,
    completionSeq: partial.completionSeq ?? 0,
    unread: partial.unread ?? false,
    pinned: partial.pinned ?? false,
    pendingAskCount: partial.pendingAskCount ?? 0,
    createdAt: partial.createdAt ?? id * 1000,
    updatedAt: partial.updatedAt ?? id * 1000,
    ...rest,
  }
}

test('isConversationPinnable & isConversationRenamable enforce human/root boundaries', () => {
  assert.equal(isConversationPinnable(conv({ id: 1 })), true)
  assert.equal(isConversationPinnable(conv({ id: 2, parentConversationId: 1 })), false)
  assert.equal(isConversationPinnable(conv({ id: 3, ownedBy: 'helmx' })), false)

  assert.equal(isConversationRenamable(conv({ id: 1 })), true)
  assert.equal(isConversationRenamable(conv({ id: 2, parentConversationId: 1 })), true)
  assert.equal(isConversationRenamable(conv({ id: 3, ownedBy: 'helmx' })), false)
})

test('persistent pinning: pinned group leads status/project/date modes, exempts quiet limits, and hoists inside profile/node', () => {
  const quietList = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 3 }, (_, i) =>
    conv({
      id: 100 + i,
      title: `普通会话 ${i}`,
      profileId: 'coder',
      cwd: '/repo/alpha',
      updatedAt: 50_000 + i * 1000,
      createdAt: 50_000 + i * 1000,
    }),
  )
  // Oldest conversation is pinned — must NEVER be dropped by SIDEBAR_RECENT_QUIET_LIMIT or SIDEBAR_PER_GROUP_QUIET_LIMIT
  const pinnedQuiet = conv({
    id: 1,
    title: '长期置顶项目',
    profileId: 'coder',
    cwd: '/repo/alpha',
    pinned: true,
    updatedAt: 100,
    createdAt: 100,
  })
  const pinnedRunning = conv({
    id: 2,
    title: '置顶进行中',
    profileId: 'coder',
    status: 'working',
    pinned: true,
    cwd: '/repo/beta',
    updatedAt: 200,
    createdAt: 200,
  })
  const cards = buildOverviewCards({
    conversations: [pinnedQuiet, pinnedRunning, ...quietList],
    background: new Map(),
    profiles: PROFILES,
    plugins: [],
    t: zhT,
  })

  const statusWs = buildSidebarGroupedWorkingSet({
    groupBy: 'status',
    cards,
    activeConversationIds: new Set(),
    t: zhT,
  })
  assert.equal(statusWs.groups[0]?.key, 'pinned')
  assert.equal(statusWs.groups[0]?.label, '已置顶')
  assert.deepEqual(statusWs.groups[0]?.cards.map((c) => c.root.id), [2, 1])
  assert.equal(statusWs.groups.slice(1).some((g) => g.cards.some((c) => c.root.id === 1 || c.root.id === 2)), false)
  assert.equal(statusWs.omittedQuietCount, 3)

  const profileWs = buildSidebarGroupedWorkingSet({
    groupBy: 'profile',
    cards,
    activeConversationIds: new Set(),
    t: zhT,
  })
  const coderGroup = profileWs.groups.find((g) => g.profileId === 'coder')!
  assert.deepEqual(coderGroup.cards.slice(0, 2).map((c) => c.root.id), [2, 1])
  assert.equal(coderGroup.cards.length, SIDEBAR_PER_GROUP_QUIET_LIMIT + 2)
})

test('project and date grouping: normalizes paths, disambiguates colliding basenames, and buckets today/yesterday/earlier', () => {
  const memory = new Map<string, string>()
  const storage = {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => { memory.set(k, v) },
  }
  assert.equal(saveSidebarGroupBy('project', storage), 'project')
  assert.equal(loadSidebarGroupBy(storage), 'project')
  assert.equal(saveSidebarGroupBy('date', storage), 'date')
  assert.equal(loadSidebarGroupBy(storage), 'date')
  memory.set(SIDEBAR_GROUP_BY_STORAGE_KEY, 'unknown')
  assert.equal(loadSidebarGroupBy(storage), 'status')

  assert.equal(overviewProjectKey({ cwd: '/Users/me/code/app///' }), '/Users/me/code/app')
  assert.equal(overviewProjectKey({ cwd: '/' }), '/')
  assert.equal(overviewProjectKey({ cwd: '///' }), '/')
  assert.equal(overviewProjectKey({ cwd: 'C:\\' }), 'C:\\')
  assert.equal(overviewProjectKey({ cwd: 'c:\\\\' }), 'C:\\')
  assert.equal(overviewProjectKey({ cwd: 'C:/' }), 'C:/')
  assert.equal(overviewProjectKey({ cwd: 'C:\\work\\app\\' }), 'C:\\work\\app')
  assert.equal(overviewProjectKey({ cwd: '  ' }), '')
  assert.equal(overviewProjectKey({ cwd: undefined }), '')

  const projectKeys = ['/work/app', '/personal/app', '/solo/docs', '/', 'C:\\', 'D:\\play\\app', 'C:\\work\\repo\\app']
  assert.equal(overviewProjectLabel('/work/app', projectKeys), 'work/app')
  assert.equal(overviewProjectLabel('/personal/app', projectKeys), 'personal/app')
  assert.equal(overviewProjectLabel('D:\\play\\app', projectKeys), 'play/app')
  assert.equal(overviewProjectLabel('/solo/docs', projectKeys), 'docs')
  assert.equal(overviewProjectLabel('/', projectKeys), '/')
  assert.equal(overviewProjectLabel('C:\\', projectKeys), 'C:')
  assert.equal(overviewProjectLabel('', projectKeys), '')

  const now = new Date(2026, 11, 13, 15, 30, 0).getTime()
  const todayTs = new Date(2026, 11, 13, 9, 0, 0).getTime()
  const yesterdayTs = new Date(2026, 11, 12, 23, 50, 0).getTime()
  const earlierTs = new Date(2026, 11, 11, 23, 59, 0).getTime()

  assert.equal(resolveDateBucket(todayTs, now), 'today')
  assert.equal(resolveDateBucket(yesterdayTs, now), 'yesterday')
  assert.equal(resolveDateBucket(earlierTs, now), 'earlier')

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
    background: new Map(),
    profiles: PROFILES,
    plugins: [],
    t: enT,
  })

  const projectWs = buildSidebarGroupedWorkingSet({
    groupBy: 'project',
    cards,
    activeConversationIds: new Set(),
    t: enT,
  })
  assert.deepEqual(
    projectWs.groups.map((g) => [g.key, g.label, g.cards.map((c) => c.root.id)]),
    [
      ['pinned', 'Pinned', [7]],
      ['project:/work/app', 'work/app', [1]],
      ['project:/personal/app', 'personal/app', [2]],
      ['project:/', '/', [4]],
      ['project:C:\\', 'C:', [5]],
      ['project:D:\\play\\app', 'play/app', [6]],
      ['project:none', 'No project', [3]],
    ],
  )

  const dateWs = buildSidebarGroupedWorkingSet({
    groupBy: 'date',
    cards,
    activeConversationIds: new Set(),
    nowMs: now,
    t: enT,
  })
  assert.deepEqual(
    dateWs.groups.map((g) => [g.dateBucket ?? g.kind, g.label, g.cards.map((c) => c.root.id)]),
    [
      ['pinned', 'Pinned', [7]],
      ['today', 'Today', [1]],
      ['yesterday', 'Yesterday', [2]],
      ['earlier', 'Earlier', [3, 4, 5, 6]],
    ],
  )

  const statusWs = buildSidebarGroupedWorkingSet({
    groupBy: 'status',
    cards,
    activeConversationIds: new Set(),
    t: enT,
  })
  assert.equal(statusWs.groups[0]?.kind, 'pinned')
  assert.deepEqual(statusWs.groups[0]?.cards.map((c) => c.root.id), [7])

  const profileWs = buildSidebarGroupedWorkingSet({
    groupBy: 'profile',
    cards,
    activeConversationIds: new Set(),
    t: enT,
  })
  assert.equal(profileWs.groups[0]?.cards[0]?.root.id, 7)

  const nodeWs = buildSidebarGroupedWorkingSet({
    groupBy: 'node',
    cards,
    activeConversationIds: new Set(),
    t: enT,
  })
  assert.equal(nodeWs.groups[0]?.cards[0]?.root.id, 7)
})

test('hover preview & cached snippet extraction read real state without fabrication', () => {
  const targetConv = conv({
    id: 42,
    title: 'Build Auth Flow',
    profileId: 'coder',
    nodeId: 'gpu-1',
    cwd: '/repo/auth',
    model: 'anthropic/claude-sonnet-4',
    thinkingLevel: 'medium',
    completionSeq: 4,
    pinned: true,
    updatedAt: 1700000000000,
  })
  const cards = buildOverviewCards({
    conversations: [
      targetConv,
      conv({ id: 43, parentConversationId: 42, title: 'Worker', status: 'working' }),
    ],
    background: new Map(),
    profiles: PROFILES,
    plugins: [],
    t: enT,
  })

  const detail = {
    ...targetConv,
    entries: [
      { id: '1', kind: 'helmx.input', data: { text: 'Please audit JWT verification' } },
      {
        id: '2',
        kind: 'pi.message',
        model: [{ role: 'assistant', content: [{ type: 'text', text: 'Checked signature verification and expiry checks.' }] }],
      },
    ],
  } as unknown as ConversationDetail
  const live: ConversationLive = {
    conversationId: 42,
    text: 'Streaming latest token...',
    tools: [],
    updatedAt: 1700000001000,
  }

  assert.equal(extractCachedConversationSnippet(detail, undefined), 'Checked signature verification and expiry checks.')
  assert.equal(extractCachedConversationSnippet(detail, live), 'Streaming latest token...')

  const preview = buildConversationHoverPreview({
    card: cards[0]!,
    statusText: 'Running',
    detail,
    live: undefined,
    t: enT,
  })
  assert.equal(preview.idText, '#42')
  assert.equal(preview.pinned, true)
  assert.equal(preview.nodeLabel, '@gpu-1')
  assert.equal(preview.modelText, 'anthropic/claude-sonnet-4 (medium)')
  assert.equal(preview.cwd, '/repo/auth')
  assert.equal(preview.turnsText, '4 turns')
  assert.equal(preview.subCountText, '1 sub-tasks')
  assert.equal(preview.snippetText, 'Checked signature verification and expiry checks.')
})

test('resolveLocateConversationTarget & resolveShiftRangeIds compute exact locate steps and range selection', () => {
  const conversations = [
    conv({ id: 10, title: 'Root', status: 'idle', updatedAt: 5000 }),
    conv({ id: 11, parentConversationId: 10, title: 'Child', status: 'idle', updatedAt: 5100 }),
    conv({ id: 20, title: 'Archived', tags: [ARCHIVED_TAG], updatedAt: 4000 }),
    conv({ id: 30, title: 'Cron', ownedBy: 'helmx', updatedAt: 3000 }),
  ]
  const allCards = buildOverviewCards({
    conversations,
    background: new Map(),
    profiles: PROFILES,
    plugins: [],
    t: zhT,
  })
  const ws = buildSidebarGroupedWorkingSet({
    groupBy: 'status',
    cards: allCards,
    activeConversationIds: new Set([11]),
    t: zhT,
  })

  const locChild = resolveLocateConversationTarget({
    activeConversationIds: new Set([11]),
    focusedConversationId: 11,
    allCards,
    groups: ws.groups,
    collapsedKeys: new Set(['bucket:quiet']),
    expandedCardIds: new Set(),
    searchActive: false,
    conversations,
  })
  assert.deepEqual(locChild, {
    kind: 'locate',
    targetId: 11,
    rootId: 10,
    groupKey: 'bucket:quiet',
    needsClearSearch: false,
    needsUncollapseGroup: true,
    needsExpandTree: true,
  })

  const locArchived = resolveLocateConversationTarget({
    activeConversationIds: new Set([20]),
    focusedConversationId: 20,
    allCards,
    groups: ws.groups,
    collapsedKeys: new Set(),
    expandedCardIds: new Set(),
    searchActive: false,
    conversations,
  })
  assert.deepEqual(locArchived, { kind: 'archived', conversationId: 20 })

  const locAutomated = resolveLocateConversationTarget({
    activeConversationIds: new Set([30]),
    focusedConversationId: 30,
    allCards,
    groups: ws.groups,
    collapsedKeys: new Set(),
    expandedCardIds: new Set(),
    searchActive: false,
    conversations,
  })
  assert.deepEqual(locAutomated, { kind: 'automated', conversationId: 30 })

  assert.deepEqual(
    resolveShiftRangeIds([1, 2, 3, 4, 5], 2, 4, new Set([1, 2, 4, 5])),
    [2, 4],
  )
  assert.deepEqual(
    resolveShiftRangeIds([1, 2, 3, 4, 5], 4, 1, new Set([1, 2, 3, 4, 5])),
    [1, 2, 3, 4],
  )
})
