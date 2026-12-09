/**
 * Thin composition root hook for `NotesLibraryScreen` (`builtin:notes`).
 * Composes the 3 domain hooks (`useNotesVaultsAndAssets`, `useNoteEditorSession`,
 * `useNoteTabLifecycle`) over shared vault/tab/session primitives and cross-domain
 * orchestration effects (URL sync, keep-alive, `meta.rev`, reconnect resume, `beforeunload`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  activateTab,
  computeKeptAliveKeys,
  copyToClipboard,
  openTab,
  resolveLocalizedText,
  usePersistedState,
  useScreenTabHost,
  type MarkdownEditorLoader,
  type TabStripItem,
  type TabStripState,
} from '@helmx/ui'
import {
  useConversations,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenParams,
  type MarkdownViewProps,
} from '@helmx/plugin-client'
import {
  NOTES_CLIENT_META_DOC,
  NOTES_DEFAULT_VAULT_ID,
  collectAllDirPaths,
  computeScopedTagCounts,
  filterNoteTree,
  filterNotesByFolder,
  filterScopedNotes,
  getNoteBasenameTitle,
  getParentFolder,
  isNoteInFolder,
  makeNoteTabKey,
  matchesSearchQuery,
  normalizeClientVaultId,
  normalizeFolderParam,
  parseNoteTabKey,
  parsePersistedVaultId,
  readMetaRev,
  vaultActionParam,
  type CreateFolderResult,
  type DeleteFolderResult,
  type NoteRenameResult,
  type NoteSearchHit,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type NotesIndexResult,
  type NotesSearchResult,
  type NotesVaultInfo,
  type RenameFolderResult,
} from './models.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import type { NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import type { UploadedVaultAsset } from './asset-cache.ts'
import { NOTES_COPY } from './copy.ts'
import { buildCopyableNoteMarkdown } from './note-segments.ts'
import { isNoteSessionDirty, type NoteTabSession } from './note-session.ts'
import { consumePendingInitialEdit, invalidateNotesCacheForMetaRev } from './notes-cache.ts'
import { useNotesVaultsAndAssets } from './useNotesVaultsAndAssets.ts'
import { useNoteEditorSession, type NoteHistoryDrawerModel } from './useNoteEditorSession.ts'
import { useNotesFolderActions } from './useNotesFolderActions.ts'
import {
  useNoteTabLifecycle,
  type PendingDeleteAssetsState,
  type PendingDeleteTarget,
  type PendingTabCloseRequest,
} from './useNoteTabLifecycle.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDrawer?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

function createEmptySession(tabKey: string): NoteTabSession {
  const { vaultId, relPath } = parseNoteTabKey(tabKey)
  return {
    key: tabKey,
    mountId: tabKey,
    vaultId,
    path: relPath,
    note: undefined,
    loading: false,
    error: undefined,
    editing: false,
    draftContent: '',
    draftTitle: undefined,
    renamingTitle: false,
    titleError: undefined,
    saving: false,
    completing: false,
    saveConflict: false,
    saveError: undefined,
    lastSavedAt: undefined,
    reloadSeq: 0,
    initialEditFocus: null,
  }
}

function buildInitialTabState(vaultId: string, initialPath: string): TabStripState {
  const empty: TabStripState = { tabs: [], activeKey: '', mru: [] }
  if (initialPath === '') return empty
  const key = makeNoteTabKey(vaultId, initialPath)
  return openTab(empty, { key, label: getNoteBasenameTitle(initialPath), icon: 'file-text', title: initialPath }, { mode: 'pinned' })
}

export interface NotesLibraryModel {
  locale: HelmxLocale
  isSplit: boolean
  multiDocHosted: boolean
  hostTabActive: boolean
  vaults: ReadonlyArray<NotesVaultInfo>
  vaultLabels: Readonly<Record<string, string>>
  activeVaultId: string
  activeVaultNodeId: string
  activeVaultOffline: boolean
  folder: string
  tagFilter: string
  query: string
  selectedPath: string
  activeTabKey: string
  tabItems: ReadonlyArray<TabStripItem>
  keptAliveNotePaths: ReadonlyArray<string>
  sessionsByPath: Readonly<Record<string, NoteTabSession>>
  activeSession: NoteTabSession | undefined
  activeIsDirty: boolean
  hasAnyDirtyTab: boolean
  initialLoading: boolean
  refreshing: boolean
  indexError: string | undefined
  index: NotesIndexResult | undefined
  totalNoteCount: number
  scopedNoteCount: number
  scopedTags: NoteTagCount[]
  filteredNotes: NoteSummary[]
  searchSnippetsByPath: Readonly<Record<string, string>>
  globalSearchMatchCount: number
  filteredTree: NoteTreeNode[]
  allFolders: string[]
  expandedDirs: ReadonlySet<string>
  creating: boolean
  deleting: boolean
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  setDeleteOrphanAssetsChecked: (checked: boolean) => void
  pendingClose: PendingTabCloseRequest | null
  selectVault: (vaultId: string) => void
  addVault: (input: { nodeId?: string; path: string; label?: string; autoCommit?: boolean }) => Promise<NotesVaultInfo>
  renameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  setVaultAutoCommit: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  removeVault: (id: string) => Promise<void>
  setTagFilter: (tag: string) => void
  selectTagFromNote: (tag: string) => void
  setQuery: (query: string) => void
  resetFilters: () => void
  rescueSearchInAllNotes: () => void
  toggleDir: (dirPath: string) => void
  selectAllNotes: () => void
  showListView: () => void
  selectFolder: (dirPath: string) => void
  selectNote: (notePath: string) => void
  openNotePinned: (notePath: string) => void
  activateTabByKey: (key: string) => void
  pinTabByKey: (key: string) => void
  reorderTabByKey: (fromKey: string, toIndex: number) => void
  requestCloseTab: (key: string) => void
  requestCloseOtherTabs: (keepKey: string) => void
  requestCloseTabsToRight: (pivotKey: string) => void
  requestCloseAllTabs: () => void
  confirmPendingClose: () => void
  cancelPendingClose: () => void
  handleBeforeHostTabClose: () => Promise<boolean>
  refresh: () => void
  openAssistant: () => void
  openSourceConversation: (conversationId: number) => void
  openNoteTarget: (vaultId: string, relPath: string) => void
  askAiForNote: (tabKey: string) => void
  askAiForSelection: (tabKey: string, selectionText: string) => void
  searchNotesForLink: (query: string) => Promise<NoteLinkCompleterItem[]>
  rewriteSelectionForNote: (tabKey: string, request: NoteRewriteRequest) => Promise<string>
  historyDrawer: NoteHistoryDrawerModel
  createNote: (overrideFolder?: string) => Promise<void>
  startEdit: (tabKey: string, focusTarget?: 'title' | 'body') => void
  completeEdit: (tabKey: string) => Promise<void>
  setDraftContent: (tabKey: string, value: string) => void
  setDraftTitle: (tabKey: string, value: string) => void
  commitTitleRename: (
    tabKey: string,
    options?: { keepEditing?: boolean; nextFocus?: 'title' | 'body' | null },
  ) => Promise<string | null>
  saveEdit: (tabKey: string) => Promise<void>
  reloadNote: (tabKey: string) => void
  copyNoteContent: (tabKey: string, mode?: 'clean' | 'raw') => Promise<boolean>
  copyNotePath: (notePath: string) => Promise<void>
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
  createFolder: (folderPath: string) => Promise<CreateFolderResult>
  renameFolder: (oldFolderPath: string, newFolderPath: string) => Promise<RenameFolderResult>
  deleteFolder: (
    folderPath: string,
    options?: { recursive?: boolean; deleteOrphanAssets?: boolean },
  ) => Promise<DeleteFolderResult>
  moveOrRenameNoteByPath: (
    notePath: string,
    options: { title?: string; newFolder?: string },
  ) => Promise<NoteRenameResult>
  handleMarkdownLinkClick: (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>) => void
  getResolveImageForNote: (tabKey: string) => NonNullable<MarkdownViewProps['resolveImage']>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  uploadAssetForNote: (tabKey: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (tabKey: string, assetPath: string) => void
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps): NotesLibraryModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const { multiDocHosted, active: hostTabActive, pinTab: pinHostTab, closeTab: closeHostTab } = useScreenTabHost()
  const conversations = useConversations()
  const metaRev = readMetaRev(usePluginDoc(NOTES_CLIENT_META_DOC))

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({ ...(props.params ?? {}) }))
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams
  const isSplit = screenScope?.isSplit ?? props.isSplit ?? false

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn !== undefined) {
        setParamsFn(patch, options)
        return
      }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === '') delete next[k]
          else next[k] = v
        }
        return next
      })
    },
    [setParamsFn],
  )

  const [persistedVaultId, setPersistedVaultId, clearPersistedVaultId] = usePersistedState<string>(
    'active-vault',
    NOTES_DEFAULT_VAULT_ID,
    { tier: 'local', enabled: !isSplit, parse: parsePersistedVaultId },
  )

  const urlVaultParam = params['vault']
  const hasExplicitUrlVault = typeof urlVaultParam === 'string' && urlVaultParam.trim() !== ''
  const folder = normalizeFolderParam(params['folder'])
  const tagFilter = params['tag'] ?? ''
  const selectedPath = params['path'] ?? ''
  const activeVaultId = hasExplicitUrlVault
    ? normalizeClientVaultId(urlVaultParam)
    : selectedPath !== '' || folder !== ''
      ? NOTES_DEFAULT_VAULT_ID
      : persistedVaultId
  const activeVaultIdRef = useRef(activeVaultId)
  activeVaultIdRef.current = activeVaultId

  useEffect(() => {
    if (isSplit || !hasExplicitUrlVault) return
    if (activeVaultId === NOTES_DEFAULT_VAULT_ID) {
      if (persistedVaultId !== NOTES_DEFAULT_VAULT_ID) clearPersistedVaultId()
    } else if (persistedVaultId !== activeVaultId) {
      setPersistedVaultId(activeVaultId)
    }
  }, [isSplit, hasExplicitUrlVault, activeVaultId, persistedVaultId, setPersistedVaultId, clearPersistedVaultId])

  const mountedRef = useRef(true)
  const deferredIndexTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevMetaRevRef = useRef<number | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      if (!multiDocHosted) mountedRef.current = false
      if (deferredIndexTimerRef.current !== null) {
        clearTimeout(deferredIndexTimerRef.current)
        deferredIndexTimerRef.current = null
      }
    }
  }, [multiDocHosted])

  const autoSaveDelayMs = Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS)

  // Shared tab strip & per-note session primitives
  const [tabState, setTabState] = useState<TabStripState>(() => buildInitialTabState(activeVaultId, selectedPath))
  const tabStateByVaultRef = useRef<Map<string, TabStripState>>(new Map())
  const prevVaultIdRef = useRef(activeVaultId)
  const tabStateRef = useRef(tabState)
  tabStateRef.current = tabState

  const updateTabState = useCallback((updater: (prev: TabStripState) => TabStripState): void => {
    const next = updater(tabStateRef.current)
    if (next === tabStateRef.current) return
    tabStateRef.current = next
    if (mountedRef.current) setTabState(next)
  }, [])

  const hasOpenTabAcrossVaults = useCallback((tabKey: string): boolean => {
    if (tabStateRef.current.tabs.some((t) => t.key === tabKey)) return true
    for (const saved of tabStateByVaultRef.current.values()) {
      if (saved.tabs.some((t) => t.key === tabKey)) return true
    }
    return false
  }, [])

  const [sessionsByPath, setSessionsByPath] = useState<Record<string, NoteTabSession>>({})
  const sessionsRef = useRef(sessionsByPath)
  sessionsRef.current = sessionsByPath

  const patchSession = useCallback(
    (notePath: string, updater: (prev: NoteTabSession) => NoteTabSession): void => {
      const existing = sessionsRef.current[notePath] ?? createEmptySession(notePath)
      const updated = updater(existing)
      if (updated === existing && sessionsRef.current[notePath] !== undefined) return
      const next = { ...sessionsRef.current, [notePath]: updated }
      sessionsRef.current = next
      if (mountedRef.current) setSessionsByPath(next)
    },
    [],
  )

  const lastSyncedPathRef = useRef<string>(selectedPath)
  const syncUrlPath = useCallback(
    (nextPath: string, options?: { push?: boolean }): void => {
      lastSyncedPathRef.current = nextPath
      updateParams({ path: nextPath === '' ? undefined : nextPath }, options)
    },
    [updateParams],
  )
  const syncUrlPathRef = useRef(syncUrlPath)
  syncUrlPathRef.current = syncUrlPath

  const applyTabStateAndSyncUrl = useCallback(
    (next: TabStripState, options?: { push?: boolean }): void => {
      tabStateRef.current = next
      setTabState(next)
      const nextPath = next.activeKey === '' ? '' : parseNoteTabKey(next.activeKey).relPath
      if (nextPath !== lastSyncedPathRef.current) syncUrlPath(nextPath, options)
    },
    [syncUrlPath],
  )

  const flushEditingTabIfDirtyRef = useRef<(notePath: string, nextKey?: string) => void>(() => undefined)

  // Domain 1: Vaults, SWR Index, Assets & List View State
  const vaultDomain = useNotesVaultsAndAssets({
    ctx,
    locale,
    multiDocHosted,
    isSplit,
    mountedRef,
    metaRev,
    activeVaultId,
    activeVaultIdRef,
    folder,
    selectedPath,
    tagFilter,
    setPersistedVaultId,
    clearPersistedVaultId,
    updateParams,
    tabStateRef,
    tabStateByVaultRef,
    setTabState,
    sessionsRef,
    lastSyncedPathRef,
    syncUrlPathRef,
    applyTabStateAndSyncUrl,
    flushEditingTabIfDirtyRef,
  })

  // Domain 2: Editor Session, Autosave, History Drawer & AI Assistant
  const editorDomain = useNoteEditorSession({
    ctx,
    locale,
    multiDocHosted,
    isSplit,
    ...(pinHostTab !== undefined ? { pinHostTab } : {}),
    conversations,
    mountedRef,
    deferredIndexTimerRef,
    activeVaultIdRef,
    folder,
    allNotes: vaultDomain.allNotes,
    vaultsRef: vaultDomain.vaultsRef,
    tabStateRef,
    sessionsRef,
    sessionsByPath,
    setSessionsByPath,
    patchSession,
    updateTabState,
    applyTabStateAndSyncUrl,
    hasOpenTabAcrossVaults,
    autoSaveDelayMs,
    resolveNoteLabel: vaultDomain.resolveNoteLabel,
    expandDirAndAncestors: vaultDomain.expandDirAndAncestors,
    fetchIndex: vaultDomain.fetchIndex,
    fetchVaults: vaultDomain.fetchVaults,
    cleanupUnusedAssetsSilently: vaultDomain.cleanupUnusedAssetsSilently,
    stagedRemovedAssetsByPathRef: vaultDomain.stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef: vaultDomain.sessionUploadedAssetsByPathRef,
  })
  flushEditingTabIfDirtyRef.current = editorDomain.flushEditingTabIfDirty

  // Domain 3: Tab Navigation, Dirty-Close Guard & Deletion
  const tabDomain = useNoteTabLifecycle({
    ctx,
    locale,
    multiDocHosted,
    ...(pinHostTab !== undefined ? { pinHostTab } : {}),
    ...(closeHostTab !== undefined ? { closeHostTab } : {}),
    mountedRef,
    activeVaultIdRef,
    tabStateRef,
    sessionsRef,
    setSessionsByPath,
    updateTabState,
    applyTabStateAndSyncUrl,
    updateParams,
    resolveNoteLabel: vaultDomain.resolveNoteLabel,
    expandDirAndAncestors: vaultDomain.expandDirAndAncestors,
    fetchNote: editorDomain.fetchNote,
    fetchIndex: vaultDomain.fetchIndex,
    flushSave: editorDomain.flushSave,
    commitTitleRename: editorDomain.commitTitleRename,
    clearAutoSaveTimer: editorDomain.clearAutoSaveTimer,
    flushEditingTabIfDirty: editorDomain.flushEditingTabIfDirty,
    assetCache: vaultDomain.assetCache,
    collectOtherOpenDraftAssets: vaultDomain.collectOtherOpenDraftAssets,
    cleanupUnusedAssetsSilently: vaultDomain.cleanupUnusedAssetsSilently,
    downloadAsset: vaultDomain.downloadAsset,
    stagedRemovedAssetsByPathRef: vaultDomain.stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef: vaultDomain.sessionUploadedAssetsByPathRef,
  })

  const folderDomain = useNotesFolderActions({
    ctx,
    locale,
    multiDocHosted,
    ...(closeHostTab !== undefined ? { closeHostTab } : {}),
    mountedRef,
    activeVaultIdRef,
    folder,
    tabStateRef,
    sessionsRef,
    setSessionsByPath,
    patchSession,
    applyTabStateAndSyncUrl,
    updateParams,
    expandDirAndAncestors: vaultDomain.expandDirAndAncestors,
    fetchIndex: vaultDomain.fetchIndex,
    flushSave: editorDomain.flushSave,
    clearAutoSaveTimer: editorDomain.clearAutoSaveTimer,
    selfSavesInFlightRef: editorDomain.selfSavesInFlightRef,
    selfSaveAckTimestampsRef: editorDomain.selfSaveAckTimestampsRef,
    readReqSeqByPathRef: editorDomain.readReqSeqByPathRef,
    stagedRemovedAssetsByPathRef: vaultDomain.stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef: vaultDomain.sessionUploadedAssetsByPathRef,
    assetCache: vaultDomain.assetCache,
  })

  // --- Keep-alive, beforeunload & cross-domain sync effects ---
  const protectedKeepAliveKeys = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>()
    for (const tab of tabState.tabs) {
      if (tab.fixed === true) continue
      const session = sessionsByPath[tab.key]
      if (session !== undefined && (session.editing || isNoteSessionDirty(session))) set.add(tab.key)
    }
    return set
  }, [tabState.tabs, sessionsByPath])

  const keptAliveKeys = useMemo(
    () => computeKeptAliveKeys(tabState, { protectedKeys: protectedKeepAliveKeys, cleanMruLimit: 3 }),
    [tabState, protectedKeepAliveKeys],
  )
  const keptAliveKeysRef = useRef(keptAliveKeys)
  keptAliveKeysRef.current = keptAliveKeys

  const keptAliveNotePaths = useMemo(
    () => tabState.tabs.filter((t) => t.fixed !== true && keptAliveKeys.has(t.key)).map((t) => t.key),
    [tabState.tabs, keptAliveKeys],
  )

  useEffect(() => {
    const openKeys = new Set(tabState.tabs.map((t) => t.key))
    for (const saved of tabStateByVaultRef.current.values()) {
      for (const tab of saved.tabs) if (tab.fixed !== true) openKeys.add(tab.key)
    }
    for (const inFlightKey of editorDomain.saveInFlightByPathRef.current.keys()) openKeys.add(inFlightKey)
    for (const timerPath of [...editorDomain.autoSaveTimersRef.current.keys()]) {
      if (!openKeys.has(timerPath)) editorDomain.clearAutoSaveTimer(timerPath)
    }
    let changed = false
    const next: Record<string, NoteTabSession> = {}
    for (const [p, sess] of Object.entries(sessionsRef.current)) {
      if (openKeys.has(p)) next[p] = sess
      else {
        changed = true
        editorDomain.readReqSeqByPathRef.current.delete(p)
      }
    }
    if (changed) {
      sessionsRef.current = next
      setSessionsByPath(next)
    }
  }, [tabState.tabs, editorDomain.autoSaveTimersRef, editorDomain.clearAutoSaveTimer, editorDomain.readReqSeqByPathRef, editorDomain.saveInFlightByPathRef])

  const hasAnyDirtyTab = useMemo(
    () => tabState.tabs.some((t) => t.fixed !== true && isNoteSessionDirty(sessionsByPath[t.key])),
    [tabState.tabs, sessionsByPath],
  )

  useEffect(() => {
    if (!hasAnyDirtyTab || typeof window === 'undefined') return
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [hasAnyDirtyTab])

  const prevActiveNodeOnlineRef = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (vaultDomain.activeVaultNodeId === 'local') {
      prevActiveNodeOnlineRef.current = true
      return
    }
    const isOnlineNow = vaultDomain.activeVaultInfo?.online !== false
    const wasOnline = prevActiveNodeOnlineRef.current
    prevActiveNodeOnlineRef.current = isOnlineNow
    if (wasOnline === false && isOnlineNow) {
      vaultDomain.clearIndexOfflineState(activeVaultId)
      void vaultDomain.fetchVaults({ force: true })
      void vaultDomain.fetchIndex({ vaultId: activeVaultId, force: true })
    }
  }, [vaultDomain.activeVaultNodeId, vaultDomain.activeVaultInfo?.online, activeVaultId, vaultDomain.fetchVaults, vaultDomain.fetchIndex, vaultDomain.clearIndexOfflineState])

  useEffect(() => {
    if (!multiDocHosted || !hostTabActive) return
    return () => editorDomain.flushEditingTabIfDirty(tabStateRef.current.activeKey)
  }, [multiDocHosted, hostTabActive, editorDomain.flushEditingTabIfDirty])

  useEffect(() => {
    const selectedTabKey = selectedPath === '' ? '' : makeNoteTabKey(activeVaultId, selectedPath)
    const applyPendingInitialEditOrFetch = (tabKey: string): void => {
      const sess = sessionsRef.current[tabKey]
      if (sess !== undefined && (sess.note !== undefined || sess.loading || sess.error !== undefined)) return
      const pending = consumePendingInitialEdit(tabKey)
      if (pending.seedNote !== undefined) {
        const seeded = pending.seedNote
        const shouldEdit = pending.shouldEdit
        patchSession(tabKey, () => ({
          key: tabKey,
          mountId: tabKey,
          vaultId: parseNoteTabKey(tabKey).vaultId,
          path: seeded.path,
          note: seeded,
          loading: false,
          error: undefined,
          editing: shouldEdit,
          draftContent: seeded.content,
          draftTitle: shouldEdit ? seeded.title : undefined,
          renamingTitle: false,
          titleError: undefined,
          saving: false,
          completing: false,
          saveConflict: false,
          saveError: undefined,
          lastSavedAt: undefined,
          reloadSeq: 0,
          initialEditFocus: shouldEdit ? (pending.initialFocus ?? 'title') : null,
        }))
        if (shouldEdit) pinHostTab?.()
        return
      }
      if (pending.shouldEdit) editorDomain.pendingEditAfterFetchRef.current.add(tabKey)
      void editorDomain.fetchNote(tabKey)
    }

    if (selectedPath === lastSyncedPathRef.current) {
      if (selectedTabKey !== '') applyPendingInitialEditOrFetch(selectedTabKey)
      return
    }
    lastSyncedPathRef.current = selectedPath
    if (selectedTabKey === '') {
      updateTabState((prev) => (prev.activeKey === '' ? prev : { ...prev, activeKey: '' }))
      return
    }
    vaultDomain.expandDirAndAncestors(getParentFolder(selectedPath))
    updateTabState((prev) =>
      prev.tabs.some((t) => t.key === selectedTabKey)
        ? activateTab(prev, selectedTabKey)
        : openTab(
            prev,
            { key: selectedTabKey, label: vaultDomain.resolveNoteLabel(selectedTabKey), icon: 'file-text', title: selectedPath },
            { mode: 'pinned' },
          ),
    )
    applyPendingInitialEditOrFetch(selectedTabKey)
  }, [activeVaultId, selectedPath, editorDomain.fetchNote, editorDomain.pendingEditAfterFetchRef, patchSession, pinHostTab, vaultDomain.resolveNoteLabel, vaultDomain.expandDirAndAncestors, updateTabState])

  useEffect(() => {
    const activeKey = tabState.activeKey
    if (activeKey === '') return
    const sess = sessionsRef.current[activeKey]
    if (sess === undefined || (sess.note === undefined && !sess.loading && sess.error === undefined)) {
      void editorDomain.fetchNote(activeKey)
    }
  }, [tabState.activeKey, editorDomain.fetchNote])

  useEffect(() => {
    if (prevMetaRevRef.current === null) {
      prevMetaRevRef.current = metaRev
      invalidateNotesCacheForMetaRev(metaRev)
      return
    }
    if (metaRev === prevMetaRevRef.current) return
    prevMetaRevRef.current = metaRev
    invalidateNotesCacheForMetaRev(metaRev)

    const now = Date.now()
    editorDomain.selfSaveAckTimestampsRef.current = editorDomain.selfSaveAckTimestampsRef.current.filter(
      (ts) => now - ts < 2000,
    )
    const anyEditing = Object.values(sessionsRef.current).some((s) => s.editing)
    if (
      anyEditing &&
      (editorDomain.selfSavesInFlightRef.current > 0 || editorDomain.selfSaveAckTimestampsRef.current.length > 0)
    ) {
      if (editorDomain.selfSavesInFlightRef.current === 0) editorDomain.selfSaveAckTimestampsRef.current.shift()
      if (deferredIndexTimerRef.current !== null) clearTimeout(deferredIndexTimerRef.current)
      deferredIndexTimerRef.current = setTimeout(() => {
        deferredIndexTimerRef.current = null
        if (mountedRef.current) void vaultDomain.fetchIndex({ silent: true })
      }, 2000)
      return
    }

    void vaultDomain.fetchVaults()
    void vaultDomain.fetchIndex({ silent: true })
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === '') continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void editorDomain.fetchNote(notePath, { silent: true })
      }
    }
  }, [metaRev, vaultDomain.fetchVaults, vaultDomain.fetchIndex, editorDomain.fetchNote, editorDomain.selfSaveAckTimestampsRef, editorDomain.selfSavesInFlightRef])

  useEffect(() => {
    if (vaultDomain.index === undefined) return
    const valid = new Set(collectAllDirPaths(vaultDomain.index.tree))
    const current = vaultDomain.persistedExpandedDirsRef.current
    const next = current.filter((dir) => valid.has(dir))
    if (next.length !== current.length) vaultDomain.writeExpandedDirs(next)
  }, [vaultDomain.index, vaultDomain.persistedExpandedDirsRef, vaultDomain.writeExpandedDirs])

  useEffect(() => {
    const prevVaultId = prevVaultIdRef.current
    if (activeVaultId === prevVaultId) return
    prevVaultIdRef.current = activeVaultId
    editorDomain.flushEditingTabIfDirty(tabStateRef.current.activeKey)
    tabStateByVaultRef.current.set(prevVaultId, tabStateRef.current)

    const restored = tabStateByVaultRef.current.get(activeVaultId)
    const targetTabKey = selectedPath !== '' ? makeNoteTabKey(activeVaultId, selectedPath) : ''
    let nextTabState = restored ?? buildInitialTabState(activeVaultId, selectedPath)
    if (targetTabKey !== '') {
      nextTabState = nextTabState.tabs.some((t) => t.key === targetTabKey)
        ? activateTab(nextTabState, targetTabKey)
        : openTab(
            nextTabState,
            { key: targetTabKey, label: vaultDomain.resolveNoteLabel(targetTabKey), icon: 'file-text', title: selectedPath },
            { mode: 'pinned' },
          )
    } else if (restored !== undefined) {
      nextTabState = { ...nextTabState, activeKey: '' }
    }
    lastSyncedPathRef.current = nextTabState.activeKey === '' ? '' : parseNoteTabKey(nextTabState.activeKey).relPath
    tabStateRef.current = nextTabState
    setTabState(nextTabState)
  }, [activeVaultId, editorDomain.flushEditingTabIfDirty, vaultDomain.resolveNoteLabel, selectedPath])

  const createParam = params['create']
  useEffect(() => {
    if (createParam !== '1' || editorDomain.creatingRef.current) return
    updateParams({ create: undefined })
    void editorDomain.createNote()
  }, [createParam, updateParams, editorDomain.createNote, editorDomain.creatingRef])

  const copyNoteContent = useCallback(
    async (tabKey: string, mode: 'clean' | 'raw' = 'clean'): Promise<boolean> => {
      const sess = sessionsRef.current[tabKey]
      const raw = sess?.editing ? sess.draftContent : sess?.note?.content
      if (raw === undefined) return false
      const effectiveTitle =
        (sess?.editing ? sess.draftTitle?.trim() : undefined) ||
        sess?.note?.title ||
        getNoteBasenameTitle(parseNoteTabKey(tabKey).relPath)
      const payload = mode === 'raw' ? raw : buildCopyableNoteMarkdown(raw, effectiveTitle)
      const ok = await copyToClipboard(payload)
      const notice = ok
        ? mode === 'raw'
          ? NOTES_COPY.rawMarkdownCopied
          : NOTES_COPY.contentCopied
        : NOTES_COPY.copyContentFailed
      ctx.notify(resolveLocalizedText(notice, locale), ok ? 'info' : 'error')
      return ok
    },
    [ctx, locale],
  )

  const copyNotePath = useCallback(
    async (notePath: string): Promise<void> => {
      const ok = await copyToClipboard(notePath)
      ctx.notify(resolveLocalizedText(ok ? NOTES_COPY.pathCopied : NOTES_COPY.copyPathFailed, locale), ok ? 'info' : 'error')
    },
    [ctx, locale],
  )

  const refresh = useCallback((): void => {
    void vaultDomain.fetchVaults({ force: true })
    void vaultDomain.fetchIndex({ force: true })
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === '') continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void editorDomain.fetchNote(notePath, { silent: notePath !== tabStateRef.current.activeKey })
      }
    }
  }, [vaultDomain.fetchVaults, vaultDomain.fetchIndex, editorDomain.fetchNote])

  // --- Derived list view + debounced FTS5 full-text search supplement ---
  const trimmedQuery = vaultDomain.query.trim()
  const activeSearchKey = trimmedQuery !== '' ? `${activeVaultId}\0${tagFilter.trim()}\0${trimmedQuery}` : ''
  const [remoteSearchState, setRemoteSearchState] = useState<{ key: string; hits: NoteSearchHit[] } | null>(null)
  const searchReqSeqRef = useRef(0)

  useEffect(() => {
    if (trimmedQuery === '' || vaultDomain.index === undefined || vaultDomain.activeVaultOffline) {
      searchReqSeqRef.current += 1
      setRemoteSearchState(null)
      return
    }
    const reqSeq = searchReqSeqRef.current + 1
    searchReqSeqRef.current = reqSeq
    const key = activeSearchKey
    const activeTag = tagFilter.trim()
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = (await ctx.callAction('search', {
            ...vaultActionParam(activeVaultId),
            query: trimmedQuery,
            ...(activeTag !== '' ? { tag: activeTag } : {}),
            limit: 100,
          })) as NotesSearchResult | undefined
          if (searchReqSeqRef.current !== reqSeq) return
          const hits = Array.isArray(res?.hits) ? res.hits : []
          setRemoteSearchState({ key, hits })
        } catch {
          if (searchReqSeqRef.current !== reqSeq) return
          setRemoteSearchState({ key, hits: [] })
        }
      })()
    }, 180)
    return () => {
      clearTimeout(timer)
    }
  }, [ctx, activeVaultId, activeSearchKey, trimmedQuery, tagFilter, vaultDomain.index, vaultDomain.activeVaultOffline])

  const remoteHits = useMemo(
    () => (remoteSearchState !== null && remoteSearchState.key === activeSearchKey ? remoteSearchState.hits : []),
    [remoteSearchState, activeSearchKey],
  )

  const remoteHitPathSet = useMemo(() => new Set(remoteHits.map((h) => h.path)), [remoteHits])

  const scopedNotes = useMemo(() => filterNotesByFolder(vaultDomain.allNotes, folder), [vaultDomain.allNotes, folder])
  const scopedTags = useMemo(() => computeScopedTagCounts(scopedNotes), [scopedNotes])

  const localFilteredNotes = useMemo(
    () => filterScopedNotes(vaultDomain.allNotes, { folder, tag: tagFilter, query: vaultDomain.query }),
    [vaultDomain.allNotes, folder, tagFilter, vaultDomain.query],
  )

  const filteredNotes = useMemo(() => {
    if (trimmedQuery === '' || remoteHits.length === 0) return localFilteredNotes
    const seen = new Set(localFilteredNotes.map((n) => n.path))
    const activeTag = tagFilter.trim()
    const merged: NoteSummary[] = [...localFilteredNotes]
    for (const hit of remoteHits) {
      if (seen.has(hit.path)) continue
      const existing = vaultDomain.summaryByPath.get(hit.path)
      const summary: NoteSummary =
        existing ?? {
          path: hit.path,
          title: hit.title,
          excerpt: hit.excerpt,
          tags: hit.tags,
          modifiedAt: hit.modifiedAt,
          size: 0,
          folder: getParentFolder(hit.path),
        }
      if (!isNoteInFolder(summary, folder)) continue
      if (activeTag !== '' && !summary.tags.includes(activeTag)) continue
      seen.add(summary.path)
      merged.push(summary)
    }
    return merged
  }, [localFilteredNotes, remoteHits, trimmedQuery, folder, tagFilter, vaultDomain.summaryByPath])

  const searchSnippetsByPath = useMemo<Readonly<Record<string, string>>>(() => {
    if (trimmedQuery === '' || remoteHits.length === 0) return {}
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean)
    const map: Record<string, string> = {}
    for (const hit of remoteHits) {
      const snippet = hit.snippet?.trim() ?? ''
      if (snippet === '') continue
      const summary = vaultDomain.summaryByPath.get(hit.path)
      const cardText = (summary?.preview !== undefined && summary.preview !== '' ? summary.preview : summary?.excerpt ?? '').toLowerCase()
      const alreadyVisible = tokens.length > 0 && tokens.every((tok) => cardText.includes(tok))
      if (!alreadyVisible) {
        map[hit.path] = snippet
      }
    }
    return map
  }, [trimmedQuery, remoteHits, vaultDomain.summaryByPath])

  const globalMatchesKeepingTag = useMemo(() => {
    if (folder === '' || trimmedQuery === '' || filteredNotes.length > 0) return 0
    const activeTag = tagFilter.trim()
    const matchedPaths = new Set<string>()
    for (const item of vaultDomain.allNotes) {
      if ((activeTag === '' || item.tags.includes(activeTag)) && matchesSearchQuery(item, vaultDomain.query)) {
        matchedPaths.add(item.path)
      }
    }
    for (const hit of remoteHits) {
      if (activeTag === '' || hit.tags.includes(activeTag)) matchedPaths.add(hit.path)
    }
    return matchedPaths.size
  }, [vaultDomain.allNotes, folder, tagFilter, vaultDomain.query, trimmedQuery, filteredNotes.length, remoteHits])

  const globalSearchMatchCount = useMemo(() => {
    if (folder === '' || trimmedQuery === '' || filteredNotes.length > 0) return 0
    if (globalMatchesKeepingTag > 0) return globalMatchesKeepingTag
    if (tagFilter.trim() === '') return 0
    const matchedPaths = new Set<string>()
    for (const item of vaultDomain.allNotes) {
      if (matchesSearchQuery(item, vaultDomain.query)) matchedPaths.add(item.path)
    }
    for (const hit of remoteHits) matchedPaths.add(hit.path)
    return matchedPaths.size
  }, [vaultDomain.allNotes, folder, tagFilter, vaultDomain.query, trimmedQuery, filteredNotes.length, globalMatchesKeepingTag, remoteHits])

  const filteredTree = useMemo(
    () =>
      filterNoteTree(
        vaultDomain.index?.tree ?? [],
        vaultDomain.query,
        vaultDomain.summaryByPath,
        remoteHitPathSet.size > 0 ? remoteHitPathSet : undefined,
      ),
    [vaultDomain.index, vaultDomain.query, vaultDomain.summaryByPath, remoteHitPathSet],
  )

  const allFolders = useMemo(
    () => collectAllDirPaths(vaultDomain.index?.tree ?? []),
    [vaultDomain.index],
  )

  const effectiveExpandedDirs = useMemo<ReadonlySet<string>>(
    () => (vaultDomain.query.trim() !== '' ? new Set(collectAllDirPaths(vaultDomain.index?.tree ?? [])) : vaultDomain.expandedDirs),
    [vaultDomain.expandedDirs, vaultDomain.index, vaultDomain.query],
  )

  const rescueSearchInAllNotes = useCallback((): void => {
    editorDomain.flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
    if (tabStateRef.current.activeKey !== '') {
      const nextTabs: TabStripState = { ...tabStateRef.current, activeKey: '' }
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
    }
    lastSyncedPathRef.current = ''
    updateParams(
      tagFilter !== '' && globalMatchesKeepingTag === 0
        ? { folder: undefined, tag: undefined, path: undefined }
        : { folder: undefined, path: undefined },
    )
  }, [editorDomain.flushEditingTabIfDirty, globalMatchesKeepingTag, tagFilter, updateParams])

  const activeTabKey = tabState.activeKey
  const activeSession = activeTabKey !== '' ? sessionsByPath[activeTabKey] : undefined

  return {
    locale,
    isSplit,
    multiDocHosted,
    hostTabActive,
    vaults: vaultDomain.vaults,
    vaultLabels: vaultDomain.vaultLabels,
    activeVaultId,
    activeVaultNodeId: vaultDomain.activeVaultNodeId,
    activeVaultOffline: vaultDomain.activeVaultOffline,
    folder,
    tagFilter,
    query: vaultDomain.query,
    selectedPath: activeTabKey === '' ? '' : parseNoteTabKey(activeTabKey).relPath,
    activeTabKey,
    tabItems: tabState.tabs,
    keptAliveNotePaths,
    sessionsByPath,
    activeSession,
    activeIsDirty: isNoteSessionDirty(activeSession),
    hasAnyDirtyTab,
    initialLoading: vaultDomain.initialLoading,
    refreshing: vaultDomain.refreshing,
    indexError: vaultDomain.indexError,
    index: vaultDomain.index,
    totalNoteCount: vaultDomain.allNotes.length,
    scopedNoteCount: scopedNotes.length,
    scopedTags,
    filteredNotes,
    searchSnippetsByPath,
    globalSearchMatchCount,
    filteredTree,
    allFolders,
    expandedDirs: effectiveExpandedDirs,
    creating: editorDomain.creating,
    deleting: tabDomain.deleting,
    pendingDelete: tabDomain.pendingDelete,
    pendingDeleteAssets: tabDomain.pendingDeleteAssets,
    deleteOrphanAssetsChecked: tabDomain.deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked: tabDomain.setDeleteOrphanAssetsChecked,
    pendingClose: tabDomain.pendingClose,
    selectVault: vaultDomain.selectVault,
    addVault: vaultDomain.addVault,
    renameVault: vaultDomain.renameVault,
    setVaultAutoCommit: vaultDomain.setVaultAutoCommit,
    removeVault: vaultDomain.removeVault,
    setTagFilter: vaultDomain.setTagFilter,
    selectTagFromNote: vaultDomain.selectTagFromNote,
    setQuery: vaultDomain.setQuery,
    resetFilters: vaultDomain.resetFilters,
    rescueSearchInAllNotes,
    toggleDir: vaultDomain.toggleDir,
    selectAllNotes: vaultDomain.selectAllNotes,
    showListView: vaultDomain.showListView,
    selectFolder: vaultDomain.selectFolder,
    selectNote: tabDomain.selectNote,
    openNotePinned: tabDomain.openNotePinned,
    activateTabByKey: tabDomain.activateTabByKey,
    pinTabByKey: tabDomain.pinTabByKey,
    reorderTabByKey: tabDomain.reorderTabByKey,
    requestCloseTab: tabDomain.requestCloseTab,
    requestCloseOtherTabs: tabDomain.requestCloseOtherTabs,
    requestCloseTabsToRight: tabDomain.requestCloseTabsToRight,
    requestCloseAllTabs: tabDomain.requestCloseAllTabs,
    confirmPendingClose: tabDomain.confirmPendingClose,
    cancelPendingClose: tabDomain.cancelPendingClose,
    handleBeforeHostTabClose: tabDomain.handleBeforeHostTabClose,
    refresh,
    openAssistant: editorDomain.openAssistant,
    openSourceConversation: editorDomain.openSourceConversation,
    openNoteTarget: tabDomain.openNoteTarget,
    askAiForNote: editorDomain.askAiForNote,
    askAiForSelection: editorDomain.askAiForSelection,
    searchNotesForLink: editorDomain.searchNotesForLink,
    rewriteSelectionForNote: editorDomain.rewriteSelectionForNote,
    historyDrawer: editorDomain.historyDrawer,
    createNote: editorDomain.createNote,
    startEdit: editorDomain.startEdit,
    completeEdit: editorDomain.completeEdit,
    setDraftContent: editorDomain.setDraftContent,
    setDraftTitle: editorDomain.setDraftTitle,
    commitTitleRename: editorDomain.commitTitleRename,
    saveEdit: editorDomain.saveEdit,
    reloadNote: editorDomain.reloadNote,
    copyNoteContent,
    copyNotePath,
    requestDelete: tabDomain.requestDelete,
    confirmDelete: tabDomain.confirmDelete,
    createFolder: folderDomain.createFolder,
    renameFolder: folderDomain.renameFolder,
    deleteFolder: folderDomain.deleteFolder,
    moveOrRenameNoteByPath: folderDomain.moveOrRenameNoteByPath,
    handleMarkdownLinkClick: tabDomain.handleMarkdownLinkClick,
    getResolveImageForNote: vaultDomain.getResolveImageForNote,
    downloadAsset: vaultDomain.downloadAsset,
    uploadAssetForNote: vaultDomain.uploadAssetForNote,
    stageRemoveAssetForNote: vaultDomain.stageRemoveAssetForNote,
  }
}
