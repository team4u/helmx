/**
 * Local in-process bidirectional pipe process implementation (`nodeId === 'local'`) and shared
 * boundary validation for `OpenPipeProcessInput`.
 *
 * Strips managed `HELMX_*` / `HELMX_TOKEN` env vars from inherited `process.env` before overlaying
 * explicit `input.env`, waits for `'spawn'` vs `'error'` before returning `PipeProcessHandle`, and
 * resolves `exited` only after stdio streams have drained (`'close'` event).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { prependEnvPath, setEnvEntry } from '@helmx/env-io'
import {
  HelmxError,
  type OpenPipeProcessInput,
  type PipeProcessExit,
  type PipeProcessHandle,
} from '@helmx/protocol'
import { MANAGED_EXEC_ENV_VARS } from './scoped-env.js'

const DEFAULT_PIPE_TIMEOUT_MS = 15_000
const MAX_STRING_ARG_BYTES = 4096
const ALLOWED_INPUT_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'env',
  'detached',
  'detachable',
  'timeoutMs',
])

const STRIPPED_LOCAL_ENV_KEYS = new Set(
  [...MANAGED_EXEC_ENV_VARS, 'HELMX_TOKEN'].map((k) => k.toUpperCase()),
)

export interface NormalizedOpenPipeProcessInput {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>> | undefined
  readonly detached: boolean
  readonly detachable: boolean
  readonly timeoutMs: number
}

/** Strict boundary validation for `OpenPipeProcessInput` (shared by local and remote Hub paths). */
export function normalizeOpenPipeProcessInput(input: OpenPipeProcessInput): NormalizedOpenPipeProcessInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HelmxError('validation_error', 'openPipeProcess input must be a plain object', 400)
  }
  const raw = input as unknown as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      throw new HelmxError(
        'validation_error',
        `openPipeProcess input contains unknown field '${key}'`,
        400,
        { key },
      )
    }
  }
  const command = raw['command']
  if (
    typeof command !== 'string' ||
    command.length === 0 ||
    command.length > MAX_STRING_ARG_BYTES ||
    command.includes('\u0000')
  ) {
    throw new HelmxError(
      'validation_error',
      'openPipeProcess command must be a non-empty string without NUL bytes (<= 4096 chars)',
      400,
    )
  }
  const rawArgs = raw['args']
  let args: string[] = []
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) {
      throw new HelmxError('validation_error', 'openPipeProcess args must be an array of strings', 400)
    }
    args = []
    for (let i = 0; i < rawArgs.length; i++) {
      const item = rawArgs[i]
      if (typeof item !== 'string' || item.includes('\u0000')) {
        throw new HelmxError(
          'validation_error',
          `openPipeProcess args[${i}] must be a string without NUL bytes`,
          400,
          { index: i },
        )
      }
      args.push(item)
    }
  }
  const cwd = raw['cwd']
  if (
    typeof cwd !== 'string' ||
    cwd.length === 0 ||
    cwd.length > MAX_STRING_ARG_BYTES ||
    cwd.includes('\u0000')
  ) {
    throw new HelmxError(
      'validation_error',
      'openPipeProcess cwd must be a non-empty string without NUL bytes (<= 4096 chars)',
      400,
    )
  }
  const rawEnv = raw['env']
  let env: Record<string, string> | undefined
  if (rawEnv !== undefined) {
    if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
      throw new HelmxError('validation_error', 'openPipeProcess env must be a string map', 400)
    }
    env = {}
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (k.length === 0 || k.includes('=') || k.includes('\u0000')) {
        throw new HelmxError(
          'validation_error',
          `openPipeProcess env contains invalid key ${JSON.stringify(k)}`,
          400,
        )
      }
      if (typeof v !== 'string' || v.includes('\u0000')) {
        throw new HelmxError(
          'validation_error',
          `openPipeProcess env[${JSON.stringify(k)}] must be a string without NUL bytes`,
          400,
        )
      }
      env[k] = v
    }
  }
  const detached = raw['detached']
  if (detached !== undefined && typeof detached !== 'boolean') {
    throw new HelmxError('validation_error', 'openPipeProcess detached must be a boolean', 400)
  }
  const detachable = raw['detachable']
  if (detachable !== undefined && typeof detachable !== 'boolean') {
    throw new HelmxError('validation_error', 'openPipeProcess detachable must be a boolean', 400)
  }
  const timeoutMs = raw['timeoutMs']
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new HelmxError(
      'validation_error',
      'openPipeProcess timeoutMs must be a positive finite number',
      400,
    )
  }
  return {
    command,
    args,
    cwd,
    env,
    detached: detached === true,
    detachable: detachable === true,
    timeoutMs: timeoutMs !== undefined ? Math.floor(timeoutMs) : DEFAULT_PIPE_TIMEOUT_MS,
  }
}

function buildLocalPipeEnv(
  explicitEnv: Readonly<Record<string, string>> | undefined,
  cliBinDir?: () => string | undefined,
): NodeJS.ProcessEnv {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (STRIPPED_LOCAL_ENV_KEYS.has(key.toUpperCase())) continue
    merged[key] = value
  }
  const binDir = cliBinDir?.()
  if (binDir) {
    prependEnvPath(merged, binDir)
  }
  if (explicitEnv !== undefined) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      setEnvEntry(merged, key, value)
    }
  }
  return merged
}

export interface OpenLocalPipeOptions {
  signal?: AbortSignal
  cliBinDir?: () => string | undefined
}

export async function openLocalPipeProcess(
  input: OpenPipeProcessInput,
  options: OpenLocalPipeOptions = {},
): Promise<PipeProcessHandle> {
  const normalized = normalizeOpenPipeProcessInput(input)
  const { signal, cliBinDir } = options
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local' })
  }

  const pipeId = randomUUID()
  const child = spawn(normalized.command, [...normalized.args], {
    cwd: normalized.cwd,
    env: buildLocalPipeEnv(normalized.env, cliBinDir),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: normalized.detached,
  })

  // Wait for spawn confirmation (or immediate ENOENT/EACCES error) before returning handle.
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      child.removeListener('spawn', onSpawn)
      child.removeListener('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const onSpawn = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new HelmxError(
          'node_pipe_spawn_failed',
          `local pipe spawn failed (${normalized.command}): ${err.message}`,
          502,
          { nodeId: 'local', pipeId, command: normalized.command },
        ),
      )
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        child.kill('SIGTERM')
      } catch {
        // Not spawned yet or already exited.
      }
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      reject(new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local', pipeId }))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore.
      }
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      reject(
        new HelmxError(
          'node_pipe_timeout',
          `local pipe spawn timed out after ${normalized.timeoutMs}ms`,
          504,
          { nodeId: 'local', pipeId },
        ),
      )
    }, normalized.timeoutMs)
    timer.unref?.()

    child.once('spawn', onSpawn)
    child.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

  let exitedSettled = false
  let closed = false
  let resolveExited!: (result: PipeProcessExit) => void
  let rejectExited!: (error: HelmxError) => void
  const exited = new Promise<PipeProcessExit>((resolve, reject) => {
    resolveExited = resolve
    rejectExited = reject
  })
  exited.catch(() => undefined)

  // Suppress unhandled EPIPE errors on stdin when child exits before stdin flushes.
  child.stdin.on('error', () => undefined)

  child.once('close', (code, sig) => {
    if (exitedSettled) return
    exitedSettled = true
    resolveExited({ exitCode: code ?? null, signal: sig ?? null })
  })

  child.once('error', (err) => {
    if (exitedSettled) return
    exitedSettled = true
    rejectExited(
      new HelmxError(
        'node_pipe_closed',
        `local pipe process error: ${err.message}`,
        502,
        { nodeId: 'local', pipeId },
      ),
    )
  })

  const kill = (sig: NodeJS.Signals = 'SIGTERM'): void => {
    if (exitedSettled) return
    try {
      // Kill only the direct child PID (preserving detached background daemons such as tmux server).
      child.kill(sig)
    } catch {
      // Process may have already exited.
    }
  }

  const close = (): void => {
    if (closed) return
    closed = true
    if (!exitedSettled) {
      kill('SIGTERM')
    }
    try {
      child.stdin.destroy()
    } catch {
      // Ignore.
    }
    const forceTimer = setTimeout(() => {
      if (!exitedSettled) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore.
        }
      }
      child.stdout.destroy()
      child.stderr.destroy()
    }, 2_000)
    forceTimer.unref?.()
    void exited.finally(() => clearTimeout(forceTimer))
  }

  return {
    pipeId,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill,
    close,
  }
}
