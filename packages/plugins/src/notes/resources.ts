import { HelmxError, type HelmxHostApi, type PluginActionContext, type ResourceRef } from '@helmx/protocol'
import { NOTES_PLUGIN_ID } from './contracts.js'
import { noteResource } from './reference.js'
import { normalizeNoteRelPath } from './vault-path.js'
import { bindingChanged, type VaultBinding, type VaultRegistry } from './vault-registry.js'

export function vaultResource(binding: VaultBinding): ResourceRef {
  const root = [binding.nodeId, binding.id, binding.vaultDir, binding.bindingId]
  return { provider: NOTES_PLUGIN_ID, kind: 'vault', id: JSON.stringify(root) }
}

export function noteResourceChain(binding: VaultBinding, rawPath: string): readonly [ResourceRef, ResourceRef] {
  return [noteResource(binding, normalizeNoteRelPath(rawPath)), vaultResource(binding)]
}

// Suppress only a policy denial. Missing storage, broken policy and offline exact reads stay distinguishable.
export function canReadNote(host: Pick<HelmxHostApi, 'assertResourceAccess'>, binding: VaultBinding, path: string, conversationId?: number): boolean {
  try {
    host.assertResourceAccess(noteResourceChain(binding, path), 'read', conversationId)
    return true
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

export function assertNoteReceipt(registry: VaultRegistry, host: HelmxHostApi, resources: readonly ResourceRef[]): void {
  const root = resources[1]
  if (root?.provider !== NOTES_PLUGIN_ID || root.kind !== 'vault') bindingChanged()
  const parts: unknown = JSON.parse(root.id)
  if (!Array.isArray(parts) || parts.length !== 4 || !parts.every(v => typeof v === 'string' && v)) bindingChanged()
  const [nodeId, vaultId, vaultDir, bindingId] = parts
  const current = registry.resolveVaultBinding(vaultId, bindingId)
  if (current.nodeId !== nodeId || current.vaultDir !== vaultDir) bindingChanged()
  host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: nodeId }], 'read')
}

export function assertCurrentBinding(registry: VaultRegistry, binding: VaultBinding): void {
  const current = registry.resolveVaultBinding(binding.id, binding.bindingId)
  if (current.nodeId !== binding.nodeId || current.vaultDir !== binding.vaultDir) bindingChanged()
  registry.assertNodeOnline(current.nodeId)
}

export function noteAccessGuard(registry: VaultRegistry, binding: VaultBinding, path: string, context: PluginActionContext) {
  const { assertResourceAccess, signal } = context
  if (!assertResourceAccess) throw new HelmxError('resource_access_unavailable', 'Notes requires the host resource access guard', 503)
  const chain = noteResourceChain(binding, path)
  return (tick: 'read' | 'write') => {
    signal?.throwIfAborted()
    assertCurrentBinding(registry, binding)
    assertResourceAccess(chain, tick)
  }
}
