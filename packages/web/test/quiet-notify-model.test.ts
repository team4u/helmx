/**
 * Pure-layer tests for background browser notifications settled independently
 * per root-conversation tree and declarative multi-document plugin screens.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary, ScreenSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { QualifiedUiSpec } from '../src/lib/types.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import {
  collectScreenItemStatusDocs,
  composeScreenItemNotification,
  composeTreeBlockedNotification,
  composeTreeCompletionNotification,
  getBlockedWatermark,
  resolveActivitySnapshot,
  resolveScreenItemActivitySnapshot,
  shouldDeliverQuietNotification,
} from '../src/shell/quiet-notify-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import { summarizeConversationBackgroundActivity } from '../src/shell/background-activity-model.js'
import { makeConversation } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const COMPLETED_TITLE = enT('shell.quiet.completedTitle')
const ENDED_TITLE = enT('shell.quiet.endedTitle')
const WAITING_TITLE = enT('shell.quiet.waitingTitle')
const NO_BG: ConversationBackgroundIndex = new Map()

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({
    title: `会话 ${partial.id}`,
    model: 'zhipu/glm-4.6',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

const snap = (
  conversations: ConversationSummary[],
  background: ConversationBackgroundIndex = NO_BG,
  pendingBadgeDocs?: Set<string>,
) => resolveActivitySnapshot({ conversations, background, ...(pendingBadgeDocs ? { pendingBadgeDocs } : {}) })

const complete = (
  rootId: number,
  ids: number[],
  conversations: ConversationSummary[],
  extra: { rootOwnedByHelmx?: boolean } = {},
) => composeTreeCompletionNotification({ rootId, accumulatedConversationIds: new Set(ids), conversations, t: enT, ...extra })

const blocked = (
  rootId: number,
  blockedIds: number[],
  conversations: ConversationSummary[],
  accIds?: number[],
) =>
  composeTreeBlockedNotification({
    rootId,
    blockedConversationIds: new Set(blockedIds),
    ...(accIds ? { accumulatedConversationIds: new Set(accIds) } : {}),
    conversations,
    t: enT,
  })

test('resolveActivitySnapshot: idle/done, multi-root isolation, background accent, blocked+bg, error/inactive bg, and badgeUnknown', () => {
  const empty = snap([conv({ id: 1 }), conv({ id: 2, status: 'done' })])
  assert.ok(empty.trees.size === 0 && empty.badgeUnknown === false)

  const multi = snap([
    conv({ id: 1, status: 'working' }),
    conv({ id: 11, parentConversationId: 1, status: 'idle' }),
    conv({ id: 2, status: 'idle' }),
    conv({ id: 21, parentConversationId: 2, status: 'blocked', pendingAskCount: 1 }),
    conv({ id: 3, status: 'done' }),
  ])
  assert.equal(multi.trees.size, 2)
  assert.deepEqual([...multi.trees.get(1)!.activeConversationIds], [1])
  assert.deepEqual([...multi.trees.get(1)!.blockedConversationIds], [])
  assert.deepEqual([...multi.trees.get(2)!.activeConversationIds], [])
  assert.deepEqual([...multi.trees.get(2)!.blockedConversationIds], [21])
  assert.equal(multi.trees.has(3), false)

  const bg7 = snap([conv({ id: 7 })], new Map([[7, { active: true, summary: '2 运行中' }]])).trees.get(7)!
  assert.deepEqual([[...bg7.activeConversationIds], [...bg7.blockedConversationIds]], [[7], []])

  const bg4 = snap([conv({ id: 4, status: 'blocked' })], new Map([[4, { active: true, summary: '1 运行中' }]])).trees.get(4)!
  assert.deepEqual([[...bg4.activeConversationIds], [...bg4.blockedConversationIds]], [[4], [4]])

  assert.equal(
    snap(
      [conv({ id: 1, status: 'error', lastError: 'model_error' }), conv({ id: 2, status: 'done' }), conv({ id: 3 })],
      new Map([[3, { active: false, summary: '3 失败' }]]),
    ).trees.size,
    0,
  )

  const unknown = snap([conv({ id: 1 })], NO_BG, new Set(['builtin:workflow/run-badges']))
  assert.ok(unknown.badgeUnknown === true && unknown.trees.size === 0)
  const known = snap([conv({ id: 1 })], NO_BG, new Set())
  assert.ok(known.badgeUnknown === false && known.trees.size === 0)
  const workingUnknown = snap([conv({ id: 1, status: 'working' })], NO_BG, new Set(['builtin:workflow/run-badges']))
  assert.equal(workingUnknown.badgeUnknown, true)
  assert.deepEqual([...(workingUnknown.trees.get(1)?.activeConversationIds ?? [])], [1])
})

test('contextUsage.compacting=true counts as machine activity and settles into a completion notice once finished', () => {
  const snapWithBg = (conversations: ConversationSummary[]) =>
    snap(conversations, summarizeConversationBackgroundActivity({ panels: [], conversations, pluginDocs: {}, t: enT }))

  const busy = snapWithBg([conv({ id: 7, title: '长会话', contextUsage: { tokens: 4000, compacting: true }, updatedAt: 1000 })])
  assert.deepEqual([...(busy.trees.get(7)?.activeConversationIds ?? [])], [7])

  const blockedCompacting = snapWithBg([conv({ id: 8, title: '待审批且精简', status: 'blocked', contextUsage: { tokens: 4000, compacting: true } })]).trees.get(8)!
  assert.deepEqual([[...blockedCompacting.activeConversationIds], [...blockedCompacting.blockedConversationIds]], [[8], [8]])

  const finished = [conv({ id: 7, title: '长会话', contextUsage: { tokens: 1200, compacting: false }, updatedAt: 2000 })]
  assert.equal(snapWithBg(finished).trees.size, 0)
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 7, accumulatedConversationIds: busy.trees.get(7)!.activeConversationIds, conversations: finished, t: enT }),
    { title: COMPLETED_TITLE, body: '#7 长会话', primaryConversationId: 7 },
  )
})

test('composeTreeCompletionNotification: empty, single-tree, pure-background, child merge, failure flags, orphan/cycle/deleted, and helmx silence', () => {
  assert.equal(complete(1, [], [conv({ id: 1 })]), null)

  assert.deepEqual(
    complete(2, [2], [
      conv({ id: 2, title: '重构侧栏', updatedAt: 9_000, status: 'done' }),
      conv({ id: 1, title: '并行中的另一棵树', updatedAt: 5_000, status: 'working' }),
    ]),
    { title: 'Helmx conversation completed', body: '#2 重构侧栏', primaryConversationId: 2 },
  )
  assert.deepEqual(
    complete(7, [7], [conv({ id: 7, title: '大规模重构' })]),
    { title: COMPLETED_TITLE, body: '#7 大规模重构', primaryConversationId: 7 },
  )
  assert.deepEqual(
    complete(5, [12, 13, 131], [
      conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
      conv({ id: 12, parentConversationId: 5, updatedAt: 900, title: '子代理 12', status: 'done' }),
      conv({ id: 13, parentConversationId: 5, updatedAt: 800, title: '子代理 13', status: 'done' }),
      conv({ id: 131, parentConversationId: 13, updatedAt: 700, title: '孙代理 131', status: 'done' }),
    ]),
    { title: COMPLETED_TITLE, body: '#5 大规模重构', primaryConversationId: 5 },
  )

  // Error in child or root flags Has failures
  assert.deepEqual(
    complete(1, [1, 12], [
      conv({ id: 1, title: '父会话', status: 'done', updatedAt: 100 }),
      conv({ id: 12, parentConversationId: 1, title: '失败子代理', status: 'error', updatedAt: 200 }),
    ]),
    { title: 'Helmx conversation finished', body: '#1 父会话 · Has failures', primaryConversationId: 1 },
  )
  assert.deepEqual(
    complete(2, [2], [conv({ id: 2, title: '失败主会话', status: 'error', updatedAt: 300 })]),
    { title: ENDED_TITLE, body: '#2 失败主会话 · Has failures', primaryConversationId: 2 },
  )

  // Mid-chain deleted parent, parent cycle, fully deleted tree
  const partial = [
    conv({ id: 11, title: '中间层', updatedAt: 50 }),
    conv({ id: 111, parentConversationId: 11, title: '孤儿链', updatedAt: 60 }),
  ]
  assert.ok(snap([partial[0]!, { ...partial[1]!, status: 'working' }]).trees.has(11))
  assert.deepEqual(complete(5, [111], partial), { title: COMPLETED_TITLE, body: '#11 中间层', primaryConversationId: 11 })
  assert.ok(
    snap([
      conv({ id: 1, parentConversationId: 2, title: '环 A', status: 'working' }),
      conv({ id: 2, parentConversationId: 1, title: '环 B' }),
      conv({ id: 3, parentConversationId: 2, title: '环外会话', status: 'working' }),
    ]).trees.size > 0,
  )
  assert.deepEqual(complete(9, [9], []), { title: COMPLETED_TITLE, body: 'Conversation finished', primaryConversationId: null })

  // Automated helmx top-level trees: silent on normal completion (or deleted), alert on failure or blocked
  assert.equal(complete(30, [30], [conv({ id: 30, title: 'Cron · nightly', ownedBy: 'helmx', status: 'done' })]), null)
  assert.equal(complete(33, [33], [], { rootOwnedByHelmx: true }), null)
  const autoErr = complete(31, [31], [conv({ id: 31, title: 'Cron · nightly', ownedBy: 'helmx', status: 'error' })])
  assert.ok(autoErr?.title === ENDED_TITLE && autoErr.primaryConversationId === 31)
  const autoBlocked = blocked(32, [32], [conv({ id: 32, title: 'Cron · deploy', ownedBy: 'helmx', status: 'blocked', pendingAskCount: 1 })])
  assert.ok(autoBlocked?.title === WAITING_TITLE && autoBlocked.primaryConversationId === 32)
})

test('blocked watermarks & composeTreeBlockedNotification: single, child, multi-blocked dedupe with failures, and deleted', () => {
  const base = getBlockedWatermark({ stateChangeSeq: 3, pendingAskCount: 1 })
  assert.equal(base, '3:1')
  assert.notEqual(getBlockedWatermark({ stateChangeSeq: 4, pendingAskCount: 1 }), base)
  assert.notEqual(getBlockedWatermark({ stateChangeSeq: 3, pendingAskCount: 2 }), base)

  assert.deepEqual(
    blocked(1, [1], [conv({ id: 1, title: '部署检查', status: 'blocked', pendingAskCount: 1, updatedAt: 500 })]),
    { title: WAITING_TITLE, body: 'Pending input/approvals: #1 部署检查', primaryConversationId: 1 },
  )
  assert.deepEqual(
    blocked(
      5,
      [12],
      [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 12, parentConversationId: 5, title: '审批子代理', status: 'blocked', pendingAskCount: 1, updatedAt: 900 }),
      ],
      [5, 12],
    ),
    { title: WAITING_TITLE, body: 'Pending input/approvals: #5 大规模重构', primaryConversationId: 12 },
  )
  assert.deepEqual(
    blocked(
      5,
      [51, 52],
      [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 51, parentConversationId: 5, title: '子代理甲', status: 'blocked', pendingAskCount: 1, updatedAt: 800 }),
        conv({ id: 52, parentConversationId: 5, title: '子代理乙', status: 'blocked', pendingAskCount: 1, updatedAt: 950 }),
        conv({ id: 53, parentConversationId: 5, title: '失败子代理', status: 'error', updatedAt: 700 }),
      ],
      [5, 51, 52, 53],
    ),
    { title: WAITING_TITLE, body: 'Pending input/approvals: #5 大规模重构 · Has failures', primaryConversationId: 52 },
  )
  assert.equal(blocked(1, [2], [conv({ id: 1, title: '正常根会话', status: 'done' })]), null)
})

const GRANTED = {
  authenticated: true,
  preferenceEnabled: true,
  permission: 'granted' as const,
  connected: true,
  pageActive: false,
}

test('shouldDeliverQuietNotification gate matrix & pageActive gating', () => {
  assert.equal(shouldDeliverQuietNotification(GRANTED), true)
  for (const override of [
    { authenticated: false },
    { preferenceEnabled: false },
    { permission: 'denied' as const },
    { permission: 'default' as const },
    { permission: 'unsupported' as const },
    { connected: false },
    { pageActive: true },
  ]) {
    assert.equal(shouldDeliverQuietNotification({ ...GRANTED, ...override }), false)
  }
})

const TERMINAL_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:terminal',
  spec: {
    id: 'workspace',
    label: { en: 'Terminals', 'zh-CN': '终端' },
    workspaceTabs: {
      keyParams: ['id'],
      requiredKeyParams: ['id'],
      itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
    },
  },
}

test('collectScreenItemStatusDocs & resolveScreenItemActivitySnapshot project declarative screen items without plugin-id branching', () => {
  assert.deepEqual(collectScreenItemStatusDocs([TERMINAL_SCREEN]), [{ pluginId: 'builtin:terminal', doc: 'summary' }])

  const unloaded = resolveScreenItemActivitySnapshot({ screens: [TERMINAL_SCREEN], pluginDocs: {} })
  assert.ok(unloaded.declaredDocKeys.has('builtin:terminal/summary') && !unloaded.loadedDocKeys.has('builtin:terminal/summary') && unloaded.items.size === 0)

  const loaded = resolveScreenItemActivitySnapshot({
    screens: [TERMINAL_SCREEN],
    pluginDocs: {
      'builtin:terminal/summary': {
        terminals: [
          { id: 'term-1', title: 'claude-main', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
          { id: 'term-2', statusTone: 'done' },
        ],
      },
    },
  })
  assert.equal(loaded.loadedDocKeys.has('builtin:terminal/summary'), true)
  const item1 = loaded.items.get('builtin:terminal/workspace:term-1')!
  assert.ok(item1.itemTitle === 'claude-main' && item1.statusTone === 'blocked')

  const blockedDraft = composeScreenItemNotification({ item: item1, tone: 'blocked', locale: 'zh-CN', t: createWebTranslator('zh-CN') })
  assert.ok(blockedDraft.title === '终端 等待你的处理' && blockedDraft.body === 'claude-main · 待确认')
  assert.equal(blockedDraft.tag, 'helmx-screen-builtin:terminal-workspace-term-1')
  assert.deepEqual(blockedDraft.target, { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 'term-1' } })
  assert.equal(blockedDraft.url, '/#/views/builtin:terminal/workspace?sp.id=term-1')
  assert.deepEqual(parseLocationHash(blockedDraft.url.slice(1)).primaryTarget, blockedDraft.target)

  const doneDraft = composeScreenItemNotification({ item: loaded.items.get('builtin:terminal/workspace:term-2')!, tone: 'done', locale: 'en', t: enT })
  assert.ok(doneDraft.title === 'Terminals completed' && doneDraft.body === 'term-2')
})

test('quiet success suppresses only its own completion, including a quiet child or retained unread flag', () => {
  const root = conv({ id: 1, status: 'done', unread: true, quietCompletion: true })
  assert.equal(complete(1, [1], [conv({ id: 1, status: 'done', unread: true, quiet: true })]), null)
  assert.equal(complete(1, [1], [conv({ id: 1, status: 'idle', quietCompletion: true })]), null)
  const child = { ...conv({ id: 2, parentConversationId: 1 }), quiet: true as const }
  assert.equal(complete(1, [1], [root]), null)
  assert.equal(complete(1, [2], [conv({ id: 1 }), child]), null)
  assert.equal(complete(1, [1, 2], [root, child]), null)
  const publicChild = conv({ id: 2, parentConversationId: 1, status: 'done' })
  assert.equal(complete(1, [1, 2], [root, publicChild])?.title, COMPLETED_TITLE)
  assert.equal(complete(1, [1, 2], [root, { ...child, status: 'error' }])?.title, ENDED_TITLE)
  assert.equal(blocked(1, [2], [root, { ...child, status: 'blocked' }])?.title, WAITING_TITLE)
})
