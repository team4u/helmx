import type { ConversationSummary, ConversationTrackingDoc } from '@helmx/protocol/browser'
import type { ConversationAttention } from '@helmx/plugin-client'
import { previewConversation, topicKey, type Branch, type DiscussionTopic, type WorkBranch } from './topic-model.ts'
import { phaseStatus, type WorkSummary } from './work-model.ts'
import type { useText } from './model.ts'
import type { useAttentionTarget } from './use-attention-target.ts'

type Assignment = Pick<WorkSummary, 'workId' | 'targetConversationId' | 'submissionId'> & { phase?: string }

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
    if (target.conversationId !== worker.id || target.reason === 'question') return true
    return target.reason === worker.status || target.reason === 'blocked' && worker.pendingAskCount > 0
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
    const { peer, incoming, work, restricted } = branch
    const worker = incoming ? current : peer
    const verified = ready && worker.id === work.targetConversationId
    const live = verified && !restricted && work.phase === 'active' && !work.requiresUser && !work.executionFailed
      && unique(worker.id, worker.runSubmissionId, work.workId) && worker.runSubmissionId === work.submissionId
    const ask = verified && work.phase === 'waiting' && work.ask && previewConversation(work.ask.conversationId, worker, get) ? work.ask : undefined
    const completionSeq = verified && !incoming && !work.local && work.phase === 'completed' && peer.status === 'done' && peer.unread
      && work.completionSeq && peer.completionSeq === work.completionSeq ? work.completionSeq : undefined
    const executionFailed = ready ? work.executionFailed : undefined
    const change = {
      conversationId: peer.id, restricted, completionSeq,
      source: incoming && peer.id !== current.id && peer.id === work.sourceConversationId ? true as const : undefined,
      updatedAt: work.updatedAt,
      work: { pluginId, trackingDoc: 'tracking-index', workId: work.workId, executionFailed,
        requiresUser: ready ? work.requiresUser : undefined, ask },
    }
    return { branch, key: work.workId, change, live: live ? worker : undefined }
  })
  return { discussions, assignments }
}

export function workRowStatus(work: WorkSummary, worker: ConversationSummary | undefined,
  attention: ReturnType<typeof useAttentionTarget>, completionSeq: number | undefined, t: ReturnType<typeof useText>) {
  if (work.executionFailed) return { label: phaseStatus(work, t).label, signal: 'failed' }
  if (attention) return { label: attention.label, signal: attention.failed ? 'failed' : 'blocked' }
  if (work.requiresUser) return { label: phaseStatus(work, t).label, signal: 'blocked' }
  if (worker?.status === 'error') return { label: t('Error', '出错'), signal: 'failed' }
  if (worker?.status === 'blocked' || worker?.pendingAskCount) return { label: t('Waiting for input', '等待答复'), signal: 'blocked' }
  if (worker?.status === 'working' && !worker.quiet) return { label: t('Working', '进行中'), signal: 'working' }
  if (work.phase === 'active' && work.runIds?.length) return { label: phaseStatus(work, t).label, signal: 'working' }
  if (completionSeq) return { label: t('Unread completion', '未读完成'), signal: 'done' }
  return { label: phaseStatus(work, t).label }
}

// Active summaries may be the original requirement, and a blocked target's text may be live activity.
export function workRowSummary(work: WorkSummary, attention: ReturnType<typeof useAttentionTarget>, peer: ConversationSummary, restricted?: boolean) {
  if (attention) return attention.action?.askId || attention.failed ? attention.text : undefined
  if (work.phase === 'blocked' || work.phase === 'uncertain') return work.summary
  if (!work.reportId || (work.phase !== 'completed' && work.phase !== 'review')) return
  if (restricted || peer.status !== 'working') return work.summary
}

type AssignmentRow = ReturnType<typeof relatedRows>['assignments'][number]
function priority({ change, live, branch: { work } }: AssignmentRow) {
  if (change.work.ask) return 0
  if (change.work.executionFailed || change.work.requiresUser || live?.status === 'error' || live?.status === 'blocked' || live?.pendingAskCount) return 1
  if (change.completionSeq) return 2
  if (live?.status === 'working' && !live.quiet || work.phase === 'active' && work.runIds?.length) return 3
  if (['review', 'completed', 'blocked', 'uncertain'].includes(work.phase)) return 4
  return work.phase === 'cancelled' ? 6 : 5
}

export function groupAssignments(rows: AssignmentRow[], current: number) {
  const groups = new Map<number, { row: AssignmentRow; items: WorkSummary[]; transfers: WorkSummary[]; urgent: number; transferUrgent: number; unread?: string }>()
  for (const row of rows) {
    const { peer, work } = row.branch
    let group = groups.get(peer.id)
    if (!group) {
      group = { row, items: [], transfers: [], urgent: 0, transferUrgent: 0 }
      groups.set(peer.id, group)
    }
    // Taking responsibility does not rewrite the endpoints of the original request.
    const transferred = current !== work.sourceConversationId && current !== work.targetConversationId
    const list = transferred ? group.transfers : group.items
    const rank = priority(row)
    if (rank < 2) {
      list.splice(transferred ? group.transferUrgent++ : group.urgent++, 0, work)
    } else list.push(work)
    if (row.change.completionSeq) group.unread = work.workId
    const prior = group.row.branch.work
    const previous = priority(group.row)
    if (rank < previous || rank === previous && (work.updatedAt > prior.updatedAt || work.updatedAt === prior.updatedAt && row.key < group.row.key)) group.row = row
  }
  return groups
}

/** Existing titles may be excerpts of a dispatch rather than a short subject. */
export function shortWorkTitle(title: string) {
  const text = title.replace(/(?:artifact:)?[a-f\d]{24,}(?:-[a-f\d-]+)?/gi, '').replace(/#?\b\d{6,}\b/g, '').replace(/\s+/g, ' ').trim()
  const first = text.length > 28 ? text.split(/[。；，!?！？]/, 1)[0]!.trim() : text
  const chars = Array.from(first || text)
  return chars.length > 28 ? chars.slice(0, 27).join('') + '…' : chars.join('')
}
