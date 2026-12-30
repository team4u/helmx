import { compareConversationRecency, isConversationArchived, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { querySummaries, QueryRow } from '../lib/store/conversation-query.js'
import { SIDEBAR_RECENT_LIMIT, cardFromTree, compareSidebarCards, projectQueryCard, projectViewedOverviewCards, type OverviewCard } from '../overview/overview-model.js'
import { composeHonestTreeSummary, resolveViewedAttentionBucket, type AttentionTreeAggregate } from './attention-model.js'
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
      const index = recent.findIndex(other => compareConversationRecency(root, other.root) < 0)
      if (index !== -1) recent.splice(index, 0, tree)
      else if (recent.length < SIDEBAR_RECENT_LIMIT) recent.push(tree)
      if (recent.length > SIDEBAR_RECENT_LIMIT) recent.pop()
    }
  }
  for (const tree of recent) emit(tree)
  return projectViewedOverviewCards(cards.sort(compareSidebarCards), viewed, compareSidebarCards)
}

export interface SidebarSearchResult { bootId: string; latest: ReturnType<typeof querySummaries>; rows: readonly QueryRow[]; total: number; stale?: boolean }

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
  for (const { row, seq, stale } of result.rows) {
    const root = read(row.root, seq)
    if (root.parentConversationId !== undefined || root.ownedBy === 'helmx' || isConversationArchived(root) ||
        (includeRoot && !includeRoot(root))) {
      cards.delete(root.id)
      continue
    }
    const local = byRoot.get(root.id)
    const validating = stale || result.stale
    // The page can be ahead of SSE even when the child count is unchanged.
    if (local?.root === root) {
      const complete = local.tree.descendantCount >= row.descendantCount
      const same = local.bucket === row.bucket && local.hasWaiting === row.hasWaiting && local.hasError === row.hasError &&
        local.activeDescendantCount === row.activeDescendantCount && local.activeSource?.id === row.activeSourceId
      const current = [row.representative, row.activeSource].every(wire => !wire || read(wire, seq) === retained?.get(wire.id))
      if (complete && current && (same || validating)) {
        cards.set(root.id, local)
        continue
      }
    }
    const card = projectQueryCard(row, { bootId: result.bootId, seq }, read, local?.tree.members ?? [], background, t, local?.profileLabel)
    // Missing siblings may still own a failure or request. Only add positive live evidence.
    if (validating && local?.root === root && (local.bucket === 'needs_attention' || local.bucket === 'running')) {
      const hasError = card.hasError || local.hasError
      const hasWaiting = card.hasWaiting || local.hasWaiting
      const combined: OverviewCard = {
        ...card, hasError, hasWaiting, bucket: hasError || hasWaiting ? 'needs_attention' : 'running',
        representative: local.hasError ? local.representative : card.representative,
        targetConversationId: local.hasWaiting ? local.targetConversationId : card.targetConversationId,
        activeSource: local.activeSource ?? card.activeSource,
        activeSourceCursor: local.activeSource ? local.activeSourceCursor : card.activeSourceCursor,
        activeDescendantCount: Math.max(card.activeDescendantCount, local.activeDescendantCount),
        backgroundActive: local.backgroundActive || card.backgroundActive,
        backgroundSummary: local.backgroundSummary || card.backgroundSummary,
      }
      cards.set(root.id, { ...combined, summaryText: composeHonestTreeSummary({ ...combined, t }) })
    } else cards.set(root.id, card)
  }
  return [...cards.values()].sort(compareSidebarCards)
}
