import type { ConversationGroup } from '../lib/conversation-directory.js'
import type { ResolvedTarget } from '../lib/types.js'
import { summarizeAttentionTrees, type AttentionTreeAggregate } from '../shell/attention-model.js'
import { directoryAttentionIndex } from '../shell/directory-attention-index.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { conversationGroupMatchesQuery, conversationScopeKey, isIndependent, resolveConversationScope, type ConversationDirectory, type ConversationScope } from './conversation-groups.js'

export type SidebarScope = ConversationScope & { group: ConversationGroup }

export function sidebarOverviewTarget(scopeKey: string, query = '', profile = ''): ResolvedTarget {
  const params = { ...(scopeKey !== 'all' && { scope: scopeKey, fixed: '1' }), ...(query && { q: query }), ...(profile && { profile }) }
  return Object.keys(params).length ? { kind: 'overview', params } : { kind: 'overview' }
}

export function sidebarScope(directories: readonly ConversationDirectory[], key: string): SidebarScope | undefined {
  const scope = resolveConversationScope(directories, key)
  if (scope?.group) return { directory: scope.directory, group: scope.group }
}

export function sidebarDestination(directories: readonly ConversationDirectory[], target: ResolvedTarget, rootId?: number) {
  if (target.kind === 'conversation') {
    for (const directory of directories) {
      const group = rootId && directory.byConversation.get(rootId)
      if (group) return conversationScopeKey(directory, group.id)
    }
    return 'independent'
  }
  if (target.kind === 'assistant') return 'independent'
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

export function sidebarAttention(directories: readonly ConversationDirectory[], trees: readonly AttentionTreeAggregate[], background: ConversationBackgroundIndex, viewed: ReadonlySet<number>) {
  if (!directories.length) return
  const independent: AttentionTreeAggregate[] = []
  const grouped: AttentionTreeAggregate[] = []
  for (const tree of trees) (isIndependent(directories, tree.root.id) ? independent : grouped).push(tree)
  return { independent: summarizeAttentionTrees(independent, background, viewed), grouped: summarizeAttentionTrees(grouped, background, viewed) }
}

export function sidebarDirectoryRows(directory: ConversationDirectory, trees: readonly AttentionTreeAggregate[], background: ConversationBackgroundIndex,
  viewed: ReadonlySet<number>, pinned: readonly string[], query: string) {
  const { attention, recent } = directoryAttentionIndex(directory, trees, background, viewed)
  const pins = new Set(pinned)
  const needle = query.trim().toLowerCase()
  const rows = []
  for (const group of directory.groups.values()) {
    if (!conversationGroupMatchesQuery(group, needle)) continue
    const key = conversationScopeKey(directory, group.id)
    rows.push({ key, group, pinned: pins.has(key), attention: attention.get(group.id), recent: recent.get(group.id) ?? 0 })
  }
  return rows.sort((a, b) => b.recent - a.recent)
}
