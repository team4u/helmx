import { isConversationArchived, type ConversationSummary, type ConversationTreeRow } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { cardFromTree, compareOverviewCards, conversationCardState, type OverviewCard } from '../overview/overview-model.js'
import { projectAttentionTree, type AttentionTreeAggregate, type CardScope } from './attention-model.js'
import { aggregateAttentionTree } from './attention-tree-index.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'

export interface SidebarSearchRow { row: ConversationTreeRow; seq: number }
export interface SidebarSearchResult { seq: number; rows: readonly SidebarSearchRow[]; total: number }

export function mergeSidebarSearchCards(input: CardScope & {
  liveCards: readonly OverviewCard[]
  liveById: ReadonlyMap<number, ConversationSummary>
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
