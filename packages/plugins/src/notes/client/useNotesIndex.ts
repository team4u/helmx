/**
 * Notes index loading for the active vault (`builtin:notes`): backed by the shared
 * module-scoped SWR cache (`notes-cache.ts`) so multiple kept-alive Notes workspace tabs
 * share one `NotesIndexResult` per vault without redundant RPCs and stay synchronized on
 * create / edit / delete / `meta.rev` updates. In single-pane (`!multiDocHosted`) mode,
 * also runs post-load reconciliation to prune inner tabs whose notes vanished on disk
 * (protecting editing/dirty tabs) and re-sync tab titles + the URL path.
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
import type { PluginClientContext } from '@helmx/protocol/browser'
import { pruneTabs, updateTabMeta, type TabStripState } from '@helmx/ui'
import {
  makeNoteTabKey,
  parseNoteTabKey,
  type NotesIndexResult,
} from './models.ts'
import type { NoteTabSession } from './note-session.ts'
import {
  clearNotesVaultIndexOfflineState,
  ensureNotesVaultIndex,
  getCachedVaultIndex,
  getNotesCacheVersion,
  subscribeNotesCache,
} from './notes-cache.ts'

export interface UseNotesIndexInput {
  ctx: PluginClientContext
  multiDocHosted: boolean
  metaRev: number
  activeVaultId: string
  activeVaultIdRef: RefObject<string>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  tabStateRef: RefObject<TabStripState>
  setTabState: Dispatch<SetStateAction<TabStripState>>
  syncUrlPathRef: RefObject<(nextPath: string, options?: { push?: boolean }) => void>
}

export interface NotesIndexApi {
  index: NotesIndexResult | undefined
  initialLoading: boolean
  refreshing: boolean
  indexError: string | undefined
  indexNodeOffline: boolean
  clearIndexOfflineState: (vaultId: string) => void
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
}

export function useNotesIndex(input: UseNotesIndexInput): NotesIndexApi {
  const {
    ctx,
    multiDocHosted,
    metaRev,
    activeVaultId,
    activeVaultIdRef,
    sessionsRef,
    tabStateRef,
    setTabState,
    syncUrlPathRef,
  } = input

  const cacheVersion = useSyncExternalStore(
    subscribeNotesCache,
    getNotesCacheVersion,
    getNotesCacheVersion,
  )
  const cachedEntry = useMemo(() => {
    void cacheVersion
    return getCachedVaultIndex(activeVaultId)
  }, [cacheVersion, activeVaultId])

  const index = cachedEntry?.data
  const indexError = cachedEntry?.error
  const indexNodeOffline = cachedEntry?.nodeOffline ?? false
  const initialLoading = cachedEntry === undefined

  const [refreshing, setRefreshing] = useState(false)
  const indexReqSeqRef = useRef(0)
  const metaRevRef = useRef(metaRev)
  metaRevRef.current = metaRev
  const lastReconciledIndexRef = useRef<{ vaultId: string; data: NotesIndexResult } | null>(null)

  const reconcileInnerTabs = useCallback(
    (targetVaultId: string, res: NotesIndexResult): void => {
      if (multiDocHosted || targetVaultId !== activeVaultIdRef.current) return
      const validKeys = new Set(res.notes.map((n) => makeNoteTabKey(targetVaultId, n.path)))
      for (const [k, sess] of Object.entries(sessionsRef.current)) {
        if (sess.editing && sess.vaultId === targetVaultId) validKeys.add(k)
      }
      const titleMap = new Map(
        res.notes.map((n) => [makeNoteTabKey(targetVaultId, n.path), n.title] as const),
      )
      const prevTabs = tabStateRef.current
      let nextTabs = pruneTabs(prevTabs, validKeys, { keepDirty: true })
      if (prevTabs.activeKey === '' && nextTabs.activeKey !== '') {
        nextTabs = { ...nextTabs, activeKey: '' }
      }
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
            nextTabs.activeKey === ''
              ? ''
              : parseNoteTabKey(nextTabs.activeKey).relPath
          syncUrlPathRef.current(reconciledPath)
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
      if (opts.silent !== true) {
        setRefreshing(true)
      }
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
        if (reqId === indexReqSeqRef.current) {
          setRefreshing(false)
        }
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

  return {
    index,
    initialLoading,
    refreshing,
    indexError,
    indexNodeOffline,
    clearIndexOfflineState,
    fetchIndex,
  }
}
