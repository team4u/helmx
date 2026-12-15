import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { HelmxLocale, OmniboxPluginHit, OmniboxSurfaceContext } from '@helmx/protocol/browser'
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
const EMPTY_WORKSPACE_PROVIDERS: ReadonlyArray<ResolvedWorkspaceFileProvider> = []

interface RawWorkspaceFileResponse {
  items?: ReadonlyArray<{ id?: unknown; label?: unknown; hint?: unknown; icon?: unknown }>
}
interface SuggestCacheEntry { items: OmniboxPluginHit[]; failedPlugins: string[]; fetchedAt: number }
interface WorkspaceSnapshotCacheEntry { items: OmniboxWorkspaceFileHit[]; fetchedAt: number }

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
  messages: EMPTY_MESSAGES, pluginItems: EMPTY_PLUGIN_HITS, workspaceFiles: EMPTY_WORKSPACE_FILES,
  messagesUnavailable: false, workspaceFilesUnavailable: false, failedPlugins: EMPTY_STRINGS,
  requestFailed: false, searching: false, settledQuery: '', settledContextOnly: false, settledExpanded: false, settledModeKey: '',
}
const INITIAL_SUGGEST: SuggestSnapshot = {
  items: EMPTY_PLUGIN_HITS, loading: false, failed: false, failedPlugins: EMPTY_STRINGS, settledKey: '',
}

function createLruCache<V>(maxSize: number) {
  const map = new Map<string, V>()
  return {
    get(key: string): V | undefined {
      const v = map.get(key)
      if (v !== undefined) { map.delete(key); map.set(key, v) }
      return v
    },
    set(key: string, value: V): void {
      map.delete(key)
      map.set(key, value)
      while (map.size > maxSize) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    },
    clear(): void { map.clear() },
  }
}

const suggestCache = createLruCache<SuggestCacheEntry>(OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES)
const workspaceSnapshotCache = createLruCache<WorkspaceSnapshotCacheEntry>(OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES)

export function clearOmniboxSuggestCache(): void {
  suggestCache.clear()
  workspaceSnapshotCache.clear()
}

function normalizeWorkspaceFileItems(
  raw: RawWorkspaceFileResponse | undefined,
  conversationId: number,
  serverQuery: string,
): OmniboxWorkspaceFileHit[] {
  if (!Array.isArray(raw?.items)) return []
  const out: OmniboxWorkspaceFileHit[] = []
  for (const e of raw.items) {
    if (!e || typeof e !== 'object') continue
    const id = typeof e.id === 'string' ? e.id.trim() : ''
    if (!id) continue
    const label = typeof e.label === 'string' && e.label.trim() ? e.label.trim() : id
    const hint = typeof e.hint === 'string' && e.hint.trim() ? e.hint.trim() : undefined
    const icon = typeof e.icon === 'string' && e.icon.trim() ? e.icon.trim() : undefined
    out.push({ id, label, ...(hint ? { hint } : {}), ...(icon ? { icon } : {}), conversationId, serverQuery })
  }
  return out
}

function mergeWorkspaceFiles(primary: ReadonlyArray<OmniboxWorkspaceFileHit>, secondary: ReadonlyArray<OmniboxWorkspaceFileHit>): OmniboxWorkspaceFileHit[] {
  if (!secondary.length) return [...primary]
  if (!primary.length) return [...secondary]
  const seen = new Set(primary.map((f) => `${f.conversationId}:${f.id}`))
  const out = [...primary]
  for (const item of secondary) {
    const key = `${item.conversationId}:${item.id}`
    if (!seen.has(key)) { seen.add(key); out.push(item) }
  }
  return out
}

const normalizeFailedPlugins = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && id.trim() !== '') : []

export interface UseOmniboxSearchOptions {
  inputEl: HTMLInputElement | null
  searchDebounceMs: number
  locale: HelmxLocale
  conversationId: number | undefined
  workspaceKey?: string
  workspaceFileProviders?: ReadonlyArray<ResolvedWorkspaceFileProvider>
  authenticated?: boolean
  surface: OmniboxSurfaceContext
  contextOnly: boolean
  expanded?: boolean
  enabledPluginsKey?: string
  suggestNow?: () => number
}

export interface OmniboxSearchState {
  query: string
  setQuery: (next: string) => void
  isComposing: boolean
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
  settledForCurrentSearch: boolean
  suggestItems: OmniboxPluginHit[]
  suggestLoading: boolean
  suggestFailed: boolean
  suggestFailedPlugins: string[]
}

export function useOmniboxSearch({
  inputEl, searchDebounceMs, locale, conversationId, workspaceKey = '',
  workspaceFileProviders = EMPTY_WORKSPACE_PROVIDERS, authenticated = true,
  surface, contextOnly, expanded = false, enabledPluginsKey = '', suggestNow = Date.now,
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

  const workspaceProviderKey = useMemo(() => workspaceFileProviders.map((p) => `${p.pluginId}/${p.actionId}`).join('|'), [workspaceFileProviders])
  const workspaceProvidersRef = useRef(workspaceFileProviders)
  workspaceProvidersRef.current = workspaceFileProviders
  const surfaceRef = useRef(surface)
  surfaceRef.current = surface
  const suggestNowRef = useRef(suggestNow)
  suggestNowRef.current = suggestNow

  const surfaceCacheKey = useMemo(() => serializeSurfaceCacheKey(surface, locale, conversationId), [surface, locale, conversationId])
  const suggestCacheKey = `${surfaceCacheKey}\0${enabledPluginsKey}`
  const currentModeKey = `${effectiveContextOnly ? '1' : '0'}\0${parsedQuery.prefixMode ?? ''}\0${surfaceCacheKey}\0${enabledPluginsKey}\0${workspaceKey}\0${workspaceProviderKey}`

  const prevEnabledKeyRef = useRef(enabledPluginsKey)
  const prevProviderKeyRef = useRef(workspaceProviderKey)

  useEffect(() => {
    const enabledChanged = prevEnabledKeyRef.current !== enabledPluginsKey
    const providerChanged = prevProviderKeyRef.current !== workspaceProviderKey
    prevEnabledKeyRef.current = enabledPluginsKey
    prevProviderKeyRef.current = workspaceProviderKey
    if (!authenticated) {
      clearOmniboxSuggestCache()
      suggestAbortRef.current?.abort(); suggestAbortRef.current = null
      searchAbortRef.current?.abort(); searchAbortRef.current = null
      suggestGenRef.current += 1; searchGenRef.current += 1
      settledQueryRef.current = ''; settledModeRef.current = ''
      setSuggestSnap(INITIAL_SUGGEST)
      setSearchSnap(INITIAL_SEARCH)
      return
    }
    if (enabledChanged) {
      suggestCache.clear()
      suggestAbortRef.current?.abort(); suggestAbortRef.current = null
      suggestGenRef.current += 1
    }
    if (providerChanged || workspaceProviderKey === '') {
      workspaceSnapshotCache.clear()
      if (workspaceProviderKey === '') {
        setSearchSnap((prev) => prev.workspaceFiles.length === 0 && !prev.workspaceFilesUnavailable
          ? prev
          : { ...prev, workspaceFiles: EMPTY_WORKSPACE_FILES, workspaceFilesUnavailable: false })
      }
    }
  }, [authenticated, enabledPluginsKey, workspaceProviderKey])

  useEffect(() => {
    if (!inputEl) return
    const onStart = () => { composingRef.current = true; setIsComposing(true) }
    const onEnd = () => { composingRef.current = false; setIsComposing(false) }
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

  // 0ms empty-state `/api/omnibox/suggest` with bounded SWR cache
  useEffect(() => {
    suggestAbortRef.current?.abort(); suggestAbortRef.current = null
    const currentSurface = surfaceRef.current
    if (!authenticated || !isEmptyQuery || !isSurfaceSuggestEligible(currentSurface)) {
      suggestGenRef.current += 1
      setSuggestSnap((prev) => authenticated && isSurfaceSuggestEligible(currentSurface) ? { ...prev, loading: false } : INITIAL_SUGGEST)
      return
    }

    const gen = ++suggestGenRef.current
    const cached = suggestCache.get(suggestCacheKey)
    const hasFreshCache = cached !== undefined && cached.failedPlugins.length === 0 && suggestNowRef.current() - cached.fetchedAt < OMNIBOX_SUGGEST_CACHE_TTL_MS
    if (cached !== undefined) {
      setSuggestSnap({ items: cached.items, failedPlugins: cached.failedPlugins, failed: false, settledKey: suggestCacheKey, loading: !hasFreshCache })
      if (hasFreshCache) return
    } else {
      setSuggestSnap({ ...INITIAL_SUGGEST, loading: true })
    }

    const controller = new AbortController()
    suggestAbortRef.current = controller
    omniboxApi
      .suggest(currentSurface, { limit: DEFAULT_SUGGEST_LIMIT, locale, ...(conversationId !== undefined ? { conversationId } : {}), signal: controller.signal })
      .then((res) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted) return
        const items = Array.isArray(res?.items) ? res.items : []
        const failedPlugins = normalizeFailedPlugins(res?.failedPlugins)
        suggestCache.set(suggestCacheKey, { items, failedPlugins, fetchedAt: suggestNowRef.current() })
        setSuggestSnap({ items, failedPlugins, failed: false, settledKey: suggestCacheKey, loading: false })
      })
      .catch((err: unknown) => {
        if (gen !== suggestGenRef.current || controller.signal.aborted || isAbortError(err)) return
        setSuggestSnap((prev) => ({ items: cached ? prev.items : [], failedPlugins: cached ? prev.failedPlugins : [], failed: true, settledKey: suggestCacheKey, loading: false }))
      })
    return () => { suggestAbortRef.current?.abort(); suggestAbortRef.current = null }
  }, [authenticated, isEmptyQuery, suggestCacheKey, locale, conversationId])

  // Debounced `/api/omnibox/search` + workspace files
  useEffect(() => {
    searchAbortRef.current?.abort(); searchAbortRef.current = null
    if (!authenticated || remoteQuery === '') {
      searchGenRef.current += 1; settledQueryRef.current = ''; settledModeRef.current = ''
      setSearchSnap(INITIAL_SEARCH)
      return
    }
    if (isComposing) {
      setSearchSnap((prev) => (prev.searching ? { ...prev, searching: false } : prev))
      return
    }

    const gen = ++searchGenRef.current
    const currentSurface = surfaceRef.current
    const sameMode = settledModeRef.current === currentModeKey
    const canCarryPrefix = sameMode && settledQueryRef.current !== '' && remoteQuery.startsWith(settledQueryRef.current)
    const delayMs = expanded && sameMode && settledQueryRef.current === remoteQuery ? 0 : searchDebounceMs

    setSearchSnap((prev) => canCarryPrefix ? { ...prev, searching: true, requestFailed: false } : { ...INITIAL_SEARCH, settledQuery: prev.settledQuery, settledContextOnly: prev.settledContextOnly, settledExpanded: prev.settledExpanded, settledModeKey: prev.settledModeKey, searching: true })

    const timer = setTimeout(() => {
      const controller = new AbortController()
      searchAbortRef.current = controller
      const limit = expanded ? OMNIBOX_EXPANDED_REMOTE_LIMIT : effectiveContextOnly ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT : undefined
      const omniboxPromise = omniboxApi.search(remoteQuery, {
        ...(limit !== undefined ? { limit } : {}), locale,
        ...(conversationId !== undefined ? { conversationId } : {}),
        surface: currentSurface, contextOnly: effectiveContextOnly, signal: controller.signal,
      })

      const activeProviders = workspaceProvidersRef.current
      const shouldSearchFiles = activeProviders.length > 0 && conversationId !== undefined && parsedQuery.prefixMode === null && parsedQuery.exactConversationId === null
      const wsSnapKey = `${workspaceProviderKey}\0${workspaceKey || `conv:${conversationId ?? ''}`}`
      const cachedWsSnap = shouldSearchFiles ? workspaceSnapshotCache.get(wsSnapKey) : undefined
      const needsWsSnap = shouldSearchFiles && /^[a-z0-9_-]{2,}$/i.test(remoteQuery) && (!cachedWsSnap || suggestNowRef.current() - cachedWsSnap.fetchedAt >= OMNIBOX_SUGGEST_CACHE_TTL_MS)

      const filesPromise: Promise<{ items: OmniboxWorkspaceFileHit[]; unavailable: boolean }> = shouldSearchFiles
        ? Promise.all(activeProviders.map((p) =>
            Promise.allSettled([
              coreRpc.invokeAction<RawWorkspaceFileResponse>(p.pluginId, p.actionId, { query: remoteQuery, conversationId }, conversationId, { signal: controller.signal }),
              needsWsSnap
                ? coreRpc.invokeAction<RawWorkspaceFileResponse>(p.pluginId, p.actionId, { query: '', conversationId }, conversationId, { signal: controller.signal })
                : Promise.resolve(undefined),
            ]).then(([qRes, sRes]) => {
              if (qRes.status === 'rejected' && isAbortError(qRes.reason)) throw qRes.reason
              return {
                queryHits: qRes.status === 'fulfilled' ? normalizeWorkspaceFileItems(qRes.value, conversationId!, remoteQuery) : [],
                snapHits: sRes.status === 'fulfilled' && sRes.value !== undefined ? normalizeWorkspaceFileItems(sRes.value, conversationId!, '') : undefined,
                failed: qRes.status === 'rejected',
              }
            }),
          )).then((outcomes) => {
            let mergedQuery: OmniboxWorkspaceFileHit[] = []
            let freshSnap: OmniboxWorkspaceFileHit[] = []
            let hasFreshSnap = false
            let allFailed = outcomes.length > 0
            for (const o of outcomes) {
              if (!o.failed) allFailed = false
              mergedQuery = mergeWorkspaceFiles(mergedQuery, o.queryHits)
              if (o.snapHits !== undefined) { hasFreshSnap = true; freshSnap = mergeWorkspaceFiles(freshSnap, o.snapHits) }
            }
            const snapHits = hasFreshSnap ? freshSnap : (cachedWsSnap?.items ?? [])
            if (hasFreshSnap && gen === searchGenRef.current && !controller.signal.aborted) {
              workspaceSnapshotCache.set(wsSnapKey, { items: snapHits, fetchedAt: suggestNowRef.current() })
            }
            return { items: mergeWorkspaceFiles(mergedQuery, snapHits), unavailable: allFailed }
          })
        : Promise.resolve({ items: EMPTY_WORKSPACE_FILES, unavailable: false })

      Promise.allSettled([omniboxPromise, filesPromise]).then(([searchRes, filesRes]) => {
        if (gen !== searchGenRef.current || controller.signal.aborted) return
        if ((searchRes.status === 'rejected' && isAbortError(searchRes.reason)) || (filesRes.status === 'rejected' && isAbortError(filesRes.reason))) return
        settledQueryRef.current = remoteQuery
        settledModeRef.current = currentModeKey
        const filesVal = filesRes.status === 'fulfilled' ? filesRes.value : { items: EMPTY_WORKSPACE_FILES, unavailable: shouldSearchFiles }
        const settledMeta = { settledQuery: remoteQuery, settledContextOnly: effectiveContextOnly, settledExpanded: expanded, settledModeKey: currentModeKey }
        if (searchRes.status === 'rejected') {
          setSearchSnap({ ...INITIAL_SEARCH, workspaceFiles: filesVal.items, workspaceFilesUnavailable: filesVal.unavailable, requestFailed: true, ...settledMeta })
          return
        }
        const res = searchRes.value
        setSearchSnap({
          messages: Array.isArray(res?.messages) ? (res.messages as OmniboxMessageHit[]) : [],
          pluginItems: Array.isArray(res?.pluginItems) ? res.pluginItems : [],
          workspaceFiles: filesVal.items,
          messagesUnavailable: res?.messagesUnavailable === true,
          workspaceFilesUnavailable: filesVal.unavailable,
          failedPlugins: normalizeFailedPlugins(res?.failedPlugins),
          requestFailed: false,
          searching: false,
          ...settledMeta,
        })
      }).catch(() => {})
    }, delayMs)

    return () => { clearTimeout(timer); searchAbortRef.current?.abort(); searchAbortRef.current = null }
  }, [authenticated, remoteQuery, isComposing, searchDebounceMs, locale, conversationId, workspaceKey, workspaceProviderKey, parsedQuery.prefixMode, parsedQuery.exactConversationId, currentModeKey, effectiveContextOnly, expanded])

  const canShowSearch = authenticated && remoteQuery !== '' && searchSnap.settledModeKey === currentModeKey && searchSnap.settledQuery !== '' && remoteQuery.startsWith(searchSnap.settledQuery)
  const settledForCurrentSearch = authenticated && remoteQuery !== '' && searchSnap.settledModeKey === currentModeKey && searchSnap.settledQuery === remoteQuery && searchSnap.settledExpanded === expanded
  const eligibleSuggest = authenticated && isEmptyQuery && isSurfaceSuggestEligible(surface)
  const canShowSuggest = eligibleSuggest && suggestSnap.settledKey === suggestCacheKey

  return {
    query, setQuery, isComposing, composingRef,
    messages: canShowSearch ? searchSnap.messages : EMPTY_MESSAGES,
    pluginItems: canShowSearch ? searchSnap.pluginItems : EMPTY_PLUGIN_HITS,
    workspaceFiles: canShowSearch ? searchSnap.workspaceFiles : EMPTY_WORKSPACE_FILES,
    messagesUnavailable: canShowSearch ? searchSnap.messagesUnavailable : false,
    workspaceFilesUnavailable: canShowSearch ? searchSnap.workspaceFilesUnavailable : false,
    failedPlugins: canShowSearch ? searchSnap.failedPlugins : EMPTY_STRINGS,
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
