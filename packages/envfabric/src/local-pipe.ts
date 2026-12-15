/**
 * Local in-process bidirectional pipe process (`nodeId === 'local'`) and shared `OpenPipeProcessInput` validator.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { applyUnsetEnv, normalizePipeProcessInput, prependEnvPath, setEnvEntry } from '@helmx/env-io'
import { HelmxError, type OpenPipeProcessInput, type PipeProcessExit, type PipeProcessHandle } from '@helmx/protocol'
import { MANAGED_EXEC_ENV_VARS } from './scoped-env.js'

const STRIPPED_LOCAL_ENV_KEYS = new Set([...MANAGED_EXEC_ENV_VARS, 'HELMX_TOKEN'].map((k) => k.toUpperCase()))

export interface NormalizedOpenPipeProcessInput {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>> | undefined
  readonly unsetEnv: readonly string[] | undefined
  readonly detached: boolean
  readonly detachable: boolean
  readonly timeoutMs: number
}

export interface OpenLocalPipeOptions {
  signal?: AbortSignal
  cliBinDir?: () => string | undefined
}

export function normalizeOpenPipeProcessInput(input: OpenPipeProcessInput): NormalizedOpenPipeProcessInput {
  const res = normalizePipeProcessInput(input, { label: 'openPipeProcess' })
  if (!res.ok) throw new HelmxError('validation_error', res.message, 400, res.details)
  const { command, args, cwd, env, unsetEnv, detached, detachable, timeoutMs } = res.value
  return { command, args, cwd, env, unsetEnv, detached, detachable, timeoutMs }
}

function buildLocalPipeEnv(
  explicitEnv: Readonly<Record<string, string>> | undefined,
  unsetEnv: readonly string[] | undefined,
  cliBinDir?: () => string | undefined,
): NodeJS.ProcessEnv {
  const merged: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !STRIPPED_LOCAL_ENV_KEYS.has(k.toUpperCase())) merged[k] = v
  }
  applyUnsetEnv(merged, unsetEnv)
  const binDir = cliBinDir?.()
  if (binDir) prependEnvPath(merged, binDir)
  for (const [k, v] of Object.entries(explicitEnv ?? {})) setEnvEntry(merged, k, v)
  return merged
}

export async function openLocalPipeProcess(input: OpenPipeProcessInput, options: OpenLocalPipeOptions = {}): Promise<PipeProcessHandle> {
  const normalized = normalizeOpenPipeProcessInput(input)
  const { signal, cliBinDir } = options
  if (signal?.aborted) throw new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local' })

  const pipeId = randomUUID()
  const child = spawn(normalized.command, [...normalized.args], {
    cwd: normalized.cwd,
    env: buildLocalPipeEnv(normalized.env, normalized.unsetEnv, cliBinDir),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: normalized.detached,
  })

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('spawn', onSpawn)
      child.removeListener('error', onError)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const teardown = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
    }
    const onSpawn = () => done(resolve)
    const onError = (err: Error) => done(() => reject(new HelmxError('node_pipe_spawn_failed', `local pipe spawn failed (${normalized.command}): ${err.message}`, 502, { nodeId: 'local', pipeId, command: normalized.command })))
    const onAbort = () => done(() => { teardown(); reject(new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local', pipeId })) })
    const timer = setTimeout(() => done(() => { teardown(); reject(new HelmxError('node_pipe_timeout', `local pipe spawn timed out after ${normalized.timeoutMs}ms`, 504, { nodeId: 'local', pipeId })) }), normalized.timeoutMs)
    timer.unref?.()
    child.once('spawn', onSpawn)
    child.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

  let exitedSettled = false
  let closed = false
  let resolveExited!: (result: PipeProcessExit) => void
  let rejectExited!: (error: HelmxError) => void
  const exited = new Promise<PipeProcessExit>((resolve, reject) => { resolveExited = resolve; rejectExited = reject })
  exited.catch(() => undefined)

  const noop = () => undefined
  child.stdin.on('error', noop); child.stdout.on('error', noop); child.stderr.on('error', noop)
  child.once('close', (code, sig) => { if (!exitedSettled) { exitedSettled = true; resolveExited({ exitCode: code ?? null, signal: sig ?? null }) } })
  child.once('error', (err) => { if (!exitedSettled) { exitedSettled = true; rejectExited(new HelmxError('node_pipe_closed', `local pipe process error: ${err.message}`, 502, { nodeId: 'local', pipeId })) } })

  const kill = (sig: NodeJS.Signals = 'SIGTERM') => { if (!exitedSettled) { try { child.kill(sig) } catch { /* exited */ } } }
  const close = () => {
    if (closed) return
    closed = true
    if (!exitedSettled) kill('SIGTERM')
    try { child.stdin.destroy() } catch { /* ignore */ }
    const forceTimer = setTimeout(() => {
      if (!exitedSettled) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
      child.stdout.destroy(); child.stderr.destroy()
    }, 2_000)
    forceTimer.unref?.()
    void exited.finally(() => clearTimeout(forceTimer))
  }

  return { pipeId, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill, close }
}
