/**
 * External plugin management ports: the structural contracts between the generic plugin host
 * (`@helmx/kernel` `PluginHost`) and the external plugin management implementation
 * (`@helmx/plugin-build`: `<dataDir>/installed-plugins` scanning/loading, doctor, hot reload,
 * and npm/git/local package install / update / remove).
 *
 * Dependency rule: the management side never imports `@helmx/kernel`; it drives the live host
 * exclusively through `PluginManagementHost`, and `KernelRuntime` consumes the management
 * implementation exclusively through `PluginManagementPort` (injected by the composition root).
 *
 * Zero `node:*`, zero `@earendil-works/pi-*`, zero `typebox` dependencies.
 */
import type { PluginBuildProvider } from './plugin-build.js'
import type { LocalizedText } from './locale.js'
import type {
  PluginDiagnosticError,
  PluginDoctorReport,
  PluginInstallResult,
  PluginPackageRecord,
  PluginRemoveResult,
  PluginReloadResult,
  PluginRescanResult,
  PluginSummary,
  PluginUpdateResult,
} from './plugin-dto.js'
import type { PluginManifestProjection } from './plugin-manifest.js'
import type { PluginDefinition } from './plugin.js'

/**
 * Minimal config read/write port required by the install record store (`config.json` `pluginPackages`).
 * Structurally satisfied by the `@helmx/env-io` `JsonConfigFile` mechanism the kernel binds at assembly.
 */
export interface PluginPackagesConfigPort {
  get(): Promise<Record<string, unknown>>
  updateBy(mutate: (current: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>>
}

/** Failed-plugin placeholder recorded by the host when a scan/load cannot produce a definition. */
export interface PluginRegisterFailedSpec {
  id: string
  name?: LocalizedText
  description?: LocalizedText
  version?: string
  error: PluginDiagnosticError
}

/**
 * Disposable dry-run host used by static doctor registration checks: executes the real
 * `definePlugin` against a host whose runtime ports reject explicitly, reports the projected
 * manifest through `onManifestProjected`, and touches no durable storage.
 */
export interface PluginDoctorHost {
  register(
    definition: PluginDefinition,
    options: { enabled: false; onManifestProjected: (manifest: PluginManifestProjection) => void },
  ): Promise<void>
  list(): PluginSummary[]
  dispose(): Promise<void>
}

/** Creates an ephemeral dry-run host rooted at `dataDir` (a caller-owned scratch directory). */
export type PluginDoctorHostFactory = (dataDir: string) => PluginDoctorHost

/**
 * Generic plugin host integration port required by the external plugin management implementation.
 * Implemented by the kernel `PluginHost` (`managementHost()`); pure registry, guard, and
 * persistent-data mechanics with no management policy inside the host.
 */
export interface PluginManagementHost {
  /**
   * Register a definition. `tsRoot` binds a backend TypeScript source root to the registered
   * instance lifetime (released on unregister/dispose); `isolateFailure` turns define/enable
   * failures into `failed` placeholders instead of aborting the caller.
   */
  register(
    definition: PluginDefinition,
    options?: { enabled?: boolean; isolateFailure?: boolean; tsRoot?: string },
  ): Promise<void>
  registerFailed(spec: PluginRegisterFailedSpec): void
  /** Unregister; `skipInUse` skips the `plugin_in_use` check while in-flight tasks still reject with `409 plugin_has_live_tasks`. */
  unregister(pluginId: string, options?: { force?: boolean; skipInUse?: boolean }): Promise<void>
  enable(pluginId: string): Promise<void>
  list(): PluginSummary[]
  /** Broadcast `plugin.changed` for a registered plugin (e.g. after its install record changed). */
  notifyPluginChanged(pluginId: string): void
  /**
   * In-flight guard before doctor / reload / update: rejects with `409 plugin_has_live_tasks`
   * (never forceable) or the provider-busy error without touching the live instance.
   */
  assertPluginUpdateIdle(pluginId: string): void
  /**
   * Purge persisted plugin data (global docs, session docs, KV) on remove and await the durable
   * DELETE flush; rejects explicitly on failure so the directory and install record stay intact for retry.
   */
  purgePluginPersistentData(pluginId: string): Promise<void>
  /** Ephemeral dry-run host for static doctor checks (see `PluginDoctorHost`). */
  createDoctorHost(dataDir: string): PluginDoctorHost
}

/** Doctor request target: either an absolute directory path or a registered plugin id (mutually exclusive). */
export type PluginDoctorTarget = { dir: string } | { id: string }


/**
 * External plugin management port consumed by `KernelRuntime` (`core:plugins.*` governance actions,
 * `/api/plugins` management routes, kit sync). Injected by the composition root; management
 * operations reject explicitly with `501 unsupported_plugin_management` when unwired.
 */
export interface PluginManagementPort {
  /** Warm managed install records (`config.json` `pluginPackages`); throws on corruption. */
  load(): Promise<void>
  /**
   * Startup scan of `<dataDir>/installed-plugins`: registers every external plugin disabled by
   * default (single-directory faults become `failed` placeholders) and returns the registered ids.
   */
  scan(): Promise<string[]>
  /** Incremental rescan registering only newly discovered directories. */
  rescan(): Promise<PluginRescanResult>
  /** Controlled hot reload from the source directory declaring `pluginId` (doctor preflight unless `doctor: false`). */
  reload(pluginId: string, options?: { doctor?: boolean }): Promise<PluginReloadResult>
  /** Static 4-stage self-check (manifest, backend import, registration dry-run, client compile). */
  doctor(target: PluginDoctorTarget): Promise<PluginDoctorReport>
  install(source: string, options?: { enable?: boolean }): Promise<PluginInstallResult>
  update(pluginId: string, options?: { source?: string }): Promise<PluginUpdateResult>
  remove(pluginId: string): Promise<PluginRemoveResult>
  getRecord(pluginId: string): PluginPackageRecord | undefined
  listRecords(): PluginPackageRecord[]
  /** Absolute source directory under `<dataDir>/installed-plugins` whose definition declares `pluginId` (undefined when absent). */
  findSourceDir(pluginId: string): Promise<string | undefined>
}

/** Context passed by `KernelRuntime` to instantiate the management port. */
export interface PluginManagementContext {
  dataDir: string
  cwd: string
  config: PluginPackagesConfigPort
  host: PluginManagementHost
  buildProvider?: PluginBuildProvider
}

/**
 * Factory injecting external plugin management into `KernelRuntime`. When omitted, management
 * operations reject explicitly with `501 unsupported_plugin_management` (no fallback).
 */
export type PluginManagementProvider = (context: PluginManagementContext) => PluginManagementPort
