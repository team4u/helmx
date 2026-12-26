/**
 * Shared test utilities for kernel tests: delegates to `@helmx/test-kit` for temp dirs, polling waits, DTO builders, and in-memory stores.
 * Stays in-memory (avoiding direct `node:fs` / `node:child_process` imports) so pure unit tests remain shardable.
 */
import assert from 'node:assert/strict'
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
  makeTempDir,
  useTempDir,
  waitFor as kitWaitFor,
  type CleanupRegistrar,
  type WaitForOptions,
} from '@helmx/test-kit/node'
import { createPluginManagement, doctorPluginDir as buildDoctorPluginDir } from '@helmx/plugin-build'
import type { PluginBuildProvider, PluginDoctorReport, PluginManagementPort, PluginPackagesConfigPort } from '@helmx/protocol'
import { createPluginDoctorHost, type PluginHost } from '../src/plugins/index.js'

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
export function createPluginManagementFor(
  host: PluginHost, dataDir: string, cwd = dataDir, config: PluginPackagesConfigPort = inMemoryPackagesConfig(),
): PluginManagementPort {
  const buildProvider = host.getBuildProvider()
  const management = createPluginManagement({
    dataDir,
    cwd,
    config,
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

/**
 * PluginHost test fixtures exposed through `@helmx/kernel/testing` (shared with sibling package tests, e.g.
 * `@helmx/hub-http` HTTP route suites); re-exported here so kernel tests keep a single helpers barrel.
 */
export {
  fauxToolMsg,
  makeFauxModels,
  makeFauxProvider,
  MemoryConfigStore,
  MemoryDocStore,
  MemorySessionDocStore,
  PluginHostBackendFixtureBase,
  createPluginHostBackendFixture,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from '../src/testing.js'

export {
  assert,
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  makeTempDir,
  sleep,
  useTempDir,
  type CleanupRegistrar,
  type Deferred,
  type WaitForOptions,
}

/** Signal entry synchronously and hold the operation until the test releases or fails it. */
export function createBarrier(t?: CleanupRegistrar) {
  const entered = deferred<void>()
  const gate = deferred<void>()
  t?.onTestFinished(gate.resolve)
  return {
    entered: entered.promise,
    wait() {
      entered.resolve()
      return gate.promise
    },
    release: gate.resolve,
    reject: gate.reject,
  }
}

/** Complete a restart phase, including a strict close before inspecting or reopening the database. */
export async function withResource<R extends { close(): Promise<void> }, T>(
  opening: Promise<R>, run: (resource: R) => Promise<T>,
): Promise<T> {
  const resource = await opening
  try {
    return await run(resource)
  } finally {
    await resource.close()
  }
}
