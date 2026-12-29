import { isConversationArchived, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { querySummaries, QueryRow } from '../lib/store/conversation-query.js'
import { SIDEBAR_RECENT_LIMIT, cardFromTree, compareOverviewCards, projectQueryCard, projectViewedOverviewCards, type OverviewCard } from '../overview/overview-model.js'
import { resolveViewedAttentionBucket, type AttentionTreeAggregate } from './attention-model.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'

export function buildSidebarLiveCards(input: {
  trees: readonly AttentionTreeAggregate[]
  background: ConversationBackgroundIndex
  profileLabels: ReadonlyMap<string, string>
  hiddenProfileIds: ReadonlySet<string>
  viewed: ReadonlySet<number>
  heldUnreadIds: ReadonlySet<number>
  retainedIds: ReadonlySet<number>
  queryIds: ReadonlySet<number>
  includeRoot?: (root: ConversationSummary) => boolean
  t: WebMessageTranslator
}) {
  const { trees, background, profileLabels, hiddenProfileIds, viewed, heldUnreadIds, retainedIds, queryIds, includeRoot, t } = input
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
    // Hold only the row position for the second click. Never invent an actionable unread result.
    if (!tree.bucket && root.status === 'done' && heldUnreadIds.has(root.id)) tree = { ...tree, bucket: 'unread_done' }
    const bucket = resolveViewedAttentionBucket(tree, viewed) ?? 'idle'
    if (retained || queryIds.has(root.id) || root.pinned || bucket !== 'idle') {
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

export interface SidebarSearchResult { latest: ReturnType<typeof querySummaries>; rows: readonly QueryRow[]; total: number; stale?: boolean }

export function mergeSidebarSearchCards(input: {
  liveCards: readonly OverviewCard[]
  retained?: ReadonlyMap<number, ConversationSummary>
  result: SidebarSearchResult
  background: ConversationBackgroundIndex
  includeRoot?: (root: ConversationSummary) => boolean
  t: WebMessageTranslator
}): OverviewCard[] {
  const { liveCards, retained, result, includeRoot, background, t } = input
  const byRoot = new Map(liveCards.map(card => [card.root.id, card]))
  const cards = new Map<number, OverviewCard>()
  const read = (wire: ConversationSummary, seq: number) => result.latest(wire, seq, retained)
  for (const { row, seq } of result.rows) {
    const root = read(row.root, seq)
    if (root.parentConversationId !== undefined || root.ownedBy === 'helmx' || isConversationArchived(root) ||
        (includeRoot && !includeRoot(root))) {
      cards.delete(root.id)
      continue
    }
    const local = byRoot.get(root.id)
    // The page can be ahead of SSE even when the child count is unchanged. Only a
    // superseded page may yield its classification to a newer local projection.
    if (local?.root === root && local.tree.descendantCount >= row.descendantCount &&
        (result.stale || local.bucket === row.bucket && local.hasWaiting === row.hasWaiting && local.hasError === row.hasError &&
          local.activeDescendantCount === row.activeDescendantCount && local.activeSource?.id === row.activeSourceId) &&
        [row.representative, row.activeSource].every(wire => !wire || read(wire, seq) === retained?.get(wire.id))) {
      cards.set(root.id, local)
      continue
    }
    const card = projectQueryCard(row, seq, read, local?.tree.members ?? [], background, t, local?.profileLabel)
    cards.set(root.id, card)
  }
  return [...cards.values()].sort(compareOverviewCards)
}
