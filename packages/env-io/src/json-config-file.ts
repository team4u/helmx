/**
 * Locked JSON config file: the pure file mechanism behind `<dataDir>/config.json`-style stores
 * (root object, 2-space indent, atomic write). Mechanism only — it knows neither which keys live
 * in the file nor who consumes them (model defaults, plugin config, node tokens, auth all share one file).
 *
 * Semantics (shared by every instance for the same file, Hub host and CLI alike):
 * - Reads run under the process-wide `withFileLock` keyed by the canonical real path, so separate in-process
 *   instances never interleave a stale read with another instance's atomic rename;
 * - Every read-modify-write (`updateBy`) holds the in-process lock first and then the cross-process
 *   `withProcessFileLock` for the same canonical path (lock order is always in-process -> cross-process, never
 *   reversed or re-entered), reads the latest on-disk root inside both, lets `mutate` validate and merge against
 *   it, and commits through `atomicWriteJson` (sibling temp + fsync + `0600` + bounded rename retry): several Hub
 *   processes racing a setup or a login therefore serialize on one lock file and never overwrite each other.
 *   An optional `beforeRename` guard runs synchronously right before the rename flips the temp file into place
 *   (on every retry) — the last point at which a policy (host writability) can still veto the commit.
 * - The root must be a JSON object on both sides of the write: a missing file reads as `{}`, corrupt JSON
 *   throws `FileParseError` and a non-object root on disk throws explicitly (never silently reset to `{}`);
 *   a `mutate` callback returning anything but a non-null, non-array object is rejected before any byte
 *   reaches the disk (file untouched, generation not advanced, listeners not notified);
 * - Every successful write or explicit invalidation bumps a process-wide write generation for the
 *   canonical path and notifies `onJsonConfigInvalidated` listeners, so derived in-memory caches
 *   (e.g. auth snapshots) can validate themselves with zero syscalls and match generations inside the lock
 *   to avoid stale backfills.
 *
 * The mechanism is not a secret store: plaintext secrets must never be written into a config file
 *   (only non-recoverable verifiers such as password hashes belong here); they belong in a credential store.
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { atomicWriteJson } from './atomic-write.js'
import { FileParseError, readJsonFileOptional } from './file-io.js'
import { withFileLock, withProcessFileLock } from './file-lock.js'

export type JsonConfigData = Record<string, unknown>

export type JsonConfigInvalidationListener = (canonicalPath: string) => void

/** Read paired with its write generation inside the file lock (for derived-cache backfill guards). */
export interface JsonConfigSnapshot {
  config: JsonConfigData
  generation: number
  /** `undefined` only while the parent directory does not exist yet (no canonical path to key a cache on). */
  canonicalPath: string | undefined
}

/**
 * Process-wide write generations keyed by canonical path, incremented on every successful `updateBy`
 * write or `invalidateCache`. Shared across instances so any consumer can validate a cached snapshot
 * against the latest generation without touching the file system.
 */
const generations = new Map<string, number>()
const invalidationListeners = new Set<JsonConfigInvalidationListener>()

/**
 * Canonical real path per resolved input path, shared by every instance for the same file: the asset reloader's
 * kernel instance and a sibling consumer (platform account service, test helper) then see one answer, and one
 * instance's `invalidateCache()` refreshes it for all of them after a symlinked directory alias is retargeted.
 * `undefined` (parent directory absent) is never cached — the next call re-resolves once the directory exists.
 */
const canonicalPaths = new Map<string, string>()

/** Latest known write generation of a canonical config path (zero syscalls; `0` when never written). */
export function getJsonConfigGeneration(canonicalPath: string): number {
  return generations.get(canonicalPath) ?? 0
}

/**
 * Register a listener notified on every write or invalidation of any `JsonConfigFile` (process-wide registry so
 * module-level derived caches can be cleared without per-instance leaks). Returns an unregister function.
 */
export function onJsonConfigInvalidated(listener: JsonConfigInvalidationListener): () => void {
  invalidationListeners.add(listener)
  return () => {
    invalidationListeners.delete(listener)
  }
}

/** Root-object contract shared by disk reads and mutate results (plain, class-less and prototype-less objects all qualify). */
function isConfigRoot(value: unknown): value is JsonConfigData {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describeRoot(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function bumpGeneration(canonicalPath: string): number {
  const next = (generations.get(canonicalPath) ?? 0) + 1
  generations.set(canonicalPath, next)
  for (const listener of invalidationListeners) {
    try {
      listener(canonicalPath)
    } catch {
      /* cache invalidation notifications must not break the primary write path */
    }
  }
  return next
}

export class JsonConfigFile {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  /**
   * Canonical real path of the file (the real path of the file itself when it exists, otherwise of its parent
   * directory plus the file name — the same key the file locks use); `undefined` while the parent directory
   * does not exist yet. Cached process-wide after the first successful resolution so derived caches can key
   * themselves with zero syscalls; `invalidateCache()` drops the cached answer for sibling instances too.
   */
  async getCanonicalPath(): Promise<string | undefined> {
    const key = resolve(this.path)
    const cached = canonicalPaths.get(key)
    if (cached !== undefined) return cached
    const realFile = await realpath(this.path).catch(() => undefined)
    if (realFile !== undefined) {
      canonicalPaths.set(key, realFile)
      return realFile
    }
    const realDir = await realpath(dirname(this.path)).catch(() => undefined)
    if (realDir === undefined) return undefined
    const canonical = join(realDir, basename(this.path))
    canonicalPaths.set(key, canonical)
    return canonical
  }

  private async readUnlocked(): Promise<JsonConfigData> {
    const value = await readJsonFileOptional(this.path)
    if (value === undefined) return {}
    if (!isConfigRoot(value)) {
      throw new FileParseError(this.path, `invalid config file structure (expected object, got ${describeRoot(value)})`)
    }
    return value
  }

  /** Read current content (returns `{}` if missing; corrupt JSON throws explicitly rather than resetting silently). */
  get(): Promise<JsonConfigData> {
    return withFileLock(this.path, () => this.readUnlocked())
  }

  /** Atomically read the content paired with its write generation inside the lock (for derived-cache backfill guards). */
  getWithGeneration(): Promise<JsonConfigSnapshot> {
    return withFileLock(this.path, async () => {
      const config = await this.readUnlocked()
      const canonicalPath = await this.getCanonicalPath()
      const generation = canonicalPath !== undefined ? getJsonConfigGeneration(canonicalPath) : 0
      return { config, generation, canonicalPath }
    })
  }

  /** Invalidate derived caches after external edits/deletes of the file (enters the same file lock to serialize with reads). */
  invalidateCache(): Promise<void> {
    return withFileLock(this.path, async () => {
      const key = resolve(this.path)
      const prev = canonicalPaths.get(key)
      canonicalPaths.delete(key)
      const current = await this.getCanonicalPath()
      if (prev !== undefined && prev !== current) bumpGeneration(prev)
      if (current !== undefined) bumpGeneration(current)
    })
  }

  /**
   * Serialized atomic update: object patches shallow-merge onto the latest content while keeping other keys;
   * function arguments delegate to `updateBy` (in-lock read-modify-write callback).
   * Dispatching objects vs functions explicitly is mandatory: spreading a function as `{ ...fn }` has no
   * enumerable properties and would silently drop all callback changes.
   */
  update(patch: JsonConfigData | ((current: JsonConfigData) => JsonConfigData)): Promise<JsonConfigData> {
    return typeof patch === 'function'
      ? this.updateBy(patch)
      : this.updateBy((current) => ({ ...current, ...patch }))
  }

  /**
   * Cross-process read-modify-write: the in-process lock is taken first, then the cross-process lock for the
   * same canonical path, and `mutate` runs synchronously inside both against the freshest disk state with zero
   * gap between read and write, so callers never observe a stale `current` and no other process can land a write
   * in between. `mutate` must be synchronous and return the next value directly (async side effects are not
   * covered by the lock); throwing rejects the update with the file untouched. The returned root is validated
   * before the write: anything but a non-null, non-array object rejects explicitly (file untouched, generation
   * not advanced) instead of persisting a broken config file.
   *
   * `options.beforeRename` is the final-commit guard for callers with a live policy (e.g. host writability): it
   * runs synchronously right before the rename that makes the temp file the target — after every write await and
   * on every transient-lock retry — inside both locks. Throwing aborts the update: the file is untouched, the
   * temp file is removed, the generation is not advanced and the error propagates unchanged. Checks inside
   * `mutate` are only a lock-turn checkpoint, never the final one (the write still awaits afterwards).
   */
  updateBy(
    mutate: (current: JsonConfigData) => JsonConfigData,
    options?: { beforeRename?: () => void },
  ): Promise<JsonConfigData> {
    return withFileLock(this.path, () =>
      withProcessFileLock(this.path, async () => {
        const current = await this.readUnlocked()
        const next = mutate(current)
        if (!isConfigRoot(next)) {
          throw new Error(
            `mutate callback returned an invalid config file root (expected a non-null, non-array object, got ${describeRoot(next)}): ${this.path}`,
          )
        }
        await atomicWriteJson(this.path, next, { beforeRename: options?.beforeRename })
        const key = await this.getCanonicalPath()
        if (key !== undefined) bumpGeneration(key)
        return next
      }),
    )
  }
}
