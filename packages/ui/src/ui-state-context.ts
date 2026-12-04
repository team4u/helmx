/**
 * React contexts and hooks for universal client UI state persistence.
 *
 * Pure `.ts` module (Fast Refresh friendly — contexts and hooks live outside
 * `.tsx` component modules).
 *
 * Security & ergonomics invariants:
 * - When an enclosing `<UiStateScope lockOwner>` sets `ownerLocked: true`,
 *   `usePersistedState` unconditionally uses `scope.owner` and ignores any
 *   caller-supplied `options.owner` (unforgeable plugin namespace sandbox);
 * - Outside `<UiStateProvider>` (or when `options.enabled === false`), cleanly
 *   falls back to local React state keyed by address so SSR and isolated tests
 *   behave identically to `useState`;
 * - Functional updaters `(prev) => next` always read the latest live value from
 *   `store.get(...)`, avoiding stale closures even across synchronous batches.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useUiScopeId } from './ui-scope-context.js'
import type {
  UiStateAddress,
  UiStateReadWriteOptions,
  UiStateStore,
} from './ui-state-model.js'

export interface UiStateScopeValue {
  readonly owner: string
  readonly scopeKey?: string
  readonly ownerLocked: boolean
}

export const UiStateStoreContext = createContext<UiStateStore | null>(null)
export const UiStateScopeContext = createContext<UiStateScopeValue | null>(null)

export function useUiStateStore(): UiStateStore | null {
  return useContext(UiStateStoreContext)
}

export function useUiStateScope(): UiStateScopeValue {
  const scopeCtx = useContext(UiStateScopeContext)
  const uiScopeId = useUiScopeId()
  return useMemo<UiStateScopeValue>(() => {
    if (scopeCtx !== null) return scopeCtx
    return {
      owner: uiScopeId !== undefined ? `plugin:${uiScopeId}` : 'host',
      ownerLocked: false,
    }
  }, [scopeCtx, uiScopeId])
}

export interface UsePersistedStateOptions<T = unknown> extends UiStateReadWriteOptions<T> {
  scopeKey?: string
  owner?: string
  enabled?: boolean
}

const NOOP_UNSUBSCRIBE = (): void => {}

function resolveInitial<T>(initialValue: T | (() => T)): T {
  return typeof initialValue === 'function' ? (initialValue as () => T)() : initialValue
}

function normalizeOptionalNonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

export function usePersistedState<T>(
  key: string,
  initialValue: T | (() => T),
  options?: UsePersistedStateOptions<T>,
): readonly [T, (next: T | ((prev: T) => T)) => void, () => void] {
  const store = useUiStateStore()
  const scope = useUiStateScope()

  const resolvedOwner = scope.ownerLocked
    ? scope.owner
    : (normalizeOptionalNonEmpty(options?.owner) ?? scope.owner)
  const resolvedScopeKey =
    options?.scopeKey !== undefined
      ? normalizeOptionalNonEmpty(options.scopeKey)
      : normalizeOptionalNonEmpty(scope.scopeKey)

  const isPersisted = store !== null && options?.enabled !== false

  const addr = useMemo<UiStateAddress>(
    () =>
      resolvedScopeKey !== undefined
        ? { owner: resolvedOwner, key, scopeKey: resolvedScopeKey }
        : { owner: resolvedOwner, key },
    [resolvedOwner, key, resolvedScopeKey],
  )
  const addrKey = `${resolvedOwner}\u0000${key}\u0000${resolvedScopeKey ?? ''}`

  // Keep a referentially stable resolved initial value per address so inline object/array
  // defaults never trip `useSyncExternalStore` snapshot-stability checks.
  const initialCacheRef = useRef<{ addrKey: string; value: T } | null>(null)
  if (initialCacheRef.current === null || initialCacheRef.current.addrKey !== addrKey) {
    initialCacheRef.current = {
      addrKey,
      value: resolveInitial(initialValue),
    }
  }
  const stableInitialValue = initialCacheRef.current.value

  // Keep latest options in a ref so inline `{ tier, parse, serialize, ... }` literals
  // do not churn subscriptions or setter/clearer identities.
  const optionsRef = useRef<UsePersistedStateOptions<T> | undefined>(options)
  optionsRef.current = options

  const [fallbackState, setFallbackState] = useState<{ addrKey: string; value: T }>(() => ({
    addrKey,
    value: stableInitialValue,
  }))

  // Reset local fallback state immediately when address switches while unpersisted.
  if (!isPersisted && fallbackState.addrKey !== addrKey) {
    setFallbackState({ addrKey, value: stableInitialValue })
  }

  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (!isPersisted || store === null) return NOOP_UNSUBSCRIBE
      return store.subscribe(addr, listener)
    },
    [isPersisted, store, addr],
  )

  const getSnapshot = useCallback((): T => {
    if (!isPersisted || store === null) return stableInitialValue
    return store.get(addr, stableInitialValue, optionsRef.current)
  }, [isPersisted, store, addr, stableInitialValue])

  const persistedValue = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const setValue = useCallback(
    (next: T | ((prev: T) => T)): void => {
      if (!isPersisted || store === null) {
        setFallbackState((prev) => {
          const current = prev.addrKey === addrKey ? prev.value : stableInitialValue
          const resolvedNext =
            typeof next === 'function' ? (next as (prev: T) => T)(current) : next
          return { addrKey, value: resolvedNext }
        })
        return
      }
      const current = store.get(addr, stableInitialValue, optionsRef.current)
      const resolvedNext =
        typeof next === 'function' ? (next as (prev: T) => T)(current) : next
      store.set(addr, resolvedNext, optionsRef.current)
    },
    [isPersisted, store, addr, addrKey, stableInitialValue],
  )

  const clearValue = useCallback((): void => {
    if (!isPersisted || store === null) {
      setFallbackState({ addrKey, value: stableInitialValue })
      return
    }
    store.clear(addr, optionsRef.current)
  }, [isPersisted, store, addr, addrKey, stableInitialValue])

  const currentValue = isPersisted
    ? persistedValue
    : (fallbackState.addrKey === addrKey ? fallbackState.value : stableInitialValue)

  return [currentValue, setValue, clearValue] as const
}
