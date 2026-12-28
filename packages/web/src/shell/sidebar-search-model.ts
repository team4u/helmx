import {
  isConversationArchived, isPlainObject, projectConversationTracking, resolveConversationTreeRootId,
  type ConversationSummary, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { compareSummaries } from '../lib/conversation-index.js'
import { cardFromTree, compareOverviewCards, conversationCardState, projectViewedOverviewCards, type OverviewCard } from '../overview/overview-model.js'
import { projectAttentionTree, resolveViewedAttentionBucket, type AttentionTreeAggregate, type CardScope } from './attention-model.js'
import { aggregateAttentionTree } from './attention-tree-index.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'

export const SIDEBAR_RECENT_LIMIT = 8

export function sidebarTrackingIds(docs: readonly unknown[]): Set<number> {
  const { tracking } = projectConversationTracking({ docs, directories: [] })
  const ids = new Set<number>()
  for (const [id, state] of tracking) if (state === 'open') ids.add(id)
  // Work projection checks the target and, when present, its owner against the directory.
  for (const doc of docs) {
    if (!isPlainObject(doc) || !Array.isArray(doc.work)) continue
    for (const work of doc.work) {
      if (!isPlainObject(work) || work.phase === 'completed' || work.phase === 'cancelled') continue
      for (const id of [work.targetConversationId, work.ownerConversationId]) {
        if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ids.add(id)
      }
    }
  }
  return ids
}

export function mergeSidebarTrees(
  liveTrees: readonly AttentionTreeAggregate[], cold: readonly ConversationSummary[],
  lookup: ReadonlyMap<number, ConversationSummary>, background: ConversationBackgroundIndex,
): readonly AttentionTreeAggregate[] {
  if (!cold.length) return liveTrees
  const byRoot = new Map<number, AttentionTreeAggregate>()
  const additions = new Map<number, ConversationSummary[]>()
  const addMembers = (rootId: number, extra: readonly ConversationSummary[]) => {
    const members = additions.get(rootId)
    if (members) for (const member of extra) members.push(member)
    else additions.set(rootId, [...extra])
  }
  for (const summary of cold) addMembers(resolveConversationTreeRootId(lookup, summary.id), [summary])
  for (const tree of liveTrees) {
    const { root } = tree
    const rootId = root.parentConversationId === undefined ? root.id : resolveConversationTreeRootId(lookup, root.id)
    if (rootId === root.id) byRoot.set(rootId, tree)
    else addMembers(rootId, tree.members)
  }
  for (const [id, members] of additions) {
    const live = byRoot.get(id)
    const root = live?.root ?? lookup.get(id)!
    const combined = live ? [...live.members, ...members] : members
    byRoot.set(id, aggregateAttentionTree(root, combined.sort(compareSummaries), background))
  }
  return [...byRoot.values()]
}

export function buildSidebarLiveCards(input: CardScope & {
  trees: readonly AttentionTreeAggregate[]
  background: ConversationBackgroundIndex
  profileLabels: ReadonlyMap<string, string>
  hiddenProfileIds: ReadonlySet<string>
  tracking: ReadonlyMap<number, 'open' | 'resolved'>
  viewed: ReadonlySet<number>
  heldUnreadIds: ReadonlySet<number>
  retainedIds: ReadonlySet<number>
  queryIds: ReadonlySet<number>
  includeRoot?: (root: ConversationSummary) => boolean
  t: WebMessageTranslator
}) {
  const { trees, background, profileLabels, hiddenProfileIds, tracking, viewed, heldUnreadIds, retainedIds, queryIds, includeRoot, t } = input
  const cards: OverviewCard[] = []
  const recent: AttentionTreeAggregate[] = []
  const emit = (tree: AttentionTreeAggregate) => {
    cards.push(cardFromTree(tree, background, profileLabels.get(tree.root.profileId) ?? tree.root.profileId, t))
  }
  for (let tree of trees) {
    const { root } = tree
    if (root.parentConversationId !== undefined || root.ownedBy === 'helmx' || isConversationArchived(root) || hiddenProfileIds.has(root.profileId)) continue
    const retained = tree.members.some(member => retainedIds.has(member.id))
    const inScope = !includeRoot || includeRoot(root)
    if (!inScope && !retained) continue
    if (!root.unread && heldUnreadIds.has(root.id)) {
      const heldRoot = { ...root, unread: true }
      tree = aggregateAttentionTree(heldRoot, tree.members.map(member => member === root ? heldRoot : member), background)
    }
    tree = projectAttentionTree(tree, input)
    if (retained || queryIds.has(root.id) || root.pinned || tracking.get(root.id) === 'open' || resolveViewedAttentionBucket(tree, viewed)) {
      emit(tree)
    } else {
      const index = recent.findIndex(other => compareSidebarRecency(root, other.root) < 0)
      if (index !== -1) recent.splice(index, 0, tree)
      else if (recent.length < SIDEBAR_RECENT_LIMIT) recent.push(tree)
      if (recent.length > SIDEBAR_RECENT_LIMIT) recent.pop()
    }
  }
  for (const tree of recent) emit(tree)
  return projectViewedOverviewCards(cards.sort(compareOverviewCards), viewed)
}

function compareSidebarRecency(a: ConversationSummary, b: ConversationSummary) {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id - a.id
}

export interface SidebarSearchRow { row: ConversationTreeRow; seq: number }
export interface SidebarSearchResult { seq: number; rows: readonly SidebarSearchRow[]; total: number }

export function mergeSidebarSearchCards(input: CardScope & {
  liveCards: readonly OverviewCard[]
  liveById: Pick<ReadonlyMap<number, ConversationSummary>, 'get'>
  liveSeq: number
  result: SidebarSearchResult
  background: ConversationBackgroundIndex
  includeRoot?: (root: ConversationSummary) => boolean
  t: WebMessageTranslator
}): OverviewCard[] {
  const { liveCards, liveById, liveSeq, result, includeRoot, background, t } = input
  const latest = (wire: ConversationSummary, seq: number) => {
    const live = liveById.get(wire.id)
    return live && (live.stateChangeSeq > wire.stateChangeSeq ||
      live.stateChangeSeq === wire.stateChangeSeq && liveSeq >= seq) ? live : wire
  }
  const byRoot = new Map(liveCards.map(card => [card.root.id, card]))
  const cards = new Map<number, OverviewCard>()
  for (const { row, seq } of result.rows) {
    const root = latest(row.root, seq)
    if (root.parentConversationId !== undefined || root.ownedBy === 'helmx' || isConversationArchived(root) ||
        (includeRoot && !includeRoot(root))) {
      cards.delete(root.id)
      continue
    }
    const local = byRoot.get(root.id)
    if (local?.root === root && local.tree.descendantCount >= row.descendantCount) {
      cards.set(root.id, local)
      continue
    }
    // A query row has tree facts and a representative, even when the rest of its members are cold.
    const representative = row.representative.id === root.id ? root : latest(row.representative, seq)
    const members = local?.tree.members.map(member => member.id === root.id ? root : member) ?? [root]
    if (!members.some(member => member.id === representative.id)) members.push(representative)
    const native = aggregateAttentionTree(root, members, background)
    const hasError = native.hasError || row.hasError
    const hasWaiting = native.hasWaiting || row.hasWaiting
    const compacting = row.compacting && (root === row.root || native.backgroundActive)
    const running = native.hasMachineActive || row.bucket === 'running'
    const tree: AttentionTreeAggregate = {
      ...native, representative, hasError, hasWaiting,
      bucket: hasError || hasWaiting || row.trackedAttention ? 'needs_attention' : running ? 'running' : native.bucket,
      trackedAttention: row.trackedAttention, trackedFailure: row.trackedFailure,
      targetConversationId: row.targetConversationId,
      backgroundActive: native.backgroundActive || row.backgroundActive === true,
      backgroundSummary: native.backgroundSummary || (compacting ? t('shell.background.compacting') : ''),
      activeDescendantCount: Math.max(native.activeDescendantCount, row.activeDescendantCount),
    }
    const card = cardFromTree(tree, background, local?.profileLabel ?? row.profileLabel, t)
    cards.set(root.id, { ...card, ...conversationCardState(projectAttentionTree(tree, input)) })
  }
  return [...cards.values()].sort(compareOverviewCards)
}
