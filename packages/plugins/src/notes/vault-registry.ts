/**
 * Default + external Notes Vault registry and managed `notes` profile bootstrap.
 */
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  pathRulesForShape,
  type HelmxHostApi,
  type PluginDocHandle,
  type ScopedNodeFs,
} from '@helmx/protocol'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_VAULT_SUBDIRS,
  type NotesPluginConfig,
  type NotesSourcesDoc,
  type NotesVaultInfo,
  type NotesVaultSource,
} from './contracts.js'
import { DEFAULT_NOTES_PROFILE_NAME, DEFAULT_NOTES_STARTERS, DEFAULT_NOTES_SYSTEM_MD } from './defaults.js'
import { normalizeVaultIdParam, readVaultSources, resolveVaultPathShape, validateAbsoluteDirPathForNode } from './sources.js'

const DEFAULT_VAULT_LABEL = 'Default Vault'

export type VaultRegistryHost = Pick<HelmxHostApi, 'nodeIpc' | 'executionEnv' | 'scopedFs'>
export interface VaultRegistryDeps {
  readonly dataDir: string
  readonly host: VaultRegistryHost
  readonly sourcesDoc: PluginDocHandle<NotesSourcesDoc>
  readonly getConfig: () => NotesPluginConfig
}
export interface ResolvedVaultTarget {
  id: string; label: string; nodeId: string; vaultDir: string; isDefault: boolean; fs: ScopedNodeFs
}
export interface VaultRegistry {
  isNodeOnline(nodeId: string): boolean
  assertNodeOnline(nodeId: string): void
  verifyNodeRegisteredAndOnline(nodeId: string): void
  resolveDefaultVaultCoordinates(): Promise<{ nodeId: string; vaultDir: string }>
  ensureDefaultVaultSubdirsIfOnline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  resolveVaultTarget(rawVault?: string): Promise<ResolvedVaultTarget>
  probeVaultExistsWhenOnline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<{ online: boolean; exists: boolean }>
  listAllVaults(signal?: AbortSignal): Promise<NotesVaultInfo[]>
}

export function createVaultRegistry(deps: VaultRegistryDeps): VaultRegistry {
  const { dataDir, host, sourcesDoc, getConfig } = deps
  const findExternalVault = (vaultId: string): NotesVaultSource | undefined =>
    readVaultSources(sourcesDoc.get()).find((v) => v.id === vaultId)
  const isNodeOnline = (nodeId: string): boolean => nodeId === 'local' || host.nodeIpc.isOnline(nodeId)
  const assertNodeOnline = (nodeId: string): void => {
    if (!isNodeOnline(nodeId)) {
      throw new HelmxError('node_offline', `Node '${nodeId}' is offline; cannot access Notes Vault`, 409, { nodeId })
    }
  }
  const verifyNodeRegisteredAndOnline = (nodeId: string): void => {
    if (nodeId === 'local') return
    const listedNodes = host.nodeIpc.listNodes?.()
    if (listedNodes !== undefined) {
      const found = listedNodes.find((n) => n.id === nodeId)
      if (!found) throw new HelmxError('not_found', `Compute node '${nodeId}' is not registered`, 404, { nodeId })
      if (!found.online || !host.nodeIpc.isOnline(nodeId)) {
        throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline; cannot mount Notes Vault`, 409, { nodeId })
      }
      return
    }
    assertNodeOnline(nodeId)
  }

  const resolveDefaultVaultCoordinates = async (): Promise<{ nodeId: string; vaultDir: string }> => {
    const { vaultNodeId: nodeId = 'local', vaultDir } = getConfig()
    const configured = vaultDir?.trim()
    if (!configured) {
      if (nodeId !== 'local') throw new HelmxError('validation_error', `Configure an absolute vaultDir for Notes on '${nodeId}'`, 400, { nodeId })
      // ctx.dataDir is <dataDir>/plugins/<pluginId>.
      return { nodeId, vaultDir: path.resolve(dataDir, '..', '..', 'notes') }
    }
    const platform = nodeId === 'local' ? process.platform : host.nodeIpc.nodePlatform?.(nodeId)
    return { nodeId, vaultDir: validateAbsoluteDirPathForNode(configured, nodeId, platform).normalizedPath }
  }

  const ensureLocalVaultSubdirs = async (vaultDir: string): Promise<void> => {
    await mkdir(vaultDir, { recursive: true })
    await Promise.all(NOTES_VAULT_SUBDIRS.map((sub) => mkdir(path.join(vaultDir, sub), { recursive: true })))
  }

  const ensureDefaultVaultSubdirsIfOnline = async (nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void> => {
    if (!isNodeOnline(nodeId)) return
    if (nodeId === 'local') { await ensureLocalVaultSubdirs(vaultDir); return }
    const env = host.executionEnv(nodeId, vaultDir)
    const { BACKGROUND_CONTEXT, withAbortSignal } = await import('@earendil-works/chord/context')
    const execCtx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    const rules = pathRulesForShape(resolveVaultPathShape(nodeId, vaultDir, host.nodeIpc.nodePlatform?.(nodeId)))
    await env.createDir(vaultDir, { recursive: true }, execCtx)
    await Promise.all(NOTES_VAULT_SUBDIRS.map((sub) => env.createDir(rules.join(vaultDir, sub), { recursive: true }, execCtx)))
  }

  const probeVaultExistsWhenOnline = async (nodeId: string, vaultDir: string, signal?: AbortSignal) => {
    const online = isNodeOnline(nodeId)
    if (!online || !vaultDir.trim()) return { online, exists: false }
    try {
      await host.scopedFs({ nodeId, rootPath: vaultDir }).canonicalRoot(signal)
      return { online: true, exists: true }
    } catch {
      return { online: true, exists: false }
    }
  }

  const buildVaultInfo = async (
    entry: { id: string; label: string; nodeId: string; path: string; isDefault: boolean },
    signal?: AbortSignal,
  ): Promise<NotesVaultInfo> => ({ ...entry, ...(await probeVaultExistsWhenOnline(entry.nodeId, entry.path, signal)) })

  return {
    isNodeOnline,
    assertNodeOnline,
    verifyNodeRegisteredAndOnline,
    resolveDefaultVaultCoordinates,
    ensureDefaultVaultSubdirsIfOnline,
    async resolveVaultTarget(rawVault) {
      const vaultId = normalizeVaultIdParam(rawVault)
      if (vaultId === NOTES_DEFAULT_VAULT_ID) {
        const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
        assertNodeOnline(nodeId)
        return { id: NOTES_DEFAULT_VAULT_ID, label: DEFAULT_VAULT_LABEL, nodeId, vaultDir, isDefault: true, fs: host.scopedFs({ nodeId, rootPath: vaultDir }) }
      }
      const ext = findExternalVault(vaultId)
      if (!ext) throw new HelmxError('not_found', `Notes Vault '${vaultId}' is not registered`, 404, { vault: vaultId })
      assertNodeOnline(ext.nodeId)
      return { id: ext.id, label: ext.label, nodeId: ext.nodeId, vaultDir: ext.path, isDefault: false, fs: host.scopedFs({ nodeId: ext.nodeId, rootPath: ext.path }) }
    },
    probeVaultExistsWhenOnline,
    async listAllVaults(signal) {
      const { nodeId: defaultNodeId, vaultDir: defaultPath } = await resolveDefaultVaultCoordinates()
      const entries = [
        { id: NOTES_DEFAULT_VAULT_ID, label: DEFAULT_VAULT_LABEL, nodeId: defaultNodeId, path: defaultPath, isDefault: true },
        ...readVaultSources(sourcesDoc.get()).map((s) => ({ id: s.id, label: s.label, nodeId: s.nodeId, path: s.path, isDefault: false })),
      ]
      return Promise.all(entries.map((entry) => buildVaultInfo(entry, signal)))
    },
  }
}

export async function bootstrapNotes(host: Pick<HelmxHostApi, 'profiles' | 'emitEvent'>, registry: VaultRegistry, signal: AbortSignal): Promise<void> {
  const { nodeId, vaultDir } = await registry.resolveDefaultVaultCoordinates()
  await registry.ensureDefaultVaultSubdirsIfOnline(nodeId, vaultDir, signal)
  const existing = await host.profiles.get(NOTES_PROFILE_ID)

  if (!existing) {
    await host.profiles.save({
      id: NOTES_PROFILE_ID,
      name: DEFAULT_NOTES_PROFILE_NAME,
      managedByPlugin: NOTES_PLUGIN_ID,
      starters: DEFAULT_NOTES_STARTERS.map((s) => ({ ...s })),
      system: DEFAULT_NOTES_SYSTEM_MD,
    })
    return
  }

  if (existing.managedByPlugin === NOTES_PLUGIN_ID) return

  const warningBody = `A custom profile named '${NOTES_PROFILE_ID}' already exists (not managed by ${NOTES_PLUGIN_ID}); builtin:notes kept your existing profile untouched.`
  console.warn(`[builtin:notes] ${warningBody}`)
  try {
    await host.emitEvent('notification', { type: 'notification', level: 'warning', title: 'Notes profile bootstrap skipped', body: warningBody })
  } catch {}
}
