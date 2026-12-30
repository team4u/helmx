/**
 * Default + external Notes Vault registry and managed `notes` profile bootstrap.
 */
import { randomBytes } from 'node:crypto'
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
  readonly defaultBinding: PluginDocHandle<DefaultVaultBinding | null>
  readonly getConfig: () => NotesPluginConfig
}

export const newBindingId = () => randomBytes(16).toString('hex')
export interface DefaultVaultBinding { nodeId: string; vaultDir: string; bindingId: string }
export interface VaultBinding extends DefaultVaultBinding { id: string; label: string; isDefault: boolean }
export interface ResolvedVaultTarget extends VaultBinding { fs: ScopedNodeFs }

export function bindingChanged(): never {
  throw new HelmxError('resource_changed', 'Notes Vault binding changed. Select the note again.', 409)
}

export interface VaultRegistry {
  isNodeOnline(nodeId: string): boolean
  assertNodeOnline(nodeId: string): void
  verifyNodeRegisteredAndOnline(nodeId: string): void
  resolveDefaultVaultCoordinates(): Promise<{ nodeId: string; vaultDir: string }>
  ensureDefaultVaultSubdirsIfOnline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  bindings(): VaultBinding[]
  refreshDefaultBinding(): void
  resolveVaultBinding(rawVault?: string, expectedBindingId?: string): VaultBinding
  resolveVaultTarget(rawVault?: string, expectedBindingId?: string): Promise<ResolvedVaultTarget>
  probeVaultExistsWhenOnline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<{ online: boolean; exists: boolean }>
  listAllVaults(signal?: AbortSignal, visible?: (binding: VaultBinding) => boolean): Promise<NotesVaultInfo[]>
}

export function createVaultRegistry(deps: VaultRegistryDeps): VaultRegistry {
  const { dataDir, host, sourcesDoc, defaultBinding, getConfig } = deps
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

  const defaultCoordinates = (): { nodeId: string; vaultDir: string } => {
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

  const resolveDefaultVaultCoordinates = async () => defaultCoordinates()
  // A read-only action must never allocate an identity. Rotate on activation and config events only.
  const refreshDefaultBinding = () => {
    const current = defaultBinding.get()
    let coordinates: ReturnType<typeof defaultCoordinates>
    try { coordinates = defaultCoordinates() } catch (error) {
      if (!(error instanceof HelmxError && error.code === 'validation_error')) throw error
      // Keep the registration unusable until a valid configuration is supplied. Resolution reports the validation error.
      if (current) defaultBinding.set(null)
      return
    }
    const { nodeId, vaultDir } = coordinates
    if (current?.nodeId !== nodeId || current.vaultDir !== vaultDir) {
      defaultBinding.set({ nodeId, vaultDir, bindingId: newBindingId() })
    }
  }
  const resolveVaultBinding = (rawVault?: string, expectedBindingId?: string): VaultBinding => {
    const id = normalizeVaultIdParam(rawVault)
    if (id === NOTES_DEFAULT_VAULT_ID) {
      const { nodeId, vaultDir } = defaultCoordinates()
      const current = defaultBinding.get()
      if (!current || !/^[0-9a-f]{32}$/.test(current.bindingId) || current.nodeId !== nodeId || current.vaultDir !== vaultDir ||
          (expectedBindingId !== undefined && expectedBindingId !== current.bindingId)) bindingChanged()
      return { ...current, id, label: DEFAULT_VAULT_LABEL, isDefault: true }
    }
    const ext = findExternalVault(id)
    if (expectedBindingId !== undefined && expectedBindingId !== ext?.bindingId) bindingChanged()
    if (!ext) throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { vault: id })
    return { id, label: ext.label, nodeId: ext.nodeId, vaultDir: ext.path, bindingId: ext.bindingId, isDefault: false }
  }

  const bindings = (): VaultBinding[] => [resolveVaultBinding(), ...readVaultSources(sourcesDoc.get()).map(({ path, ...source }) => ({
    ...source, vaultDir: path, isDefault: false,
  }))]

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
    entry: NotesVaultSource & { isDefault: boolean },
    signal?: AbortSignal,
  ): Promise<NotesVaultInfo> => ({ ...entry, ...(await probeVaultExistsWhenOnline(entry.nodeId, entry.path, signal)) })

  return {
    isNodeOnline,
    assertNodeOnline,
    verifyNodeRegisteredAndOnline,
    resolveDefaultVaultCoordinates,
    ensureDefaultVaultSubdirsIfOnline,
    refreshDefaultBinding,
    bindings,
    resolveVaultBinding,
    async resolveVaultTarget(rawVault, expectedBindingId) {
      const binding = resolveVaultBinding(rawVault, expectedBindingId)
      assertNodeOnline(binding.nodeId)
      return { ...binding, fs: host.scopedFs({ nodeId: binding.nodeId, rootPath: binding.vaultDir }) }
    },
    probeVaultExistsWhenOnline,
    async listAllVaults(signal, visible) {
      const entries = bindings()
      return Promise.all((visible ? entries.filter(visible) : entries).map(({ vaultDir, ...entry }) => buildVaultInfo({ ...entry, path: vaultDir }, signal)))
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
