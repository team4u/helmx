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

function captureOutput(stream: ChildProcess['stdout'], mode: 'bytes' | 'utf8' | 'probe', cap: number) {
  const output = { chunks: [] as Buffer[], total: 0, text: '', truncated: false }
  if (mode === 'bytes') {
    stream?.on('data', (chunk: Buffer | string) => appendTailBytes(output, typeof chunk === 'string' ? Buffer.from(chunk) : chunk, cap))
  } else {
    stream?.setEncoding('utf8')
    if (mode === 'probe') stream?.once('error', () => {})
    stream?.on('data', (chunk: string) => {
      if (!chunk.length) return
      // Shell lookup takes the first match. Service logs and update diagnostics need the tail.
      if (mode === 'probe') {
        if (output.text.length < cap) output.text += chunk.slice(0, cap - output.text.length)
        return
      }
      if (output.text.length + chunk.length > cap) output.truncated = true
      const combined = chunk.length >= cap ? chunk : output.text + chunk
      output.text = combined.length > cap ? combined.slice(combined.length - cap) : combined
    })
  }
  return output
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
  return runBounded(command, args, options, options.encoding ?? 'utf8')
}

function runBounded(command: string, args: readonly string[], options: ExecBoundedOptions, mode: 'bytes' | 'utf8' | 'probe') {
  const cap = mode === 'bytes' ? (options.maxBytes ?? 256 * 1024) : (options.maxChars ?? 400_000)
  const emptyResult = (spawnError: Error): ExecBoundedResult => ({
    code: null, stdoutBytes: Buffer.alloc(0), stderrBytes: Buffer.alloc(0),
    stdout: '', stderr: '', timedOut: false, stdoutTruncated: false, stderrTruncated: false, spawnError,
  })
  return new Promise<ExecBoundedResult>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(command, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        stdio: ['ignore', 'pipe', mode === 'probe' ? 'ignore' : 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      resolve(emptyResult(error instanceof Error ? error : new Error(String(error))))
      return
    }
    const stdout = captureOutput(child.stdout, mode, cap)
    const stderr = captureOutput(child.stderr, mode, cap)
    let settled = false
    let killing = false
    const finish = (code: number | null, timedOut: boolean, spawnError?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (mode === 'probe') {
        child.stdout?.removeAllListeners('data')
        child.stdout?.destroy()
      }
      const concat = (b: typeof stdout) => (b.total === 0 ? Buffer.alloc(0) : b.chunks.length === 1 ? b.chunks[0]! : Buffer.concat(b.chunks, b.total))
      resolve({
        code,
        stdoutBytes: concat(stdout),
        stderrBytes: concat(stderr),
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        ...(spawnError !== undefined ? { spawnError } : {}),
      })
    }
    const timer = setTimeout(() => {
      if (settled) return
      killing = true
      if (child.pid !== undefined) killProcessTree(child.pid)
      else if (mode !== 'probe') child.kill('SIGKILL')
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

const execProbeCommand: ShellProbeIo['execProbe'] = async (command, args, timeoutMs) => {
  const result = await runBounded(command, args, { timeoutMs, maxChars: MAX_PROBE_STDOUT_CHARS }, 'probe')
  return result.timedOut || result.spawnError ? { stdout: '', status: null } : { stdout: result.stdout, status: result.code }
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
