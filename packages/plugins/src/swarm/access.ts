import { nodeResource, type HelmxHostApi, type ResourceTick } from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
import { worktreeChain } from '../worktree/access.js'
import { SWARM_PLUGIN_ID, isExternalSender, type BoardPost, type CollabGroupRecord, type CollabGroupRuntime, type GroupMemberState } from './contracts.js'

type Host = Pick<HelmxHostApi, 'guardConversationAccess' | 'assertResourceAccess'>
type Group = Pick<CollabGroupRecord, 'id' | 'coordinatorConversationId'>
type Member = Pick<GroupMemberState, 'conversationId' | 'name' | 'nodeId' | 'worktreeId'>
export const allGroups = { provider: SWARM_PLUGIN_ID, kind: 'groups', id: 'all' }
export const groupChain = (id: string) => [{ provider: SWARM_PLUGIN_ID, kind: 'group', id }, allGroups]
export const memberChain = (groupId: string, name: string) => [
  { provider: SWARM_PLUGIN_ID, kind: 'member', id: `${groupId}:${name}` }, ...groupChain(groupId),
]

export function guardGroup(host: Host, group: Group, tick: ResourceTick, conversationTick: ResourceTick = 'read') {
  const check = () => host.assertResourceAccess(groupChain(group.id), tick)
  check()
  const conversation = host.guardConversationAccess(group.coordinatorConversationId, conversationTick)
  return () => { check(); conversation() }
}

export function guardMember(host: Host, groupId: string, member: Member, tick: ResourceTick, conversationTick: ResourceTick = tick) {
  const check = () => {
    host.assertResourceAccess(memberChain(groupId, member.name), tick)
    host.assertResourceAccess([nodeResource(member.nodeId)], tick === 'run' ? 'run' : 'read')
    if (member.worktreeId) host.assertResourceAccess(worktreeChain(member.worktreeId), tick === 'run' ? 'run' : 'read')
  }
  check()
  const conversation = host.guardConversationAccess(member.conversationId, conversationTick)
  return () => { check(); conversation() }
}

export function readableMember(host: Host, groupId: string, member: Member) {
  return canAccess(() => { guardMember(host, groupId, member, 'read') })
}

export function postReader(host: Host, group: CollabGroupRecord, findMember: CollabGroupRuntime['findMember']) {
  // Limit the cache to this synchronous page. The next read must see policy changes.
  const visible = new Map<string, boolean>()
  const mayRead = (name: string) => {
    if (name === 'coordinator' || name === 'system' || isExternalSender(name)) return true
    if (!visible.has(name)) {
      const member = findMember(group, name)
      visible.set(name, member ? readableMember(host, group.id, member) : canAccess(() => host.assertResourceAccess(memberChain(group.id, name), 'read')))
    }
    return visible.get(name)
  }
  return (post: BoardPost) => mayRead(post.from) && post.resolvedTargets.every(mayRead)
}

export function readableWorktree(host: Host, group: CollabGroupRecord, findMember: CollabGroupRuntime['findMember'], tree: { memberName: string; worktreeId: string; nodeId: string }) {
  const member = findMember(group, tree.memberName)
  if (member) return readableMember(host, group.id, { ...member, worktreeId: tree.worktreeId, nodeId: tree.nodeId })
  return canAccess(() => {
    host.assertResourceAccess(memberChain(group.id, tree.memberName), 'read')
    host.assertResourceAccess(worktreeChain(tree.worktreeId), 'read')
    host.assertResourceAccess([nodeResource(tree.nodeId)], 'read')
  })
}

export function readableGroup(host: Host, group: Group) {
  return canAccess(() => { guardGroup(host, group, 'read') })
}
