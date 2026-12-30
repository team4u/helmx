import { computeCrossOsPosixRelative, HelmxError, type HelmxHostApi, type PluginActionContext, type ResourceRef, type ResourceTick } from '@helmx/protocol'
import { NOTES_PLUGIN_ID } from './contracts.js'
import { noteResource } from './reference.js'
import { normalizeAssetRelPath, normalizeNoteRelPath } from './vault-path.js'
import { bindingChanged, type VaultBinding, type VaultRegistry } from './vault-registry.js'
import { resolveVaultPathShape } from './sources.js'

export const nodeResource = (id: string): ResourceRef => ({ provider: 'core:nodes', kind: 'node', id })
type VaultCoordinates = Pick<VaultBinding, 'nodeId' | 'id' | 'vaultDir' | 'bindingId'>
const coordinates = (binding: VaultCoordinates) => [binding.nodeId, binding.id, binding.vaultDir, binding.bindingId]
export const vaultResource = (binding: VaultCoordinates): ResourceRef => ({
  provider: NOTES_PLUGIN_ID, kind: 'vault', id: JSON.stringify(coordinates(binding)),
})

export function noteResourceChain(binding: VaultBinding, rawPath: string): readonly [ResourceRef, ResourceRef] {
  return [noteResource(binding, normalizeNoteRelPath(rawPath)), vaultResource(binding)]
}

export function assetResourceChain(binding: VaultBinding, rawPath: string): readonly [ResourceRef, ResourceRef] {
  const path = normalizeAssetRelPath(rawPath, { allowAnyVaultFolder: true })
  return [{ provider: NOTES_PLUGIN_ID, kind: 'asset', id: JSON.stringify([...coordinates(binding), path]) }, vaultResource(binding)]
}

export type AssertAccess = NonNullable<PluginActionContext['assertResourceAccess']>
export function requireAccess(context: PluginActionContext): AssertAccess {
  if (!context.assertResourceAccess) throw new HelmxError('resource_access_unavailable', 'Notes requires the host resource access guard', 503)
  return context.assertResourceAccess
}

export function canAccess(check: () => void): boolean {
  try { check(); return true } catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

// A path import can also address an existing note or attachment. Check its source independently of the destination.
export function checkImportPath(registry: VaultRegistry, check: AssertAccess, nodeId: string, absolutePath: string): () => void {
  const shape = resolveVaultPathShape(nodeId, absolutePath)
  const roots = registry.bindings().filter(v => v.nodeId === nodeId)
  const sources = roots.flatMap(binding => {
    const path = computeCrossOsPosixRelative(binding.vaultDir, absolutePath, shape)
    if (!path) return []
    const chain = /\.md$/i.test(path) ? noteResourceChain(binding, path) : assetResourceChain(binding, path)
    return [{ binding, chain }]
  })
  return () => {
    check([nodeResource(nodeId)], 'read')
    for (const { binding, chain } of sources) {
      assertCurrentBinding(registry, binding)
      check(chain, 'read')
    }
  }
}

export function assertNoteReceipt(registry: VaultRegistry, host: HelmxHostApi, resources: readonly ResourceRef[], verified?: Set<string>): void {
  const root = resources.at(-1)
  if (root?.provider !== NOTES_PLUGIN_ID || root.kind !== 'vault') bindingChanged()
  if (verified?.has(root.id)) return
  const parts: unknown = JSON.parse(root.id)
  if (!Array.isArray(parts) || parts.length !== 4 || !parts.every(v => typeof v === 'string' && v)) bindingChanged()
  const [nodeId, vaultId, vaultDir, bindingId] = parts
  const current = registry.resolveVaultBinding(vaultId, bindingId)
  if (current.nodeId !== nodeId || current.vaultDir !== vaultDir) bindingChanged()
  host.assertResourceAccess([nodeResource(nodeId)], 'read')
  verified?.add(root.id)
}

export function vaultAccess(registry: VaultRegistry, target: VaultBinding, check: AssertAccess, signal?: AbortSignal) {
  const assert = (chain: readonly ResourceRef[], tick: ResourceTick) => {
    signal?.throwIfAborted()
    assertCurrentBinding(registry, target)
    check(chain, tick)
  }
  return {
    node: () => assert([nodeResource(target.nodeId)], 'read'),
    vault: (tick: ResourceTick) => assert([vaultResource(target)], tick),
    canReadNote: (path: string) => canAccess(() => assert(noteResourceChain(target, path), 'read')),
    canReadAsset: (path: string) => canAccess(() => assert(assetResourceChain(target, path), 'read')),
    note: (path: string, tick: ResourceTick) => assert(noteResourceChain(target, path), tick),
    asset: (path: string, tick: ResourceTick) => assert(assetResourceChain(target, path), tick),
  }
}
export type VaultAccess = ReturnType<typeof vaultAccess>

// Suppress only a policy denial. Missing storage, broken policy and offline exact reads stay distinguishable.
export function canReadNote(host: Pick<HelmxHostApi, 'assertResourceAccess'>, binding: VaultBinding, path: string, conversationId?: number): boolean {
  return canAccess(() => host.assertResourceAccess(noteResourceChain(binding, path), 'read', conversationId))
}

export function assertCurrentBinding(registry: VaultRegistry, binding: VaultBinding): void {
  const current = registry.resolveVaultBinding(binding.id, binding.bindingId)
  if (current.nodeId !== binding.nodeId || current.vaultDir !== binding.vaultDir) bindingChanged()
  registry.assertNodeOnline(current.nodeId)
}

export function noteAccessGuard(registry: VaultRegistry, binding: VaultBinding, path: string, context: PluginActionContext) {
  const assertResourceAccess = requireAccess(context)
  const chain = noteResourceChain(binding, path)
  return (tick: 'read' | 'write') => {
    context.signal?.throwIfAborted()
    assertCurrentBinding(registry, binding)
    assertResourceAccess(chain, tick)
  }
}
