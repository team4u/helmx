import { AsyncLocalStorage } from 'node:async_hooks'
import {
  HelmxError, RESOURCE_TICKS, resourceKey, delegationOrigins,
  type ResourceRef, type ResourceTick, type ResourceAccessPort, type ResourceDelegation, type ReceiptRead,
} from '@helmx/protocol'
import type { ActionCallerIdentity } from './capability-registry/action-registry.js'

type RecordAccess = (chain: readonly ResourceRef[], subjects: readonly string[]) => void

interface Invocation {
  readonly record?: RecordAccess
  readonly transfers?: { provider: string; roots: Set<number> }
  readonly subjects: readonly string[]
  readonly allowActions?: ReadonlySet<string>
  readonly conversationId?: number
  readonly additionalOrigins?: readonly number[]
  readonly targetId?: number
  readonly principal?: string
  readonly query: boolean
}

/** One host owns one asynchronous context. Only authenticated ingress can set a delegation ceiling. */
export class InvocationScope {
  private readonly calls = new AsyncLocalStorage<Invocation>()
  constructor(private readonly access: ResourceAccessPort) {}

  capture(pluginId: string): ResourceDelegation {
    const scope = this.calls.getStore()
    const subjects = new Set(scope?.subjects)
    subjects.add(`plugin:${pluginId}`)
    return { subjects: [...subjects], query: scope?.query ?? false,
      ...(scope?.allowActions && { allowActions: [...scope.allowActions] }),
      ...(scope?.principal && { principal: scope.principal }),
      ...delegationOrigins(scope) }
  }

  readSubjects(): readonly string[] {
    return this.calls.getStore()?.subjects ?? ['service:host']
  }

  /** Batch queries authorize through a policy snapshot and record only the rows they disclose. */
  readRecorder() {
    const scope = this.calls.getStore()
    const record = scope?.record
    if (scope && record) return (chain: readonly ResourceRef[]) => record(chain, scope.subjects)
  }

  permits(pluginId: string, actionId: string): boolean {
    const allowed = this.calls.getStore()?.allowActions
    return !allowed || allowed.has(`${pluginId}.${actionId}`)
  }

  /** Only a journaled call collects evidence. Detached tasks cannot append after the sink closes. */
  journal<T>(provider: string, describe: (chain: readonly ResourceRef[], subjects: readonly string[]) => ReceiptRead,
    operation: (take: () => readonly ReceiptRead[]) => Promise<T>, afterTransfer: (read: ReceiptRead) => ReceiptRead): Promise<T> {
    const current = this.calls.getStore()
    if (!current) throw new HelmxError('resource_forbidden', 'Missing receipt identity', 403)
    let reads: Map<string, ReceiptRead> | undefined = new Map()
    const record: RecordAccess = (chain, subjects) => {
      if (!reads) return
      const key = JSON.stringify([chain.map(resourceKey), subjects])
      if (!reads.has(key)) reads.set(key, describe(chain, subjects))
      current.record?.(chain, subjects)
    }
    const transfers = { provider, roots: new Set<number>() }
    const take = () => {
      if (!reads) throw new HelmxError('resource_changed', 'Receipt already recorded', 409)
      const snapshot = [...reads.values()]
      reads = undefined
      return snapshot.map(read => read.membership && transfers.roots.has(read.membership.root) ? afterTransfer(read) : read)
    }
    return this.calls.run({ ...current, record, transfers }, () => operation(take)).finally(() => { reads = undefined })
  }

  recordTransfer(provider: string, root: number) {
    const transfers = this.calls.getStore()?.transfers
    if (transfers?.provider === provider) transfers.roots.add(root)
  }

  run<T>(caller: ActionCallerIdentity, conversationId: number | undefined, operation: (caller: ActionCallerIdentity, conversationId?: number) => T, ceiling?: ResourceDelegation): T {
    const parent = this.calls.getStore()
    const principal = parent?.principal ?? caller.callerPrincipal ?? ceiling?.principal
    if (ceiling !== undefined && (!ceiling || caller.surface !== 'plugin' || !Array.isArray(ceiling.subjects) || !ceiling.subjects.length ||
        !ceiling.subjects.every(s => typeof s === 'string' && s.length > 0) || typeof ceiling.query !== 'boolean' ||
        (ceiling.allowActions !== undefined && (!Array.isArray(ceiling.allowActions) || !ceiling.allowActions.every(a => typeof a === 'string'))) ||
        (ceiling.conversationId !== undefined && (!Number.isSafeInteger(ceiling.conversationId) || ceiling.conversationId < 1)) ||
        (ceiling.additionalOrigins !== undefined && (!Array.isArray(ceiling.additionalOrigins) || ceiling.conversationId === undefined ||
          !ceiling.additionalOrigins.every(id => Number.isSafeInteger(id) && id > 0))) ||
        (ceiling.principal !== undefined && (typeof ceiling.principal !== 'string' || !ceiling.principal || principal !== ceiling.principal)))) {
      throw new HelmxError('resource_forbidden', 'Invalid or conflicting delegation', 403)
    }
    const subjects = new Set(parent?.subjects)
    for (const subject of ceiling?.subjects ?? []) subjects.add(subject)
    // A relay can select a peer for a plugin action, while the original caller still owns the delegation.
    const origins = parent || ceiling ? delegationOrigins(ceiling, parent) : { conversationId }
    const targetId = conversationId ?? ceiling?.conversationId ?? parent?.targetId ?? origins.conversationId
    if (caller.surface === 'plugin' && caller.callerPluginId) subjects.add(`plugin:${caller.callerPluginId}`)
    if (caller.surface === 'http' && caller.authKind !== 'process' && !parent) subjects.add('user:owner')
    if (conversationId !== undefined && caller.authKind !== 'user') subjects.add(`agent:${conversationId}`)
    if (caller.authKind === 'process' && principal) subjects.add(principal.startsWith('plugin:') ? principal : `service:${principal}`)
    // The host's own verified process handle has neither an agent nor a restricted grant.
    if (!parent && caller.authKind === 'process' && !principal && conversationId === undefined && !caller.allowActions) subjects.add('service:host')
    const query = parent?.query === true || caller.intent === 'query' || ceiling?.query === true
    let allowActions = parent?.allowActions
    for (const limit of [caller.allowActions, ceiling?.allowActions]) {
      if (limit) allowActions = new Set(limit.filter(id => !allowActions || allowActions.has(id)))
    }
    const effective = { ...caller, callerPrincipal: principal, originConversationId: origins.conversationId, additionalOrigins: origins.additionalOrigins, ...(query && { intent: 'query' as const }) }
    return this.calls.run({ subjects: [...subjects], allowActions, principal, ...origins, targetId, query, record: parent?.record, transfers: parent?.transfers }, () => operation(effective, targetId))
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
    if (tick === 'read' || tick === 'write') this.calls.getStore()?.record?.(chain, [...subjects])
  }
}
