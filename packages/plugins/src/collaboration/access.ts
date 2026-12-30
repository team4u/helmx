import { conversationResource, type DraftScope, type HelmxPluginContext, type PluginActionContext, type ResourceRef, type ResourceTick } from '@helmx/protocol'
import { isConversationNotFoundError } from '../shared-helpers.js'
import { actionResource, canAccess } from '../resource-access.js'
import type { ConversationExecution } from '../contracts.js'
import type { Envelope } from './message-store.js'

export function guard(ctx: HelmxPluginContext, ...targets: [number, ResourceTick][]) {
  const checks = targets.map(([id, tick]) => ctx.host.guardConversationAccess(id, tick))
  return (): undefined => { for (const check of checks) check() }
}

// Journal replay can read an action result without calling its handler.
export function receiptResource<T>(ctx: HelmxPluginContext, kind: string, tick: ResourceTick,
  identify: (input: T, context: PluginActionContext) => string, read: (id: string) => void) {
  const binding = actionResource(ctx.pluginId, kind, tick, identify)
  function assertCurrent(resources: readonly ResourceRef[]) { read(resources[0]!.id) }
  return { ...binding, assertCurrent, resolve(input: T, context: PluginActionContext) {
    const refs = binding.resolve(input, context)
    if (context.readResult) assertCurrent(refs)
    return refs
  } }
}

export function assertInstance(ctx: HelmxPluginContext, kind: string, id: string, tick: ResourceTick) {
  ctx.host.assertResourceAccess([{ provider: ctx.pluginId, kind, id }], tick)
}

// Deleted peers still have shared history. Keep their original project in the authorization chain.
export function guardParticipant(ctx: HelmxPluginContext, id: number, scope: DraftScope | undefined, tick: ResourceTick) {
  try { return ctx.host.guardConversationAccess(id, tick) }
  catch (error) {
    if (!isConversationNotFoundError(error) || !scope) throw error
    const check = () => ctx.host.assertResourceAccess([conversationResource(id), { provider: scope.pluginId, kind: 'project', id: scope.id }], tick)
    check()
    return check
  }
}

export function guardMessage(ctx: HelmxPluginContext, row: Envelope, tick: ResourceTick = 'read') {
  const instance = () => {
    assertInstance(ctx, 'message', row.messageId, tick)
    if (row.replyTo) assertInstance(ctx, 'message', row.replyTo, 'read')
    if (row.rootMessageId !== row.messageId && row.rootMessageId !== row.replyTo) assertInstance(ctx, 'message', row.rootMessageId, 'read')
  }
  instance()
  const ids = new Map<number, DraftScope | undefined>([[row.sourceConversationId, row.sourceScope], [row.targetConversationId, row.targetScope]])
  if (row.sentByConversationId) ids.set(row.sentByConversationId, row.sourceScope)
  if (row.replyConversationId) ids.set(row.replyConversationId, row.replyScope)
  for (const evidence of row.evidence ?? []) ids.set(evidence.conversationId, row.sourceScope)
  const checks = Array.from(ids, ([id, scope]) => guardParticipant(ctx, id, scope, 'read'))
  return () => { instance(); for (const check of checks) check() }
}

export function readable(ctx: HelmxPluginContext, row: Envelope) {
  return canAccess(() => guardMessage(ctx, row))
}

export function readableExecution(ctx: HelmxPluginContext, run: ConversationExecution) {
  return canAccess(() => {
    if (run.source?.conversationId) ctx.host.guardConversationAccess(run.source.conversationId, 'read')
    for (const id of run.childConversationIds ?? []) ctx.host.guardConversationAccess(id, 'read')
  })
}
