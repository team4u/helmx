import type { SearchNotesResult } from '../contracts.js'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  resolveLocalizedText,
  useKeepAliveCleanup,
  usePersistedState,
  useScreenTabHost,
  useVisibleSubscription,
  type MarkdownEditorHandle,
  type MarkdownEditorLoader,
} from '@helmx/ui'
import {
  useConversationPreview,
  usePluginClientHost,
  useHostNodes,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePlugins,
  isPluginSummaryActive,
  usePluginQuery,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  NOTES_META_DOC,
  NOTES_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID,
  collectAllDirPaths,
  collectAncestorDirPaths,
  filterNoteTree,
  getParentFolder,
  isNoteInFolder,
  isNoteSessionDirty,
  normalizeClientVaultId,
  normalizeFolderParam,
  noteLineAnchor,
  validateNoteAnchor,
  validateNoteRevision,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  parsePersistedVaultId,
  readVaultSources,
  readMetaRev,
  sanitizeExpandedNoteDirs,
  stringArraysEqual,
  type NotesVaultInfo,
  vaultActionParam,
} from './models.ts'
import { NOTES_COPY } from './copy.ts'
import { sourceConversationId, useCommentDrafts } from './comment-drafts.ts'
import { extractVisibleCardPreviewText } from './card-markdown.ts'
import {
  clearNotesVaultIndexOfflineState,
  getCachedVaultIndex,
  getCachedVaultsSnapshot,
  getNotesCacheVersion,
  subscribeNotesCache,
} from './notes-cache.ts'
import { NotesWorkspaceStore } from './notes-workspace-store.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDialog?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

function useWorkspaceHost(props: NotesLibraryScreenProps) {
  const ctx = usePluginContext()
  const protectedInput = usePlugins().plugins.some(p => p.protectsContent && isPluginSummaryActive(p))
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const { active: hostTabActive, pinTab: pinHostTab, closeTab: closeHostTab } = useScreenTabHost()
  const { getConversationWorkingSet } = usePluginClientHost()
  const previewConversation = useConversationPreview()
  const hostNodes = useHostNodes()
  const metaRev = readMetaRev(usePluginDoc(NOTES_META_DOC))
  const rawSourcesDoc = usePluginDoc(NOTES_SOURCES_DOC)

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({ ...(props.params ?? {}) }))
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams
  const isSplit = screenScope?.isSplit ?? props.isSplit ?? false
  const anchor = validateNoteAnchor(params['anchor'])
  const revision = validateNoteRevision(params['revision'])

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn) { setParamsFn(patch, options); return }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) { if (!v) delete next[k]; else next[k] = v }
        return next
      })
    },
    [setParamsFn],
  )

  const [persistedVaultId, setPersistedVaultId, clearPersistedVaultId] = usePersistedState<string>(
    'active-vault', NOTES_DEFAULT_VAULT_ID, { tier: 'local', enabled: !isSplit, parse: parsePersistedVaultId },
  )
  const urlVaultParam = params['vault']
  const hasExplicitUrlVault = typeof urlVaultParam === 'string' && urlVaultParam.trim() !== ''
  const folder = normalizeFolderParam(params['folder'])
  const selectedPath = params['path'] ?? ''
  const activeVaultId = hasExplicitUrlVault ? normalizeClientVaultId(urlVaultParam) : selectedPath || folder ? NOTES_DEFAULT_VAULT_ID : persistedVaultId

  const [persistedExpandedDirs, setPersistedExpandedDirs, clearPersistedExpandedDirs] = usePersistedState<string[]>(
    'expanded-dirs',
    () => sanitizeExpandedNoteDirs([...collectAncestorDirPaths(folder), ...collectAncestorDirPaths(getParentFolder(selectedPath))]),
    { tier: 'local', enabled: !isSplit, parse: parsePersistedExpandedNoteDirs },
  )
  const [query, setQueryPersisted, clearQueryPersisted] = usePersistedState<string>('search-query', '', {
    tier: 'session', enabled: !isSplit, parse: parsePersistedNoteSearchQuery,
  })
  const writeExpandedDirs = useCallback(
    (nextDirs: readonly string[]): void => {
      const clean = sanitizeExpandedNoteDirs(nextDirs)
      if (stringArraysEqual(clean, persistedExpandedDirs)) return
      if (clean.length === 0) clearPersistedExpandedDirs()
      else setPersistedExpandedDirs(clean)
    },
    [persistedExpandedDirs, setPersistedExpandedDirs, clearPersistedExpandedDirs],
  )

  // Shared SWR cache (vaults + active vault index)
  useSyncExternalStore(subscribeNotesCache, getNotesCacheVersion, getNotesCacheVersion)
  const cachedEntry = getCachedVaultIndex(activeVaultId)
  const cachedVaults = getCachedVaultsSnapshot()
  const docVaultSources = useMemo(() => readVaultSources(rawSourcesDoc), [rawSourcesDoc])
  const sourcesKey = useMemo(() => JSON.stringify(docVaultSources), [docVaultSources])

  const index = cachedEntry?.data
  const defaultVaultDir = index?.vaultDir ?? ''
  const vaults = useMemo<NotesVaultInfo[]>(() => {
    const nodeOnlineMap = new Map((Array.isArray(hostNodes) ? hostNodes : []).map((n) => [n.id, n.online]))
    const isOnline = (nodeId: string, fallback: boolean) => (nodeId === 'local' ? true : (nodeOnlineMap.get(nodeId) ?? fallback))
    if (cachedVaults.vaults && cachedVaults.vaults.length > 0) {
      return cachedVaults.vaults.map((v) => {
        const nodeId = typeof v.nodeId === 'string' && v.nodeId.trim() ? v.nodeId : 'local'
        return { ...v, nodeId, online: isOnline(nodeId, v.online !== false) }
      })
    }
    return [
      { id: NOTES_DEFAULT_VAULT_ID, label: 'Default Vault', nodeId: 'local', path: activeVaultId === NOTES_DEFAULT_VAULT_ID ? defaultVaultDir : '', isDefault: true, exists: true, online: true },
      ...docVaultSources.map((src) => ({ ...src, isDefault: false, exists: true, online: isOnline(src.nodeId, true) })),
    ]
  }, [cachedVaults.vaults, docVaultSources, activeVaultId, defaultVaultDir, hostNodes])

  const activeVaultInfo = useMemo(() => vaults.find((v) => v.id === activeVaultId), [vaults, activeVaultId])
  const activeVaultNodeId = activeVaultInfo?.nodeId ?? 'local'
  const activeVaultOffline = activeVaultInfo?.online === false || (cachedEntry?.nodeOffline ?? false)
  const vaultLabels = useMemo<Readonly<Record<string, string>>>(
    () => Object.fromEntries(vaults.map((v) => [v.id, v.isDefault ? resolveLocalizedText(NOTES_COPY.defaultVaultLabel, locale) : v.label])),
    [vaults, locale],
  )
  const allNotes = useMemo(() => index?.notes ?? [], [index])
  return {
    ...useCommentDrafts(activeVaultInfo?.path ? JSON.stringify([activeVaultId, activeVaultNodeId, activeVaultInfo.path]) : undefined,
      selectedPath, sourceConversationId(params['sourceConversationId']), protectedInput),
    ctx, locale, isSplit, hostTabActive, pinHostTab, closeHostTab, getConversationWorkingSet, previewConversation,
    activeVaultId, folder, selectedPath, anchor, revision, metaRev, sourcesKey, vaults, index, allNotes,
    activeVaultOffline, persistedExpandedDirs, writeExpandedDirs, setPersistedVaultId,
    clearPersistedVaultId, setQueryPersisted, clearQueryPersisted, updateParams,
    activeVaultNodeId, activeVaultInfo, cachedVaults, cachedEntry, vaultLabels, query, params,
    persistedVaultId, hasExplicitUrlVault, editorLoader: props.editorLoader,
    readerRef: useRef<HTMLDivElement>(null), editorRef: useRef<MarkdownEditorHandle>(null),
    autoSaveDelayMs: Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS),
  }
}

export type NotesWorkspaceHost = ReturnType<typeof useWorkspaceHost>
export type NotesLibraryModel = ReturnType<typeof useNotesLibraryModel>

export function useNotesLibraryModel(props: NotesLibraryScreenProps) {
  const host = useWorkspaceHost(props)
  const {
    isSplit, hostTabActive, activeVaultId, selectedPath, folder, sourcesKey, metaRev, vaults, index, allNotes,
    activeVaultOffline, persistedExpandedDirs, writeExpandedDirs, setPersistedVaultId, clearPersistedVaultId,
    updateParams, activeVaultNodeId, activeVaultInfo, cachedVaults, cachedEntry, query, params, persistedVaultId, hasExplicitUrlVault,
  } = host
  const summaryByPath = useMemo(() => new Map(allNotes.map(n => [n.path, n])), [allNotes])
  const [store] = useState(() => new NotesWorkspaceStore(host))
  store.syncHost(host)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const { document, ...workspace } = state
  const activeIsDirty = isNoteSessionDirty(document)
  // The host can reuse a vault/path tab for a link from a different mount.
  const activeSession = params['binding'] !== undefined && document?.note && document.note.bindingId !== params['binding']
    ? { ...document, note: undefined, editing: false, error: resolveLocalizedText(NOTES_COPY.invalidReference, host.locale) }
    : document
  useEffect(() => { store.markMounted(); return () => store.pause() }, [store, hostTabActive])
  useKeepAliveCleanup(() => store.dispose())
  useEffect(() => {
    if (isSplit || !hasExplicitUrlVault) return
    if (activeVaultId === NOTES_DEFAULT_VAULT_ID) { if (persistedVaultId !== NOTES_DEFAULT_VAULT_ID) clearPersistedVaultId() }
    else if (persistedVaultId !== activeVaultId) setPersistedVaultId(activeVaultId)
  }, [isSplit, hasExplicitUrlVault, activeVaultId, persistedVaultId, setPersistedVaultId, clearPersistedVaultId])

  useEffect(() => { void store.fetchVaults() }, [store, sourcesKey])
  useEffect(() => { void store.fetchIndex({ vaultId: activeVaultId }) }, [store, activeVaultId])
  // Stale snapshots may still render, but only a current response can prune navigation or persisted state.
  const currentCatalog = cachedVaults.loaded && !cachedVaults.stale && cachedVaults.sourcesKey === sourcesKey && cachedVaults.metaRev === metaRev
  useEffect(() => {
    if (!currentCatalog || activeVaultId === NOTES_DEFAULT_VAULT_ID || vaults.some((v) => v.id === activeVaultId)) return
    clearPersistedVaultId()
    updateParams({ vault: undefined, folder: undefined, path: undefined })
  }, [vaults, currentCatalog, activeVaultId, clearPersistedVaultId, updateParams])
  const prevNodeOnlineRef = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (activeVaultNodeId === 'local') { prevNodeOnlineRef.current = true; return }
    const onlineNow = activeVaultInfo?.online !== false
    const wasOnline = prevNodeOnlineRef.current
    prevNodeOnlineRef.current = onlineNow
    if (wasOnline === false && onlineNow) {
      clearNotesVaultIndexOfflineState(activeVaultId)
      store.refresh()
    }
  }, [store, activeVaultNodeId, activeVaultInfo?.online, activeVaultId])

  useEffect(() => { store.syncSelection() }, [store, activeVaultId, selectedPath, hostTabActive])
  const subscribe = useCallback((signal: AbortSignal) => {
    store.watchVault(activeVaultId, signal)
  }, [store, activeVaultId])
  useVisibleSubscription({ active: hostTabActive, subscribe })
  useEffect(() => { store.handleMetaRevChange(metaRev) }, [store, metaRev])
  useEffect(() => { if (folder) store.expandDirAndAncestors(folder) }, [store, folder])
  const allFolders = useMemo(() => collectAllDirPaths(index?.tree ?? []), [index])
  useEffect(() => {
    if (!index || cachedEntry?.stale || cachedEntry?.metaRev !== metaRev) return
    const valid = new Set(allFolders)
    const next = persistedExpandedDirs.filter((d) => valid.has(d))
    if (next.length !== persistedExpandedDirs.length) writeExpandedDirs(next)
  }, [index, cachedEntry, metaRev, allFolders, persistedExpandedDirs, writeExpandedDirs])

  const createParam = params['create']
  useEffect(() => {
    if (createParam !== '1' || store.getSnapshot().creating) return
    updateParams({ create: undefined })
    void store.createNote()
  }, [store, createParam, updateParams])

  // Debounced FTS5 search supplement & derived list state
  const trimmedQuery = query.trim()
  const search = usePluginQuery<SearchNotesResult>('search', { ...vaultActionParam(activeVaultId), query: trimmedQuery, limit: 100 }, {
    delay: 180, enabled: hostTabActive && !!trimmedQuery && !!index && !activeVaultOffline, revision: cachedEntry?.revision,
  })
  const { filteredNotes, filteredTree, searchAnchors, searchSnippetsByPath, globalSearchMatchCount } = useMemo(() => {
    const hits = Array.isArray(search.data?.hits) ? search.data.hits : []
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean)
    const searchAnchors = new Map<string, { anchor: string; revision?: string }>()
    const searchSnippetsByPath: Record<string, string> = {}
    const matched = new Set<string>()
    const filteredNotes = allNotes.filter(note => {
      if (tokens.length) {
        const haystack = `${note.title}\n${note.path}\n${note.excerpt}\n${note.preview ?? ''}`.toLowerCase()
        if (!tokens.every(token => haystack.includes(token))) return false
        matched.add(note.path)
      }
      return isNoteInFolder(note, folder)
    }).sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
    // Local cards retain their order. Only append additional FTS hits in server order.
    const seen = new Set(filteredNotes.map(note => note.path))
    for (const hit of hits) {
      const { path, title, excerpt, modifiedAt } = hit
      matched.add(path)
      const anchor = noteLineAnchor(hit.line, hit.endLine)
      if (anchor) searchAnchors.set(path, { anchor, revision: validateNoteRevision(hit.revision) })
      if (!trimmedQuery) continue
      const card = summaryByPath.get(path)
      const snippet = hit.snippet?.trim()
      if (snippet) {
        const visible = extractVisibleCardPreviewText(card?.preview || card?.excerpt || '').toLowerCase()
        if (!tokens.every(token => visible.includes(token))) searchSnippetsByPath[path] = snippet
      }
      if (seen.has(path)) continue
      const summary = card ?? { path, title, excerpt, modifiedAt, size: 0, folder: getParentFolder(path) }
      if (!isNoteInFolder(summary, folder)) continue
      seen.add(path)
      filteredNotes.push(summary)
    }
    const filteredTree = filterNoteTree(index?.tree ?? [], trimmedQuery, summaryByPath, matched)
    const globalSearchMatchCount = folder && trimmedQuery && !filteredNotes.length ? matched.size : 0
    return { filteredNotes, filteredTree, searchAnchors, searchSnippetsByPath, globalSearchMatchCount }
  }, [search.data, allNotes, summaryByPath, index, folder, trimmedQuery])

  const openSearchResult = useCallback((path: string): void => {
    const anchor = searchAnchors.get(path)
    if (anchor) store.openNoteTarget(activeVaultId, path, anchor.anchor, anchor.revision)
    else store.selectNote(path)
  }, [activeVaultId, searchAnchors, store])
  const effectiveExpandedDirs = useMemo<ReadonlySet<string>>(
    () => (trimmedQuery ? new Set(allFolders) : new Set(persistedExpandedDirs)),
    [persistedExpandedDirs, allFolders, trimmedQuery],
  )

  return {
    ...host, ...workspace, store, activeSession, activeIsDirty, openSearchResult,
    selectedPath: activeSession?.path ?? selectedPath,
    initialLoading: cachedEntry === undefined, indexError: cachedEntry?.error,
    totalNoteCount: allNotes.length, filteredNotes, searchSnippetsByPath, globalSearchMatchCount,
    filteredTree, allFolders, expandedDirs: effectiveExpandedDirs,
  }
}
