import { unreadResultTarget } from '../overview/overview-actions-model.js'
import { projectAttentionTree } from '../shell/attention-model.js'
import { aggregateAttentionTree } from '../shell/attention-tree-index.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { CONVERSATION_ACTIVITY_BUCKETS, isConversationArchived, type AskSpec, type ConversationSummary } from '@helmx/protocol/browser'
import { projectOf } from '../overview/conversation-groups.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { attentionPriority } from '../overview/tree-attention.js'
import { conversationSubtreeIds, unreadCompletion } from '../shell/conversation-status-model.js'

export type ActivityKind = keyof typeof attentionPriority | 'running' | 'done'
const activityRank = (kind: ActivityKind) => CONVERSATION_ACTIVITY_BUCKETS.indexOf(
  kind === 'done' ? 'unread_done' : kind === 'running' ? 'running' : 'needs_attention',
)
const attentionRank = (kind: ActivityKind) => kind === 'running' || kind === 'done' ? 0 : attentionPriority[kind]
export interface ActivityItem {
  key: string
  kind: ActivityKind
  root: ConversationSummary
  source: ConversationSummary
  project?: string
  ask?: AskSpec
  detail?: string
  at: number
}

type ActivityInput = Pick<ConversationActivity, 'trees' | 'scope' | 'directories' | 'pending' | 'background' | 'viewed' | 'asks'> & { related?: ReadonlySet<number>; completed?: ReadonlyMap<number, number> }

// In the current conversation each descendant owns its own actions, even for a managed child.
export function childActivity(child: ConversationSummary, { background, asks }: Pick<ConversationActivity, 'background' | 'asks'>) {
  const tree = projectAttentionTree(aggregateAttentionTree(child, [child], background), asks)
  return !tree.bucket && unreadCompletion(child) ? { ...tree, bucket: 'unread_done' as const } : tree
}

export function collectChanges({ trees, directories, scope, pending, background, viewed, asks, related, completed }: ActivityInput) {
  const items: ActivityItem[] = []
  if (scope && !scope.conversation) return items
  for (const tree of trees) {
    const { root } = tree
    let members = tree.members
    const downstream = scope && !scope.project && root.id === scope.rootId
    const receiptOnly = scope && !scope.project && root.id !== scope.rootId && !related?.has(root.id) && completed?.get(root.id) === root.completionSeq
    if (scope?.project) {
      if (scope.project.directory.byConversation.get(root.id) !== scope.project.group) continue
    } else if (downstream) {
      // Select descendants before choosing active runs. A running parent must not hide them.
      const ids = scope.id === root.id ? undefined : conversationSubtreeIds(members, [scope.id], true)
      members = members.filter(c => c.id !== scope.id && (!ids || ids.has(c.id)) && !isConversationArchived(c))
      if (!members.length) continue
    } else if (scope && !receiptOnly && !related?.has(root.id)) continue
    const add = (source: ConversationSummary, kind: ActivityKind, detail?: string, ask?: AskSpec) => {
      const item: ActivityItem = {
        key: ask ? `ask:${ask.id}` : `${kind}:${source.id}`,
        root: downstream ? source : root, source, kind, ask, detail,
        project: (scope?.project ?? projectOf(directories, root.id))?.group?.label,
        at: ask?.createdAt ?? (kind === 'running' ? source.runStartedAt : undefined) ?? source.updatedAt,
      }
      items.push(item)
    }
    if (receiptOnly) {
      // An exact receipt is independent of other conversations in the peer’s tree.
      if (unreadResultTarget(tree, viewed)) add(root, 'done')
      continue
    }
    for (const { kind, source, ask } of pending(tree, members)) {
      add(source, kind, kind === 'error' ? source.lastError : kind === 'blocked' && !isQuiet(source) ? source.doing : undefined, ask)
    }
    const progress = (c: ConversationSummary) => add(c, 'running', (!isQuiet(c) && c.doing) || background.get(c.id)?.summary)
    if (downstream) {
      for (const child of members) {
        const activity = childActivity(child, { background, asks })
        if (activity.activeSource) progress(child)
        if (unreadResultTarget(activity, viewed)) add(child, 'done')
      }
      continue
    }
    if (root.ownedBy === 'helmx' && root.id !== scope?.id) continue
    if (tree.activeSource) progress(tree.activeSource)
    if (unreadResultTarget(tree, viewed)) add(root, 'done')
  }
  items.sort((a, b) => activityRank(a.kind) - activityRank(b.kind) || attentionRank(a.kind) - attentionRank(b.kind)
    || Number(b.ask?.kind === 'approval') - Number(a.ask?.kind === 'approval')
    || b.at - a.at || b.source.id - a.source.id || a.key.localeCompare(b.key))
  return items
}
