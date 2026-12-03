/**
 * `workflow-recovery-*.integration.test.ts` 共享夹具（原单个 `workflow-seamless-recovery` 文件按
 * T1 / T2-T3 / T5 拆分后复用，让 integration 分片按文件并行）。
 *
 * 只承载无状态或进程内只读的辅助：落盘 RunHeader / RunDetail 读取、真实 `helmx` CLI 子进程、
 * 自 SIGKILL 的 seeder 子进程（dist 优先、缺失时回退 tsx 源码入口）与挂载 workflow + worktree
 * 插件的 Hub 运行时。gitTemplate、临时目录等可变状态由各测试文件自行创建与清理：
 * node-shared 池同一进程会顺序装载多个文件，模块级可变状态会跨文件串扰。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { isForcedKillExit } from '@helmx/test-kit/node'
import type { RunDetail, RunHeader } from '../../src/workflow/runs/index.js'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { createWorktreePlugin } from '../../src/worktree.js'
import { makeFauxProvider, sanitizedHostEnv } from './plugin-test-env.js'
import { createEnvFabric } from '@helmx/envfabric'

const require = createRequire(import.meta.url)
// fileURLToPath (not URL.pathname): pathname keeps a leading '/' before the drive letter on Windows
// ('/D:/...'), which resolves to a non-existent cwd and makes spawn fail with ENOENT.
const PLUGINS_PKG_DIR = fileURLToPath(new URL('../../', import.meta.url))
const REPO_ROOT = resolve(PLUGINS_PKG_DIR, '../..')
const TSX_TSCONFIG_PATH = join(REPO_ROOT, 'tsconfig.dev.json')
export const PI_AI_FAUX_URL = import.meta.resolve('@earendil-works/pi-ai/providers/faux')

const DIST_DEPS = [
  join(REPO_ROOT, 'packages/protocol/dist/index.js'),
  join(REPO_ROOT, 'packages/env-io/dist/index.js'),
  join(REPO_ROOT, 'packages/kernel/dist/index.js'),
  join(REPO_ROOT, 'packages/plugin-build/dist/index.js'),
  join(REPO_ROOT, 'packages/plugins/dist/workflow.js'),
  join(REPO_ROOT, 'packages/plugins/dist/worktree.js'),
]
const SEEDER_USE_DIST = DIST_DEPS.every((p) => existsSync(p))
const CLI_DIST_ENTRY = join(REPO_ROOT, 'packages/cli/dist/index.js')
const CLI_SRC_ENTRY = join(REPO_ROOT, 'packages/cli/src/index.ts')
const CLI_USE_DIST = SEEDER_USE_DIST && existsSync(CLI_DIST_ENTRY)

export const KERNEL_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/kernel/dist/index.js')).href
  : import.meta.resolve('@helmx/kernel')
export const PLATFORM_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/platform/dist/index.js')).href
  : import.meta.resolve('@helmx/platform')
export const ENVFABRIC_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/envfabric/dist/index.js')).href
  : import.meta.resolve('@helmx/envfabric')
export const WORKFLOW_URL = pathToFileURL(
  SEEDER_USE_DIST
    ? join(REPO_ROOT, 'packages/plugins/dist/workflow.js')
    : join(REPO_ROOT, 'packages/plugins/src/workflow.ts'),
).href
export const WORKTREE_URL = pathToFileURL(
  SEEDER_USE_DIST
    ? join(REPO_ROOT, 'packages/plugins/dist/worktree.js')
    : join(REPO_ROOT, 'packages/plugins/src/worktree.ts'),
).href
export const PLUGIN_BUILD_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/plugin-build/dist/index.js')).href
  : import.meta.resolve('@helmx/plugin-build')

let cachedTsxLoaderArgs: readonly string[] | undefined
function tsxDirectArgs(): readonly string[] {
  if (cachedTsxLoaderArgs === undefined) {
    const preflight = require.resolve('tsx/preflight')
    const loader = pathToFileURL(require.resolve('tsx')).href
    cachedTsxLoaderArgs = ['--require', preflight, '--import', loader]
  }
  return cachedTsxLoaderArgs
}

export function detailPathOf(dataDir: string, _convId: number, runId: string): string {
  return join(
    dataDir,
    'plugins',
    'builtin%3Aworkflow',
    'runs',
    `${runId}.detail.json`,
  )
}

export function readPersistedDetail(dataDir: string, convId: number, runId: string): RunDetail {
  return JSON.parse(readFileSync(detailPathOf(dataDir, convId, runId), 'utf8')) as RunDetail
}

export function readPersistedHeader(kernel: KernelRuntime, runId: string): RunHeader {
  const row = kernel.kvStore.get('builtin:workflow', 'runs', runId)
  assert.ok(row !== undefined, `missing KV RunHeader for ${runId}`)
  return JSON.parse(row.valueJson) as RunHeader
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string }> {
  const spawnArgs = CLI_USE_DIST
    ? [CLI_DIST_ENTRY, ...args]
    : [...tsxDirectArgs(), CLI_SRC_ENTRY, ...args]
  const spawnEnv = CLI_USE_DIST
    ? sanitizedHostEnv(env)
    : sanitizedHostEnv({ ...env, TSX_TSCONFIG_PATH })
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, spawnArgs, {
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/**
 * Seeder child that self-kills with SIGKILL right after printing a ready marker matched by
 * `readyPattern` (Windows: TerminateProcess reports code=1/signal=null, so the marker is the only
 * evidence that the exit was the kill rather than an earlier crash). Waits for `close` so stdout is
 * fully drained before the marker is checked.
 */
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
    new Promise<string>((resolve, reject) => {
      let out = ''
      let err = ''
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString('utf8')
      })
      child.on('close', (code, signal) => {
        if (isForcedKillExit({ code, signal }, { readySeen: readyPattern.test(out) })) resolve(out)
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
