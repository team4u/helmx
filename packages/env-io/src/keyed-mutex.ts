/**
 * Generic logical resource mutex keyed by an arbitrary string (`KeyedAsyncMutex`).
 *
 * Used for cross-node logical locks (keyed by `(nodeId, canonical-or-normalized-path)`) without
 * touching the local host filesystem. Features:
 * - FIFO serialization per key; unrelated keys execute concurrently;
 * - Cancellable waiting via `AbortSignal` (aborts immediately while queued, cleans up listeners,
 *   and never prematurely evicts the Map slot of an active lock holder);
 * - Non-reentrancy guard via `AsyncLocalStorage` (fails explicitly instead of deadlocking);
 * - Self-cleaning Map entries once the tail promise settles (zero unbounded growth).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export class KeyedAsyncMutex {
  readonly #queues = new Map<string, Promise<void>>()
  readonly #activeKeys = new AsyncLocalStorage<Set<string>>()

  /** Number of keys currently queued or held (diagnostics/tests). */
  get size(): number {
    return this.#queues.size
  }

  /** Execute `fn` exclusively for `key`, queuing concurrent callers in FIFO order. */
  async withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('This operation was aborted', 'AbortError')
    }
    if (this.#activeKeys.getStore()?.has(key)) {
      throw Object.assign(
        new Error(`keyed_mutex_reentrant: lock for key '${key}' is non-reentrant`),
        { code: 'lock_reentrant' },
      )
    }

    const previous = this.#queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => done)
    this.#queues.set(key, tail)
    void tail.then(() => {
      if (this.#queues.get(key) === tail) {
        this.#queues.delete(key)
      }
    })

    try {
      if (signal === undefined) {
        await previous
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => {
            reject(new DOMException('This operation was aborted', 'AbortError'))
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      if (signal?.aborted) {
        throw new DOMException('This operation was aborted', 'AbortError')
      }
      const held = new Set(this.#activeKeys.getStore())
      held.add(key)
      return await this.#activeKeys.run(held, fn)
    } finally {
      release()
    }
  }
}
