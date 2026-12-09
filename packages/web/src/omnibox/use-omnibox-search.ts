/**
 * Context-aware Omnibox async search & empty-state suggest hook:
 * - Debounced `GET /api/omnibox/search` passing active `surface` and `contextOnly`
 *   with AbortController, generation guard, IME composition deferral, and synchronous
 *   render-time prefix-carry gating (zero 1-frame stale async flash on non-prefix edits)
 * - 0ms-debounced `GET /api/omnibox/suggest` on eligible empty-query surfaces
 *   (`screen`, `models`, `nodes`, `plugins`) with a bounded in-memory SWR cache
 * - Honest degraded-state flags (`requestFailed`, `messagesUnavailable`, `failedPlugins`,
 *   `suggestFailed`, `suggestFailedPlugins`)
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type {
  HelmxLocale,
  OmniboxPluginHit,
  OmniboxSurfaceContext,
} from '@helmx/protocol/browser'
import type { OmniboxMessageHit } from '../conversation/omnibox-contributor.js'
import { omniboxApi } from '../lib/api.js'
import { isAbortError } from '../lib/request-manager.js'
import { parseOmniboxQuery } from './matcher.js'
import { isSurfaceSuggestEligible, serializeSurfaceCacheKey } from './surface-protocol.js'

export const OMNIBOX_SUGGEST_CACHE_TTL_MS = 30_000
export const OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES = 16

export const OMNIBOX_DEFAULT_MESSAGES_THRESHOLD = 20
export const OMNIBOX_DEFAULT_PLUGIN_THRESHOLD = 8
export const OMNIBOX_PRIMARY_PLUGIN_THRESHOLD = 12
export const OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT = 24
export const OMNIBOX_EXPANDED_REMOTE_LIMIT = 100
const DEFAULT_SUGGEST_LIMIT = 12

const EMPTY_MESSAGES: OmniboxMessageHit[] = []
const EMPTY_PLUGIN_HITS: OmniboxPluginHit[] = []
const EMPTY_STRINGS: string[] = []

interface SuggestCacheEntry {
  items: OmniboxPluginHit[]
  failedPlugins: string[]
  fetchedAt: number
}

interface SearchSnapshot {
  messages: OmniboxMessageHit[]
  pluginItems: OmniboxPluginHit[]
  messagesUnavailable: boolean
  failedPlugins: string[]
  requestFailed: boolean
  searching: boolean
  settledQuery: string
  settledContextOnly: boolean
  settledExpanded: boolean
  settledModeKey: string
}

interface SuggestSnapshot {
  items: OmniboxPluginHit[]
  loading: boolean
  failed: boolean
  failedPlugins: string[]
  settledKey: string
}

const INITIAL_SEARCH: SearchSnapshot = {
  messages: EMPTY_MESSAGES,
  pluginItems: EMPTY_PLUGIN_HITS,
  messagesUnavailable: false,
  failedPlugins: EMPTY_STRINGS,
  requestFailed: false,
  searching: false,
  settledQuery: '',
  settledContextOnly: false,
  settledExpanded: false,
  settledModeKey: '',
}

const INITIAL_SUGGEST: SuggestSnapshot = {
  items: EMPTY_PLUGIN_HITS,
  loading: false,
  failed: false,
  failedPlugins: EMPTY_STRINGS,
  settledKey: '',
}

const suggestCache = new Map<string, SuggestCacheEntry>()

function readSuggestCache(key: string): SuggestCacheEntry | undefined {
  const entry = suggestCache.get(key)
  if (entry === undefined) return undefined
  suggestCache.delete(key)
  suggestCache.set(key, entry)
  return entry
}

function writeSuggestCache(key: string, entry: SuggestCacheEntry): void {
  suggestCache.delete(key)
  suggestCache.set(key, entry)
  while (suggestCache.size > OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES) {
    const oldestKey = suggestCache.keys().next().value
    if (oldestKey === undefined) break
    suggestCache.delete(oldestKey)
  }
}

function normalizeFailedPlugins(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : []
}

/** Clears the bounded in-memory SWR suggest cache (primarily for deterministic tests). */
export function clearOmniboxSuggestCache(): void {
  suggestCache.clear()
}

export interface UseOmniboxSearchOptions {
  inputEl: HTMLInputElement | null
  searchDebounceMs: number
  locale: HelmxLocale
  conversationId: number | undefined
  surface: OmniboxSurfaceContext
  contextOnly: boolean
  /** When true, fetches up to `OMNIBOX_EXPANDED_REMOTE_LIMIT` (100) with zero debounce and carries current results while loading. */
  expanded?: boolean
  /** Deterministic signature of currently enabled plugin IDs so plugin enable/disable invalidates SWR cache immediately. */
  enabledPluginsKey?: string
  /** Injectable wall-clock reader for deterministic SWR tests (defaults to `Date.now`). */
  suggestNow?: () => number
}

export interface OmniboxSearchState {
  query: string
  setQuery: (next: string) => void
  isComposing: boolean
  /** Synchronous IME composition flag for keyboard / Esc handlers. */
  composingRef: RefObject<boolean>
  messages: OmniboxMessageHit[]
  pluginItems: OmniboxPluginHit[]
  messagesUnavailable: boolean
  failedPlugins: string[]
  requestFailed: boolean
  searching: boolean
  settledQuery: string
  settledContextOnly: boolean
  /** True only when the async search response has settled for the exact current `(remoteQuery, effectiveContextOnly, surface)`. */
  settledForCurrentSearch: boolean
  suggestItems: OmniboxPluginHit[]
  suggestLoading: boolean
  suggestFailed: boolean
  suggestFailedPlugins: string[]
}

export function useOmniboxSearch({
  inputEl,
  searchDebounceMs,
  locale,
  conversationId,
  surface,
  contextOnly,
  expanded = false,
  enabledPluginsKey = '',
  suggestNow = Date.now,
}: UseOmniboxSearchOptions): OmniboxSearchState {
  const [query, setQuery] = useState('')
  const [isComposing, setIsComposing] = useState(false)
  const [searchSnap, setSearchSnap] = useState<SearchSnapshot>(INITIAL_SEARCH)
  const [suggestSnap, setSuggestSnap] = useState<SuggestSnapshot>(INITIAL_SUGGEST)

  const composingRef = useRef(false)
  const searchGenRef = useRef(0)
  const searchAbortRef = useRef<AbortController | null>(null)
  const settledQueryRef = useRef('')
  const settledModeRef = useRef('')
  const suggestGenRef = useRef(0)
  const suggestAbortRef = useRef<AbortController | null>(null)

  const parsedQuery = useMemo(() => parseOmniboxQuery(query, 'all'), [query])
  const isEmptyQuery = parsedQuery.trimmed === ''
  const remoteQuery = parsedQuery.exactConversationId !== null ? '' : parsedQuery.searchText
  const effectiveContextOnly = contextOnly && parsedQuery.prefixMode === null

  const surfaceCacheKey = useMemo(
    () => serializeSurfaceCacheKey(surface, locale, conversationId),
    [surface, locale, conversationId],
  )
  const suggestCacheKey = `${surfaceCacheKey}\0${enabledPluginsKey}`
  const currentModeKey = `${effectiveContextOnly ? '1' : '0'}\0${surfaceCacheKey}\0${enabledPluginsKey}`

  const surfaceRef = useRef(surface)
  surfaceRef.current = surface
  const suggestNowRef = useRef(suggestNow)
  suggestNowRef.current = suggestNow

  useEffect(() => {
    if (!inputEl) return
    const onStart = () => {
      composingRef.current = true
      setIsComposing(true)
    }
    const onEnd = () => {
      composingRef.current = false
      setIsComposing(false)
    }
    inputEl.addEventListener('compositionstart', onStart)
    inputEl.addEventListener('compositionend', onEnd)
    return () => {
      inputEl.removeEventListener('compositionstart', onStart)
      inputEl.removeEventListener('compositionend', onEnd)
    }
  }, [inputEl])

  // 0ms-debounced empty-state `/api/omnibox/suggest` with bounded SWR cache
  useEffect(() => {
    suggestAbortRef.current?.abort()
    suggestAbortRef.current = null

    const currentSurface = surfaceRef.current
    if (!isEmptyQuery || !isSurfaceSuggestEligible(currentSurface)) {
      suggestGenRef.current += 1
      setSuggestSnap((prev) =>
        isSurfaceSuggestEligible(currentSurface) ? { ...prev, loading: false } : INITIAL_SUGGEST,
      )
      return
    }

    const gen = ++suggestGenRef.current
    const cached = readSuggestCache(suggestCacheKey)
    // Never freeze partial failures for the full TTL: serve cached partial items via SWR while revalidating!
    const hasFreshCache =
      cached !== undefined &&
      cached.failedPlugins.length === 0 &&
      suggestNowRef.current() - cached.fetchedAt < OMNIBOX_SUGGEST_CACHE_TTL_MS

    if (cached !== undefined) {
      setSuggestSnap({
        items: cached.items,
        failedPlugins: cached.failedPlugins,
        failed: false,
        settledKey: suggestCacheKey,
        loading: !hasFreshCache,
      })
      if (hasFreshCache) return
    } else {
      setSuggestSnap({ ...INITIAL_SUGGEST, loading: true })
    }

    const controller = new AbortController()
    suggestAbortRef.current = controller

    omniboxApi
      .suggest(currentSurface, {
        limit: DEFAULT_SUGGEST_LIMIT,
        locale,
        ...(conversationId !== undefined ? { conversationId } : {}),
        signal: controller.signal,
      })
      .then((res) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted) return
        const nextItems = Array.isArray(res?.items) ? res.items : []
        const nextFailedPlugins = normalizeFailedPlugins(res?.failedPlugins)
        writeSuggestCache(suggestCacheKey, {
          items: nextItems,
          failedPlugins: nextFailedPlugins,
          fetchedAt: suggestNowRef.current(),
        })
        setSuggestSnap({
          items: nextItems,
          failedPlugins: nextFailedPlugins,
          failed: false,
          settledKey: suggestCacheKey,
          loading: false,
        })
      })
      .catch((err: unknown) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted || isAbortError(err)) return
        setSuggestSnap((prev) => ({
          items: cached !== undefined ? prev.items : [],
          failedPlugins: cached !== undefined ? prev.failedPlugins : [],
          failed: true,
          settledKey: suggestCacheKey,
          loading: false,
        }))
      })

    return () => {
      suggestAbortRef.current?.abort()
      suggestAbortRef.current = null
    }
  }, [isEmptyQuery, suggestCacheKey, locale, conversationId])

  // Debounced `/api/omnibox/search` carrying active `surface` & `contextOnly`
  useEffect(() => {
    searchAbortRef.current?.abort()
    searchAbortRef.current = null

    if (remoteQuery === '') {
      searchGenRef.current += 1
      settledQueryRef.current = ''
      settledModeRef.current = ''
      setSearchSnap(INITIAL_SEARCH)
      return
    }
    if (isComposing) {
      setSearchSnap((prev) => (prev.searching ? { ...prev, searching: false } : prev))
      return
    }

    const gen = ++searchGenRef.current
    const currentSurface = surfaceRef.current
    const canCarryPrefix =
      settledModeRef.current === currentModeKey &&
      settledQueryRef.current !== '' &&
      remoteQuery.startsWith(settledQueryRef.current)
    const isExpandSameQuery =
      expanded &&
      settledModeRef.current === currentModeKey &&
      settledQueryRef.current === remoteQuery
    const delayMs = isExpandSameQuery ? 0 : searchDebounceMs

    setSearchSnap((prev) =>
      canCarryPrefix
        ? { ...prev, searching: true, requestFailed: false }
        : {
            ...prev,
            messages: EMPTY_MESSAGES,
            pluginItems: EMPTY_PLUGIN_HITS,
            messagesUnavailable: false,
            failedPlugins: EMPTY_STRINGS,
            requestFailed: false,
            searching: true,
          },
    )

    const timer = setTimeout(() => {
      const controller = new AbortController()
      searchAbortRef.current = controller
      const limit = expanded
        ? OMNIBOX_EXPANDED_REMOTE_LIMIT
        : effectiveContextOnly
          ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT
          : undefined
      omniboxApi
        .search(remoteQuery, {
          ...(limit !== undefined ? { limit } : {}),
          locale,
          ...(conversationId !== undefined ? { conversationId } : {}),
          surface: currentSurface,
          contextOnly: effectiveContextOnly,
          signal: controller.signal,
        })
        .then((res) => {
          if (gen !== searchGenRef.current || controller.signal.aborted) return
          settledQueryRef.current = remoteQuery
          settledModeRef.current = currentModeKey
          setSearchSnap({
            messages: Array.isArray(res?.messages) ? (res.messages as OmniboxMessageHit[]) : [],
            pluginItems: Array.isArray(res?.pluginItems) ? res.pluginItems : [],
            messagesUnavailable: res?.messagesUnavailable === true,
            failedPlugins: normalizeFailedPlugins(res?.failedPlugins),
            requestFailed: false,
            searching: false,
            settledQuery: remoteQuery,
            settledContextOnly: effectiveContextOnly,
            settledExpanded: expanded,
            settledModeKey: currentModeKey,
          })
        })
        .catch((err: unknown) => {
          if (gen !== searchGenRef.current || controller.signal.aborted || isAbortError(err)) return
          settledQueryRef.current = remoteQuery
          settledModeRef.current = currentModeKey
          setSearchSnap({
            ...INITIAL_SEARCH,
            requestFailed: true,
            settledQuery: remoteQuery,
            settledContextOnly: effectiveContextOnly,
            settledExpanded: expanded,
            settledModeKey: currentModeKey,
          })
        })
    }, delayMs)

    return () => {
      clearTimeout(timer)
      searchAbortRef.current?.abort()
      searchAbortRef.current = null
    }
  }, [remoteQuery, isComposing, searchDebounceMs, locale, conversationId, currentModeKey, effectiveContextOnly, expanded])

  // Synchronously gate returned async search & SWR suggest results so edits/surface switches never flash stale rows.
  const canShowSettledSearch =
    remoteQuery !== '' &&
    searchSnap.settledModeKey === currentModeKey &&
    searchSnap.settledQuery !== '' &&
    remoteQuery.startsWith(searchSnap.settledQuery)
  const settledForCurrentSearch =
    remoteQuery !== '' &&
    searchSnap.settledModeKey === currentModeKey &&
    searchSnap.settledQuery === remoteQuery &&
    searchSnap.settledExpanded === expanded
  const eligibleSuggest = isEmptyQuery && isSurfaceSuggestEligible(surface)
  const canShowSuggest = eligibleSuggest && suggestSnap.settledKey === suggestCacheKey

  return {
    query,
    setQuery,
    isComposing,
    composingRef,
    messages: canShowSettledSearch ? searchSnap.messages : EMPTY_MESSAGES,
    pluginItems: canShowSettledSearch ? searchSnap.pluginItems : EMPTY_PLUGIN_HITS,
    messagesUnavailable: canShowSettledSearch ? searchSnap.messagesUnavailable : false,
    failedPlugins: canShowSettledSearch ? searchSnap.failedPlugins : EMPTY_STRINGS,
    requestFailed: settledForCurrentSearch ? searchSnap.requestFailed : false,
    searching: searchSnap.searching,
    settledQuery: searchSnap.settledQuery,
    settledContextOnly: searchSnap.settledContextOnly,
    settledForCurrentSearch,
    suggestItems: canShowSuggest ? suggestSnap.items : EMPTY_PLUGIN_HITS,
    suggestLoading: eligibleSuggest ? suggestSnap.loading : false,
    suggestFailed: canShowSuggest ? suggestSnap.failed : false,
    suggestFailedPlugins: canShowSuggest ? suggestSnap.failedPlugins : EMPTY_STRINGS,
  }
}
