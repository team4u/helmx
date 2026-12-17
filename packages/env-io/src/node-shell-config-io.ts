/**
 * Native Node.js host shell probing, process-tree termination, and bounded subprocess execution.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath as fsRealpath } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { getEnvEntry } from './process-env.js'
import { resolveShellConfigWithIo, type ResolveShellResult, type ShellProbeIo } from './shell-config.js'

const KILL_EXIT_WAIT_MS = 10_000
const MAX_PROBE_STDOUT_CHARS = 64 * 1024

/**
 * Terminate a process tree (`taskkill /F /T` on Windows; process-group `SIGKILL` on POSIX).
 * Fire-and-forget by design: it only proves the kill was *issued*. Callers that must know the process is
 * gone (before rebinding its port, deleting its files, or treating a pid as dead) follow up with
 * `killChildProcessTree`, which confirms the exit through the process handle instead of the pid.
 */
export function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const systemRoot = getEnvEntry(process.env, 'SystemRoot', 'win32') ?? 'C:\\Windows'
      const child = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore', detached: true, windowsHide: true,
      })
      child.once('error', () => {})
      child.unref()
    } catch { /* ignore */ }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch { /* already dead */ }
  }
}

export interface ExecBoundedOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  /** Tail-retained byte cap per stream (when `encoding: 'bytes'`). */
  maxBytes?: number
  /** Tail-retained UTF-16 char cap per stream (when `encoding: 'utf8'`). */
  maxChars?: number
  encoding?: 'bytes' | 'utf8'
  /** Wait up to 10s for killed child to exit before settling timeout (prevents Windows cwd locks). */
  waitForExitOnTimeout?: boolean
  unrefTimer?: boolean
}

export interface ExecBoundedResult {
  code: number | null
  stdoutBytes: Buffer
  stderrBytes: Buffer
  stdout: string
  stderr: string
  timedOut: boolean
  stdoutTruncated: boolean
  stderrTruncated: boolean
  spawnError?: Error
}

function appendTailBytes(buf: { chunks: Buffer[]; total: number; truncated: boolean }, chunk: Buffer, cap: number): void {
  if (chunk.byteLength === 0 || cap <= 0) {
    if (chunk.byteLength > 0) buf.truncated = true
    return
  }
  if (chunk.byteLength >= cap) {
    buf.chunks = [chunk.subarray(chunk.byteLength - cap)]
    buf.total = cap
    buf.truncated = true
    return
  }
  buf.chunks.push(chunk)
  buf.total += chunk.byteLength
  while (buf.total > cap && buf.chunks.length > 0) {
    const excess = buf.total - cap
    const head = buf.chunks[0]!
    if (head.byteLength <= excess) {
      buf.chunks.shift()
      buf.total -= head.byteLength
    } else {
      buf.chunks[0] = head.subarray(excess)
      buf.total -= excess
    }
    buf.truncated = true
  }
}

function appendTailChars(buf: { text: string; truncated: boolean }, chunk: string, cap: number): void {
  if (cap <= 0) {
    if (chunk.length > 0) buf.truncated = true
    buf.text = ''
    return
  }
  if (chunk.length >= cap) {
    buf.truncated = buf.truncated || buf.text.length > 0 || chunk.length > cap
    buf.text = chunk.slice(chunk.length - cap)
    return
  }
  const combined = buf.text + chunk
  if (combined.length > cap) {
    buf.text = combined.slice(combined.length - cap)
    buf.truncated = true
  } else {
    buf.text = combined
  }
}

/**
 * Wait (bounded) for `child` to exit through its process handle. Resolves `true` once the exit is
 * confirmed, `false` when `timeoutMs` elapses first. Unlike pid polling this cannot be fooled by pid
 * reuse: Windows recycles a dead process's pid almost immediately, so a bare `isProcessAlive(pid)`
 * check may observe an unrelated new process. The deadline stays ref'd because callers await this
 * promise to decide what happens next (an unref'd timer could let a process with only unref'd
 * children exit before the caller's rollback runs).
 */
export function waitForChildExit(child: ChildProcess, timeoutMs: number = KILL_EXIT_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return }
    const deadline = setTimeout(() => resolve(false), timeoutMs)
    child.once('exit', () => { clearTimeout(deadline); resolve(true) })
  })
}

/**
 * Terminate `child`'s process tree and wait for the exit to be confirmed through the process handle.
 * Resolves `true` once exited, `false` when `timeoutMs` elapses with the process still alive — such a
 * result must be surfaced in diagnostics (the process may still hold its port), never swallowed.
 */
export async function killChildProcessTree(child: ChildProcess, timeoutMs: number = KILL_EXIT_WAIT_MS): Promise<boolean> {
  if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) killProcessTree(child.pid)
  return waitForChildExit(child, timeoutMs)
}

/** Shared shell-free bounded subprocess runner with tail-capped output and process-tree timeout kill. */
export function execBounded(
  command: string,
  args: readonly string[],
  options: ExecBoundedOptions,
): Promise<ExecBoundedResult> {
  const mode = options.encoding ?? 'utf8'
  const cap = mode === 'bytes' ? (options.maxBytes ?? 256 * 1024) : (options.maxChars ?? 400_000)
  const emptyResult = (spawnError: Error): ExecBoundedResult => ({
    code: null, stdoutBytes: Buffer.alloc(0), stderrBytes: Buffer.alloc(0),
    stdout: '', stderr: '', timedOut: false, stdoutTruncated: false, stderrTruncated: false, spawnError,
  })
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(command, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      resolve(emptyResult(error instanceof Error ? error : new Error(String(error))))
      return
    }
    const outB = { chunks: [] as Buffer[], total: 0, truncated: false }
    const errB = { chunks: [] as Buffer[], total: 0, truncated: false }
    const outS = { text: '', truncated: false }
    const errS = { text: '', truncated: false }
    if (mode === 'utf8') {
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (c: string) => appendTailChars(outS, c, cap))
      child.stderr?.on('data', (c: string) => appendTailChars(errS, c, cap))
    } else {
      child.stdout?.on('data', (c: Buffer | string) => appendTailBytes(outB, typeof c === 'string' ? Buffer.from(c, 'utf8') : c, cap))
      child.stderr?.on('data', (c: Buffer | string) => appendTailBytes(errB, typeof c === 'string' ? Buffer.from(c, 'utf8') : c, cap))
    }
    let settled = false
    let killing = false
    const finish = (code: number | null, timedOut: boolean, spawnError?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const concat = (b: typeof outB) => (b.total === 0 ? Buffer.alloc(0) : b.chunks.length === 1 ? b.chunks[0]! : Buffer.concat(b.chunks, b.total))
      resolve({
        code,
        stdoutBytes: mode === 'bytes' ? concat(outB) : Buffer.alloc(0),
        stderrBytes: mode === 'bytes' ? concat(errB) : Buffer.alloc(0),
        stdout: mode === 'utf8' ? outS.text : '',
        stderr: mode === 'utf8' ? errS.text : '',
        timedOut,
        stdoutTruncated: mode === 'bytes' ? outB.truncated : outS.truncated,
        stderrTruncated: mode === 'bytes' ? errB.truncated : errS.truncated,
        ...(spawnError !== undefined ? { spawnError } : {}),
      })
    }
    const timer = setTimeout(() => {
      if (settled) return
      killing = true
      if (child.pid !== undefined) killProcessTree(child.pid)
      else child.kill('SIGKILL')
      const done = () => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        finish(null, true)
      }
      if (options.waitForExitOnTimeout) void waitForChildExit(child).then(done)
      else done()
    }, options.timeoutMs)
    if (options.unrefTimer !== false) timer.unref?.()
    child.on('error', (error) => finish(null, false, error))
    child.on('close', (code) => {
      if (killing) return
      finish(code, false)
    })
  })
}

async function execProbeCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; status: number | null }> {
  return await new Promise((resolve) => {
    let stdout = ''
    let settled = false
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch {
      resolve({ stdout: '', status: null })
      return
    }
    const finish = (result: { stdout: string; status: number | null }): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.stdout?.removeAllListeners('data')
      child.stdout?.destroy()
      resolve(result)
    }
    const timeout = setTimeout(() => {
      if (child.pid !== undefined) killProcessTree(child.pid)
      child.unref?.()
      finish({ stdout: '', status: null })
    }, timeoutMs)
    timeout.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.once('error', () => {})
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_PROBE_STDOUT_CHARS) stdout += chunk.slice(0, MAX_PROBE_STDOUT_CHARS - stdout.length)
    })
    child.once('error', () => finish({ stdout: '', status: null }))
    child.once('close', (status) => finish({ stdout, status }))
  })
}

const pathExists = (targetPath: string): Promise<boolean> =>
  access(targetPath, constants.F_OK).then(() => true, () => false)

const safeRealpath = (targetPath: string): Promise<string | null> =>
  fsRealpath(targetPath).catch(() => null)

/** Build a `ShellProbeIo` backed by the current Node.js host, allowing test overrides. */
export function createNodeShellProbeIo(overrides: Partial<ShellProbeIo> = {}): ShellProbeIo {
  return {
    platform: overrides.platform ?? process.platform,
    env: overrides.env ?? process.env,
    homedir: overrides.homedir ?? os.homedir,
    pathExists: overrides.pathExists ?? pathExists,
    realpath: overrides.realpath ?? safeRealpath,
    execProbe: overrides.execProbe ?? execProbeCommand,
  }
}

/** Resolve available host bash configuration (shared by the Hub local runtime and `@helmx/node`). */
export async function resolveHostShellConfig(
  customShellPath?: string,
  io?: ShellProbeIo,
): Promise<ResolveShellResult> {
  return resolveShellConfigWithIo(customShellPath, io ?? createNodeShellProbeIo())
}
