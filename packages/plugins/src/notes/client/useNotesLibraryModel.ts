import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  resolveLocalizedText,
  useKeepAliveCleanup,
  usePersistedState,
  useScreenTabHost,
  useVisibleSubscription,
  type MarkdownEditorLoader,
} from '@helmx/ui'
import {
  useConversations,
  useHostNodes,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  NOTES_CLIENT_META_DOC,
  NOTES_CLIENT_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID,
  collectAllDirPaths,
  collectAncestorDirPaths,
  filterNoteTree,
  filterScopedNotes,
  getNoteBasenameTitle,
  getParentFolder,
  isNoteInFolder,
  isNoteSessionDirty,
  matchesSearchQuery,
  normalizeClientVaultId,
  normalizeFolderParam,
  noteLineAnchor,
  validateNoteAnchor,
  validateNoteRevision,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  parsePersistedVaultId,
  readClientVaultSources,
  readMetaRev,
  sanitizeExpandedNoteDirs,
  stringArraysEqual,
  type NotesVaultInfo,
} from './models.ts'
import { NOTES_COPY } from './copy.ts'
import { extractVisibleCardPreviewText } from './card-markdown.ts'
import {
  getCachedVaultIndex,
  getCachedVaultsSnapshot,
  getNotesCacheVersion,
  subscribeNotesCache,
} from './notes-cache.ts'
import {
  NotesWorkspaceStore,
  INITIAL_HISTORY,
  type NotesWorkspaceHostBridge,
} from './notes-workspace-store.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDialog?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const { active: hostTabActive, pinTab: pinHostTab, closeTab: closeHostTab } = useScreenTabHost()
  const conversations = useConversations()
  const hostNodes = useHostNodes()
  const metaRev = readMetaRev(usePluginDoc(NOTES_CLIENT_META_DOC))
  const rawSourcesDoc = usePluginDoc(NOTES_CLIENT_SOURCES_DOC)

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
  const docVaultSources = useMemo(() => readClientVaultSources(rawSourcesDoc), [rawSourcesDoc])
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
  const summaryByPath = useMemo(() => new Map(allNotes.map((n) => [n.path, n] as const)), [allNotes])

  const hostBridge: NotesWorkspaceHostBridge = {
    ctx, locale, isSplit, hostTabActive, pinHostTab, closeHostTab, conversations,
    activeVaultId, folder, selectedPath, anchor, revision, metaRev, sourcesKey, vaults, index, allNotes,
    activeVaultOffline, persistedExpandedDirs, writeExpandedDirs, setPersistedVaultId,
    clearPersistedVaultId, setQueryPersisted, clearQueryPersisted, updateParams,
    autoSaveDelayMs: Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS),
  }

  const storeRef = useRef<NotesWorkspaceStore | null>(null)
  if (storeRef.current === null) storeRef.current = new NotesWorkspaceStore(hostBridge)
  const store = storeRef.current
  store.syncHost(hostBridge)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const activeSession = state.document
  const activeIsDirty = isNoteSessionDirty(activeSession)
  useEffect(() => { store.markMounted(); return () => store.pause() }, [store, hostTabActive])
  useKeepAliveCleanup(() => store.dispose())
  useEffect(() => {
    if (isSplit || !hasExplicitUrlVault) return
    if (activeVaultId === NOTES_DEFAULT_VAULT_ID) { if (persistedVaultId !== NOTES_DEFAULT_VAULT_ID) clearPersistedVaultId() }
    else if (persistedVaultId !== activeVaultId) setPersistedVaultId(activeVaultId)
  }, [isSplit, hasExplicitUrlVault, activeVaultId, persistedVaultId, setPersistedVaultId, clearPersistedVaultId])

  useEffect(() => { void store.fetchVaults() }, [store, sourcesKey])
  useEffect(() => { void store.fetchIndex({ vaultId: activeVaultId }) }, [store, activeVaultId])
  useEffect(() => {
    if (!cachedVaults.loaded || activeVaultId === NOTES_DEFAULT_VAULT_ID || vaults.some((v) => v.id === activeVaultId)) return
    clearPersistedVaultId()
    updateParams({ vault: undefined, folder: undefined, path: undefined })
  }, [vaults, cachedVaults.loaded, activeVaultId, clearPersistedVaultId, updateParams])
  const prevNodeOnlineRef = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (activeVaultNodeId === 'local') { prevNodeOnlineRef.current = true; return }
    const onlineNow = activeVaultInfo?.online !== false
    const wasOnline = prevNodeOnlineRef.current
    prevNodeOnlineRef.current = onlineNow
    if (wasOnline === false && onlineNow) {
      store.clearIndexOfflineState(activeVaultId)
      void store.fetchVaults({ force: true })
      void store.fetchIndex({ vaultId: activeVaultId, force: true })
    }
  }, [store, activeVaultNodeId, activeVaultInfo?.online, activeVaultId])

  useEffect(() => { store.syncSelection() }, [store, activeVaultId, selectedPath, hostTabActive])
  const subscribe = useCallback((signal: AbortSignal) => {
    store.watchVault(activeVaultId, signal)
  }, [store, activeVaultId])
  useVisibleSubscription({ active: hostTabActive, subscribe })
  useEffect(() => { store.handleMetaRevChange(metaRev) }, [store, metaRev])
  useEffect(() => { if (folder) store.expandDirAndAncestors(folder) }, [store, folder])
  useEffect(() => {
    if (!index) return
    const valid = new Set(collectAllDirPaths(index.tree))
    const next = persistedExpandedDirs.filter((d) => valid.has(d))
    if (next.length !== persistedExpandedDirs.length) writeExpandedDirs(next)
  }, [index, persistedExpandedDirs, writeExpandedDirs])

  const createParam = params['create']
  useEffect(() => {
    if (createParam !== '1' || store.isCreating()) return
    updateParams({ create: undefined })
    void store.createNote()
  }, [store, createParam, updateParams])

  // Debounced FTS5 search supplement & derived list state
  const trimmedQuery = query.trim()
  const activeSearchKey = trimmedQuery ? `${activeVaultId}\0${trimmedQuery}` : ''
  useEffect(() => { store.scheduleRemoteSearch(trimmedQuery, activeSearchKey) }, [store, activeVaultId, activeSearchKey, trimmedQuery, index, activeVaultOffline])

  const remoteHits = useMemo(() => (state.remoteSearchState?.key === activeSearchKey ? state.remoteSearchState.hits : []), [state.remoteSearchState, activeSearchKey])
  const remoteHitPathSet = useMemo(() => new Set(remoteHits.map((h) => h.path)), [remoteHits])
  const localFilteredNotes = useMemo(() => filterScopedNotes(allNotes, { folder, query }), [allNotes, folder, query])

  const filteredNotes = useMemo(() => {
    if (!trimmedQuery || remoteHits.length === 0) return localFilteredNotes
    const seen = new Set(localFilteredNotes.map((n) => n.path))
    const merged = [...localFilteredNotes]
    for (const hit of remoteHits) {
      if (seen.has(hit.path)) continue
      const summary = summaryByPath.get(hit.path) ?? { path: hit.path, title: hit.title, excerpt: hit.excerpt, modifiedAt: hit.modifiedAt, size: 0, folder: getParentFolder(hit.path) }
      if (!isNoteInFolder(summary, folder)) continue
      seen.add(summary.path)
      merged.push(summary)
    }
    return merged
  }, [localFilteredNotes, remoteHits, trimmedQuery, folder, summaryByPath])

  const searchAnchors = useMemo(() => {
    const anchors = new Map<string, { anchor: string; revision?: string }>()
    for (const hit of remoteHits) {
      const anchor = noteLineAnchor(hit.line, hit.endLine)
      if (anchor) anchors.set(hit.path, { anchor, revision: validateNoteRevision(hit.revision) })
    }
    return anchors
  }, [remoteHits])
  const openSearchResult = useCallback((path: string): void => {
    const anchor = searchAnchors.get(path)
    if (anchor) store.openNoteTarget(activeVaultId, path, anchor.anchor, anchor.revision)
    else store.selectNote(path)
  }, [activeVaultId, searchAnchors, store])
  const searchSnippetsByPath = useMemo<Readonly<Record<string, string>>>(() => {
    if (!trimmedQuery || remoteHits.length === 0) return {}
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean)
    const map: Record<string, string> = {}
    for (const hit of remoteHits) {
      const snippet = hit.snippet?.trim() ?? ''
      if (!snippet) continue
      const summary = summaryByPath.get(hit.path)
      const cardText = extractVisibleCardPreviewText(summary?.preview || summary?.excerpt || '').toLowerCase()
      if (!(tokens.length > 0 && tokens.every((tok) => cardText.includes(tok)))) map[hit.path] = snippet
    }
    return map
  }, [trimmedQuery, remoteHits, summaryByPath])

  const globalSearchMatchCount = useMemo(() => {
    if (!folder || !trimmedQuery || filteredNotes.length > 0) return 0
    const matched = new Set<string>()
    for (const item of allNotes) if (matchesSearchQuery(item, query)) matched.add(item.path)
    for (const hit of remoteHits) matched.add(hit.path)
    return matched.size
  }, [allNotes, folder, query, trimmedQuery, filteredNotes.length, remoteHits])

  const filteredTree = useMemo(
    () => filterNoteTree(index?.tree ?? [], query, summaryByPath, remoteHitPathSet.size > 0 ? remoteHitPathSet : undefined),
    [index, query, summaryByPath, remoteHitPathSet],
  )
  const allFolders = useMemo(() => collectAllDirPaths(index?.tree ?? []), [index])
  const effectiveExpandedDirs = useMemo<ReadonlySet<string>>(
    () => (trimmedQuery ? new Set(allFolders) : new Set(persistedExpandedDirs)),
    [persistedExpandedDirs, allFolders, trimmedQuery],
  )

  const historyDrawer = {
    ...(state.history ?? INITIAL_HISTORY),
    open: state.history !== undefined,
    noteTitle: activeSession?.note?.title ?? (selectedPath ? getNoteBasenameTitle(selectedPath) : ''),
    notePath: activeSession?.path ?? selectedPath,
    currentContent: activeSession?.note?.content ?? '',
  }

  return {
    store, locale, isSplit, hostTabActive, vaults, vaultLabels,
    activeVaultId, activeVaultNodeId, activeVaultOffline, folder, query,
    selectedPath: activeSession?.path ?? selectedPath,
    anchor, revision, anchorRequest: state.anchorRequest, activeSession, activeIsDirty,
    watchError: state.watchError, initialLoading: cachedEntry === undefined, refreshing: state.refreshing, indexError: cachedEntry?.error, index,
    totalNoteCount: allNotes.length, filteredNotes, searchSnippetsByPath, globalSearchMatchCount,
    filteredTree, allFolders, expandedDirs: effectiveExpandedDirs,
    creating: state.creating, deleting: state.deleting,
    pendingDelete: state.pendingDelete, pendingDeleteAssets: state.pendingDeleteAssets,
    deleteOrphanAssetsChecked: state.deleteOrphanAssetsChecked,
    pendingClose: state.pendingClose, pendingReload: state.pendingReload,
    historyDrawer, openSearchResult,
  }
}
