import { isConversationArchived, type GroupMembershipDirectory, type GroupMembershipLookup } from '@helmx/plugin-client'
import type { ProjectDirectory } from '../../projects/contracts.ts'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { DispatchList } from '../work-view.ts'
import { currentReport, phaseStatus, type WorkView } from './work-model.ts'
import type { useText } from './model.ts'
import type { DiscussionTopic } from '../topics.ts'
export type { DiscussionTopic }
export type Request = DispatchList['dispatches'][number]
export type Directory = Pick<ProjectDirectory, 'groups' | 'revision'> & GroupMembershipDirectory
export type Membership = { pluginId: string; directory: Directory; get: GroupMembershipLookup; doc: string }
type BranchRelation = DiscussionTopic | WorkView
export type Branch<T extends BranchRelation = BranchRelation> = { relation: T; peer: ConversationSummary; incoming: boolean; work?: WorkView; project?: string; restricted?: true }
export type Inbound = Branch<DiscussionTopic>
export type WorkBranch = Branch<WorkView> & { work: WorkView }

function destination(scope: DiscussionTopic['targetScope'], target: number, members?: Membership) {
  if (!scope || scope.pluginId !== members?.pluginId || members.get(target) !== scope.id) return
  return members.directory.groups.find(g => g.id === scope.id && !g.archived)
}

// A new owner can be outside the worker’s scope even on a same-project dispatch.
function restricted(current: ConversationSummary | undefined, peer: ConversationSummary, members?: Membership) {
  if (!current || !members) return true
  const { groups } = members.directory
  const group = members.get(current.id)
  if (group === undefined || group !== members.get(peer.id)) return true
  if (group ? !groups.some(g => g.id === group && !g.archived) : current.hasGroupMembership || peer.hasGroupMembership) return true
}

export function branches(rows: readonly DiscussionTopic[], id: number, members: Membership | undefined, get: (id: number) => ConversationSummary | undefined): Branch<DiscussionTopic>[] {
  const result: Branch<DiscussionTopic>[] = []
  const self = get(id)
  for (const relation of rows) {
    const { sourceConversationId: source, targetConversationId: target, scope } = relation
    if (source === target || source !== id && target !== id) continue
    const incoming = id === target
    const peerId = incoming ? source : target
    const peer = get(peerId)
    if (peer?.id !== peerId || peer.parentConversationId !== undefined) continue
    const project = destination(relation.targetScope, target, members)
    if (relation.targetScope && !project) continue
    if (scope && !destination(scope, source, members)) continue
    if (!self || isConversationArchived(self) || isConversationArchived(peer)) continue
    if (members ? members.get(source) !== (scope?.id ?? null) || members.get(target) !== ((relation.targetScope ?? scope)?.id ?? null)
      : self.hasGroupMembership || peer.hasGroupMembership) continue
    result.push({ relation, peer, incoming, project: project?.label, restricted: restricted(self, peer, members) })
  }
  return result
}

/** A handoff can assign an owner outside the original project. The worker stays in its project. */
export function workBranches(items: WorkView[], current: ConversationSummary, members: Membership | undefined,
  get: (id: number) => ConversationSummary | undefined) {
  const result: WorkBranch[] = []
  for (const work of items) {
    const { sourceConversationId: source, targetConversationId: target, scope, ownerConversationId: owner } = work
    if (current.id !== source && current.id !== target && current.id !== owner) continue
    if (scope && (scope.pluginId !== members?.pluginId || !members.directory.groups.some(g => g.id === scope.id && !g.archived)
      || members.get(target) !== scope.id
      || (current.id === source && members.get(source) !== scope.id))) continue
    const project = destination(work.targetScope, target, members)
    if (work.targetScope && !project) continue
    const incoming = !work.local && current.id === target
    const peerId = incoming ? source : target
    const worker = get(target)
    if (worker && isConversationArchived(worker)) continue
    const expected = scope ?? (incoming ? work.sourceScope : work.targetScope)
    const inScope = expected ? !!destination(expected, peerId, members) : (members ? members.get(peerId) === null : !get(peerId)?.hasGroupMembership)
    const candidate = inScope || !expected && current.id === source && (!members || members.get(peerId) !== undefined) ? get(peerId) : undefined
    const peer = candidate?.id === peerId && candidate.parentConversationId === undefined && !isConversationArchived(candidate)
      && (expected || current.id === source || !candidate.hasGroupMembership) ? candidate : undefined
    if (incoming && !peer && owner !== current.id) continue
    result.push({ relation: work, work, incoming, project: project?.label,
      peer: peer ?? current, restricted: peer && inScope ? restricted(current, peer, members) : true })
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
type Status = { label: string; tone: 'neutral' | 'accent' | 'ok' | 'warn' | 'err' }

export function monitorsRequest(task: Request, worker: ConversationSummary): boolean {
  if (task.requiresUser || task.executionFailed || task.phase && !['active', 'waiting', 'blocked'].includes(task.phase)) return false
  return worker.id === task.targetConversationId && !task.turnEnded && !!(task.scope || task.independent)
    && !!task.submissionId && worker.runSubmissionId === task.submissionId
    && (task.status === 'pending' || (task.status === 'blocked' && currentReport(task)?.automaticAsk === true))
}

export function requestStatus(task: Request, t: Text): Status {
  if (task.executionFailed) return { label: t('Execution failed', '执行失败'), tone: 'err' }
  if (task.requiresUser) return { label: t('Assign owner', '待指定负责人'), tone: 'warn' }
  if (task.status === 'failed' && task.phase === 'blocked') return { label: t('Dispatch failed', '委托失败'), tone: 'err' }
  if (task.phase && task.phase !== 'active') return phaseStatus(task.phase, t)
  switch (task.status) {
    case 'preparing': return { label: t('Preparing', '准备中'), tone: 'neutral' }
    case 'sending': return { label: t('Sending', '投递中'), tone: 'accent' }
    case 'failed': return { label: t('Dispatch failed', '委托失败'), tone: 'err' }
    case 'closed': return { label: t('Closed', '已结束'), tone: 'neutral' }
    case 'result': return phaseStatus(task.phase ?? 'review', t)
    case 'blocked':
      if (!currentReport(task)?.automaticAsk) return phaseStatus('blocked', t)
      break
  }
  if (task.phase && !task.turnEnded) return phaseStatus(task.phase, t)
  return { label: task.turnEnded ? t('Turn ended · Awaiting report', '本轮结束 · 等待回报') : t('Awaiting report', '等待回报'), tone: 'neutral' }
}
