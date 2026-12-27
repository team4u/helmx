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

type ActivityInput = Omit<ConversationActivity, 'directoryIssue' | 'ready' | 'global' | 'unavailable'> & { seen: ReadonlySet<string> }

export function collectChanges({ trees, directories, scope, pending, background, tracking, work, viewed, seen }: ActivityInput) {
  const items: ActivityItem[] = []
  if (scope && !scope.conversation) return items
  for (const tree of trees) {
    const { root } = tree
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
    const requests = pending(tree, members)
    for (const { kind, source, ask } of requests) {
      add(source, kind, kind === 'error' ? source.lastError : kind === 'blocked' && !isQuiet(source) ? source.doing : undefined, ask)
    }
    if (requests.length) continue
    if (root.ownedBy === 'helmx' && root.id !== scope?.id) continue
    if (tree.hasMachineActive) {
      const active = (c: ConversationSummary) => isVisibleRun(c) || background.get(c.id)?.active
      // Keep the representative stable while unrelated tool calls update sibling timestamps.
      const source = active(base) ? base : members.reduce<ConversationSummary | undefined>((best, member) =>
        active(member) && (!best || member.id > best.id) ? member : best, undefined)
      if (source) {
        add(source, 'running', (!isQuiet(source) && source.doing) || background.get(source.id)?.summary)
        continue
      }
    }
    if (base.status === 'done' && base.unread && !viewed.has(base.id)) add(base, 'done')
    else if (base === root && tracking.get(root.id) === 'open') add(root, 'following')
  }
  if (work.length) mergeWork(items, work, directories, seen, viewed)
  items.sort((a, b) => Number(a.seen) - Number(b.seen)
    || priority[a.kind] - priority[b.kind] || Number(b.ask?.kind === 'approval') - Number(a.ask?.kind === 'approval')
    || b.at - a.at || b.source.id - a.source.id || a.key.localeCompare(b.key))
  return items
}

// The existing tree already covers a worker in global and project views. Enrich that row once.
// A direct request outside the current tree brings only its exact ask, never all the worker's siblings.
function mergeWork(items: ActivityItem[], work: TrackedWork[], directories: ActivityInput['directories'], seen: ReadonlySet<string>, viewed: ReadonlySet<number>) {
  const requests = new Map<string, ActivityItem>()
  const representatives = new Map<number, ActivityItem>()
  for (const item of items) {
    if (item.ask) requests.set(item.ask.id, item)
    else if (item.source === item.root || item.kind === 'running') representatives.set(item.root.id, item)
  }
  const reviews = new Set(work.filter(row => row.phase === 'review').map(row => row.target.id))
  for (const entry of work) {
    const row = entry.projectAsk ? { ...entry, ask: entry.projectAsk } : entry
    const { ask, target: root, source, phase, updatedAt } = row
    const project = projectOf(directories, root.id)?.group?.label
    if (ask) {
      const existing = requests.get(ask.id)
      if (existing) {
        if (existing.source.id === source.id) existing.work ??= row
        continue
      }
      const item: ActivityItem = { key: `ask:${ask.id}`, kind: 'question', work: row, root, source, ask, project, at: ask.createdAt, seen: false }
      requests.set(ask.id, item)
      items.push(item)
      continue
    }
    const existing = representatives.get(root.id)
    const kind = needsWorkAttention(phase) ? 'blocked' : 'following'
    const progressKey = kind === 'blocked' ? undefined : `work:${row.key}:${phase}:${updatedAt}`
    // Open work can outlive a run. A wait or review must never inherit another run's progress.
    const matches = existing?.kind === 'running' ? phase === 'active'
      : existing?.kind === 'done' ? phase === 'review' || !reviews.has(root.id) && kind !== 'blocked'
      : (existing?.kind === 'blocked' || existing?.kind === 'error') && kind === 'blocked'
    if (existing && matches) {
      // A read receipt may remove the completion immediately, leaving the very same work in the list.
      if (existing.kind === 'done') existing.progressKey = progressKey
      existing.work = row
      representatives.delete(root.id)
      continue
    }
    const item: ActivityItem = {
      key: `work:${row.key}`, work: row, kind, root, source, project, at: updatedAt, progressKey,
      seen: !!progressKey && (viewed.has(source.id) || seen.has(progressKey)),
    }
    if (existing?.kind === 'following') {
      Object.assign(existing, item)
      representatives.delete(root.id)
    } else items.push(item)
  }
}
