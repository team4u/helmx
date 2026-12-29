/** Suppress concurrent attempts on one plugin instance. Recovery still needs the durable receipt. */
export function claimDelivery(active: Set<string>, requestId: string): Disposable | undefined {
  if (active.has(requestId)) return
  active.add(requestId)
  return { [Symbol.dispose]() { active.delete(requestId) } }
}

/** A release belongs to one acquisition, even when multiple tasks share a label. */
export function hold<K>(counts: Map<K, number>, key: K): () => void {
  counts.set(key, (counts.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const remaining = (counts.get(key) ?? 1) - 1
    if (remaining > 0) counts.set(key, remaining)
    else counts.delete(key)
  }
}

/** A later operation on the same key owns the entry even if the previous one finishes first. */
export function trackLatest<K, T>(tasks: Map<K, Promise<T>>, key: K, task: Promise<T>): Promise<T> {
  tasks.set(key, task)
  const release = () => { if (tasks.get(key) === task) tasks.delete(key) }
  void task.then(release, release)
  return task
}

/** Keep the executor's promise visible until it settles, including after cancellation. */
export class PendingTasks {
  private readonly tasks = new Set<Promise<unknown>>()

  get size() { return this.tasks.size }
  drain() { return Promise.allSettled(this.tasks) }

  async track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task)
    try { return await task }
    finally { this.tasks.delete(task) }
  }
}

export function deferredTask<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface WatchOptions {
  signal?: AbortSignal
  onAbort?: () => void
  timeoutMs?: number
  onTimeout?: () => void
  ref?: boolean
}

/** The caller checks for pre-existing cancellation before admission or after installing its handlers. */
export function watchTask({ signal, onAbort, timeoutMs, onTimeout, ref }: WatchOptions) {
  const resources = new DisposableStack()
  if (signal && onAbort) {
    signal.addEventListener('abort', onAbort, { once: true })
    resources.defer(() => signal.removeEventListener('abort', onAbort))
  }
  if (timeoutMs !== undefined && onTimeout) {
    const timer = setTimeout(onTimeout, timeoutMs)
    if (!ref) timer.unref?.()
    resources.defer(() => clearTimeout(timer))
  }
  return resources
}

/** The winner removes the registration synchronously, before another frame or abort can observe it. */
export function taskWait<T = void>(remove: (() => void) | undefined, options: WatchOptions) {
  const task = deferredTask<T>()
  const resources = watchTask(options)
  if (remove) resources.defer(remove)
  function resolve(value: T) { resources.dispose(); task.resolve(value) }
  function reject(error: unknown) { resources.dispose(); task.reject(error) }
  return { signal: options.signal, promise: task.promise, resolve, reject }
}

/** Interruptible sleep. The owner may also wake all registered sleepers during shutdown. */
export function wakeAfter(wakeups: Set<() => void>, timeoutMs: number, options?: { signal?: AbortSignal; ref?: boolean }) {
  const wake = (): void => wait.resolve()
  const wait = taskWait(() => wakeups.delete(wake), { ...options, timeoutMs, onAbort: wake, onTimeout: wake })
  wakeups.add(wake)
  return wait
}
