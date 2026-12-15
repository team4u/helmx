/**
 * Generic per-key FIFO async mutexes (`KeyedAsyncMutex` with AbortSignal + non-reentrancy,
 * and lightweight `createKeyedMutex`).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface KeyedAsyncMutexOptions {
  readonly onEnqueue?: (event: { key: string; waiting: boolean }) => void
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

  get size(): number {
    return this.#queues.size
  }

  async withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError')
    if (this.#activeKeys.getStore()?.has(key)) throw this.#reentrantError(key)

    const previous = this.#queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const done = new Promise<void>((r) => { release = r })
    const waiting = this.#queues.has(key)
    const tail = previous.then(() => done)
    this.#queues.set(key, tail)
    this.#onEnqueue?.({ key, waiting })
    void tail.then(() => { if (this.#queues.get(key) === tail) this.#queues.delete(key) })

    try {
      if (signal === undefined) {
        await previous
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new DOMException('This operation was aborted', 'AbortError'))
          if (signal.aborted) { onAbort(); return }
          signal.addEventListener('abort', onAbort, { once: true })
          void previous.then(() => { signal.removeEventListener('abort', onAbort); resolve() })
        })
      }
      if (signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError')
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

export function createKeyedMutex<K = string>(): KeyedMutex<K> {
  const tails = new Map<K, Promise<void>>()
  return {
    async run<T>(key: K, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((r) => { release = r })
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
