/**
 * Notes index loading for the active vault (`builtin:notes`): `fetchIndex` with
 * stale-response guards, the loading / refreshing / offline flags, and the post-load
 * reconciliation that prunes tabs whose notes vanished on disk (protecting editing tabs)
 * and re-syncs tab titles + the URL path. Cross-cluster orchestration that also needs
 * `fetchVaults` / `fetchNote` / keep-alive keys (manual `refresh`, silent `meta.rev`
 * refresh, node reconnect resume) stays in `useNotesLibraryModel` because the vault
 * list itself depends on `index.vaultDir` for its pre-load fallback.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { PluginClientContext } from '@helmx/protocol/browser'
import { pruneTabs, updateTabMeta, type TabStripState } from '@helmx/ui'
import {
  isNodeOfflineError,
  makeNoteTabKey,
  parseNoteTabKey,
  vaultActionParam,
  type NotesIndexResult,
} from './models.ts'
import type { NoteTabSession } from './note-session.ts'

export interface UseNotesIndexInput {
  ctx: PluginClientContext
  activeVaultId: string
  activeVaultIdRef: RefObject<string>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  tabStateRef: RefObject<TabStripState>
  setTabState: Dispatch<SetStateAction<TabStripState>>
  syncUrlPathRef: RefObject<(nextPath: string, options?: { push?: boolean }) => void>
}

export interface NotesIndexApi {
  index: NotesIndexResult | undefined
  setIndex: Dispatch<SetStateAction<NotesIndexResult | undefined>>
  initialLoading: boolean
  refreshing: boolean
  indexError: string | undefined
  setIndexError: Dispatch<SetStateAction<string | undefined>>
  indexNodeOffline: boolean
  setIndexNodeOffline: Dispatch<SetStateAction<boolean>>
  hasLoadedIndexRef: RefObject<boolean>
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string }) => Promise<void>
}

export function useNotesIndex(input: UseNotesIndexInput): NotesIndexApi {
  const {
    ctx,
    activeVaultId,
    activeVaultIdRef,
    sessionsRef,
    tabStateRef,
    setTabState,
    syncUrlPathRef,
  } = input

  const [index, setIndex] = useState<NotesIndexResult | undefined>(undefined)
  const [initialLoading, setInitialLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [indexError, setIndexError] = useState<string | undefined>(undefined)
  const [indexNodeOffline, setIndexNodeOffline] = useState(false)
  const indexReqSeqRef = useRef(0)
  const hasLoadedIndexRef = useRef(false)

  const fetchIndex = useCallback(
    async (opts: { silent?: boolean; vaultId?: string } = {}): Promise<void> => {
      const targetVaultId = opts.vaultId ?? activeVaultIdRef.current
      const reqId = (indexReqSeqRef.current += 1)
      if (!hasLoadedIndexRef.current && opts.silent !== true) {
        setInitialLoading(true)
      }
      if (opts.silent !== true) {
        setRefreshing(true)
      }
      try {
        const res = (await ctx.callAction(
          'index',
          vaultActionParam(targetVaultId),
        )) as NotesIndexResult
        if (reqId !== indexReqSeqRef.current || targetVaultId !== activeVaultIdRef.current) return
        setIndex(res)
        setIndexError(undefined)
        setIndexNodeOffline(false)
        hasLoadedIndexRef.current = true

        // Prune tabs whose underlying notes were deleted on disk (protecting editing/dirty tabs),
        // and sync display titles for surviving clean tabs.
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
      } catch (err) {
        if (reqId !== indexReqSeqRef.current || targetVaultId !== activeVaultIdRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setIndexNodeOffline(isNodeOfflineError(err))
        setIndexError(msg)
      } finally {
        if (reqId === indexReqSeqRef.current) {
          setInitialLoading(false)
          setRefreshing(false)
        }
      }
    },
    [ctx, activeVaultIdRef, sessionsRef, tabStateRef, setTabState, syncUrlPathRef],
  )

  useEffect(() => {
    void fetchIndex({ vaultId: activeVaultId })
  }, [fetchIndex, activeVaultId])

  return {
    index,
    setIndex,
    initialLoading,
    refreshing,
    indexError,
    setIndexError,
    indexNodeOffline,
    setIndexNodeOffline,
    hasLoadedIndexRef,
    fetchIndex,
  }
}
