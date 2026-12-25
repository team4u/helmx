import type { ConversationGroup } from '../lib/conversation-directory.js'
import type { ResolvedTarget } from '../lib/types.js'
import { summarizeAttentionTrees, type AttentionTreeAggregate } from '../shell/attention-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { conversationGroupMatchesQuery, conversationScopeKey, summarizeConversationGroupAttention, type ConversationDirectory, type ConversationScope } from './conversation-groups.js'

export type SidebarScope = ConversationScope & { group: ConversationGroup }

export function sidebarScope(directories: readonly ConversationDirectory[], key: string): SidebarScope | undefined {
  for (const directory of directories) {
    const prefix = conversationScopeKey(directory)
    if (!key.startsWith(prefix)) continue
    const group = directory.groups.get(key.slice(prefix.length))
    if (group) return { directory, group }
  }
}

export function sidebarDestination(directories: readonly ConversationDirectory[], target: ResolvedTarget, rootId?: number) {
  if (target.kind === 'conversation') {
    for (const directory of directories) {
      const group = rootId && directory.byConversation.get(rootId)
      if (group) return conversationScopeKey(directory, group.id)
    }
    return 'independent'
  }
  if (target.kind === 'agent') {
    const draft = target.draftScope
    if (!draft) return 'independent'
    const directory = directories.find(d => d.pluginId === draft.pluginId && d.groups.has(draft.id))
    if (directory) return conversationScopeKey(directory, draft.id)
  }
  if (target.kind === 'screen') {
    const directory = directories.find(d => d.target.pluginId === target.pluginId && d.target.screenId === target.screenId)
    if (directory) {
      const id = target.params?.[directory.groupParam]
      return id && directory.groups.has(id) ? conversationScopeKey(directory, id) : 'catalog'
    }
  }
  if (target.kind === 'overview' && target.params?.scope) {
    const key = target.params.scope
    return sidebarScope(directories, key) ? key : 'independent'
  }
}

export const isIndependent = (directories: readonly ConversationDirectory[], rootId: number) =>
  !directories.some(directory => directory.byConversation.has(rootId))

export function sidebarAttention(directories: readonly ConversationDirectory[], trees: readonly AttentionTreeAggregate[], background: ConversationBackgroundIndex, viewed: ReadonlySet<number>) {
  if (!directories.length) return
  const independent: AttentionTreeAggregate[] = []
  const grouped: AttentionTreeAggregate[] = []
  for (const tree of trees) (isIndependent(directories, tree.root.id) ? independent : grouped).push(tree)
  return { independent: summarizeAttentionTrees(independent, background, viewed), grouped: summarizeAttentionTrees(grouped, background, viewed) }
}

export function sidebarDirectoryRows(directory: ConversationDirectory, trees: readonly AttentionTreeAggregate[], background: ConversationBackgroundIndex,
  viewed: ReadonlySet<number>, pinned: readonly string[], query: string) {
  const attention = summarizeConversationGroupAttention(directory, trees, background, viewed)
  const recent = new Map<string, number>()
  for (const tree of trees) {
    const group = directory.byConversation.get(tree.root.id)
    if (!group || tree.root.ownedBy === 'helmx') continue
    recent.set(group.id, tree.members.reduce((time, member) => Math.max(time, member.updatedAt), recent.get(group.id) ?? 0))
  }
  const needle = query.trim().toLowerCase()
  const rows = []
  for (const group of directory.groups.values()) {
    if (!conversationGroupMatchesQuery(group, needle)) continue
    const key = conversationScopeKey(directory, group.id)
    rows.push({ key, group, pinned: pinned.includes(key), attention: attention.get(group.id), recent: recent.get(group.id) ?? 0 })
  }
  return rows.sort((a, b) => b.recent - a.recent)
}
