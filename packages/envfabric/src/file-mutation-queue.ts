/**
 * Unified per-process file mutation & logical target lock (`sharedFileMutationMutex`).
 */
import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { KeyedAsyncMutex } from '@helmx/env-io'
import { normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol'

const MAX_CANONICAL_SYMLINK_HOPS = 40
const MAX_KEY_REDIRECTS = 8
const enqueueListeners = new Set<(event: { key: string; waiting: boolean }) => void>()

export const sharedFileMutationMutex = new KeyedAsyncMutex({
  reentrantError: (key) => {
    const canonical = key.split('\u0000')[1] ?? key
    return Object.assign(
      new Error(
        `file_mutation_queue_reentrant: mutation queue for path ${canonical} is non-reentrant—fn must not re-queue the same file ` +
          '(common cause: calling write/edit tools or ScopedNodeFs mutations on the same file inside a held lock; acquire outside the lock or write directly inside fn)',
      ),
      { code: 'lock_reentrant' },
    )
  },
  onEnqueue: (event) => { for (const listener of [...enqueueListeners]) listener(event) },
})

export const lockNamespaceForNodeId = (nodeId: string): string => (nodeId === 'local' ? 'node:local' : `remote:${nodeId}`)
export const normalizeLockNamespace = (envId: string): string => (envId === 'local' ? 'node:local' : envId)

export function stripLockTrailingSep(targetPath: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') return targetPath === '/' ? '/' : (targetPath.replace(/\/+$/, '') || '/')
  if (targetPath === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(targetPath)) return `${targetPath[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(targetPath)) return `${targetPath.replace(/[\\/]+$/, '')}\\`
  return targetPath.replace(/[\\/]+$/, '') || '\\'
}

export function normalizeRemoteLockPath(rawPath: string, shapeHint?: 'posix' | 'win32'): string {
  const shape = shapeHint ?? targetPathShape(rawPath) ?? 'posix'
  const normalized = normalizeTargetPath(rawPath, shape)
  const stripped = stripLockTrailingSep(normalized.ok ? normalized.path : pathRulesForShape(shape).normalize(rawPath), shape)
  return shape === 'win32' ? stripped.toLowerCase() : stripped
}

function unwrapOrThrow<T>(result: { ok: true; value: T } | { ok: false; error: FileError }): T {
  if (result.ok) return result.value
  throw result.error
}

async function canonicalPath(env: ExecutionEnv, absolutePath: string, context: Context): Promise<string> {
  const direct = await env.canonicalPath(absolutePath, context)
  if (direct.ok) return direct.value
  if (direct.error.code === 'not_supported') return absolutePath
  if (direct.error.code !== 'not_found' && direct.error.code !== 'not_directory') throw direct.error
  const parent = unwrapOrThrow(await env.joinPath([absolutePath, '..'], context))
  if (parent === absolutePath || !absolutePath.startsWith(parent)) return absolutePath
  const name = absolutePath.slice(parent.length + (/[/\\]$/.test(parent) ? 0 : 1))
  return name ? unwrapOrThrow(await env.joinPath([await canonicalPath(env, parent, context), name], context)) : absolutePath
}

async function localCanonical(absolutePath: string, hops = 0): Promise<string> {
  try {
    return await realpath(absolutePath)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    const parent = dirname(absolutePath)
    if (parent === absolutePath) return absolutePath
    const candidate = join(await localCanonical(parent, hops), basename(absolutePath))
    if (code === 'ENOENT') {
      try {
        if ((await lstat(candidate)).isSymbolicLink()) {
          if (hops >= MAX_CANONICAL_SYMLINK_HOPS) {
            throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, stat '${absolutePath}'`), { code: 'ELOOP', path: absolutePath })
          }
          return await localCanonical(resolve(dirname(candidate), await readlink(candidate)), hops + 1)
        }
      } catch (lstatErr) {
        const lc = (lstatErr as { code?: string }).code
        if (lc !== 'ENOENT' && lc !== 'ENOTDIR') throw lstatErr
      }
    }
    return candidate
  }
}

export async function localCanonicalLockPath(rawPath: string, opts: { fallbackOnLoop?: boolean } = {}): Promise<string> {
  const normalized = resolve(rawPath)
  try {
    return await localCanonical(normalized)
  } catch (error) {
    if (opts.fallbackOnLoop && (error as { code?: string }).code === 'ELOOP') return normalized
    throw error
  }
}

async function mutationKey(env: ExecutionEnv, path: string, context: Context): Promise<string> {
  const ns = normalizeLockNamespace(env.id)
  const absolute = unwrapOrThrow(await env.absolutePath(path, context))
  if (ns === 'node:local') {
    const direct = await env.canonicalPath(absolute, context)
    if (direct.ok) return `${ns}\u0000${direct.value}`
    if (direct.error.code === 'not_found' || direct.error.code === 'not_directory') return `${ns}\u0000${await localCanonicalLockPath(absolute)}`
    if (direct.error.code === 'not_supported') return `${ns}\u0000${resolve(absolute)}`
    throw direct.error
  }
  return `${ns}\u0000${normalizeRemoteLockPath(await canonicalPath(env, absolute, context))}`
}

export async function runWithResolvedLockKey<T>(
  mutex: KeyedAsyncMutex,
  resolveKey: () => Promise<string>,
  fn: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  let key = await resolveKey()
  for (let redirect = 0; ; redirect += 1) {
    const outcome = await mutex.withLock(
      key,
      async () => {
        const currentKey = await resolveKey()
        if (currentKey === key) return { matched: true as const, value: await fn() }
        if (redirect >= MAX_KEY_REDIRECTS) {
          throw new Error(`file_mutation_queue_redirect_limit: canonical path for ${currentKey.split('\u0000')[1] ?? currentKey} kept changing across ${MAX_KEY_REDIRECTS} lock redirects`)
        }
        return { matched: false as const, nextKey: currentKey }
      },
      signal,
    )
    if (outcome.matched) return outcome.value
    key = outcome.nextKey
  }
}

export const envWithFileMutationQueue = <T>(env: ExecutionEnv, path: string, fn: () => Promise<T>, context: Context): Promise<T> =>
  runWithResolvedLockKey(sharedFileMutationMutex, () => mutationKey(env, path, context), fn, context.abortSignal)

export const localWithFileMutationQueue = <T>(absolutePath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
  runWithResolvedLockKey(sharedFileMutationMutex, async () => `node:local\u0000${await localCanonicalLockPath(absolutePath)}`, fn, signal)

export const fileMutationQueueSize = (): number => sharedFileMutationMutex.size

export function onFileMutationEnqueue(listener: (event: { key: string; waiting: boolean }) => void): () => void {
  enqueueListeners.add(listener)
  return () => { enqueueListeners.delete(listener) }
}
