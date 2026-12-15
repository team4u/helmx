/**
 * Shared fixture for `workflow-recovery-*.integration.test.ts` and `background-restart.integration.test.ts`:
 * persisted RunHeader/RunDetail readers, real `helmx` CLI runner, self-SIGKILL seeder runner, and workflow+worktree Hub runtime.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { isForcedKillExit } from '@helmx/test-kit/node'
import type { RunDetail, RunHeader } from '../../src/workflow/runs/index.js'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import { makeFauxProvider, sanitizedHostEnv } from './plugin-test-env.js'

const require = createRequire(import.meta.url)
const PLUGINS_PKG_DIR = fileURLToPath(new URL('../../', import.meta.url))
const REPO_ROOT = resolve(PLUGINS_PKG_DIR, '../..')
const TSX_TSCONFIG_PATH = join(REPO_ROOT, 'tsconfig.dev.json')
export const PI_AI_FAUX_URL = import.meta.resolve('@earendil-works/pi-ai/providers/faux')

const SEEDER_USE_DIST = [
  'packages/protocol/dist/index.js',
  'packages/env-io/dist/index.js',
  'packages/kernel/dist/index.js',
  'packages/plugin-build/dist/index.js',
  'packages/plugins/dist/workflow.js',
  'packages/plugins/dist/worktree.js',
].every((rel) => existsSync(join(REPO_ROOT, rel)))

const CLI_DIST_ENTRY = join(REPO_ROOT, 'packages/cli/dist/index.js')
const CLI_SRC_ENTRY = join(REPO_ROOT, 'packages/cli/src/index.ts')
const CLI_USE_DIST = SEEDER_USE_DIST && existsSync(CLI_DIST_ENTRY)

const distOrResolve = (distRel: string, spec: string) =>
  SEEDER_USE_DIST ? pathToFileURL(join(REPO_ROOT, distRel)).href : import.meta.resolve(spec)
const distOrSrc = (distRel: string, srcRel: string) =>
  pathToFileURL(join(REPO_ROOT, SEEDER_USE_DIST ? distRel : srcRel)).href

export const KERNEL_URL = distOrResolve('packages/kernel/dist/index.js', '@helmx/kernel')
export const PLATFORM_URL = distOrResolve('packages/platform/dist/index.js', '@helmx/platform')
export const ENVFABRIC_URL = distOrResolve('packages/envfabric/dist/index.js', '@helmx/envfabric')
export const PLUGIN_BUILD_URL = distOrResolve('packages/plugin-build/dist/index.js', '@helmx/plugin-build')
export const WORKFLOW_URL = distOrSrc('packages/plugins/dist/workflow.js', 'packages/plugins/src/workflow.ts')
export const WORKTREE_URL = distOrSrc('packages/plugins/dist/worktree.js', 'packages/plugins/src/worktree.ts')

let cachedTsxLoaderArgs: readonly string[] | undefined
function tsxDirectArgs(): readonly string[] {
  return (cachedTsxLoaderArgs ??= [
    '--require', require.resolve('tsx/preflight'),
    '--import', pathToFileURL(require.resolve('tsx')).href,
  ])
}

export const detailPathOf = (dataDir: string, _convId: number, runId: string): string =>
  join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${runId}.detail.json`)

export const readPersistedDetail = (dataDir: string, convId: number, runId: string): RunDetail =>
  JSON.parse(readFileSync(detailPathOf(dataDir, convId, runId), 'utf8')) as RunDetail

export function readPersistedHeader(kernel: KernelRuntime, runId: string): RunHeader {
  const row = kernel.kvStore.get('builtin:workflow', 'runs', runId)
  assert.ok(row !== undefined, `missing KV RunHeader for ${runId}`)
  return JSON.parse(row.valueJson) as RunHeader
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string }> {
  const spawnArgs = CLI_USE_DIST ? [CLI_DIST_ENTRY, ...args] : [...tsxDirectArgs(), CLI_SRC_ENTRY, ...args]
  const spawnEnv = CLI_USE_DIST ? sanitizedHostEnv(env) : sanitizedHostEnv({ ...env, TSX_TSCONFIG_PATH })
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, spawnArgs, { env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, out, err }))
  })
}

export async function spawnSigkillSeeder(
  seedDir: string,
  scriptBody: string,
  readyPattern: RegExp,
  extraEnv: Record<string, string>,
): Promise<string> {
  const scriptPath = join(seedDir, SEEDER_USE_DIST ? 'seeder.mjs' : 'seeder.mts')
  writeFileSync(scriptPath, scriptBody, 'utf8')
  const spawnArgs = SEEDER_USE_DIST ? [scriptPath] : [...tsxDirectArgs(), scriptPath]
  const child = spawn(process.execPath, spawnArgs, {
    cwd: PLUGINS_PKG_DIR,
    env: sanitizedHostEnv({
      HOME: seedDir,
      HELMX_WATCHDOG_INTERVAL_MS: '0',
      ...(SEEDER_USE_DIST ? {} : { TSX_TSCONFIG_PATH }),
      ...extraEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return await Promise.race([
    new Promise<string>((resolvePromise, reject) => {
      let out = ''
      let err = ''
      child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
      child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
      child.on('close', (code, signal) => {
        if (isForcedKillExit({ code, signal }, { readySeen: readyPattern.test(out) })) resolvePromise(out)
        else reject(new Error(`seeder 未以 SIGKILL 结束（code=${code} signal=${signal}）:\n${out}\n${err}`))
      })
      child.on('error', reject)
    }),
    delay(30_000, undefined, { ref: false }).then(() => {
      child.kill('SIGKILL')
      throw new Error('SIGKILL seeder 30s 超时')
    }),
  ])
}

export async function openWorkflowHubRuntime(dataDir: string, faux: ReturnType<typeof makeFauxProvider>): Promise<{
  kernel: KernelRuntime
  close(): Promise<void>
}> {
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    autoResume: false,
  })
  try {
    await kernel.plugins.register(createWorkflowPlugin())
    await kernel.plugins.register(createWorktreePlugin())
    await kernel.start()
    return { kernel, close: () => kernel.close() }
  } catch (err) {
    await kernel.close().catch(() => {})
    throw err
  }
}
