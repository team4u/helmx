import { redactJsonValue } from '@helmx/protocol'
import {
  ACTIONABLE_WAKE_KINDS, COORDINATOR_ESCALATION_KINDS, assertBoardPost, findActiveMember, isExternalSender,
  groupClosedError, hasPendingDeliverableWakeup, swarmError,
  type AppendPostDraft, type BoardPost, type CollabGroupRecord, type CollabGroupRuntime, type GroupMemberState, type RecordBlocker,
} from './contracts.js'

function* wakeTargets(group: CollabGroupRecord, post: BoardPost): Iterable<GroupMemberState> {
  if (!post.wake) return
  for (const target of post.resolvedTargets) {
    if (target === 'coordinator') continue
    const member = findActiveMember(group, target)
    if (member) yield member
  }
}

const notifiesCoordinator = (post: BoardPost): boolean =>
  post.from !== 'coordinator' && ((post.wake && post.resolvedTargets.includes('coordinator')) || COORDINATOR_ESCALATION_KINDS.has(post.kind))

export interface DeliveryEffects { membersToWake: string[]; shouldNotifyCoordinator: boolean }

export function replayDeliveryEffects(group: CollabGroupRecord, post: BoardPost): DeliveryEffects {
  return {
    membersToWake: Array.from(wakeTargets(group, post)).filter(hasPendingDeliverableWakeup).map((m) => m.name),
    shouldNotifyCoordinator: group.status === 'active' && notifiesCoordinator(post) && group.coordinatorPendingSeq > group.coordinatorNotifiedSeq,
  }
}

// Worktree sampling happens outside the group queue. Its sender or a recipient may have retired.
export function assertPostParticipants(group: CollabGroupRecord, draft: AppendPostDraft): void {
  const groupId = group.id
  if (group.status !== 'active') throw groupClosedError(groupId, '已结单，无法追加黑板消息')
  if (draft.from !== 'coordinator' && draft.from !== 'system' && !isExternalSender(draft.from) && !findActiveMember(group, draft.from)) {
    throw swarmError('conversation_scope_violation', `发帖成员 @${draft.from} 已不在活跃协作组中`, 403, { groupId })
  }
  for (const target of draft.resolvedTargets) {
    if (target !== 'coordinator' && !findActiveMember(group, target)) {
      throw swarmError('swarm_unknown_target', `未知或已归档的协同目标 '${target}'`, 404, { groupId, target })
    }
  }
}

/** One private draft per commit, including any alerts caused by the same change. */
export function createBoardBatch(current: CollabGroupRecord, redact: (text: string) => string) {
  const group = structuredClone(current)
  const posts: BoardPost[] = []
  const effects: DeliveryEffects = { membersToWake: [], shouldNotifyCoordinator: false }

  const record = (draft: AppendPostDraft): BoardPost => {
    const { from, wake, kind, body, idempotencyKey, worktreeSnapshot } = draft
    const post = assertBoardPost(redactJsonValue({
      seq: group.headSeq + 1, groupId: group.id, from, to: draft.to, resolvedTargets: draft.resolvedTargets,
      wake, kind, refs: draft.refs, body, createdAt: Date.now(),
      ...(draft.source && { source: draft.source }),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}), ...(worktreeSnapshot !== undefined ? { worktreeSnapshot } : {}),
    } satisfies BoardPost, redact))
    const sender = findActiveMember(group, post.from)
    if (sender) {
      sender.lastPostSeq = post.seq
      sender.lastOutboundEdge = { seq: post.seq, to: [...post.to], kind: post.kind }
      if (sender.readCursorSeq === group.headSeq) sender.readCursorSeq = post.seq
    }
    posts.push(post)
    group.headSeq = post.seq
    group.updatedAt = post.createdAt
    if (draft.lastStallWatermarkAfterPost !== undefined) group.lastStallWatermark = draft.lastStallWatermarkAfterPost
    if (notifiesCoordinator(post)) {
      group.coordinatorPendingSeq = post.seq
      if (!draft.deferDelivery) effects.shouldNotifyCoordinator = true
    }

    if (post.from === 'coordinator' || isExternalSender(post.from) || (post.from === 'system' && COORDINATOR_ESCALATION_KINDS.has(post.kind))) {
      delete group.peerHopsSinceCoordinator
    }
    return post
  }

  const block: RecordBlocker = (body, refSeq, options) => {
    if (group.status !== 'active') throw groupClosedError(group.id, '已结单，无法追加告警')
    record({ from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], kind: 'blocker',
      wake: true, body, refs: refSeq === undefined ? [] : [refSeq], deferDelivery: options?.deferDelivery })
  }

  const wakeMember = (member: GroupMemberState, post: BoardPost) => {
    member.pendingWakeupSeq = post.seq
    if (ACTIONABLE_WAKE_KINDS.has(post.kind)) member.lastWakeTaskSeq = post.seq
    effects.membersToWake.push(member.name)
  }

  const addMember = (init: Parameters<CollabGroupRuntime['addMemberWithBrief']>[1], body: string, wake: boolean, from = 'coordinator') => {
    // Standby keeps the old cursor so the first wakeup can include the initial brief.
    const member: GroupMemberState = { ...init, readCursorSeq: group.headSeq, pendingWakeupSeq: group.headSeq }
    const post = record({ from, to: [init.name], resolvedTargets: [init.name], wake, kind: 'brief', refs: [], body })
    member.briefPostSeq = post.seq
    if (post.wake) wakeMember(member, post)
    group.members.push(member)
    return { member, post }
  }

  const append = (draft: AppendPostDraft, maxPeerHops: number): BoardPost => {
    const post = record(draft)
    const targets = Array.from(wakeTargets(group, post))
    if (findActiveMember(group, post.from) && post.kind !== 'blocker' && targets.length > 0) {
      group.peerHopsSinceCoordinator = (group.peerHopsSinceCoordinator ?? 0) + 1
      if (group.peerHopsSinceCoordinator > maxPeerHops) {
        block(`Peer handoff circuit breaker tripped after ${maxPeerHops} consecutive peer-to-peer wakeups without coordinator intervention (latest #${post.seq} from @${post.from} -> ${post.to.join(', ')}). Automated peer wakeups paused for coordinator decision.`, post.seq, { deferDelivery: draft.deferDelivery })
        return post
      }
    }
    for (const member of targets) wakeMember(member, post)
    return post
  }

  return { group, posts, append, block, addMember, effects }
}
