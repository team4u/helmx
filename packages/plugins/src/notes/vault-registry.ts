/**
 * Default + external Notes Vault registry and managed `notes` profile bootstrap.
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  pathRulesForShape,
  type HelmxHostApi,
  type PluginDocHandle,
  type ScopedNodeFs,
} from '@helmx/protocol'
import type { VaultAutoCommit } from './auto-commit.js'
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

export type VaultRegistryHost = Pick<HelmxHostApi, 'profiles' | 'nodeIpc' | 'executionEnv' | 'scopedFs'>
export interface VaultRegistryDeps {
  readonly dataDir: string
  readonly host: VaultRegistryHost
  readonly sourcesDoc: PluginDocHandle<NotesSourcesDoc>
  readonly getConfig: () => NotesPluginConfig
}
export interface ResolvedVaultTarget {
  id: string; label: string; nodeId: string; vaultDir: string; isDefault: boolean; autoCommit: boolean; fs: ScopedNodeFs
}
export interface VaultAutoCommitTarget { nodeId: string; vaultDir: string; autoCommit: boolean }
export interface VaultRegistry {
  isNodeOnline(nodeId: string): boolean
  assertNodeOnline(nodeId: string): void
  verifyNodeRegisteredAndOnline(nodeId: string): void
  isVaultAutoCommitEnabled(vaultId: string): boolean
  resolveVaultAutoCommitTarget(vaultId: string): Promise<VaultAutoCommitTarget | undefined>
  resolveDefaultVaultDir(): Promise<string>
  resolveDefaultVaultCoordinates(): Promise<{ nodeId: string; vaultDir: string }>
  ensureLocalVaultSubdirs(vaultDir: string): Promise<void>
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

  const resolveDefaultVaultDir = async (): Promise<string> => {
    const configured = typeof getConfig().vaultDir === 'string' ? getConfig().vaultDir!.trim() : ''
    if (configured) {
      if (!path.isAbsolute(configured)) {
        throw new HelmxError('validation_error', `Configured vaultDir must be an absolute path: '${configured}'`, 400, { vaultDir: configured })
      }
      return path.resolve(configured)
    }
    if (path.basename(path.dirname(dataDir)) === 'plugins') return path.resolve(dataDir, '..', '..', 'notes')
    try {
      const profileDir = await host.profiles.directory(NOTES_PROFILE_ID)
      if (path.basename(path.dirname(profileDir)) === 'profiles') return path.resolve(profileDir, '..', '..', 'notes')
    } catch {}
    return path.join(dataDir, 'notes')
  }

  const resolveDefaultVaultCoordinates = async (): Promise<{ nodeId: string; vaultDir: string }> => {
    const profile = await host.profiles.get(NOTES_PROFILE_ID)
    const nodeId = profile?.nodeId?.trim() || 'local'
    const profileCwd = profile?.cwd?.trim()
    if (nodeId !== 'local') {
      if (!profileCwd) {
        throw new HelmxError('validation_error', `Notes profile '${NOTES_PROFILE_ID}' on remote node '${nodeId}' has no cwd configured`, 400, {
          nodeId, profileId: NOTES_PROFILE_ID,
        })
      }
      const { normalizedPath } = validateAbsoluteDirPathForNode(profileCwd, nodeId, host.nodeIpc.nodePlatform?.(nodeId))
      return { nodeId, vaultDir: normalizedPath }
    }
    return { nodeId: 'local', vaultDir: profileCwd ? path.resolve(profileCwd) : await resolveDefaultVaultDir() }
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
    entry: { id: string; label: string; nodeId: string; path: string; isDefault: boolean; autoCommit: boolean },
    signal?: AbortSignal,
  ): Promise<NotesVaultInfo> => ({ ...entry, ...(await probeVaultExistsWhenOnline(entry.nodeId, entry.path, signal)) })

  return {
    isNodeOnline,
    assertNodeOnline,
    verifyNodeRegisteredAndOnline,
    isVaultAutoCommitEnabled: (vaultId) => vaultId === NOTES_DEFAULT_VAULT_ID || findExternalVault(vaultId)?.autoCommit === true,
    async resolveVaultAutoCommitTarget(vaultId) {
      if (vaultId === NOTES_DEFAULT_VAULT_ID) {
        try { return { ...(await resolveDefaultVaultCoordinates()), autoCommit: true } } catch { return undefined }
      }
      const ext = findExternalVault(vaultId)
      return ext ? { nodeId: ext.nodeId, vaultDir: ext.path, autoCommit: ext.autoCommit === true } : undefined
    },
    resolveDefaultVaultDir,
    resolveDefaultVaultCoordinates,
    ensureLocalVaultSubdirs,
    ensureDefaultVaultSubdirsIfOnline,
    async resolveVaultTarget(rawVault) {
      const vaultId = normalizeVaultIdParam(rawVault)
      if (vaultId === NOTES_DEFAULT_VAULT_ID) {
        const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
        assertNodeOnline(nodeId)
        return { id: NOTES_DEFAULT_VAULT_ID, label: DEFAULT_VAULT_LABEL, nodeId, vaultDir, isDefault: true, autoCommit: true, fs: host.scopedFs({ nodeId, rootPath: vaultDir }) }
      }
      const ext = findExternalVault(vaultId)
      if (!ext) throw new HelmxError('not_found', `Notes Vault '${vaultId}' is not registered`, 404, { vault: vaultId })
      assertNodeOnline(ext.nodeId)
      return { id: ext.id, label: ext.label, nodeId: ext.nodeId, vaultDir: ext.path, isDefault: false, autoCommit: ext.autoCommit === true, fs: host.scopedFs({ nodeId: ext.nodeId, rootPath: ext.path }) }
    },
    probeVaultExistsWhenOnline,
    async listAllVaults(signal) {
      const profile = await host.profiles.get(NOTES_PROFILE_ID)
      const defaultNodeId = profile?.nodeId?.trim() || 'local'
      const defaultPath = defaultNodeId !== 'local' ? (profile?.cwd?.trim() ?? '') : (await resolveDefaultVaultCoordinates()).vaultDir
      const entries = [
        { id: NOTES_DEFAULT_VAULT_ID, label: DEFAULT_VAULT_LABEL, nodeId: defaultNodeId, path: defaultPath, isDefault: true, autoCommit: true },
        ...readVaultSources(sourcesDoc.get()).map((s) => ({ id: s.id, label: s.label, nodeId: s.nodeId, path: s.path, isDefault: false, autoCommit: s.autoCommit === true })),
      ]
      return Promise.all(entries.map((entry) => buildVaultInfo(entry, signal)))
    },
  }
}

export async function bootstrapNotesProfile(deps: {
  readonly host: Pick<HelmxHostApi, 'profiles' | 'readOnlyGitHistory' | 'emitEvent'>
  readonly registry: Pick<VaultRegistry, 'resolveDefaultVaultDir' | 'ensureLocalVaultSubdirs' | 'ensureDefaultVaultSubdirsIfOnline' | 'isNodeOnline'>
  readonly autoCommit: Pick<VaultAutoCommit, 'commitBaseline'>
}): Promise<void> {
  const { host, registry, autoCommit } = deps
  const defaultVaultDir = await registry.resolveDefaultVaultDir()
  const existing = await host.profiles.get(NOTES_PROFILE_ID)

  if (!existing) {
    const isBrandNewDir = !existsSync(defaultVaultDir)
    await registry.ensureLocalVaultSubdirs(defaultVaultDir)
    if (isBrandNewDir) {
      try {
        await host.readOnlyGitHistory.initRepo('local', defaultVaultDir)
        await autoCommit.commitBaseline('local', defaultVaultDir)
      } catch {}
    }
    await host.profiles.save({
      id: NOTES_PROFILE_ID,
      name: DEFAULT_NOTES_PROFILE_NAME,
      nodeId: 'local',
      cwd: defaultVaultDir,
      managedByPlugin: NOTES_PLUGIN_ID,
      starters: DEFAULT_NOTES_STARTERS.map((s) => ({ ...s })),
      system: DEFAULT_NOTES_SYSTEM_MD,
    })
    return
  }

  if (existing.managedByPlugin === NOTES_PLUGIN_ID) {
    const existingNodeId = existing.nodeId?.trim() || 'local'
    const effectiveCwd = existing.cwd?.trim()
    if (existingNodeId === 'local') {
      if (!effectiveCwd || path.resolve(effectiveCwd) === path.resolve(defaultVaultDir)) {
        await registry.ensureLocalVaultSubdirs(defaultVaultDir)
      }
    } else if (effectiveCwd && registry.isNodeOnline(existingNodeId)) {
      await registry.ensureDefaultVaultSubdirsIfOnline(existingNodeId, effectiveCwd).catch(() => undefined)
    }
    return
  }

  const warningBody = `A custom profile named '${NOTES_PROFILE_ID}' already exists (not managed by ${NOTES_PLUGIN_ID}); builtin:notes kept your existing profile untouched.`
  console.warn(`[builtin:notes] ${warningBody}`)
  try {
    await host.emitEvent('notification', { type: 'notification', level: 'warning', title: 'Notes profile bootstrap skipped', body: warningBody })
  } catch {}
}
