/**
 * Local in-process bidirectional pipe process (`nodeId === 'local'`) and shared `OpenPipeProcessInput` validator.
 */
import { once } from 'node:events'
import { spawnPipeChild, signalPipeChild, destroyPipeChild } from '@helmx/env-io/internal/pipe'
import { randomUUID } from 'node:crypto'
import { applyUnsetEnv, normalizePipeProcessInput, prependEnvPath, setEnvEntry, type NormalizedPipeProcessInput } from '@helmx/env-io'
import { HelmxError, type OpenPipeProcessInput, type PipeProcessExit, type PipeProcessHandle } from '@helmx/protocol'
import { composeExecutionEnv } from './scoped-env.js'

export interface NormalizedOpenPipeProcessInput extends Omit<NormalizedPipeProcessInput, 'pipeId'> {}

export interface OpenLocalPipeOptions {
  signal?: AbortSignal
  cliBinDir?: () => string | undefined
}

export function normalizeOpenPipeProcessInput(input: OpenPipeProcessInput): NormalizedOpenPipeProcessInput {
  const res = normalizePipeProcessInput(input, { label: 'openPipeProcess' })
  if (!res.ok) throw new HelmxError('validation_error', res.message, 400, res.details)
  return res.value
}

export async function openLocalPipeProcess(input: OpenPipeProcessInput, options: OpenLocalPipeOptions = {}): Promise<PipeProcessHandle> {
  const normalized = normalizeOpenPipeProcessInput(input)
  const { signal, cliBinDir } = options
  if (signal?.aborted) throw new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local' })

  const pipeId = randomUUID()
  // Pipe overrides are explicit and come after the CLI PATH injection.
  const env = applyUnsetEnv(composeExecutionEnv('local', {}), normalized.unsetEnv)
  const binDir = cliBinDir?.()
  if (binDir) prependEnvPath(env, binDir)
  for (const [key, value] of Object.entries(normalized.env ?? {})) setEnvEntry(env, key, value)
  const child = spawnPipeChild(normalized, env)

  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), normalized.timeoutMs)
  timer.unref()
  const abort = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  const details = { nodeId: 'local', pipeId }
  try {
    await once(child, 'spawn', { signal: abort })
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError' && abort.aborted)) {
      const message = error instanceof Error ? error.message : String(error)
      throw new HelmxError('node_pipe_spawn_failed', `local pipe spawn failed (${normalized.command}): ${message}`, 502, { ...details, command: normalized.command })
    }
    destroyPipeChild(child, true)
    if (deadline.signal.aborted) throw new HelmxError('node_pipe_timeout', `local pipe spawn timed out after ${normalized.timeoutMs}ms`, 504, details)
    throw new HelmxError('aborted', 'local pipe process cancelled', 499, details)
  } finally {
    clearTimeout(timer)
  }

  let closed = false
  let settled = false
  let forceTimer: NodeJS.Timeout | undefined
  const exited = new Promise<PipeProcessExit>((resolve, reject) => {
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }))
    child.once('error', err => reject(new HelmxError('node_pipe_closed', `local pipe process error: ${err.message}`, 502, details)))
  })
  const finish = () => {
    settled = true
    clearTimeout(forceTimer)
  }
  void exited.then(finish, finish)
  const kill = (signal?: NodeJS.Signals) => {
    if (!settled) signalPipeChild(child, signal)
  }
  const close = () => {
    if (closed) return
    closed = true
    kill()
    child.stdin.destroy()
    if (settled) return
    forceTimer = setTimeout(() => {
      kill('SIGKILL')
      destroyPipeChild(child, false)
    }, 2_000).unref()
  }

  return { pipeId, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, kill, close }
}
