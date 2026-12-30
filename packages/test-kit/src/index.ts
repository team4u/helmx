/**
 * Isomorphic test helper foundations (`@helmx/test-kit` main entry).
 * Never import any `node:*` module so browser / happy-dom / Node tests can reuse it safely.
 */

import type { ConversationSummary, PluginSummary, Profile } from '@helmx/protocol/browser'

/** Build a ConversationSummary DTO for tests, providing every required field by default. */
export function makeConversationSummary(
  overrides: Partial<ConversationSummary> & { id?: number } = {},
): ConversationSummary {
  const id = overrides.id ?? 1
  return {
    id,
    title: `conv-${id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'test/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1,
    touchedAt: overrides.createdAt ?? 1,
    updatedAt: 1,
    ...overrides,
  }
}

/** Build a Profile DTO for tests. */
export function makeProfile(
  overrides: Partial<Profile> & { id?: string } = {},
): Profile {
  const id = overrides.id ?? 'assistant'
  return {
    id,
    name: id,
    ...overrides,
  }
}

/** Build a PluginSummary DTO for tests, providing every required field by default. */
export function makePluginSummary(
  overrides: Partial<PluginSummary> & { id?: string } = {},
): PluginSummary {
  const id = overrides.id ?? 'test:plugin'
  return {
    id,
    name: overrides.name ?? id,
    version: '0.1.0',
    enabled: true,
    hooks: [],
    actions: [],
    tools: [],
    ...overrides,
  }
}

/** Minimal `kernel.plugins` surface consumed by `disableMemoryDreamSchedule` (structural, so `@helmx/test-kit` stays free of `@helmx/kernel`). */
export interface PluginHostFacadeForTests {
  get(pluginId: string): { enabled: boolean } | undefined
  invokeAction(pluginId: string, actionId: string, input: unknown, context?: unknown): Promise<unknown>
}

/**
 * Turn off the `builtin:memory` daily Dream schedule (03:00 local by default) on a real kernel.
 * Why: integration fixtures drive conversation turns through the single shared faux response queue, and the
 * scheduled Dream calls `completeText` on the same queue — a run that straddles the schedule boundary loses a
 * queued response and shifts every sequence-based assertion after it. Tests never need the daily schedule.
 * No-op when the plugin is absent or disabled.
 */
export async function disableMemoryDreamSchedule(kernel: { plugins: PluginHostFacadeForTests }): Promise<void> {
  if (!kernel.plugins.get('builtin:memory')?.enabled) return
  await kernel.plugins.invokeAction('builtin:memory', 'dream_configure', { enabled: false })
}

/** Deferred promise handle that can be resolved or rejected manually from outside. */
export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err?: unknown) => void
}

/** Create a deferred Promise that can be explicitly controlled across async boundaries. */
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Isomorphic millisecond sleep (based on globalThis.setTimeout, no node:* dependency). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms)
  })
}

/** Set a deadline without keeping the worker alive after the operation settles. */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = globalThis.setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    globalThis.clearTimeout(timer)
  }
}

/** `waitFor` polling options. */
export interface WaitForOptions {
  timeoutMs?: number
  intervalMs?: number
  message?: string
}

const DEFAULT_WAIT_FOR_BACKOFF_MS = [2, 5, 10, 25] as const

/** Poll until the condition holds; on timeout throw an Error carrying context information. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: WaitForOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const fixedIntervalMs = options.intervalMs
  const deadline = Date.now() + timeoutMs
  let attempt = 0
  for (;;) {
    if (await predicate()) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(options.message ?? `waitFor timed out after ${timeoutMs}ms (condition never held)`)
    }
    const intervalMs =
      fixedIntervalMs ??
      DEFAULT_WAIT_FOR_BACKOFF_MS[Math.min(attempt, DEFAULT_WAIT_FOR_BACKOFF_MS.length - 1)]!
    attempt += 1
    await sleep(Math.max(0, Math.min(intervalMs, remaining)))
  }
}

/** Build a standard JSON HTTP Response (defaults to 200). */
export function jsonResponse(payload: unknown, status = 200, headers?: HeadersInit): Response {
  const merged = new Headers(headers)
  if (!merged.has('content-type')) {
    merged.set('content-type', 'application/json')
  }
  return new Response(payload === undefined ? null : JSON.stringify(payload), {
    status,
    headers: merged,
  })
}

/**
 * Reset mutable DOM state shared by browser-style test workers.
 *
 * This helper deliberately avoids importing a DOM implementation or React, so it is safe to
 * reuse from happy-dom, browser, and Node test files. A missing DOM is a no-op.
 */
export function resetDomEnvironment(): void {
  if (typeof document === 'undefined') return

  ;(document.activeElement as HTMLElement | null)?.blur?.()
  // happy-dom keeps ranges on detached nodes, which suppresses later click handlers.
  document.getSelection?.()?.removeAllRanges()
  document.body.innerHTML = ''
  for (const attr of Array.from(document.body.attributes)) {
    document.body.removeAttribute(attr.name)
  }
  document.head.innerHTML = ''
  document.title = ''
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name)
  }
  if (typeof window === 'undefined') return

  try {
    window.localStorage.clear()
  } catch {
    // Synthetic DOM implementations may reject storage access.
  }
  try {
    window.sessionStorage.clear()
  } catch {
    // Synthetic DOM implementations may reject storage access.
  }
  try {
    window.history.replaceState(null, '', '/')
  } catch {
    // Synthetic DOM implementations may reject history updates.
  }
}

/** Assert an async operation rejects with an error matching the given code (and optional HTTP status); return the caught error. */
export async function assertRejectsCode(
  fn: () => Promise<unknown>,
  code: string,
  status?: number,
): Promise<unknown> {
  let caught: unknown
  let rejected = false
  try {
    await fn()
  } catch (error) {
    rejected = true
    caught = error
  }
  if (!rejected) {
    throw new Error(`expected rejection with error code ${code}, but the operation resolved successfully`)
  }
  const actual =
    caught !== null && typeof caught === 'object'
      ? (caught as { code?: unknown; status?: unknown; message?: unknown })
      : undefined
  if (actual?.code !== code) {
    throw new Error(
      `expected error code ${code}, got ${String(actual?.code)} (${String(actual?.message ?? caught)})`,
    )
  }
  if (status !== undefined && actual.status !== status) {
    throw new Error(`expected error status ${status}, got ${String(actual.status)}`)
  }
  return caught
}

/**
 * Create a mutable Proxy-backed test double from explicit `overrides` plus a lazy `fallback`
 * for unprovided properties (defaults to a no-op function). Never exposes a `then` trap or
 * symbol traps so `await mock` and JS runtime inspection stay safe.
 */
export function createProxyMock<T extends object = Record<string, unknown>>(
  overrides: Record<string, unknown> = {},
  fallback: (prop: string) => unknown = () => () => undefined,
): T {
  const target: Record<PropertyKey, unknown> = { ...overrides }
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (Reflect.has(obj, prop)) return Reflect.get(obj, prop, receiver)
      if (prop === 'then' || typeof prop === 'symbol') return undefined
      return fallback(prop)
    },
    set(obj, prop, value, receiver) {
      return Reflect.set(obj, prop, value, receiver)
    },
  }) as T
}

/** In-memory JSON document double matching plugin doc stores with call counters. */
export interface MemoryDoc<T> {
  flushCount: number
  setCount: number
  get(): T
  set(next: T): void
  flush(): Promise<void>
}

/** Create a structuredClone-isolated in-memory document store with `setCount`/`flushCount` tracking. */
export function createMemoryDoc<T>(initial: T): MemoryDoc<T> {
  let value = structuredClone(initial)
  return {
    flushCount: 0,
    setCount: 0,
    get() {
      return value
    },
    set(next: T) {
      value = structuredClone(next)
      this.setCount += 1
    },
    async flush() {
      this.flushCount += 1
    },
  }
}

/** Observable in-memory state cell compatible with `useSyncExternalStore` and pub/sub test ports. */
export interface ReactivePort<T> {
  get(): T
  set(next: T | ((prev: T) => T)): T
  subscribe(listener: (value: T) => void): () => void
  readonly listenerCount: number
}

/** Create a reactive value cell with subscriber notifications and unsubscribe cleanup. */
export function createReactivePort<T>(initial: T): ReactivePort<T> {
  let value = initial
  const listeners = new Set<(value: T) => void>()
  return {
    get() {
      return value
    },
    set(next: T | ((prev: T) => T)) {
      value = typeof next === 'function' ? (next as (prev: T) => T)(value) : next
      for (const listener of [...listeners]) listener(value)
      return value
    },
    subscribe(listener: (value: T) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    get listenerCount() {
      return listeners.size
    },
  }
}

/** Independent snapshots and subscriptions for host ports indexed by conversation or document. */
export function createKeyedReactivePort<K, V>(initial?: Iterable<[K, V]>) {
  const cells = new Map<K, ReactivePort<V | undefined>>()
  function cell(key: K) {
    let entry = cells.get(key)
    if (!entry) {
      entry = createReactivePort<V | undefined>(undefined)
      cells.set(key, entry)
    }
    return entry
  }
  if (initial) for (const [key, value] of initial) cell(key).set(() => value)
  return {
    get: (key: K) => cells.get(key)?.get(),
    set: (key: K, value: V | undefined) => { cell(key).set(() => value) },
    subscribe: (key: K, listener: () => void) => cell(key).subscribe(listener),
  }
}
