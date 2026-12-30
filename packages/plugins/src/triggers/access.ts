import { HelmxError, type HelmxHostApi, type HelmxPluginContext, type ResourceDelegation, type ResourceTick } from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
import { WORKFLOW_PLUGIN_ID } from '../workflow/reference-model.js'
import { TRIGGERS_PLUGIN_ID, type TriggerKind, type TriggerTargetState } from './contracts.js'
import { bindWorkflow } from './workflow.js'

export interface StoredTrigger extends TriggerTargetState {
  id: string
  delegation?: ResourceDelegation
}

export function assertTriggerAccess(host: HelmxHostApi, kind: TriggerKind, id: string, tick: ResourceTick) {
  host.assertResourceAccess([{ provider: TRIGGERS_PLUGIN_ID, kind, id }], tick)
}

function guardTarget(host: HelmxHostApi, target: TriggerTargetState, tick: 'read' | 'run') {
  const guards: Array<() => void> = []
  const preset = target.workflowPresetId
  if (preset !== undefined) {
    const check = () => host.assertResourceAccess([{ provider: WORKFLOW_PLUGIN_ID, kind: 'preset', id: preset }], tick)
    check()
    guards.push(check)
  }
  for (const id of [target.targetConversationId, target.dedicatedConversationId, target.replyToConversationId]) {
    if (id === undefined) continue
    if (tick === 'run') guards.push(host.guardConversationAccess(id, 'send'))
    guards.push(host.guardConversationAccess(id, tick))
  }
  return () => { for (const check of guards) check() }
}

export function assertReadable(host: HelmxHostApi, kind: TriggerKind, row: StoredTrigger) {
  assertTriggerAccess(host, kind, row.id, 'read')
  guardTarget(host, row, 'read')
}

export function visibleTriggers<T extends StoredTrigger>(host: HelmxHostApi, kind: TriggerKind, rows: T[], caller?: number): T[] {
  const filter = () => rows.filter(row => canAccess(() => assertReadable(host, kind, row)))
  // Search providers can also be called directly with a conversation scope.
  return caller === undefined ? filter() : host.withDelegation({ subjects: [`agent:${caller}`], query: true }, filter)
}

export function triggerUsages<T extends StoredTrigger>(host: HelmxHostApi, kind: TriggerKind, rows: T[], label: (row: T) => string) {
  const visible = visibleTriggers(host, kind, rows)
  const usage = kind === 'cron' ? 'cron_job' : 'webhook_endpoint'
  const items = visible.map(row => ({ kind: usage, id: row.id, label: label(row) }))
  if (visible.length < rows.length) items.push({ kind: usage, id: '<restricted>', label: `Restricted ${kind} triggers in use` })
  return items
}

function requireDelegation(trigger: StoredTrigger): ResourceDelegation {
  const limit = trigger.delegation
  if (!limit || limit.query !== false || !Array.isArray(limit.subjects) || !limit.subjects.includes(`plugin:${TRIGGERS_PLUGIN_ID}`)) {
    throw new HelmxError('resource_forbidden', 'Missing or invalid trigger delegation', 403)
  }
  return limit
}

/** Rebinding may add restrictions. It must never replace the creator with a more privileged editor. */
export function authorizeTrigger(ctx: HelmxPluginContext, kind: TriggerKind, next: StoredTrigger, previous?: StoredTrigger, reauthorize = true): ResourceDelegation {
  const { host } = ctx
  assertTriggerAccess(host, kind, next.id, 'write')
  if (previous) assertReadable(host, kind, previous)
  const current = host.captureDelegation()
  const original = previous ? requireDelegation(previous) : current
  if (!reauthorize) return original
  if (original.allowActions && current.allowActions && original.conversationId !== current.conversationId) {
    throw new HelmxError('resource_forbidden', 'Conflicting trigger delegation scopes', 403)
  }
  return host.withDelegation(original, () => {
    assertTriggerAccess(host, kind, next.id, 'run')
    guardTarget(host, next, 'run')
    bindWorkflow(ctx, next)
    const { conversationId: _caller, ...limit } = host.captureDelegation()
    const conversationId = original.allowActions ? original.conversationId : current.conversationId ?? original.conversationId
    return conversationId === undefined ? limit : { ...limit, conversationId }
  })
}

export type RecheckDelivery = (resolvedId?: number) => void

export function withTriggerAccess<T>(host: HelmxHostApi, kind: TriggerKind, trigger: StoredTrigger, operation: (recheck: RecheckDelivery) => T): T {
  return host.withDelegation(requireDelegation(trigger), () => {
    assertTriggerAccess(host, kind, trigger.id, 'run')
    const checkTarget = guardTarget(host, trigger, 'run')
    let resolved: { id: number; check: () => void } | undefined
    return operation(resolvedId => {
      assertTriggerAccess(host, kind, trigger.id, 'run')
      checkTarget()
      if (resolvedId !== undefined && resolvedId !== trigger.targetConversationId && resolvedId !== trigger.dedicatedConversationId) {
        if (resolved?.id === resolvedId) resolved.check()
        else resolved = { id: resolvedId, check: guardTarget(host, { targetConversationId: resolvedId }, 'run') }
      }
    })
  })
}

/** Keep private configuration and the execution ceiling out of the global snapshot and SSE. */
export function triggerDocument<T>(ctx: HelmxPluginContext, name: string, initial: T) {
  const doc = ctx.doc(name, initial)
  const revision = ctx.doc(`${name}_revision`, 0, { public: true, durable: false })
  return {
    get: doc.get,
    set: doc.set,
    async flush() {
      await doc.flush()
      revision.update(n => n + 1)
    },
  }
}
