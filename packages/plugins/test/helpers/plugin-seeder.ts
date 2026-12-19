import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isForcedKillExit } from '@helmx/test-kit/node'
import { sanitizedHostEnv, type CleanupRegistrar } from './plugin-test-env.js'

export const pluginsDir = fileURLToPath(new URL('../../', import.meta.url))
export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
export const sourceTsconfig = join(repoRoot, 'tsconfig.dev.json')
export const PI_AI_FAUX_URL = import.meta.resolve('@earendil-works/pi-ai/providers/faux')

const require = createRequire(import.meta.url)
let tsxArgs: readonly string[] | undefined

export function nodeInvocation(path: string, args: string[], useDist: boolean, env: NodeJS.ProcessEnv) {
  if (useDist) return { args: [path, ...args], env: sanitizedHostEnv(env) }
  tsxArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href]
  return {
    args: [...tsxArgs, path, ...args],
    env: sanitizedHostEnv({ TSX_TSCONFIG_PATH: sourceTsconfig, ...env }),
  }
}

export function makePluginSeeder(plugins: readonly string[]) {
  const useDist = ['protocol', 'env-io', 'kernel', 'envfabric', 'platform', 'plugin-build']
    .map((name) => `packages/${name}/dist/index.js`)
    .concat(plugins.map((name) => `packages/plugins/dist/${name}.js`))
    .every((path) => existsSync(join(repoRoot, path)))
  const sourceUrl = (pkg: string, entry = 'index') =>
    pathToFileURL(join(repoRoot, 'packages', pkg, useDist ? 'dist' : 'src', `${entry}.${useDist ? 'js' : 'ts'}`)).href

  async function start(
    root: string, name: string, body: string, ready: RegExp,
    options: { t?: CleanupRegistrar; cwd?: string; env?: Record<string, string> } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const path = join(root, `${name}.${useDist ? 'mjs' : 'mts'}`)
    writeFileSync(path, body, 'utf8')
    const invocation = nodeInvocation(path, [], useDist, options.env ?? {})
    const child = spawn(process.execPath, invocation.args, { cwd: options.cwd ?? root, env: invocation.env, stdio: ['ignore', 'pipe', 'pipe'] })
    return new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += String(chunk) })
      child.stderr.on('data', (chunk) => { stderr += String(chunk) })
      const kill = () => { if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL') }
      options.t?.onTestFinished(kill)
      const timer = setTimeout(() => {
        kill()
        reject(new Error(`SIGKILL seeder ${name} timed out (30s):\n${stdout}\n${stderr}`))
      }, 30_000)
      timer.unref()
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (isForcedKillExit({ code, signal }, { readySeen: ready.test(stdout) })) resolve({ stdout, stderr })
        else reject(new Error(`Seeder ${name} did not exit via SIGKILL (code=${code}, signal=${signal}):\n${stdout}\n${stderr}`))
      })
    })
  }
  return { useDist, sourceUrl, start }
}
