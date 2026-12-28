import { unreadResultTarget } from '../overview/overview-actions-model.js'
import { projectAttentionTree } from '../shell/attention-model.js'
import { aggregateAttentionTree } from '../shell/attention-tree-index.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { isConversationArchived, needsConversationWorkAttention, type AskSpec, type ConversationSummary } from '@helmx/protocol/browser'
import { projectOf } from '../overview/conversation-groups.js'
import type { TrackedWork } from '../overview/tracked-work.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { attentionPriority } from '../overview/tree-attention.js'
import { conversationSubtreeIds, isVisibleRun, unreadCompletion } from '../shell/conversation-status-model.js'

const priority = { ...attentionPriority, done: 3, running: 4, following: 5 }
export type ActivityKind = keyof typeof priority
export interface ActivityItem {
  key: string
  kind: ActivityKind
  root: ConversationSummary
  source: ConversationSummary
  project?: string
  ask?: AskSpec
  work?: TrackedWork
  detail?: string
  at: number
}

type ActivityInput = Pick<ConversationActivity, 'trees' | 'scope' | 'directories' | 'pending' | 'background' | 'tracking' | 'work' | 'viewed' | 'asks'> & { related?: ReadonlySet<number>; completed?: ReadonlyMap<number, number> }

function matchingWork(rows: TrackedWork[] | undefined, kind: ActivityKind, source: ConversationSummary) {
  if (!rows || isQuiet(source)) return
  const matches = rows.filter(row => {
    if (row.crossScope || row.executionFailed) return false
    if (needsConversationWorkAttention(row) && kind !== 'blocked') return false
    if (kind === 'done') return row.phase === 'review' && !!row.resultEntryId && row.resultEntryId === source.lastEntryId
    if (!row.submissionId || row.submissionId !== source.runSubmissionId) return false
    if (kind === 'running') return row.phase === 'active' && isVisibleRun(source)
    return kind === 'blocked' && needsConversationWorkAttention(row) && source.status === 'blocked'
  })
  // Competing claims cannot be resolved by update order.
  return matches.length === 1 ? matches[0] : undefined
}

// In the current conversation each descendant owns its own actions, even for a managed child.
export function childActivity(child: ConversationSummary, { background, asks }: Pick<ConversationActivity, 'background' | 'asks'>) {
  const tree = projectAttentionTree(aggregateAttentionTree(child, [child], background), { asks })
  return !tree.bucket && unreadCompletion(child) ? { ...tree, bucket: 'unread_done' as const } : tree
}

export function collectChanges({ trees, directories, scope, pending, background, tracking, work, viewed, asks, related, completed }: ActivityInput) {
  const items: ActivityItem[] = []
  if (scope && !scope.conversation) return items
  const byTarget = new Map<number, TrackedWork[]>()
  const runningByTarget = new Map<number, TrackedWork | undefined>()
  const linked = new Set<TrackedWork>()
  const requests = new Map<string, ActivityItem>()
  for (const row of work) {
    if (row.ask || row.projectAsk) continue
    const rows = byTarget.get(row.target.id)
    if (rows) rows.push(row)
    else byTarget.set(row.target.id, [row])
  }
  for (const [id, rows] of byTarget) runningByTarget.set(id, matchingWork(rows, 'running', rows[0]!.target))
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
    const rows = byTarget.get(root.id)
    const add = (source: ConversationSummary, kind: ActivityKind, detail?: string, ask?: AskSpec) => {
      const row = !ask && source.id === root.id ? kind === 'running' ? runningByTarget.get(root.id) : matchingWork(rows, kind, source) : undefined
      if (row) linked.add(row)
      const item: ActivityItem = {
        key: ask ? `ask:${ask.id}` : row ? `work:${row.key}` : `${kind}:${source.id}`,
        root: downstream ? source : root, source, kind, ask, work: row, detail: row && kind === 'running' ? source.doing : detail || row?.summary,
        project: (scope?.project ?? projectOf(directories, root.id))?.group?.label,
        at: ask?.createdAt ?? (kind === 'running' ? source.runStartedAt : undefined) ?? source.updatedAt,
      }
      if (ask) requests.set(ask.id, item)
      items.push(item)
    }
    if (receiptOnly) {
      // An exact receipt is independent of other conversations in the worker's tree.
      if (unreadResultTarget(aggregateAttentionTree(root, [root], background), viewed)) add(root, 'done')
      continue
    }
    let hasRequest = false
    for (const { kind, source, ask, tracked } of pending(tree, members)) {
      // The concrete blocker already represents this tracking reminder.
      if (tracked && rows?.some(row => needsConversationWorkAttention(row) || row.executionFailed)) continue
      hasRequest = true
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
    if (tree.activeSource) {
      progress(tree.activeSource)
      hasRequest = true
    }
    if (unreadResultTarget(tree, viewed)) add(root, 'done')
    else if (!hasRequest && !rows && tracking.get(root.id) === 'open') add(root, 'following')
  }
  for (const entry of work) {
    if (linked.has(entry)) continue
    const row = entry.projectAsk ? { ...entry, ask: entry.projectAsk } : entry
    const { ask, target: root, source, updatedAt } = row
    const project = projectOf(directories, root.id)?.group?.label
    if (ask) {
      const existing = requests.get(ask.id)
      if (existing) {
        if (existing.source.id === source.id) existing.work ??= row
        continue
      }
      // A direct request outside this tree brings only its exact ask, never the worker's siblings.
      const item: ActivityItem = { key: `ask:${ask.id}`, kind: 'question', work: row, root, source, ask, project, at: ask.createdAt }
      requests.set(ask.id, item)
      items.push(item)
      continue
    }
    const running = runningByTarget.get(root.id) === entry
    const kind = running ? 'running' : row.executionFailed ? 'error' : needsConversationWorkAttention(row) ? 'blocked' : 'following'
    items.push({
      key: `work:${row.key}`, work: row, kind, root, source, project, at: updatedAt, detail: running ? root.doing : row.summary,
    })
  }
  items.sort((a, b) => priority[a.kind] - priority[b.kind] || Number(b.ask?.kind === 'approval') - Number(a.ask?.kind === 'approval')
    || b.at - a.at || b.source.id - a.source.id || a.key.localeCompare(b.key))
  return items
}
