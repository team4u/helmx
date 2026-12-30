/** Structural ports between kernel `PluginHost` and external plugin management (`@helmx/plugin-build`). */
import type { LocalizedText } from './locale.js'
import type { PluginBuildProvider } from './plugin-build.js'
import type {
  PluginDiagnosticError,
  PluginDoctorReport,
  PluginInstallResult,
  PluginPackageRecord,
  PluginReloadResult,
  PluginRemoveResult,
  PluginRescanResult,
  PluginSummary,
  PluginUpdateResult,
} from './plugin-dto.js'
import type { PluginManifestProjection } from './plugin-manifest.js'
import type { PluginDefinition } from './plugin.js'

/** Host contract generation, independent of the Helmx and plugin release versions. */
export const PLUGIN_SDK_VERSION = 1 as const

/** Inclusive SDK generations supported by an external plugin's static entry manifest. */
export interface PluginSdkRange {
  readonly min: number
  readonly max: number
}

export interface PluginPackagesConfigPort {
  get(): Promise<Record<string, unknown>>
  updateBy(mutate: (current: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>>
}

export interface PluginRegisterFailedSpec {
  id: string
  name?: LocalizedText
  description?: LocalizedText
  version?: string
  error: PluginDiagnosticError
}

export interface PluginDoctorHost {
  register(definition: PluginDefinition, options: { enabled: false; onManifestProjected: (manifest: PluginManifestProjection) => void }): Promise<void>
  list(): PluginSummary[]
  dispose(): Promise<void>
}

export type PluginDoctorHostFactory = (dataDir: string) => PluginDoctorHost

export interface PluginManagementHost {
  register(definition: PluginDefinition, options?: { enabled?: boolean; isolateFailure?: boolean; tsRoot?: string }): Promise<void>
  registerFailed(spec: PluginRegisterFailedSpec): void
  unregister(pluginId: string, options?: { force?: boolean; skipInUse?: boolean }): Promise<void>
  enable(pluginId: string): Promise<void>
  list(): PluginSummary[]
  notifyPluginChanged(pluginId: string): void
  assertPluginUpdateIdle(pluginId: string): void
  purgePluginPersistentData(pluginId: string): Promise<void>
  createDoctorHost(dataDir: string): PluginDoctorHost
}

export type PluginDoctorTarget = { dir: string } | { id: string }

export interface PluginManagementPort {
  load(): Promise<void>
  scan(): Promise<string[]>
  rescan(): Promise<PluginRescanResult>
  reload(pluginId: string, options?: { doctor?: boolean }): Promise<PluginReloadResult>
  doctor(target: PluginDoctorTarget): Promise<PluginDoctorReport>
  install(source: string, options?: { enable?: boolean }): Promise<PluginInstallResult>
  update(pluginId: string, options?: { source?: string }): Promise<PluginUpdateResult>
  remove(pluginId: string): Promise<PluginRemoveResult>
  getRecord(pluginId: string): PluginPackageRecord | undefined
  listRecords(): PluginPackageRecord[]
  findSourceDir(pluginId: string): Promise<string | undefined>
}

export interface PluginManagementContext {
  dataDir: string
  cwd: string
  config: PluginPackagesConfigPort
  host: PluginManagementHost
  buildProvider?: PluginBuildProvider
}

export type PluginManagementProvider = (context: PluginManagementContext) => PluginManagementPort
