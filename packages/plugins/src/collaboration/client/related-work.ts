import type { ConversationSummary, ConversationTrackingDoc } from '@helmx/protocol/browser'
import type { ConversationAttention } from '@helmx/plugin-client'
import { monitorsRequest, previewConversation, requestStatus, topicKey, type Branch, type DiscussionTopic, type Request, type WorkBranch } from './topic-model.ts'
import { phaseStatus, type WorkView } from './work-model.ts'
import type { useText } from './model.ts'
import type { useAttentionTarget } from './use-attention-target.ts'

type Assignment = Pick<WorkView, 'workId' | 'targetConversationId' | 'submissionId'> & { phase?: string }

// The public index also includes assignments from other owners that are absent from this page.
export function submissionOwners(items: readonly Assignment[], index?: ConversationTrackingDoc['work']) {
  const owners = new Map<string, string | null>()
  for (const { workId, targetConversationId, submissionId, phase } of items.concat(index ?? [])) {
    if (!submissionId || phase && !['active', 'waiting', 'blocked'].includes(phase)) continue
    const key = `${targetConversationId}/${submissionId}`
    owners.set(key, owners.has(key) && owners.get(key) !== workId ? null : workId)
  }
  return (id: number, submissionId: number | undefined, workId: string) => !!submissionId && owners.get(`${id}/${submissionId}`) === workId
}

/** Older background children may ask again while a newer dispatch is running. */
export function workTarget(facts: ConversationAttention | undefined | null, worker: ConversationSummary) {
  const start = worker.runStartedAt
  if (start === undefined) return
  return facts?.targets.find(target => {
    if (target.since < start) return false
    // The root may be marked blocked by a different work item in the tracking index.
    return target.reason !== 'blocked' || target.conversationId !== worker.id || worker.status === 'blocked' || worker.pendingAskCount > 0
  })
}

export function relatedRows(topics: Branch<DiscussionTopic>[], workBranches: WorkBranch[], current: ConversationSummary, pluginId: string, ready: boolean,
  get: (id: number) => ConversationSummary | undefined, index?: ConversationTrackingDoc['work']) {
  const unique = submissionOwners(workBranches.map(b => b.work), index)
  const discussions = topics.map(branch => {
    const { relation, peer, incoming, restricted } = branch
    const change = { conversationId: peer.id, restricted, source: incoming ? true as const : undefined,
      updatedAt: relation.conclusion?.createdAt ?? relation.createdAt, work: undefined, completionSeq: undefined }
    return { branch, key: topicKey(relation), change, live: undefined }
  })
  const assignments = workBranches.map(branch => {
    const { peer, incoming, relation, work, restricted } = branch
    const task = 'dispatchId' in relation ? relation : undefined
    const worker = incoming ? current : peer
    const verified = ready && worker.id === work.targetConversationId
    const live = verified && !restricted && work.phase === 'active' && !work.requiresUser && !work.executionFailed
      && unique(worker.id, worker.runSubmissionId, work.workId) && worker.runSubmissionId === work.submissionId
      && (!task || monitorsRequest(task, worker))
    const ask = verified && work.phase === 'waiting' && work.ask && previewConversation(work.ask.conversationId, worker, get) ? work.ask : undefined
    const completionSeq = verified && !incoming && !work.local && work.phase === 'completed' && peer.unread
      && work.completionSeq && peer.completionSeq === work.completionSeq ? work.completionSeq : undefined
    const executionFailed = ready && (work.executionFailed || task?.status === 'failed') ? true as const : undefined
    const change = {
      conversationId: peer.id, restricted, completionSeq,
      source: incoming && peer.id !== current.id && peer.id === relation.sourceConversationId ? true as const : undefined,
      updatedAt: work.updatedAt,
      work: { pluginId, trackingDoc: 'tracking-index', workId: work.workId, executionFailed,
        requiresUser: ready ? work.requiresUser : undefined, ask },
    }
    return { branch, key: work.workId, change, live: live ? worker : undefined }
  })
  return [...discussions, ...assignments]
}

export function workRowStatus(work: WorkView, task: Request | undefined, worker: ConversationSummary | undefined,
  attention: ReturnType<typeof useAttentionTarget>, completionSeq: number | undefined, t: ReturnType<typeof useText>) {
  if (work.executionFailed) return { label: phaseStatus(work, t).label, signal: 'failed' }
  if (task?.status === 'failed') return { label: requestStatus(task, t).label, signal: 'failed' }
  if (attention) return { label: attention.label, signal: attention.failed ? 'failed' : 'blocked' }
  if (work.requiresUser) return { label: phaseStatus(work, t).label, signal: 'blocked' }
  if (worker?.status === 'error') return { label: t('Error', '出错'), signal: 'failed', progress: worker.lastError }
  if (worker?.status === 'blocked' || worker?.pendingAskCount) return { label: t('Waiting for input', '等待答复'), signal: 'blocked' }
  if (worker?.status === 'working' && !worker.quiet) {
    return { label: t('Working', '进行中'), signal: 'working', progress: worker.doing !== 'thinking...' ? worker.doing : undefined }
  }
  if (work.phase === 'active' && work.runIds?.length) return { label: phaseStatus(work, t).label, signal: 'working' }
  if (completionSeq) return { label: t('Unread completion', '未读完成'), signal: 'done' }
  const status = task && work.phase === 'active' ? requestStatus(task, t) : phaseStatus(work, t)
  return { label: status.label }
}
