/**
 * Stateful view-model hook for `NotesLibraryScreen` (`builtin:notes`).
 *
 * Responsibilities:
 * - Bidirectional URL hash sync (`folder`, `tag`, `path`) via `useScreenParams()`,
 *   strictly keeping ONLY the active view in URL Hash (never background open tabs);
 * - Multi-note `<TabStrip>` state via `@helmx/ui` `tab-strip-model` (fixed `__list__`
 *   tab + dynamic preview/pinned note tabs, primary-only `usePersistedState` persistence
 *   of pinned paths, expanded folders, and session search query; pruning deleted notes
 *   while protecting dirty tabs);
 * - Per-note session state map (`note`, `loading`, `error`, `editing`, `draftContent`,
 *   `saveConflict`, `saveError`) + bounded `<Activity>` keep-alive
 *   (`computeKeptAliveKeys` with `cleanMruLimit: 3` + editing/dirty protection) so
 *   switching tabs NEVER loses unsaved drafts or Milkdown Undo/Redo history and
 *   NEVER interrupts with a confirm dialog;
 * - Dirty close `<ConfirmDialog danger>` gating single/bulk tab closes that hit
 *   dirty tabs + `beforeunload` browser guard whenever any tab is dirty;
 * - Silent `meta.rev` auto-refresh updating index + clean kept-alive notes while
 *   strictly preserving every tab where `editing === true`;
 * - Authenticated `VaultAssetBlobCache` for reading/WYSIWYG image preview, relative
 *   `assets/...` link download interception, and raw `application/octet-stream`
 *   attachment upload.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  activateTab,
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  computeKeptAliveKeys,
  copyToClipboard,
  openTab,
  pinTab,
  pruneTabs,
  resolveLocalizedText,
  updateTabMeta,
  usePersistedState,
  type MarkdownEditorLoader,
  type TabStripItem,
  type TabStripState,
} from '@helmx/ui'
import {
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenParams,
  type MarkdownViewProps,
} from '@helmx/plugin-client'
import {
  NOTES_CLIENT_META_DOC,
  NOTES_CLIENT_PROFILE_ID,
  NOTES_LIST_TAB_KEY,
  collectAllDirPaths,
  collectAncestorDirPaths,
  computeScopedTagCounts,
  filterNoteTree,
  filterNotesByFolder,
  filterScopedNotes,
  getNoteBasenameTitle,
  getParentFolder,
  isConflictError,
  isNoteInFolder,
  matchesSearchQuery,
  normalizeFolderParam,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  parsePersistedPinnedNoteTabs,
  readMetaRev,
  resolveRelativeNotePath,
  sanitizeExpandedNoteDirs,
  sanitizePinnedNoteTabs,
  stringArraysEqual,
  type NoteDeleteResult,
  type NoteReadResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesListAssetsResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
} from './models.ts'
import { splitNoteSegments } from './note-segments.ts'
import {
  VaultAssetBlobCache,
  downloadVaultAsset,
  extractAllNoteAssetPaths,
  resolveRelativeAssetPath,
  uploadVaultAssetFile,
  type UploadedVaultAsset,
} from './asset-cache.ts'
import {
  NOTES_COPY,
  notesActionFailed,
  notesAssetDownloadFailed,
  notesAssetUploadFailed,
  notesDeletedNotice,
  notesSavedNotice,
} from './copy.ts'

export const NOTES_AUTOSAVE_DELAY_MS = 800

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDrawer?: boolean
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
}

export interface PendingDeleteTarget {
  path: string
  title: string
}

export interface PendingDeleteAssetItem {
  path: string
  name: string
  referencedBy: string[]
  inOtherDraft: boolean
  existsOnDisk: boolean
}

export interface PendingDeleteAssetsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  orphanAssets: PendingDeleteAssetItem[]
  sharedAssets: PendingDeleteAssetItem[]
  scanComplete: boolean
  error?: string
}

const EMPTY_PENDING_DELETE_ASSETS: PendingDeleteAssetsState = {
  status: 'idle',
  orphanAssets: [],
  sharedAssets: [],
  scanComplete: true,
}

function addAssetPathToSessionMap(
  map: Map<string, Set<string>>,
  notePath: string,
  assetPath: string,
): void {
  if (notePath === '' || assetPath === '') return
  let set = map.get(notePath)
  if (set === undefined) {
    set = new Set()
    map.set(notePath, set)
  }
  set.add(assetPath)
}

function consumeAssetPathsFromSessionMap(
  map: Map<string, Set<string>>,
  notePath: string,
): string[] {
  const set = map.get(notePath)
  if (set === undefined) return []
  map.delete(notePath)
  return [...set]
}

export interface NoteTabSession {
  path: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  draftContent: string
  saving: boolean
  completing: boolean
  saveConflict: boolean
  saveError: string | undefined
  lastSavedAt: number | undefined
  reloadSeq: number
  initialEditFocus: 'title' | 'body' | null
}

const EMPTY_STRING_ARRAY: string[] = []

export type PendingTabCloseRequest =
  | { kind: 'single'; key: string; dirtyCount: number }
  | { kind: 'others'; keepKey: string; dirtyCount: number }
  | { kind: 'right'; pivotKey: string; dirtyCount: number }
  | { kind: 'all'; dirtyCount: number }

export function isNoteSessionDirty(session: NoteTabSession | undefined): boolean {
  return (
    session !== undefined &&
    session.editing &&
    session.note !== undefined &&
    session.draftContent !== session.note.content
  )
}

function createEmptySession(notePath: string): NoteTabSession {
  return {
    path: notePath,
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

function deriveSavedNoteTitle(content: string, notePath: string): string {
  const segments = splitNoteSegments(content)
  const fmTitle = segments.frontmatterTitle?.trim()
  if (fmTitle !== undefined && fmTitle !== '') return fmTitle
  const headingMatch = /^#\s+(.+)$/m.exec(segments.body)
  if (headingMatch !== null) {
    const heading = headingMatch[1]!.trim().replace(/\s+#+\s*$/, '').trim()
    if (heading !== '') return heading
  }
  return getNoteBasenameTitle(notePath)
}

function buildInitialTabState(
  initialPath: string,
  listLabel: string,
  isSplit: boolean,
  persistedPinnedTabs: readonly string[],
): TabStripState {
  const fixedTab: TabStripItem = {
    key: NOTES_LIST_TAB_KEY,
    label: listLabel,
    icon: 'book-open',
    fixed: true,
    preview: false,
  }
  let state: TabStripState = {
    tabs: [fixedTab],
    activeKey: NOTES_LIST_TAB_KEY,
    mru: [],
  }

  if (!isSplit) {
    for (const notePath of persistedPinnedTabs) {
      state = openTab(
        state,
        {
          key: notePath,
          label: getNoteBasenameTitle(notePath),
          icon: 'file-text',
          title: notePath,
        },
        { mode: 'pinned', insertAfterActive: false },
      )
    }
    state = activateTab(state, NOTES_LIST_TAB_KEY)
  }

  if (initialPath !== '') {
    if (state.tabs.some((t) => t.key === initialPath)) {
      state = activateTab(state, initialPath)
    } else {
      state = openTab(
        state,
        {
          key: initialPath,
          label: getNoteBasenameTitle(initialPath),
          icon: 'file-text',
          title: initialPath,
        },
        { mode: 'preview' },
      )
    }
  }

  return state
}

export interface NotesLibraryModel {
  locale: HelmxLocale
  isSplit: boolean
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
  setTagFilter: (tag: string) => void
  selectTagFromNote: (tag: string) => void
  setQuery: (query: string) => void
  resetFilters: () => void
  rescueSearchInAllNotes: () => void
  toggleDir: (dirPath: string) => void
  selectAllNotes: () => void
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
  refresh: () => void
  openAssistant: () => void
  askAiForNote: (notePath: string) => void
  createNote: (overrideFolder?: string) => Promise<void>
  startEdit: (notePath: string, focusTarget?: 'title' | 'body') => void
  completeEdit: (notePath: string) => Promise<void>
  setDraftContent: (notePath: string, value: string) => void
  saveEdit: (notePath: string) => Promise<void>
  reloadNote: (notePath: string) => void
  copyNotePath: (notePath: string) => Promise<void>
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
  handleMarkdownLinkClick: (
    notePath: string,
    href: string,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void
  getResolveImageForNote: (notePath: string) => NonNullable<MarkdownViewProps['resolveImage']>
  downloadAsset: (assetPath: string, filename?: string) => Promise<void>
  uploadAssetForNote: (notePath: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (notePath: string, assetPath: string) => void
  getRegisterEditorCleanup: (notePath: string) => (cleanup: (() => void) | null) => void
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps): NotesLibraryModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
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

  const folder = normalizeFolderParam(params['folder'])
  const tagFilter = params['tag'] ?? ''
  const selectedPath = params['path'] ?? ''

  const listTabLabel =
    folder !== '' ? folder : resolveLocalizedText(NOTES_COPY.allNotes, locale)

  const [persistedPinnedTabs, setPersistedPinnedTabs, clearPersistedPinnedTabs] =
    usePersistedState<string[]>('pinned-tabs', EMPTY_STRING_ARRAY, {
      tier: 'local',
      enabled: !isSplit,
      parse: parsePersistedPinnedNoteTabs,
    })
  const [persistedExpandedDirs, setPersistedExpandedDirs, clearPersistedExpandedDirs] =
    usePersistedState<string[]>(
      'expanded-dirs',
      () =>
        sanitizeExpandedNoteDirs([
          ...collectAncestorDirPaths(folder),
          ...collectAncestorDirPaths(getParentFolder(selectedPath)),
        ]),
      {
        tier: 'local',
        enabled: !isSplit,
        parse: parsePersistedExpandedNoteDirs,
      },
    )
  const [query, setQueryPersisted, clearQueryPersisted] = usePersistedState<string>(
    'search-query',
    '',
    {
      tier: 'session',
      enabled: !isSplit,
      parse: parsePersistedNoteSearchQuery,
    },
  )

  const persistedPinnedTabsRef = useRef(persistedPinnedTabs)
  persistedPinnedTabsRef.current = persistedPinnedTabs
  const persistedExpandedDirsRef = useRef(persistedExpandedDirs)
  persistedExpandedDirsRef.current = persistedExpandedDirs

  const expandedDirs = useMemo<ReadonlySet<string>>(
    () => new Set(persistedExpandedDirs),
    [persistedExpandedDirs],
  )

  const writeExpandedDirs = useCallback(
    (nextDirs: readonly string[]): void => {
      const clean = sanitizeExpandedNoteDirs(nextDirs)
      if (stringArraysEqual(clean, persistedExpandedDirsRef.current)) return
      persistedExpandedDirsRef.current = clean
      if (clean.length === 0) {
        clearPersistedExpandedDirs()
      } else {
        setPersistedExpandedDirs(clean)
      }
    },
    [setPersistedExpandedDirs, clearPersistedExpandedDirs],
  )

  const [index, setIndex] = useState<NotesIndexResult | undefined>(undefined)
  const [initialLoading, setInitialLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [indexError, setIndexError] = useState<string | undefined>(undefined)

  const [tabState, setTabState] = useState<TabStripState>(() =>
    buildInitialTabState(selectedPath, listTabLabel, isSplit, persistedPinnedTabs),
  )
  const [sessionsByPath, setSessionsByPath] = useState<Record<string, NoteTabSession>>({})
  const [creating, setCreating] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null)
  const [pendingDeleteAssets, setPendingDeleteAssets] = useState<PendingDeleteAssetsState>(
    EMPTY_PENDING_DELETE_ASSETS,
  )
  const [deleteOrphanAssetsChecked, setDeleteOrphanAssetsChecked] = useState<boolean>(true)
  const [pendingClose, setPendingClose] = useState<PendingTabCloseRequest | null>(null)

  const autoSaveDelayMs = Math.max(0, props.autoSaveDelayMs ?? NOTES_AUTOSAVE_DELAY_MS)
  const mountedRef = useRef(true)
  const creatingRef = useRef(false)
  const autoSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const saveInFlightByPathRef = useRef<Map<string, Promise<boolean>>>(new Map())
  const completingPathsRef = useRef<Set<string>>(new Set())
  const selfSavesInFlightRef = useRef(0)
  const selfSaveAckTimestampsRef = useRef<number[]>([])
  const deferredIndexTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const deleteInspectReqSeqRef = useRef(0)
  const stagedRemovedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())
  const sessionUploadedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const timer of autoSaveTimersRef.current.values()) {
        clearTimeout(timer)
      }
      autoSaveTimersRef.current.clear()
      if (deferredIndexTimerRef.current !== null) {
        clearTimeout(deferredIndexTimerRef.current)
        deferredIndexTimerRef.current = null
      }
    }
  }, [])

  const deleteAction = usePluginAction({
    notifyError: false,
    formatError: (err) => notesActionFailed(err, locale),
  })

  // Authenticated Vault attachment blob cache (ref-counted, bounded LRU, disposed on unmount).
  const assetCache = useMemo(
    () => new VaultAssetBlobCache((routePath, init) => ctx.fetchRoute(routePath, init)),
    [ctx],
  )
  useEffect(() => {
    return () => {
      assetCache.disposeAll()
    }
  }, [assetCache])

  const collectOtherOpenDraftAssets = useCallback((excludeNotePath: string): Set<string> => {
    const used = new Set<string>()
    for (const tab of tabStateRef.current.tabs) {
      if (tab.fixed === true || tab.key === excludeNotePath) continue
      const sess = sessionsRef.current[tab.key]
      if (sess?.editing !== true) continue
      for (const assetPath of extractAllNoteAssetPaths(tab.key, sess.draftContent)) {
        used.add(assetPath)
      }
    }
    return used
  }, [])

  const cleanupUnusedAssetsSilently = useCallback(
    async (candidates: Iterable<string>, excludeNotePath: string): Promise<number> => {
      const unique = [...new Set(candidates)].filter((p) => p !== '')
      if (unique.length === 0) return 0
      const otherDraftAssets = collectOtherOpenDraftAssets(excludeNotePath)
      let deletedCount = 0
      for (const assetPath of unique) {
        if (otherDraftAssets.has(assetPath)) continue
        try {
          await ctx.callAction('delete_asset', { path: assetPath })
          assetCache.evict(assetPath)
          deletedCount += 1
        } catch {
          // 409 notes_asset_in_use, 404, or transient errors safely preserve the asset on disk.
        }
      }
      return deletedCount
    },
    [ctx, assetCache, collectOtherOpenDraftAssets],
  )

  // Per-note Milkdown editor cleanup registry so `<Activity mode="hidden">` preserves live
  // Milkdown Undo/Redo history while tab close / edit exit / eviction / unmount always destroy cleanly.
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
    return () => {
      destroyAllEditors()
    }
  }, [destroyAllEditors])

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

  const indexReqSeqRef = useRef(0)
  const readReqSeqByPathRef = useRef<Map<string, number>>(new Map())
  const hasLoadedIndexRef = useRef(false)
  const prevMetaRevRef = useRef<number | null>(null)
  const lastSyncedPathRef = useRef<string>(selectedPath)

  const tabStateRef = useRef(tabState)
  tabStateRef.current = tabState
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

  const clearAutoSaveTimer = useCallback((notePath: string): void => {
    const timer = autoSaveTimersRef.current.get(notePath)
    if (timer !== undefined) {
      clearTimeout(timer)
      autoSaveTimersRef.current.delete(notePath)
    }
  }, [])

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

  const allNotes = useMemo(() => index?.notes ?? [], [index])

  const summaryByPath = useMemo(() => {
    const map = new Map<string, NoteSummary>()
    for (const item of allNotes) map.set(item.path, item)
    return map
  }, [allNotes])
  const summaryByPathRef = useRef(summaryByPath)
  summaryByPathRef.current = summaryByPath

  const resolveNoteLabel = useCallback((notePath: string): string => {
    const sessionTitle = sessionsRef.current[notePath]?.note?.title
    if (sessionTitle !== undefined && sessionTitle !== '') return sessionTitle
    const summaryTitle = summaryByPathRef.current.get(notePath)?.title
    if (summaryTitle !== undefined && summaryTitle !== '') return summaryTitle
    return getNoteBasenameTitle(notePath)
  }, [])

  // Keep fixed list tab label synchronized with active folder & locale.
  useEffect(() => {
    updateTabState((prev) => updateTabMeta(prev, NOTES_LIST_TAB_KEY, { label: listTabLabel }))
  }, [listTabLabel, updateTabState])

  // Persist ONLY pinned note tab paths for primary screens (!isSplit).
  useEffect(() => {
    if (isSplit) return
    const pinnedPaths = sanitizePinnedNoteTabs(
      tabState.tabs
        .filter((t) => t.fixed !== true && t.preview !== true)
        .map((t) => t.key),
    )
    if (stringArraysEqual(pinnedPaths, persistedPinnedTabsRef.current)) return
    persistedPinnedTabsRef.current = pinnedPaths
    if (pinnedPaths.length === 0) {
      clearPersistedPinnedTabs()
    } else {
      setPersistedPinnedTabs(pinnedPaths)
    }
  }, [isSplit, tabState.tabs, setPersistedPinnedTabs, clearPersistedPinnedTabs])

  // Protected keys for bounded `<Activity>` keep-alive: all tabs currently editing or dirty.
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

  const fetchNote = useCallback(
    async (
      notePath: string,
      opts: { silent?: boolean; forceResetDraft?: boolean } = {},
    ): Promise<void> => {
      if (notePath === '' || notePath === NOTES_LIST_TAB_KEY) return
      const reqId = (readReqSeqByPathRef.current.get(notePath) ?? 0) + 1
      readReqSeqByPathRef.current.set(notePath, reqId)

      patchSession(notePath, (existing) => ({
        ...existing,
        loading: opts.silent === true ? existing.loading : true,
        error: undefined,
      }))

      try {
        const res = (await ctx.callAction('read', { path: notePath })) as NoteReadResult
        if (readReqSeqByPathRef.current.get(notePath) !== reqId) return
        if (!tabStateRef.current.tabs.some((t) => t.key === notePath)) return

        patchSession(notePath, (existing) => {
          // Never overwrite an active editor unless user explicitly requested reload from disk.
          if (existing.editing && opts.forceResetDraft !== true) {
            return existing
          }
          return {
            ...existing,
            note: res,
            loading: false,
            error: undefined,
            ...(opts.forceResetDraft === true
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
        updateTabState((prev) =>
          updateTabMeta(prev, notePath, {
            label: res.title || getNoteBasenameTitle(notePath),
            ...(opts.forceResetDraft === true ? { dirty: false } : {}),
          }),
        )
      } catch (err) {
        if (readReqSeqByPathRef.current.get(notePath) !== reqId) return
        if (!tabStateRef.current.tabs.some((t) => t.key === notePath)) return
        const msg = err instanceof Error ? err.message : String(err)
        patchSession(notePath, (existing) => ({
          ...existing,
          loading: false,
          error: msg,
          ...(opts.silent === true ? {} : { note: undefined }),
        }))
      }
    },
    [ctx, patchSession, updateTabState],
  )

  const syncUrlPath = useCallback(
    (nextPath: string, options?: { push?: boolean }): void => {
      lastSyncedPathRef.current = nextPath
      updateParams({ path: nextPath === '' ? undefined : nextPath }, options)
    },
    [updateParams],
  )
  const syncUrlPathRef = useRef(syncUrlPath)
  syncUrlPathRef.current = syncUrlPath

  const fetchIndex = useCallback(
    async (opts: { silent?: boolean } = {}): Promise<void> => {
      const reqId = (indexReqSeqRef.current += 1)
      if (!hasLoadedIndexRef.current && opts.silent !== true) {
        setInitialLoading(true)
      }
      if (opts.silent !== true) {
        setRefreshing(true)
      }
      try {
        const res = (await ctx.callAction('index', {})) as NotesIndexResult
        if (reqId !== indexReqSeqRef.current) return
        setIndex(res)
        setIndexError(undefined)
        hasLoadedIndexRef.current = true

        // Prune tabs whose underlying notes were deleted on disk (protecting editing/dirty tabs),
        // and sync display titles for surviving clean tabs.
        const validKeys = new Set(res.notes.map((n) => n.path))
        for (const [p, sess] of Object.entries(sessionsRef.current)) {
          if (sess.editing) validKeys.add(p)
        }
        const titleMap = new Map(res.notes.map((n) => [n.path, n.title] as const))
        const prevTabs = tabStateRef.current
        let nextTabs = pruneTabs(prevTabs, validKeys, { keepDirty: true })
        for (const tab of nextTabs.tabs) {
          if (tab.fixed === true) continue
          const freshTitle = titleMap.get(tab.key)
          if (freshTitle !== undefined && freshTitle !== '' && freshTitle !== tab.label) {
            nextTabs = updateTabMeta(nextTabs, tab.key, { label: freshTitle })
          }
        }
        if (nextTabs !== prevTabs) {
          tabStateRef.current = nextTabs
          setTabState(nextTabs)
          if (nextTabs.activeKey !== prevTabs.activeKey) {
            const reconciledPath =
              nextTabs.activeKey === NOTES_LIST_TAB_KEY ? '' : nextTabs.activeKey
            syncUrlPathRef.current(reconciledPath)
          }
        }
      } catch (err) {
        if (reqId !== indexReqSeqRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setIndexError(msg)
      } finally {
        if (reqId === indexReqSeqRef.current) {
          setInitialLoading(false)
          setRefreshing(false)
        }
      }
    },
    [ctx],
  )

  // Initial Vault index load + initial deep-linked note fetch.
  useEffect(() => {
    void fetchIndex()
  }, [fetchIndex])

  const expandDirAndAncestors = useCallback(
    (dirPath: string): void => {
      const ancestors = collectAncestorDirPaths(dirPath)
      if (ancestors.length === 0) return
      const current = persistedExpandedDirsRef.current
      const existing = new Set(current)
      let changed = false
      const next = [...current]
      for (const ancestor of ancestors) {
        if (!existing.has(ancestor)) {
          existing.add(ancestor)
          next.push(ancestor)
          changed = true
        }
      }
      if (changed) {
        writeExpandedDirs(next)
      }
    },
    [writeExpandedDirs],
  )

  // Ensure initial/navigated URL folder ancestors are expanded even when persisted dirs existed.
  useEffect(() => {
    if (folder !== '') expandDirAndAncestors(folder)
  }, [folder, expandDirAndAncestors])

  const initialPathExpandedRef = useRef(false)
  useEffect(() => {
    if (initialPathExpandedRef.current) return
    initialPathExpandedRef.current = true
    const parent = getParentFolder(selectedPath)
    if (parent !== '') expandDirAndAncestors(parent)
  }, [selectedPath, expandDirAndAncestors])

  // Sync external URL `path` changes (initial mount deep link, browser Back/Forward, Mod+K).
  useEffect(() => {
    if (selectedPath === lastSyncedPathRef.current) {
      // On initial mount with a `?path=...`, ensure the active note is loaded once.
      if (selectedPath !== '') {
        const sess = sessionsRef.current[selectedPath]
        if (sess === undefined || (sess.note === undefined && !sess.loading && sess.error === undefined)) {
          void fetchNote(selectedPath)
        }
      }
      return
    }

    lastSyncedPathRef.current = selectedPath
    if (selectedPath === '') {
      updateTabState((prev) => activateTab(prev, NOTES_LIST_TAB_KEY))
      return
    }

    expandDirAndAncestors(getParentFolder(selectedPath))
    updateTabState((prev) => {
      if (prev.tabs.some((t) => t.key === selectedPath)) {
        return activateTab(prev, selectedPath)
      }
      return openTab(
        prev,
        {
          key: selectedPath,
          label: resolveNoteLabel(selectedPath),
          icon: 'file-text',
          title: selectedPath,
        },
        { mode: 'preview' },
      )
    })

    const existing = sessionsRef.current[selectedPath]
    if (existing === undefined || (existing.note === undefined && !existing.loading)) {
      void fetchNote(selectedPath)
    }
  }, [selectedPath, fetchNote, resolveNoteLabel, expandDirAndAncestors, updateTabState])

  // Ensure the active note tab has loaded content (e.g. restored pinned tab from persisted state).
  useEffect(() => {
    const activeKey = tabState.activeKey
    if (activeKey === '' || activeKey === NOTES_LIST_TAB_KEY) return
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
      return
    }
    if (metaRev === prevMetaRevRef.current) return
    prevMetaRevRef.current = metaRev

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

    void fetchIndex({ silent: true })
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === NOTES_LIST_TAB_KEY) continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void fetchNote(notePath, { silent: true })
      }
    }
  }, [metaRev, fetchIndex, fetchNote])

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

  const flushSave = useCallback(
    async (notePath: string): Promise<boolean> => {
      clearAutoSaveTimer(notePath)
      while (true) {
        const inFlight = saveInFlightByPathRef.current.get(notePath)
        if (inFlight !== undefined) {
          const ok = await inFlight
          if (!mountedRef.current) return false
          const latest = sessionsRef.current[notePath]
          if (!ok) return false
          if (!isNoteSessionDirty(latest)) return true
          continue
        }

        const cur = sessionsRef.current[notePath]
        if (cur?.note === undefined || !cur.editing) return false
        if (!isNoteSessionDirty(cur)) return true

        const runPromise = (async (): Promise<boolean> => {
          try {
            while (true) {
              clearAutoSaveTimer(notePath)
              const latest = sessionsRef.current[notePath]
              if (latest?.note === undefined || !latest.editing) return false
              if (!isNoteSessionDirty(latest)) return true

              const targetNote = latest.note
              const snapshotContent = latest.draftContent
              const startReloadSeq = latest.reloadSeq

              patchSession(notePath, (existing) => ({
                ...existing,
                saving: true,
                saveConflict: false,
                saveError: undefined,
              }))

              selfSavesInFlightRef.current += 1
              try {
                const res = (await ctx.callAction('save', {
                  path: targetNote.path,
                  content: snapshotContent,
                  expectedSha256: targetNote.sha256,
                })) as NoteSaveResult

                const currentAfter = sessionsRef.current[notePath]
                if (
                  currentAfter === undefined ||
                  currentAfter.note === undefined ||
                  currentAfter.reloadSeq !== startReloadSeq ||
                  !tabStateRef.current.tabs.some((t) => t.key === notePath)
                ) {
                  return false
                }

                selfSaveAckTimestampsRef.current.push(Date.now())
                const nextTitle = deriveSavedNoteTitle(snapshotContent, notePath)
                const savedSegments = splitNoteSegments(snapshotContent)
                const stillDirty =
                  currentAfter.editing && currentAfter.draftContent !== snapshotContent
                const { rawRecord: _prevRawRecord, ...noteBase } = currentAfter.note
                const updatedNote: NoteReadResult = {
                  ...noteBase,
                  content: snapshotContent,
                  body: savedSegments.body,
                  ...(savedSegments.rawRecord !== undefined
                    ? { rawRecord: savedSegments.rawRecord }
                    : {}),
                  title: nextTitle,
                  sha256: res.sha256,
                  modifiedAt: res.modifiedAt,
                  size: res.size,
                }
                patchSession(notePath, (existing) => ({
                  ...existing,
                  note: updatedNote,
                  saving: false,
                  saveConflict: false,
                  saveError: undefined,
                  lastSavedAt: Date.now(),
                }))
                updateTabState((prev) =>
                  updateTabMeta(prev, notePath, {
                    dirty: stillDirty,
                    label: nextTitle,
                  }),
                )

                if (!stillDirty || !currentAfter.editing) {
                  return true
                }
              } catch (err) {
                const conflict = isConflictError(err)
                const errMsg = conflict ? undefined : notesActionFailed(err, locale)
                patchSession(notePath, (existing) => ({
                  ...existing,
                  saving: false,
                  saveConflict: conflict,
                  saveError: errMsg,
                }))
                return false
              } finally {
                selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
              }
            }
          } finally {
            saveInFlightByPathRef.current.delete(notePath)
          }
        })()

        saveInFlightByPathRef.current.set(notePath, runPromise)
        return await runPromise
      }
    },
    [clearAutoSaveTimer, ctx, locale, patchSession, updateTabState],
  )

  const scheduleAutoSave = useCallback(
    (notePath: string): void => {
      clearAutoSaveTimer(notePath)
      const timer = setTimeout(() => {
        autoSaveTimersRef.current.delete(notePath)
        void flushSave(notePath)
      }, autoSaveDelayMs)
      autoSaveTimersRef.current.set(notePath, timer)
    },
    [autoSaveDelayMs, clearAutoSaveTimer, flushSave],
  )

  const flushEditingTabIfDirty = useCallback(
    (notePath: string, nextKey?: string): void => {
      if (notePath === '' || notePath === NOTES_LIST_TAB_KEY) return
      if (nextKey !== undefined && nextKey === notePath) return
      const sess = sessionsRef.current[notePath]
      if (
        sess !== undefined &&
        sess.editing &&
        isNoteSessionDirty(sess) &&
        !sess.saveConflict &&
        sess.saveError === undefined
      ) {
        void flushSave(notePath)
      }
    },
    [flushSave],
  )

  const applyTabStateAndSyncUrl = useCallback(
    (next: TabStripState, options?: { push?: boolean }): void => {
      tabStateRef.current = next
      setTabState(next)
      const nextPath = next.activeKey === NOTES_LIST_TAB_KEY ? '' : next.activeKey
      if (nextPath !== lastSyncedPathRef.current) {
        syncUrlPath(nextPath, options)
      }
    },
    [syncUrlPath],
  )

  const openNoteInternal = useCallback(
    (notePath: string, mode: 'preview' | 'pinned', options?: { push?: boolean }): void => {
      if (notePath === '' || notePath === NOTES_LIST_TAB_KEY) return
      const prev = tabStateRef.current
      flushEditingTabIfDirty(prev.activeKey, notePath)
      expandDirAndAncestors(getParentFolder(notePath))
      const shouldPush = options?.push ?? prev.activeKey === NOTES_LIST_TAB_KEY
      const next = openTab(
        prev,
        {
          key: notePath,
          label: resolveNoteLabel(notePath),
          icon: 'file-text',
          title: notePath,
        },
        { mode },
      )
      applyTabStateAndSyncUrl(next, shouldPush ? { push: true } : undefined)
      const existing = sessionsRef.current[notePath]
      if (existing === undefined || (existing.note === undefined && !existing.loading)) {
        void fetchNote(notePath)
      }
    },
    [
      applyTabStateAndSyncUrl,
      expandDirAndAncestors,
      fetchNote,
      flushEditingTabIfDirty,
      resolveNoteLabel,
    ],
  )

  const selectNote = useCallback(
    (notePath: string): void => {
      openNoteInternal(notePath, 'preview')
    },
    [openNoteInternal],
  )

  const openNotePinned = useCallback(
    (notePath: string): void => {
      openNoteInternal(notePath, 'pinned')
    },
    [openNoteInternal],
  )

  const activateTabByKey = useCallback(
    (key: string): void => {
      const prev = tabStateRef.current
      if (!prev.tabs.some((t) => t.key === key)) return
      flushEditingTabIfDirty(prev.activeKey, key)
      const next = activateTab(prev, key)
      applyTabStateAndSyncUrl(next)
      if (key !== NOTES_LIST_TAB_KEY) {
        const existing = sessionsRef.current[key]
        if (existing === undefined || (existing.note === undefined && !existing.loading)) {
          void fetchNote(key)
        }
      }
    },
    [applyTabStateAndSyncUrl, fetchNote, flushEditingTabIfDirty],
  )

  const pinTabByKey = useCallback(
    (key: string): void => {
      updateTabState((prev) => pinTab(prev, key))
    },
    [updateTabState],
  )

  const executeTabClose = useCallback(
    (req: PendingTabCloseRequest): void => {
      const prev = tabStateRef.current
      let next: TabStripState
      switch (req.kind) {
        case 'single':
          next = closeTab(prev, req.key)
          break
        case 'others':
          next = closeOtherTabs(prev, req.keepKey, { skipDirty: false })
          break
        case 'right':
          next = closeTabsToRight(prev, req.pivotKey, { skipDirty: false })
          break
        case 'all':
          next = closeAllClosableTabs(prev, { skipDirty: false })
          break
      }
      const surviving = new Set(next.tabs.map((t) => t.key))
      const closedPaths: string[] = []
      const assetsToReclaim: Array<{ notePath: string; paths: string[] }> = []
      for (const tab of prev.tabs) {
        if (!surviving.has(tab.key)) {
          closedPaths.push(tab.key)
          clearAutoSaveTimer(tab.key)
          destroyEditorForPath(tab.key)
          const stagedRemoved = consumeAssetPathsFromSessionMap(
            stagedRemovedAssetsByPathRef.current,
            tab.key,
          )
          const uploaded = consumeAssetPathsFromSessionMap(
            sessionUploadedAssetsByPathRef.current,
            tab.key,
          )
          const candidates = [...new Set([...stagedRemoved, ...uploaded])]
          if (candidates.length > 0) {
            const cur = sessionsRef.current[tab.key]
            let filtered = candidates
            if (cur?.note !== undefined) {
              const savedSegments = splitNoteSegments(cur.note.content)
              const combinedSaved =
                savedSegments.rawRecord !== undefined && savedSegments.rawRecord !== ''
                  ? `${savedSegments.body}\n\n${savedSegments.rawRecord}`
                  : savedSegments.body
              const stillReferenced = new Set(extractAllNoteAssetPaths(tab.key, combinedSaved))
              filtered = candidates.filter((p) => !stillReferenced.has(p))
            }
            if (filtered.length > 0) {
              assetsToReclaim.push({ notePath: tab.key, paths: filtered })
            }
          }
        }
      }
      if (closedPaths.length > 0) {
        const nextSessions = { ...sessionsRef.current }
        let changed = false
        for (const closedPath of closedPaths) {
          const cur = nextSessions[closedPath]
          if (cur !== undefined && (cur.editing || cur.draftContent !== (cur.note?.content ?? ''))) {
            nextSessions[closedPath] = {
              ...cur,
              editing: false,
              draftContent: cur.note?.content ?? '',
              saving: false,
              completing: false,
              saveConflict: false,
              saveError: undefined,
              initialEditFocus: null,
            }
            changed = true
          }
        }
        if (changed) {
          sessionsRef.current = nextSessions
          setSessionsByPath(nextSessions)
        }
      }
      applyTabStateAndSyncUrl(next)
      for (const item of assetsToReclaim) {
        void cleanupUnusedAssetsSilently(item.paths, item.notePath)
      }
    },
    [
      applyTabStateAndSyncUrl,
      clearAutoSaveTimer,
      destroyEditorForPath,
      cleanupUnusedAssetsSilently,
    ],
  )

  const closeWithAutoFlush = useCallback(
    async (req: PendingTabCloseRequest, dirtyKeys: string[]): Promise<void> => {
      if (dirtyKeys.length === 0) {
        executeTabClose(req)
        return
      }
      const hasKnownFailure = dirtyKeys.some((key) => {
        const sess = sessionsRef.current[key]
        return sess?.saveConflict === true || sess?.saveError !== undefined
      })
      if (hasKnownFailure) {
        setPendingClose({ ...req, dirtyCount: dirtyKeys.length })
        return
      }
      const results = await Promise.all(dirtyKeys.map((key) => flushSave(key)))
      if (!mountedRef.current) return
      const remainingDirty = dirtyKeys.filter((key, idx) => {
        if (!results[idx]) return true
        const sess = sessionsRef.current[key]
        const tab = tabStateRef.current.tabs.find((t) => t.key === key)
        return isNoteSessionDirty(sess) || tab?.dirty === true
      })
      if (remainingDirty.length === 0) {
        executeTabClose(req)
        return
      }
      setPendingClose({ ...req, dirtyCount: remainingDirty.length })
    },
    [executeTabClose, flushSave],
  )

  const requestCloseTab = useCallback(
    (key: string): void => {
      const tab = tabStateRef.current.tabs.find((t) => t.key === key)
      if (tab === undefined || tab.fixed === true) return
      const dirty = isNoteSessionDirty(sessionsRef.current[key]) || tab.dirty === true
      const req: PendingTabCloseRequest = { kind: 'single', key, dirtyCount: dirty ? 1 : 0 }
      void closeWithAutoFlush(req, dirty ? [key] : [])
    },
    [closeWithAutoFlush],
  )

  const requestCloseOtherTabs = useCallback(
    (keepKey: string): void => {
      const targets = tabStateRef.current.tabs.filter(
        (t) => t.fixed !== true && t.key !== keepKey,
      )
      if (targets.length === 0) return
      const dirtyKeys = targets
        .filter((t) => isNoteSessionDirty(sessionsRef.current[t.key]) || t.dirty === true)
        .map((t) => t.key)
      const req: PendingTabCloseRequest = {
        kind: 'others',
        keepKey,
        dirtyCount: dirtyKeys.length,
      }
      void closeWithAutoFlush(req, dirtyKeys)
    },
    [closeWithAutoFlush],
  )

  const requestCloseTabsToRight = useCallback(
    (pivotKey: string): void => {
      const idx = tabStateRef.current.tabs.findIndex((t) => t.key === pivotKey)
      if (idx === -1) return
      const targets = tabStateRef.current.tabs.filter(
        (t, i) => i > idx && t.fixed !== true,
      )
      if (targets.length === 0) return
      const dirtyKeys = targets
        .filter((t) => isNoteSessionDirty(sessionsRef.current[t.key]) || t.dirty === true)
        .map((t) => t.key)
      const req: PendingTabCloseRequest = {
        kind: 'right',
        pivotKey,
        dirtyCount: dirtyKeys.length,
      }
      void closeWithAutoFlush(req, dirtyKeys)
    },
    [closeWithAutoFlush],
  )

  const requestCloseAllTabs = useCallback((): void => {
    const targets = tabStateRef.current.tabs.filter((t) => t.fixed !== true)
    if (targets.length === 0) return
    const dirtyKeys = targets
      .filter((t) => isNoteSessionDirty(sessionsRef.current[t.key]) || t.dirty === true)
      .map((t) => t.key)
    const req: PendingTabCloseRequest = { kind: 'all', dirtyCount: dirtyKeys.length }
    void closeWithAutoFlush(req, dirtyKeys)
  }, [closeWithAutoFlush])

  const confirmPendingClose = useCallback((): void => {
    const req = pendingClose
    setPendingClose(null)
    if (req === null) return
    executeTabClose(req)
  }, [pendingClose, executeTabClose])

  const cancelPendingClose = useCallback((): void => {
    setPendingClose(null)
  }, [])

  const setTagFilter = useCallback(
    (nextTag: string): void => {
      updateParams({ tag: nextTag === '' ? undefined : nextTag })
    },
    [updateParams],
  )

  const selectTagFromNote = useCallback(
    (tag: string): void => {
      flushEditingTabIfDirty(tabStateRef.current.activeKey, NOTES_LIST_TAB_KEY)
      const nextTag = tag.trim()
      const nextTabs = activateTab(tabStateRef.current, NOTES_LIST_TAB_KEY)
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
      lastSyncedPathRef.current = ''
      const keepFolder =
        folder === '' ||
        nextTag === '' ||
        allNotes.length === 0 ||
        allNotes.some((n) => isNoteInFolder(n, folder) && n.tags.includes(nextTag))
      updateParams({
        ...(keepFolder ? {} : { folder: undefined }),
        tag: nextTag === '' ? undefined : nextTag,
        path: undefined,
      })
    },
    [allNotes, flushEditingTabIfDirty, folder, updateParams],
  )

  const setQuery = useCallback(
    (nextQuery: string): void => {
      if (nextQuery === '') {
        clearQueryPersisted()
      } else {
        setQueryPersisted(nextQuery)
      }
      const activeKey = tabStateRef.current.activeKey
      const activeSess = activeKey !== NOTES_LIST_TAB_KEY ? sessionsRef.current[activeKey] : undefined
      if (nextQuery.trim() !== '' && activeKey !== NOTES_LIST_TAB_KEY && activeSess?.editing !== true) {
        const nextTabs = activateTab(tabStateRef.current, NOTES_LIST_TAB_KEY)
        applyTabStateAndSyncUrl(nextTabs)
      }
    },
    [applyTabStateAndSyncUrl, clearQueryPersisted, setQueryPersisted],
  )

  const resetFilters = useCallback((): void => {
    clearQueryPersisted()
    if (tagFilter !== '') {
      updateParams({ tag: undefined })
    }
  }, [clearQueryPersisted, tagFilter, updateParams])

  const rescueSearchInAllNotes = useCallback((): void => {
    flushEditingTabIfDirty(tabStateRef.current.activeKey, NOTES_LIST_TAB_KEY)
    const nextTabs = activateTab(tabStateRef.current, NOTES_LIST_TAB_KEY)
    tabStateRef.current = nextTabs
    setTabState(nextTabs)
    lastSyncedPathRef.current = ''
    if (tagFilter !== '' && globalMatchesKeepingTag === 0) {
      updateParams({ folder: undefined, tag: undefined, path: undefined })
    } else {
      updateParams({ folder: undefined, path: undefined })
    }
  }, [flushEditingTabIfDirty, tagFilter, globalMatchesKeepingTag, updateParams])

  const toggleDir = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') return
      const current = persistedExpandedDirsRef.current
      if (current.includes(normalized)) {
        writeExpandedDirs(current.filter((d) => d !== normalized))
      } else {
        writeExpandedDirs([...current, normalized])
      }
    },
    [writeExpandedDirs],
  )

  const selectAllNotes = useCallback((): void => {
    flushEditingTabIfDirty(tabStateRef.current.activeKey, NOTES_LIST_TAB_KEY)
    const nextTabs = activateTab(tabStateRef.current, NOTES_LIST_TAB_KEY)
    tabStateRef.current = nextTabs
    setTabState(nextTabs)
    lastSyncedPathRef.current = ''
    if (folder === '' && selectedPath === '') return
    updateParams({
      folder: undefined,
      path: undefined,
    })
  }, [flushEditingTabIfDirty, folder, selectedPath, updateParams])

  const selectFolder = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') {
        selectAllNotes()
        return
      }
      flushEditingTabIfDirty(tabStateRef.current.activeKey, NOTES_LIST_TAB_KEY)
      expandDirAndAncestors(normalized)
      const nextTabs = activateTab(tabStateRef.current, NOTES_LIST_TAB_KEY)
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
      lastSyncedPathRef.current = ''
      if (normalized === folder && selectedPath === '') {
        return
      }
      const keepTag =
        tagFilter !== '' &&
        allNotes.some((n) => isNoteInFolder(n, normalized) && n.tags.includes(tagFilter))
      updateParams({
        folder: normalized,
        tag: keepTag ? tagFilter : undefined,
        path: undefined,
      })
    },
    [
      folder,
      selectedPath,
      tagFilter,
      allNotes,
      selectAllNotes,
      expandDirAndAncestors,
      flushEditingTabIfDirty,
      updateParams,
    ],
  )

  const refresh = useCallback((): void => {
    void fetchIndex()
    for (const notePath of keptAliveKeysRef.current) {
      if (notePath === NOTES_LIST_TAB_KEY) continue
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) continue
      if (sess?.note !== undefined || tabStateRef.current.activeKey === notePath) {
        void fetchNote(notePath, { silent: notePath !== tabStateRef.current.activeKey })
      }
    }
  }, [fetchIndex, fetchNote])

  const openAssistant = useCallback((): void => {
    const hasTopLevelHumanNotesConversation = conversations.some(
      (c) =>
        c.profileId === NOTES_CLIENT_PROFILE_ID &&
        c.parentConversationId === undefined &&
        (c.ownedBy ?? 'human') === 'human',
    )
    const target = hasTopLevelHumanNotesConversation
      ? `conversation:profile:${NOTES_CLIENT_PROFILE_ID}`
      : `agent:${NOTES_CLIENT_PROFILE_ID}`
    if (isSplit) {
      ctx.openScreen(target)
    } else {
      ctx.openSplitScreen(target)
    }
  }, [conversations, isSplit, ctx])

  const askAiForNote = useCallback(
    (notePath: string): void => {
      const sess = sessionsRef.current[notePath]
      if (sess?.editing === true) return
      const title =
        sess?.note?.title ?? allNotes.find((n) => n.path === notePath)?.title
      const trimmedTitle = title?.trim()
      ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        fileRefs: [
          {
            path: notePath,
            ...(trimmedTitle !== undefined && trimmedTitle !== '' ? { label: trimmedTitle } : {}),
          },
        ],
      })
    },
    [allNotes, ctx],
  )

  const createNote = useCallback(
    async (overrideFolder?: string): Promise<void> => {
      if (creatingRef.current) return
      creatingRef.current = true
      if (mountedRef.current) setCreating(true)

      flushEditingTabIfDirty(tabStateRef.current.activeKey)

      const targetFolder = normalizeFolderParam(overrideFolder ?? folder)
      const payload: { folder?: string } = targetFolder !== '' ? { folder: targetFolder } : {}

      selfSavesInFlightRef.current += 1
      try {
        const created = (await ctx.callAction('create', payload)) as NoteReadResult
        if (!mountedRef.current) return

        selfSaveAckTimestampsRef.current.push(Date.now())
        stagedRemovedAssetsByPathRef.current.delete(created.path)
        sessionUploadedAssetsByPathRef.current.delete(created.path)
        patchSession(created.path, () => ({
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

        expandDirAndAncestors(getParentFolder(created.path))
        const prevTabs = tabStateRef.current
        const shouldPush = prevTabs.activeKey === NOTES_LIST_TAB_KEY
        const nextTabs = openTab(
          prevTabs,
          {
            key: created.path,
            label: created.title || getNoteBasenameTitle(created.path),
            icon: 'file-text',
            title: created.path,
          },
          { mode: 'pinned' },
        )
        applyTabStateAndSyncUrl(nextTabs, shouldPush ? { push: true } : undefined)
        void fetchIndex({ silent: true })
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
      patchSession,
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
      // Entering Edit mode automatically pins a preview tab.
      updateTabState((prev) => pinTab(prev, notePath))
    },
    [patchSession, updateTabState],
  )

  const stageRemoveAssetForNote = useCallback((notePath: string, assetPath: string): void => {
    addAssetPathToSessionMap(stagedRemovedAssetsByPathRef.current, notePath, assetPath)
  }, [])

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
        const stillReferenced = new Set(extractAllNoteAssetPaths(notePath, combinedSaved))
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
        await Promise.all([fetchNote(notePath, { silent: true }), fetchIndex({ silent: true })])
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
      if (notePath === '' || notePath === NOTES_LIST_TAB_KEY) return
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
    [cleanupUnusedAssetsSilently, clearAutoSaveTimer, fetchNote],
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

  const requestDelete = useCallback(
    (target: PendingDeleteTarget | null): void => {
      const reqId = (deleteInspectReqSeqRef.current += 1)
      setPendingDelete(target)
      setDeleteOrphanAssetsChecked(true)
      if (target === null) {
        setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
        return
      }

      const existingSession = sessionsRef.current[target.path]
      if (existingSession?.note !== undefined && !existingSession.editing) {
        const combined =
          existingSession.note.rawRecord !== undefined && existingSession.note.rawRecord !== ''
            ? `${existingSession.note.body}\n\n${existingSession.note.rawRecord}`
            : existingSession.note.body
        if (extractAllNoteAssetPaths(target.path, combined).length === 0) {
          setPendingDeleteAssets({
            status: 'ready',
            orphanAssets: [],
            sharedAssets: [],
            scanComplete: true,
          })
          return
        }
      }

      setPendingDeleteAssets({
        status: 'loading',
        orphanAssets: [],
        sharedAssets: [],
        scanComplete: true,
      })

      void (async () => {
        try {
          const res = (await ctx.callAction('list_assets', {
            notePath: target.path,
            includeReferences: true,
          })) as NotesListAssetsResult
          if (deleteInspectReqSeqRef.current !== reqId) return
          const scanComplete = res.referenceScanComplete !== false
          const otherDraftAssets = collectOtherOpenDraftAssets(target.path)
          const orphanAssets: PendingDeleteAssetItem[] = []
          const sharedAssets: PendingDeleteAssetItem[] = []

          for (const asset of res.assets) {
            if (asset.existsOnDisk === false) continue
            const otherNotes = (asset.referencedBy ?? []).filter((p) => p !== target.path)
            const inOtherDraft = otherDraftAssets.has(asset.path)
            const item: PendingDeleteAssetItem = {
              path: asset.path,
              name: asset.name,
              referencedBy: otherNotes,
              inOtherDraft,
              existsOnDisk: true,
            }
            if (scanComplete && otherNotes.length === 0 && !inOtherDraft) {
              orphanAssets.push(item)
            } else {
              sharedAssets.push(item)
            }
          }

          setPendingDeleteAssets({
            status: 'ready',
            orphanAssets,
            sharedAssets,
            scanComplete,
          })
        } catch (err) {
          if (deleteInspectReqSeqRef.current !== reqId) return
          setPendingDeleteAssets({
            status: 'error',
            orphanAssets: [],
            sharedAssets: [],
            scanComplete: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })()
    },
    [ctx, collectOtherOpenDraftAssets],
  )

  const confirmDelete = useCallback((): void => {
    const target = pendingDelete
    if (target === null || pendingDeleteAssets.status === 'loading') return
    const shouldDeleteOrphans =
      deleteOrphanAssetsChecked &&
      pendingDeleteAssets.status === 'ready' &&
      pendingDeleteAssets.scanComplete &&
      pendingDeleteAssets.orphanAssets.length > 0
    const excludeAssets = shouldDeleteOrphans ? [...collectOtherOpenDraftAssets(target.path)] : []

    deleteInspectReqSeqRef.current += 1
    setPendingDelete(null)
    setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
    setDeleteOrphanAssetsChecked(true)

    void deleteAction.run(
      'delete',
      {
        path: target.path,
        ...(shouldDeleteOrphans
          ? {
              deleteOrphanAssets: true,
              ...(excludeAssets.length > 0 ? { excludeAssets } : {}),
            }
          : {}),
      },
      {
        key: 'delete',
        onSuccess: (rawResult) => {
          const res = (rawResult ?? {}) as Partial<NoteDeleteResult>
          const deletedAssets = Array.isArray(res.deletedAssets) ? res.deletedAssets : []
          for (const assetPath of deletedAssets) {
            assetCache.evict(assetPath)
          }
          stagedRemovedAssetsByPathRef.current.delete(target.path)
          sessionUploadedAssetsByPathRef.current.delete(target.path)
          clearAutoSaveTimer(target.path)
          ctx.notify(notesDeletedNotice(target.title, locale, deletedAssets.length), 'info')
          destroyEditorForPath(target.path)
          const nextTabs = closeTab(tabStateRef.current, target.path)
          applyTabStateAndSyncUrl(nextTabs)
          void fetchIndex({ silent: true })
        },
        onError: (message) => {
          ctx.notify(message, 'error')
        },
      },
    )
  }, [
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    collectOtherOpenDraftAssets,
    deleteAction,
    assetCache,
    clearAutoSaveTimer,
    ctx,
    locale,
    destroyEditorForPath,
    applyTabStateAndSyncUrl,
    fetchIndex,
  ])

  const downloadAsset = useCallback(
    async (assetPath: string, filename?: string): Promise<void> => {
      try {
        await downloadVaultAsset(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          assetPath,
          filename,
        )
      } catch (err) {
        ctx.notify(notesAssetDownloadFailed(err, locale), 'error')
      }
    },
    [ctx, locale],
  )

  const uploadAssetForNote = useCallback(
    async (notePath: string, file: File): Promise<UploadedVaultAsset> => {
      try {
        const uploaded = await uploadVaultAssetFile(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          file,
          notePath,
        )
        addAssetPathToSessionMap(sessionUploadedAssetsByPathRef.current, notePath, uploaded.path)
        return uploaded
      } catch (err) {
        ctx.notify(notesAssetUploadFailed(err, locale), 'error')
        throw err
      }
    },
    [ctx, locale],
  )

  const resolveImageFnCacheRef = useRef<
    Map<string, NonNullable<MarkdownViewProps['resolveImage']>>
  >(new Map())

  // Clear cached per-note image resolver closures if assetCache instance changes.
  useEffect(() => {
    resolveImageFnCacheRef.current.clear()
  }, [assetCache])

  const getResolveImageForNote = useCallback(
    (notePath: string): NonNullable<MarkdownViewProps['resolveImage']> => {
      let cached = resolveImageFnCacheRef.current.get(notePath)
      if (cached === undefined) {
        cached = async (src: string, signal: AbortSignal) => {
          const assetPath = resolveRelativeAssetPath(notePath, src)
          if (assetPath === null) return null
          const acquired = await assetCache.acquire(assetPath, signal)
          if (acquired === null) return null
          return {
            url: acquired.url,
            mime: acquired.mime,
            dispose: acquired.release,
          }
        }
        resolveImageFnCacheRef.current.set(notePath, cached)
      }
      return cached
    },
    [assetCache],
  )

  const handleMarkdownLinkClick = useCallback(
    (notePath: string, href: string, event: MouseEvent<HTMLAnchorElement>): void => {
      const resolvedNote = resolveRelativeNotePath(notePath, href)
      if (resolvedNote !== null) {
        event.preventDefault()
        if (resolvedNote === notePath) return
        openNoteInternal(resolvedNote, 'preview', { push: true })
        return
      }

      const resolvedAsset = resolveRelativeAssetPath(notePath, href)
      if (resolvedAsset !== null) {
        event.preventDefault()
        void downloadAsset(resolvedAsset)
      }
    },
    [openNoteInternal, downloadAsset],
  )

  const activeTabKey = tabState.activeKey
  const activeNotePath = activeTabKey === NOTES_LIST_TAB_KEY ? '' : activeTabKey
  const activeSession = activeNotePath !== '' ? sessionsByPath[activeNotePath] : undefined
  const activeIsDirty = isNoteSessionDirty(activeSession)

  return {
    locale,
    isSplit,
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
    deleting: deleteAction.pending && deleteAction.pendingKey === 'delete',
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked,
    pendingClose,
    setTagFilter,
    selectTagFromNote,
    setQuery,
    resetFilters,
    rescueSearchInAllNotes,
    toggleDir,
    selectAllNotes,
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
    refresh,
    openAssistant,
    askAiForNote,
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
