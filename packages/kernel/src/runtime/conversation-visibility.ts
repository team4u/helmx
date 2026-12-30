import { AsyncLocalStorage } from 'node:async_hooks'
import { conversationResource, HelmxError, type ResourceRef } from '@helmx/protocol'
import type { PlatformServices } from '../platform-ports.js'
import type { PluginHost } from '../plugins/plugin-host.js'

// Maintenance must fail rather than interpret an incomplete inventory as proof of deletion.
// Timers spawned by a lifecycle hook must not inherit this requirement after the hook returns.
export class ConversationInventory {
  private readonly scope = new AsyncLocalStorage<{ active: boolean }>()

  get required() { return this.scope.getStore()?.active === true }

  run<T>(operation: () => T): T {
    const state = { active: true }
    const finish = () => { state.active = false }
    try {
      const result = this.scope.run(state, operation)
      if (result instanceof Promise) return result.finally(finish) as T
      finish()
      return result
    } catch (error) { finish(); throw error }
  }
}

/** One policy snapshot per query. Membership and authorization revisions fence all asynchronous reads. */
export function conversationVisibility(host: PluginHost, policy: PlatformServices['resourceAccess'], requireComplete = false) {
  const subjects = host.conversationQuerySubjects()
  const view = policy.readView(subjects)
  const membership = host.conversationMembershipRevision
  const complete = requireComplete || host.inventory.required
  const key = JSON.stringify([view.revision, view.unrestricted ? null : [subjects, membership], complete])
  const assertCurrent = () => {
    if (view.revision !== policy.revision) throw new HelmxError('resource_forbidden', 'Resource policy changed during the query', 403)
    if (membership !== host.conversationMembershipRevision) {
      throw new HelmxError('project_membership_conflict', 'Conversation membership changed during the query', 409)
    }
  }
  const chainFor = (id: number) => {
    const chain: ResourceRef[] = [conversationResource(id)]
    const current = host.resolveConversationMembership(id)
    if (current) chain.push(current.owner)
    return chain
  }
  const canRead = (id: number) => {
    if (view.unrestricted || view.canRead(chainFor(id))) return true
    if (complete) throw new HelmxError('resource_forbidden', 'Operation requires a complete conversation inventory', 403)
    return false
  }
  // Unrestricted is a property of this snapshot only. A later delivery may have a narrower policy.
  const record = host.conversationQueryRecorder()
  const disclosed = new Set<number>()
  const disclose = record && ((id: number | undefined) => {
    if (id === undefined || disclosed.has(id)) return
    record(chainFor(id))
    disclosed.add(id)
  })
  return { key, canRead, assertCurrent, disclose, unrestricted: view.unrestricted }
}

export type ConversationVisibility = ReturnType<typeof conversationVisibility>
