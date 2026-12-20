/**
 * Internal React hooks shared across `@helmx/plugin-client`:
 * `useLatest`, `useHostSubscription`, `useKeyedHostSubscription`, `useAsyncRequest`, `useResolvedCopy`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { ScopedCopyBundle } from './scoped-copy.js'

const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')

export const NOOP_UNSUBSCRIBE = (): void => {}
export const UNDEFINED_SNAPSHOT = (): undefined => undefined

export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value)
  ref.current = value
  return ref
}

function useHostStore<P extends object, T, Args extends unknown[]>(
  port: P | null | undefined,
  args: Args | undefined,
  subscribe: ((this: P, ...args: [...Args, listener: () => void]) => () => void) | undefined,
  getSnapshot: ((this: P, ...args: Args) => T) | undefined,
  fallback: T,
  serverSnapshot?: () => T,
): T {
  const hasPort = port != null
  const portRef = useLatest(port)
  const sub = useCallback((listener: () => void) =>
    hasPort && portRef.current != null && args !== undefined && subscribe !== undefined
      ? subscribe.call(portRef.current, ...args, listener)
      : NOOP_UNSUBSCRIBE,
  [hasPort, args, subscribe, portRef])
  const get = useCallback(() =>
    hasPort && portRef.current != null && args !== undefined && getSnapshot !== undefined
      ? getSnapshot.call(portRef.current, ...args)
      : fallback,
  [hasPort, args, getSnapshot, fallback, portRef])
  return useSyncExternalStore(sub, get, serverSnapshot ?? get)
}

const NO_ARGS: [] = []

export function useHostSubscription<P extends object, T>(
  port: P | null | undefined,
  subscribe: ((this: P, listener: () => void) => () => void) | undefined,
  getSnapshot: ((this: P) => T) | undefined,
  fallback: T,
  serverSnapshot?: () => T,
): T {
  return useHostStore(port, NO_ARGS, subscribe, getSnapshot, fallback, serverSnapshot)
}

export function useKeyedHostSubscription<P extends object, K, T>(
  port: P | null | undefined,
  key: K | undefined,
  subscribe: ((this: P, key: K, listener: () => void) => () => void) | undefined,
  getSnapshot: ((this: P, key: K) => T) | undefined,
  fallback: T,
  serverSnapshot?: () => T,
): T {
  const args = useMemo((): [K] | undefined => key === undefined ? undefined : [key], [key])
  return useHostStore(port, args, subscribe, getSnapshot, fallback, serverSnapshot)
}

export function useAsyncRequest() {
  const [loading, setLoading] = useState(false)
  const genRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const abort = useCallback((): void => {
    genRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abort()
    }
  }, [abort])

  const start = useCallback(() => {
    abortRef.current?.abort()
    const gen = ++genRef.current
    const controller = new AbortController()
    abortRef.current = controller
    if (mountedRef.current) setLoading(true)
    return {
      gen,
      signal: controller.signal,
      isCurrent: () => mountedRef.current && genRef.current === gen && !controller.signal.aborted,
    }
  }, [])

  const finish = useCallback((gen: number): void => {
    if (genRef.current === gen) {
      abortRef.current = null
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  return { loading, start, finish, abort, setLoading, isAbort: isAbortError }
}

export function useResolvedCopy<T extends object, TOverride = Partial<T>>(
  bundle: ScopedCopyBundle<T, TOverride>,
  locale: HelmxLocale,
  override?: TOverride,
): T {
  return useMemo(() => bundle.merge(bundle.resolve(locale), override), [bundle, locale, override])
}
