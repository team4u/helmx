/**
 * Stateful view-model hook for `NotesLibraryScreen` (`builtin:notes`): the composition
 * root of the notes library. It owns the shared primitives every sub-hook builds on
 * (active vault, tab strip state + `tabStateRef`, per-note session map + `patchSession`,
 * URL `path` sync, Milkdown editor cleanup registry) and the per-note editing lifecycle
 * (create / start edit / complete edit / draft autosave wiring / reload), then composes
 * the self-contained sub-hooks:
 * - `useVaultAssets` (blob cache, upload/download, orphan asset reclaim ledgers),
 * - `useNoteSessionSave` (serialized `flushSave`, debounce timers, self-save ack window),
 * - `useNotesIndex` (`fetchIndex` + tab reconciliation after index load),
 * - `useVaults` (vault list, labels, add / rename / remove),
 * - `useNoteListViewState` (persisted expanded dirs + search query, folder / tag navigation),
 * - `useNoteTabNavigation` (open / activate / pin tabs, in-note link resolution),
 * - `useNoteTabClose` (dirty-close confirmation), `useNoteDelete` (delete + orphan assets),
 * - `useNoteAssistant` (AI entry points), `useNoteHistory` (git history drawer).
 * Cross-cluster orchestration effects (manual refresh, silent `meta.rev` refresh, node
 * reconnect resume, per-vault tab strip swap) stay here because they need outputs of
 * several sub-hooks. Bounded `<Activity>` keep-alive and the `beforeunload` guard also
 * live here since they bridge tab state and sessions.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  activateTab,
  computeKeptAliveKeys,
  copyToClipboard,
  openTab,
  pinTab,
  resolveLocalizedText,
  updateTabMeta,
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
  buildClientNoteDeepLinkTarget,
  buildClientNotesListTarget,
  collectAllDirPaths,
  computeScopedTagCounts,
  filterNoteTree,
  filterNotesByFolder,
  filterScopedNotes,
  getNoteBasenameTitle,
  getParentFolder,
  makeNoteTabKey,
  matchesSearchQuery,
  normalizeClientVaultId,
  normalizeFolderParam,
  parseNoteTabKey,
  parsePersistedPinnedNoteTabs,
  parsePersistedSessionNoteTabs,
  parsePersistedVaultId,
  readMetaRev,
  sanitizePinnedNoteTabs,
  sanitizeSessionNoteTabs,
  sessionNoteTabsEqual,
  stringArraysEqual,
  vaultActionParam,
  vaultTabsScopeKey,
  type NoteReadResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type NotesIndexResult,
  type NotesVaultInfo,
  type PersistedNotesSessionTabs,
} from './models.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import type { NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import { extractAllNoteAssetPaths, type UploadedVaultAsset } from './asset-cache.ts'
import { splitNoteSegments } from './note-segments.ts'
import { isNoteSessionDirty, type NoteTabSession } from './note-session.ts'
import { NOTES_COPY, notesActionFailed, notesSavedNotice } from './copy.ts'
import { consumeAssetPathsFromSessionMap, useVaultAssets } from './useVaultAssets.ts'
import { useNoteSessionSave } from './useNoteSessionSave.ts'
import { useNotesIndex } from './useNotesIndex.ts'
import { useVaults } from './useVaults.ts'
import { useNoteListViewState } from './useNoteListViewState.ts'
import { useNoteTabNavigation } from './useNoteTabNavigation.ts'
import { useNoteTabClose, type PendingTabCloseRequest } from './useNoteTabClose.ts'
import {
  useNoteDelete,
  type PendingDeleteAssetsState,
  type PendingDeleteTarget,
} from './useNoteDelete.ts'
import { useNoteAssistant } from './useNoteAssistant.ts'
import { useNoteHistory, type NoteHistoryDrawerModel } from './useNoteHistory.ts'
import {
  consumePendingInitialEdit,
  invalidateNotesCacheForMetaRev,
  invalidateNotesVaultIndex,
  markPendingInitialEdit,
} from './notes-cache.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDrawer?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

const EMPTY_STRING_ARRAY: string[] = []

function createEmptySession(tabKey: string): NoteTabSession {
  const { vaultId, relPath } = parseNoteTabKey(tabKey)
  return {
    key: tabKey,
    vaultId,
    path: relPath,
    note: undefined,
    loading: false,
    error: undefined,
    editing: false,
    draftContent: '',
    saving: false,
    completing: false,
    saveConflict: false,
    saveError: undefined,
    lastSavedAt: undefined,
    reloadSeq: 0,
    initialEditFocus: null,
  }
}

function buildInitialTabState(
  vaultId: string,
  initialPath: string,
  hasExplicitListScope: boolean,
  isSplit: boolean,
  multiDocHosted: boolean,
  persistedSessionTabs: PersistedNotesSessionTabs | null,
  persistedPinnedTabs: readonly string[],
): TabStripState {
  let state: TabStripState = {
    tabs: [],
    activeKey: '',
    mru: [],
  }

  if (!isSplit && !multiDocHosted) {
    if (persistedSessionTabs !== null && persistedSessionTabs.tabs.length > 0) {
      for (const entry of persistedSessionTabs.tabs) {
        const { vaultId: entryVaultId, relPath } = parseNoteTabKey(entry.key)
        if (entryVaultId !== vaultId) continue
        state = openTab(
          state,
          {
            key: entry.key,
            label: getNoteBasenameTitle(relPath),
            icon: 'file-text',
            title: relPath,
          },
          { mode: entry.preview === true ? 'preview' : 'pinned', insertAfterActive: false },
        )
      }
      if (
        !hasExplicitListScope &&
        persistedSessionTabs.activeKey !== '' &&
        state.tabs.some((t) => t.key === persistedSessionTabs.activeKey)
      ) {
        state = activateTab(state, persistedSessionTabs.activeKey)
      } else {
        state = { ...state, activeKey: '' }
      }
    } else if (persistedPinnedTabs.length > 0) {
      for (const tabKey of persistedPinnedTabs) {
        const { vaultId: entryVaultId, relPath } = parseNoteTabKey(tabKey)
        if (entryVaultId !== vaultId) continue
        state = openTab(
          state,
          {
            key: tabKey,
            label: getNoteBasenameTitle(relPath),
            icon: 'file-text',
            title: relPath,
          },
          { mode: 'pinned', insertAfterActive: false },
        )
      }
      state = { ...state, activeKey: '' }
    }
  }

  if (initialPath !== '') {
    const initialTabKey = makeNoteTabKey(vaultId, initialPath)
    if (state.tabs.some((t) => t.key === initialTabKey)) {
      state = activateTab(state, initialTabKey)
    } else {
      state = openTab(
        state,
        {
          key: initialTabKey,
          label: getNoteBasenameTitle(initialPath),
          icon: 'file-text',
          title: initialPath,
        },
        { mode: 'pinned' },
      )
    }
  }

  return state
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
  globalSearchMatchCount: number
  filteredTree: NoteTreeNode[]
  expandedDirs: ReadonlySet<string>
  creating: boolean
  deleting: boolean
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  setDeleteOrphanAssetsChecked: (checked: boolean) => void
  pendingClose: PendingTabCloseRequest | null
  selectVault: (vaultId: string) => void
  addVault: (input: { nodeId?: string; path: string; label?: string }) => Promise<NotesVaultInfo>
  renameVault: (id: string, label: string) => Promise<NotesVaultInfo>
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
  copySelectionQuote: (tabKey: string, selectionText: string) => Promise<void>
  searchNotesForLink: (query: string) => Promise<NoteLinkCompleterItem[]>
  rewriteSelectionForNote: (tabKey: string, request: NoteRewriteRequest) => Promise<string>
  historyDrawer: NoteHistoryDrawerModel
  createNote: (overrideFolder?: string) => Promise<void>
  startEdit: (tabKey: string, focusTarget?: 'title' | 'body') => void
  completeEdit: (tabKey: string) => Promise<void>
  setDraftContent: (tabKey: string, value: string) => void
  saveEdit: (tabKey: string) => Promise<void>
  reloadNote: (tabKey: string) => void
  copyNotePath: (notePath: string) => Promise<void>
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
  handleMarkdownLinkClick: (
    tabKey: string,
    href: string,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void
  getResolveImageForNote: (tabKey: string) => NonNullable<MarkdownViewProps['resolveImage']>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  uploadAssetForNote: (tabKey: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (tabKey: string, assetPath: string) => void
  getRegisterEditorCleanup: (tabKey: string) => (cleanup: (() => void) | null) => void
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps): NotesLibraryModel {
  // --- Context, screen params and active vault ---
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const {
    multiDocHosted,
    active: hostTabActive,
    pinTab: pinHostTab,
    closeTab: closeHostTab,
  } = useScreenTabHost()
  const conversations = useConversations()
  const rawMetaDoc = usePluginDoc(NOTES_CLIENT_META_DOC)
  const metaRev = readMetaRev(rawMetaDoc)

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({
    ...(props.params ?? {}),
  }))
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
    {
      tier: 'local',
      enabled: !isSplit,
      parse: parsePersistedVaultId,
    },
  )

  const urlVaultParam = params['vault']
  const hasExplicitUrlVault = typeof urlVaultParam === 'string' && urlVaultParam.trim() !== ''
  const folder = normalizeFolderParam(params['folder'])
  const tagFilter = params['tag'] ?? ''
  const selectedPath = params['path'] ?? ''
  const hasDeepLinkWithoutVault =
    !hasExplicitUrlVault && (selectedPath !== '' || folder !== '')
  const activeVaultId = hasExplicitUrlVault
    ? normalizeClientVaultId(urlVaultParam)
    : hasDeepLinkWithoutVault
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
  }, [
    isSplit,
    hasExplicitUrlVault,
    activeVaultId,
    persistedVaultId,
    setPersistedVaultId,
    clearPersistedVaultId,
  ])

  // --- Lifecycle refs ---
  const mountedRef = useRef(true)
  const deferredIndexTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevMetaRevRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      // Under `multiDocHosted`, React `<Activity mode="hidden">` runs effect cleanups
      // while keeping the tab mounted and guarded by `onBeforeTabClose`; keep
      // `mountedRef.current = true` so hidden dirty-close flushes & ConfirmDialog updates
      // still run (React 19 safely ignores setState on truly unmounted trees).
      if (!multiDocHosted) {
        mountedRef.current = false
      }
      if (deferredIndexTimerRef.current !== null) {
        clearTimeout(deferredIndexTimerRef.current)
        deferredIndexTimerRef.current = null
      }
    }
  }, [multiDocHosted])

  const autoSaveDelayMs = Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS)

  // --- Tab strip state primitive ---
  const vaultScopeKey = vaultTabsScopeKey(activeVaultId)
  const hasExplicitListScope = folder !== '' || tagFilter !== ''

  const [persistedSessionTabs, setPersistedSessionTabs, clearPersistedSessionTabs] =
    usePersistedState<PersistedNotesSessionTabs | null>('open-tabs', null, {
      tier: 'session',
      scopeKey: vaultScopeKey,
      enabled: !isSplit && !multiDocHosted,
      parse: parsePersistedSessionNoteTabs,
    })
  const persistedSessionTabsRef = useRef(persistedSessionTabs)
  persistedSessionTabsRef.current = persistedSessionTabs

  const [persistedPinnedTabs, setPersistedPinnedTabs, clearPersistedPinnedTabs] =
    usePersistedState<string[]>('pinned-tabs', EMPTY_STRING_ARRAY, {
      tier: 'local',
      scopeKey: vaultScopeKey,
      enabled: !isSplit && !multiDocHosted,
      parse: parsePersistedPinnedNoteTabs,
    })
  const persistedPinnedTabsRef = useRef(persistedPinnedTabs)
  persistedPinnedTabsRef.current = persistedPinnedTabs

  const [tabState, setTabState] = useState<TabStripState>(() =>
    buildInitialTabState(
      activeVaultId,
      selectedPath,
      hasExplicitListScope,
      isSplit,
      multiDocHosted,
      persistedSessionTabs,
      persistedPinnedTabs,
    ),
  )
  const tabStateByVaultRef = useRef<Map<string, TabStripState>>(new Map())
  const prevVaultIdRef = useRef(activeVaultId)
  const tabStateVaultRef = useRef(activeVaultId)
  const tabStateRef = useRef(tabState)
  tabStateRef.current = tabState

  const updateTabState = useCallback(
    (updater: (prev: TabStripState) => TabStripState): void => {
      const next = updater(tabStateRef.current)
      if (next === tabStateRef.current) return
      tabStateRef.current = next
      if (mountedRef.current) {
        setTabState(next)
      }
    },
    [],
  )

  const hasOpenTabAcrossVaults = useCallback((tabKey: string): boolean => {
    if (tabStateRef.current.tabs.some((t) => t.key === tabKey)) return true
    for (const saved of tabStateByVaultRef.current.values()) {
      if (saved.tabs.some((t) => t.key === tabKey)) return true
    }
    return false
  }, [])

  // --- Per-note session map primitive ---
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
      if (mountedRef.current) {
        setSessionsByPath(next)
      }
    },
    [],
  )

  // --- URL `path` sync primitive ---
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
      if (nextPath !== lastSyncedPathRef.current) {
        syncUrlPath(nextPath, options)
      }
    },
    [syncUrlPath],
  )

  // --- Milkdown editor cleanup registry ---
  // Per-note cleanup registry so `<Activity mode="hidden">` preserves live Milkdown Undo/Redo
  // history while tab close / edit exit / eviction / unmount always destroy cleanly.
  const editorCleanupsRef = useRef<Map<string, () => void>>(new Map())

  const destroyEditorForPath = useCallback((notePath: string): void => {
    const fn = editorCleanupsRef.current.get(notePath)
    if (fn !== undefined) {
      editorCleanupsRef.current.delete(notePath)
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
  }, [])

  const destroyAllEditors = useCallback((): void => {
    const cleanups = [...editorCleanupsRef.current.values()]
    editorCleanupsRef.current.clear()
    for (const fn of cleanups) {
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
  }, [])

  useEffect(() => {
    if (multiDocHosted) return
    return () => {
      destroyAllEditors()
    }
  }, [multiDocHosted, destroyAllEditors])

  const registerCleanupFnCacheRef = useRef<
    Map<string, (cleanup: (() => void) | null) => void>
  >(new Map())

  const getRegisterEditorCleanup = useCallback(
    (notePath: string): ((cleanup: (() => void) | null) => void) => {
      let cached = registerCleanupFnCacheRef.current.get(notePath)
      if (cached === undefined) {
        cached = (cleanup: (() => void) | null) => {
          if (cleanup === null) {
            editorCleanupsRef.current.delete(notePath)
          } else {
            editorCleanupsRef.current.set(notePath, cleanup)
          }
        }
        registerCleanupFnCacheRef.current.set(notePath, cached)
      }
      return cached
    },
    [],
  )

  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const completingPathsRef = useRef<Set<string>>(new Set())
  const readReqSeqByPathRef = useRef<Map<string, number>>(new Map())
  const pendingEditAfterFetchRef = useRef<Set<string>>(new Set())

  // --- Assets ---
  const {
    assetCache,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    collectOtherOpenDraftAssets,
    cleanupUnusedAssetsSilently,
    downloadAsset,
    uploadAssetForNote,
    stageRemoveAssetForNote,
    getResolveImageForNote,
  } = useVaultAssets({ ctx, locale, tabStateRef, sessionsRef, activeVaultIdRef })

  // --- Autosave machinery ---
  const {
    autoSaveTimersRef,
    saveInFlightByPathRef,
    selfSavesInFlightRef,
    selfSaveAckTimestampsRef,
    clearAutoSaveTimer,
    flushSave,
    scheduleAutoSave,
    flushEditingTabIfDirty,
  } = useNoteSessionSave({
    ctx,
    locale,
    mountedRef,
    sessionsRef,
    patchSession,
    updateTabState,
    hasOpenTabAcrossVaults,
    autoSaveDelayMs,
  })

  const fetchNote = useCallback(
    async (
      tabKey: string,
      opts: { silent?: boolean; forceResetDraft?: boolean } = {},
    ): Promise<void> => {
      if (tabKey === '') return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (readReqSeqByPathRef.current.get(tabKey) ?? 0) + 1
      readReqSeqByPathRef.current.set(tabKey, reqId)

      patchSession(tabKey, (existing) => ({
        ...existing,
        loading: opts.silent === true ? existing.loading : true,
        error: undefined,
      }))

      try {
        const res = (await ctx.callAction('read', {
          ...vaultActionParam(vaultId),
          path: relPath,
        })) as NoteReadResult
        if (readReqSeqByPathRef.current.get(tabKey) !== reqId) return
        if (!hasOpenTabAcrossVaults(tabKey)) return

        const enterInitialEdit = pendingEditAfterFetchRef.current.delete(tabKey)
        patchSession(tabKey, (existing) => {
          // Never overwrite an active editor unless user explicitly requested reload from disk.
          if (existing.editing && opts.forceResetDraft !== true) {
            return existing
          }
          return {
            ...existing,
            note: res,
            loading: false,
            error: undefined,
            ...(enterInitialEdit
              ? {
                  editing: true,
                  draftContent: res.content,
                  saving: false,
                  completing: false,
                  saveConflict: false,
                  saveError: undefined,
                  lastSavedAt: undefined,
                  initialEditFocus: 'title' as const,
                }
              : opts.forceResetDraft === true
                ? {
                    draftContent: res.content,
                    saveConflict: false,
                    saveError: undefined,
                    lastSavedAt: undefined,
                    reloadSeq: existing.reloadSeq + 1,
                  }
                : {}),
          }
        })
        if (enterInitialEdit) {
          pinHostTab?.()
        }
        updateTabState((prev) =>
          updateTabMeta(prev, tabKey, {
            label: res.title || getNoteBasenameTitle(relPath),
            ...(opts.forceResetDraft === true ? { dirty: false } : {}),
          }),
        )
      } catch (err) {
        if (readReqSeqByPathRef.current.get(tabKey) !== reqId) return
        if (!hasOpenTabAcrossVaults(tabKey)) return
        const msg = err instanceof Error ? err.message : String(err)
        patchSession(tabKey, (existing) => ({
          ...existing,
          loading: false,
          error: msg,
          ...(opts.silent === true ? {} : { note: undefined }),
        }))
      }
    },
    [ctx, hasOpenTabAcrossVaults, patchSession, pinHostTab, updateTabState],
  )

  // --- Index ---
  const {
    index,
    initialLoading,
    refreshing,
    indexError,
    indexNodeOffline,
    clearIndexOfflineState,
    fetchIndex,
  } = useNotesIndex({
    ctx,
    multiDocHosted,
    metaRev,
    activeVaultId,
    activeVaultIdRef,
    sessionsRef,
    tabStateRef,
    setTabState,
    syncUrlPathRef,
  })

  // --- Active vault switching ---
  const selectVault = useCallback(
    (nextVaultId: string): void => {
      const normalized = normalizeClientVaultId(nextVaultId)
      if (normalized === activeVaultIdRef.current) return
      flushEditingTabIfDirty(tabStateRef.current.activeKey)
      if (!isSplit) {
        if (normalized === NOTES_DEFAULT_VAULT_ID) {
          clearPersistedVaultId()
        } else {
          setPersistedVaultId(normalized)
        }
      }
      if (multiDocHosted && selectedPath !== '') {
        ctx.openScreen(buildClientNotesListTarget(normalized), {
          tabMode: 'pinned',
          history: 'push',
        })
        return
      }
      lastSyncedPathRef.current = ''
      updateParams({
        vault: normalized === NOTES_DEFAULT_VAULT_ID ? undefined : normalized,
        folder: undefined,
        tag: undefined,
        path: undefined,
      })
    },
    [
      clearPersistedVaultId,
      ctx,
      flushEditingTabIfDirty,
      isSplit,
      multiDocHosted,
      selectedPath,
      setPersistedVaultId,
      updateParams,
    ],
  )

  // --- Vaults ---
  const {
    vaults,
    vaultsRef,
    vaultLabels,
    activeVaultInfo,
    activeVaultNodeId,
    activeVaultOffline,
    fetchVaults,
    addVault,
    renameVault,
    removeVault,
  } = useVaults({
    ctx,
    locale,
    mountedRef,
    metaRev,
    activeVaultId,
    activeVaultIdRef,
    defaultVaultDir: index?.vaultDir ?? '',
    indexNodeOffline,
    clearPersistedVaultId,
    updateParams,
    tabStateByVaultRef,
    selectVault,
  })

  const allNotes = useMemo(() => index?.notes ?? [], [index])

  const summaryByPath = useMemo(() => {
    const map = new Map<string, NoteSummary>()
    for (const item of allNotes) map.set(item.path, item)
    return map
  }, [allNotes])
  const summaryByPathRef = useRef(summaryByPath)
  summaryByPathRef.current = summaryByPath

  const resolveNoteLabel = useCallback((tabKey: string): string => {
    const sessionTitle = sessionsRef.current[tabKey]?.note?.title
    if (sessionTitle !== undefined && sessionTitle !== '') return sessionTitle
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    if (vaultId === activeVaultIdRef.current) {
      const summaryTitle = summaryByPathRef.current.get(relPath)?.title
      if (summaryTitle !== undefined && summaryTitle !== '') return summaryTitle
    }
    return getNoteBasenameTitle(relPath)
  }, [])

  // Dual-tier per-vault tab persistence via shared `@helmx/ui` `usePersistedState`:
  // - `tier: 'session'` (`open-tabs`): full live tab strip (incl. preview + activeKey) for lossless in-tab round-trips;
  // - `tier: 'local'` (`pinned-tabs`): durable pinned baseline for brand-new browser tabs across all vaults.
  // Disabled in `multiDocHosted` mode because host `WorkspaceTabs` owns tab persistence.
  useEffect(() => {
    if (isSplit || multiDocHosted || tabStateVaultRef.current !== activeVaultId) return

    const pinnedPaths = sanitizePinnedNoteTabs(
      tabState.tabs
        .filter((t) => t.fixed !== true && t.preview !== true)
        .map((t) => t.key),
    )
    if (!stringArraysEqual(pinnedPaths, persistedPinnedTabsRef.current)) {
      persistedPinnedTabsRef.current = pinnedPaths
      if (pinnedPaths.length === 0) {
        clearPersistedPinnedTabs()
      } else {
        setPersistedPinnedTabs(pinnedPaths)
      }
    }

    const sessionSnap = sanitizeSessionNoteTabs(
      tabState.tabs
        .filter((t) => t.fixed !== true)
        .map((t) => (t.preview === true ? { key: t.key, preview: true } : { key: t.key })),
      tabState.activeKey,
    )
    const nextSession = sessionSnap.tabs.length > 0 ? sessionSnap : null
    if (!sessionNoteTabsEqual(nextSession, persistedSessionTabsRef.current)) {
      persistedSessionTabsRef.current = nextSession
      if (nextSession === null) {
        clearPersistedSessionTabs()
      } else {
        setPersistedSessionTabs(nextSession)
      }
    }
  }, [
    isSplit,
    multiDocHosted,
    activeVaultId,
    tabState.tabs,
    tabState.activeKey,
    setPersistedPinnedTabs,
    clearPersistedPinnedTabs,
    setPersistedSessionTabs,
    clearPersistedSessionTabs,
  ])

  // --- Bounded `<Activity>` keep-alive ---
  // Protected keys: all tabs currently editing or dirty.
  const protectedKeepAliveKeys = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>()
    for (const tab of tabState.tabs) {
      if (tab.fixed === true) continue
      const session = sessionsByPath[tab.key]
      if (session !== undefined && (session.editing || isNoteSessionDirty(session))) {
        set.add(tab.key)
      }
    }
    return set
  }, [tabState.tabs, sessionsByPath])

  const keptAliveKeys = useMemo(
    () =>
      computeKeptAliveKeys(tabState, {
        protectedKeys: protectedKeepAliveKeys,
        cleanMruLimit: 3,
      }),
    [tabState, protectedKeepAliveKeys],
  )
  const keptAliveKeysRef = useRef(keptAliveKeys)
  keptAliveKeysRef.current = keptAliveKeys

  const keptAliveNotePaths = useMemo(
    () =>
      tabState.tabs
        .filter((t) => t.fixed !== true && keptAliveKeys.has(t.key))
        .map((t) => t.key),
    [tabState.tabs, keptAliveKeys],
  )

  // Clean up Milkdown editor instances & stale sessions when tabs are closed or evicted.
  useEffect(() => {
    const openKeys = new Set(tabState.tabs.map((t) => t.key))
    for (const saved of tabStateByVaultRef.current.values()) {
      for (const tab of saved.tabs) {
        if (tab.fixed !== true) openKeys.add(tab.key)
      }
    }
    for (const inFlightKey of saveInFlightByPathRef.current.keys()) {
      openKeys.add(inFlightKey)
    }
    for (const timerPath of [...autoSaveTimersRef.current.keys()]) {
      if (!openKeys.has(timerPath)) {
        clearAutoSaveTimer(timerPath)
      }
    }
    for (const editorPath of [...editorCleanupsRef.current.keys()]) {
      const session = sessionsRef.current[editorPath]
      if (!keptAliveKeys.has(editorPath) || session?.editing !== true) {
        destroyEditorForPath(editorPath)
      }
    }
    let changed = false
    const next: Record<string, NoteTabSession> = {}
    for (const [p, sess] of Object.entries(sessionsRef.current)) {
      if (openKeys.has(p)) {
        next[p] = sess
      } else {
        changed = true
        readReqSeqByPathRef.current.delete(p)
        registerCleanupFnCacheRef.current.delete(p)
      }
    }
    if (changed) {
      sessionsRef.current = next
      setSessionsByPath(next)
    }
  }, [tabState.tabs, keptAliveKeys, destroyEditorForPath, clearAutoSaveTimer])

  // Browser `beforeunload` protection whenever ANY open tab has unsaved edits.
  const hasAnyDirtyTab = useMemo(
    () =>
      tabState.tabs.some(
        (t) => t.fixed !== true && isNoteSessionDirty(sessionsByPath[t.key]),
      ),
    [tabState.tabs, sessionsByPath],
  )

  useEffect(() => {
    if (!hasAnyDirtyTab || typeof window === 'undefined') return
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [hasAnyDirtyTab])

  // Auto-resume when an offline remote vault's node reconnects in `hostNodes`.
  const prevActiveNodeOnlineRef = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (activeVaultNodeId === 'local') {
      prevActiveNodeOnlineRef.current = true
      return
    }
    const isOnlineNow = activeVaultInfo?.online !== false
    const wasOnline = prevActiveNodeOnlineRef.current
    prevActiveNodeOnlineRef.current = isOnlineNow
    if (wasOnline === false && isOnlineNow) {
      clearIndexOfflineState(activeVaultId)
      void fetchVaults({ force: true })
      void fetchIndex({ vaultId: activeVaultId, force: true })
    }
  }, [
    activeVaultNodeId,
    activeVaultInfo?.online,
    activeVaultId,
    fetchVaults,
    fetchIndex,
    clearIndexOfflineState,
  ])

  // Flush dirty edits silently when the host hides this kept-alive tab in `<Activity>`.
  // Runs in cleanup so React 19 `<Activity mode="hidden">` reliably triggers it on hide.
  useEffect(() => {
    if (!multiDocHosted || !hostTabActive) return
    return () => {
      flushEditingTabIfDirty(tabStateRef.current.activeKey)
    }
  }, [multiDocHosted, hostTabActive, flushEditingTabIfDirty])

  // --- List view state (expanded dirs, search query, folder / tag navigation) ---
  const {
    query,
    expandedDirs,
    persistedExpandedDirsRef,
    writeExpandedDirs,
    expandDirAndAncestors,
    toggleDir,
    setTagFilter,
    selectTagFromNote,
    setQuery,
    resetFilters,
    selectAllNotes,
    showListView,
    selectFolder,
  } = useNoteListViewState({
    ctx,
    multiDocHosted,
    isSplit,
    activeVaultIdRef,
    folder,
    selectedPath,
    tagFilter,
    allNotes,
    updateParams,
    tabStateRef,
    setTabState,
    lastSyncedPathRef,
    flushEditingTabIfDirty,
    sessionsRef,
    applyTabStateAndSyncUrl,
  })

  // --- Tab navigation (open / activate / pin, in-note links) ---
  const {
    selectNote,
    openNotePinned,
    activateTabByKey,
    pinTabByKey,
    openNoteTarget,
    handleMarkdownLinkClick,
  } = useNoteTabNavigation({
    ctx,
    multiDocHosted,
    ...(pinHostTab !== undefined ? { pinHostTab } : {}),
    applyTabStateAndSyncUrl,
    tabStateRef,
    sessionsRef,
    activeVaultIdRef,
    resolveNoteLabel,
    expandDirAndAncestors,
    fetchNote,
    flushEditingTabIfDirty,
    updateTabState,
    updateParams,
    downloadAsset,
  })

  // --- Dirty-tab close confirmation ---
  const {
    pendingClose,
    requestCloseTab,
    requestCloseOtherTabs,
    requestCloseTabsToRight,
    requestCloseAllTabs,
    confirmPendingClose,
    cancelPendingClose,
    handleBeforeHostTabClose,
  } = useNoteTabClose({
    multiDocHosted,
    ...(closeHostTab !== undefined ? { closeHostTab } : {}),
    applyTabStateAndSyncUrl,
    tabStateRef,
    sessionsRef,
    setSessionsByPath,
    mountedRef,
    flushSave,
    clearAutoSaveTimer,
    destroyEditorForPath,
    cleanupUnusedAssetsSilently,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
  })

  // --- Delete flow ---
  const {
    deleting,
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked,
    requestDelete,
    confirmDelete,
  } = useNoteDelete({
    ctx,
    locale,
    multiDocHosted,
    ...(closeHostTab !== undefined ? { closeHostTab } : {}),
    activeVaultIdRef,
    sessionsRef,
    tabStateRef,
    applyTabStateAndSyncUrl,
    clearAutoSaveTimer,
    destroyEditorForPath,
    assetCache,
    collectOtherOpenDraftAssets,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    fetchIndex,
  })

  // --- AI assistant entry points ---
  const {
    openAssistant,
    openSourceConversation,
    askAiForNote,
    askAiForSelection,
    copySelectionQuote,
    searchNotesForLink,
    rewriteSelectionForNote,
  } = useNoteAssistant({
    ctx,
    locale,
    conversations,
    isSplit,
    sessionsRef,
    allNotes,
    vaultsRef,
  })

  // --- Git version history drawer ---
  const historyDrawer = useNoteHistory({
    ctx,
    locale,
    mountedRef,
    sessionsRef,
    sessionsByPath,
    fetchNote,
    fetchIndex,
  })

  // Sync initial session-restored active note back into URL `?path` when entering bare screen URL
  // (skipped in `multiDocHosted` mode where host workspace tabs own tab restoration).
  const initialSessionPathSyncedRef = useRef(false)
  useEffect(() => {
    if (multiDocHosted || initialSessionPathSyncedRef.current) return
    initialSessionPathSyncedRef.current = true
    if (selectedPath === '' && tabStateRef.current.activeKey !== '') {
      const restoredRelPath = parseNoteTabKey(tabStateRef.current.activeKey).relPath
      if (restoredRelPath !== '') {
        syncUrlPath(restoredRelPath)
      }
    }
  }, [multiDocHosted, selectedPath, syncUrlPath])

  // Sync external URL `path` changes (initial mount deep link, browser Back/Forward, Mod+K).
  useEffect(() => {
    const selectedTabKey =
      selectedPath === '' ? '' : makeNoteTabKey(activeVaultId, selectedPath)
    const applyPendingInitialEditOrFetch = (tabKey: string): void => {
      const sess = sessionsRef.current[tabKey]
      if (sess !== undefined && (sess.note !== undefined || sess.loading || sess.error !== undefined)) {
        return
      }
      const pending = consumePendingInitialEdit(tabKey)
      if (pending.shouldEdit && pending.seedNote !== undefined) {
        const seeded = pending.seedNote
        patchSession(tabKey, () => ({
          key: tabKey,
          vaultId: parseNoteTabKey(tabKey).vaultId,
          path: seeded.path,
          note: seeded,
          loading: false,
          error: undefined,
          editing: true,
          draftContent: seeded.content,
          saving: false,
          completing: false,
          saveConflict: false,
          saveError: undefined,
          lastSavedAt: undefined,
          reloadSeq: 0,
          initialEditFocus: 'title',
        }))
        pinHostTab?.()
        return
      }
      if (pending.shouldEdit) {
        pendingEditAfterFetchRef.current.add(tabKey)
      }
      void fetchNote(tabKey)
    }

    if (selectedPath === lastSyncedPathRef.current) {
      // On initial mount with a `?path=...`, ensure the active note is loaded once.
      if (selectedTabKey !== '') {
        applyPendingInitialEditOrFetch(selectedTabKey)
      }
      return
    }

    lastSyncedPathRef.current = selectedPath
    if (selectedTabKey === '') {
      updateTabState((prev) => (prev.activeKey === '' ? prev : { ...prev, activeKey: '' }))
      return
    }

    expandDirAndAncestors(getParentFolder(selectedPath))
    updateTabState((prev) => {
      if (prev.tabs.some((t) => t.key === selectedTabKey)) {
        return activateTab(prev, selectedTabKey)
      }
      return openTab(
        prev,
        {
          key: selectedTabKey,
          label: resolveNoteLabel(selectedTabKey),
          icon: 'file-text',
          title: selectedPath,
        },
        { mode: 'pinned' },
      )
    })

    applyPendingInitialEditOrFetch(selectedTabKey)
  }, [
    activeVaultId,
    selectedPath,
    fetchNote,
    patchSession,
    pinHostTab,
    resolveNoteLabel,
    expandDirAndAncestors,
    updateTabState,
  ])

  // Ensure the active note tab has loaded content (e.g. restored tab from persisted state).
  useEffect(() => {
    const activeKey = tabState.activeKey
    if (activeKey === '') return
    const sess = sessionsRef.current[activeKey]
    if (sess === undefined || (sess.note === undefined && !sess.loading && sess.error === undefined)) {
      void fetchNote(activeKey)
    }
  }, [tabState.activeKey, fetchNote])

  // Silent auto-refresh when `meta.rev` increments: refreshes index + all clean kept-alive notes,
  // while strictly preserving EVERY tab where `editing === true`.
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
    selfSaveAckTimestampsRef.current = selfSaveAckTimestampsRef.current.filter(
      (ts) => now - ts < 2000,
    )
    const anyEditing = Object.values(sessionsRef.current).some((s) => s.editing)
    if (
      anyEditing &&
      (selfSavesInFlightRef.current > 0 || selfSaveAckTimestampsRef.current.length > 0)
    ) {
      if (selfSavesInFlightRef.current === 0 && selfSaveAckTimestampsRef.current.length > 0) {
        selfSaveAckTimestampsRef.current.shift()
      }
      if (deferredIndexTimerRef.current !== null) {
        clearTimeout(deferredIndexTimerRef.current)
      }
      deferredIndexTimerRef.current = setTimeout(() => {
        deferredIndexTimerRef.current = null
        if (mountedRef.current) {
          void fetchIndex({ silent: true })
        }
      }, 2000)
      return
    }

    void fetchVaults()
    void fetchIndex({ silent: true })
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === '') continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void fetchNote(notePath, { silent: true })
      }
    }
  }, [metaRev, fetchVaults, fetchIndex, fetchNote])

  // Prune stale expanded directory keys when tree changes.
  useEffect(() => {
    if (index === undefined) return
    const valid = new Set(collectAllDirPaths(index.tree))
    const current = persistedExpandedDirsRef.current
    const next = current.filter((dir) => valid.has(dir))
    if (next.length !== current.length) {
      writeExpandedDirs(next)
    }
  }, [index, writeExpandedDirs])

  // Swap per-vault tab strip cleanly when `activeVaultId` changes (flushing any dirty active editor tab first).
  useEffect(() => {
    const prevVaultId = prevVaultIdRef.current
    if (activeVaultId === prevVaultId) return
    prevVaultIdRef.current = activeVaultId

    flushEditingTabIfDirty(tabStateRef.current.activeKey)
    tabStateByVaultRef.current.set(prevVaultId, tabStateRef.current)

    const restored = tabStateByVaultRef.current.get(activeVaultId)
    const targetTabKey =
      selectedPath !== '' ? makeNoteTabKey(activeVaultId, selectedPath) : ''
    let nextTabState =
      restored ??
      buildInitialTabState(
        activeVaultId,
        selectedPath,
        hasExplicitListScope,
        isSplit,
        multiDocHosted,
        persistedSessionTabsRef.current,
        persistedPinnedTabsRef.current,
      )
    if (targetTabKey !== '') {
      if (nextTabState.tabs.some((t) => t.key === targetTabKey)) {
        nextTabState = activateTab(nextTabState, targetTabKey)
      } else {
        nextTabState = openTab(
          nextTabState,
          {
            key: targetTabKey,
            label: resolveNoteLabel(targetTabKey),
            icon: 'file-text',
            title: selectedPath,
          },
          { mode: 'pinned' },
        )
      }
    } else if (restored !== undefined) {
      nextTabState = { ...nextTabState, activeKey: '' }
    }

    tabStateVaultRef.current = activeVaultId
    const nextActivePath =
      nextTabState.activeKey === '' ? '' : parseNoteTabKey(nextTabState.activeKey).relPath
    lastSyncedPathRef.current = nextActivePath
    tabStateRef.current = nextTabState
    setTabState(nextTabState)
    if (!multiDocHosted && selectedPath === '' && nextActivePath !== '') {
      syncUrlPath(nextActivePath)
    }
  }, [
    activeVaultId,
    flushEditingTabIfDirty,
    hasExplicitListScope,
    isSplit,
    multiDocHosted,
    resolveNoteLabel,
    selectedPath,
    syncUrlPath,
  ])

  // --- Per-note editing lifecycle ---
  const createNote = useCallback(
    async (overrideFolder?: string): Promise<void> => {
      if (creatingRef.current) return
      creatingRef.current = true
      if (mountedRef.current) setCreating(true)

      flushEditingTabIfDirty(tabStateRef.current.activeKey)

      const targetVaultId = activeVaultIdRef.current
      const targetFolder = normalizeFolderParam(overrideFolder ?? folder)
      const payload: { vault?: string; folder?: string } = {
        ...vaultActionParam(targetVaultId),
        ...(targetFolder !== '' ? { folder: targetFolder } : {}),
      }

      selfSavesInFlightRef.current += 1
      try {
        const created = (await ctx.callAction('create', payload)) as NoteReadResult
        if (!mountedRef.current) return

        selfSaveAckTimestampsRef.current.push(Date.now())
        const createdTabKey = makeNoteTabKey(targetVaultId, created.path)
        expandDirAndAncestors(getParentFolder(created.path))
        invalidateNotesVaultIndex(targetVaultId)
        if (multiDocHosted) {
          markPendingInitialEdit(createdTabKey, created)
          void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
          ctx.openScreen(buildClientNoteDeepLinkTarget(created.path, targetVaultId), {
            tabMode: 'pinned',
            history: 'push',
          })
        } else {
          stagedRemovedAssetsByPathRef.current.delete(createdTabKey)
          sessionUploadedAssetsByPathRef.current.delete(createdTabKey)
          patchSession(createdTabKey, () => ({
            key: createdTabKey,
            vaultId: targetVaultId,
            path: created.path,
            note: created,
            loading: false,
            error: undefined,
            editing: true,
            draftContent: created.content,
            saving: false,
            completing: false,
            saveConflict: false,
            saveError: undefined,
            lastSavedAt: undefined,
            reloadSeq: 0,
            initialEditFocus: 'title',
          }))

          const prevTabs = tabStateRef.current
          const shouldPush = prevTabs.activeKey === ''
          const nextTabs = openTab(
            prevTabs,
            {
              key: createdTabKey,
              label: created.title || getNoteBasenameTitle(created.path),
              icon: 'file-text',
              title: created.path,
            },
            { mode: 'pinned' },
          )
          applyTabStateAndSyncUrl(nextTabs, shouldPush ? { push: true } : undefined)
          void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        }
      } catch (err) {
        if (mountedRef.current) {
          ctx.notify(notesActionFailed(err, locale), 'error')
        }
      } finally {
        selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
        creatingRef.current = false
        if (mountedRef.current) setCreating(false)
      }
    },
    [
      applyTabStateAndSyncUrl,
      ctx,
      expandDirAndAncestors,
      fetchIndex,
      flushEditingTabIfDirty,
      folder,
      locale,
      multiDocHosted,
      patchSession,
      selfSaveAckTimestampsRef,
      selfSavesInFlightRef,
      sessionUploadedAssetsByPathRef,
      stagedRemovedAssetsByPathRef,
    ],
  )

  const createParam = params['create']
  useEffect(() => {
    if (createParam !== '1' || creatingRef.current) return
    updateParams({ create: undefined })
    void createNote()
  }, [createParam, updateParams, createNote])

  const startEdit = useCallback(
    (notePath: string, focusTarget: 'title' | 'body' = 'body'): void => {
      const sess = sessionsRef.current[notePath]
      if (sess?.note === undefined || sess.editing) return
      stagedRemovedAssetsByPathRef.current.delete(notePath)
      sessionUploadedAssetsByPathRef.current.delete(notePath)
      const baseContent = sess.note.content
      patchSession(notePath, (existing) => ({
        ...existing,
        editing: true,
        draftContent: baseContent,
        saving: false,
        completing: false,
        saveConflict: false,
        saveError: undefined,
        lastSavedAt: undefined,
        initialEditFocus: focusTarget,
      }))
      // Entering Edit mode automatically pins a preview tab (both inner & host workspace tab).
      updateTabState((prev) => pinTab(prev, notePath))
      pinHostTab?.()
    },
    [
      patchSession,
      pinHostTab,
      sessionUploadedAssetsByPathRef,
      stagedRemovedAssetsByPathRef,
      updateTabState,
    ],
  )

  const completeEdit = useCallback(
    async (notePath: string): Promise<void> => {
      const cur = sessionsRef.current[notePath]
      if (cur === undefined || !cur.editing) return
      if (completingPathsRef.current.has(notePath)) return
      completingPathsRef.current.add(notePath)

      patchSession(notePath, (existing) => ({ ...existing, completing: true }))
      try {
        const ok = await flushSave(notePath)
        if (!mountedRef.current) return
        if (!ok) {
          patchSession(notePath, (existing) => ({ ...existing, completing: false }))
          return
        }

        const stagedRemoved = consumeAssetPathsFromSessionMap(
          stagedRemovedAssetsByPathRef.current,
          notePath,
        )
        const uploaded = consumeAssetPathsFromSessionMap(
          sessionUploadedAssetsByPathRef.current,
          notePath,
        )
        const latest = sessionsRef.current[notePath]
        const savedTitle = latest?.note?.title ?? resolveNoteLabel(notePath)
        const savedContent = latest?.note?.content ?? latest?.draftContent ?? ''
        const savedSegments = splitNoteSegments(savedContent)
        const combinedSaved =
          savedSegments.rawRecord !== undefined && savedSegments.rawRecord !== ''
            ? `${savedSegments.body}\n\n${savedSegments.rawRecord}`
            : savedSegments.body
        const stillReferenced = new Set(
          extractAllNoteAssetPaths(parseNoteTabKey(notePath).relPath, combinedSaved),
        )
        const candidates = [...new Set([...stagedRemoved, ...uploaded])].filter(
          (assetPath) => !stillReferenced.has(assetPath),
        )

        clearAutoSaveTimer(notePath)
        destroyEditorForPath(notePath)
        patchSession(notePath, (existing) => ({
          ...existing,
          editing: false,
          completing: false,
          saving: false,
          saveConflict: false,
          saveError: undefined,
          initialEditFocus: null,
        }))
        updateTabState((prev) => updateTabMeta(prev, notePath, { dirty: false, label: savedTitle }))

        const prunedCount =
          candidates.length > 0
            ? await cleanupUnusedAssetsSilently(candidates, notePath)
            : 0
        if (prunedCount > 0 && mountedRef.current) {
          ctx.notify(notesSavedNotice(savedTitle, locale, prunedCount), 'info')
        }
        if (deferredIndexTimerRef.current !== null) {
          clearTimeout(deferredIndexTimerRef.current)
          deferredIndexTimerRef.current = null
        }
        const savedVaultId = parseNoteTabKey(notePath).vaultId
        invalidateNotesVaultIndex(savedVaultId)
        await Promise.all([
          fetchNote(notePath, { silent: true }),
          fetchIndex({ silent: true, vaultId: savedVaultId, force: true }),
        ])
      } finally {
        completingPathsRef.current.delete(notePath)
        if (mountedRef.current) {
          const still = sessionsRef.current[notePath]
          if (still?.completing === true) {
            patchSession(notePath, (existing) => ({ ...existing, completing: false }))
          }
        }
      }
    },
    [
      cleanupUnusedAssetsSilently,
      clearAutoSaveTimer,
      ctx,
      destroyEditorForPath,
      fetchIndex,
      fetchNote,
      flushSave,
      locale,
      patchSession,
      resolveNoteLabel,
      sessionUploadedAssetsByPathRef,
      stagedRemovedAssetsByPathRef,
      updateTabState,
    ],
  )

  const setDraftContent = useCallback(
    (notePath: string, value: string): void => {
      const cur = sessionsRef.current[notePath]
      if (cur === undefined) return
      const nextSession: NoteTabSession = {
        ...cur,
        draftContent: value,
        saveError: undefined,
      }
      const nextSessions: Record<string, NoteTabSession> = {
        ...sessionsRef.current,
        [notePath]: nextSession,
      }
      sessionsRef.current = nextSessions
      if (mountedRef.current) {
        setSessionsByPath(nextSessions)
      }

      const computedDirty = isNoteSessionDirty(nextSession)
      updateTabState((prev) => updateTabMeta(prev, notePath, { dirty: computedDirty }))

      if (computedDirty && nextSession.editing && !nextSession.saveConflict) {
        scheduleAutoSave(notePath)
      } else {
        clearAutoSaveTimer(notePath)
      }
    },
    [clearAutoSaveTimer, scheduleAutoSave, updateTabState],
  )

  const reloadNote = useCallback(
    (notePath: string): void => {
      if (notePath === '') return
      clearAutoSaveTimer(notePath)
      stagedRemovedAssetsByPathRef.current.delete(notePath)
      const uploadedToReclaim = consumeAssetPathsFromSessionMap(
        sessionUploadedAssetsByPathRef.current,
        notePath,
      )
      void fetchNote(notePath, { forceResetDraft: true })
      if (uploadedToReclaim.length > 0) {
        void cleanupUnusedAssetsSilently(uploadedToReclaim, notePath)
      }
    },
    [
      cleanupUnusedAssetsSilently,
      clearAutoSaveTimer,
      fetchNote,
      sessionUploadedAssetsByPathRef,
      stagedRemovedAssetsByPathRef,
    ],
  )

  const copyNotePath = useCallback(
    async (notePath: string): Promise<void> => {
      const ok = await copyToClipboard(notePath)
      if (ok) {
        ctx.notify(resolveLocalizedText(NOTES_COPY.pathCopied, locale), 'info')
      } else {
        ctx.notify(resolveLocalizedText(NOTES_COPY.copyPathFailed, locale), 'error')
      }
    },
    [ctx, locale],
  )

  const saveEdit = useCallback(
    async (notePath: string): Promise<void> => {
      await flushSave(notePath)
    },
    [flushSave],
  )

  const refresh = useCallback((): void => {
    void fetchVaults({ force: true })
    void fetchIndex({ force: true })
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === '') continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void fetchNote(notePath, { silent: notePath !== tabStateRef.current.activeKey })
      }
    }
  }, [fetchVaults, fetchIndex, fetchNote])

  // --- Derived list view ---
  const scopedNotes = useMemo(
    () => filterNotesByFolder(allNotes, folder),
    [allNotes, folder],
  )

  const scopedTags = useMemo(
    () => computeScopedTagCounts(scopedNotes),
    [scopedNotes],
  )

  const filteredNotes = useMemo(
    () => filterScopedNotes(allNotes, { folder, tag: tagFilter, query }),
    [allNotes, folder, tagFilter, query],
  )

  const globalMatchesKeepingTag = useMemo(() => {
    if (folder === '' || query.trim() === '' || filteredNotes.length > 0) return 0
    const activeTag = tagFilter.trim()
    return allNotes.filter(
      (item) =>
        (activeTag === '' || item.tags.includes(activeTag)) && matchesSearchQuery(item, query),
    ).length
  }, [allNotes, folder, tagFilter, query, filteredNotes.length])

  const globalSearchMatchCount = useMemo(() => {
    if (folder === '' || query.trim() === '' || filteredNotes.length > 0) return 0
    if (globalMatchesKeepingTag > 0) return globalMatchesKeepingTag
    if (tagFilter.trim() === '') return 0
    return allNotes.filter((item) => matchesSearchQuery(item, query)).length
  }, [allNotes, folder, tagFilter, query, filteredNotes.length, globalMatchesKeepingTag])

  const filteredTree = useMemo(
    () => filterNoteTree(index?.tree ?? [], query, summaryByPath),
    [index, query, summaryByPath],
  )

  // Auto-expand filtered tree directories while searching so matches are immediately visible.
  const effectiveExpandedDirs = useMemo<ReadonlySet<string>>(() => {
    if (query.trim() !== '') return new Set(collectAllDirPaths(index?.tree ?? []))
    return expandedDirs
  }, [expandedDirs, index, query])

  const rescueSearchInAllNotes = useCallback((): void => {
    flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
    const nextTabs: TabStripState =
      tabStateRef.current.activeKey === ''
        ? tabStateRef.current
        : { ...tabStateRef.current, activeKey: '' }
    tabStateRef.current = nextTabs
    setTabState(nextTabs)
    lastSyncedPathRef.current = ''
    if (tagFilter !== '' && globalMatchesKeepingTag === 0) {
      updateParams({ folder: undefined, tag: undefined, path: undefined })
    } else {
      updateParams({ folder: undefined, path: undefined })
    }
  }, [flushEditingTabIfDirty, globalMatchesKeepingTag, tagFilter, updateParams])

  const activeTabKey = tabState.activeKey
  const activeNotePath =
    activeTabKey === '' ? '' : parseNoteTabKey(activeTabKey).relPath
  const activeSession =
    activeTabKey !== '' ? sessionsByPath[activeTabKey] : undefined
  const activeIsDirty = isNoteSessionDirty(activeSession)

  return {
    locale,
    isSplit,
    multiDocHosted,
    hostTabActive,
    vaults,
    vaultLabels,
    activeVaultId,
    activeVaultNodeId,
    activeVaultOffline,
    folder,
    tagFilter,
    query,
    selectedPath: activeNotePath,
    activeTabKey,
    tabItems: tabState.tabs,
    keptAliveNotePaths,
    sessionsByPath,
    activeSession,
    activeIsDirty,
    hasAnyDirtyTab,
    initialLoading,
    refreshing,
    indexError,
    index,
    totalNoteCount: allNotes.length,
    scopedNoteCount: scopedNotes.length,
    scopedTags,
    filteredNotes,
    globalSearchMatchCount,
    filteredTree,
    expandedDirs: effectiveExpandedDirs,
    creating,
    deleting,
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked,
    pendingClose,
    selectVault,
    addVault,
    renameVault,
    removeVault,
    setTagFilter,
    selectTagFromNote,
    setQuery,
    resetFilters,
    rescueSearchInAllNotes,
    toggleDir,
    selectAllNotes,
    showListView,
    selectFolder,
    selectNote,
    openNotePinned,
    activateTabByKey,
    pinTabByKey,
    requestCloseTab,
    requestCloseOtherTabs,
    requestCloseTabsToRight,
    requestCloseAllTabs,
    confirmPendingClose,
    cancelPendingClose,
    handleBeforeHostTabClose,
    refresh,
    openAssistant,
    openSourceConversation,
    openNoteTarget,
    askAiForNote,
    askAiForSelection,
    copySelectionQuote,
    searchNotesForLink,
    rewriteSelectionForNote,
    historyDrawer,
    createNote,
    startEdit,
    completeEdit,
    setDraftContent,
    saveEdit,
    reloadNote,
    copyNotePath,
    requestDelete,
    confirmDelete,
    handleMarkdownLinkClick,
    getResolveImageForNote,
    downloadAsset,
    uploadAssetForNote,
    stageRemoveAssetForNote,
    getRegisterEditorCleanup,
  }
}
