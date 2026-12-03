/**
 * Locked JSON config file: the pure file mechanism behind `<dataDir>/config.json`-style stores
 * (root object, 2-space indent, atomic write). Mechanism only — it knows neither which keys live
 * in the file nor who consumes them (model defaults, plugin config, node tokens, auth all share one file).
 *
 * Semantics (shared by every instance for the same file, Hub host and CLI alike):
 * - Every read and read-modify-write runs under the process-wide `withFileLock` keyed by the canonical
 *   real path, so separate instances never interleave a stale read with another instance's atomic rename
 *   and a stale snapshot can never overwrite a concurrent update;
 * - Writes go through `atomicWriteJson` (sibling temp + fsync + `0600` + bounded rename retry);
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
import { basename, dirname, join } from 'node:path'
import { atomicWriteJson } from './atomic-write.js'
import { FileParseError, readJsonFileOptional } from './file-io.js'
import { withFileLock } from './file-lock.js'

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
  /** Canonical path cached after first resolution so hot paths don't open Windows directory handles on every `realpath`. */
  private canonicalPathCache: string | undefined

  constructor(path: string) {
    this.path = path
  }

  /** Resolve the real path of the file; returns undefined if its parent directory does not exist yet. */
  async getCanonicalPath(): Promise<string | undefined> {
    if (this.canonicalPathCache !== undefined) return this.canonicalPathCache
    const realDir = await realpath(dirname(this.path)).catch(() => undefined)
    if (realDir === undefined) return undefined
    this.canonicalPathCache = join(realDir, basename(this.path))
    return this.canonicalPathCache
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
      const prev = this.canonicalPathCache
      this.canonicalPathCache = undefined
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
   * Callback-style read-modify-write: `mutate` runs synchronously inside the lock against the freshest disk
   * state with zero gap between read and write, so callers never observe a stale `current`. `mutate` must be
   * synchronous and return the next value directly (async side effects are not covered by the lock).
   * The returned root is validated before the write: anything but a non-null, non-array object rejects
   * explicitly (file untouched, generation not advanced) instead of persisting a broken config file.
   */
  updateBy(mutate: (current: JsonConfigData) => JsonConfigData): Promise<JsonConfigData> {
    return withFileLock(this.path, async () => {
      const current = await this.readUnlocked()
      const next = mutate(current)
      if (!isConfigRoot(next)) {
        throw new Error(
          `mutate callback returned an invalid config file root (expected a non-null, non-array object, got ${describeRoot(next)}): ${this.path}`,
        )
      }
      await atomicWriteJson(this.path, next)
      const key = await this.getCanonicalPath()
      if (key !== undefined) bumpGeneration(key)
      return next
    })
  }
}
