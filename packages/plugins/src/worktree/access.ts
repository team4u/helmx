import type { HelmxHostApi, ResourceTick } from '@helmx/protocol'
import { WORKTREE_PLUGIN_ID, type ManagedWorktreeRecord } from '../contracts.js'

export type AccessHost = Pick<HelmxHostApi, 'guardConversationAccess' | 'assertResourceAccess'>
export const worktrees = { provider: WORKTREE_PLUGIN_ID, kind: 'worktrees', id: 'all' }
export const worktreeChain = (id: string) => [{ provider: WORKTREE_PLUGIN_ID, kind: 'worktree', id }, worktrees]
export const node = (id: string) => ({ provider: 'core:nodes', kind: 'node', id })

// A bound worker has its own conversation. Detached trees and external executions only have the origin.
export function guardWorktree(host: AccessHost, record: Pick<ManagedWorktreeRecord, 'id' | 'nodeId' | 'conversationId'> & { parentConversationId?: number },
  tick: ResourceTick, nodeTick: 'read' | 'write' | 'run' = 'read', reader?: number) {
  const check = () => {
    host.assertResourceAccess(worktreeChain(record.id), tick, reader)
    host.assertResourceAccess([node(record.nodeId)], nodeTick, reader)
  }
  check()
  const id = record.conversationId ?? record.parentConversationId
  const recheck = id === undefined ? undefined : host.guardConversationAccess(id, 'read')
  return () => { check(); recheck?.() }
}
