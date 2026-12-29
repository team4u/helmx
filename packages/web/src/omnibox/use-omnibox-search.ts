import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import {
  MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH,
  type ConversationListPage, type HelmxLocale, type OmniboxPluginHit, type OmniboxSurfaceContext,
} from '@helmx/protocol/browser'
import type { OmniboxMessageHit } from '../conversation/omnibox-contributor.js'
import { coreRpc, omniboxApi } from '../lib/api.js'
import { isAbortError } from '../lib/request-manager.js'
import { collectConversationAliases, readConversationAlias, resolvePluginConversationAliases } from './conversation-search.js'
import { useStoreActions } from '../lib/store-context.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'
import { parseOmniboxQuery } from './matcher.js'
import { isSurfaceSuggestEligible, serializeSurfaceCacheKey } from './surface-protocol.js'
import type { OmniboxScope } from './types.js'
import type { OmniboxWorkspaceFileHit, ResolvedWorkspaceFileProvider } from './workspace-files.js'

export const OMNIBOX_SUGGEST_CACHE_TTL_MS = 30_000
export const OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES = 16
export const OMNIBOX_DEFAULT_MESSAGES_THRESHOLD = 20
export const OMNIBOX_DEFAULT_PLUGIN_THRESHOLD = 8
export const OMNIBOX_PRIMARY_PLUGIN_THRESHOLD = 12
export const OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT = 24
export const OMNIBOX_EXPANDED_REMOTE_LIMIT = 100
const DEFAULT_SUGGEST_LIMIT = 12
const CONVERSATION_PAGE_LIMIT = 32
const EMPTY_CONVERSATION_PAGE: ConversationListPage = { conversations: [] }
const EMPTY_ALIAS_TARGETS: ReadonlyMap<string, string> = new Map()

const EMPTY_MESSAGES: OmniboxMessageHit[] = []
const EMPTY_PLUGIN_HITS: OmniboxPluginHit[] = []
const EMPTY_WORKSPACE_FILES: OmniboxWorkspaceFileHit[] = []
const EMPTY_STRINGS: string[] = []
const EMPTY_WORKSPACE_PROVIDERS: ReadonlyArray<ResolvedWorkspaceFileProvider> = []

interface RawWorkspaceFileResponse {
  items?: ReadonlyArray<{ id?: unknown; label?: unknown; hint?: unknown; icon?: unknown }>
}
interface Suggestions { items: OmniboxPluginHit[]; failedPlugins: string[] }

const INITIAL_SEARCH = {
  messages: EMPTY_MESSAGES, pluginItems: EMPTY_PLUGIN_HITS, workspaceFiles: EMPTY_WORKSPACE_FILES,
  messagesUnavailable: false, workspaceFilesUnavailable: false, failedPlugins: EMPTY_STRINGS,
  requestFailed: false, searching: false, settled: { query: '', contextOnly: false, expanded: false, modeKey: '' },
}
const INITIAL_SUGGEST = {
  items: EMPTY_PLUGIN_HITS, loading: false, failed: false, failedPlugins: EMPTY_STRINGS, settledKey: '',
}

function createSnapshotCache<T>() {
  const entries = new Map<string, { data: T; fetchedAt: number }>()
  return {
    get(key: string, now: number) {
      const entry = entries.get(key)
      if (!entry) return
      entries.delete(key)
      entries.set(key, entry)
      return { data: entry.data, fresh: now - entry.fetchedAt < OMNIBOX_SUGGEST_CACHE_TTL_MS }
    },
    set(key: string, data: T, fetchedAt: number) {
      entries.delete(key)
      entries.set(key, { data, fetchedAt })
      if (entries.size > OMNIBOX_SUGGEST_CACHE_MAX_ENTRIES) entries.delete(entries.keys().next().value!)
    },
    clear: () => entries.clear(),
  }
}

const suggestCache = createSnapshotCache<Suggestions>()
const workspaceSnapshotCache = createSnapshotCache<OmniboxWorkspaceFileHit[]>()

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

async function searchWorkspaceFiles(
  providers: readonly ResolvedWorkspaceFileProvider[], conversationId: number, query: string,
  key: string, now: () => number, signal: AbortSignal,
) {
  const cached = workspaceSnapshotCache.get(key, now())
  const refresh = /^[a-z0-9_-]{2,}$/i.test(query) && !cached?.fresh
  const outcomes = await Promise.all(providers.map(({ pluginId, actionId }) => {
    const read = (query: string) => coreRpc.invokeAction<RawWorkspaceFileResponse>(
      pluginId, actionId, { query, conversationId }, conversationId, { signal },
    )
    return Promise.allSettled([read(query), refresh ? read('') : undefined])
  }))
  let hits: OmniboxWorkspaceFileHit[] = []
  let snapshot: OmniboxWorkspaceFileHit[] | undefined
  let unavailable = true
  for (const [result, full] of outcomes) {
    if (result.status === 'fulfilled') {
      unavailable = false
      hits = mergeWorkspaceFiles(hits, normalizeWorkspaceFileItems(result.value, conversationId, query))
    } else if (isAbortError(result.reason)) throw result.reason
    if (full.status === 'fulfilled' && full.value !== undefined) {
      snapshot = mergeWorkspaceFiles(snapshot ?? [], normalizeWorkspaceFileItems(full.value, conversationId, ''))
    }
  }
  if (snapshot && !signal.aborted) workspaceSnapshotCache.set(key, snapshot, now())
  return { workspaceFiles: mergeWorkspaceFiles(hits, snapshot ?? cached?.data ?? []), workspaceFilesUnavailable: unavailable }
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
  kernelBootId?: string | null
  conversationEvidenceVersion?: number
  surface: OmniboxSurfaceContext
  scope?: OmniboxScope
  contextOnly: boolean
  expanded?: boolean
  enabledPluginsKey?: string
  suggestNow?: () => number
}

export type OmniboxSearchState = ReturnType<typeof useOmniboxSearch>

export function useOmniboxSearch({
  inputEl, searchDebounceMs, locale, conversationId, workspaceKey = '',
  workspaceFileProviders = EMPTY_WORKSPACE_PROVIDERS, authenticated = true,
  kernelBootId, conversationEvidenceVersion, surface, scope = 'all', contextOnly, expanded = false, enabledPluginsKey = '', suggestNow = Date.now,
}: UseOmniboxSearchOptions) {
  const [query, setQuery] = useState('')
  const [isComposing, setIsComposing] = useState(false)
  const [searchSnap, setSearchSnap] = useState(INITIAL_SEARCH)
  const [suggestSnap, setSuggestSnap] = useState(INITIAL_SUGGEST)
  const composingRef = useRef(false)
  const now = useEffectEvent(suggestNow)
  const parsed = useMemo(() => parseOmniboxQuery(query, scope), [query, scope])
  const remoteQuery = parsed.exactConversationId === null ? parsed.searchText : ''
  const effectiveContextOnly = contextOnly && parsed.prefixMode === null
  const allowSuggestions = authenticated && isSurfaceSuggestEligible(surface)
  const eligibleSuggest = allowSuggestions && parsed.trimmed === ''
  const workspaceProviderKey = useMemo(() => workspaceFileProviders.map((p) => `${p.pluginId}/${p.actionId}`).join('|'), [workspaceFileProviders])
  const surfaceCacheKey = useMemo(() => serializeSurfaceCacheKey(surface, locale, conversationId), [surface, locale, conversationId])
  const suggestCacheKey = `${surfaceCacheKey}\0${enabledPluginsKey}\0${kernelBootId ?? ''}`
  const currentModeKey = `${effectiveContextOnly ? '1' : '0'}\0${parsed.prefixMode ?? ''}\0${suggestCacheKey}\0${workspaceKey}\0${workspaceProviderKey}`

  const previous = useRef({ enabledPluginsKey, workspaceProviderKey })
  useEffect(() => {
    if (!authenticated || previous.current.enabledPluginsKey !== enabledPluginsKey) suggestCache.clear()
    if (!authenticated || !workspaceProviderKey || previous.current.workspaceProviderKey !== workspaceProviderKey) workspaceSnapshotCache.clear()
    previous.current = { enabledPluginsKey, workspaceProviderKey }
  }, [authenticated, enabledPluginsKey, workspaceProviderKey])

  useEffect(() => {
    if (!inputEl) return
    const compose = (event: Event) => {
      composingRef.current = event.type === 'compositionstart'
      setIsComposing(composingRef.current)
    }
    const events = ['compositionstart', 'compositionend', 'compositioncancel', 'blur']
    for (const name of events) inputEl.addEventListener(name, compose)
    return () => { for (const name of events) inputEl.removeEventListener(name, compose) }
  }, [inputEl])

  // 0ms empty-state `/api/omnibox/suggest` with bounded SWR cache
  const suggest = useEffectEvent(async (signal: AbortSignal) => {
    const cached = suggestCache.get(suggestCacheKey, now())
    const fresh = cached?.fresh && !cached.data.failedPlugins.length
    const base = { ...INITIAL_SUGGEST, ...cached?.data, settledKey: suggestCacheKey }
    setSuggestSnap({ ...base, loading: !fresh })
    if (fresh) return
    try {
      const res = await omniboxApi.suggest(surface, { limit: DEFAULT_SUGGEST_LIMIT, locale, conversationId, signal })
      if (signal.aborted) return
      const data = { items: Array.isArray(res?.items) ? res.items : [], failedPlugins: normalizeFailedPlugins(res?.failedPlugins) }
      suggestCache.set(suggestCacheKey, data, now())
      setSuggestSnap({ ...base, ...data })
    } catch (err) {
      if (!signal.aborted && !isAbortError(err)) setSuggestSnap({ ...base, failed: true })
    }
  })
  useEffect(() => {
    if (!eligibleSuggest) {
      setSuggestSnap((prev) => allowSuggestions ? { ...prev, loading: false } : INITIAL_SUGGEST)
      return
    }
    const controller = new AbortController()
    void suggest(controller.signal)
    return () => controller.abort()
  }, [eligibleSuggest, allowSuggestions, suggestCacheKey])

  const { settled } = searchSnap
  const currentMode = authenticated && remoteQuery !== '' && settled.modeKey === currentModeKey
  const canShowSearch = currentMode && settled.query !== '' && remoteQuery.startsWith(settled.query)
  const settledForCurrentSearch = currentMode && settled.query === remoteQuery && settled.expanded === expanded

  // Debounced `/api/omnibox/search` + workspace files
  const search = useEffectEvent(async (signal: AbortSignal) => {
    const limit = expanded ? OMNIBOX_EXPANDED_REMOTE_LIMIT : effectiveContextOnly ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT : undefined
    const [hits, files] = await Promise.allSettled([
      omniboxApi.search(remoteQuery, { limit, locale, conversationId, surface, contextOnly: effectiveContextOnly, signal }),
      workspaceFileProviders.length && conversationId !== undefined && parsed.prefixMode === null
        ? searchWorkspaceFiles(workspaceFileProviders, conversationId, remoteQuery,
            `${workspaceProviderKey}\0${workspaceKey || `conv:${conversationId}`}`, now, signal)
        : undefined,
    ])
    if (signal.aborted || [hits, files].some((r) => r.status === 'rejected' && isAbortError(r.reason))) return
    const res = hits.status === 'fulfilled' ? hits.value : undefined
    setSearchSnap({
      ...INITIAL_SEARCH,
      ...(files.status === 'fulfilled' ? files.value : { workspaceFilesUnavailable: true }),
      messages: Array.isArray(res?.messages) ? res.messages : [],
      pluginItems: Array.isArray(res?.pluginItems) ? res.pluginItems : [],
      messagesUnavailable: res?.messagesUnavailable === true,
      failedPlugins: normalizeFailedPlugins(res?.failedPlugins),
      requestFailed: hits.status === 'rejected',
      settled: { query: remoteQuery, contextOnly: effectiveContextOnly, expanded, modeKey: currentModeKey },
    })
  })
  const startSearch = useEffectEvent((signal: AbortSignal) => {
    setSearchSnap({ ...(canShowSearch ? searchSnap : INITIAL_SEARCH), settled, searching: true, requestFailed: false })
    const immediate = expanded && currentMode && settled.query === remoteQuery
    return setTimeout(() => void search(signal), immediate ? 0 : searchDebounceMs)
  })
  useEffect(() => {
    if (!authenticated || !remoteQuery) { setSearchSnap(INITIAL_SEARCH); return }
    if (isComposing) {
      setSearchSnap((prev) => prev.searching ? { ...prev, searching: false } : prev)
      return
    }
    const controller = new AbortController()
    const timer = startSearch(controller.signal)
    return () => { clearTimeout(timer); controller.abort() }
  }, [authenticated, remoteQuery, currentModeKey, isComposing, expanded, searchDebounceMs])

  const canShowSuggest = eligibleSuggest && suggestSnap.settledKey === suggestCacheKey
  const { settled: _settled, ...results } = canShowSearch ? searchSnap : INITIAL_SEARCH
  const historyProfile = effectiveContextOnly && surface.kind === 'agent' ? surface.profileId : undefined
  const relevantHistory = !effectiveContextOnly || surface.kind === 'overview' || historyProfile !== undefined
  const searchConversations = authenticated && !isComposing && parsed.tokens.length > 0 && relevantHistory &&
    (parsed.effectiveScope === 'all' || parsed.effectiveScope === 'conversations')
  const historyRequest = useMemo(() => searchConversations && remoteQuery
    ? { q: remoteQuery, profileId: historyProfile, expanded, bootId: kernelBootId, conversationEvidenceVersion }
    : undefined, [searchConversations, remoteQuery, historyProfile, expanded, kernelBootId, conversationEvidenceVersion])
  const history = useConversationHistoryPage(historyRequest, searchDebounceMs)
  const suggestions = canShowSuggest ? suggestSnap.items : EMPTY_PLUGIN_HITS
  const aliases = usePluginConversationAliases(results.pluginItems, suggestions, conversationEvidenceVersion)
  return {
    ...results,
    query, setQuery, parsed, remoteQuery, isComposing, composingRef,
    conversationMatches: history.page.conversations,
    moreConversationMatches: history.page.nextCursor !== undefined,
    requestFailed: settledForCurrentSearch && (searchSnap.requestFailed || history.failed || aliases.failed),
    searching: searchSnap.searching || history.loading || (remoteQuery !== '' && aliases.loading),
    settledQuery: settled.query,
    settledContextOnly: settled.contextOnly,
    settledForCurrentSearch: settledForCurrentSearch && !history.loading && !aliases.loading,
    pluginItems: aliases.pluginItems,
    suggestItems: aliases.suggestItems,
    suggestLoading: eligibleSuggest && (suggestSnap.loading || aliases.loading),
    suggestFailed: canShowSuggest && (suggestSnap.failed || aliases.failed),
    suggestFailedPlugins: canShowSuggest ? suggestSnap.failedPlugins : EMPTY_STRINGS,
  }
}

interface HistoryRequest {
  q: string
  profileId?: string
  expanded: boolean
  bootId?: string | null
  conversationEvidenceVersion?: number
}

function useConversationHistoryPage(request: HistoryRequest | undefined, debounceMs: number) {
  const { queryConversationList } = useStoreActions()
  const [result, setResult] = useState<{ request: HistoryRequest; page?: ConversationListPage; failed?: boolean }>()
  const previous = request && result?.request.q === request.q && result.request.profileId === request.profileId &&
    result.request.bootId === request.bootId && result.request.conversationEvidenceVersion === request.conversationEvidenceVersion
    ? result.page : undefined
  const load = useEffectEvent(async (request: HistoryRequest, signal: AbortSignal) => {
    try {
      const page = await readConversationHistoryPage(queryConversationList, request, previous, signal)
      if (!signal.aborted) setResult({ request, page })
    } catch (error) {
      if (!signal.aborted && !isAbortError(error)) setResult({ request, page: previous, failed: true })
    }
  })
  useEffect(() => {
    if (!request) { setResult(undefined); return }
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => void load(request, signal), request.expanded ? 0 : debounceMs)
    return () => { clearTimeout(timer); controller.abort() }
  }, [request, debounceMs])
  return {
    page: previous ?? EMPTY_CONVERSATION_PAGE,
    loading: request !== undefined && result?.request !== request,
    failed: request !== undefined && result?.request === request && result.failed === true,
  }
}

async function readConversationHistoryPage(read: HelmxStoreActions['queryConversationList'], { q, profileId, expanded }: HistoryRequest,
  previous: ConversationListPage | undefined, signal: AbortSignal) {
  const limit = expanded ? OMNIBOX_EXPANDED_REMOTE_LIMIT : CONVERSATION_PAGE_LIMIT
  const input = { q, profileId, withRevision: true, ...(q.length <= MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH ? { fuzzy: true } : {}) }
  if (expanded && previous) {
    if (!previous.nextCursor || previous.conversations.length >= limit) return previous
    if (previous.revision) {
      const next = await read({ ...input, cursor: previous.nextCursor, limit: limit - previous.conversations.length }, signal)
      signal.throwIfAborted()
      if (next.revision === previous.revision) return { ...next, conversations: [...previous.conversations, ...next.conversations] }
    }
  }
  return read({ ...input, limit }, signal)
}

function usePluginConversationAliases(pluginItems: OmniboxPluginHit[], suggestItems: OmniboxPluginHit[], conversationEvidenceVersion: number | undefined) {
  const { queryConversationList } = useStoreActions()
  const key = useMemo(() => collectConversationAliases([...pluginItems, ...suggestItems]).join('\u0000'), [pluginItems, suggestItems])
  const request = useMemo(() => key ? { key, conversationEvidenceVersion } : undefined, [key, conversationEvidenceVersion])
  const [result, setResult] = useState<{ request: NonNullable<typeof request>; targets: ReadonlyMap<string, string>; failed: boolean }>()
  useEffect(() => {
    if (!request) { setResult(undefined); return }
    const controller = new AbortController()
    const { signal } = controller
    const aliases = request.key.split('\u0000')
    void Promise.allSettled(aliases.map(alias => readConversationAlias(queryConversationList, alias, signal))).then(outcomes => {
      if (signal.aborted) return
      const targets = new Map<string, string>()
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'fulfilled' && outcome.value !== undefined) targets.set(aliases[index]!, outcome.value)
      })
      setResult({ request, targets, failed: outcomes.some(outcome => outcome.status === 'rejected') })
    })
    return () => controller.abort()
  }, [request, queryConversationList])
  const current = request && result?.request === request ? result : undefined
  const targets = current?.targets ?? EMPTY_ALIAS_TARGETS
  return {
    pluginItems: useMemo(() => resolvePluginConversationAliases(pluginItems, targets), [pluginItems, targets]),
    suggestItems: useMemo(() => resolvePluginConversationAliases(suggestItems, targets), [suggestItems, targets]),
    loading: request !== undefined && current === undefined,
    failed: current?.failed === true,
  }
}
