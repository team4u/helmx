/**
 * Shared test utilities for kernel tests: delegates to `@helmx/test-kit` for temp dirs, polling waits, DTO builders, and in-memory stores.
 * Stays in-memory (avoiding direct `node:fs` / `node:child_process` imports) so pure unit tests remain shardable.
 */
import assert from 'node:assert/strict'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  deferred,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  type Deferred,
} from '@helmx/test-kit'
import {
  assertRejectsCode,
  cleanupDir,
  makeTempDir as kitMakeTempDir,
  useTempDir,
  waitFor as kitWaitFor,
  type CleanupRegistrar,
  type WaitForOptions,
} from '@helmx/test-kit/node'
import { createPluginManagement, doctorPluginDir as buildDoctorPluginDir } from '@helmx/plugin-build'
import type { PluginBuildProvider, PluginDoctorReport, PluginManagementPort, PluginPackagesConfigPort } from '@helmx/protocol'
import { createPluginDoctorHost, type PluginConfigStore, type PluginDocStore, type PluginHost } from '../src/plugins/index.js'

/** In-memory install-record store (`config.json` `pluginPackages` equivalent) for tests that never restart the kernel. */
function inMemoryPackagesConfig(): PluginPackagesConfigPort {
  let current: Record<string, unknown> = {}
  return {
    get: async () => structuredClone(current),
    updateBy: async (mutate) => {
      current = mutate(structuredClone(current))
      return structuredClone(current)
    },
  }
}

/**
 * Real `@helmx/plugin-build` management port over a test `PluginHost` — the production wiring of
 * `KernelRuntime.initialize()` (`managementHost()` + `attachManagedPackages`), minus record warming.
 */
export function createPluginManagementFor(host: PluginHost, dataDir: string): PluginManagementPort {
  const buildProvider = host.getBuildProvider()
  const management = createPluginManagement({
    dataDir,
    cwd: dataDir,
    config: inMemoryPackagesConfig(),
    host: host.managementHost(),
    ...(buildProvider !== undefined ? { buildProvider } : {}),
  })
  host.attachManagedPackages((pluginId) => management.getRecord(pluginId))
  return management
}

/**
 * Real 4-stage doctor over the kernel dry-run host — the exact production wiring of
 * `PluginHost.managementHost().createDoctorHost` (same build port for the dry-run registration).
 */
export function doctorPluginDir(
  dir: string,
  options: { buildProvider?: PluginBuildProvider } = {},
): Promise<PluginDoctorReport> {
  return buildDoctorPluginDir(dir, {
    ...(options.buildProvider !== undefined ? { buildProvider: options.buildProvider } : {}),
    createDoctorHost: (dataDir) => createPluginDoctorHost(dataDir, options.buildProvider),
  })
}

/** Creates an isolated temporary data directory for each test suite (for real filesystem tests). */
export async function makeTempDir(prefix = 'helmx-services-test-'): Promise<string> {
  return kitMakeTempDir(prefix)
}

/** Polls until predicate returns true (accepts positional `(predicate, timeoutMs, intervalMs)` or an options object). */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutOrOptions: number | WaitForOptions = {},
  intervalMs?: number,
): Promise<void> {
  const options: WaitForOptions =
    typeof timeoutOrOptions === 'number'
      ? { timeoutMs: timeoutOrOptions, ...(intervalMs !== undefined ? { intervalMs } : {}) }
      : timeoutOrOptions
  return kitWaitFor(predicate, options)
}

/** In-memory implementation of PluginDocStore shared by plugin and host tests. */
export class MemoryDocStore implements PluginDocStore {
  readonly store = new Map<string, unknown>()

  get<T>(key: string, initial: T): T {
    return this.store.has(key) ? (structuredClone(this.store.get(key)) as T) : initial
  }

  set<T>(key: string, value: T): void {
    this.store.set(key, structuredClone(value))
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.store.delete(key)
    }
  }

  async flush(): Promise<void> {}
}

/** In-memory implementation of PluginConfigStore shared by plugin and host tests (incremental patch + null delete, matching HelmxPluginConfigStore). */
export class MemoryConfigStore implements PluginConfigStore {
  readonly store = new Map<string, Record<string, unknown>>()

  get(pluginId: string): Record<string, unknown> {
    return { ...this.store.get(pluginId) }
  }

  set(pluginId: string, value: Record<string, unknown>): void {
    const next: Record<string, unknown> = { ...(this.store.get(pluginId) ?? {}) }
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null) delete next[key]
      else next[key] = entry
    }
    if (Object.keys(next).length === 0) this.store.delete(pluginId)
    else this.store.set(pluginId, next)
  }
}

/** Builds a Models instance with `fauxProvider` already registered and returns both instances. */
export function makeFauxModels(options?: Parameters<typeof fauxProvider>[0]): {
  models: ReturnType<typeof createModels>
  faux: ReturnType<typeof fauxProvider>
} {
  const models = createModels()
  const faux = fauxProvider(options)
  models.setProvider(faux.provider)
  return { models, faux }
}

export {
  assert,
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  useTempDir,
  type CleanupRegistrar,
  type Deferred,
  type WaitForOptions,
}
