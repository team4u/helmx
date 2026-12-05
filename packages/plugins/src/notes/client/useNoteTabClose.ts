/**
 * Dirty-tab close confirmation for the notes library (`builtin:notes`): close requests
 * first auto-flush every dirty target, fall back to a `<ConfirmDialog>` request when a save
 * is known-failed or still dirty afterwards, and `executeTabClose` performs the close —
 * clearing autosave timers / Milkdown editors, resetting discarded drafts and reclaiming
 * uploaded-but-unreferenced assets. Keep-alive and `beforeunload` stay in the model hook.
 */
import { useCallback, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import {
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  type TabStripState,
} from '@helmx/ui'
import { parseNoteTabKey } from './models.ts'
import { extractAllNoteAssetPaths } from './asset-cache.ts'
import { splitNoteSegments } from './note-segments.ts'
import { isNoteSessionDirty, type NoteTabSession } from './note-session.ts'
import { consumeAssetPathsFromSessionMap } from './useVaultAssets.ts'

export type PendingTabCloseRequest =
  | { kind: 'single'; key: string; dirtyCount: number }
  | { kind: 'others'; keepKey: string; dirtyCount: number }
  | { kind: 'right'; pivotKey: string; dirtyCount: number }
  | { kind: 'all'; dirtyCount: number }

export interface UseNoteTabCloseInput {
  multiDocHosted: boolean
  closeHostTab?: (options?: { force?: boolean }) => void
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  setSessionsByPath: Dispatch<SetStateAction<Record<string, NoteTabSession>>>
  mountedRef: RefObject<boolean>
  flushSave: (notePath: string) => Promise<boolean>
  clearAutoSaveTimer: (notePath: string) => void
  destroyEditorForPath: (notePath: string) => void
  cleanupUnusedAssetsSilently: (
    candidates: Iterable<string>,
    excludeTabKey: string,
  ) => Promise<number>
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
}

export interface NoteTabCloseApi {
  pendingClose: PendingTabCloseRequest | null
  requestCloseTab: (key: string) => void
  requestCloseOtherTabs: (keepKey: string) => void
  requestCloseTabsToRight: (pivotKey: string) => void
  requestCloseAllTabs: () => void
  confirmPendingClose: () => void
  cancelPendingClose: () => void
  handleBeforeHostTabClose: () => Promise<boolean>
}

export function useNoteTabClose(input: UseNoteTabCloseInput): NoteTabCloseApi {
  const {
    multiDocHosted,
    closeHostTab,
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
  } = input

  const [pendingClose, setPendingClose] = useState<PendingTabCloseRequest | null>(null)

  const collectAssetsToReclaimForTab = useCallback(
    (tabKey: string): string[] => {
      const stagedRemoved = consumeAssetPathsFromSessionMap(
        stagedRemovedAssetsByPathRef.current,
        tabKey,
      )
      const uploaded = consumeAssetPathsFromSessionMap(
        sessionUploadedAssetsByPathRef.current,
        tabKey,
      )
      const candidates = [...new Set([...stagedRemoved, ...uploaded])]
      if (candidates.length === 0) return []
      const cur = sessionsRef.current[tabKey]
      if (cur?.note === undefined) return candidates
      const savedSegments = splitNoteSegments(cur.note.content)
      const combinedSaved =
        savedSegments.rawRecord !== undefined && savedSegments.rawRecord !== ''
          ? `${savedSegments.body}\n\n${savedSegments.rawRecord}`
          : savedSegments.body
      const stillReferenced = new Set(
        extractAllNoteAssetPaths(parseNoteTabKey(tabKey).relPath, combinedSaved),
      )
      return candidates.filter((p) => !stillReferenced.has(p))
    },
    [sessionUploadedAssetsByPathRef, sessionsRef, stagedRemovedAssetsByPathRef],
  )

  const resetClosedSessions = useCallback(
    (closedPaths: readonly string[]): void => {
      if (closedPaths.length === 0) return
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
    },
    [sessionsRef, setSessionsByPath],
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
      if (prev.activeKey === '' && next.activeKey !== '') {
        next = { ...next, activeKey: '' }
      }
      const surviving = new Set(next.tabs.map((t) => t.key))
      const closedPaths: string[] = []
      const assetsToReclaim: Array<{ notePath: string; paths: string[] }> = []
      for (const tab of prev.tabs) {
        if (!surviving.has(tab.key)) {
          closedPaths.push(tab.key)
          clearAutoSaveTimer(tab.key)
          destroyEditorForPath(tab.key)
          const filtered = collectAssetsToReclaimForTab(tab.key)
          if (filtered.length > 0) {
            assetsToReclaim.push({ notePath: tab.key, paths: filtered })
          }
        }
      }
      resetClosedSessions(closedPaths)
      applyTabStateAndSyncUrl(next)
      for (const item of assetsToReclaim) {
        void cleanupUnusedAssetsSilently(item.paths, item.notePath)
      }
    },
    [
      applyTabStateAndSyncUrl,
      clearAutoSaveTimer,
      collectAssetsToReclaimForTab,
      destroyEditorForPath,
      cleanupUnusedAssetsSilently,
      resetClosedSessions,
      tabStateRef,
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
    [executeTabClose, flushSave, mountedRef, sessionsRef, tabStateRef],
  )

  const handleBeforeHostTabClose = useCallback(async (): Promise<boolean> => {
    if (!multiDocHosted) return true
    const tabKey = tabStateRef.current.activeKey
    if (tabKey === '') return true
    const sess = sessionsRef.current[tabKey]
    const dirty = isNoteSessionDirty(sess)
    if (!dirty) {
      clearAutoSaveTimer(tabKey)
      destroyEditorForPath(tabKey)
      const assetsToReclaim = collectAssetsToReclaimForTab(tabKey)
      if (assetsToReclaim.length > 0) {
        void cleanupUnusedAssetsSilently(assetsToReclaim, tabKey)
      }
      return true
    }
    const hasKnownFailure = sess?.saveConflict === true || sess?.saveError !== undefined
    if (hasKnownFailure) {
      setPendingClose({ kind: 'single', key: tabKey, dirtyCount: 1 })
      return false
    }
    const ok = await flushSave(tabKey)
    if (!mountedRef.current) return true
    const latest = sessionsRef.current[tabKey]
    if (ok && !isNoteSessionDirty(latest)) {
      clearAutoSaveTimer(tabKey)
      destroyEditorForPath(tabKey)
      const assetsToReclaim = collectAssetsToReclaimForTab(tabKey)
      if (assetsToReclaim.length > 0) {
        void cleanupUnusedAssetsSilently(assetsToReclaim, tabKey)
      }
      return true
    }
    setPendingClose({ kind: 'single', key: tabKey, dirtyCount: 1 })
    return false
  }, [
    cleanupUnusedAssetsSilently,
    clearAutoSaveTimer,
    collectAssetsToReclaimForTab,
    destroyEditorForPath,
    flushSave,
    mountedRef,
    multiDocHosted,
    sessionsRef,
    tabStateRef,
  ])

  const requestCloseTab = useCallback(
    (key: string): void => {
      const tab = tabStateRef.current.tabs.find((t) => t.key === key)
      if (tab === undefined || tab.fixed === true) return
      const dirty = isNoteSessionDirty(sessionsRef.current[key]) || tab.dirty === true
      const req: PendingTabCloseRequest = { kind: 'single', key, dirtyCount: dirty ? 1 : 0 }
      void closeWithAutoFlush(req, dirty ? [key] : [])
    },
    [closeWithAutoFlush, sessionsRef, tabStateRef],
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
    [closeWithAutoFlush, sessionsRef, tabStateRef],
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
    [closeWithAutoFlush, sessionsRef, tabStateRef],
  )

  const requestCloseAllTabs = useCallback((): void => {
    const targets = tabStateRef.current.tabs.filter((t) => t.fixed !== true)
    if (targets.length === 0) return
    const dirtyKeys = targets
      .filter((t) => isNoteSessionDirty(sessionsRef.current[t.key]) || t.dirty === true)
      .map((t) => t.key)
    const req: PendingTabCloseRequest = { kind: 'all', dirtyCount: dirtyKeys.length }
    void closeWithAutoFlush(req, dirtyKeys)
  }, [closeWithAutoFlush, sessionsRef, tabStateRef])

  const confirmPendingClose = useCallback((): void => {
    const req = pendingClose
    setPendingClose(null)
    if (req === null) return
    if (multiDocHosted && req.kind === 'single') {
      clearAutoSaveTimer(req.key)
      destroyEditorForPath(req.key)
      const assetsToReclaim = collectAssetsToReclaimForTab(req.key)
      resetClosedSessions([req.key])
      if (assetsToReclaim.length > 0) {
        void cleanupUnusedAssetsSilently(assetsToReclaim, req.key)
      }
      closeHostTab?.({ force: true })
      return
    }
    executeTabClose(req)
  }, [
    cleanupUnusedAssetsSilently,
    clearAutoSaveTimer,
    closeHostTab,
    collectAssetsToReclaimForTab,
    destroyEditorForPath,
    executeTabClose,
    multiDocHosted,
    pendingClose,
    resetClosedSessions,
  ])

  const cancelPendingClose = useCallback((): void => {
    setPendingClose(null)
  }, [])

  return {
    pendingClose,
    requestCloseTab,
    requestCloseOtherTabs,
    requestCloseTabsToRight,
    requestCloseAllTabs,
    confirmPendingClose,
    cancelPendingClose,
    handleBeforeHostTabClose,
  }
}
