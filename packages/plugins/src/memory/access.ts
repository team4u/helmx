import { assertProfileId, HelmxError, type HelmxHostApi, type ResourceRef, type ResourceTick } from '@helmx/protocol'
import { DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID } from '../projects/navigation.js'
import { canAccess } from '../resource-access.js'

export const MEMORY_PLUGIN_ID = 'builtin:memory' as const

// Profile IDs cannot contain ':'. Never use the composite key as a path component.
const PREFIX = 'project:'
export const PROJECT_ID_PATTERN = `^(?:${DEFAULT_PROJECT_ID}|[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$`
export const validId = new RegExp(PROJECT_ID_PATTERN)
export function projectKey(id: string): string {
  if (!validId.test(id)) throw new HelmxError('validation_error', 'Expected a valid project ID', 400)
  return PREFIX + id
}
export const projectIdOf = (key: string): string | undefined => key.startsWith(PREFIX) ? key.slice(PREFIX.length) : undefined

export function memoryChain(key: string): ResourceRef[] {
  const id = projectIdOf(key)
  if (!id) assertProfileId(key)
  return [
    { provider: MEMORY_PLUGIN_ID, kind: 'memory', id: id ? key : `profile:${key}` },
    id ? { provider: PROJECTS_PLUGIN_ID, kind: 'project', id } : { provider: 'core:profiles', kind: 'profile', id: key },
  ]
}

export const schedule = [{ provider: MEMORY_PLUGIN_ID, kind: 'memory', id: 'schedule' }] as const

export function visible<T>(resolve: () => T): T | undefined {
  let result: T | undefined
  canAccess(() => { result = resolve() })
  return result
}

export function memoryAccess(host: HelmxHostApi) {
  return {
    check(key: string, tick: ResourceTick, agent?: number) {
      host.assertResourceAccess(memoryChain(key), tick, agent)
    },
    guardConversation: host.guardConversationAccess,
    // Hooks and ACP context builders can run outside an action invocation.
    forAgent<T>(conversationId: number, operation: () => T) {
      const limit = host.captureDelegation()
      return host.withDelegation({ ...limit, subjects: [...limit.subjects, `agent:${conversationId}`] }, operation)
    },
    // The lock queue and a deferred backlog run may outlive the invoking hook.
    bind<T>(operation: () => T) {
      const delegation = host.captureDelegation()
      return () => host.withDelegation(delegation, operation)
    },
  }
}

export type MemoryAccess = ReturnType<typeof memoryAccess>
export type Guard = () => void
export function assertSameScope(expected: string, current: string) {
  if (expected !== current) throw new HelmxError('resource_changed', 'Memory scope changed during execution', 409)
}
