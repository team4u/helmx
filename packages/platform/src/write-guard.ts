/**
 * Unified checkpoint for every platform disk mutation.
 *
 * The host (kernel) writability guard is consulted at the call-site entry (cheap fail-fast before
 * validation/queue/lock) and — mandatorily — through `run()`, which wraps the final atomic
 * write/removal itself. `run()` performs the live check and starts the write without any `await` in
 * between, so a host that turned closed/fatal while the operation was waiting in a queue or file lock,
 * reading the store, or computing the next value can never land bytes on disk. Every platform store
 * funnels its final `atomicWriteJson` / `atomicWriteFile` / `rm` through `run()`; nothing else writes.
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

  /** Final checkpoint + mutation. Must wrap the atomic write/removal itself; the live check and the start of the
   * write happen in the same synchronous turn, so no state transition can slip between them. */
  async run<T>(write: () => Promise<T>): Promise<T> {
    this.options.assertWritable?.()
    return write()
  }
}
