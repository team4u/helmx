/**
 * In-process (`withFileLock`) and cross-process (`withProcessFileLock`) file serialization
 * keyed by canonical real path (always acquire in-process before cross-process; non-reentrant).
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { withCrossProcessFileLock } from './process-utils.js'

const locks = new Map<string, Promise<unknown>>()
const PROCESS_LOCK_WAIT_MS = 10_000
const PROCESS_LOCK_POLL_MS = 25
const FRESH_LOCK_GRACE_MS = 1_500

async function lockKey(path: string): Promise<string> {
  const real = await realpath(path).catch(() => undefined)
  if (real !== undefined) return real
  const dirReal = await realpath(dirname(path)).catch(() => undefined)
  return dirReal !== undefined ? join(dirReal, basename(path)) : resolve(path)
}

export async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const key = await lockKey(path)
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => undefined)
  locks.set(key, tail)
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
  return run
}

export async function withProcessFileLock<T>(
  path: string,
  fn: () => Promise<T>,
  options?: { waitMs?: number; pollMs?: number; settleGraceMs?: number },
): Promise<T> {
  return withCrossProcessFileLock(`${await lockKey(path)}.lock`, fn, {
    waitMs: options?.waitMs ?? PROCESS_LOCK_WAIT_MS,
    pollMs: options?.pollMs ?? PROCESS_LOCK_POLL_MS,
    settleGraceMs: options?.settleGraceMs ?? FRESH_LOCK_GRACE_MS,
    onBusy: (lockFile) => new Error(`timed out waiting for concurrent file lock (${lockFile})`),
    onCorrupt: (lockFile) => new Error(`corrupt lock file content (${lockFile})`),
    onError: (lockFile, error, phase) =>
      phase === 'read' && error instanceof Error
        ? error
        : new Error(`failed to create lock file (${lockFile}): ${error instanceof Error ? error.message : String(error)}`),
  })
}
