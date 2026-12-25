import { HelmxError, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { resolveTargetConversationId } from '../shared-helpers.js'
import type { ProjectStore } from './ports.js'

export function caller(id: number | undefined, context: PluginActionContext) {
  if (context.callerPrincipal && context.conversationId === undefined) throw new HelmxError('conversation_scope_violation', 'A scoped caller requires a bound conversation', 403)
  return resolveTargetConversationId(id, context)
}

export function member(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'membership'>, projectId: string, conversationId: number) {
  const conversation = ctx.host.getConversation(conversationId)
  if (conversation.parentConversationId !== undefined || store.membership(conversationId)?.projectId !== projectId) {
    throw new HelmxError('conversation_scope_violation', `Conversation #${conversationId} must be a top-level member of project ${projectId}`, 403)
  }
  return conversation
}
