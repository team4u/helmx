/**
 * Local in-process bidirectional pipe process implementation (`nodeId === 'local'`) and shared
 * boundary validation for `OpenPipeProcessInput`.
 *
 * Strips managed `HELMX_*` / `HELMX_TOKEN` env vars from inherited `process.env`, then removes every
 * variable matched by `input.unsetEnv` (exact name or `*` glob; case-insensitive on `win32`) BEFORE
 * overlaying explicit `input.env` (so `env` always wins over `unsetEnv`), waits for `'spawn'` vs `'error'`
 * before returning `PipeProcessHandle`, and resolves `exited` only after stdio streams have drained (`'close'`).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { applyUnsetEnv, normalizePipeProcessInput, prependEnvPath, setEnvEntry } from '@helmx/env-io'
import {
  HelmxError,
  type OpenPipeProcessInput,
  type PipeProcessExit,
  type PipeProcessHandle,
} from '@helmx/protocol'
import { MANAGED_EXEC_ENV_VARS } from './scoped-env.js'

const STRIPPED_LOCAL_ENV_KEYS = new Set(
  [...MANAGED_EXEC_ENV_VARS, 'HELMX_TOKEN'].map((k) => k.toUpperCase()),
)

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

/** Strict boundary validation for `OpenPipeProcessInput` (shared by local and remote Hub paths). */
export function normalizeOpenPipeProcessInput(input: OpenPipeProcessInput): NormalizedOpenPipeProcessInput {
  const res = normalizePipeProcessInput(input, { label: 'openPipeProcess' })
  if (!res.ok) {
    throw new HelmxError('validation_error', res.message, 400, res.details)
  }
  const { command, args, cwd, env, unsetEnv, detached, detachable, timeoutMs } = res.value
  return { command, args, cwd, env, unsetEnv, detached, detachable, timeoutMs }
}

function buildLocalPipeEnv(
  explicitEnv: Readonly<Record<string, string>> | undefined,
  unsetEnv: readonly string[] | undefined,
  cliBinDir?: () => string | undefined,
): NodeJS.ProcessEnv {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (STRIPPED_LOCAL_ENV_KEYS.has(key.toUpperCase())) continue
    merged[key] = value
  }
  // Inherited baseline is pruned before PATH prepend and explicit overlay so `env` entries always win.
  applyUnsetEnv(merged, unsetEnv)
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
    env: buildLocalPipeEnv(normalized.env, normalized.unsetEnv, cliBinDir),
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
    const teardownUnspawnedChild = (): void => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Not spawned yet or already exited.
      }
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      teardownUnspawnedChild()
      reject(new HelmxError('aborted', 'local pipe process cancelled', 499, { nodeId: 'local', pipeId }))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      teardownUnspawnedChild()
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

  // Suppress unhandled EPIPE / sibling-detach stream errors across stdio streams.
  const noopError = (): void => undefined
  child.stdin.on('error', noopError)
  child.stdout.on('error', noopError)
  child.stderr.on('error', noopError)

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
