import {
  CONVERSATION_ACTIVITY_BUCKETS, HelmxError, conversationActivityBucket, isConversationArchived, pickDefinedFields, summarizeConversationActivity,
  type ConversationSummary, type HelmxPluginContext,
} from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { sameScope } from './contracts.js'
import { sample } from './coordination.js'
import type { RelationPage, RelationQuery, RelationRequest } from './message-contracts.js'
import { canReadResult, createMessageDirectory, sharedRequest } from './message-scope.js'
import { chronological, type Envelope, type MessageStore } from './message-store.js'

type Item = RelationPage['items'][number]
type Peer = { item: Item; roots: Map<string, Envelope[]> }

export function readRelations(ctx: HelmxPluginContext, store: MessageStore, actor: ConversationSummary,
  { peerConversationId, offset = 0, limit = 30 }: RelationQuery): RelationPage {
  const { id } = actor
  const directory = createMessageDirectory(ctx, actor)
  const peers = new Map<number, Peer>()
  for (const row of store.related(id)) {
    if (row.intent !== 'request' && row.intent !== 'append') continue
    const incoming = row.targetConversationId === id
    if (row.delivery !== 'queued' && row.delivery !== 'delivered' && !(row.delivery === 'failed' && row.sourceConversationId === id)) continue
    const peer = incoming ? row.sourceConversationId : row.targetConversationId
    if (peerConversationId !== undefined && peer !== peerConversationId) continue
    const summary = directory.get(peer)
    if (!summary || isConversationArchived(summary) || !directory.participates(row, id) || !directory.visible(row)) continue
    const transferred = !incoming && row.sourceConversationId !== id
    const restricted = !sharedRequest(store, row) || transferred && !sameScope(row.replyScope, row.targetScope)
    let group = peers.get(peer)
    // A restricted route can establish a link, but contributes nothing (even recency) to a shared card.
    if (restricted && group?.roots.size) continue
    if (!group || group.item.restricted && !restricted) {
      group = { item: { conversationId: peer, updatedAt: row.createdAt, ...(restricted && { restricted: true }) }, roots: new Map() }
      peers.set(peer, group)
    }
    const { item, roots } = group
    if (incoming) item.source = true
    item.updatedAt = Math.max(item.updatedAt, row.createdAt)
    if (restricted) continue
    const rows = roots.get(row.rootMessageId)
    if (rows) rows.push(row)
    else roots.set(row.rootMessageId, [row])
  }

  // Batch the input owners (including quiet reviews) once per depth across every visible card.
  const inputs: Envelope[] = []
  const answers = new Map<string, Envelope>()
  for (const { item, roots } of peers.values()) {
    if (item.restricted) continue
    for (const rows of roots.values()) for (const row of rows) {
      if (row.delivery !== 'delivered') continue
      inputs.push(row)
      const reply = store.answer(row)
      if (reply?.delivery !== 'delivered' || !sameScope(reply.sourceScope, reply.targetScope) || !directory.visible(reply) ||
        reply.targetConversationId !== id && reply.targetConversationId !== item.conversationId) continue
      if (reply.intent === 'result' && reply.resultRead === undefined) continue
      answers.set(row.messageId, reply)
      inputs.push(reply)
    }
  }
  const errors: string[] = []
  const executions = sample(ctx, inputs, errors)
  if (errors.length) throw new HelmxError('activity_unavailable', errors.join(', '), 409)

  function summarize(rows: Envelope[]) {
    rows.sort(chronological)
    const first = rows[0]!
    const current = rows.findLast(r => r.requireReply) ?? rows.at(-1)!
    const placed = rows.findLast(r => r.requireReply && r.delivery === 'delivered')
    let latest = rows.at(-1)!
    let unread: Envelope | undefined, result: Envelope | undefined
    let waiting = false, unreadCount = 0
    const members = new Map<number, ConversationSummary>()
    let running = false
    function observe(row: Envelope) {
      if (row.delivery !== 'delivered') return
      const target = directory.get(row.targetConversationId)
      if (target && row.submissionId && target.runSubmissionIds?.includes(row.submissionId)) members.set(target.id, target)
      for (const run of executions(row)) {
        if (run.status === 'running') running = true
        for (const child of run.childConversationIds ?? []) {
          const summary = directory.get(child)
          if (summary) members.set(child, summary)
        }
      }
    }
    for (const row of rows) {
      observe(row)
      if ((!placed || row.createdAt >= placed.createdAt) && (row.replyConversationId === id || row.targetConversationId === id) &&
        store.awaitingReply(row) && row.replyConversationId && directory.get(row.replyConversationId)) waiting = true
      const reply = answers.get(row.messageId)
      if (!reply || reply.intent === 'blocked' && (row !== current || row.stoppedWaiting)) continue
      observe(reply)
      // A result for an earlier requirement cannot resolve or hide a failed append.
      if (latest.delivery !== 'failed' && chronological(latest, reply) < 0) latest = reply
      if (reply.intent !== 'result') continue
      result = reply
      if (!reply.resultRead && canReadResult(store, directory, reply, id)) {
        unread = reply
        unreadCount++
      }
    }
    // Never pass a target's unrelated status into activity aggregation.
    const targetConversationId = first.targetConversationId
    const active = [...members.values()]
    const tree = active.length ? summarizeConversationActivity(active[0]!, active, () => false) : undefined
    const blocked = !current.stoppedWaiting && answers.get(current.messageId)?.intent === 'blocked'
    const failed = !!tree?.hasError || latest.delivery === 'failed' || !!(blocked && answers.get(current.messageId)?.automatic)
    const activity = conversationActivityBucket({ hasWaiting: !!tree?.hasWaiting, hasError: failed, hasMachineActive: running || !!tree?.hasMachineActive }, !!unread, blocked)
    const attentionConversationId = tree?.hasWaiting || tree?.hasError ? tree.targetConversationId : targetConversationId
    return { first, latest, waiting, unreadCount, result: unread ?? result, activity, failed, attentionConversationId }
  }

  const expanded: ReturnType<typeof summarize>[] = []
  const items: Item[] = []
  for (const { item, roots } of peers.values()) {
    items.push(item)
    if (item.restricted) continue
    item.activity = 'idle'
    item.requestCount = roots.size
    item.unreadCount = 0
    for (const rows of roots.values()) {
      const request = summarize(rows)
      item.unreadCount += request.unreadCount
      if (request.failed) item.failed = true
      if (CONVERSATION_ACTIVITY_BUCKETS.indexOf(request.activity) < CONVERSATION_ACTIVITY_BUCKETS.indexOf(item.activity)) item.activity = request.activity
      item.updatedAt = Math.max(item.updatedAt, request.latest.createdAt)
      if (peerConversationId) expanded.push(request)
    }
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt || b.conversationId - a.conversationId)
  if (!peerConversationId) return { items }
  expanded.sort((a, b) => chronological(b.latest, a.latest))
  const requests = expanded.slice(offset, offset + limit).map<RelationRequest>(request => {
    const { first, latest, waiting, activity, failed, attentionConversationId, result, unreadCount } = request
    return {
      rootMessageId: first.rootMessageId, title: first.title ?? compactOneLine(first.text, 120) ?? first.messageId,
      sourceConversationId: first.sourceConversationId, targetConversationId: first.targetConversationId, ...pickDefinedFields(first, 'sourceEntryId', 'targetEntryId'),
      waiting, unread: unreadCount > 0, ...(result && { resultMessageId: result.messageId }), latestMessageId: latest.messageId, updatedAt: latest.createdAt,
      activity, ...(failed && { failed: true }), ...(activity === 'needs_attention' && { attentionConversationId }),
    }
  })
  return { items, requests }
}
