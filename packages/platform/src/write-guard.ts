/**
 * Unified checkpoint for every platform disk mutation.
 *
 * The host (kernel) writability guard is consulted at the call-site entry (cheap fail-fast before
 * validation/queue/lock) and — mandatorily — through `run()` / `runSync()`, which wrap the final atomic
 * write/removal itself. Both perform the live check and start the write without any `await` in between.
 *
 * One guarded block is ONE final mutation, never a transaction of several awaited writes:
 * - `runSync()` is the only form that makes a multi-step mutation safe: the live check and every synchronous
 *   `fs` step of the block (atomic temp + fsync + rename, `rmSync`, prune, directory sweep) execute in one JS
 *   turn, so a host that closes or turns fatal after the check can no longer interleave and nothing lands after
 *   the close. Bundles therefore validate/stage everything first (paths, bytes, existing targets) and commit
 *   through a single `runSync()` block of synchronous primitives.
 * - `run()` wraps exactly one asynchronous atomic write. The primitive's own internal awaits run after the
 *   check and are not re-checked, so `run()` must never wrap a sequence of awaits (queue turns, file locks,
 *   several writes, a prune): each of those is a separate final mutation and needs its own guarded commit.
 */
export interface PlatformWriteOptions {
  /** Rejects writes while the host is closing or in fatal storage state (injected by the kernel factory binding). */
  assertWritable?: () => void
}

export class WriteGuard {
  constructor(private readonly options: PlatformWriteOptions) {}

  /** Entry / queue-turn / lock-entry checkpoint: fail fast before doing any work. */
  check(): void {
    this.options.assertWritable?.()
  }

  /** Final checkpoint + exactly one asynchronous atomic write/removal: the live check and the start of the write
   * happen in the same synchronous turn, so no state transition can slip between them. Never wrap several awaited
   * steps (see the class contract). */
  async run<T>(write: () => Promise<T>): Promise<T> {
    this.options.assertWritable?.()
    return write()
  }

  /** Synchronous counterpart of `run()` for stores built on synchronous `fs` primitives (atomic rename,
   * `rmSync`, directory sweeps): the live check and the whole mutation block execute in one synchronous turn. */
  runSync<T>(write: () => T): T {
    this.options.assertWritable?.()
    return write()
  }
}
