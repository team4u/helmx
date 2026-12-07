/**
 * Default + external Notes Vault registry for one plugin instance.
 *
 * Resolves the default Vault coordinates from the managed `notes` Profile (remote node cwd,
 * local profile cwd, or the `<dataDir>/notes` fallback), mounts external Vaults from the durable
 * `sources` doc, and performs every node online / registered check, existence probe and subdir
 * creation through `ScopedNodeFs` / EnvFabric so remote paths never touch local `fs`.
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
  NOTES_PROFILE_ID,
  NOTES_VAULT_SUBDIRS,
  type NotesPluginConfig,
  type NotesSourcesDoc,
  type NotesVaultInfo,
} from './contracts.js'
import {
  normalizeVaultIdParam,
  readVaultSources,
  resolveVaultPathShape,
  validateAbsoluteDirPathForNode,
} from './sources.js'

const DEFAULT_VAULT_LABEL = 'Default Vault'

export type VaultRegistryHost = Pick<
  HelmxHostApi,
  'profiles' | 'nodeIpc' | 'executionEnv' | 'scopedFs'
>

export interface VaultRegistryDeps {
  /** Plugin data dir; the default Vault fallback lives at `<dataDir>/notes`. */
  readonly dataDir: string
  readonly host: VaultRegistryHost
  /** Durable external Vault registrations (`ctx.doc(NOTES_SOURCES_DOC)`). */
  readonly sourcesDoc: PluginDocHandle<NotesSourcesDoc>
  /** Current plugin config; `vaultDir` overrides the default Vault directory. */
  readonly getConfig: () => NotesPluginConfig
}

export interface ResolvedVaultTarget {
  id: string
  label: string
  nodeId: string
  vaultDir: string
  isDefault: boolean
  autoCommit: boolean
  fs: ScopedNodeFs
}

export interface VaultAutoCommitTarget {
  nodeId: string
  vaultDir: string
  autoCommit: boolean
}

export interface VaultRegistry {
  /** `'local'` is always online; remote nodes consult `nodeIpc.isOnline`. */
  isNodeOnline(nodeId: string): boolean
  /** `409 node_offline` when a remote node is currently offline. */
  assertNodeOnline(nodeId: string): void
  /** `404` for unregistered compute nodes (when the host lists nodes), else `409 node_offline`. */
  verifyNodeRegisteredAndOnline(nodeId: string): void
  /** Synchronous check whether a Vault currently has auto-commit enabled (`true` for default Vault). */
  isVaultAutoCommitEnabled(vaultId: string): boolean
  /** Non-throwing coordinates + policy lookup for background auto-commit (returns `undefined` when unlinked or unconfigured). */
  resolveVaultAutoCommitTarget(vaultId: string): Promise<VaultAutoCommitTarget | undefined>
  /** Local fallback directory of the default Vault (config override, `<dataDir>/notes`, or profile-dir derived). */
  resolveDefaultVaultDir(): Promise<string>
  /** `(nodeId, vaultDir)` of the default Vault: the managed profile cwd when set, else the local fallback. */
  resolveDefaultVaultCoordinates(): Promise<{ nodeId: string; vaultDir: string }>
  ensureLocalVaultSubdirs(vaultDir: string): Promise<void>
  /** Lazily ensure the default vault root & subdirs exist when its host node is online. */
  ensureDefaultVaultSubdirsIfOnline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  resolveVaultTarget(rawVault?: string): Promise<ResolvedVaultTarget>
  probeVaultExistsWhenOnline(
    nodeId: string,
    vaultDir: string,
    signal?: AbortSignal,
  ): Promise<{ online: boolean; exists: boolean }>
  listAllVaults(signal?: AbortSignal): Promise<NotesVaultInfo[]>
}

export function createVaultRegistry(deps: VaultRegistryDeps): VaultRegistry {
  const { dataDir, host, sourcesDoc, getConfig } = deps

  const getConfiguredVaultDir = (): string | undefined => {
    const raw = getConfig().vaultDir
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }

  const isNodeOnline = (nodeId: string): boolean => {
    if (nodeId === 'local') return true
    return host.nodeIpc.isOnline(nodeId)
  }

  const assertNodeOnline = (nodeId: string): void => {
    if (!isNodeOnline(nodeId)) {
      throw new HelmxError(
        'node_offline',
        `Node '${nodeId}' is offline; cannot access Notes Vault`,
        409,
        { nodeId },
      )
    }
  }

  const verifyNodeRegisteredAndOnline = (nodeId: string): void => {
    if (nodeId === 'local') return
    const listedNodes = host.nodeIpc.listNodes?.()
    if (listedNodes !== undefined) {
      const found = listedNodes.find((n) => n.id === nodeId)
      if (found === undefined) {
        throw new HelmxError('not_found', `Compute node '${nodeId}' is not registered`, 404, {
          nodeId,
        })
      }
      if (!found.online || !host.nodeIpc.isOnline(nodeId)) {
        throw new HelmxError(
          'node_offline',
          `Compute node '${nodeId}' is offline; cannot mount Notes Vault`,
          409,
          { nodeId },
        )
      }
      return
    }
    assertNodeOnline(nodeId)
  }

  const resolveDefaultVaultDir = async (): Promise<string> => {
    const configured = getConfiguredVaultDir() ?? ''
    if (configured !== '') {
      if (!path.isAbsolute(configured)) {
        throw new HelmxError(
          'validation_error',
          `Configured vaultDir must be an absolute path: '${configured}'`,
          400,
          { vaultDir: configured },
        )
      }
      return path.resolve(configured)
    }

    // Standard Hub layout: ctx.dataDir = <dataDir>/plugins/<encodedPluginId> -> <dataDir>/notes
    if (path.basename(path.dirname(dataDir)) === 'plugins') {
      return path.resolve(dataDir, '..', '..', 'notes')
    }

    // Secondary check: derive <dataDir>/notes from profiles.directory('notes') = <dataDir>/profiles/notes
    try {
      const profileDir = await host.profiles.directory(NOTES_PROFILE_ID)
      if (path.basename(path.dirname(profileDir)) === 'profiles') {
        return path.resolve(profileDir, '..', '..', 'notes')
      }
    } catch {
      // Ignore when profiles.directory is unwired in isolated unit harnesses.
    }

    // Safe isolated fallback inside ctx.dataDir (never writes outside temp test roots).
    return path.join(dataDir, 'notes')
  }

  const resolveDefaultVaultCoordinates = async (): Promise<{ nodeId: string; vaultDir: string }> => {
    const profile = await host.profiles.get(NOTES_PROFILE_ID)
    const nodeId = profile?.nodeId?.trim() || 'local'
    const profileCwd = profile?.cwd?.trim()
    if (nodeId !== 'local') {
      if (profileCwd === undefined || profileCwd === '') {
        throw new HelmxError(
          'validation_error',
          `Notes profile '${NOTES_PROFILE_ID}' on remote node '${nodeId}' has no cwd configured`,
          400,
          { nodeId, profileId: NOTES_PROFILE_ID },
        )
      }
      const nodePlatform = host.nodeIpc.nodePlatform?.(nodeId)
      const { normalizedPath } = validateAbsoluteDirPathForNode(profileCwd, nodeId, nodePlatform)
      return { nodeId, vaultDir: normalizedPath }
    }
    if (profileCwd !== undefined && profileCwd !== '') {
      return { nodeId: 'local', vaultDir: path.resolve(profileCwd) }
    }
    const fallbackDir = await resolveDefaultVaultDir()
    return { nodeId: 'local', vaultDir: fallbackDir }
  }

  const ensureLocalVaultSubdirs = async (vaultDir: string): Promise<void> => {
    await mkdir(vaultDir, { recursive: true })
    await Promise.all(
      NOTES_VAULT_SUBDIRS.map((sub) => mkdir(path.join(vaultDir, sub), { recursive: true })),
    )
  }

  const ensureDefaultVaultSubdirsIfOnline = async (
    nodeId: string,
    vaultDir: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!isNodeOnline(nodeId)) return
    if (nodeId === 'local') {
      await ensureLocalVaultSubdirs(vaultDir)
      return
    }
    const env = host.executionEnv(nodeId, vaultDir)
    const { BACKGROUND_CONTEXT, withAbortSignal } = await import('@earendil-works/chord/context')
    const execCtx =
      signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    const shape = resolveVaultPathShape(nodeId, vaultDir, host.nodeIpc.nodePlatform?.(nodeId))
    const rules = pathRulesForShape(shape)
    await env.createDir(vaultDir, { recursive: true }, execCtx)
    await Promise.all(
      NOTES_VAULT_SUBDIRS.map((sub) =>
        env.createDir(rules.join(vaultDir, sub), { recursive: true }, execCtx),
      ),
    )
  }

  const isVaultAutoCommitEnabled = (vaultId: string): boolean => {
    if (vaultId === NOTES_DEFAULT_VAULT_ID) return true
    const external = readVaultSources(sourcesDoc.get()).find((v) => v.id === vaultId)
    return external?.autoCommit === true
  }

  const resolveVaultAutoCommitTarget = async (
    vaultId: string,
  ): Promise<VaultAutoCommitTarget | undefined> => {
    if (vaultId === NOTES_DEFAULT_VAULT_ID) {
      try {
        const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
        return { nodeId, vaultDir, autoCommit: true }
      } catch {
        return undefined
      }
    }
    const external = readVaultSources(sourcesDoc.get()).find((v) => v.id === vaultId)
    if (external === undefined) return undefined
    return {
      nodeId: external.nodeId,
      vaultDir: external.path,
      autoCommit: external.autoCommit === true,
    }
  }

  const resolveVaultTarget = async (rawVault?: string): Promise<ResolvedVaultTarget> => {
    const vaultId = normalizeVaultIdParam(rawVault)
    if (vaultId === NOTES_DEFAULT_VAULT_ID) {
      const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
      assertNodeOnline(nodeId)
      return {
        id: NOTES_DEFAULT_VAULT_ID,
        label: DEFAULT_VAULT_LABEL,
        nodeId,
        vaultDir,
        isDefault: true,
        autoCommit: true,
        fs: host.scopedFs({ nodeId, rootPath: vaultDir }),
      }
    }
    const external = readVaultSources(sourcesDoc.get()).find((v) => v.id === vaultId)
    if (external === undefined) {
      throw new HelmxError(
        'not_found',
        `Notes Vault '${vaultId}' is not registered`,
        404,
        { vault: vaultId },
      )
    }
    assertNodeOnline(external.nodeId)
    return {
      id: external.id,
      label: external.label,
      nodeId: external.nodeId,
      vaultDir: external.path,
      isDefault: false,
      autoCommit: external.autoCommit === true,
      fs: host.scopedFs({ nodeId: external.nodeId, rootPath: external.path }),
    }
  }

  const probeVaultExistsWhenOnline = async (
    nodeId: string,
    vaultDir: string,
    signal?: AbortSignal,
  ): Promise<{ online: boolean; exists: boolean }> => {
    const online = isNodeOnline(nodeId)
    if (!online || vaultDir.trim() === '') {
      return { online, exists: false }
    }
    try {
      await host.scopedFs({ nodeId, rootPath: vaultDir }).canonicalRoot(signal)
      return { online: true, exists: true }
    } catch {
      return { online: true, exists: false }
    }
  }

  const listAllVaults = async (signal?: AbortSignal): Promise<NotesVaultInfo[]> => {
    const profile = await host.profiles.get(NOTES_PROFILE_ID)
    const defaultNodeId = profile?.nodeId?.trim() || 'local'
    let defaultPath = ''
    if (defaultNodeId !== 'local') {
      defaultPath = profile?.cwd?.trim() ?? ''
    } else {
      const coords = await resolveDefaultVaultCoordinates()
      defaultPath = coords.vaultDir
    }
    const defaultProbe = await probeVaultExistsWhenOnline(defaultNodeId, defaultPath, signal)
    const defaultEntry: NotesVaultInfo = {
      id: NOTES_DEFAULT_VAULT_ID,
      label: DEFAULT_VAULT_LABEL,
      nodeId: defaultNodeId,
      path: defaultPath,
      isDefault: true,
      exists: defaultProbe.exists,
      online: defaultProbe.online,
      autoCommit: true,
    }

    const externalSources = readVaultSources(sourcesDoc.get())
    const externalEntries = await Promise.all(
      externalSources.map(async (src): Promise<NotesVaultInfo> => {
        const probe = await probeVaultExistsWhenOnline(src.nodeId, src.path, signal)
        return {
          id: src.id,
          label: src.label,
          nodeId: src.nodeId,
          path: src.path,
          isDefault: false,
          exists: probe.exists,
          online: probe.online,
          autoCommit: src.autoCommit === true,
        }
      }),
    )

    return [defaultEntry, ...externalEntries]
  }

  return {
    isNodeOnline,
    assertNodeOnline,
    verifyNodeRegisteredAndOnline,
    isVaultAutoCommitEnabled,
    resolveVaultAutoCommitTarget,
    resolveDefaultVaultDir,
    resolveDefaultVaultCoordinates,
    ensureLocalVaultSubdirs,
    ensureDefaultVaultSubdirsIfOnline,
    resolveVaultTarget,
    probeVaultExistsWhenOnline,
    listAllVaults,
  }
}
