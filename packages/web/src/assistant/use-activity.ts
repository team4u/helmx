import { useMemo } from 'react'
import type { ConversationRelation } from '@helmx/protocol/browser'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { useConversationList } from '../lib/store-context.js'
import { useDirectoryMembers } from '../overview/use-conversation-grouping.js'
import { ACTIVITY_PRIORITY } from '../shell/conversation-status-model.js'
import { collectChanges, type ActivityItem } from './activity-model.js'
import { peerInScope } from './related-conversations.js'

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>) {
  const { global, directoryIssue, trees, directories, pending, background, viewed, asks } = activity
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, related, completed, viewed, asks }),
    [scope, directoryIssue, trees, directories, pending, background, viewed, asks, related, completed])
  const count = useMemo(() => items.filter(item => item.kind === 'done').length, [items])
  return { items, count, scope, directoryIssue }
}

const empty: readonly ConversationRelation[] = []

export function useRelatedActivity(sources: ConversationActivity, registered = empty) {
  const relations = useMemo(() => {
    const conversation = sources.scope?.conversation
    if (sources.directoryIssue || !conversation) return []
    const include = peerInScope(sources)
    const rows = registered.filter(row => {
      const peer = sources.byRoot.get(row.conversationId)?.root
      return peer && peer.id !== conversation.id && (row.restricted || include(peer))
    })
    const forkId = conversation.forkedFrom?.conversationId
    const fork = forkId && sources.byRoot.get(forkId)?.root
    if (fork && include(fork)) rows.push({ conversationId: fork.id, updatedAt: fork.updatedAt, source: true })
    return rows
  }, [registered, sources])
  const ids = useMemo(() => new Set(relations.filter(row => !row.restricted).map(row => row.conversationId)), [relations])
  const completed = useMemo(() => new Map(relations.flatMap(row => row.completionSeq && row.completionSeq === sources.byRoot.get(row.conversationId)?.root.completionSeq
    ? [[row.conversationId, row.completionSeq] as const] : [])), [relations, sources.byRoot])
  const activity = useActivity(sources, ids, completed)
  return { ...activity, relations }
}

export function useActivityTone(sources: ConversationActivity, items: ActivityItem[], relations: readonly ConversationRelation[], registered = empty) {
  // Idle peers can still have outstanding collaboration requests outside the live snapshot.
  const live = conversationIndex(useConversationList())
  const cold = registered.filter(row => !row.restricted && !live.has(row.conversationId) && row.conversationId !== sources.scope?.id &&
    (row.failed || row.activity === 'needs_attention' || row.activity === 'running'))
  const membership = useDirectoryMembers(sources.directories, sources.directoryIssue ? [] : cold.map(row => row.conversationId))
  const includeCold = peerInScope(sources, membership.directories)
  let tone: 'failed' | 'blocked' | 'working' | undefined
  for (const item of items) {
    if (item.kind === 'done') continue
    const next = item.kind === 'error' ? 'failed' : item.kind === 'running' ? 'working' : 'blocked'
    if (!tone || ACTIVITY_PRIORITY[next] > ACTIVITY_PRIORITY[tone]) tone = next
  }
  const extras = membership.pending || membership.error ? [] : cold.filter(row => includeCold({ id: row.conversationId }))
  for (const row of [...relations, ...extras]) {
    if (row.restricted || (!row.failed && row.activity !== 'needs_attention' && row.activity !== 'running')) continue
    const next = row.failed ? 'failed' : row.activity === 'running' ? 'working' : 'blocked'
    if (!tone || ACTIVITY_PRIORITY[next] > ACTIVITY_PRIORITY[tone]) tone = next
  }
  return tone
}
