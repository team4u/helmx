/**
 * Shared `KernelRuntime` faux-provider fixtures for `packages/kernel/test/*.test.ts`.
 * Re-exports store and tool fixtures so existing imports stay backwards-compatible.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime, type KernelRuntimeOptions } from '../../src/runtime/index.js'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor, type CleanupRegistrar } from '../helpers.js'

export * from './store-fixture.js'
export * from './tool-fixture.js'

export type FauxHandle = ReturnType<typeof makeFauxModels>['faux']
export type TestRuntime = KernelRuntime & { __faux: FauxHandle; __fabric: EnvFabric }

export interface TestRuntimeCtx {
  runtime: TestRuntime
  dir: string
  faux: FauxHandle
  fabric: EnvFabric
}

export interface OpenRuntimeOpts extends Omit<Partial<KernelRuntimeOptions>, 'dataDir'> {
  /** Set `false` to skip injecting faux provider/models (keeps default model unset unless `model` is passed). */
  useFaux?: boolean
  fauxOptions?: Parameters<typeof makeFauxModels>[0]
}

/**
 * Open a `KernelRuntime` against `dir` with faux provider/models and captured `EnvFabric`.
 */
export async function openRuntime(dir: string, opts: OpenRuntimeOpts = {}): Promise<TestRuntime> {
  const { useFaux = true, fauxOptions, execution, platform, cwd, model, models: customModels, ...rest } = opts
  const fauxBundle = useFaux && customModels === undefined ? makeFauxModels(fauxOptions) : undefined
  let createdFabric: EnvFabric | undefined
  const executionFactory =
    execution ??
    ((ports) => {
      const fabric = createEnvFabric(ports)
      createdFabric = fabric
      return fabric
    })
  const resolvedModel = model !== undefined ? model : fauxBundle !== undefined ? 'faux/faux-1' : undefined
  const runtime = await KernelRuntime.open({
    ...rest,
    execution: executionFactory,
    platform: platform ?? createPlatform,
    dataDir: dir,
    cwd: cwd ?? dir,
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
    ...(customModels !== undefined
      ? { models: customModels }
      : fauxBundle !== undefined
        ? { models: fauxBundle.models }
        : {}),
  })
  if (execution === undefined && createdFabric === undefined) {
    throw new Error('openRuntime: kernel did not create its EnvFabric')
  }
  return Object.assign(runtime, {
    __faux: fauxBundle?.faux as FauxHandle,
    __fabric: createdFabric as EnvFabric,
  })
}

/**
 * Opens a `KernelRuntime` against `opts.dir` or a fresh auto-cleaned temp directory, registering
 * a single `t.onTestFinished` callback that closes the runtime before removing the temp directory.
 */
export async function openTestRuntime(
  t: CleanupRegistrar,
  opts: OpenRuntimeOpts & { dir?: string; prefix?: string } = {},
): Promise<TestRuntime> {
  const { dir: explicitDir, prefix, ...runtimeOpts } = opts
  const ownedDir = explicitDir === undefined
  const dir = explicitDir ?? (await makeTempDir(prefix ?? 'helmx-rt-'))
  let runtime: TestRuntime
  try {
    runtime = await openRuntime(dir, runtimeOpts)
  } catch (err) {
    if (ownedDir) await cleanupDir(dir).catch(() => {})
    throw err
  }
  t.onTestFinished(async () => {
    await runtime.close().catch(() => {})
    if (ownedDir) await cleanupDir(dir)
  })
  return runtime
}

/**
 * Same as `openTestRuntime`, returning `{ runtime, dir, faux, fabric }` so callers do not repeat
 * `makeTempDir` + `openRuntime` + `onTestFinished` boilerplate when they also need `dir`.
 */
export async function openTestRuntimeCtx(
  t: CleanupRegistrar,
  opts: OpenRuntimeOpts & { dir?: string; prefix?: string } = {},
): Promise<TestRuntimeCtx> {
  const { dir: explicitDir, prefix, ...runtimeOpts } = opts
  const ownedDir = explicitDir === undefined
  const dir = explicitDir ?? (await makeTempDir(prefix ?? 'helmx-rt-'))
  let runtime: TestRuntime
  try {
    runtime = await openRuntime(dir, runtimeOpts)
  } catch (err) {
    if (ownedDir) await cleanupDir(dir).catch(() => {})
    throw err
  }
  t.onTestFinished(async () => {
    await runtime.close().catch(() => {})
    if (ownedDir) await cleanupDir(dir)
  })
  return { runtime, dir, faux: runtime.__faux, fabric: runtime.__fabric }
}

/** Runs `fn` against a fresh auto-cleaned `TestRuntime`, closing the runtime before removing `dir`. */
export async function withTempRuntime<T>(
  fn: (ctx: TestRuntimeCtx) => Promise<T>,
  opts: OpenRuntimeOpts & { prefix?: string } = {},
): Promise<T> {
  const { prefix, ...runtimeOpts } = opts
  const dir = await makeTempDir(prefix ?? 'helmx-rt-')
  let runtime: TestRuntime | undefined
  try {
    runtime = await openRuntime(dir, runtimeOpts)
    return await fn({ runtime, dir, faux: runtime.__faux, fabric: runtime.__fabric })
  } finally {
    if (runtime !== undefined) await runtime.close().catch(() => {})
    await cleanupDir(dir).catch(() => {})
  }
}

/** Polls until a conversation reaches `status` (default `'idle'`). */
export function waitForConversationStatus(
  runtime: KernelRuntime,
  conversationId: number,
  status: string = 'idle',
  timeoutMs = 10_000,
): Promise<void> {
  return waitFor(() => runtime.conversations.getConversation(conversationId).status === status, timeoutMs)
}

/** Opens a `KernelRuntime` under `join(root, name)` (convenience for multi-case shared-root suites). */
export function openNamedRuntime(root: string, name: string, opts: OpenRuntimeOpts = {}): Promise<TestRuntime> {
  return openRuntime(join(root, name), opts)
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
