/** Shared fixtures and subprocess helpers for `packages/cli/test/scripts/*.test.ts`. */
import assert from 'node:assert/strict'
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
export const scriptsDir = path.join(repoRoot, 'scripts')

export function writeRel(root: string, rel: string, content = ''): string {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
  return abs
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) writeRel(root, rel, content)
}

export function gitExec(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', ...(env ? { env } : {}) })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed (${res.status}):\n${res.stderr}\n${res.stdout}`)
  return res.stdout
}

export function runScriptSync(
  script: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): SpawnSyncReturns<string> {
  const scriptPath = path.isAbsolute(script) ? script : path.join(scriptsDir, script)
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd ?? repoRoot, encoding: 'utf8', timeout: opts.timeout ?? 60_000, ...(opts.env ? { env: opts.env } : {}),
  })
}

export function runChildAsync(
  command: string,
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout?.on('data', (d) => { stdout += String(d) })
    child.stderr?.on('data', (d) => { stderr += String(d) })
    const ms = opts.timeoutMs ?? 55_000
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out (${ms}ms): ${command} ${args.join(' ')}\n${stderr}\n${stdout}`)) }, ms)
    child.once('error', (err) => { clearTimeout(timer); reject(err) })
    child.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}

export function makeCyclicDomEl(id = 'card'): Record<string, unknown> {
  const fiber: Record<string, unknown> = { memoizedProps: {}, return: null, stateNode: null }
  fiber.child = fiber.return = fiber
  fiber.memoizedProps = { items: Array.from({ length: 5000 }, (_, i) => ({ i, parent: fiber })) }
  const el: Record<string, unknown> = { nodeType: 1, nodeName: 'DIV', id, className: 'box active', __reactFiber$xyz: fiber, ownerDocument: null }
  fiber.stateNode = el
  el.ownerDocument = { nodeType: 9, nodeName: '#document', body: el }
  return el
}
