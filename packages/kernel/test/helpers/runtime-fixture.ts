/**
 * Shared KernelRuntime faux-provider fixtures for `packages/kernel/test/runtime*.test.ts`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { KernelRuntime } from '../../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { makeFauxModels } from '../helpers.js'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'

export type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

export interface OpenRuntimeOpts {
  model?: string
  watchdogIntervalMs?: number
}

/**
 * Faux provider binding: KernelRuntime.open lets options.models inject test Models
 * directly (explicitly for testing); when injected, reloadModels skips overwriting them.
 */
export async function openRuntime(
  dir: string,
  opts: OpenRuntimeOpts = {},
): Promise<KernelRuntime & { __faux: FauxHandle; __fabric: EnvFabric }> {
  const { models, faux } = makeFauxModels()
  // Capture the one fabric the kernel creates (tests that need diagnostics / registry reach it through here).
  let createdFabric: EnvFabric | undefined
  const runtime = await KernelRuntime.open({
    execution: (ports) => {
      const fabric = createEnvFabric(ports)
      createdFabric = fabric
      return fabric
    },
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: opts.model !== undefined ? opts.model : 'faux/faux-1',
    ...(opts.watchdogIntervalMs !== undefined ? { watchdogIntervalMs: opts.watchdogIntervalMs } : {}),
    models,
  })
  if (createdFabric === undefined) throw new Error('openRuntime: kernel did not create its EnvFabric')
  return Object.assign(runtime, { __faux: faux, __fabric: createdFabric })
}

/** Writes a profile (profile.json) under dataDir. */
export function writeProfile(dataDir: string, id: string, fields: Record<string, unknown>): void {
  const dir = join(dataDir, 'profiles', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ id, ...fields }, null, 2))
}

/** Synchronous throw assertion (for markConversationOwnership / setHubUrl synchronous validation). */
export async function assertThrowsSync(fn: () => unknown, code: string): Promise<void> {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof HelmxError && err.code === code, `expected ${code}, got ${String(err)}`)
    return
  }
  assert.fail(`expected synchronous throw ${code}, but did not throw`)
}
