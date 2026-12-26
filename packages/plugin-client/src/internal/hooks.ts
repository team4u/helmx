/**
 * Internal React hooks shared across `@helmx/plugin-client`:
 * `useLatest`, `useHostSubscription`, `useKeyedHostSubscription`, `useAsyncRequest`, `useResolvedCopy`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { ScopedCopyBundle } from './scoped-copy.js'

export const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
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

/** The slot is synchronous for same-tick callers. Activity only disconnects its view. */
export function useRequestSlot<T>() {
  const [pending, publish] = useState<T>()
  const [slot] = useState(() => ({
    current: undefined as T | undefined,
    active: false,
    set(value?: T) {
      this.current = value
      if (this.active) publish(() => value)
    },
  }))
  useIsomorphicLayoutEffect(() => {
    slot.active = true
    // Activity preserves state while hidden, but the request may have settled with effects disconnected.
    slot.set(slot.current)
    return () => { slot.active = false }
  }, [slot])
  return [slot, pending] as const
}

/** Picker reads are replaceable. A replaced request cannot publish or clear its successor. */
export function useAsyncRequest() {
  const [slot, pending] = useRequestSlot<AbortController>()
  const abort = useCallback(() => {
    slot.current?.abort()
    slot.set()
  }, [slot])
  useEffect(() => abort, [abort])
  const run = useCallback(async <T>(
    read: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void,
    fail: (error: unknown) => void,
  ) => {
    slot.current?.abort()
    const controller = new AbortController()
    slot.set(controller)
    try {
      const result = await read(controller.signal)
      if (slot.current === controller) accept(result)
    } catch (error) {
      if (slot.current === controller) fail(error)
    } finally {
      if (slot.current === controller) slot.set()
    }
  }, [slot])
  return { loading: !!pending, run, abort }
}

export function useResolvedCopy<T extends object, TOverride = Partial<T>>(
  bundle: ScopedCopyBundle<T, TOverride>,
  locale: HelmxLocale,
  override?: TOverride,
): T {
  return useMemo(() => bundle.merge(bundle.resolve(locale), override), [bundle, locale, override])
}
