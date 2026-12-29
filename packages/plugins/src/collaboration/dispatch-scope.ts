import { isConversationArchived, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import { isConsultation } from '../projects/visibility.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { hiddenMembership, sameScope, scopeProvider } from './contracts.js'
import type { Work } from './work-ledger.js'

export const assignedOwner = (task: Work) => task.takeover?.conversationId ?? task.sourceConversationId
// A takeover can explicitly choose an independent owner even when the source was scoped.
export const assignedScope = (task: Work) => task.takeover ? task.takeover.scope : task.scope ?? task.sourceScope
export type DispatchScope = ReturnType<typeof createDispatchScope>

export function createDispatchScope(ctx: HelmxPluginContext) {
  const { host } = ctx
  const exists = (id: number) => !!getConversationOrUndefined(host, id)
  // A scoped conversation can move or its group can disappear while the ledger is offline.
  function placement(task: Work) {
    for (const [scope, cid] of [
      [task.scope ?? task.sourceScope, task.sourceConversationId],
      [task.scope ?? task.targetScope, task.targetConversationId],
    ] as const) {
      // The source remains provenance only after handover. Its deletion or move cannot revoke the new owner's work.
      if (task.takeover && cid === task.sourceConversationId && cid !== task.targetConversationId) continue
      if (!scope) {
        const other = task.sourceScope ?? task.targetScope
        const member = getConversationOrUndefined(host, cid)
        // Dispatch without a directory also pins both endpoints to no project.
        if (member) {
          const provider = scopeProvider(ctx, other?.pluginId)?.impl
          if (provider?.rootScopeId(cid)) return 'moved'
          if (member.hasGroupMembership || hiddenMembership(ctx, cid)) return 'unavailable'
        }
        continue
      }
      const provider = scopeProvider(ctx, scope.pluginId)?.impl
      // Only the active directory can prove that a conversation moved.
      if (!provider) return 'unavailable'
      if (!provider.get(scope.id) || (exists(cid) && provider.resolve(cid)?.id !== scope.id)) return 'moved'
    }
    return 'current'
  }
  function resolveOwnerBinding(c: ConversationSummary) {
    if (isConsultation(c) || c.parentConversationId !== undefined || isConversationArchived(c)) return
    const { id } = c
    const provider = scopeProvider(ctx)
    const group = provider?.impl.resolve(id)
    if (group?.archived || (!group && (c.hasGroupMembership || hiddenMembership(ctx, id)))) return
    if (provider?.impl.rootScopeId(id) !== group?.id || (group && !provider?.impl.get(group.id))) return
    return { conversationId: id, ...(provider && group && { scope: { pluginId: provider.pluginId, id: group.id } }) }
  }
  function ownerBinding(id: number) {
    const c = getConversationOrUndefined(host, id)
    return c && resolveOwnerBinding(c)
  }
  function recipient(task: Work) {
    if (!allowed(task)) return
    const binding = ownerBinding(assignedOwner(task))
    if (binding && sameScope(binding.scope, assignedScope(task))) return binding.conversationId
  }
  const allowed = (task: Work) => placement(task) === 'current'
  return { exists, placement, ownerBinding, resolveOwnerBinding, recipient, allowed }
}
