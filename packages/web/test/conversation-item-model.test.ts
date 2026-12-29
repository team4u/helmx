import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { collectAttentionTrees, summarizeAttentionTrees } from '../src/shell/attention-model.js'
import { archiveQueryResponse, conv } from './helpers/overview-harness.js'
import {
  batchModeToggleLabel,
  batchToggleLabel,
  buildConversationDescendantModel,
  buildConversationTreeItemModel,
  cardFromTree,
  overviewDescendantRows,
  conversationItemTitle,
  conversationRemoteNodeId,
  type OverviewCard,
  type OverviewDescendant,
} from '../src/overview/overview-model.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const NONE: ReadonlySet<number> = new Set()

function buildCard(conversations: ConversationSummary[], rootId: number): OverviewCard {
  const background = new Map()
  const tree = collectAttentionTrees({ conversations, background, profiles: [], plugins: [] }).find(c => c.root.id === rootId)!
  return cardFromTree(tree, background, tree.root.profileId, enT)
}
const descOf = (card: OverviewCard, id: number): OverviewDescendant => overviewDescendantRows(card).all.find(d => d.conv.id === id)!

test('title fallback, remote node tag & batch ARIA labels', () => {
  assert.deepEqual([conversationItemTitle({ id: 7, title: '' }, enT), conversationItemTitle({ id: 7, title: '' }, zhT), conversationItemTitle({ id: 7, title: '重构计划' }, enT)], ['Conversation #7', '会话 #7', '重构计划'])
  assert.deepEqual([conversationRemoteNodeId({ nodeId: 'gpu-1' }), conversationRemoteNodeId({ nodeId: 'local' }), conversationRemoteNodeId({})], ['gpu-1', null, null])
  assert.equal(batchToggleLabel('Conversation #3', enT), 'Conversation #3 · Toggle selection for this conversation tree')
  assert.equal(batchToggleLabel('会话 #3', zhT), '会话 #3 · 切换选择此会话树')
  assert.deepEqual([batchModeToggleLabel(false, enT), batchModeToggleLabel(true, enT), batchModeToggleLabel(true, zhT)], ['Manage conversations in bulk', 'Exit bulk management', '退出批量管理'])
})

test('buildConversationTreeItemModel: root identity, error, timing anchors, viewed unread & bulk-selectable verdict', () => {
  const waiting = buildConversationTreeItemModel(buildCard([
    conv({ id: 1, title: '', nodeId: 'remote-1', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: 5000, createdAt: 9100 }),
    conv({ id: 12, parentConversationId: 1, status: 'error', lastError: '  disk full  ', pendingAskCount: 1, pendingAskSince: 4000, createdAt: 9200 }),
  ], 1), NONE, enT)
  assert.deepEqual([waiting.titleText, waiting.remoteNodeId, waiting.errorText, waiting.waitingSince, waiting.runningSince, waiting.selectable, waiting.status.hasLight], ['Conversation #1', 'remote-1', 'disk full', 4000, undefined, true, true])
  assert.deepEqual(waiting.status.background, { active: false, summary: '' })

  const running = buildConversationTreeItemModel(buildCard([
    conv({ id: 2, title: '在跑的调研', status: 'working', runStartedAt: 7000, createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 21, parentConversationId: 2, status: 'working', runStartedAt: 6500, createdAt: 9100 }),
  ], 2), NONE, zhT)
  assert.deepEqual([running.titleText, running.remoteNodeId, running.errorText, running.runningSince, running.waitingSince, running.status.hasLight, running.status.showDone], ['在跑的调研', null, undefined, 7000, undefined, true, false])

  const descRun = buildConversationTreeItemModel(buildCard([
    conv({ id: 3, title: '子代理在跑', nodeId: 'local', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 31, parentConversationId: 3, status: 'working', runStartedAt: 6500, createdAt: 9100 }),
  ], 3), NONE, enT)
  assert.deepEqual([descRun.remoteNodeId, descRun.runningSince, descRun.status.hasLight], [null, 6500, true])

  const unreadCard = buildCard([
    conv({ id: 4, title: '未读完成', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 5, title: '在途托管', ownedBy: 'helmx', status: 'working', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 6, title: '空闲托管', ownedBy: 'helmx', createdAt: 7000, updatedAt: 7000 }),
  ], 4)
  assert.deepEqual([buildConversationTreeItemModel(unreadCard, NONE, enT).status.showDone, buildConversationTreeItemModel(unreadCard, NONE, enT).status.hasLight], [true, true])
  assert.deepEqual([buildConversationTreeItemModel(unreadCard, new Set([4]), enT).status.showDone, buildConversationTreeItemModel(unreadCard, new Set([4]), enT).status.hasLight], [false, false])
  assert.equal(buildConversationTreeItemModel(buildCard([conv({ id: 5, ownedBy: 'helmx', status: 'working' })], 5), NONE, enT).selectable, false)
  assert.equal(buildConversationTreeItemModel(buildCard([conv({ id: 6, ownedBy: 'helmx' })], 6), NONE, enT).selectable, true)
})

test('buildConversationDescendantModel: fallback, stopwatch anchors, subtree aggregate & background ring', () => {
  const card = buildCard([
    conv({ id: 1, title: '父任务', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, title: '', status: 'blocked', pendingAskCount: 1, pendingAskSince: 5000, createdAt: 9100 }),
    conv({ id: 12, parentConversationId: 1, title: '运行中子任务', status: 'working', runStartedAt: 6000, createdAt: 9200 }),
    conv({ id: 13, parentConversationId: 1, title: '安静父级', createdAt: 9300 }),
    conv({ id: 131, parentConversationId: 13, status: 'error', lastError: 'boom', createdAt: 9400 }),
    conv({ id: 14, parentConversationId: 1, title: '未读完成', status: 'done', unread: true, createdAt: 9500 }),
  ], 1)

  const w = buildConversationDescendantModel(descOf(card, 11), NONE, enT)
  assert.deepEqual([w.titleText, w.anchor, w.status.hasLight, w.status.background], ['Conversation #11', { kind: 'waiting', since: 5000 }, true, undefined])
  const r = buildConversationDescendantModel(descOf(card, 12), NONE, enT)
  assert.deepEqual([r.titleText, r.anchor], ['运行中子任务', { kind: 'running', since: 6000 }])
  const qp = buildConversationDescendantModel(descOf(card, 13), NONE, enT)
  assert.deepEqual([qp.anchor, qp.status.aggregate, qp.status.hasLight], [undefined, { activeCount: 0, errorCount: 1, waitingCount: 0 }, true])
  assert.deepEqual([buildConversationDescendantModel(descOf(card, 14), NONE, enT).status.hasLight, buildConversationDescendantModel(descOf(card, 14), new Set([14]), enT).status.hasLight], [true, false])

  const bg = buildConversationDescendantModel({ conv: conv({ id: 15, parentConversationId: 1, title: '后台子代理' }), backgroundActive: true }, NONE, enT)
  assert.deepEqual([bg.status.background, bg.status.hasLight, bg.anchor], [{ active: true, summary: '' }, true, undefined])
})

test('a quiet wake does not advertise its progress or hide real background activity and requests', () => {
  const wake = conv({ id: 1, status: 'working', quiet: true, doing: 'Private wake', runStartedAt: 42 })
  const tone = (conversation: ConversationSummary, background = new Map()) => summarizeAttentionTrees(
    collectAttentionTrees({ conversations: [conversation], plugins: [], profiles: [], background }), background,
  ).tone
  const card = buildCard([wake], 1)
  assert.equal(archiveQueryResponse({ q: 'Private wake' }, { conversations: [wake] }).counts.all, 0)
  assert.equal(card.bucket, 'running')
  const row = buildConversationTreeItemModel(card, NONE, enT)
  assert.equal(row.status.hasLight, true)
  assert.equal(row.runningSince, 42)
  assert.equal(tone(wake), 'working')
  assert.equal(tone(wake, new Map([[1, { active: true, summary: 'Upload' }]])), 'working')
  assert.equal(tone({ ...wake, pendingAskCount: 1 }), 'blocked')
  assert.equal(tone({ ...wake, status: 'done', unread: true }), 'done')
})

test('a matching root keeps the child blocker signal while search still targets the matching root', () => {
  const conversations = [conv({ id: 1, title: 'Primary' }), conv({ id: 2, parentConversationId: 1, status: 'blocked' })]
  const match = (rootsOnly: boolean) => archiveQueryResponse({ q: 'Primary', rootsOnly }, { conversations }).page!.rows[0]!
  const overview = match(false), sidebar = match(true)
  assert.deepEqual([overview.representative.id, overview.hasWaiting, overview.waitingConversationId], [1, true, 2])
  assert.equal(overview.targetConversationId, 1)
  assert.deepEqual([sidebar.representative.id, sidebar.hasWaiting, sidebar.waitingConversationId], [2, true, 2])
  assert.equal(buildConversationTreeItemModel(buildCard(conversations, 1), NONE, enT).status.hasLight, true)
})
