/**
 * Thin React bridge hook & Context over `NotesWorkspaceStore` for `NotesLibraryScreen`.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  computeKeptAliveKeys,
  resolveLocalizedText,
  useKeepAliveCleanup,
  usePersistedState,
  useScreenTabHost,
  type MarkdownEditorLoader,
  type TabStripItem,
} from '@helmx/ui'
import {
  useConversations,
  useHostNodes,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenParams,
  type MarkdownViewProps,
} from '@helmx/plugin-client'
import {
  NOTES_CLIENT_META_DOC,
  NOTES_CLIENT_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID,
  collectAllDirPaths,
  collectAncestorDirPaths,
  filterNoteTree,
  filterNotesByFolder,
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
  parseNoteTabKey,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  parsePersistedVaultId,
  readClientVaultSources,
  readMetaRev,
  sanitizeExpandedNoteDirs,
  stringArraysEqual,
  type CreateFolderResult,
  type DeleteFolderResult,
  type NoteRenameResult,
  type NoteLinkTarget,
  type NoteReadResult,
  type NoteSummary,
  type NoteTabSession,
  type NoteTreeNode,
  type NotesIndexResult,
  type NotesVaultInfo,
  type RenameFolderResult,
} from './models.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import type { NoteViewportSnapshot } from './viewport-anchor.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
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
  type CompleteEditOptions,
  type CompleteEditResult,
  type NoteHistoryDrawerModel,
  type NotesWorkspaceHostBridge,
  type PendingDeleteAssetsState,
  type PendingDeleteTarget,
  type PendingTabCloseRequest,
} from './notes-workspace-store.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDrawer?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

export interface NotesLibraryModel {
  locale: HelmxLocale; isSplit: boolean; multiDocHosted: boolean; hostTabActive: boolean
  vaults: ReadonlyArray<NotesVaultInfo>; vaultLabels: Readonly<Record<string, string>>
  activeVaultId: string; activeVaultNodeId: string; activeVaultOffline: boolean
  folder: string; query: string; selectedPath: string; activeTabKey: string
  tabItems: ReadonlyArray<TabStripItem>; keptAliveNotePaths: ReadonlyArray<string>
  sessionsByPath: Readonly<Record<string, NoteTabSession>>; activeSession: NoteTabSession | undefined
  anchor?: string; revision?: string; anchorRequest: number
  activeIsDirty: boolean; hasAnyDirtyTab: boolean
  initialLoading: boolean; refreshing: boolean; indexError: string | undefined; index: NotesIndexResult | undefined
  totalNoteCount: number; scopedNoteCount: number; filteredNotes: NoteSummary[]
  searchSnippetsByPath: Readonly<Record<string, string>>; globalSearchMatchCount: number
  filteredTree: NoteTreeNode[]; allFolders: string[]; expandedDirs: ReadonlySet<string>
  creating: boolean; deleting: boolean
  pendingDelete: PendingDeleteTarget | null; pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean; setDeleteOrphanAssetsChecked: (checked: boolean) => void
  pendingClose: PendingTabCloseRequest | null; pendingReloadTabKey: string | null
  selectVault: (vaultId: string) => void
  addVault: (input: { nodeId?: string; path: string; label?: string; autoCommit?: boolean }) => Promise<NotesVaultInfo>
  renameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  setVaultAutoCommit: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  removeVault: (id: string) => Promise<void>
  setQuery: (query: string) => void; resetFilters: () => void; rescueSearchInAllNotes: () => void
  toggleDir: (dirPath: string) => void; selectAllNotes: () => void; showListView: () => void; selectFolder: (dirPath: string) => void
  selectNote: (notePath: string) => void; openNotePinned: (notePath: string) => void
  openSearchResult: (notePath: string) => void
  activateTabByKey: (key: string) => void; pinTabByKey: (key: string) => void; reorderTabByKey: (fromKey: string, toIndex: number) => void
  requestCloseTab: (key: string) => void; requestCloseOtherTabs: (keepKey: string) => void
  requestCloseTabsToRight: (pivotKey: string) => void; requestCloseAllTabs: () => void
  confirmPendingClose: () => void; cancelPendingClose: () => void; handleBeforeHostTabClose: () => Promise<boolean>
  refresh: () => void; openAssistant: () => void; openNoteTarget: (vaultId: string, relPath: string, anchor?: string, revision?: string) => void
  verifyNoteLink: NotesWorkspaceStore['verifyNoteLink']
  openVerifiedNoteLink: NotesWorkspaceStore['openVerifiedNoteLink']
  readNotePreview: (target: NoteLinkTarget) => Promise<NoteReadResult>
  askAiForNote: (tabKey: string) => void
  askAiForSelection: (tabKey: string, selectionText: string, options?: CompleteEditOptions) => Promise<void>
  searchNotesForLink: (query: string) => Promise<NoteLinkCompleterItem[]>
  historyDrawer: NoteHistoryDrawerModel
  createNote: (overrideFolder?: string) => Promise<void>
  startEdit: (tabKey: string, focusTarget?: 'title' | 'body') => void
  completeEdit: (tabKey: string, options?: CompleteEditOptions) => Promise<CompleteEditResult>
  consumeInitialReadViewportSnapshot: (tabKey: string) => NoteViewportSnapshot | null
  setDraftContent: (tabKey: string, value: string) => void; setDraftTitle: (tabKey: string, value: string) => void
  setEditorComposing: (tabKey: string, composing: boolean) => void
  commitTitleRename: (tabKey: string, options?: { keepEditing?: boolean; nextFocus?: 'title' | 'body' | null }) => Promise<string | null>
  saveEdit: (tabKey: string) => Promise<void>; overwriteSave: (tabKey: string, comparedSha256: string) => Promise<void>
  reloadNote: (tabKey: string) => void; requestReloadNote: (tabKey: string) => void
  confirmPendingReload: () => void; cancelPendingReload: () => void
  copyNoteContent: (tabKey: string) => Promise<boolean>; copyNotePath: (notePath: string) => Promise<void>
  requestDelete: (target: PendingDeleteTarget | null) => void; confirmDelete: () => void
  createFolder: (folderPath: string) => Promise<CreateFolderResult>
  renameFolder: (oldFolderPath: string, newFolderPath: string) => Promise<RenameFolderResult>
  deleteFolder: (folderPath: string, options?: { recursive?: boolean; deleteOrphanAssets?: boolean }) => Promise<DeleteFolderResult>
  moveOrRenameNoteByPath: (notePath: string, options: { title?: string; newFolder?: string }) => Promise<NoteRenameResult>
  handleMarkdownLinkClick: NotesWorkspaceStore['handleMarkdownLinkClick']
  getResolveImageForNote: (tabKey: string) => NonNullable<MarkdownViewProps['resolveImage']>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  uploadAssetForNote: (tabKey: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (tabKey: string, assetPath: string) => void
}

export const NotesWorkspaceContext = createContext<NotesLibraryModel | null>(null)
export function useNotesWorkspace(): NotesLibraryModel {
  const value = useContext(NotesWorkspaceContext)
  if (!value) throw new Error('useNotesWorkspace must be used within NotesWorkspaceContext.Provider')
  return value
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps): NotesLibraryModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const { multiDocHosted, active: hostTabActive, pinTab: pinHostTab, closeTab: closeHostTab } = useScreenTabHost()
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
  const cacheVersion = useSyncExternalStore(subscribeNotesCache, getNotesCacheVersion, getNotesCacheVersion)
  const cachedEntry = useMemo(() => { void cacheVersion; return getCachedVaultIndex(activeVaultId) }, [cacheVersion, activeVaultId])
  const cachedVaults = useMemo(() => { void cacheVersion; return getCachedVaultsSnapshot() }, [cacheVersion])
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
        return { ...v, nodeId, online: isOnline(nodeId, v.online !== false), autoCommit: v.isDefault || v.autoCommit === true }
      })
    }
    return [
      { id: NOTES_DEFAULT_VAULT_ID, label: 'Default Vault', nodeId: 'local', path: activeVaultId === NOTES_DEFAULT_VAULT_ID ? defaultVaultDir : '', isDefault: true, exists: true, online: true, autoCommit: true },
      ...docVaultSources.map((src) => ({ ...src, isDefault: false, exists: true, online: isOnline(src.nodeId, true), autoCommit: src.autoCommit === true })),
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
    ctx, locale, multiDocHosted, isSplit, hostTabActive, pinHostTab, closeHostTab, conversations,
    activeVaultId, folder, selectedPath, anchor, revision, metaRev, sourcesKey, vaults, index, allNotes, summaryByPath,
    activeVaultOffline, query, persistedExpandedDirs, writeExpandedDirs, setPersistedVaultId,
    clearPersistedVaultId, setQueryPersisted, clearQueryPersisted, updateParams,
    autoSaveDelayMs: Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS),
  }

  const storeRef = useRef<NotesWorkspaceStore | null>(null)
  if (storeRef.current === null) storeRef.current = new NotesWorkspaceStore(hostBridge)
  const store = storeRef.current
  store.syncHost(hostBridge)
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  // Keep-alive & dirty tab derivations
  const protectedKeepAliveKeys = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>()
    for (const tab of state.tabState.tabs) {
      if (tab.fixed) continue
      const s = state.sessionsByPath[tab.key]
      if (s && (s.editing || isNoteSessionDirty(s))) set.add(tab.key)
    }
    return set
  }, [state.tabState.tabs, state.sessionsByPath])

  const keptAliveKeys = useMemo(() => computeKeptAliveKeys(state.tabState, { protectedKeys: protectedKeepAliveKeys, cleanMruLimit: 3 }), [state.tabState, protectedKeepAliveKeys])
  store.setKeptAliveKeys(keptAliveKeys)
  const keptAliveNotePaths = useMemo(() => state.tabState.tabs.filter((t) => !t.fixed && keptAliveKeys.has(t.key)).map((t) => t.key), [state.tabState.tabs, keptAliveKeys])
  const hasAnyDirtyTab = useMemo(() => state.tabState.tabs.some((t) => !t.fixed && isNoteSessionDirty(state.sessionsByPath[t.key])), [state.tabState.tabs, state.sessionsByPath])

  // Effects delegating to store
  useEffect(() => { store.markMounted(); return () => store.handleEffectCleanup() }, [store, multiDocHosted])
  useKeepAliveCleanup(() => store.disposeAssetCache())
  useEffect(() => {
    if (isSplit || !hasExplicitUrlVault) return
    if (activeVaultId === NOTES_DEFAULT_VAULT_ID) { if (persistedVaultId !== NOTES_DEFAULT_VAULT_ID) clearPersistedVaultId() }
    else if (persistedVaultId !== activeVaultId) setPersistedVaultId(activeVaultId)
  }, [isSplit, hasExplicitUrlVault, activeVaultId, persistedVaultId, setPersistedVaultId, clearPersistedVaultId])

  useEffect(() => { void store.fetchVaults() }, [store, sourcesKey])
  useEffect(() => { void store.fetchIndex({ vaultId: activeVaultId }) }, [store, activeVaultId])
  useEffect(() => { if (index) store.reconcileInnerTabs(activeVaultId, index) }, [store, activeVaultId, index])
  useEffect(() => {
    if (!cachedVaults.loaded || activeVaultId === NOTES_DEFAULT_VAULT_ID || vaults.some((v) => v.id === activeVaultId)) return
    clearPersistedVaultId()
    updateParams({ vault: undefined, folder: undefined, path: undefined })
  }, [vaults, cachedVaults.loaded, activeVaultId, clearPersistedVaultId, updateParams])
  useEffect(() => { store.pruneClosedSessions() }, [store, state.tabState.tabs])
  useEffect(() => {
    if (!hasAnyDirtyTab || typeof window === 'undefined') return
    const onBeforeUnload = (e: BeforeUnloadEvent): void => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasAnyDirtyTab])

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

  useEffect(() => { if (!(multiDocHosted || isSplit) || !hostTabActive) return; return () => store.flushEditingTabIfDirty(store.state.tabState.activeKey) }, [store, multiDocHosted, isSplit, hostTabActive])
  useEffect(() => { store.syncUrlSelection() }, [store, activeVaultId, selectedPath, hostTabActive])
  useEffect(() => { store.ensureActiveTabLoaded() }, [store, state.tabState.activeKey])
  useEffect(() => { store.handleMetaRevChange(metaRev) }, [store, metaRev])
  useEffect(() => { store.handleVaultSwitch() }, [store, activeVaultId, selectedPath])
  useEffect(() => { if (folder) store.expandDirAndAncestors(folder) }, [store, folder])
  const initialPathExpandedRef = useRef(false)
  useEffect(() => {
    if (initialPathExpandedRef.current) return
    initialPathExpandedRef.current = true
    const parent = getParentFolder(selectedPath)
    if (parent) store.expandDirAndAncestors(parent)
  }, [store, selectedPath])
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
  const scopedNotes = useMemo(() => filterNotesByFolder(allNotes, folder), [allNotes, folder])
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
    else store.openNotePinned(path)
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

  const activeTabKey = state.tabState.activeKey
  const activeSession = activeTabKey ? state.sessionsByPath[activeTabKey] : undefined
  const hs = state.historyState
  const historySession = hs.tabKey ? state.sessionsByPath[hs.tabKey] : undefined
  const historyNotePath = hs.tabKey ? parseNoteTabKey(hs.tabKey).relPath : ''
  const historyDrawer: NoteHistoryDrawerModel = {
    open: hs.open,
    noteTitle: historySession?.note?.title ?? (historyNotePath ? getNoteBasenameTitle(historyNotePath) : ''),
    notePath: historyNotePath,
    gitAvailable: hs.gitAvailable, canInitGit: hs.canInitGit, initializingGit: hs.initializingGit,
    entries: hs.entries, selectedRev: hs.selectedRev, selectedContent: hs.selectedContent,
    currentContent: historySession?.note?.content ?? '',
    loadingHistory: hs.loadingHistory, loadingRevision: hs.loadingRevision, restoring: hs.restoring, error: hs.error,
    openForTab: store.openHistoryForTab, close: store.closeHistory, selectRev: store.selectHistoryRev,
    initGit: store.initHistoryGit, restore: store.restoreHistoryRev,
  }

  return {
    locale, isSplit, multiDocHosted, hostTabActive, vaults, vaultLabels,
    activeVaultId, activeVaultNodeId, activeVaultOffline, folder, query,
    selectedPath: activeTabKey ? parseNoteTabKey(activeTabKey).relPath : '',
    activeTabKey, anchor, revision, anchorRequest: state.anchorRequest, tabItems: state.tabState.tabs, keptAliveNotePaths,
    sessionsByPath: state.sessionsByPath, activeSession,
    activeIsDirty: isNoteSessionDirty(activeSession), hasAnyDirtyTab,
    initialLoading: cachedEntry === undefined, refreshing: state.refreshing, indexError: cachedEntry?.error, index,
    totalNoteCount: allNotes.length, scopedNoteCount: scopedNotes.length,
    filteredNotes, searchSnippetsByPath, globalSearchMatchCount, filteredTree, allFolders, expandedDirs: effectiveExpandedDirs,
    creating: state.creating, deleting: state.deleting,
    pendingDelete: state.pendingDelete, pendingDeleteAssets: state.pendingDeleteAssets,
    deleteOrphanAssetsChecked: state.deleteOrphanAssetsChecked, setDeleteOrphanAssetsChecked: store.setDeleteOrphanAssetsChecked,
    pendingClose: state.pendingClose, pendingReloadTabKey: state.pendingReloadTabKey,
    selectVault: store.selectVault, addVault: store.addVault, renameVault: store.renameVault,
    setVaultAutoCommit: store.setVaultAutoCommit, removeVault: store.removeVault,
    setQuery: store.setQuery, resetFilters: store.resetFilters, rescueSearchInAllNotes: store.rescueSearchInAllNotes,
    toggleDir: store.toggleDir, selectAllNotes: store.selectAllNotes, showListView: store.showListView, selectFolder: store.selectFolder,
    selectNote: store.selectNote, openNotePinned: store.openNotePinned, openSearchResult,
    activateTabByKey: store.activateTabByKey, pinTabByKey: store.pinTabByKey, reorderTabByKey: store.reorderTabByKey,
    requestCloseTab: store.requestCloseTab, requestCloseOtherTabs: store.requestCloseOtherTabs,
    requestCloseTabsToRight: store.requestCloseTabsToRight, requestCloseAllTabs: store.requestCloseAllTabs,
    confirmPendingClose: store.confirmPendingClose, cancelPendingClose: store.cancelPendingClose,
    handleBeforeHostTabClose: store.handleBeforeHostTabClose, refresh: store.refresh,
    openAssistant: store.openAssistant, openNoteTarget: store.openNoteTarget, verifyNoteLink: store.verifyNoteLink, openVerifiedNoteLink: store.openVerifiedNoteLink, readNotePreview: store.readNotePreview,
    askAiForNote: store.askAiForNote, askAiForSelection: store.askAiForSelection,
    searchNotesForLink: store.searchNotesForLink,
    historyDrawer, createNote: store.createNote, startEdit: store.startEdit, completeEdit: store.completeEdit,
    consumeInitialReadViewportSnapshot: store.consumeInitialReadViewportSnapshot,
    setDraftContent: store.setDraftContent, setDraftTitle: store.setDraftTitle, setEditorComposing: store.setEditorComposing,
    commitTitleRename: store.commitTitleRename, saveEdit: store.saveEdit, overwriteSave: store.overwriteSave,
    reloadNote: store.reloadNote, requestReloadNote: store.requestReloadNote,
    confirmPendingReload: store.confirmPendingReload, cancelPendingReload: store.cancelPendingReload,
    copyNoteContent: store.copyNoteContent, copyNotePath: store.copyNotePath,
    requestDelete: store.requestDelete, confirmDelete: store.confirmDelete,
    createFolder: store.createFolder, renameFolder: store.renameFolder, deleteFolder: store.deleteFolder,
    moveOrRenameNoteByPath: store.moveOrRenameNoteByPath, handleMarkdownLinkClick: store.handleMarkdownLinkClick,
    getResolveImageForNote: store.getResolveImageForNote, downloadAsset: store.downloadAsset,
    uploadAssetForNote: store.uploadAssetForNote, stageRemoveAssetForNote: store.stageRemoveAssetForNote,
  }
}
