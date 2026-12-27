/**
 * Generic per-key FIFO async mutexes (`KeyedAsyncMutex` with AbortSignal + non-reentrancy,
 * and lightweight `createKeyedMutex`).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface KeyedAsyncMutexOptions {
  readonly onEnqueue?: (event: { key: string; waiting: boolean }) => void
  readonly reentrantError?: (key: string) => Error
}

export interface KeyedMutex<K = string> {
  readonly size: number
  /** Wait for jobs admitted so far, preserving FIFO for tasks submitted while draining. */
  drain(): Promise<void>
  run<T>(key: K, fn: () => Promise<T>): Promise<T>
}

/** A rejected job releases its slot just like a successful job. Only the last job removes the key. */
class KeyQueue<K> implements KeyedMutex<K> {
  readonly #tails = new Map<K, Promise<void>>()
  get size() { return this.#tails.size }
  has(key: K) { return this.#tails.has(key) }

  async drain(): Promise<void> {
    await Promise.all(this.#tails.values())
  }

  readonly run = <T>(key: K, fn: () => Promise<T>): Promise<T> => {
    const previous = this.#tails.get(key) ?? Promise.resolve()
    const result = previous.then(fn)
    const release = () => { if (this.#tails.get(key) === tail) this.#tails.delete(key) }
    const tail = result.then(release, release)
    this.#tails.set(key, tail)
    return result
  }
}

export function createKeyedMutex<K = string>(): KeyedMutex<K> {
  return new KeyQueue<K>()
}

export class KeyedAsyncMutex {
  readonly #queue = new KeyQueue<string>()
  readonly #activeKeys = new AsyncLocalStorage<Set<string>>()
  readonly #onEnqueue: KeyedAsyncMutexOptions['onEnqueue']
  readonly #reentrantError: (key: string) => Error

  constructor(options: KeyedAsyncMutexOptions = {}) {
    this.#onEnqueue = options.onEnqueue
    this.#reentrantError = options.reentrantError ?? ((key) =>
      Object.assign(new Error(`keyed_mutex_reentrant: lock for key '${key}' is non-reentrant`), { code: 'lock_reentrant' }))
  }

  get size(): number {
    return this.#queue.size
  }

  async withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const aborted = () => new DOMException('This operation was aborted', 'AbortError')
    if (signal?.aborted) throw aborted()
    const held = this.#activeKeys.getStore()
    if (held?.has(key)) throw this.#reentrantError(key)

    // Reject the caller immediately on cancellation. The FIFO slot still waits for its predecessor.
    const waiting = this.#queue.has(key)
    let admitted = false
    let abort: (() => void) | undefined
    const job = this.#queue.run(key, () => {
      if (abort) signal?.removeEventListener('abort', abort)
      if (!admitted || signal?.aborted) throw aborted()
      return this.#activeKeys.run(new Set(held).add(key), fn)
    })
    this.#onEnqueue?.({ key, waiting })
    admitted = true
    if (!signal) return job
    return new Promise<T>((resolve, reject) => {
      abort = () => reject(aborted())
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      job.then(resolve, reject)
    })
  }
}
