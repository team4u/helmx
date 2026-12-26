/**
 * Shared `KernelRuntime` faux-provider fixtures for `packages/kernel/test/*.test.ts`.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
import { createPlatform } from '@helmx/platform'
import { seedCoreSkills } from '../../src/testing/core-skills.js'
import { KernelRuntime, type KernelRuntimeOptions } from '../../src/runtime/index.js'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor, type CleanupRegistrar } from '../helpers.js'

export type FauxHandle = ReturnType<typeof makeFauxModels>['faux']
export type TestRuntime = KernelRuntime & { __faux: FauxHandle; __fabric: EnvFabric }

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
  const runtime = await KernelRuntime.open({
    ...rest,
    execution: execution ?? ((ports) => {
      createdFabric = withLocalSkillHome(createEnvFabric(ports), dir)
      return createdFabric
    }),
    platform: platform ?? createPlatform,
    dataDir: dir,
    cwd: cwd ?? dir,
    model: model ?? (fauxBundle && 'faux/faux-1'),
    models: customModels ?? fauxBundle?.models,
  })
  if (execution === undefined && createdFabric === undefined) {
    throw new Error('openRuntime: kernel did not create its EnvFabric')
  }
  return Object.assign(runtime, {
    __faux: fauxBundle?.faux as FauxHandle,
    __fabric: createdFabric as EnvFabric,
  })
}

/** Start shutdown with the tool still running, then let it return while close is draining. */
export async function closeWhileGated(runtime: KernelRuntime, release: () => void, holdMs: number) {
  const closing = runtime.close()
  await delay(holdMs)
  release()
  await closing
}

export async function openCatalogRuntime(dir: string, ids: string[], model?: string) {
  // Passing a catalog without a model lets the runtime load HELMX_MODEL or config.json.
  const { models, faux } = makeFauxModels({ models: ids.map((id) => ({ id })) })
  return Object.assign(await openRuntime(dir, { models, model }), { __faux: faux })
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
    if (ownedDir && !runtimeOpts.platform) seedCoreSkills(dir)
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
) {
  const runtime = await openTestRuntime(t, opts)
  return { runtime, dir: runtime.dataDir, faux: runtime.__faux, fabric: runtime.__fabric }
}

/** Use only for turns that can settle without an intervening action by the test. */
export async function submitAndWait(
  conversations: KernelRuntime['conversations'],
  ...args: Parameters<KernelRuntime['conversations']['submitInput']>
): Promise<void> {
  await conversations.submitInput(...args)
  await conversations.waitForIdle(args[0])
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

/** A pending request can appear before the mirror reports the conversation blocked. */
export async function waitForPendingAsk(runtime: KernelRuntime, blockedConversationId?: number) {
  await waitFor(() => runtime.asks.listAsks('pending').length === 1 &&
    (blockedConversationId === undefined || runtime.conversations.getConversation(blockedConversationId).status === 'blocked'))
  return runtime.asks.listAsks('pending')[0]!
}
