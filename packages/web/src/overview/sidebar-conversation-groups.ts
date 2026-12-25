import type { ConversationGroup } from '../lib/conversation-directory.js'
import type { ResolvedTarget } from '../lib/types.js'
import type { AttentionTreeAggregate, GlobalAttentionIndicator } from '../shell/attention-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { conversationGroupMatchesQuery, conversationScopeKey, summarizeConversationGroupAttention, type ConversationDirectory } from './conversation-groups.js'
import type { OverviewCard } from './overview-model.js'

const GROUP_LIMIT = 5
const ROOT_LIMIT = 5

export interface SidebarConversationGroup {
  key: string
  group: ConversationGroup
  mainConversationId?: number
  pinned: boolean
  current: boolean
  attention?: GlobalAttentionIndicator
  cards: OverviewCard[]
  total: number
}

export interface SidebarDirectory {
  directory: ConversationDirectory
  rows: SidebarConversationGroup[]
}

function currentGroup(directory: ConversationDirectory, target: ResolvedTarget) {
  if (target.kind === 'agent' && target.draftScope?.pluginId === directory.pluginId) return target.draftScope.id
  if (target.kind === 'screen' && target.pluginId === directory.target.pluginId && target.screenId === directory.target.screenId) {
    return target.params?.[directory.groupParam]
  }
}

function preview(members: OverviewCard[], mainId: number | undefined, focused: OverviewCard | undefined, updated: Map<OverviewCard, number>) {
  const main = (card: OverviewCard) => card.root.id === mainId
  members.sort((a, b) => Number(main(b)) - Number(main(a)) || updated.get(b)! - updated.get(a)! || b.root.id - a.root.id)
  // Reserve slots without moving the current conversation or pending approvals ahead of more recent work.
  const keep = new Set(members.filter(card => main(card) || card === focused || card.bucket === 'needs_attention'))
  for (const card of members) {
    if (keep.size >= ROOT_LIMIT) break
    keep.add(card)
  }
  return members.filter(card => keep.has(card))
}

export function buildSidebarDirectories(input: {
  directories: readonly ConversationDirectory[]
  cards: readonly OverviewCard[]
  trees: readonly AttentionTreeAggregate[]
  background: ConversationBackgroundIndex
  viewedConversationIds: ReadonlySet<number>
  target: ResolvedTarget
  pinned: readonly string[]
  query: string
}) {
  const { directories, cards, trees, background, viewedConversationIds, target, pinned, query } = input
  if (!directories.length) return { sections: [], ordinary: cards, focusedKey: undefined }
  const needle = query.trim().toLowerCase()
  const focusedRoot = target.kind === 'conversation' ? cards.find(c => c.memberIds.includes(target.conversationId)) : undefined
  const claimed = new Set<OverviewCard>()
  let focusedKey: string | undefined
  const sections = directories.map((directory): SidebarDirectory => {
    if (!directory.groups.size) return { directory, rows: [] }
    const current = currentGroup(directory, target)
    const attention = summarizeConversationGroupAttention(directory, trees, background, viewedConversationIds)
    const byGroup = new Map<string, OverviewCard[]>()
    const updated = new Map<OverviewCard, number>()
    for (const card of cards) {
      const group = directory.byConversation.get(card.root.id)
      if (!group || group.archived || card.automated || claimed.has(card)) continue
      const members = byGroup.get(group.id) ?? []
      members.push(card)
      byGroup.set(group.id, members)
      updated.set(card, card.descendants.reduce((time, d) => Math.max(time, d.conv.updatedAt), card.root.updatedAt))
      if (card === focusedRoot) focusedKey = conversationScopeKey(directory, group.id)
    }
    const rows = []
    for (const group of directory.groups.values()) {
      if (!conversationGroupMatchesQuery(group, needle)) continue
      const key = conversationScopeKey(directory, group.id)
      const members = byGroup.get(group.id) ?? []
      const recent = members.reduce((time, card) => Math.max(time, updated.get(card)!), 0)
      rows.push({ key, group, current: current === group.id, pinned: pinned.includes(key), attention: attention.get(group.id), members, recent })
    }
    rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.recent - a.recent)
    const visible = rows.filter((row, i) => needle || i < GROUP_LIMIT || row.pinned || row.current || row.key === focusedKey || row.attention?.needsAttentionCount)
    const previews = visible.map(({ members, group, key, pinned, current, attention }) => {
      // Claim entire trees even when collapsed or truncated, including across overlapping directories.
      for (const member of members) claimed.add(member)
      const mainConversationId = members.find(card => card.root.id === group.mainConversationId && card.root.parentConversationId === undefined)?.root.id
      const cards = needle ? [] : preview(members, mainConversationId, focusedRoot, updated)
      return { key, group, pinned, current, attention, cards, mainConversationId, total: members.length }
    })
    return { directory, rows: previews }
  })
  return { sections, focusedKey, ordinary: claimed.size ? cards.filter(card => !claimed.has(card)) : cards }
}
