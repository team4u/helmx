/**
 * 会话树条目共享展示模型的纯函数测试（零 happy-dom / React 依赖，归入 pure 池）：
 * 总览卡片与侧栏工作集树项共用的身份回退、远端节点、时间锚、单灯位裁决、
 * 批量勾选口径与 ARIA 文案——两处视图只负责布局，语义只在这里定义一次。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  batchModeToggleLabel,
  batchToggleLabel,
  buildConversationDescendantModel,
  buildConversationTreeItemModel,
  buildOverviewCards,
  conversationItemTitle,
  conversationRemoteNodeId,
  type OverviewCard,
  type OverviewDescendant,
} from '../src/overview/overview-model.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const NONE: ReadonlySet<number> = new Set()

function conv(partial: Partial<ConversationSummary> & { id: number }): ConversationSummary {
  return {
    title: `会话 ${partial.id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'zhipu/glm-4.6',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  }
}

function buildCard(conversations: ConversationSummary[], rootId: number): OverviewCard {
  const cards = buildOverviewCards({ conversations, background: new Map(), profiles: [], plugins: [], t: enT })
  const card = cards.find((candidate) => candidate.root.id === rootId)
  assert.ok(card !== undefined, `root #${rootId} builds a card`)
  return card
}

function descendantOf(card: OverviewCard, conversationId: number): OverviewDescendant {
  const descendant = card.descendants.find((candidate) => candidate.conv.id === conversationId)
  assert.ok(descendant !== undefined, `descendant #${conversationId} exists on the card`)
  return descendant
}

test('conversationItemTitle / conversationRemoteNodeId: untitled conversations fall back to the localized #id copy and only remote nodes surface', { timeout: 60_000 }, () => {
  assert.equal(conversationItemTitle({ id: 7, title: '' }, enT), 'Conversation #7')
  assert.equal(conversationItemTitle({ id: 7, title: '' }, zhT), '会话 #7')
  assert.equal(conversationItemTitle({ id: 7, title: '重构计划' }, enT), '重构计划', 'a real title is never overwritten')
  assert.equal(conversationRemoteNodeId({ nodeId: 'gpu-1' }), 'gpu-1')
  assert.equal(conversationRemoteNodeId({ nodeId: 'local' }), null, 'the local node is the default and never tagged')
  assert.equal(conversationRemoteNodeId({}), null)
})

test('batchToggleLabel / batchModeToggleLabel: batch ARIA copy rides the message catalog in both locales', { timeout: 60_000 }, () => {
  assert.equal(batchToggleLabel('Conversation #3', enT), 'Conversation #3 · Toggle selection for this conversation tree')
  assert.equal(batchToggleLabel('会话 #3', zhT), '会话 #3 · 切换选择此会话树')
  assert.equal(batchModeToggleLabel(false, enT), 'Manage conversations in bulk')
  assert.equal(batchModeToggleLabel(true, enT), 'Exit bulk management')
  assert.equal(batchModeToggleLabel(true, zhT), '退出批量管理')
})

test('buildConversationTreeItemModel: identity, representative error, remote node, timing anchors and selection verdict derive once for both views', { timeout: 60_000 }, () => {
  const waitingCard = buildCard(
    [
      conv({ id: 1, title: '', nodeId: 'remote-1', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 1, pendingAskSince: 5000, createdAt: 9100 }),
      conv({
        id: 12,
        parentConversationId: 1,
        status: 'error',
        lastError: '  disk full  ',
        pendingAskCount: 1,
        pendingAskSince: 4000,
        createdAt: 9200,
      }),
    ],
    1,
  )
  const waiting = buildConversationTreeItemModel(waitingCard, NONE, enT)
  assert.equal(waiting.titleText, 'Conversation #1', 'the untitled root uses the shared fallback as its accessible name')
  assert.equal(waiting.remoteNodeId, 'remote-1')
  assert.equal(waiting.errorText, 'disk full', 'the representative error text is trimmed for the attention line and tooltip')
  assert.equal(waiting.waitingSince, 4000, 'the earliest pendingAskSince in the tree anchors the waiting stopwatch')
  assert.equal(waiting.runningSince, undefined)
  assert.equal(waiting.selectable, true, 'a human root is bulk-selectable')
  assert.equal(waiting.status.hasLight, false, 'an idle root without background work keeps the head light off (chips carry their own lights)')
  assert.deepEqual(waiting.status.background, { active: false, summary: '' })

  const runningCard = buildCard(
    [
      conv({ id: 2, title: '在跑的调研', status: 'working', runStartedAt: 7000, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 21, parentConversationId: 2, status: 'working', runStartedAt: 6500, createdAt: 9100 }),
    ],
    2,
  )
  const running = buildConversationTreeItemModel(runningCard, NONE, zhT)
  assert.equal(running.titleText, '在跑的调研')
  assert.equal(running.remoteNodeId, null)
  assert.equal(running.errorText, undefined)
  assert.equal(running.runningSince, 7000, 'a working root anchors on its own runStartedAt')
  assert.equal(running.waitingSince, undefined)
  assert.equal(running.status.hasLight, true, 'a working root lights the trailing status slot')
  assert.equal(running.status.showDone, false)

  const descendantRunCard = buildCard(
    [
      conv({ id: 3, title: '子代理在跑', nodeId: 'local', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 31, parentConversationId: 3, status: 'working', runStartedAt: 6500, createdAt: 9100 }),
    ],
    3,
  )
  const descendantRun = buildConversationTreeItemModel(descendantRunCard, NONE, enT)
  assert.equal(descendantRun.remoteNodeId, null, "'local' is normalized to no node tag")
  assert.equal(descendantRun.runningSince, 6500, 'an idle root with a working descendant anchors on the earliest descendant runStartedAt')
  assert.equal(descendantRun.status.hasLight, false, 'the idle root itself stays dark; the descendant chip carries the light')
})

test('buildConversationTreeItemModel: bulk selection follows the bulk-selectable verdict and the status light honours viewed unread roots', { timeout: 60_000 }, () => {
  const card = buildCard(
    [
      conv({ id: 4, title: '未读完成', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 5, title: '在途托管', ownedBy: 'helmx', status: 'working', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 6, title: '空闲托管', ownedBy: 'helmx', createdAt: 7000, updatedAt: 7000 }),
    ],
    4,
  )
  const unseen = buildConversationTreeItemModel(card, NONE, enT)
  assert.equal(unseen.status.showDone, true)
  assert.equal(unseen.status.hasLight, true, 'an unread completed root keeps its done light')
  const seen = buildConversationTreeItemModel(card, new Set([4]), enT)
  assert.equal(seen.status.showDone, false)
  assert.equal(seen.status.hasLight, false, 'viewing the conversation immediately drops the done light (and the head meta becomes actions-only)')

  const inFlightManaged = buildConversationTreeItemModel(buildCard(
    [
      conv({ id: 5, title: '在途托管', ownedBy: 'helmx', status: 'working', createdAt: 8000, updatedAt: 8000 }),
    ],
    5,
  ), NONE, enT)
  assert.equal(inFlightManaged.selectable, false, 'an in-flight automated root is excluded from bulk selection')
  const settledManaged = buildConversationTreeItemModel(buildCard(
    [
      conv({ id: 6, title: '空闲托管', ownedBy: 'helmx', createdAt: 7000, updatedAt: 7000 }),
    ],
    6,
  ), NONE, enT)
  assert.equal(settledManaged.selectable, true, 'a settled automated root re-enters bulk selection (deletable)')
})

test('buildConversationDescendantModel: title fallback, stopwatch anchor kinds, subtree aggregate light and background ring match the chip / sub-row contract', { timeout: 60_000 }, () => {
  const card = buildCard(
    [
      conv({ id: 1, title: '父任务', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 1, title: '', status: 'blocked', pendingAskCount: 1, pendingAskSince: 5000, createdAt: 9100 }),
      conv({ id: 12, parentConversationId: 1, title: '运行中子任务', status: 'working', runStartedAt: 6000, createdAt: 9200 }),
      conv({ id: 13, parentConversationId: 1, title: '安静父级', createdAt: 9300 }),
      conv({ id: 131, parentConversationId: 13, status: 'error', lastError: 'boom', createdAt: 9400 }),
      conv({ id: 14, parentConversationId: 1, title: '未读完成', status: 'done', unread: true, createdAt: 9500 }),
    ],
    1,
  )

  const waiting = buildConversationDescendantModel(descendantOf(card, 11), NONE, enT)
  assert.equal(waiting.titleText, 'Conversation #11')
  assert.deepEqual(waiting.anchor, { kind: 'waiting', since: 5000 }, 'a blocked descendant with a pending ask anchors the waiting stopwatch')
  assert.equal(waiting.status.hasLight, true)
  assert.equal(waiting.status.background, undefined, 'no background activity means no hollow-ring input')

  const running = buildConversationDescendantModel(descendantOf(card, 12), NONE, enT)
  assert.equal(running.titleText, '运行中子任务')
  assert.deepEqual(running.anchor, { kind: 'running', since: 6000 })

  const quietParent = buildConversationDescendantModel(descendantOf(card, 13), NONE, enT)
  assert.equal(quietParent.anchor, undefined, 'a quiet descendant never fabricates a stopwatch anchor')
  assert.deepEqual(quietParent.status.aggregate, { activeCount: 0, errorCount: 1, waitingCount: 0 })
  assert.equal(quietParent.status.hasLight, true, 'an idle descendant whose subtree holds an error still lights the aggregate error slot')

  const unread = buildConversationDescendantModel(descendantOf(card, 14), NONE, enT)
  assert.equal(unread.status.hasLight, true)
  assert.equal(buildConversationDescendantModel(descendantOf(card, 14), new Set([14]), enT).status.hasLight, false, 'viewed descendants drop their done light')

  const backgroundDescendant: OverviewDescendant = {
    conv: conv({ id: 15, parentConversationId: 1, title: '后台子代理' }),
    backgroundActive: true,
  }
  const background = buildConversationDescendantModel(backgroundDescendant, NONE, enT)
  assert.deepEqual(background.status.background, { active: true, summary: '' })
  assert.equal(background.status.hasLight, true, 'an idle descendant with background work in flight renders the hollow ring')
  assert.equal(background.anchor, undefined, 'background activity alone is not a stopwatch anchor')
})
