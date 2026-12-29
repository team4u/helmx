import { HelmxError, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { resolveConversationTarget, resolveCallerConversationId } from '../shared-helpers.js'

export function caller(id: number | undefined, context: PluginActionContext) {
  if (context.callerPrincipal && context.conversationId === undefined) throw new HelmxError('conversation_scope_violation', 'A scoped caller requires a bound conversation', 403)
  return resolveCallerConversationId(id, context)
}

// A scoped token stays bound even when an action accepts an explicit business target.
export function memberId(id: number | undefined, context: PluginActionContext) {
  return context.callerPrincipal ? caller(id, context) : resolveConversationTarget(id, context)
}

export function topLevel(ctx: HelmxPluginContext, id: number) {
  const conversation = ctx.host.getConversation(id)
  if (conversation.parentConversationId !== undefined) throw new HelmxError('conversation_scope_violation', `Conversation #${id} must be top-level`, 403)
  return conversation
}
