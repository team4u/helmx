/**
 * Unified per-process file mutation & logical target lock (`sharedFileMutationMutex`).
 *
 * Why unified: kernel `write`/`edit` tools (`envWithFileMutationQueue`), direct local disk writers
 * (`localWithFileMutationQueue`), `EnvFabric.execution.withTargetLock`, and all `ScopedNodeFs`
 * mutating operations (`writeTextCas`, `updateTextCas`, `editText`, `createExclusive`, `writeBinary`,
 * `removeFile`, `renameFile`, `createDir`, `renameDir`, `removeDir`) MUST share one `KeyedAsyncMutex`
 * and one canonical key namespace so concurrent edits on the same `(nodeId, canonicalPath)` strictly
 * serialize regardless of which entrypoint was called.
 *
 * Lock contract:
 * - Key = `${namespace}\u0000${canonicalOrNormalizedPath}`:
 *   - Local Hub FS (`nodeId === 'local'` or `env.id === 'node:local'`): namespace `'node:local'`;
 *     canonicalized via `realpath` + recursive missing-ancestor walk + dangling-symlink resolution;
 *   - Remote BYOM nodes (`nodeId !== 'local'` or `env.id === 'remote:<nodeId>'`): namespace `'remote:<nodeId>'`;
 *     normalized via target OS path rules (`normalizeTargetPath` + trailing-sep stripping + win32 lowercasing),
 *     NEVER touching local `node:fs`;
 * - Only holds the queue over `fn` (the read-modify-write window); never holds locks across unrelated
 *   files or blocks read-only operations;
 * - Self-cleaning tail promises (see `KeyedAsyncMutex`): cancelled queued tasks reject immediately while
 *   keeping the Map slot alive until predecessors settle; zero leak over long runs;
 * - Non-reentrant: re-entering the lock for the same canonical key within the same async chain (tracked via
 *   `AsyncLocalStorage`, including across `withTargetLock` <-> `envWithFileMutationQueue`) fails immediately
 *   with `code: 'lock_reentrant'` (`file_mutation_queue_reentrant: ...`) instead of deadlocking silently.
 *
 * Honest boundaries (not guaranteed):
 * - Does not lock bash or other OS processes—shell and external tools can still race on files;
 * - Not a distributed lock across processes/Hubs (single-Hub per node deployment model);
 * - Trusted plugins can still bypass this queue via `node:fs` or `bash` directly (no sandbox promise).
 */

import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { KeyedAsyncMutex } from '@helmx/env-io'
import { normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol'

/** Internal/test queue-enqueue notification listeners (exposed only via `@helmx/envfabric/testing`). */
const enqueueListeners = new Set<(event: { key: string; waiting: boolean }) => void>()

/**
 * Process-wide unified mutex backing `envWithFileMutationQueue`, `localWithFileMutationQueue`,
 * `createTargetLock` (default), and `ScopedNodeFs` mutations.
 * Carries BOTH `code: 'lock_reentrant'` (for `withTargetLock` -> `HelmxError('lock_reentrant', ..., 409)`)
 * AND the `file_mutation_queue_reentrant` message prefix (for `file-mutation-queue` callers/diagnostics).
 */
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
  onEnqueue: (event) => {
    for (const listener of [...enqueueListeners]) listener(event)
  },
})

/** Map a logical `nodeId` (`'local'` or remote id) to the unified lock namespace (`'node:local'` | `'remote:<id>'`). */
export function lockNamespaceForNodeId(nodeId: string): string {
  return nodeId === 'local' ? 'node:local' : `remote:${nodeId}`
}

/** Normalize an `ExecutionEnv.id` to the unified lock namespace (`'local'` -> `'node:local'`; others preserved). */
export function normalizeLockNamespace(envId: string): string {
  return envId === 'local' ? 'node:local' : envId
}

/** Strip trailing non-root separators while preserving `/` and Windows drive/UNC roots (`C:\`, `\\s\share\`). */
export function stripLockTrailingSep(targetPath: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (targetPath === '/') return '/'
    const trimmed = targetPath.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  if (targetPath === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(targetPath)) {
    return `${targetPath[0]!.toUpperCase()}:\\`
  }
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(targetPath)) {
    return `${targetPath.replace(/[\\/]+$/, '')}\\`
  }
  const trimmed = targetPath.replace(/[\\/]+$/, '')
  return trimmed === '' ? '\\' : trimmed
}

/**
 * Normalize a remote target path for lock keying using pure target OS rules (NEVER touches local `node:fs`).
 * Windows targets unify drive/WSL/slash views and lowercase for case-insensitive mutual exclusion.
 */
export function normalizeRemoteLockPath(rawPath: string, shapeHint?: 'posix' | 'win32'): string {
  const shape = shapeHint ?? targetPathShape(rawPath) ?? 'posix'
  const normalized = normalizeTargetPath(rawPath, shape)
  const pathStr = normalized.ok ? normalized.path : pathRulesForShape(shape).normalize(rawPath)
  const stripped = stripLockTrailingSep(pathStr, shape)
  return shape === 'win32' ? stripped.toLowerCase() : stripped
}

/** Rethrow env Result errors as exceptions so callers propagate failures rather than swallowing them. */
async function unwrapOrThrow<T>(result: { ok: true; value: T } | { ok: false; error: FileError }): Promise<T> {
  if (result.ok) return result.value
  throw result.error
}

/**
 * Canonical path resolution over `ExecutionEnv`: if the target does not exist, walk up to the canonical parent
 * directory and append the basename so new file creation (`write`) and subsequent `edit`s under symlinked dirs
 * share one key. Both `ENOTDIR` (`not_directory`) and `ENOENT` (`not_found`) walk upward identically to
 * `localCanonical`.
 */
async function canonicalPath(env: ExecutionEnv, absolutePath: string, context: Context): Promise<string> {
  const direct = await env.canonicalPath(absolutePath, context)
  if (direct.ok) return direct.value
  if (direct.error.code === 'not_supported') return absolutePath
  if (direct.error.code !== 'not_found' && direct.error.code !== 'not_directory') throw direct.error
  // Join/split via env so segment separators match the target filesystem.
  const parent = await unwrapOrThrow(await env.joinPath([absolutePath, '..'], context))
  if (parent === absolutePath || !absolutePath.startsWith(parent)) return absolutePath
  const name = absolutePath.slice(parent.length + (/[/\\]$/.test(parent) ? 0 : 1))
  if (name === '') return absolutePath
  const parentCanonical = await canonicalPath(env, parent, context)
  return unwrapOrThrow(await env.joinPath([parentCanonical, name], context))
}

const MAX_CANONICAL_SYMLINK_HOPS = 40
const MAX_KEY_REDIRECTS = 8

/**
 * Local canonicalization: resolves via `node:fs` `realpath`, recursively walks up on `ENOENT` / `ENOTDIR`
 * to the nearest existing canonical ancestor, and follows dangling symlinks to their canonical parent +
 * target name so writes via dangling symlinks share the same queue key as direct writes to the target.
 * Real I/O errors (`EACCES`, `EIO`, `ELOOP`, etc.) are rethrown so real faults are never masked.
 */
async function localCanonical(absolutePath: string, hops = 0): Promise<string> {
  try {
    return await realpath(absolutePath)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    const parent = dirname(absolutePath)
    // Termination condition: parent equals self (pathological filesystem where `realpath('/')` fails); stop recursing.
    if (parent === absolutePath) return absolutePath
    const candidate = join(await localCanonical(parent, hops), basename(absolutePath))
    if (code === 'ENOENT') {
      try {
        const st = await lstat(candidate)
        if (st.isSymbolicLink()) {
          if (hops >= MAX_CANONICAL_SYMLINK_HOPS) {
            throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, stat '${absolutePath}'`), {
              code: 'ELOOP',
              path: absolutePath,
            })
          }
          const linkTarget = await readlink(candidate)
          return await localCanonical(resolve(dirname(candidate), linkTarget), hops + 1)
        }
      } catch (lstatErr) {
        const lstatCode = (lstatErr as { code?: string }).code
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') throw lstatErr
      }
    }
    return candidate
  }
}

/**
 * Resolve a local path to its canonical lock path (`resolve` + `localCanonical`).
 * When `fallbackOnLoop` is true (used by `withTargetLock` so `ScopedNodeFs` containment checks can emit
 * structured `HelmxError` on symlink cycles), `ELOOP` falls back to the lexically resolved absolute path.
 */
export async function localCanonicalLockPath(
  rawPath: string,
  opts: { fallbackOnLoop?: boolean } = {},
): Promise<string> {
  const normalized = resolve(rawPath)
  try {
    return await localCanonical(normalized)
  } catch (error) {
    if (opts.fallbackOnLoop && (error as { code?: string }).code === 'ELOOP') {
      return normalized
    }
    throw error
  }
}

/** Queue key: unified namespace + canonical/normalized path. */
async function mutationKey(env: ExecutionEnv, path: string, context: Context): Promise<string> {
  const ns = normalizeLockNamespace(env.id)
  const absolute = await unwrapOrThrow(await env.absolutePath(path, context))
  if (ns === 'node:local') {
    const direct = await env.canonicalPath(absolute, context)
    if (direct.ok) return `${ns}\u0000${direct.value}`
    if (direct.error.code === 'not_found' || direct.error.code === 'not_directory') {
      return `${ns}\u0000${await localCanonicalLockPath(absolute)}`
    }
    if (direct.error.code === 'not_supported') {
      return `${ns}\u0000${resolve(absolute)}`
    }
    throw direct.error
  }
  const canon = await canonicalPath(env, absolute, context)
  return `${ns}\u0000${normalizeRemoteLockPath(canon)}`
}

/**
 * Acquire a lock on `mutex` for the dynamically resolved key; re-resolves the canonical key upon
 * acquiring the lock and redirects cleanly (releasing the stale lock first, bounded by `MAX_KEY_REDIRECTS`)
 * if a symlink target changed while queued.
 */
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
        if (currentKey === key) {
          return { matched: true as const, value: await fn() }
        }
        if (redirect >= MAX_KEY_REDIRECTS) {
          const canonical = currentKey.split('\u0000')[1] ?? currentKey
          throw new Error(
            `file_mutation_queue_redirect_limit: canonical path for ${canonical} kept changing across ${MAX_KEY_REDIRECTS} lock redirects`,
          )
        }
        return { matched: false as const, nextKey: currentKey }
      },
      signal,
    )
    if (outcome.matched) return outcome.value
    key = outcome.nextKey
  }
}

/**
 * Strictly serialize mutations to the same canonical file; cancellations while queued reject immediately.
 * Shares the unified mutex and canonical key namespace with `localWithFileMutationQueue`, `withTargetLock`,
 * and all `ScopedNodeFs` mutating methods.
 */
export async function envWithFileMutationQueue<T>(
  env: ExecutionEnv,
  path: string,
  fn: () => Promise<T>,
  context: Context,
): Promise<T> {
  return runWithResolvedLockKey(
    sharedFileMutationMutex,
    () => mutationKey(env, path, context),
    fn,
    context.abortSignal,
  )
}

/**
 * Local Hub disk file mutation queue (shares key namespace `'node:local'`, canonicalization rules, and
 * mutex instance with `envWithFileMutationQueue`, `withTargetLock`, and `ScopedNodeFs`).
 */
export async function localWithFileMutationQueue<T>(
  absolutePath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return runWithResolvedLockKey(
    sharedFileMutationMutex,
    async () => `node:local\u0000${await localCanonicalLockPath(absolutePath)}`,
    fn,
    signal,
  )
}

/** Current unified lock queue size (diagnostics/testing only; exposed only via `@helmx/envfabric/testing`). */
export function fileMutationQueueSize(): number {
  return sharedFileMutationMutex.size
}

/** Subscribe to unified lock enqueue events (diagnostics/testing only; exposed only via `@helmx/envfabric/testing`). */
export function onFileMutationEnqueue(listener: (event: { key: string; waiting: boolean }) => void): () => void {
  enqueueListeners.add(listener)
  return () => {
    enqueueListeners.delete(listener)
  }
}
