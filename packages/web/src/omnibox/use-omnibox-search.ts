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
import { coreRpc, omniboxApi } from '../lib/api.js'
import { isAbortError } from '../lib/request-manager.js'
import { parseOmniboxQuery } from './matcher.js'
import { isSurfaceSuggestEligible, serializeSurfaceCacheKey } from './surface-protocol.js'
import type { OmniboxWorkspaceFileHit, ResolvedWorkspaceFileProvider } from './workspace-files.js'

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
const EMPTY_WORKSPACE_FILES: OmniboxWorkspaceFileHit[] = []
const EMPTY_STRINGS: string[] = []

interface RawWorkspaceFileResponse {
  items?: ReadonlyArray<{
    id?: unknown
    label?: unknown
    hint?: unknown
    icon?: unknown
  }>
}

interface WorkspaceSnapshotCacheEntry {
  items: OmniboxWorkspaceFileHit[]
  fetchedAt: number
}

interface SuggestCacheEntry {
  items: OmniboxPluginHit[]
  failedPlugins: string[]
  fetchedAt: number
}

interface SearchSnapshot {
  messages: OmniboxMessageHit[]
  pluginItems: OmniboxPluginHit[]
  workspaceFiles: OmniboxWorkspaceFileHit[]
  messagesUnavailable: boolean
  workspaceFilesUnavailable: boolean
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
  workspaceFiles: EMPTY_WORKSPACE_FILES,
  messagesUnavailable: false,
  workspaceFilesUnavailable: false,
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
const workspaceSnapshotCache = new Map<string, WorkspaceSnapshotCacheEntry>()

function readWorkspaceSnapshotCache(key: string): WorkspaceSnapshotCacheEntry | undefined {
  const entry = workspaceSnapshotCache.get(key)
  if (entry === undefined) return undefined
  workspaceSnapshotCache.delete(key)
  workspaceSnapshotCache.set(key, entry)
  return entry
}

function writeWorkspaceSnapshotCache(key: string, entry: WorkspaceSnapshotCacheEntry): void {
  workspaceSnapshotCache.delete(key)
  workspaceSnapshotCache.set(key, entry)
  while (workspaceSnapshotCache.size > OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES) {
    const oldestKey = workspaceSnapshotCache.keys().next().value
    if (oldestKey === undefined) break
    workspaceSnapshotCache.delete(oldestKey)
  }
}

function normalizeWorkspaceFileItems(
  raw: RawWorkspaceFileResponse | undefined,
  conversationId: number,
  serverQuery: string,
): OmniboxWorkspaceFileHit[] {
  if (!Array.isArray(raw?.items)) return []
  const out: OmniboxWorkspaceFileHit[] = []
  for (const entry of raw.items) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') continue
    const label = typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : id
    const hint = typeof entry.hint === 'string' && entry.hint.trim() !== '' ? entry.hint.trim() : undefined
    const icon = typeof entry.icon === 'string' && entry.icon.trim() !== '' ? entry.icon.trim() : undefined
    out.push({
      id,
      label,
      ...(hint !== undefined ? { hint } : {}),
      ...(icon !== undefined ? { icon } : {}),
      conversationId,
      serverQuery,
    })
  }
  return out
}

function mergeWorkspaceFiles(
  primary: ReadonlyArray<OmniboxWorkspaceFileHit>,
  secondary: ReadonlyArray<OmniboxWorkspaceFileHit>,
): OmniboxWorkspaceFileHit[] {
  if (secondary.length === 0) return [...primary]
  if (primary.length === 0) return [...secondary]
  const seen = new Set(primary.map((f) => `${f.conversationId}:${f.id}`))
  const out = [...primary]
  for (const item of secondary) {
    const key = `${item.conversationId}:${item.id}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(item)
    }
  }
  return out
}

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

/** Clears the bounded in-memory SWR suggest & workspace-file snapshot caches (primarily for deterministic tests). */
export function clearOmniboxSuggestCache(): void {
  suggestCache.clear()
  workspaceSnapshotCache.clear()
}

export interface UseOmniboxSearchOptions {
  inputEl: HTMLInputElement | null
  searchDebounceMs: number
  locale: HelmxLocale
  conversationId: number | undefined
  /** Workspace cache identity (`<conversationId>:<nodeId>:<cwd>`) for scoping workspace file searches. */
  workspaceKey?: string
  /** Dynamically discovered active workspace-file search providers (`purpose: 'workspace-files'`). */
  workspaceFileProviders?: ReadonlyArray<ResolvedWorkspaceFileProvider>
  /** Authenticated session flag (when `false`, aborts in-flight requests and purges cached results). */
  authenticated?: boolean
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
  workspaceFiles: OmniboxWorkspaceFileHit[]
  messagesUnavailable: boolean
  workspaceFilesUnavailable: boolean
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

const EMPTY_WORKSPACE_PROVIDERS: ReadonlyArray<ResolvedWorkspaceFileProvider> = []

export function useOmniboxSearch({
  inputEl,
  searchDebounceMs,
  locale,
  conversationId,
  workspaceKey = '',
  workspaceFileProviders = EMPTY_WORKSPACE_PROVIDERS,
  authenticated = true,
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

  const workspaceProviderKey = useMemo(
    () => workspaceFileProviders.map((p) => `${p.pluginId}/${p.actionId}`).join('|'),
    [workspaceFileProviders],
  )
  const workspaceProvidersRef = useRef(workspaceFileProviders)
  workspaceProvidersRef.current = workspaceFileProviders

  const surfaceCacheKey = useMemo(
    () => serializeSurfaceCacheKey(surface, locale, conversationId),
    [surface, locale, conversationId],
  )
  const suggestCacheKey = `${surfaceCacheKey}\0${enabledPluginsKey}`
  const currentModeKey = `${effectiveContextOnly ? '1' : '0'}\0${parsedQuery.prefixMode ?? ''}\0${surfaceCacheKey}\0${enabledPluginsKey}\0${workspaceKey}\0${workspaceProviderKey}`

  const prevEnabledPluginsKeyRef = useRef(enabledPluginsKey)
  const prevWorkspaceProviderKeyRef = useRef(workspaceProviderKey)

  // Purge in-memory caches and abort in-flight work immediately on logout;
  // also drop cached suggest/workspace snapshots whenever enabled plugins or
  // workspace-file providers change (e.g. plugin deactivation or swap).
  useEffect(() => {
    const enabledChanged = prevEnabledPluginsKeyRef.current !== enabledPluginsKey
    const providerChanged = prevWorkspaceProviderKeyRef.current !== workspaceProviderKey
    prevEnabledPluginsKeyRef.current = enabledPluginsKey
    prevWorkspaceProviderKeyRef.current = workspaceProviderKey

    if (!authenticated) {
      clearOmniboxSuggestCache()
      suggestAbortRef.current?.abort()
      suggestAbortRef.current = null
      searchAbortRef.current?.abort()
      searchAbortRef.current = null
      suggestGenRef.current += 1
      searchGenRef.current += 1
      settledQueryRef.current = ''
      settledModeRef.current = ''
      setSuggestSnap(INITIAL_SUGGEST)
      setSearchSnap(INITIAL_SEARCH)
      return
    }
    if (enabledChanged) {
      suggestCache.clear()
      suggestAbortRef.current?.abort()
      suggestAbortRef.current = null
      suggestGenRef.current += 1
    }
    if (providerChanged || workspaceProviderKey === '') {
      workspaceSnapshotCache.clear()
      if (workspaceProviderKey === '') {
        setSearchSnap((prev) =>
          prev.workspaceFiles.length === 0 && !prev.workspaceFilesUnavailable
            ? prev
            : { ...prev, workspaceFiles: EMPTY_WORKSPACE_FILES, workspaceFilesUnavailable: false },
        )
      }
    }
  }, [authenticated, enabledPluginsKey, workspaceProviderKey])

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
    inputEl.addEventListener('compositioncancel', onEnd)
    inputEl.addEventListener('blur', onEnd)
    return () => {
      inputEl.removeEventListener('compositionstart', onStart)
      inputEl.removeEventListener('compositionend', onEnd)
      inputEl.removeEventListener('compositioncancel', onEnd)
      inputEl.removeEventListener('blur', onEnd)
    }
  }, [inputEl])

  // 0ms-debounced empty-state `/api/omnibox/suggest` with bounded SWR cache
  useEffect(() => {
    suggestAbortRef.current?.abort()
    suggestAbortRef.current = null

    const currentSurface = surfaceRef.current
    if (!authenticated || !isEmptyQuery || !isSurfaceSuggestEligible(currentSurface)) {
      suggestGenRef.current += 1
      setSuggestSnap((prev) =>
        authenticated && isSurfaceSuggestEligible(currentSurface) ? { ...prev, loading: false } : INITIAL_SUGGEST,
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
  }, [authenticated, isEmptyQuery, suggestCacheKey, locale, conversationId])

  // Debounced `/api/omnibox/search` carrying active `surface` & `contextOnly`
  useEffect(() => {
    searchAbortRef.current?.abort()
    searchAbortRef.current = null

    if (!authenticated || remoteQuery === '') {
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
            workspaceFiles: EMPTY_WORKSPACE_FILES,
            messagesUnavailable: false,
            workspaceFilesUnavailable: false,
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
      const omniboxPromise = omniboxApi.search(remoteQuery, {
        ...(limit !== undefined ? { limit } : {}),
        locale,
        ...(conversationId !== undefined ? { conversationId } : {}),
        surface: currentSurface,
        contextOnly: effectiveContextOnly,
        signal: controller.signal,
      })

      const activeProviders = workspaceProvidersRef.current
      const shouldSearchWorkspaceFiles =
        activeProviders.length > 0 &&
        conversationId !== undefined &&
        parsedQuery.prefixMode === null &&
        parsedQuery.exactConversationId === null
      const wsSnapshotKey = `${workspaceProviderKey}\0${workspaceKey || `conv:${conversationId ?? ''}`}`
      const cachedWsSnap = shouldSearchWorkspaceFiles ? readWorkspaceSnapshotCache(wsSnapshotKey) : undefined
      const needsWsSnapshot =
        shouldSearchWorkspaceFiles &&
        /^[a-z0-9_-]{2,}$/i.test(remoteQuery) &&
        (cachedWsSnap === undefined ||
          suggestNowRef.current() - cachedWsSnap.fetchedAt >= OMNIBOX_SUGGEST_CACHE_TTL_MS)

      const workspaceFilesPromise: Promise<{ items: OmniboxWorkspaceFileHit[]; unavailable: boolean }> =
        shouldSearchWorkspaceFiles
          ? Promise.all(
              activeProviders.map((provider) =>
                Promise.allSettled([
                  coreRpc.invokeAction<RawWorkspaceFileResponse>(
                    provider.pluginId,
                    provider.actionId,
                    { query: remoteQuery, conversationId },
                    conversationId,
                    { signal: controller.signal },
                  ),
                  needsWsSnapshot
                    ? coreRpc.invokeAction<RawWorkspaceFileResponse>(
                        provider.pluginId,
                        provider.actionId,
                        { query: '', conversationId },
                        conversationId,
                        { signal: controller.signal },
                      )
                    : Promise.resolve(undefined),
                ]).then(([queryRes, snapRes]) => {
                  if (queryRes.status === 'rejected' && isAbortError(queryRes.reason)) {
                    throw queryRes.reason
                  }
                  const queryHits =
                    queryRes.status === 'fulfilled'
                      ? normalizeWorkspaceFileItems(queryRes.value, conversationId!, remoteQuery)
                      : []
                  const snapHits =
                    snapRes.status === 'fulfilled' && snapRes.value !== undefined
                      ? normalizeWorkspaceFileItems(snapRes.value, conversationId!, '')
                      : undefined
                  return {
                    queryHits,
                    snapHits,
                    failed: queryRes.status === 'rejected',
                  }
                }),
              ),
            ).then((outcomes) => {
              let mergedQueryHits: OmniboxWorkspaceFileHit[] = []
              let freshSnapHits: OmniboxWorkspaceFileHit[] = []
              let hasFreshSnap = false
              let allFailed = outcomes.length > 0
              for (const outcome of outcomes) {
                if (!outcome.failed) allFailed = false
                mergedQueryHits = mergeWorkspaceFiles(mergedQueryHits, outcome.queryHits)
                if (outcome.snapHits !== undefined) {
                  hasFreshSnap = true
                  freshSnapHits = mergeWorkspaceFiles(freshSnapHits, outcome.snapHits)
                }
              }
              const snapHits = hasFreshSnap ? freshSnapHits : (cachedWsSnap?.items ?? [])
              if (hasFreshSnap && gen === searchGenRef.current && !controller.signal.aborted) {
                writeWorkspaceSnapshotCache(wsSnapshotKey, {
                  items: snapHits,
                  fetchedAt: suggestNowRef.current(),
                })
              }
              return {
                items: mergeWorkspaceFiles(mergedQueryHits, snapHits),
                unavailable: allFailed,
              }
            })
          : Promise.resolve({ items: EMPTY_WORKSPACE_FILES, unavailable: false })

      Promise.allSettled([omniboxPromise, workspaceFilesPromise])
        .then(([searchResult, filesResult]) => {
          if (gen !== searchGenRef.current || controller.signal.aborted) return
          if (searchResult.status === 'rejected' && isAbortError(searchResult.reason)) return
          if (filesResult.status === 'rejected' && isAbortError(filesResult.reason)) return

          settledQueryRef.current = remoteQuery
          settledModeRef.current = currentModeKey

          const filesValue =
            filesResult.status === 'fulfilled'
              ? filesResult.value
              : { items: EMPTY_WORKSPACE_FILES, unavailable: shouldSearchWorkspaceFiles }

          if (searchResult.status === 'rejected') {
            setSearchSnap({
              ...INITIAL_SEARCH,
              workspaceFiles: filesValue.items,
              workspaceFilesUnavailable: filesValue.unavailable,
              requestFailed: true,
              settledQuery: remoteQuery,
              settledContextOnly: effectiveContextOnly,
              settledExpanded: expanded,
              settledModeKey: currentModeKey,
            })
            return
          }

          const res = searchResult.value
          setSearchSnap({
            messages: Array.isArray(res?.messages) ? (res.messages as OmniboxMessageHit[]) : [],
            pluginItems: Array.isArray(res?.pluginItems) ? res.pluginItems : [],
            workspaceFiles: filesValue.items,
            messagesUnavailable: res?.messagesUnavailable === true,
            workspaceFilesUnavailable: filesValue.unavailable,
            failedPlugins: normalizeFailedPlugins(res?.failedPlugins),
            requestFailed: false,
            searching: false,
            settledQuery: remoteQuery,
            settledContextOnly: effectiveContextOnly,
            settledExpanded: expanded,
            settledModeKey: currentModeKey,
          })
        })
        .catch(() => {
          // Handled inside Promise.allSettled above.
        })
    }, delayMs)

    return () => {
      clearTimeout(timer)
      searchAbortRef.current?.abort()
      searchAbortRef.current = null
    }
  }, [authenticated, remoteQuery, isComposing, searchDebounceMs, locale, conversationId, workspaceKey, workspaceProviderKey, parsedQuery.prefixMode, parsedQuery.exactConversationId, currentModeKey, effectiveContextOnly, expanded])

  // Synchronously gate returned async search & SWR suggest results so edits/surface switches never flash stale rows.
  const canShowSettledSearch =
    authenticated &&
    remoteQuery !== '' &&
    searchSnap.settledModeKey === currentModeKey &&
    searchSnap.settledQuery !== '' &&
    remoteQuery.startsWith(searchSnap.settledQuery)
  const settledForCurrentSearch =
    authenticated &&
    remoteQuery !== '' &&
    searchSnap.settledModeKey === currentModeKey &&
    searchSnap.settledQuery === remoteQuery &&
    searchSnap.settledExpanded === expanded
  const eligibleSuggest = authenticated && isEmptyQuery && isSurfaceSuggestEligible(surface)
  const canShowSuggest = eligibleSuggest && suggestSnap.settledKey === suggestCacheKey

  return {
    query,
    setQuery,
    isComposing,
    composingRef,
    messages: canShowSettledSearch ? searchSnap.messages : EMPTY_MESSAGES,
    pluginItems: canShowSettledSearch ? searchSnap.pluginItems : EMPTY_PLUGIN_HITS,
    workspaceFiles: canShowSettledSearch ? searchSnap.workspaceFiles : EMPTY_WORKSPACE_FILES,
    messagesUnavailable: canShowSettledSearch ? searchSnap.messagesUnavailable : false,
    workspaceFilesUnavailable: canShowSettledSearch ? searchSnap.workspaceFilesUnavailable : false,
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
