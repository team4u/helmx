import { isConversationArchived, type ConversationAttention } from '@helmx/plugin-client'
import type { ProjectDirectory } from '../../projects/contracts.ts'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { DispatchList } from '../work-view.ts'
import { currentReport, matchesWork, phaseStatus, type WorkView } from './work-model.ts'
import type { useText } from './model.ts'

import type { DiscussionTopic } from '../topics.ts'
export type { DiscussionTopic }
export type Request = DispatchList['dispatches'][number]
export type Requests = DispatchList
export type Relation = DiscussionTopic | Request
export type Directory = ProjectDirectory
export type Membership = { pluginId: string; directory: Directory }
type BranchRelation = Relation | WorkView
export type Branch<T extends BranchRelation = BranchRelation> = { relation: T; peer: ConversationSummary; incoming: boolean; work?: WorkView; project?: string }
export type Inbound = Branch<DiscussionTopic>

function destination(scope: DiscussionTopic['targetScope'], target: number, members?: Membership) {
  if (!scope || scope.pluginId !== members?.pluginId || members.directory.byConversation[target] !== scope.id) return
  return members.directory.groups.find(g => g.id === scope.id && !g.archived)
}

export function branches<T extends Relation>(rows: readonly T[], id: number, members: Membership | undefined, get: (id: number) => ConversationSummary | undefined): Branch<T>[] {
  const result: Branch<T>[] = []
  for (const relation of rows) {
    const { sourceConversationId: source, targetConversationId: target, scope } = relation
    const local = 'dispatchId' in relation && relation.local
    if ((source === target && !local) || (source !== id && target !== id)) continue
    const incoming = !local && id === target
    const peerId = incoming ? source : target
    const peer = get(peerId)
    if (peer?.id !== peerId || peer.parentConversationId !== undefined) continue
    const request = 'dispatchId' in relation
    const project = destination(relation.targetScope, target, members)
    if (relation.targetScope && !project) continue
    if (scope && !destination(scope, source, members)) continue
    if (isConversationArchived(peer)) continue
    if (!request) {
      const self = get(id)
      if (!self || isConversationArchived(self)) continue
    }
    if (scope || !request || relation.independent) {
      const groups = members?.directory.byConversation
      if (groups?.[source] !== scope?.id || groups?.[target] !== (relation.targetScope ?? scope)?.id) continue
    }
    result.push({ relation, peer, incoming, project: project?.label })
  }
  return result
}

/** A handoff can assign an owner outside the original project. The worker stays in its project. */
export function workBranches(items: WorkView[], outgoing: Branch<Request>[], current: ConversationSummary, members: Membership | undefined,
  get: (id: number) => ConversationSummary | undefined) {
  const details = new Map(outgoing.map(b => [b.relation.dispatchId, b]))
  const result: Branch[] = []
  for (const work of items) {
    const { sourceConversationId: source, targetConversationId: target, scope, ownerConversationId: owner } = work
    if (current.id !== source && current.id !== target && current.id !== owner) continue
    if (scope && (scope.pluginId !== members?.pluginId || !members.directory.groups.some(g => g.id === scope.id)
      || members.directory.byConversation[target] !== scope.id
      || (current.id === source && members.directory.byConversation[source] !== scope.id))) continue
    const project = destination(work.targetScope, target, members)
    if (work.targetScope && !project) continue
    const detail = details.get(work.workId)
    if (detail && matchesWork(detail.relation, work)) {
      result.push({ ...detail, work })
      continue
    }
    const incoming = !work.local && current.id === target
    const peerId = incoming ? source : target
    const worker = get(target)
    if (worker && isConversationArchived(worker)) continue
    const expected = scope ?? (incoming ? work.sourceScope : work.targetScope)
    const inScope = expected ? !!destination(expected, peerId, members) : !members?.directory.byConversation[peerId]
    const peer = inScope ? get(peerId) : undefined
    if (incoming && (!peer || peer.parentConversationId !== undefined || isConversationArchived(peer) || (!expected && peer.hasGroupMembership))) {
      if (owner !== current.id) continue
    }
    result.push({ relation: work, work, incoming, project: project?.label,
      peer: peer?.id === peerId && peer.parentConversationId === undefined && !isConversationArchived(peer) ? peer : current })
  }
  return result
}

/** A selected execution child remains readable when a different request takes priority. */
export function previewConversation(id: number, peer: ConversationSummary, get: (id: number) => ConversationSummary | undefined) {
  if (id === peer.id) return peer
  const current = get(id)
  const visited = new Set<number>()
  let node = current
  while (node && node.parentConversationId !== undefined && !visited.has(node.id)) {
    if (node.parentConversationId === peer.id) return current
    visited.add(node.id)
    node = get(node.parentConversationId)
  }
}

export function matchesAnchor(topic: DiscussionTopic, entries?: readonly number[], calls?: readonly string[]) {
  if (topic.sourceCallId) return calls?.includes(topic.sourceCallId) ?? false
  if (topic.sourceEntryId) return entries?.includes(topic.sourceEntryId) ?? false
  return entries === undefined && calls === undefined
}

export function topicKey(topic: DiscussionTopic) {
  return JSON.stringify([topic.sourceConversationId, topic.targetConversationId, topic.scope?.pluginId, topic.scope?.id, topic.targetScope?.pluginId, topic.targetScope?.id, topic.createdAt])
}

type Text = ReturnType<typeof useText>
type Status = { label: string; tone: 'neutral' | 'accent' | 'ok' | 'warn' | 'err'; progress?: string }
export function topicState(peer: ConversationSummary, facts?: ConversationAttention | null): ConversationSummary['status'] {
  if (peer.pendingAskCount) return 'blocked'
  if (peer.status === 'error' || peer.status === 'blocked') return peer.status
  if (facts?.hasRunning || peer.contextUsage?.compacting) return 'working'
  if (peer.status === 'working' && peer.quiet) return peer.unread ? 'done' : 'idle'
  return peer.status
}

export function conversationStatus(peer: ConversationSummary, t: Text, facts?: ConversationAttention | null): Status {
  if (peer.pendingAskCount) return { label: t('Waiting for input', '等待答复'), tone: 'warn' }
  switch (topicState(peer, facts)) {
    case 'working': {
      const progress = peer.status === 'working' && !peer.quiet && peer.doing !== 'thinking...' ? peer.doing : undefined
      return { label: t('Working', '进行中'), tone: 'accent', progress }
    }
    case 'blocked': return { label: t('Waiting for input', '等待处理'), tone: 'warn' }
    case 'error': return { label: t('Error', '出错'), tone: 'err', progress: peer.lastError }
    case 'done': return { label: t('Turn complete', '本轮完成'), tone: 'ok' }
    case 'idle': return { label: t('Idle', '空闲'), tone: 'neutral' }
  }
}

export function monitorsRequest(task: Request, worker: ConversationSummary): boolean {
  if (task.phase && !['active', 'waiting', 'blocked'].includes(task.phase)) return false
  return worker.id === task.targetConversationId && !task.turnEnded && !!(task.scope || task.independent)
    && !!task.submissionId && worker.runSubmissionId === task.submissionId
    && (task.status === 'pending' || (task.status === 'blocked' && currentReport(task)?.automaticAsk === true))
}

/** Older background children may ask again while a newer dispatch is running. */
export function attentionTarget(facts: ConversationAttention, worker: ConversationSummary, task?: Request) {
  if (!task) return facts.targets[0]
  const start = worker.runStartedAt
  if (start === undefined || !monitorsRequest(task, worker)) return
  return facts.targets.find(target => target.since >= start)
}

export function requestStatus(task: Request, worker: ConversationSummary | undefined, t: Text): Status {
  if (task.executionFailed) return { label: t('Execution failed', '执行失败'), tone: 'err' }
  if (task.requiresUser) return { label: t('Assign owner', '待指定负责人'), tone: 'warn' }
  if (task.status === 'failed' && task.phase === 'blocked') return { label: t('Dispatch failed', '委托失败'), tone: 'err', progress: task.error }
  if (task.phase && task.phase !== 'active') return phaseStatus(task.phase, t)
  switch (task.status) {
    case 'preparing': return { label: t('Preparing', '准备中'), tone: 'neutral' }
    case 'sending': return { label: t('Sending', '投递中'), tone: 'accent' }
    case 'failed': return { label: t('Dispatch failed', '委托失败'), tone: 'err', progress: task.error }
    case 'closed': return { label: t('Closed', '已结束'), tone: 'neutral' }
    case 'result': return phaseStatus(task.phase ?? 'review', t)
    case 'blocked':
      if (!currentReport(task)?.automaticAsk) return phaseStatus('blocked', t)
      break
  }
  if (worker && monitorsRequest(task, worker) && (worker.pendingAskCount || (worker.status === 'working' && !worker.quiet) || worker.status === 'blocked' || worker.status === 'error')) return conversationStatus(worker, t)
  if (task.phase && !task.turnEnded) return phaseStatus(task.phase, t)
  return { label: task.turnEnded ? t('Turn ended · Awaiting report', '本轮结束 · 等待回报') : t('Awaiting report', '等待回报'), tone: 'neutral' }
}
