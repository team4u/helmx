/**
 * Generic logical resource mutex keyed by an arbitrary string (`KeyedAsyncMutex`).
 *
 * Used for cross-node logical locks (keyed by `(nodeId, canonical-or-normalized-path)`) and for the
 * Hub-process file mutation queue (`envfabric/file-mutation-queue.ts`), without touching the local host
 * filesystem. Features:
 * - FIFO serialization per key; unrelated keys execute concurrently;
 * - Cancellable waiting via `AbortSignal` (aborts immediately while queued, cleans up listeners,
 *   and never prematurely evicts the Map slot of an active lock holder);
 * - Non-reentrancy guard via `AsyncLocalStorage` (fails explicitly instead of deadlocking);
 * - Self-cleaning Map entries once the tail promise settles (zero unbounded growth).
 *
 * Policy stays with the embedder: the reentrancy error text and a synchronous enqueue diagnostic hook
 * are injected through the constructor (the mechanism only decides *that* a call is reentrant / queued).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface KeyedAsyncMutexOptions {
  /** Diagnostic hook fired synchronously right after a caller is queued for `key` (`waiting` = queued behind a holder). */
  readonly onEnqueue?: (event: { key: string; waiting: boolean }) => void
  /** Builds the error thrown for a reentrant call on `key` (defaults to a plain `keyed_mutex_reentrant` error). */
  readonly reentrantError?: (key: string) => Error
}

export class KeyedAsyncMutex {
  readonly #queues = new Map<string, Promise<void>>()
  readonly #activeKeys = new AsyncLocalStorage<Set<string>>()
  readonly #onEnqueue: ((event: { key: string; waiting: boolean }) => void) | undefined
  readonly #reentrantError: (key: string) => Error

  constructor(options: KeyedAsyncMutexOptions = {}) {
    this.#onEnqueue = options.onEnqueue
    this.#reentrantError = options.reentrantError ?? ((key) =>
      Object.assign(new Error(`keyed_mutex_reentrant: lock for key '${key}' is non-reentrant`), { code: 'lock_reentrant' }))
  }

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
      throw this.#reentrantError(key)
    }

    const previous = this.#queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = this.#queues.has(key)
    const tail = previous.then(() => done)
    this.#queues.set(key, tail)
    this.#onEnqueue?.({ key, waiting })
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

export interface KeyedMutex<K = string> {
  run<T>(key: K, fn: () => Promise<T>): Promise<T>
}

/** Lightweight non-abortable per-key FIFO serializer (`createKeyedMutex<number | string>()`). */
export function createKeyedMutex<K = string>(): KeyedMutex<K> {
  const tails = new Map<K, Promise<void>>()
  return {
    async run<T>(key: K, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = prev.then(() => next)
      tails.set(key, tail)
      await prev
      try {
        return await fn()
      } finally {
        release()
        if (tails.get(key) === tail) tails.delete(key)
      }
    },
  }
}
