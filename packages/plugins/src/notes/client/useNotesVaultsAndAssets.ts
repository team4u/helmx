/**
 * Consolidated Vaults, Index, Assets & List View State domain hook for `builtin:notes`.
 * Unifies vault switching/CRUD, SWR vault index loading & tab pruning, authenticated
 * asset blob caching/upload/download/cleanup, and persisted sidebar/list view filters.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import { useHostNodes, usePluginDoc, type MarkdownViewProps } from '@helmx/plugin-client'
import {
  pruneTabs,
  resolveLocalizedText,
  updateTabMeta,
  useKeepAliveCleanup,
  usePersistedState,
  type TabStripState,
} from '@helmx/ui'
import {
  NOTES_CLIENT_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID,
  buildClientNotesListTarget,
  collectAncestorDirPaths,
  getNoteBasenameTitle,
  getParentFolder,
  isNoteInFolder,
  makeNoteTabKey,
  normalizeClientVaultId,
  normalizeFolderParam,
  parseNoteTabKey,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  readClientVaultSources,
  sanitizeExpandedNoteDirs,
  stringArraysEqual,
  vaultActionParam,
  type NoteSummary,
  type NotesIndexResult,
  type NotesVaultInfo,
} from './models.ts'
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
  notesAssetDownloadFailed,
  notesAssetUploadFailed,
  notesVaultAutoCommitNotice,
  notesVaultLinkedNotice,
  notesVaultRenamedNotice,
  notesVaultUnlinkedNotice,
} from './copy.ts'
import type { NoteTabSession } from './note-session.ts'
import {
  clearNotesVaultIndexOfflineState,
  ensureNotesVaultIndex,
  ensureNotesVaults,
  getCachedVaultIndex,
  getCachedVaultsSnapshot,
  getNotesCacheVersion,
  invalidateNotesVaultIndex,
  subscribeNotesCache,
} from './notes-cache.ts'

export function addAssetPathToSessionMap(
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

export function consumeAssetPathsFromSessionMap(
  map: Map<string, Set<string>>,
  notePath: string,
): string[] {
  const set = map.get(notePath)
  if (set === undefined) return []
  map.delete(notePath)
  return [...set]
}

export interface UseNotesVaultsAndAssetsInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  isSplit: boolean
  mountedRef: RefObject<boolean>
  metaRev: number
  activeVaultId: string
  activeVaultIdRef: RefObject<string>
  folder: string
  selectedPath: string
  tagFilter: string
  setPersistedVaultId: (v: string) => void
  clearPersistedVaultId: () => void
  updateParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
  tabStateRef: RefObject<TabStripState>
  tabStateByVaultRef: RefObject<Map<string, TabStripState>>
  setTabState: Dispatch<SetStateAction<TabStripState>>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  lastSyncedPathRef: RefObject<string>
  syncUrlPathRef: RefObject<(nextPath: string, options?: { push?: boolean }) => void>
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  flushEditingTabIfDirtyRef: RefObject<(notePath: string, nextKey?: string) => void>
}

export interface NotesVaultsAndAssetsApi {
  // Vaults
  vaults: NotesVaultInfo[]
  vaultsRef: RefObject<NotesVaultInfo[]>
  vaultLabels: Readonly<Record<string, string>>
  activeVaultInfo: NotesVaultInfo | undefined
  activeVaultNodeId: string
  activeVaultOffline: boolean
  fetchVaults: (opts?: { force?: boolean }) => Promise<void>
  selectVault: (vaultId: string) => void
  addVault: (input: { nodeId?: string; path: string; label?: string; autoCommit?: boolean }) => Promise<NotesVaultInfo>
  renameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  setVaultAutoCommit: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  removeVault: (id: string) => Promise<void>
  // Index
  index: NotesIndexResult | undefined
  allNotes: NoteSummary[]
  summaryByPath: ReadonlyMap<string, NoteSummary>
  resolveNoteLabel: (tabKey: string) => string
  initialLoading: boolean
  refreshing: boolean
  indexError: string | undefined
  clearIndexOfflineState: (vaultId: string) => void
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
  // Assets
  assetCache: VaultAssetBlobCache
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  collectOtherOpenDraftAssets: (excludeTabKey: string) => Set<string>
  cleanupUnusedAssetsSilently: (candidates: Iterable<string>, excludeTabKey: string) => Promise<number>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  uploadAssetForNote: (tabKey: string, file: File) => Promise<UploadedVaultAsset>
  stageRemoveAssetForNote: (tabKey: string, assetPath: string) => void
  getResolveImageForNote: (tabKey: string) => NonNullable<MarkdownViewProps['resolveImage']>
  // List view state
  query: string
  expandedDirs: ReadonlySet<string>
  persistedExpandedDirsRef: RefObject<string[]>
  writeExpandedDirs: (nextDirs: readonly string[]) => void
  expandDirAndAncestors: (dirPath: string) => void
  toggleDir: (dirPath: string) => void
  setTagFilter: (nextTag: string) => void
  selectTagFromNote: (tag: string) => void
  setQuery: (nextQuery: string) => void
  resetFilters: () => void
  selectAllNotes: () => void
  showListView: () => void
  selectFolder: (dirPath: string) => void
}

export function useNotesVaultsAndAssets(input: UseNotesVaultsAndAssetsInput): NotesVaultsAndAssetsApi {
  const {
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
  } = input

  const isMultiDocNoteTab = multiDocHosted && selectedPath !== ''
  const metaRevRef = useRef(metaRev)
  metaRevRef.current = metaRev

  // Shared SWR cache subscription for both vaults and active vault index.
  const cacheVersion = useSyncExternalStore(subscribeNotesCache, getNotesCacheVersion, getNotesCacheVersion)
  const cachedEntry = useMemo(() => {
    void cacheVersion
    return getCachedVaultIndex(activeVaultId)
  }, [cacheVersion, activeVaultId])
  const cachedVaults = useMemo(() => {
    void cacheVersion
    return getCachedVaultsSnapshot()
  }, [cacheVersion])

  const index = cachedEntry?.data
  const indexError = cachedEntry?.error
  const indexNodeOffline = cachedEntry?.nodeOffline ?? false
  const initialLoading = cachedEntry === undefined

  // --- Index loading & inner-tab reconciliation ---
  const [refreshing, setRefreshing] = useState(false)
  const indexReqSeqRef = useRef(0)
  const lastReconciledIndexRef = useRef<{ vaultId: string; data: NotesIndexResult } | null>(null)

  const reconcileInnerTabs = useCallback(
    (targetVaultId: string, res: NotesIndexResult): void => {
      if (multiDocHosted || targetVaultId !== activeVaultIdRef.current) return
      const validKeys = new Set(res.notes.map((n) => makeNoteTabKey(targetVaultId, n.path)))
      for (const [k, sess] of Object.entries(sessionsRef.current)) {
        if (sess.editing && sess.vaultId === targetVaultId) validKeys.add(k)
      }
      const titleMap = new Map(res.notes.map((n) => [makeNoteTabKey(targetVaultId, n.path), n.title] as const))
      const prevTabs = tabStateRef.current
      let nextTabs = pruneTabs(prevTabs, validKeys, { keepDirty: true })
      if (prevTabs.activeKey === '' && nextTabs.activeKey !== '') nextTabs = { ...nextTabs, activeKey: '' }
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
          syncUrlPathRef.current(nextTabs.activeKey === '' ? '' : parseNoteTabKey(nextTabs.activeKey).relPath)
        }
      }
    },
    [multiDocHosted, activeVaultIdRef, sessionsRef, tabStateRef, setTabState, syncUrlPathRef],
  )

  useEffect(() => {
    if (multiDocHosted || index === undefined) return
    const prev = lastReconciledIndexRef.current
    if (prev !== null && prev.vaultId === activeVaultId && prev.data === index) return
    lastReconciledIndexRef.current = { vaultId: activeVaultId, data: index }
    reconcileInnerTabs(activeVaultId, index)
  }, [multiDocHosted, activeVaultId, index, reconcileInnerTabs])

  const fetchIndex = useCallback(
    async (opts: { silent?: boolean; vaultId?: string; force?: boolean } = {}): Promise<void> => {
      const targetVaultId = opts.vaultId ?? activeVaultIdRef.current
      const reqId = (indexReqSeqRef.current += 1)
      if (opts.silent !== true) setRefreshing(true)
      try {
        const entry = await ensureNotesVaultIndex(ctx, targetVaultId, {
          metaRev: metaRevRef.current,
          force: opts.force === true,
        })
        if (reqId !== indexReqSeqRef.current || targetVaultId !== activeVaultIdRef.current) return
        if (entry.data !== undefined && !multiDocHosted) {
          lastReconciledIndexRef.current = { vaultId: targetVaultId, data: entry.data }
          reconcileInnerTabs(targetVaultId, entry.data)
        }
      } finally {
        if (reqId === indexReqSeqRef.current) setRefreshing(false)
      }
    },
    [ctx, activeVaultIdRef, multiDocHosted, reconcileInnerTabs],
  )

  useEffect(() => {
    void fetchIndex({ vaultId: activeVaultId })
  }, [fetchIndex, activeVaultId])

  const clearIndexOfflineState = useCallback((vaultId: string): void => {
    clearNotesVaultIndexOfflineState(vaultId)
  }, [])

  // --- Vault list & mutations ---
  const hostNodes = useHostNodes()
  const rawSourcesDoc = usePluginDoc(NOTES_CLIENT_SOURCES_DOC)
  const docVaultSources = useMemo(() => readClientVaultSources(rawSourcesDoc), [rawSourcesDoc])
  const sourcesKey = useMemo(() => JSON.stringify(docVaultSources), [docVaultSources])
  const sourcesKeyRef = useRef(sourcesKey)
  sourcesKeyRef.current = sourcesKey

  const defaultVaultDir = index?.vaultDir ?? ''
  const vaults = useMemo<NotesVaultInfo[]>(() => {
    const nodeOnlineMap = new Map<string, boolean>()
    if (Array.isArray(hostNodes)) {
      for (const n of hostNodes) nodeOnlineMap.set(n.id, n.online)
    }
    const resolveOnline = (nodeId: string, fallbackOnline: boolean): boolean =>
      nodeId === 'local' ? true : (nodeOnlineMap.get(nodeId) ?? fallbackOnline)

    if (cachedVaults.vaults !== null && cachedVaults.vaults.length > 0) {
      return cachedVaults.vaults.map((v) => {
        const nodeId = typeof v.nodeId === 'string' && v.nodeId.trim() !== '' ? v.nodeId : 'local'
        return { ...v, nodeId, online: resolveOnline(nodeId, v.online !== false), autoCommit: v.isDefault || v.autoCommit === true }
      })
    }
    return [
      {
        id: NOTES_DEFAULT_VAULT_ID,
        label: 'Default Vault',
        nodeId: 'local',
        path: activeVaultId === NOTES_DEFAULT_VAULT_ID ? defaultVaultDir : '',
        isDefault: true,
        exists: true,
        online: true,
        autoCommit: true,
      },
      ...docVaultSources.map((src) => ({
        ...src,
        isDefault: false,
        exists: true,
        online: resolveOnline(src.nodeId, true),
        autoCommit: src.autoCommit === true,
      })),
    ]
  }, [cachedVaults.vaults, docVaultSources, activeVaultId, defaultVaultDir, hostNodes])

  const vaultsRef = useRef(vaults)
  vaultsRef.current = vaults
  const activeVaultInfo = useMemo(() => vaults.find((v) => v.id === activeVaultId), [vaults, activeVaultId])
  const activeVaultNodeId = activeVaultInfo?.nodeId ?? 'local'
  const activeVaultOffline = (activeVaultInfo !== undefined && activeVaultInfo.online === false) || indexNodeOffline
  const vaultLabels = useMemo<Readonly<Record<string, string>>>(() => {
    const map: Record<string, string> = {}
    for (const v of vaults) {
      map[v.id] = v.isDefault ? resolveLocalizedText(NOTES_COPY.defaultVaultLabel, locale) : v.label
    }
    return map
  }, [vaults, locale])

  const fetchVaults = useCallback(
    async (opts?: { force?: boolean }): Promise<void> => {
      await ensureNotesVaults(ctx, {
        metaRev: metaRevRef.current,
        sourcesKey: sourcesKeyRef.current,
        force: opts?.force === true,
      })
    },
    [ctx],
  )

  useEffect(() => {
    void fetchVaults()
  }, [fetchVaults, sourcesKey])

  useEffect(() => {
    if (!cachedVaults.loaded || activeVaultId === NOTES_DEFAULT_VAULT_ID) return
    if (vaults.some((v) => v.id === activeVaultId)) return
    clearPersistedVaultId()
    updateParams({ vault: undefined, folder: undefined, tag: undefined, path: undefined })
  }, [vaults, cachedVaults.loaded, activeVaultId, clearPersistedVaultId, updateParams])

  const selectVault = useCallback(
    (nextVaultId: string): void => {
      const normalized = normalizeClientVaultId(nextVaultId)
      if (normalized === activeVaultIdRef.current) return
      flushEditingTabIfDirtyRef.current(tabStateRef.current.activeKey)
      if (!isSplit) {
        if (normalized === NOTES_DEFAULT_VAULT_ID) clearPersistedVaultId()
        else setPersistedVaultId(normalized)
      }
      if (isMultiDocNoteTab) {
        ctx.openScreen(buildClientNotesListTarget(normalized), { history: 'push' })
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
    [activeVaultIdRef, clearPersistedVaultId, ctx, flushEditingTabIfDirtyRef, isMultiDocNoteTab, isSplit, lastSyncedPathRef, setPersistedVaultId, tabStateRef, updateParams],
  )

  const addVault = useCallback(
    async (spec: { nodeId?: string; path: string; label?: string; autoCommit?: boolean }): Promise<NotesVaultInfo> => {
      const cleanNodeId = spec.nodeId?.trim()
      const created = (await ctx.callAction('add_vault', {
        path: spec.path,
        ...(cleanNodeId && cleanNodeId !== 'local' ? { nodeId: cleanNodeId } : {}),
        ...(spec.label?.trim() ? { label: spec.label.trim() } : {}),
        ...(spec.autoCommit === true ? { autoCommit: true } : {}),
      })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) {
        ctx.notify(notesVaultLinkedNotice(created.label, locale), 'info')
        selectVault(created.id)
      }
      return created
    },
    [ctx, fetchVaults, locale, mountedRef, selectVault],
  )

  const renameVault = useCallback(
    async (id: string, label: string): Promise<NotesVaultInfo> => {
      const updated = (await ctx.callAction('update_vault', { id, label })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) ctx.notify(notesVaultRenamedNotice(updated.label, locale), 'info')
      return updated
    },
    [ctx, fetchVaults, locale, mountedRef],
  )

  const setVaultAutoCommit = useCallback(
    async (id: string, autoCommit: boolean): Promise<NotesVaultInfo> => {
      const updated = (await ctx.callAction('update_vault', { id, autoCommit })) as NotesVaultInfo
      await fetchVaults({ force: true })
      if (mountedRef.current) ctx.notify(notesVaultAutoCommitNotice(updated.label, updated.autoCommit, locale), 'info')
      return updated
    },
    [ctx, fetchVaults, locale, mountedRef],
  )

  const removeVault = useCallback(
    async (id: string): Promise<void> => {
      const existing = vaultsRef.current.find((v) => v.id === id)
      await ctx.callAction('remove_vault', { id })
      invalidateNotesVaultIndex(id)
      tabStateByVaultRef.current.delete(id)
      if (activeVaultIdRef.current === id) selectVault(NOTES_DEFAULT_VAULT_ID)
      await fetchVaults({ force: true })
      if (mountedRef.current) ctx.notify(notesVaultUnlinkedNotice(existing?.label ?? id, locale), 'info')
    },
    [ctx, fetchVaults, locale, mountedRef, tabStateByVaultRef, activeVaultIdRef, selectVault],
  )

  // --- Note summaries & label resolution ---
  const allNotes = useMemo(() => index?.notes ?? [], [index])
  const summaryByPath = useMemo(() => new Map(allNotes.map((item) => [item.path, item] as const)), [allNotes])
  const summaryByPathRef = useRef(summaryByPath)
  summaryByPathRef.current = summaryByPath

  const resolveNoteLabel = useCallback(
    (tabKey: string): string => {
      const sessionTitle = sessionsRef.current[tabKey]?.note?.title
      if (sessionTitle) return sessionTitle
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      if (vaultId === activeVaultIdRef.current) {
        const summaryTitle = summaryByPathRef.current.get(relPath)?.title
        if (summaryTitle) return summaryTitle
      }
      return getNoteBasenameTitle(relPath)
    },
    [activeVaultIdRef, sessionsRef],
  )

  // --- Vault assets & authenticated blob cache ---
  const assetCache = useMemo(
    () => new VaultAssetBlobCache((routePath, init) => ctx.fetchRoute(routePath, init)),
    [ctx],
  )
  const prevAssetCacheRef = useRef(assetCache)
  useEffect(() => {
    if (prevAssetCacheRef.current !== assetCache) {
      prevAssetCacheRef.current.disposeAll()
      prevAssetCacheRef.current = assetCache
    }
  }, [assetCache])
  useKeepAliveCleanup(() => {
    if (prevAssetCacheRef.current !== assetCache) {
      prevAssetCacheRef.current.disposeAll()
      prevAssetCacheRef.current = assetCache
    }
    assetCache.disposeAll()
  })

  const stagedRemovedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())
  const sessionUploadedAssetsByPathRef = useRef<Map<string, Set<string>>>(new Map())

  const collectOtherOpenDraftAssets = useCallback(
    (excludeTabKey: string): Set<string> => {
      const { vaultId: targetVaultId } = parseNoteTabKey(excludeTabKey)
      const used = new Set<string>()
      for (const tab of tabStateRef.current.tabs) {
        if (tab.fixed === true || tab.key === excludeTabKey) continue
        const parsed = parseNoteTabKey(tab.key)
        if (parsed.vaultId !== targetVaultId) continue
        const sess = sessionsRef.current[tab.key]
        if (sess?.editing !== true) continue
        for (const assetPath of extractAllNoteAssetPaths(parsed.relPath, sess.draftContent)) used.add(assetPath)
      }
      return used
    },
    [tabStateRef, sessionsRef],
  )

  const cleanupUnusedAssetsSilently = useCallback(
    async (candidates: Iterable<string>, excludeTabKey: string): Promise<number> => {
      const unique = [...new Set(candidates)].filter(Boolean)
      if (unique.length === 0) return 0
      const { vaultId } = parseNoteTabKey(excludeTabKey)
      const otherDraftAssets = collectOtherOpenDraftAssets(excludeTabKey)
      let deletedCount = 0
      for (const assetPath of unique) {
        if (otherDraftAssets.has(assetPath)) continue
        try {
          await ctx.callAction('delete_asset', { ...vaultActionParam(vaultId), path: assetPath })
          assetCache.evict(assetPath, vaultId)
          deletedCount += 1
        } catch {
          // 409 notes_asset_in_use / 404 safely preserve the asset on disk.
        }
      }
      return deletedCount
    },
    [ctx, assetCache, collectOtherOpenDraftAssets],
  )

  const stageRemoveAssetForNote = useCallback((notePath: string, assetPath: string): void => {
    addAssetPathToSessionMap(stagedRemovedAssetsByPathRef.current, notePath, assetPath)
  }, [])

  const downloadAsset = useCallback(
    async (assetPath: string, filename?: string, vaultId?: string): Promise<void> => {
      try {
        await downloadVaultAsset(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          assetPath,
          filename,
          vaultId ?? activeVaultIdRef.current,
        )
      } catch (err) {
        ctx.notify(notesAssetDownloadFailed(err, locale), 'error')
      }
    },
    [ctx, locale, activeVaultIdRef],
  )

  const uploadAssetForNote = useCallback(
    async (tabKey: string, file: File): Promise<UploadedVaultAsset> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      try {
        const uploaded = await uploadVaultAssetFile(
          (routePath, init) => ctx.fetchRoute(routePath, init),
          file,
          relPath,
          vaultId,
        )
        addAssetPathToSessionMap(sessionUploadedAssetsByPathRef.current, tabKey, uploaded.path)
        return uploaded
      } catch (err) {
        ctx.notify(notesAssetUploadFailed(err, locale), 'error')
        throw err
      }
    },
    [ctx, locale],
  )

  const resolveImageFnCacheRef = useRef<Map<string, NonNullable<MarkdownViewProps['resolveImage']>>>(new Map())
  useEffect(() => {
    resolveImageFnCacheRef.current.clear()
  }, [assetCache])

  const getResolveImageForNote = useCallback(
    (tabKey: string): NonNullable<MarkdownViewProps['resolveImage']> => {
      let cached = resolveImageFnCacheRef.current.get(tabKey)
      if (cached === undefined) {
        const { vaultId, relPath } = parseNoteTabKey(tabKey)
        const allowAnyVaultFolder = vaultId !== NOTES_DEFAULT_VAULT_ID
        cached = async (src: string, signal: AbortSignal) => {
          const assetPath = resolveRelativeAssetPath(relPath, src, { allowAnyVaultFolder })
          if (assetPath === null) return null
          const acquired = await assetCache.acquire(assetPath, signal, vaultId)
          return acquired ? { url: acquired.url, mime: acquired.mime, dispose: acquired.release } : null
        }
        resolveImageFnCacheRef.current.set(tabKey, cached)
      }
      return cached
    },
    [assetCache],
  )

  // --- Sidebar / list view persisted state & folder/tag navigation ---
  const [persistedExpandedDirs, setPersistedExpandedDirs, clearPersistedExpandedDirs] = usePersistedState<string[]>(
    'expanded-dirs',
    () => sanitizeExpandedNoteDirs([...collectAncestorDirPaths(folder), ...collectAncestorDirPaths(getParentFolder(selectedPath))]),
    { tier: 'local', enabled: !isSplit, parse: parsePersistedExpandedNoteDirs },
  )
  const [query, setQueryPersisted, clearQueryPersisted] = usePersistedState<string>('search-query', '', {
    tier: 'session',
    enabled: !isSplit,
    parse: parsePersistedNoteSearchQuery,
  })

  const persistedExpandedDirsRef = useRef(persistedExpandedDirs)
  persistedExpandedDirsRef.current = persistedExpandedDirs
  const expandedDirs = useMemo<ReadonlySet<string>>(() => new Set(persistedExpandedDirs), [persistedExpandedDirs])

  const writeExpandedDirs = useCallback(
    (nextDirs: readonly string[]): void => {
      const clean = sanitizeExpandedNoteDirs(nextDirs)
      if (stringArraysEqual(clean, persistedExpandedDirsRef.current)) return
      persistedExpandedDirsRef.current = clean
      if (clean.length === 0) clearPersistedExpandedDirs()
      else setPersistedExpandedDirs(clean)
    },
    [setPersistedExpandedDirs, clearPersistedExpandedDirs],
  )

  const expandDirAndAncestors = useCallback(
    (dirPath: string): void => {
      const ancestors = collectAncestorDirPaths(dirPath)
      if (ancestors.length === 0) return
      const current = persistedExpandedDirsRef.current
      const existing = new Set(current)
      const added = ancestors.filter((a) => !existing.has(a))
      if (added.length > 0) writeExpandedDirs([...current, ...added])
    },
    [writeExpandedDirs],
  )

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

  const deactivateActiveTabForList = useCallback((): void => {
    if (tabStateRef.current.activeKey !== '') {
      const nextTabs: TabStripState = { ...tabStateRef.current, activeKey: '' }
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
    }
    lastSyncedPathRef.current = ''
  }, [lastSyncedPathRef, setTabState, tabStateRef])

  const setTagFilter = useCallback(
    (nextTag: string): void => {
      updateParams({ tag: nextTag === '' ? undefined : nextTag })
    },
    [updateParams],
  )

  const selectTagFromNote = useCallback(
    (tag: string): void => {
      flushEditingTabIfDirtyRef.current(tabStateRef.current.activeKey, '')
      const nextTag = tag.trim()
      if (isMultiDocNoteTab) {
        ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current, nextTag ? { tag: nextTag } : undefined), {
          history: 'push',
        })
        return
      }
      deactivateActiveTabForList()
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
    [activeVaultIdRef, allNotes, ctx, deactivateActiveTabForList, flushEditingTabIfDirtyRef, folder, isMultiDocNoteTab, tabStateRef, updateParams],
  )

  const setQuery = useCallback(
    (nextQuery: string): void => {
      if (nextQuery === '') clearQueryPersisted()
      else setQueryPersisted(nextQuery)
      if (multiDocHosted) return
      const activeKey = tabStateRef.current.activeKey
      const activeSess = activeKey !== '' ? sessionsRef.current[activeKey] : undefined
      if (nextQuery.trim() !== '' && activeKey !== '' && activeSess?.editing !== true) {
        applyTabStateAndSyncUrl({ ...tabStateRef.current, activeKey: '' })
      }
    },
    [applyTabStateAndSyncUrl, clearQueryPersisted, multiDocHosted, sessionsRef, setQueryPersisted, tabStateRef],
  )

  const resetFilters = useCallback((): void => {
    clearQueryPersisted()
    if (tagFilter !== '') updateParams({ tag: undefined })
  }, [clearQueryPersisted, tagFilter, updateParams])

  const toggleDir = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') return
      const current = persistedExpandedDirsRef.current
      writeExpandedDirs(current.includes(normalized) ? current.filter((d) => d !== normalized) : [...current, normalized])
    },
    [writeExpandedDirs],
  )

  const showListView = useCallback((): void => {
    flushEditingTabIfDirtyRef.current(tabStateRef.current.activeKey, '')
    if (isMultiDocNoteTab) {
      ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current), { history: 'push' })
      return
    }
    if (tabStateRef.current.activeKey === '') return
    applyTabStateAndSyncUrl({ ...tabStateRef.current, activeKey: '' })
  }, [activeVaultIdRef, applyTabStateAndSyncUrl, ctx, flushEditingTabIfDirtyRef, isMultiDocNoteTab, tabStateRef])

  const selectAllNotes = useCallback((): void => {
    flushEditingTabIfDirtyRef.current(tabStateRef.current.activeKey, '')
    if (isMultiDocNoteTab) {
      ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current), { history: 'push' })
      return
    }
    deactivateActiveTabForList()
    if (folder === '' && selectedPath === '') return
    updateParams({ folder: undefined, path: undefined })
  }, [activeVaultIdRef, ctx, deactivateActiveTabForList, flushEditingTabIfDirtyRef, folder, isMultiDocNoteTab, selectedPath, tabStateRef, updateParams])

  const selectFolder = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') {
        selectAllNotes()
        return
      }
      flushEditingTabIfDirtyRef.current(tabStateRef.current.activeKey, '')
      expandDirAndAncestors(normalized)
      if (isMultiDocNoteTab) {
        ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current, { folder: normalized }), { history: 'push' })
        return
      }
      deactivateActiveTabForList()
      if (normalized === folder && selectedPath === '') return
      const keepTag =
        tagFilter !== '' && allNotes.some((n) => isNoteInFolder(n, normalized) && n.tags.includes(tagFilter))
      updateParams({ folder: normalized, tag: keepTag ? tagFilter : undefined, path: undefined })
    },
    [activeVaultIdRef, allNotes, ctx, deactivateActiveTabForList, expandDirAndAncestors, flushEditingTabIfDirtyRef, folder, isMultiDocNoteTab, selectAllNotes, selectedPath, tabStateRef, tagFilter, updateParams],
  )

  return {
    vaults,
    vaultsRef,
    vaultLabels,
    activeVaultInfo,
    activeVaultNodeId,
    activeVaultOffline,
    fetchVaults,
    selectVault,
    addVault,
    renameVault,
    setVaultAutoCommit,
    removeVault,
    index,
    allNotes,
    summaryByPath,
    resolveNoteLabel,
    initialLoading,
    refreshing,
    indexError,
    clearIndexOfflineState,
    fetchIndex,
    assetCache,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
    collectOtherOpenDraftAssets,
    cleanupUnusedAssetsSilently,
    downloadAsset,
    uploadAssetForNote,
    stageRemoveAssetForNote,
    getResolveImageForNote,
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
  }
}
