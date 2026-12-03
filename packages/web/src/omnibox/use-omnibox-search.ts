/**
 * Context-aware Omnibox async search & empty-state suggest hook:
 * - Debounced `GET /api/omnibox/search` passing active `surface` and `contextOnly`
 *   with AbortController, generation guard, IME composition deferral, and prefix-carry anti-flicker
 * - 0ms-debounced `GET /api/omnibox/suggest` on eligible empty-query surfaces
 *   (`screen`, `models`, `nodes`, `plugins`) with a bounded in-memory SWR cache
 *   (TTL 30s, max 16 entries, stale-while-revalidate refresh) + AbortController
 * - Honest degraded-state flags (`requestFailed`, `messagesUnavailable`, `failedPlugins`,
 *   `suggestFailed`, `suggestFailedPlugins`)
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { OmniboxMessageHit } from '../conversation/omnibox-contributor.js'
import { omniboxApi } from '../lib/api.js'
import { isAbortError } from '../lib/request-manager.js'
import { parseOmniboxQuery } from './matcher.js'
import {
  isSurfaceSuggestEligible,
  serializeSurfaceCacheKey,
  type OmniboxPluginHit,
  type OmniboxSurfaceContext,
} from './surface-protocol.js'

export const OMNIBOX_SUGGEST_CACHE_TTL_MS = 30_000
export const OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES = 16

const DEFAULT_REMOTE_LIMIT = 12
const CONTEXT_ONLY_REMOTE_LIMIT = 24
const DEFAULT_SUGGEST_LIMIT = 12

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

  const [suggestItems, setSuggestItems] = useState<OmniboxPluginHit[]>([])
  const [suggestLoading, setSuggestLoading] = useState(false)
  const [suggestFailed, setSuggestFailed] = useState(false)
  const [suggestFailedPlugins, setSuggestFailedPlugins] = useState<string[]>([])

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
        setSuggestItems([])
        setSuggestFailed(false)
        setSuggestFailedPlugins([])
      }
      return
    }

    const gen = ++suggestGenRef.current
    const cached = readSuggestCache(surfaceCacheKey)
    const now = suggestNowRef.current()
    const hasFreshCache = cached !== undefined && now - cached.fetchedAt < suggestCacheTtlMs

    if (cached !== undefined) {
      setSuggestItems(cached.items)
      setSuggestFailedPlugins(cached.failedPlugins)
      setSuggestFailed(false)
      if (hasFreshCache) {
        setSuggestLoading(false)
        return
      }
    } else {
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
        writeSuggestCache(surfaceCacheKey, {
          items: nextItems,
          failedPlugins: nextFailedPlugins,
          fetchedAt: suggestNowRef.current(),
        })
        setSuggestItems(nextItems)
        setSuggestFailedPlugins(nextFailedPlugins)
        setSuggestFailed(false)
        setSuggestLoading(false)
      })
      .catch((err: unknown) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted || isAbortError(err)) return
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
  }, [isEmptyQuery, surfaceCacheKey, locale, conversationId, suggestCacheTtlMs])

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
    const modeKey = `${effectiveContextOnly ? '1' : '0'}\0${surfaceCacheKey}`

    setSearching(true)
    setRequestFailed(false)
    const canCarryPrefix =
      settledModeRef.current === modeKey &&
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
          settledModeRef.current = modeKey
          setSettledQuery(remoteQuery)
          setSettledContextOnly(effectiveContextOnly)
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
          settledModeRef.current = modeKey
          setSettledQuery(remoteQuery)
          setSettledContextOnly(effectiveContextOnly)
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
  }, [remoteQuery, isComposing, searchDebounceMs, locale, conversationId, surfaceCacheKey, effectiveContextOnly])

  return {
    query,
    setQuery,
    isComposing,
    composingRef,
    messages,
    pluginItems,
    messagesUnavailable,
    failedPlugins,
    requestFailed,
    searching,
    settledQuery,
    settledContextOnly,
    suggestItems,
    suggestLoading,
    suggestFailed,
    suggestFailedPlugins,
  }
}
