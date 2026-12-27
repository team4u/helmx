import { isQuiet } from '../lib/quiet-turn.js'
import type { AskSpec, ConversationSummary } from '@helmx/protocol/browser'
import { projectOf } from '../overview/conversation-groups.js'
import { needsWorkAttention } from '../overview/tracking-doc.js'
import type { TrackedWork } from '../overview/tracked-work.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { attentionPriority } from '../overview/tree-attention.js'
import { conversationSubtreeIds, isVisibleRun } from '../shell/conversation-status-model.js'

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
  seen: boolean
  progressKey?: string
}

type ActivityInput = Omit<ConversationActivity, 'directoryIssue' | 'ready' | 'global' | 'unavailable'> & { seen: ReadonlySet<string>; related?: ReadonlySet<number>; completed?: ReadonlyMap<number, number> }

function matchingWork(rows: TrackedWork[] | undefined, kind: ActivityKind, source: ConversationSummary) {
  if (!rows || isQuiet(source)) return
  const matches = rows.filter(row => {
    if (needsWorkAttention(row) && kind !== 'blocked') return false
    if (kind === 'done') return row.phase === 'review' && !!row.resultEntryId && row.resultEntryId === source.lastEntryId
    if (!row.submissionId || row.submissionId !== source.runSubmissionId) return false
    if (kind === 'running') return row.phase === 'active' && isVisibleRun(source)
    return kind === 'blocked' && needsWorkAttention(row) && source.status === 'blocked'
  })
  // Competing claims cannot be resolved by update order.
  return matches.length === 1 ? matches[0] : undefined
}

const workProgressKey = (row: TrackedWork) => `work:${row.key}:${row.phase}:${row.updatedAt}`

export function collectChanges({ trees, directories, scope, pending, background, tracking, work, viewed, seen, related, completed }: ActivityInput) {
  const items: ActivityItem[] = []
  if (scope && !scope.conversation) return items
  const byTarget = new Map<number, TrackedWork[]>()
  const linked = new Set<TrackedWork>()
  const requests = new Map<string, ActivityItem>()
  for (const row of work) {
    if (row.ask || row.projectAsk) continue
    const rows = byTarget.get(row.target.id)
    if (rows) rows.push(row)
    else byTarget.set(row.target.id, [row])
  }
  for (const tree of trees) {
    const { root } = tree
    let members = tree.members
    let base = root
    const receiptOnly = scope && root.id !== scope.rootId && !related?.has(root.id) && completed?.get(root.id) === root.completionSeq
    if (scope?.project) {
      if (scope.project.directory.byConversation.get(root.id) !== scope.project.group) continue
    } else if (scope && !receiptOnly && !related?.has(root.id)) {
      if (!scope.conversation || root.id !== scope.rootId) continue
      base = scope.conversation
      if (scope.id !== root.id) {
        const ids = conversationSubtreeIds(members, [scope.id], true)
        members = members.filter(c => ids.has(c.id))
      }
    }
    const rows = byTarget.get(root.id)
    const add = (source: ConversationSummary, kind: ActivityKind, detail?: string, ask?: AskSpec) => {
      const row = !ask && source.id === root.id ? matchingWork(rows, kind, source) : undefined
      if (row) linked.add(row)
      // Run receipts follow the run. A completion receipt must also cover the review that survives it.
      const runKey = kind === 'running' ? `${source.id}:${source.runStartedAt ?? 0}:${source.completionSeq}` : undefined
      const item: ActivityItem = {
        key: ask ? `ask:${ask.id}` : row ? `work:${row.key}` : `${kind}:${source.id}`,
        root, source, kind, ask, work: row, detail: row && kind === 'running' ? source.doing : detail || row?.summary,
        project: (scope?.project ?? projectOf(directories, root.id))?.group?.label,
        at: ask?.createdAt ?? (kind === 'running' ? source.runStartedAt : undefined) ?? source.updatedAt,
        progressKey: kind === 'done' && row ? workProgressKey(row) : runKey,
        seen: kind === 'following' || !!runKey && (viewed.has(source.id) || seen.has(runKey)),
      }
      if (ask) requests.set(ask.id, item)
      items.push(item)
    }
    if (receiptOnly) {
      if (root.status === 'done' && root.unread && !viewed.has(root.id)) add(root, 'done')
      continue
    }
    let hasRequest = false
    for (const { kind, source, ask } of pending(tree, members)) {
      // A synthetic tracking reminder is covered by the concrete blockers. It must not mask unread results.
      if (kind === 'blocked' && source.status !== 'blocked' && !source.pendingAskCount && rows?.some(row => needsWorkAttention(row))) continue
      hasRequest = true
      add(source, kind, kind === 'error' ? source.lastError : kind === 'blocked' && !isQuiet(source) ? source.doing : undefined, ask)
    }
    if (root.ownedBy === 'helmx' && root.id !== scope?.id) continue
    if (tree.hasMachineActive) {
      const active = (c: ConversationSummary) => !c.pendingAskCount && (isVisibleRun(c) || background.get(c.id)?.active)
      // Keep the representative stable while unrelated tool calls update sibling timestamps.
      const source = active(base) ? base : members.reduce<ConversationSummary | undefined>((best, member) =>
        active(member) && (!best || member.id > best.id) ? member : best, undefined)
      if (source) {
        add(source, 'running', (!isQuiet(source) && source.doing) || background.get(source.id)?.summary)
        hasRequest = true
      }
    }
    if (base.status === 'done' && base.unread && !viewed.has(base.id)) add(base, 'done')
    else if (!hasRequest && base === root && !rows && tracking.get(root.id) === 'open') add(root, 'following')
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
      const item: ActivityItem = { key: `ask:${ask.id}`, kind: 'question', work: row, root, source, ask, project, at: ask.createdAt, seen: false }
      requests.set(ask.id, item)
      items.push(item)
      continue
    }
    const running = !row.crossScope && row.submissionId !== undefined && row.submissionId === root.runSubmissionId && matchingWork(byTarget.get(root.id), 'running', root) === entry
    const kind = running ? 'running' : row.executionFailed ? 'error' : needsWorkAttention(row) ? 'blocked' : 'following'
    const progressKey = running ? `${root.id}:${root.runStartedAt ?? 0}:${root.completionSeq}` : kind === 'following' ? workProgressKey(row) : undefined
    items.push({
      key: `work:${row.key}`, work: row, kind, root, source, project, at: updatedAt, progressKey, detail: running ? root.doing : row.summary,
      seen: !!progressKey && (viewed.has(source.id) || seen.has(progressKey)),
    })
  }
  items.sort((a, b) => Number(a.seen) - Number(b.seen)
    || priority[a.kind] - priority[b.kind] || Number(b.ask?.kind === 'approval') - Number(a.ask?.kind === 'approval')
    || b.at - a.at || b.source.id - a.source.id || a.key.localeCompare(b.key))
  return items
}
