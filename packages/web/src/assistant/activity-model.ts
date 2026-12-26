import type { AskSpec, ConversationSummary, ConversationTracking } from '@helmx/protocol/browser'
import type { ConversationDirectory, ConversationScope } from '../overview/conversation-groups.js'
import { overviewTreeBucket } from '../overview/overview-model.js'
import type { AttentionTreeAggregate } from '../shell/attention-model.js'
import { conversationSubtreeIds, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'

export function projectOf(directories: readonly ConversationDirectory[], rootId: number): ConversationScope | undefined {
  for (const directory of directories) {
    const group = directory.byConversation.get(rootId)
    if (group) return { directory, group }
  }
}

interface ActivityScope {
  id: number
  rootId: number
  project?: ConversationScope
  conversation?: ConversationSummary
}

const priority = { question: 0, blocked: 1, error: 2, done: 3, running: 4, following: 5 }
export type ActivityKind = keyof typeof priority
export interface ActivityItem {
  key: string
  kind: ActivityKind
  root: ConversationSummary
  source: ConversationSummary
  project?: string
  ask?: AskSpec
  detail?: string
  at: number
  seen: boolean
  progressKey?: string
}

interface ActivityInput {
  trees: readonly AttentionTreeAggregate[]
  directories: readonly ConversationDirectory[]
  scope?: ActivityScope
  asks: ReadonlyMap<number, readonly AskSpec[]>
  background: ConversationBackgroundIndex
  tracking: ReadonlyMap<number, ConversationTracking>
  attention: ReadonlySet<number>
  viewed: ReadonlySet<number>
  seen: ReadonlySet<string>
}

export function collectChanges({ trees, directories, scope, asks, background, tracking, attention, viewed, seen }: ActivityInput) {
  const items: ActivityItem[] = []
  if (scope && !scope.conversation) return items
  for (const tree of trees) {
    const { root } = tree
    if (!tree.bucket && tracking.get(root.id) !== 'open' && !scope && !asks.size) continue
    let members = tree.members
    let base = root
    if (scope?.project) {
      if (scope.project.directory.byConversation.get(root.id) !== scope.project.group) continue
    } else if (scope) {
      if (!scope.conversation || root.id !== scope.rootId) continue
      base = scope.conversation
      if (scope.id !== root.id) {
        const ids = conversationSubtreeIds(members, [scope.id], true)
        members = members.filter(c => ids.has(c.id))
      }
    }
    const start = items.length
    const add = (source: ConversationSummary, kind: ActivityKind, detail?: string, ask?: AskSpec) => {
      // Tool traffic and title edits are not new runs. Only remember run identities, never content.
      const progressKey = kind === 'running' ? `${source.id}:${source.runStartedAt ?? 0}:${source.completionSeq}` : undefined
      items.push({
        key: ask ? `ask:${ask.id}` : `${kind}:${source.id}`, root, source, kind, ask, detail,
        project: (scope?.project ?? projectOf(directories, root.id))?.group?.label,
        at: ask?.createdAt ?? (kind === 'running' ? source.runStartedAt : undefined) ?? source.updatedAt,
        progressKey, seen: kind === 'following' || !!progressKey && (viewed.has(source.id) || seen.has(progressKey)),
      })
    }
    // Each pending request has an independent AskDock destination. Never add its summary as a second blocker.
    if (tree.bucket === 'needs_attention' || asks.size) {
      for (const member of members) {
        const pending = asks.get(member.id)?.filter(ask => ask.status === 'pending')
        if (pending?.length) for (const ask of pending) add(member, 'question', undefined, ask)
        else if (member.status === 'blocked' || member.pendingAskCount) add(member, 'blocked', member.doing)
        else if (member.status === 'error') add(member, 'error', member.lastError)
      }
    }
    if (items.length > start) continue
    if (base === root && overviewTreeBucket(tree, attention) === 'needs_attention' && attention.has(root.id)) {
      add(root, 'blocked', root.doing)
      continue
    }
    if (root.ownedBy === 'helmx' && root.id !== scope?.id) continue
    if (tree.hasMachineActive) {
      const active = (c: ConversationSummary) => c.status === 'working' || background.get(c.id)?.active
      // Keep the representative stable while unrelated tool calls update sibling timestamps.
      const source = active(base) ? base : members.reduce<ConversationSummary | undefined>((best, member) =>
        active(member) && (!best || member.id > best.id) ? member : best, undefined)
      if (source) {
        add(source, 'running', source.doing || background.get(source.id)?.summary)
        continue
      }
    }
    if (base.status === 'done' && base.unread && !viewed.has(base.id)) add(base, 'done')
    else if (base === root && tracking.get(root.id) === 'open') add(root, 'following')
  }
  items.sort((a, b) => Number(a.seen) - Number(b.seen) || priority[a.kind] - priority[b.kind] || b.at - a.at || b.source.id - a.source.id)
  return items
}
