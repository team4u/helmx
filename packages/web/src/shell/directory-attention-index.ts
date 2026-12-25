import type { ConversationDirectory } from '../overview/conversation-groups.js'
import { summarizeAttentionTrees, type AttentionTreeAggregate, type GlobalAttentionIndicator } from './attention-model.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'

type Trees = readonly AttentionTreeAggregate[]
interface DirectoryStats {
  attention: ReadonlyMap<string, GlobalAttentionIndicator>
  recent: ReadonlyMap<string, number>
}
interface DirectoryIndex {
  groups: Map<string, AttentionTreeAggregate[]>
  recent: Map<string, number>
  last?: { viewed: Set<number>; background: ConversationBackgroundIndex; stats: DirectoryStats }
}

// Directory documents and tree arrays are immutable store projections. Search,
// pins and panel navigation need neither a new partition nor a recency scan.
const indexes = new WeakMap<Trees, WeakMap<ConversationDirectory['byConversation'], DirectoryIndex>>()
export function directoryAttentionIndex(
  directory: Pick<ConversationDirectory, 'byConversation'>, trees: Trees, background: ConversationBackgroundIndex, viewed: ReadonlySet<number>,
): DirectoryStats {
  let directories = indexes.get(trees)
  if (!directories) indexes.set(trees, directories = new WeakMap())
  let index = directories.get(directory.byConversation)
  if (!index) {
    const groups = new Map<string, AttentionTreeAggregate[]>()
    const recent = new Map<string, number>()
    for (const tree of trees) {
      const key = directory.byConversation.get(tree.root.id)?.id ?? ''
      let group = groups.get(key)
      if (!group) groups.set(key, group = [])
      if (tree.bucket !== null) group.push(tree)
      if (!key || tree.root.ownedBy === 'helmx') continue
      let time = recent.get(key) ?? 0
      for (const member of tree.members) time = Math.max(time, member.updatedAt)
      recent.set(key, time)
    }
    directories.set(directory.byConversation, index = { groups, recent })
  }
  const last = index.last
  if (last && last.background === background && last.viewed.size === viewed.size && [...viewed].every(id => last.viewed.has(id))) return last.stats
  const attention = new Map<string, GlobalAttentionIndicator>()
  for (const [id, group] of index.groups) attention.set(id, summarizeAttentionTrees(group, background, viewed))
  const stats = { attention, recent: index.recent }
  index.last = { viewed: new Set(viewed), background, stats }
  return stats
}
