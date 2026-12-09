/**
 * Consolidated Note Tab Lifecycle domain hook for `builtin:notes`.
 * Unifies multi-tab navigation (`useScreenTabHost` + inner `TabStrip` + in-note link
 * resolution), dirty-tab close auto-flush & confirmation, and note deletion with
 * orphan-asset inspection/cleanup.
 */
import { useCallback, useRef, useState, type Dispatch, type MouseEvent, type RefObject, type SetStateAction } from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import { usePluginAction } from '@helmx/plugin-client'
import {
  activateTab,
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  openTab,
  pinTab,
  reorderTab,
  type TabStripState,
} from '@helmx/ui'
import {
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  getParentFolder,
  makeNoteTabKey,
  parseNoteTabKey,
  parseNotesDeepLinkHref,
  resolveRelativeNotePath,
  vaultActionParam,
  type NoteDeleteResult,
  type NotesListAssetsResult,
} from './models.ts'
import { extractAllNoteAssetPaths, resolveRelativeAssetPath, type VaultAssetBlobCache } from './asset-cache.ts'
import { notesActionFailed, notesDeletedNotice } from './copy.ts'
import { splitNoteSegments } from './note-segments.ts'
import { hasPendingTitleRename, isNoteSessionDirty, type NoteTabSession } from './note-session.ts'
import { invalidateNotesVaultIndex } from './notes-cache.ts'
import { consumeAssetPathsFromSessionMap } from './useNotesVaultsAndAssets.ts'

export type PendingTabCloseRequest =
  | { kind: 'single'; key: string; dirtyCount: number }
  | { kind: 'others'; keepKey: string; dirtyCount: number }
  | { kind: 'right'; pivotKey: string; dirtyCount: number }
  | { kind: 'all'; dirtyCount: number }

export interface PendingDeleteTarget {
  vaultId?: string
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

export interface UseNoteTabLifecycleInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  pinHostTab?: () => void
  closeHostTab?: (options?: { force?: boolean }) => void
  mountedRef: RefObject<boolean>
  activeVaultIdRef: RefObject<string>
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  setSessionsByPath: Dispatch<SetStateAction<Record<string, NoteTabSession>>>
  updateTabState: (updater: (prev: TabStripState) => TabStripState) => void
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  updateParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
  resolveNoteLabel: (tabKey: string) => string
  expandDirAndAncestors: (dirPath: string) => void
  fetchNote: (tabKey: string, opts?: { silent?: boolean; forceResetDraft?: boolean }) => Promise<void>
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
  flushSave: (notePath: string) => Promise<boolean>
  commitTitleRename: (
    tabKey: string,
    options?: { keepEditing?: boolean; nextFocus?: 'title' | 'body' | null; skipNavigation?: boolean },
  ) => Promise<string | null>
  clearAutoSaveTimer: (notePath: string) => void
  flushEditingTabIfDirty: (notePath: string, nextKey?: string) => void
  assetCache: VaultAssetBlobCache
  collectOtherOpenDraftAssets: (excludeTabKey: string) => Set<string>
  cleanupUnusedAssetsSilently: (candidates: Iterable<string>, excludeTabKey: string) => Promise<number>
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
}

export interface NoteTabLifecycleApi {
  selectNote: (notePath: string) => void
  openNotePinned: (notePath: string) => void
  activateTabByKey: (key: string) => void
  pinTabByKey: (key: string) => void
  reorderTabByKey: (fromKey: string, toIndex: number) => void
  openNoteTarget: (vaultId: string, relPath: string) => void
  handleMarkdownLinkClick: (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>) => void
  pendingClose: PendingTabCloseRequest | null
  requestCloseTab: (key: string) => void
  requestCloseOtherTabs: (keepKey: string) => void
  requestCloseTabsToRight: (pivotKey: string) => void
  requestCloseAllTabs: () => void
  confirmPendingClose: () => void
  cancelPendingClose: () => void
  handleBeforeHostTabClose: () => Promise<boolean>
  deleting: boolean
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  setDeleteOrphanAssetsChecked: (checked: boolean) => void
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
}

export function useNoteTabLifecycle(input: UseNoteTabLifecycleInput): NoteTabLifecycleApi {
  const {
    ctx,
    locale,
    multiDocHosted,
    pinHostTab,
    closeHostTab,
    mountedRef,
    activeVaultIdRef,
    tabStateRef,
    sessionsRef,
    setSessionsByPath,
    updateTabState,
    applyTabStateAndSyncUrl,
    updateParams,
    resolveNoteLabel,
    expandDirAndAncestors,
    fetchNote,
    fetchIndex,
    flushSave,
    commitTitleRename,
    clearAutoSaveTimer,
    flushEditingTabIfDirty,
    assetCache,
    collectOtherOpenDraftAssets,
    cleanupUnusedAssetsSilently,
    downloadAsset,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
  } = input

  // --- Tab navigation & in-note link handling ---
  const openNoteInternal = useCallback(
    (notePath: string, mode: 'preview' | 'pinned', options?: { push?: boolean }): void => {
      if (notePath === '') return
      const targetVaultId = activeVaultIdRef.current
      const tabKey = makeNoteTabKey(targetVaultId, notePath)
      const prev = tabStateRef.current
      flushEditingTabIfDirty(prev.activeKey, tabKey)
      expandDirAndAncestors(getParentFolder(notePath))
      if (multiDocHosted) {
        if (tabKey === prev.activeKey) {
          if (mode === 'pinned') pinHostTab?.()
          return
        }
        ctx.openScreen(buildClientNoteDeepLinkTarget(notePath, targetVaultId), { tabMode: mode, history: 'push' })
        return
      }
      const next = openTab(
        prev,
        { key: tabKey, label: resolveNoteLabel(tabKey), icon: 'file-text', title: notePath },
        { mode },
      )
      applyTabStateAndSyncUrl(next, (options?.push ?? prev.activeKey === '') ? { push: true } : undefined)
      const existing = sessionsRef.current[tabKey]
      if (existing === undefined || (existing.note === undefined && !existing.loading)) void fetchNote(tabKey)
    },
    [activeVaultIdRef, applyTabStateAndSyncUrl, ctx, expandDirAndAncestors, fetchNote, flushEditingTabIfDirty, multiDocHosted, pinHostTab, resolveNoteLabel, sessionsRef, tabStateRef],
  )

  const selectNote = useCallback((notePath: string): void => openNoteInternal(notePath, 'pinned'), [openNoteInternal])
  const openNotePinned = selectNote

  const activateTabByKey = useCallback(
    (key: string): void => {
      const prev = tabStateRef.current
      if (!prev.tabs.some((t) => t.key === key)) return
      flushEditingTabIfDirty(prev.activeKey, key)
      applyTabStateAndSyncUrl(activateTab(prev, key))
      if (key !== '') {
        const existing = sessionsRef.current[key]
        if (existing === undefined || (existing.note === undefined && !existing.loading)) void fetchNote(key)
      }
    },
    [applyTabStateAndSyncUrl, fetchNote, flushEditingTabIfDirty, sessionsRef, tabStateRef],
  )

  const pinTabByKey = useCallback((key: string): void => updateTabState((prev) => pinTab(prev, key)), [updateTabState])
  const reorderTabByKey = useCallback(
    (fromKey: string, toIndex: number): void => updateTabState((prev) => reorderTab(prev, fromKey, toIndex)),
    [updateTabState],
  )

  const openNoteTarget = useCallback(
    (targetVaultId: string, targetPath: string): void => {
      if (multiDocHosted) {
        const nextTabKey = makeNoteTabKey(targetVaultId, targetPath)
        flushEditingTabIfDirty(tabStateRef.current.activeKey, nextTabKey)
        if (nextTabKey === tabStateRef.current.activeKey) {
          pinHostTab?.()
          return
        }
        ctx.openScreen(buildClientNoteDeepLinkTarget(targetPath, targetVaultId), { tabMode: 'pinned', history: 'push' })
        return
      }
      if (targetVaultId === activeVaultIdRef.current) {
        openNoteInternal(targetPath, 'pinned', { push: true })
        return
      }
      flushEditingTabIfDirty(tabStateRef.current.activeKey)
      updateParams(
        {
          vault: targetVaultId === NOTES_DEFAULT_VAULT_ID ? undefined : targetVaultId,
          folder: undefined,
          tag: undefined,
          path: targetPath,
        },
        { push: true },
      )
    },
    [activeVaultIdRef, ctx, flushEditingTabIfDirty, multiDocHosted, openNoteInternal, pinHostTab, tabStateRef, updateParams],
  )

  const handleMarkdownLinkClick = useCallback(
    (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>): void => {
      const cur = parseNoteTabKey(tabKey)
      const deepLink = parseNotesDeepLinkHref(href)
      if (deepLink !== null) {
        event.preventDefault()
        if (deepLink.vaultId === cur.vaultId && deepLink.relPath === cur.relPath) return
        openNoteTarget(deepLink.vaultId, deepLink.relPath)
        return
      }
      const resolvedNote = resolveRelativeNotePath(cur.relPath, href)
      if (resolvedNote !== null) {
        event.preventDefault()
        if (resolvedNote === cur.relPath) return
        openNoteTarget(cur.vaultId, resolvedNote)
        return
      }
      const resolvedAsset = resolveRelativeAssetPath(cur.relPath, href, {
        allowAnyVaultFolder: cur.vaultId !== NOTES_DEFAULT_VAULT_ID,
      })
      if (resolvedAsset !== null) {
        event.preventDefault()
        void downloadAsset(resolvedAsset, undefined, cur.vaultId)
      }
    },
    [downloadAsset, openNoteTarget],
  )

  // --- Dirty-tab close confirmation & asset reclamation ---
  const [pendingClose, setPendingClose] = useState<PendingTabCloseRequest | null>(null)

  const collectAssetsToReclaimForTab = useCallback(
    (tabKey: string): string[] => {
      const candidates = [
        ...new Set([
          ...consumeAssetPathsFromSessionMap(stagedRemovedAssetsByPathRef.current, tabKey),
          ...consumeAssetPathsFromSessionMap(sessionUploadedAssetsByPathRef.current, tabKey),
        ]),
      ]
      if (candidates.length === 0) return []
      const cur = sessionsRef.current[tabKey]
      if (cur?.note === undefined) return candidates
      const savedSegments = splitNoteSegments(cur.note.content)
      const combined = savedSegments.rawRecord ? `${savedSegments.body}\n\n${savedSegments.rawRecord}` : savedSegments.body
      const stillReferenced = new Set(extractAllNoteAssetPaths(parseNoteTabKey(tabKey).relPath, combined))
      return candidates.filter((p) => !stillReferenced.has(p))
    },
    [sessionUploadedAssetsByPathRef, sessionsRef, stagedRemovedAssetsByPathRef],
  )

  const cleanupSingleClosedTab = useCallback(
    (tabKey: string): void => {
      clearAutoSaveTimer(tabKey)
      const assets = collectAssetsToReclaimForTab(tabKey)
      if (assets.length > 0) void cleanupUnusedAssetsSilently(assets, tabKey)
    },
    [cleanupUnusedAssetsSilently, clearAutoSaveTimer, collectAssetsToReclaimForTab],
  )

  const resetClosedSessions = useCallback(
    (closedPaths: readonly string[]): void => {
      if (closedPaths.length === 0) return
      const nextSessions = { ...sessionsRef.current }
      let changed = false
      for (const closedPath of closedPaths) {
        const cur = nextSessions[closedPath]
        if (
          cur !== undefined &&
          (cur.editing ||
            cur.draftContent !== (cur.note?.content ?? '') ||
            cur.draftTitle !== undefined)
        ) {
          nextSessions[closedPath] = {
            ...cur,
            editing: false,
            draftContent: cur.note?.content ?? '',
            draftTitle: undefined,
            renamingTitle: false,
            titleError: undefined,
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
    },
    [sessionsRef, setSessionsByPath],
  )

  const executeTabClose = useCallback(
    (req: PendingTabCloseRequest): void => {
      const prev = tabStateRef.current
      let next: TabStripState =
        req.kind === 'single'
          ? closeTab(prev, req.key)
          : req.kind === 'others'
            ? closeOtherTabs(prev, req.keepKey, { skipDirty: false })
            : req.kind === 'right'
              ? closeTabsToRight(prev, req.pivotKey, { skipDirty: false })
              : closeAllClosableTabs(prev, { skipDirty: false })
      if (prev.activeKey === '' && next.activeKey !== '') next = { ...next, activeKey: '' }

      const surviving = new Set(next.tabs.map((t) => t.key))
      const closedPaths: string[] = []
      const assetsToReclaim: Array<{ notePath: string; paths: string[] }> = []
      for (const tab of prev.tabs) {
        if (!surviving.has(tab.key)) {
          closedPaths.push(tab.key)
          clearAutoSaveTimer(tab.key)
          const filtered = collectAssetsToReclaimForTab(tab.key)
          if (filtered.length > 0) assetsToReclaim.push({ notePath: tab.key, paths: filtered })
        }
      }
      resetClosedSessions(closedPaths)
      applyTabStateAndSyncUrl(next)
      for (const item of assetsToReclaim) void cleanupUnusedAssetsSilently(item.paths, item.notePath)
    },
    [applyTabStateAndSyncUrl, clearAutoSaveTimer, collectAssetsToReclaimForTab, cleanupUnusedAssetsSilently, resetClosedSessions, tabStateRef],
  )

  const closeWithAutoFlush = useCallback(
    async (req: PendingTabCloseRequest, dirtyKeys: string[]): Promise<void> => {
      if (dirtyKeys.length === 0) {
        executeTabClose(req)
        return
      }
      if (dirtyKeys.some((k) => sessionsRef.current[k]?.saveConflict || sessionsRef.current[k]?.saveError !== undefined)) {
        setPendingClose({ ...req, dirtyCount: dirtyKeys.length })
        return
      }
      const results = await Promise.all(
        dirtyKeys.map(async (key) => {
          const ok = await flushSave(key)
          if (!ok) return false
          if (hasPendingTitleRename(sessionsRef.current[key])) {
            const renamed = await commitTitleRename(key, { keepEditing: false, nextFocus: null, skipNavigation: true })
            return renamed !== null
          }
          return true
        }),
      )
      if (!mountedRef.current) return
      const remainingDirty = dirtyKeys.filter((key, idx) => {
        if (!results[idx]) return true
        const tab = tabStateRef.current.tabs.find((t) => t.key === key)
        return isNoteSessionDirty(sessionsRef.current[key]) || tab?.dirty === true
      })
      if (remainingDirty.length === 0) executeTabClose(req)
      else setPendingClose({ ...req, dirtyCount: remainingDirty.length })
    },
    [commitTitleRename, executeTabClose, flushSave, mountedRef, sessionsRef, tabStateRef],
  )

  const handleBeforeHostTabClose = useCallback(async (): Promise<boolean> => {
    if (!multiDocHosted) return true
    const tabKey = tabStateRef.current.activeKey
    if (tabKey === '') return true
    const sess = sessionsRef.current[tabKey]
    if (!isNoteSessionDirty(sess)) {
      cleanupSingleClosedTab(tabKey)
      return true
    }
    if (sess?.saveConflict || sess?.saveError !== undefined || sess?.titleError !== undefined) {
      setPendingClose({ kind: 'single', key: tabKey, dirtyCount: 1 })
      return false
    }
    const ok = await flushSave(tabKey)
    if (!mountedRef.current) return true
    if (ok && hasPendingTitleRename(sessionsRef.current[tabKey])) {
      const renamed = await commitTitleRename(tabKey, { keepEditing: false, nextFocus: null, skipNavigation: true })
      if (!mountedRef.current) return true
      if (renamed !== null) {
        cleanupSingleClosedTab(tabKey)
        return true
      }
      setPendingClose({ kind: 'single', key: tabKey, dirtyCount: 1 })
      return false
    }
    if (ok && !isNoteSessionDirty(sessionsRef.current[tabKey])) {
      cleanupSingleClosedTab(tabKey)
      return true
    }
    setPendingClose({ kind: 'single', key: tabKey, dirtyCount: 1 })
    return false
  }, [cleanupSingleClosedTab, commitTitleRename, flushSave, mountedRef, multiDocHosted, sessionsRef, tabStateRef])

  const collectDirtyKeys = useCallback(
    (targets: ReadonlyArray<{ key: string; dirty?: boolean }>): string[] =>
      targets
        .filter((t) => isNoteSessionDirty(sessionsRef.current[t.key]) || t.dirty === true)
        .map((t) => t.key),
    [sessionsRef],
  )

  const requestCloseTab = useCallback(
    (key: string): void => {
      if (multiDocHosted) {
        if (key === tabStateRef.current.activeKey) {
          closeHostTab?.({ force: !isNoteSessionDirty(sessionsRef.current[key]) })
        } else {
          const parsed = parseNoteTabKey(key)
          ctx.closeScreen?.(buildClientNoteDeepLinkTarget(parsed.relPath, parsed.vaultId))
        }
        return
      }
      const tab = tabStateRef.current.tabs.find((t) => t.key === key)
      if (tab === undefined || tab.fixed === true) return
      const dirtyKeys = collectDirtyKeys([tab])
      void closeWithAutoFlush({ kind: 'single', key, dirtyCount: dirtyKeys.length }, dirtyKeys)
    },
    [closeHostTab, closeWithAutoFlush, collectDirtyKeys, ctx, multiDocHosted, sessionsRef, tabStateRef],
  )

  const requestCloseOtherTabs = useCallback(
    (keepKey: string): void => {
      const targets = tabStateRef.current.tabs.filter((t) => t.fixed !== true && t.key !== keepKey)
      if (targets.length === 0) return
      const dirtyKeys = collectDirtyKeys(targets)
      void closeWithAutoFlush({ kind: 'others', keepKey, dirtyCount: dirtyKeys.length }, dirtyKeys)
    },
    [closeWithAutoFlush, collectDirtyKeys, tabStateRef],
  )

  const requestCloseTabsToRight = useCallback(
    (pivotKey: string): void => {
      const idx = tabStateRef.current.tabs.findIndex((t) => t.key === pivotKey)
      if (idx === -1) return
      const targets = tabStateRef.current.tabs.filter((t, i) => i > idx && t.fixed !== true)
      if (targets.length === 0) return
      const dirtyKeys = collectDirtyKeys(targets)
      void closeWithAutoFlush({ kind: 'right', pivotKey, dirtyCount: dirtyKeys.length }, dirtyKeys)
    },
    [closeWithAutoFlush, collectDirtyKeys, tabStateRef],
  )

  const requestCloseAllTabs = useCallback((): void => {
    const targets = tabStateRef.current.tabs.filter((t) => t.fixed !== true)
    if (targets.length === 0) return
    const dirtyKeys = collectDirtyKeys(targets)
    void closeWithAutoFlush({ kind: 'all', dirtyCount: dirtyKeys.length }, dirtyKeys)
  }, [closeWithAutoFlush, collectDirtyKeys, tabStateRef])

  const confirmPendingClose = useCallback((): void => {
    const req = pendingClose
    setPendingClose(null)
    if (req === null) return
    if (multiDocHosted && req.kind === 'single') {
      resetClosedSessions([req.key])
      cleanupSingleClosedTab(req.key)
      closeHostTab?.({ force: true })
      return
    }
    executeTabClose(req)
  }, [cleanupSingleClosedTab, closeHostTab, executeTabClose, multiDocHosted, pendingClose, resetClosedSessions])

  const cancelPendingClose = useCallback((): void => setPendingClose(null), [])

  // --- Note deletion & orphan asset inspection ---
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null)
  const [pendingDeleteAssets, setPendingDeleteAssets] = useState<PendingDeleteAssetsState>(EMPTY_PENDING_DELETE_ASSETS)
  const [deleteOrphanAssetsChecked, setDeleteOrphanAssetsChecked] = useState<boolean>(true)
  const deleteInspectReqSeqRef = useRef(0)

  const deleteAction = usePluginAction({
    notifyError: false,
    formatError: (err) => notesActionFailed(err, locale),
  })

  const requestDelete = useCallback(
    (target: PendingDeleteTarget | null): void => {
      const reqId = (deleteInspectReqSeqRef.current += 1)
      setPendingDelete(target)
      setDeleteOrphanAssetsChecked(true)
      if (target === null) {
        setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
        return
      }
      const targetVaultId = target.vaultId ?? activeVaultIdRef.current
      const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
      const existingSession = sessionsRef.current[targetTabKey]
      if (existingSession?.note !== undefined && !existingSession.editing) {
        const segments = splitNoteSegments(existingSession.note.content)
        const combined = segments.rawRecord ? `${segments.body}\n\n${segments.rawRecord}` : segments.body
        if (extractAllNoteAssetPaths(target.path, combined).length === 0) {
          setPendingDeleteAssets({ status: 'ready', orphanAssets: [], sharedAssets: [], scanComplete: true })
          return
        }
      }
      setPendingDeleteAssets({ status: 'loading', orphanAssets: [], sharedAssets: [], scanComplete: true })
      void (async () => {
        try {
          const res = (await ctx.callAction('list_assets', {
            ...vaultActionParam(targetVaultId),
            notePath: target.path,
            includeReferences: true,
          })) as NotesListAssetsResult
          if (deleteInspectReqSeqRef.current !== reqId) return
          const scanComplete = res.referenceScanComplete !== false
          const otherDraftAssets = collectOtherOpenDraftAssets(targetTabKey)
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
            ;(scanComplete && otherNotes.length === 0 && !inOtherDraft ? orphanAssets : sharedAssets).push(item)
          }
          setPendingDeleteAssets({ status: 'ready', orphanAssets, sharedAssets, scanComplete })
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
    [ctx, activeVaultIdRef, collectOtherOpenDraftAssets, sessionsRef],
  )

  const confirmDelete = useCallback((): void => {
    const target = pendingDelete
    if (target === null || pendingDeleteAssets.status === 'loading') return
    const targetVaultId = target.vaultId ?? activeVaultIdRef.current
    const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
    const shouldDeleteOrphans =
      deleteOrphanAssetsChecked &&
      pendingDeleteAssets.status === 'ready' &&
      pendingDeleteAssets.scanComplete &&
      pendingDeleteAssets.orphanAssets.length > 0
    const excludeAssets = shouldDeleteOrphans ? [...collectOtherOpenDraftAssets(targetTabKey)] : []

    deleteInspectReqSeqRef.current += 1
    setPendingDelete(null)
    setPendingDeleteAssets(EMPTY_PENDING_DELETE_ASSETS)
    setDeleteOrphanAssetsChecked(true)

    void deleteAction.run(
      'delete',
      {
        ...vaultActionParam(targetVaultId),
        path: target.path,
        ...(shouldDeleteOrphans
          ? { deleteOrphanAssets: true, ...(excludeAssets.length > 0 ? { excludeAssets } : {}) }
          : {}),
      },
      {
        key: 'delete',
        onSuccess: (rawResult) => {
          const deletedAssets = Array.isArray((rawResult as Partial<NoteDeleteResult>)?.deletedAssets)
            ? (rawResult as NoteDeleteResult).deletedAssets
            : []
          for (const assetPath of deletedAssets) assetCache.evict(assetPath, targetVaultId)
          stagedRemovedAssetsByPathRef.current.delete(targetTabKey)
          sessionUploadedAssetsByPathRef.current.delete(targetTabKey)
          clearAutoSaveTimer(targetTabKey)
          ctx.notify(notesDeletedNotice(target.title, locale, deletedAssets.length), 'info')
          invalidateNotesVaultIndex(targetVaultId)
          void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
          if (multiDocHosted) {
            if (targetTabKey === tabStateRef.current.activeKey) closeHostTab?.({ force: true })
            else ctx.closeScreen?.(buildClientNoteDeepLinkTarget(target.path, targetVaultId), { force: true })
          } else {
            applyTabStateAndSyncUrl(closeTab(tabStateRef.current, targetTabKey))
          }
        },
        onError: (message) => ctx.notify(message, 'error'),
      },
    )
  }, [
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    activeVaultIdRef,
    collectOtherOpenDraftAssets,
    deleteAction,
    assetCache,
    clearAutoSaveTimer,
    closeHostTab,
    ctx,
    locale,
    multiDocHosted,
    applyTabStateAndSyncUrl,
    fetchIndex,
    sessionUploadedAssetsByPathRef,
    stagedRemovedAssetsByPathRef,
    tabStateRef,
  ])

  return {
    selectNote,
    openNotePinned,
    activateTabByKey,
    pinTabByKey,
    reorderTabByKey,
    openNoteTarget,
    handleMarkdownLinkClick,
    pendingClose,
    requestCloseTab,
    requestCloseOtherTabs,
    requestCloseTabsToRight,
    requestCloseAllTabs,
    confirmPendingClose,
    cancelPendingClose,
    handleBeforeHostTabClose,
    deleting: deleteAction.pending && deleteAction.pendingKey === 'delete',
    pendingDelete,
    pendingDeleteAssets,
    deleteOrphanAssetsChecked,
    setDeleteOrphanAssetsChecked,
    requestDelete,
    confirmDelete,
  }
}
