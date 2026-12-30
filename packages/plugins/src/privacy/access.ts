import { createHash } from 'node:crypto'
import {
  ContentProtectionRejection, HelmxError, conversationResource,
  type ContentRequestScope, type ContentUse, type HelmxHostApi, type ResourceRef,
} from '@helmx/protocol'
import { PRIVACY_PLUGIN_ID } from './contracts.js'

export const rules = [{ provider: PRIVACY_PLUGIN_ID, kind: 'rules', id: 'all' }] as const
export const historyChain = (id: number) => [
  { provider: PRIVACY_PLUGIN_ID, kind: 'history', id: String(id) }, conversationResource(id),
]

function guard(check: () => void) {
  try { check() } catch (error) {
    if (error instanceof HelmxError) {
      throw new ContentProtectionRejection(error.code, 'Cannot release protected values for this operation.', error.status)
    }
    throw error
  }
}

export function privacyAccess(host: HelmxHostApi) {
  function release(id: number | undefined, destination: () => void) {
    const limit = host.captureDelegation()
    const values: ResourceRef[] = [{ provider: PRIVACY_PLUGIN_ID, kind: 'values', id: id === undefined ? 'unscoped' : String(id) }]
    if (id !== undefined) values.push(conversationResource(id))
    let membership: (() => void) | undefined
    const check = () => guard(() => host.withDelegation(limit, () => {
      if (id !== undefined) {
        if (membership) membership()
        else membership = host.guardConversationAccess(id, 'run')
      }
      host.assertResourceAccess(values, 'send', id)
      destination()
    }))
    return { subject: JSON.stringify(limit), check }
  }
  return {
    model({ conversationId, provider }: ContentRequestScope) {
      return release(conversationId, () => {
        host.assertResourceAccess([{ provider: 'core:models', kind: 'provider', id: provider }], 'send', conversationId)
      }).check
    },
    use({ conversationId, nodeId, target }: ContentUse) {
      const node = { provider: 'core:nodes', kind: 'node', id: nodeId }
      const tick = target.kind === 'file' ? 'write' : 'run'
      // Never put a path or shell source in a policy key or rejection.
      const coordinates = target.kind === 'file' ? [nodeId, target.path] : [nodeId, target.cwd, target.command]
      const id = createHash('sha256').update(JSON.stringify(coordinates)).digest('hex')
      const operation = { provider: PRIVACY_PLUGIN_ID, kind: target.kind, id }
      return release(conversationId, () => {
        host.assertResourceAccess([node], tick, conversationId)
        host.assertResourceAccess([operation, node], tick, conversationId)
      })
    },
  }
}

export type PrivacyAccess = ReturnType<typeof privacyAccess>
