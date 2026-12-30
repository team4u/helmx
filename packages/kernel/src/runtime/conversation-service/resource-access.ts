import { HelmxError, conversationResource, resourceKey, type MaybePromise, type ResourceTick } from '@helmx/protocol'
import type { PluginHost } from '../../plugins/plugin-host.js'
import type { ConversationService } from '../conversation-service.js'

type ResourceHost = Pick<PluginHost, 'resolveConversationMembership' | 'assertResourceAccess'>

export function createConversationReader(conversations: Pick<ConversationService, 'guardConversationRead'>) {
  return async <T>(id: number, load: () => MaybePromise<T>) => {
    const assertRead = conversations.guardConversationRead(id)
    const result = await load()
    assertRead()
    return result
  }
}

/** Pin ownership across awaits. Always authorize the current chain before reporting a stale handle. */
export function guardConversationAccess(host: ResourceHost, id: number, ticks: readonly ResourceTick[], expectedGeneration?: number) {
  if (expectedGeneration !== undefined && (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1)) {
    throw new HelmxError('validation_error', 'expectedMembershipGeneration must be a positive safe integer', 400)
  }
  const target = conversationResource(id)
  const resolve = () => {
    const current = host.resolveConversationMembership(id)
    if (current && (!Number.isSafeInteger(current.generation) || current.generation < 1 ||
        !Number.isSafeInteger(current.rootConversationId) || current.rootConversationId < 1)) {
      throw new HelmxError('invalid_conversation_membership', `Invalid membership for conversation #${id}`, 500)
    }
    const chain = current ? [target, current.owner] : [target]
    for (const tick of ticks) {
      if (tick === 'run') host.assertResourceAccess(chain, tick, id)
      else host.assertResourceAccess(chain, tick)
    }
    return current && { ...current, key: resourceKey(current.owner) }
  }
  const initial = resolve()
  const conflict = () => new HelmxError('project_membership_conflict', `Project membership of conversation #${id} has changed`, 409)
  if (expectedGeneration !== undefined && expectedGeneration !== initial?.generation) throw conflict()
  return () => {
    const current = resolve()
    if (current?.provider !== initial?.provider || current?.key !== initial?.key || current?.rootConversationId !== initial?.rootConversationId ||
        current?.generation !== initial?.generation) throw conflict()
  }
}
