/**
 * Shared hooks and pure utilities for the 6 System Centers (Fast Refresh safe: no JSX).
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react'
import { DEFAULT_HELMX_LOCALE, type HelmxLocale, type Profile } from '@helmx/protocol/browser'
import { usePersistedState } from '@helmx/ui'
import { useStore } from 'zustand'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import type { ModelCatalogDefaults } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { HelmxStoreActions, HelmxZustandState } from '../lib/helmx-store.js'
import { isImeComposing } from '../lib/ime.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
import { useHelmxExternalStore, useOptionalLocale } from '../lib/store-context.js'
import { buildCategoryPills, type ResourceCategoryPill } from '../ui/resource-center-model.js'

const UNSET_STORE = Symbol('helmx-center-unset')
const INERT_CENTER_STORE = createStore<typeof UNSET_STORE>(() => UNSET_STORE)

/** Provider-optional model defaults selector for drawers/panels that also run standalone in tests/SSR. */
export function useOptionalModelDefaults(): ModelCatalogDefaults | undefined {
  const external = useHelmxExternalStore()
  const store = (external !== null ? external.zustand : INERT_CENTER_STORE) as StoreApi<
    HelmxZustandState | typeof UNSET_STORE
  >
  const value = useStore(store, (s) => (s === UNSET_STORE ? UNSET_STORE : s.catalog.modelDefaults))
  return value === UNSET_STORE ? undefined : value
}

/** Provider-optional profiles selector for cross-center effective-value visualizations. */
export function useOptionalProfiles(): Profile[] | undefined {
  const external = useHelmxExternalStore()
  const store = (external !== null ? external.zustand : INERT_CENTER_STORE) as StoreApi<
    HelmxZustandState | typeof UNSET_STORE
  >
  const value = useStore(store, (s) => (s === UNSET_STORE ? UNSET_STORE : s.profilesSlice.profiles))
  return value === UNSET_STORE ? undefined : value
}

/** Provider-optional locale + translator for center cards/drawers rendered standalone in tests/SSR. */
export function useOptionalWebLocale(): { locale: HelmxLocale; t: WebMessageTranslator } {
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE
  const t = useMemo(() => createWebTranslator(locale), [locale])
  return { locale, t }
}

export interface UseCenterFiltersOptions<TCategory extends string> {
  isSplit: boolean
  queryKey: string
  tabKey: string
  defaultTab: TCategory
  tabs: ReadonlyArray<TCategory>
  parseTab: (raw: unknown) => TCategory | undefined
  counts: Readonly<Record<TCategory, number>>
  getLabel: (key: TCategory) => string
}

export interface CenterFiltersState<TCategory extends string> {
  query: string
  setQuery: (next: string) => void
  activeTab: TCategory
  setActiveTab: (next: TCategory) => void
  pills: ResourceCategoryPill<TCategory>[]
  canReset: boolean
  reset: () => void
  resourceProps: {
    searchValue: string
    onSearchChange: (next: string) => void
    activeCategory: TCategory
    onCategoryChange: (next: TCategory) => void
    categories: ResourceCategoryPill<TCategory>[]
    canResetFilters: boolean
    onResetFilters: () => void
  }
}

/** Persisted search query + category pill state shared by System Centers. */
export function useCenterFilters<TCategory extends string>({
  isSplit,
  queryKey,
  tabKey,
  defaultTab,
  tabs,
  parseTab,
  counts,
  getLabel,
}: UseCenterFiltersOptions<TCategory>): CenterFiltersState<TCategory> {
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>(queryKey, '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [activeTab, setActiveTab] = usePersistedState<TCategory>(tabKey, defaultTab, {
    tier: 'local',
    scopeKey,
    parse: parseTab,
  })
  const pills = useMemo(() => buildCategoryPills(tabs, getLabel, counts), [tabs, getLabel, counts])
  const reset = useCallback(() => { setQuery(''); setActiveTab(defaultTab) }, [setQuery, setActiveTab, defaultTab])
  const canReset = Boolean(query) || activeTab !== defaultTab
  return {
    query,
    setQuery,
    activeTab,
    setActiveTab,
    pills,
    canReset,
    reset,
    resourceProps: {
      searchValue: query,
      onSearchChange: setQuery,
      activeCategory: activeTab,
      onCategoryChange: setActiveTab,
      categories: pills,
      canResetFilters: canReset,
      onResetFilters: reset,
    },
  }
}

/** Tracks mount state + per-operation generation counters invalidated on unmount or `invalidate()`. */
export function useAsyncOps<K extends string = 'default'>() {
  const mountedRef = useRef(true)
  const scopeGenRef = useRef(0)
  const opGenRef = useRef<Partial<Record<K, number>>>({})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scopeGenRef.current += 1
    }
  }, [])

  const invalidate = useCallback((kind?: K) => {
    if (kind === undefined) {
      scopeGenRef.current += 1
    } else {
      opGenRef.current[kind] = (opGenRef.current[kind] ?? 0) + 1
    }
  }, [])

  const begin = useCallback((kind: K): (() => boolean) => {
    const scopeGen = scopeGenRef.current
    const seq = (opGenRef.current[kind] ?? 0) + 1
    opGenRef.current[kind] = seq
    return () => mountedRef.current && scopeGenRef.current === scopeGen && opGenRef.current[kind] === seq
  }, [])

  const isMounted = useCallback(() => mountedRef.current, [])

  return useMemo(() => ({ invalidate, begin, isMounted }), [invalidate, begin, isMounted])
}

/**
 * Layered Esc guard for DetailDrawer `onEscapeKeyDown`:
 * Radix DismissableLayer handles Escape in document capture phase, so React synthetic handlers
 * cannot intercept it — only `DetailDrawer.onEscapeKeyDown` can clear a focused filter input first.
 */
export function useEscClearInput(
  inputRef: RefObject<HTMLInputElement | null>,
  value: string,
  onClear: () => void,
): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent) => {
    if (inputRef.current === null || document.activeElement !== inputRef.current) return
    // During IME composition, Escape belongs to the IME (cancel/commit candidate), never dismiss the drawer.
    if (isImeComposing(event)) {
      event.preventDefault()
      return
    }
    if (value !== '') {
      event.preventDefault()
      onClear()
    }
  }
}

export function notify(
  pushNotice: HelmxStoreActions['pushNotice'] | undefined,
  level: 'info' | 'error',
  title: string,
  body: string,
): void {
  pushNotice?.({ type: 'notification', level, title, body })
}

export function notifyError(
  pushNotice: HelmxStoreActions['pushNotice'] | undefined,
  title: string,
  err: unknown,
): void {
  notify(pushNotice, 'error', title, errorText(err))
}
