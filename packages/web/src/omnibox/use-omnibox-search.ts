/**
 * Context-aware Omnibox async search & empty-state suggest hook:
 * - Debounced `GET /api/omnibox/search` passing active `surface` and `contextOnly`
 *   with AbortController, generation guard, IME composition deferral, and synchronous
 *   render-time prefix-carry gating (zero 1-frame stale async flash on non-prefix edits)
 * - 0ms-debounced `GET /api/omnibox/suggest` on eligible empty-query surfaces
 *   (`screen`, `models`, `nodes`, `plugins`) with a bounded in-memory SWR cache
 *   (TTL 30s, max 16 entries, stale-while-revalidate refresh, enabled-plugin invalidation,
 *   partial-failure immediate revalidation, and synchronous surface-key gating)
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
import {
  isSurfaceSuggestEligible,
  serializeSurfaceCacheKey,
} from './surface-protocol.js'

export const OMNIBOX_SUGGEST_CACHE_TTL_MS = 30_000
export const OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES = 16

const DEFAULT_REMOTE_LIMIT = 12
const CONTEXT_ONLY_REMOTE_LIMIT = 24
const DEFAULT_SUGGEST_LIMIT = 12

const EMPTY_MESSAGES: OmniboxMessageHit[] = []
const EMPTY_PLUGIN_HITS: OmniboxPluginHit[] = []
const EMPTY_STRINGS: string[] = []

interface SuggestCacheEntry {
  items: OmniboxPluginHit[]
  failedPlugins: string[]
  fetchedAt: number
}

const suggestCache = new Map<string, SuggestCacheEntry>()

function readSuggestCache(key: string): SuggestCacheEntry | undefined {
  const entry = suggestCache.get(key)
  if (entry === undefined) return undefined
  // Touch LRU position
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
  /** Deterministic signature of currently enabled plugin IDs so plugin enable/disable invalidates SWR cache immediately. */
  enabledPluginsKey?: string
  /** Injectable TTL for SWR tests (defaults to `OMNIBOX_SUGGEST_CACHE_TTL_MS` = 30s). */
  suggestCacheTtlMs?: number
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
  enabledPluginsKey = '',
  suggestCacheTtlMs = OMNIBOX_SUGGEST_CACHE_TTL_MS,
  suggestNow = Date.now,
}: UseOmniboxSearchOptions): OmniboxSearchState {
  const [query, setQuery] = useState('')
  const [isComposing, setIsComposing] = useState(false)
  const [messages, setMessages] = useState<OmniboxMessageHit[]>([])
  const [pluginItems, setPluginItems] = useState<OmniboxPluginHit[]>([])
  const [messagesUnavailable, setMessagesUnavailable] = useState(false)
  const [failedPlugins, setFailedPlugins] = useState<string[]>([])
  const [requestFailed, setRequestFailed] = useState(false)
  const [searching, setSearching] = useState(false)
  const [settledQuery, setSettledQuery] = useState('')
  const [settledContextOnly, setSettledContextOnly] = useState(false)
  const [settledModeKey, setSettledModeKey] = useState('')

  const [suggestItems, setSuggestItems] = useState<OmniboxPluginHit[]>([])
  const [suggestLoading, setSuggestLoading] = useState(false)
  const [suggestFailed, setSuggestFailed] = useState(false)
  const [suggestFailedPlugins, setSuggestFailedPlugins] = useState<string[]>([])
  const [settledSuggestKey, setSettledSuggestKey] = useState('')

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
    const onCompositionStart = () => {
      composingRef.current = true
      setIsComposing(true)
    }
    const onCompositionEnd = () => {
      composingRef.current = false
      setIsComposing(false)
    }
    inputEl.addEventListener('compositionstart', onCompositionStart)
    inputEl.addEventListener('compositionend', onCompositionEnd)
    return () => {
      inputEl.removeEventListener('compositionstart', onCompositionStart)
      inputEl.removeEventListener('compositionend', onCompositionEnd)
    }
  }, [inputEl])

  // 0ms-debounced empty-state `/api/omnibox/suggest` with bounded SWR cache
  useEffect(() => {
    suggestAbortRef.current?.abort()
    suggestAbortRef.current = null

    const currentSurface = surfaceRef.current
    if (!isEmptyQuery || !isSurfaceSuggestEligible(currentSurface)) {
      suggestGenRef.current += 1
      setSuggestLoading(false)
      if (!isSurfaceSuggestEligible(currentSurface)) {
        setSettledSuggestKey('')
        setSuggestItems([])
        setSuggestFailed(false)
        setSuggestFailedPlugins([])
      }
      return
    }

    const gen = ++suggestGenRef.current
    const cached = readSuggestCache(suggestCacheKey)
    const now = suggestNowRef.current()
    // Never freeze partial failures for the full TTL: serve cached partial items via SWR while revalidating!
    const hasFreshCache =
      cached !== undefined &&
      cached.failedPlugins.length === 0 &&
      now - cached.fetchedAt < suggestCacheTtlMs

    if (cached !== undefined) {
      setSettledSuggestKey(suggestCacheKey)
      setSuggestItems(cached.items)
      setSuggestFailedPlugins(cached.failedPlugins)
      setSuggestFailed(false)
      if (hasFreshCache) {
        setSuggestLoading(false)
        return
      }
    } else {
      setSettledSuggestKey('')
      setSuggestItems([])
      setSuggestFailedPlugins([])
      setSuggestFailed(false)
    }

    const controller = new AbortController()
    suggestAbortRef.current = controller
    setSuggestLoading(true)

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
        const nextFailedPlugins = Array.isArray(res?.failedPlugins)
          ? res.failedPlugins.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
          : []
        writeSuggestCache(suggestCacheKey, {
          items: nextItems,
          failedPlugins: nextFailedPlugins,
          fetchedAt: suggestNowRef.current(),
        })
        setSettledSuggestKey(suggestCacheKey)
        setSuggestItems(nextItems)
        setSuggestFailedPlugins(nextFailedPlugins)
        setSuggestFailed(false)
        setSuggestLoading(false)
      })
      .catch((err: unknown) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted || isAbortError(err)) return
        setSettledSuggestKey(suggestCacheKey)
        if (cached === undefined) {
          setSuggestItems([])
          setSuggestFailedPlugins([])
        }
        setSuggestFailed(true)
        setSuggestLoading(false)
      })

    return () => {
      suggestAbortRef.current?.abort()
      suggestAbortRef.current = null
    }
  }, [isEmptyQuery, suggestCacheKey, locale, conversationId, suggestCacheTtlMs])

  // Debounced `/api/omnibox/search` carrying active `surface` & `contextOnly`
  useEffect(() => {
    searchAbortRef.current?.abort()
    searchAbortRef.current = null

    if (remoteQuery === '') {
      searchGenRef.current += 1
      settledQueryRef.current = ''
      settledModeRef.current = ''
      setSettledQuery('')
      setSettledContextOnly(false)
      setSettledModeKey('')
      setMessages([])
      setPluginItems([])
      setMessagesUnavailable(false)
      setFailedPlugins([])
      setRequestFailed(false)
      setSearching(false)
      return
    }

    if (isComposing) {
      setSearching(false)
      return
    }

    const gen = ++searchGenRef.current
    const currentSurface = surfaceRef.current

    setSearching(true)
    setRequestFailed(false)
    const canCarryPrefix =
      settledModeRef.current === currentModeKey &&
      settledQueryRef.current !== '' &&
      remoteQuery.startsWith(settledQueryRef.current)
    if (!canCarryPrefix) {
      setMessages([])
      setPluginItems([])
      setMessagesUnavailable(false)
      setFailedPlugins([])
    }

    const timer = setTimeout(() => {
      const controller = new AbortController()
      searchAbortRef.current = controller
      omniboxApi
        .search(remoteQuery, {
          limit: effectiveContextOnly ? CONTEXT_ONLY_REMOTE_LIMIT : DEFAULT_REMOTE_LIMIT,
          locale,
          ...(conversationId !== undefined ? { conversationId } : {}),
          surface: currentSurface,
          contextOnly: effectiveContextOnly,
          signal: controller.signal,
        })
        .then((res) => {
          if (gen !== searchGenRef.current || controller.signal.aborted) return
          const nextMessages = Array.isArray(res?.messages) ? (res.messages as OmniboxMessageHit[]) : []
          const nextPlugins = Array.isArray(res?.pluginItems) ? res.pluginItems : []
          const nextFailedPlugins = Array.isArray(res?.failedPlugins)
            ? res.failedPlugins.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
            : []
          settledQueryRef.current = remoteQuery
          settledModeRef.current = currentModeKey
          setSettledQuery(remoteQuery)
          setSettledContextOnly(effectiveContextOnly)
          setSettledModeKey(currentModeKey)
          setMessages(nextMessages)
          setPluginItems(nextPlugins)
          setMessagesUnavailable(res?.messagesUnavailable === true)
          setFailedPlugins(nextFailedPlugins)
          setRequestFailed(false)
          setSearching(false)
        })
        .catch((err: unknown) => {
          if (gen !== searchGenRef.current || controller.signal.aborted || isAbortError(err)) return
          settledQueryRef.current = remoteQuery
          settledModeRef.current = currentModeKey
          setSettledQuery(remoteQuery)
          setSettledContextOnly(effectiveContextOnly)
          setSettledModeKey(currentModeKey)
          setMessages([])
          setPluginItems([])
          setMessagesUnavailable(false)
          setFailedPlugins([])
          setRequestFailed(true)
          setSearching(false)
        })
    }, searchDebounceMs)

    return () => {
      clearTimeout(timer)
      searchAbortRef.current?.abort()
      searchAbortRef.current = null
    }
  }, [remoteQuery, isComposing, searchDebounceMs, locale, conversationId, currentModeKey, effectiveContextOnly])

  // Synchronously gate returned async search results on prefix-carry & mode key so non-prefix edits /
  // Backspace / surface switches NEVER expose a 1-frame stale async row to First-Paint Anchor!
  const canShowSettledSearch =
    remoteQuery !== '' &&
    settledModeKey === currentModeKey &&
    settledQuery !== '' &&
    remoteQuery.startsWith(settledQuery)
  const settledForCurrentSearch =
    remoteQuery !== '' && settledModeKey === currentModeKey && settledQuery === remoteQuery

  // Synchronously gate returned SWR suggest results on active `(surface, locale, enabledPlugins)` key
  // so switching surfaces NEVER flashes the previous surface's suggestions!
  const canShowSuggest =
    isEmptyQuery && isSurfaceSuggestEligible(surface) && settledSuggestKey === suggestCacheKey

  return {
    query,
    setQuery,
    isComposing,
    composingRef,
    messages: canShowSettledSearch ? messages : EMPTY_MESSAGES,
    pluginItems: canShowSettledSearch ? pluginItems : EMPTY_PLUGIN_HITS,
    messagesUnavailable: canShowSettledSearch ? messagesUnavailable : false,
    failedPlugins: canShowSettledSearch ? failedPlugins : EMPTY_STRINGS,
    requestFailed: settledForCurrentSearch ? requestFailed : false,
    searching,
    settledQuery,
    settledContextOnly,
    settledForCurrentSearch,
    suggestItems: canShowSuggest ? suggestItems : EMPTY_PLUGIN_HITS,
    suggestLoading: isEmptyQuery && isSurfaceSuggestEligible(surface) ? suggestLoading : false,
    suggestFailed: canShowSuggest ? suggestFailed : false,
    suggestFailedPlugins: canShowSuggest ? suggestFailedPlugins : EMPTY_STRINGS,
  }
}
