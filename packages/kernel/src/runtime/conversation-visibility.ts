import { AsyncLocalStorage } from 'node:async_hooks'
import { conversationResource, HelmxError, type ResourceRef } from '@helmx/protocol'
import type { PlatformServices } from '../platform-ports.js'
import type { PluginHost } from '../plugins/plugin-host.js'

// Maintenance must fail rather than interpret an incomplete inventory as proof of deletion.
// Timers spawned by a lifecycle hook must not inherit this requirement after the hook returns.
const inventory = new AsyncLocalStorage<{ active: boolean }>()
export function requireCompleteInventory<T>(operation: () => T): T {
  const state = { active: true }
  return inventory.run(state, () => {
    try {
      const result = operation()
      if (result instanceof Promise) return result.finally(() => { state.active = false }) as T
      state.active = false
      return result
    } catch (error) { state.active = false; throw error }
  })
}

/** One policy snapshot per query. Membership and authorization revisions fence all asynchronous reads. */
export function conversationVisibility(host: PluginHost, policy: PlatformServices['resourceAccess']) {
  const subjects = host.conversationQuerySubjects()
  const view = policy.readView(subjects)
  const membership = host.conversationMembershipRevision
  const complete = inventory.getStore()?.active === true
  const key = JSON.stringify([view.revision, view.unrestricted ? null : [subjects, membership], complete])
  const assertCurrent = () => {
    if (view.revision !== policy.revision) throw new HelmxError('resource_forbidden', 'Resource policy changed during the query', 403)
    if (membership !== host.conversationMembershipRevision) {
      throw new HelmxError('project_membership_conflict', 'Conversation membership changed during the query', 409)
    }
  }
  const canRead = (id: number) => {
    if (view.unrestricted) return true
    const chain: ResourceRef[] = [conversationResource(id)]
    const current = host.resolveConversationMembership(id)
    if (current) chain.push(current.owner)
    if (view.canRead(chain)) return true
    if (complete) throw new HelmxError('resource_forbidden', 'Operation requires a complete conversation inventory', 403)
    return false
  }
  return { key, canRead, assertCurrent, unrestricted: view.unrestricted }
}

export type ConversationVisibility = ReturnType<typeof conversationVisibility>
