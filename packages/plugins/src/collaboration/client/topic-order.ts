import type { ConversationAttention } from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { currentReport } from './work-model.ts'
import { attentionTarget, monitorsRequest, topicKey, topicState, type Branch } from './topic-model.ts'

type Attention = ReadonlyMap<number, ConversationAttention> | undefined
export type RowSignal = 'blocked' | 'failed' | 'working' | 'done'

export function branchKey({ relation }: Branch) {
  return 'dispatchId' in relation ? relation.dispatchId : 'workId' in relation ? relation.workId : topicKey(relation)
}

function discussionSignal(peer: ConversationSummary, facts?: ConversationAttention): RowSignal | undefined {
  const status = topicState(peer, facts)
  if (facts?.targets[0]?.reason === 'question' || peer.pendingAskCount) return 'blocked'
  if (status === 'error' || facts?.hasError) return 'failed'
  if (status === 'blocked' || facts?.hasWaiting || facts?.targets.length) return 'blocked'
  if (status === 'working') return 'working'
  if (peer.unread || facts?.hasUnread) return 'done'
}

export function classify(branch: Branch, attention: Attention, current: ConversationSummary) {
  const { relation, peer, incoming, work } = branch
  const key = branchKey(branch)
  if (!work) {
    const facts = !branch.project ? attention?.get(peer.id) : undefined
    const conclusion = 'conclusion' in relation && relation.conclusion
    return { key, branch, signal: discussionSignal(peer, facts),
      tracking: facts?.tracking ?? (conclusion ? 'resolved' as const : undefined), time: conclusion ? conclusion.createdAt : peer.updatedAt }
  }
  const task = 'dispatchId' in relation ? relation : undefined
  const report = task && currentReport(task, work)
  const worker = incoming ? current : peer
  const matches = !work.targetScope && work.phase === 'active' && worker.id === work.targetConversationId && !!work.submissionId && worker.runSubmissionId === work.submissionId
  const facts = matches && task && !incoming && monitorsRequest(task, worker) ? attention?.get(worker.id) : undefined
  const target = facts && attentionTarget(facts, worker, task)
  const ask = !!work.ask || target?.reason === 'question' || (matches && !!worker.pendingAskCount)
  const closed = work.phase === 'completed' || work.phase === 'cancelled'
  let signal: RowSignal | undefined
  if (ask) signal = 'blocked'
  else if (task?.status === 'failed' || report?.error || target?.reason === 'error' || (matches && worker.status === 'error')) signal = 'failed'
  else if (target || (matches && worker.status === 'blocked') || work.phase === 'blocked' || work.phase === 'uncertain'
    || work.phase === 'review' || (!closed && !work.ownerConversationId) || work.delivery === 'pending') signal = 'blocked'
  else if (work.phase === 'active' && (work.runIds?.length || (matches && worker.status === 'working' && !worker.quiet))) signal = 'working'
  else if (work.phase === 'completed' && !incoming && !work.local && peer.id === work.targetConversationId
    && peer.unread && !!work.completionSeq && work.completionSeq === peer.completionSeq) signal = 'done'
  return { key, branch, signal, tracking: closed ? 'resolved' as const : 'open' as const, time: report?.createdAt ?? work.updatedAt }
}
