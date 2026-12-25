import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isForcedKillExit, sanitizedHostEnv } from '@helmx/test-kit/node'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_DIR = join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai')
const KERNEL_RUNTIME_SRC = pathToFileURL(join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts')).href
const PLATFORM_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const ENVFABRIC_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const PI_AI_MODELS_URL = pathToFileURL(join(PI_AI_DIR, 'dist/models.js')).href
const PI_AI_FAUX_URL = pathToFileURL(join(PI_AI_DIR, 'dist/providers/faux.js')).href

let cachedTsxArgs: readonly string[] | undefined
const tsxDirectArgs = () =>
  (cachedTsxArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href])

const preamble = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_SRC)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_RUNTIME_SRC)}
import { createPlatform } from ${JSON.stringify(PLATFORM_SRC)}
import { createModels } from ${JSON.stringify(PI_AI_MODELS_URL)}
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
const dataDir = process.env.HELMX_DATA_DIR
`

/** The node grace seeder kills itself after flushing its token. Replay seeders wait for the parent. */
export async function runCrashSeeder(
  seedDir: string, body: string, env: NodeJS.ProcessEnv, readyToken: string, killByParent: boolean,
): Promise<string> {
  const path = join(seedDir, SEEDER_USE_DIST ? 'seeder.mjs' : 'seeder.mts')
  writeFileSync(path, preamble + body, 'utf8')
  const child = spawn(process.execPath, SEEDER_USE_DIST ? [path] : [...tsxDirectArgs(), path], {
    cwd: KERNEL_DIR, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = '', killedByParent = false
  const timeout = killByParent ? 25_000 : 45_000
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`seeder timed out before ${readyToken}: ${stdout}${stderr}`.slice(0, 2000)))
    }, timeout).unref()
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (killByParent && !killedByParent && stdout.includes(readyToken)) killedByParent = child.kill('SIGKILL')
    })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const readySeen = stdout.includes(readyToken)
      if (readySeen && (!killByParent || killedByParent) && isForcedKillExit({ code, signal }, { killedByParent, readySeen })) resolve(stdout)
      else reject(new Error(`seeder exited unexpectedly (code=${code}, signal=${signal}, killed=${killedByParent}): ${stdout}${stderr}`.slice(0, 2000)))
    })
  })
}

export function runSeederUntilSigkill(seedDir: string, dataDir: string, body: string, readyToken: string) {
  const script = `
const faux = fauxProvider()
const models = createModels()
models.setProvider(faux.provider)
const openSeeder = (autoResume = true) => KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume })
${body}
`
  return runCrashSeeder(seedDir, script, sanitizedHostEnv({ HOME: seedDir, HELMX_DATA_DIR: dataDir }), readyToken, true)
}
