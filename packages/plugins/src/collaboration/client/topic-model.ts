import { isConversationArchived, type GroupMembershipDirectory, type GroupMembershipLookup } from '@helmx/plugin-client'
import type { ProjectDirectory } from '../../projects/contracts.ts'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { DiscussionTopic } from '../topics.ts'
export type { DiscussionTopic }
export type Directory = Pick<ProjectDirectory, 'groups' | 'revision'> & GroupMembershipDirectory
export type Membership = { pluginId: string; directory: Directory; get: GroupMembershipLookup; doc: string }
type BranchRelation = DiscussionTopic
export type Branch<T extends BranchRelation = BranchRelation> = { relation: T; peer: ConversationSummary; incoming: boolean; project?: string; restricted?: true }
export type Inbound = Branch<DiscussionTopic>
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
