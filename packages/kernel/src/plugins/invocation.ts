import { AsyncLocalStorage } from 'node:async_hooks'
import {
  HelmxError, RESOURCE_TICKS, resourceKey,
  type ResourceRef, type ResourceTick, type ResourceAccessPort,
} from '@helmx/protocol'
import type { ActionCallerIdentity } from './capability-registry/action-registry.js'

interface Invocation {
  readonly subjects: readonly string[]
  readonly allowActions?: ReadonlySet<string>
  readonly conversationId?: number
  readonly principal?: string
  readonly query: boolean
}

/** One host owns one asynchronous context. Only authenticated ingress can set a delegation ceiling. */
export class InvocationScope {
  private readonly calls = new AsyncLocalStorage<Invocation>()
  constructor(private readonly access: ResourceAccessPort) {}

  permits(pluginId: string, actionId: string): boolean {
    const allowed = this.calls.getStore()?.allowActions
    return !allowed || allowed.has(`${pluginId}.${actionId}`)
  }

  run<T>(caller: ActionCallerIdentity, conversationId: number | undefined, operation: (caller: ActionCallerIdentity, conversationId?: number) => T): T {
    const parent = this.calls.getStore()
    const principal = parent?.principal ?? caller.callerPrincipal
    const subjects = new Set(parent?.subjects)
    const scopeId = parent?.allowActions ? parent.conversationId : conversationId ?? parent?.conversationId
    if (caller.surface === 'plugin' && caller.callerPluginId) subjects.add(`plugin:${caller.callerPluginId}`)
    if (caller.surface === 'http' && caller.authKind !== 'process' && !parent) subjects.add('user:owner')
    if (conversationId !== undefined && caller.authKind !== 'user') subjects.add(`agent:${conversationId}`)
    if (caller.authKind === 'process' && principal) subjects.add(principal.startsWith('plugin:') ? principal : `service:${principal}`)
    const query = parent?.query === true || caller.intent === 'query'
    const allowActions = caller.allowActions === undefined ? parent?.allowActions
      : new Set(caller.allowActions.filter(id => !parent?.allowActions || parent.allowActions.has(id)))
    const effective = { ...caller, callerPrincipal: principal, ...(query && { intent: 'query' as const }) }
    return this.calls.run({ subjects: [...subjects], allowActions, principal, conversationId: scopeId, query }, () => operation(effective, scopeId))
  }

  assertAction(pluginId: string, actionId: string): void {
    if (!this.permits(pluginId, actionId)) {
      throw new HelmxError('process_token_action_forbidden', 'Action is outside the original delegation', 403, { pluginId, actionId })
    }
  }

  assertAccess(chain: readonly ResourceRef[], tick: ResourceTick, conversationId?: number): void {
    if (!this.access) throw new HelmxError('platform_unavailable', 'Resource policy unavailable', 503)
    if (!Array.isArray(chain) || !chain.length || !RESOURCE_TICKS.includes(tick) || new Set(chain.map(resourceKey)).size !== chain.length) {
      throw new HelmxError('invalid_resource', 'Invalid resource access request', 400)
    }
    const subjects = new Set(this.calls.getStore()?.subjects)
    if (conversationId !== undefined) subjects.add(`agent:${conversationId}`)
    if (!subjects.size) {
      if (this.calls.getStore()) throw new HelmxError('resource_forbidden', 'Missing invocation identity', 403)
      subjects.add('service:host')
    }
    for (const subject of subjects) this.access.assertAccess(subject, chain, tick)
  }
}
