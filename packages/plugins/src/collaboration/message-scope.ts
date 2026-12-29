import { isConversationArchived, type ConversationSummary, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import { isConsultation } from '../projects/visibility.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { hiddenMembership, sameScope, scopeProvider } from './contracts.js'
import type { Envelope } from './message-store.js'

export type MessageDirectory = ReturnType<typeof createMessageDirectory>
export function createMessageDirectory(ctx: HelmxPluginContext) {
  const get = (id: number) => getConversationOrUndefined(ctx.host, id)
  function resolveOwnerBinding(c: ConversationSummary) {
    if (isConsultation(c) || c.parentConversationId !== undefined || isConversationArchived(c)) return
    const { id } = c
    const provider = scopeProvider(ctx)
    const group = provider?.impl.resolve(id)
    if (group?.archived || (!group && (c.hasGroupMembership || hiddenMembership(ctx, id)))) return
    if (provider?.impl.rootScopeId(id) !== group?.id || (group && !provider?.impl.get(group.id))) return
    return { conversationId: id, ...(provider && group && { scope: { pluginId: provider.pluginId, id: group.id } }) }
  }
  function placement(id: number, scope?: DraftScope) {
    const c = get(id)
    if (!c) return 'deleted'
    const provider = scopeProvider(ctx, scope?.pluginId)
    if (c.parentConversationId !== undefined || isConsultation(c)) return 'moved'
    if (scope && !provider) return 'unavailable'
    const group = provider?.impl.rootScopeId(id)
    if (!group && !provider && (c.hasGroupMembership || hiddenMembership(ctx, id))) return 'unavailable'
    if (group !== scope?.id || (group && !provider?.impl.get(group))) return 'moved'
    return 'current'
  }
  function allowed(id: number, scope?: DraftScope) {
    const c = get(id)
    const binding = c && resolveOwnerBinding(c)
    return !!binding && sameScope(scope, binding.scope)
  }
  function visible(row: Envelope) {
    const a = placement(row.sourceConversationId, row.sourceScope)
    const b = placement(row.targetConversationId, row.targetScope)
    return (a === 'current' || a === 'deleted') && (b === 'current' || b === 'deleted')
  }
  return { get, placement, resolveOwnerBinding, allowed, visible }
}
