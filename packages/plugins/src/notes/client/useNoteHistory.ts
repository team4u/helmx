/**
 * Git version-history drawer state for one open note tab (`builtin:notes`).
 * Split from `useNotesLibraryModel` because it is fully self-contained: it only reads the
 * target session (for current sha / content) and reuses `fetchNote` / `fetchIndex` to
 * re-sync the library after a restore, so it never needs to grow the orchestrating hook.
 */
import { useCallback, useRef, useState, type RefObject } from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import {
  NOTES_DEFAULT_VAULT_ID,
  getNoteBasenameTitle,
  parseNoteTabKey,
  vaultActionParam,
  type NoteHistoryEntry,
  type NoteHistoryResult,
  type NoteRevisionResult,
  type NotesVaultInfo,
} from './models.ts'
import {
  notesGitInitializedNotice,
  notesHistoryRestoredNotice,
  notesVaultAutoCommitNotice,
} from './copy.ts'
import type { NoteTabSession } from './note-session.ts'

export interface NoteHistoryDrawerModel {
  open: boolean
  noteTitle: string
  notePath: string
  isDefaultVault: boolean
  gitAvailable: boolean
  canInitGit: boolean
  autoCommit: boolean
  isOwnRepo: boolean
  initializingGit: boolean
  enablingAutoCommit: boolean
  entries: readonly NoteHistoryEntry[]
  selectedRev: string | null
  selectedContent: string | null
  currentContent: string
  loadingHistory: boolean
  loadingRevision: boolean
  restoring: boolean
  error: string | null
  openForTab: (tabKey: string) => void
  close: () => void
  selectRev: (rev: string) => void
  initGit: () => void
  enableAutoCommit: () => void
  restore: (rev: string) => void
}

export interface UseNoteHistoryInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  mountedRef: RefObject<boolean>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  sessionsByPath: Readonly<Record<string, NoteTabSession>>
  fetchNote: (
    tabKey: string,
    opts?: { silent?: boolean; forceResetDraft?: boolean },
  ) => Promise<void>
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
  onVaultUpdated?: () => Promise<void>
}

export function useNoteHistory(input: UseNoteHistoryInput): NoteHistoryDrawerModel {
  const {
    ctx,
    locale,
    mountedRef,
    sessionsRef,
    sessionsByPath,
    fetchNote,
    fetchIndex,
    onVaultUpdated,
  } = input

  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyTabKey, setHistoryTabKey] = useState<string>('')
  const [historyGitAvailable, setHistoryGitAvailable] = useState(false)
  const [historyCanInitGit, setHistoryCanInitGit] = useState(false)
  const [historyAutoCommit, setHistoryAutoCommit] = useState(true)
  const [historyIsOwnRepo, setHistoryIsOwnRepo] = useState(false)
  const [historyInitializingGit, setHistoryInitializingGit] = useState(false)
  const [historyEnablingAutoCommit, setHistoryEnablingAutoCommit] = useState(false)
  const [historyEntries, setHistoryEntries] = useState<NoteHistoryEntry[]>([])
  const [historySelectedRev, setHistorySelectedRev] = useState<string | null>(null)
  const [historySelectedContent, setHistorySelectedContent] = useState<string | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyLoadingRevision, setHistoryLoadingRevision] = useState(false)
  const [historyRestoring, setHistoryRestoring] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const historyReqSeqRef = useRef(0)
  const revisionReqSeqRef = useRef(0)

  const loadHistoryRevision = useCallback(
    async (tabKey: string, rev: string): Promise<void> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (revisionReqSeqRef.current += 1)
      setHistorySelectedRev(rev)
      setHistorySelectedContent(null)
      setHistoryLoadingRevision(true)
      setHistoryError(null)
      try {
        const res = (await ctx.callAction('revision', {
          ...vaultActionParam(vaultId),
          path: relPath,
          rev,
        })) as NoteRevisionResult
        if (!mountedRef.current || revisionReqSeqRef.current !== reqId) return
        setHistorySelectedContent(res.content)
        setHistoryLoadingRevision(false)
      } catch (err) {
        if (!mountedRef.current || revisionReqSeqRef.current !== reqId) return
        setHistoryError(err instanceof Error ? err.message : String(err))
        setHistoryLoadingRevision(false)
      }
    },
    [ctx, mountedRef],
  )

  const loadHistoryForTab = useCallback(
    async (tabKey: string): Promise<void> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (historyReqSeqRef.current += 1)
      setHistoryLoading(true)
      setHistoryError(null)
      setHistoryEntries([])
      setHistorySelectedRev(null)
      setHistorySelectedContent(null)
      try {
        const res = (await ctx.callAction('history', {
          ...vaultActionParam(vaultId),
          path: relPath,
          limit: 50,
        })) as NoteHistoryResult
        if (!mountedRef.current || historyReqSeqRef.current !== reqId) return
        setHistoryGitAvailable(res.gitAvailable)
        setHistoryCanInitGit(res.canInitGit)
        setHistoryAutoCommit(
          typeof res.autoCommit === 'boolean'
            ? res.autoCommit
            : vaultId === NOTES_DEFAULT_VAULT_ID,
        )
        setHistoryIsOwnRepo(typeof res.isOwnRepo === 'boolean' ? res.isOwnRepo : res.gitAvailable)
        setHistoryEntries(res.entries)
        setHistoryLoading(false)
        if (res.entries.length > 0) {
          void loadHistoryRevision(tabKey, res.entries[0]!.rev)
        }
      } catch (err) {
        if (!mountedRef.current || historyReqSeqRef.current !== reqId) return
        setHistoryError(err instanceof Error ? err.message : String(err))
        setHistoryLoading(false)
      }
    },
    [ctx, mountedRef, loadHistoryRevision],
  )

  const openHistoryForTab = useCallback(
    (tabKey: string): void => {
      setHistoryTabKey(tabKey)
      setHistoryOpen(true)
      void loadHistoryForTab(tabKey)
    },
    [loadHistoryForTab],
  )

  const closeHistory = useCallback((): void => {
    historyReqSeqRef.current += 1
    revisionReqSeqRef.current += 1
    setHistoryOpen(false)
  }, [])

  const selectHistoryRev = useCallback(
    (rev: string): void => {
      if (historyTabKey === '') return
      void loadHistoryRevision(historyTabKey, rev)
    },
    [historyTabKey, loadHistoryRevision],
  )

  const initHistoryGit = useCallback((): void => {
    if (historyTabKey === '' || historyInitializingGit) return
    const { vaultId } = parseNoteTabKey(historyTabKey)
    setHistoryInitializingGit(true)
    setHistoryError(null)
    void (async () => {
      try {
        await ctx.callAction('init_git', { ...vaultActionParam(vaultId) })
        if (!mountedRef.current) return
        ctx.notify(notesGitInitializedNotice(locale), 'info')
        setHistoryInitializingGit(false)
        await loadHistoryForTab(historyTabKey)
      } catch (err) {
        if (!mountedRef.current) return
        setHistoryError(err instanceof Error ? err.message : String(err))
        setHistoryInitializingGit(false)
      }
    })()
  }, [ctx, locale, mountedRef, historyInitializingGit, historyTabKey, loadHistoryForTab])

  const enableHistoryAutoCommit = useCallback((): void => {
    if (historyTabKey === '' || historyEnablingAutoCommit) return
    const { vaultId } = parseNoteTabKey(historyTabKey)
    if (vaultId === NOTES_DEFAULT_VAULT_ID) return
    setHistoryEnablingAutoCommit(true)
    setHistoryError(null)
    void (async () => {
      try {
        const updated = (await ctx.callAction('update_vault', {
          id: vaultId,
          autoCommit: true,
        })) as NotesVaultInfo
        if (!mountedRef.current) return
        setHistoryAutoCommit(updated.autoCommit === true)
        ctx.notify(notesVaultAutoCommitNotice(updated.label || vaultId, true, locale), 'info')
        setHistoryEnablingAutoCommit(false)
        await onVaultUpdated?.()
      } catch (err) {
        if (!mountedRef.current) return
        setHistoryError(err instanceof Error ? err.message : String(err))
        setHistoryEnablingAutoCommit(false)
      }
    })()
  }, [ctx, historyEnablingAutoCommit, historyTabKey, locale, mountedRef, onVaultUpdated])

  const restoreHistoryRev = useCallback(
    (rev: string): void => {
      if (historyTabKey === '' || historyRestoring) return
      const { vaultId, relPath } = parseNoteTabKey(historyTabKey)
      const currentSession = sessionsRef.current[historyTabKey]
      const currentSha = currentSession?.note?.sha256
      setHistoryRestoring(true)
      setHistoryError(null)
      void (async () => {
        try {
          const contentToRestore =
            historySelectedRev === rev && historySelectedContent !== null
              ? historySelectedContent
              : ((await ctx.callAction('revision', {
                  ...vaultActionParam(vaultId),
                  path: relPath,
                  rev,
                })) as NoteRevisionResult).content
          await ctx.callAction('save', {
            ...vaultActionParam(vaultId),
            path: relPath,
            content: contentToRestore,
            ...(currentSha !== undefined ? { expectedSha256: currentSha } : {}),
          })
          if (!mountedRef.current) return
          const matchedEntry = historyEntries.find((e) => e.rev === rev)
          ctx.notify(notesHistoryRestoredNotice(matchedEntry?.shortRev ?? rev.slice(0, 7), locale), 'info')
          setHistoryRestoring(false)
          setHistoryOpen(false)
          await Promise.all([
            fetchNote(historyTabKey, { forceResetDraft: true }),
            fetchIndex({ silent: true, vaultId, force: true }),
          ])
        } catch (err) {
          if (!mountedRef.current) return
          setHistoryError(err instanceof Error ? err.message : String(err))
          setHistoryRestoring(false)
        }
      })()
    },
    [
      ctx,
      fetchIndex,
      fetchNote,
      historyEntries,
      historyRestoring,
      historySelectedContent,
      historySelectedRev,
      historyTabKey,
      locale,
      mountedRef,
      sessionsRef,
    ],
  )

  const historySession = historyTabKey !== '' ? sessionsByPath[historyTabKey] : undefined
  const historyParsed = historyTabKey !== '' ? parseNoteTabKey(historyTabKey) : undefined
  const historyIsDefaultVault =
    historyParsed === undefined || historyParsed.vaultId === NOTES_DEFAULT_VAULT_ID
  const historyNotePath = historyParsed?.relPath ?? ''
  const historyNoteTitle =
    historySession?.note?.title ?? (historyNotePath !== '' ? getNoteBasenameTitle(historyNotePath) : '')
  const historyCurrentContent = historySession?.note?.content ?? ''

  return {
    open: historyOpen,
    noteTitle: historyNoteTitle,
    notePath: historyNotePath,
    isDefaultVault: historyIsDefaultVault,
    gitAvailable: historyGitAvailable,
    canInitGit: historyCanInitGit,
    autoCommit: historyAutoCommit,
    isOwnRepo: historyIsOwnRepo,
    initializingGit: historyInitializingGit,
    enablingAutoCommit: historyEnablingAutoCommit,
    entries: historyEntries,
    selectedRev: historySelectedRev,
    selectedContent: historySelectedContent,
    currentContent: historyCurrentContent,
    loadingHistory: historyLoading,
    loadingRevision: historyLoadingRevision,
    restoring: historyRestoring,
    error: historyError,
    openForTab: openHistoryForTab,
    close: closeHistory,
    selectRev: selectHistoryRev,
    initGit: initHistoryGit,
    enableAutoCommit: enableHistoryAutoCommit,
    restore: restoreHistoryRev,
  }
}
