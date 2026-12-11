/**
 * Consolidated Note Editor Session domain hook for `builtin:notes`.
 * Unifies serialized 800ms debounced autosave, per-note fetch/create/edit/complete/reload
 * lifecycle, Git version-history drawer state, and AI assistant / selection-rewrite entry points.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type {
  ContextReference,
  ConversationSummary,
  HelmxLocale,
  PluginClientContext,
} from '@helmx/protocol/browser'
import { openTab, pinTab, resolveLocalizedText, updateTabMeta, type TabStripState } from '@helmx/ui'
import {
  NOTES_CLIENT_PLUGIN_ID,
  NOTES_CLIENT_PROFILE_ID,
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  formatClientNoteRefId,
  getNoteBasenameTitle,
  getParentFolder,
  isAlreadyExistsError,
  isConflictError,
  makeNoteTabKey,
  normalizeFolderParam,
  parseNoteTabKey,
  vaultActionParam,
  type NoteHistoryEntry,
  type NoteHistoryResult,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NoteSummary,
  type NotesSearchResult,
  type NotesVaultInfo,
  type RewriteSelectionResult,
} from './models.ts'
import { extractAllNoteAssetPaths } from './asset-cache.ts'
import {
  NOTES_COPY,
  NOTES_EDITOR_COPY,
  notesActionFailed,
  notesGitInitializedNotice,
  notesHistoryRestoredNotice,
  notesSavedNotice,
  notesVaultAutoCommitNotice,
} from './copy.ts'
import {
  validateClientNoteTitle,
  type NoteTitleValidationError,
} from './note-title.ts'
import {
  hasPendingTitleRename,
  isNoteContentDirty,
  isNoteSessionDirty,
  type NoteTabSession,
} from './note-session.ts'
import { invalidateNotesVaultIndex, markPendingInitialEdit } from './notes-cache.ts'
import { formatSelectionQuote, locateSelectionLineRange } from './selection-quote.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import type { NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import { consumeAssetPathsFromSessionMap } from './useNotesVaultsAndAssets.ts'

function countSavedNoteLines(content: string): number {
  if (content === '') return 0
  const normalized = content.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (normalized.endsWith('\n')) lines.pop()
  return lines.length
}

function resolveTitleValidationMessage(
  code: Exclude<NoteTitleValidationError, 'empty'>,
  locale: HelmxLocale,
): string {
  switch (code) {
    case 'illegal_chars':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleIllegalCharsError, locale)
    case 'reserved_dot':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleReservedDotError, locale)
    case 'too_long':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleTooLongError, locale)
  }
}

function migrateAssetPathMapKey(
  map: Map<string, Set<string>>,
  oldKey: string,
  newKey: string,
): void {
  if (oldKey === newKey) return
  const existing = map.get(oldKey)
  if (existing === undefined) return
  map.delete(oldKey)
  const merged = map.get(newKey) ?? new Set<string>()
  for (const item of existing) merged.add(item)
  map.set(newKey, merged)
}

function replaceTabKeyInState(
  prev: TabStripState,
  oldKey: string,
  newKey: string,
  meta: { label: string; title: string; dirty?: boolean },
): TabStripState {
  const nextTabs = prev.tabs.map((tab) =>
    tab.key === oldKey
      ? {
          ...tab,
          key: newKey,
          label: meta.label,
          title: meta.title,
          ...(meta.dirty !== undefined ? { dirty: meta.dirty } : {}),
        }
      : tab,
  )
  const nextMru = prev.mru.map((k) => (k === oldKey ? newKey : k))
  return {
    tabs: nextTabs,
    activeKey: prev.activeKey === oldKey ? newKey : prev.activeKey,
    mru: nextMru,
  }
}

function sanitizeNoteLabel(title: string | undefined, relPath: string): string {
  const clean = (title ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 256)
  return clean || getNoteBasenameTitle(relPath)
}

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

export interface UseNoteEditorSessionInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  isSplit: boolean
  pinHostTab?: () => void
  conversations: ConversationSummary[]
  mountedRef: RefObject<boolean>
  deferredIndexTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  activeVaultIdRef: RefObject<string>
  folder: string
  allNotes: NoteSummary[]
  vaultsRef: RefObject<NotesVaultInfo[]>
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  sessionsByPath: Readonly<Record<string, NoteTabSession>>
  setSessionsByPath: Dispatch<SetStateAction<Record<string, NoteTabSession>>>
  patchSession: (notePath: string, updater: (prev: NoteTabSession) => NoteTabSession) => void
  updateTabState: (updater: (prev: TabStripState) => TabStripState) => void
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  hasOpenTabAcrossVaults: (tabKey: string) => boolean
  autoSaveDelayMs: number
  resolveNoteLabel: (tabKey: string) => string
  expandDirAndAncestors: (dirPath: string) => void
  fetchIndex: (opts?: { silent?: boolean; vaultId?: string; force?: boolean }) => Promise<void>
  fetchVaults: (opts?: { force?: boolean }) => Promise<void>
  cleanupUnusedAssetsSilently: (candidates: Iterable<string>, excludeTabKey: string) => Promise<number>
  stagedRemovedAssetsByPathRef: RefObject<Map<string, Set<string>>>
  sessionUploadedAssetsByPathRef: RefObject<Map<string, Set<string>>>
}

export interface NoteEditorSessionApi {
  autoSaveTimersRef: RefObject<Map<string, ReturnType<typeof setTimeout>>>
  saveInFlightByPathRef: RefObject<Map<string, Promise<boolean>>>
  selfSavesInFlightRef: RefObject<number>
  selfSaveAckTimestampsRef: RefObject<number[]>
  selfSaveMetaRevConsumedInFlightRef: RefObject<number>
  readReqSeqByPathRef: RefObject<Map<string, number>>
  pendingEditAfterFetchRef: RefObject<Set<string>>
  creating: boolean
  creatingRef: RefObject<boolean>
  pendingReloadTabKey: string | null
  isNoteWriteInFlight: (notePath: string) => boolean
  clearAutoSaveTimer: (notePath: string) => void
  flushSave: (notePath: string, opts?: { forceOverwrite?: boolean }) => Promise<boolean>
  scheduleAutoSave: (notePath: string) => void
  flushEditingTabIfDirty: (notePath: string, nextKey?: string) => void
  fetchNote: (tabKey: string, opts?: { silent?: boolean; forceResetDraft?: boolean }) => Promise<void>
  createNote: (overrideFolder?: string) => Promise<void>
  startEdit: (tabKey: string, focusTarget?: 'title' | 'body') => void
  completeEdit: (tabKey: string, options?: { onBeforeExitEdit?: (finalTabKey: string) => void }) => Promise<void>
  setDraftContent: (tabKey: string, value: string) => void
  setDraftTitle: (tabKey: string, value: string) => void
  setEditorComposing: (tabKey: string, composing: boolean) => void
  commitTitleRename: (
    tabKey: string,
    options?: { keepEditing?: boolean; nextFocus?: 'title' | 'body' | null; skipNavigation?: boolean },
  ) => Promise<string | null>
  saveEdit: (tabKey: string) => Promise<void>
  overwriteSave: (tabKey: string) => Promise<void>
  reloadNote: (tabKey: string) => void
  requestReloadNote: (tabKey: string) => void
  confirmPendingReload: () => void
  cancelPendingReload: () => void
  historyDrawer: NoteHistoryDrawerModel
  openAssistant: () => void
  askAiForNote: (tabKey: string) => void
  askAiForSelection: (tabKey: string, selectionText: string) => void
  searchNotesForLink: (query: string) => Promise<NoteLinkCompleterItem[]>
  rewriteSelectionForNote: (tabKey: string, request: NoteRewriteRequest) => Promise<string>
}

export function useNoteEditorSession(input: UseNoteEditorSessionInput): NoteEditorSessionApi {
  const {
    ctx,
    locale,
    multiDocHosted,
    isSplit,
    pinHostTab,
    conversations,
    mountedRef,
    deferredIndexTimerRef,
    activeVaultIdRef,
    folder,
    allNotes,
    vaultsRef,
    tabStateRef,
    sessionsRef,
    sessionsByPath,
    setSessionsByPath,
    patchSession,
    updateTabState,
    applyTabStateAndSyncUrl,
    hasOpenTabAcrossVaults,
    autoSaveDelayMs,
    resolveNoteLabel,
    expandDirAndAncestors,
    fetchIndex,
    fetchVaults,
    cleanupUnusedAssetsSilently,
    stagedRemovedAssetsByPathRef,
    sessionUploadedAssetsByPathRef,
  } = input

  // --- Autosave machinery ---
  const autoSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const saveInFlightByPathRef = useRef<Map<string, Promise<boolean>>>(new Map())
  const renameInFlightByPathRef = useRef<Map<string, Promise<string | null>>>(new Map())
  const selfSavesInFlightRef = useRef(0)
  const selfSaveAckTimestampsRef = useRef<number[]>([])
  const selfSaveMetaRevConsumedInFlightRef = useRef(0)
  const readReqSeqByPathRef = useRef<Map<string, number>>(new Map())
  const pendingEditAfterFetchRef = useRef<Set<string>>(new Set())
  const completingPathsRef = useRef<Set<string>>(new Set())
  const composingByPathRef = useRef<Set<string>>(new Set())
  const pendingRemoteNoteByPathRef = useRef<Map<string, { res: NoteReadResult; baseSha256: string | undefined }>>(
    new Map(),
  )
  const compositionFlushTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const [pendingReloadTabKey, setPendingReloadTabKey] = useState<string | null>(null)

  const clearCompositionFlushTimer = useCallback((notePath: string): void => {
    const timer = compositionFlushTimersRef.current.get(notePath)
    if (timer !== undefined) {
      clearTimeout(timer)
      compositionFlushTimersRef.current.delete(notePath)
    }
  }, [])

  useEffect(
    () => () => {
      for (const timer of autoSaveTimersRef.current.values()) clearTimeout(timer)
      autoSaveTimersRef.current.clear()
      for (const timer of compositionFlushTimersRef.current.values()) clearTimeout(timer)
      compositionFlushTimersRef.current.clear()
    },
    [],
  )

  const recordSelfMutationAck = useCallback((): void => {
    if (selfSaveMetaRevConsumedInFlightRef.current > 0) {
      selfSaveMetaRevConsumedInFlightRef.current -= 1
      return
    }
    selfSaveAckTimestampsRef.current.push(Date.now())
  }, [])

  const isNoteWriteInFlight = useCallback(
    (notePath: string): boolean =>
      saveInFlightByPathRef.current.has(notePath) ||
      renameInFlightByPathRef.current.has(notePath) ||
      completingPathsRef.current.has(notePath),
    [],
  )

  const clearAutoSaveTimer = useCallback((notePath: string): void => {
    const timer = autoSaveTimersRef.current.get(notePath)
    if (timer !== undefined) {
      clearTimeout(timer)
      autoSaveTimersRef.current.delete(notePath)
    }
  }, [])

  const flushSave = useCallback(
    async (notePath: string, opts?: { forceOverwrite?: boolean }): Promise<boolean> => {
      clearAutoSaveTimer(notePath)
      let forceOverwriteNext = opts?.forceOverwrite === true
      while (true) {
        const inFlight = saveInFlightByPathRef.current.get(notePath)
        if (inFlight !== undefined) {
          const ok = await inFlight
          if (!mountedRef.current || !ok) return false
          if (!forceOverwriteNext && !isNoteContentDirty(sessionsRef.current[notePath])) return true
          continue
        }
        const cur = sessionsRef.current[notePath]
        if (cur?.note === undefined || !cur.editing) return false
        const shouldSave = isNoteContentDirty(cur) || (forceOverwriteNext && cur.saveConflict)
        if (!shouldSave) return true

        const useForceOverwrite = forceOverwriteNext
        forceOverwriteNext = false

        const runPromise = (async (): Promise<boolean> => {
          try {
            let overwriteThisAttempt = useForceOverwrite
            while (true) {
              clearAutoSaveTimer(notePath)
              const latest = sessionsRef.current[notePath]
              if (latest?.note === undefined || !latest.editing) return false
              const needsSave = isNoteContentDirty(latest) || (overwriteThisAttempt && latest.saveConflict)
              if (!needsSave) return true

              const targetNote = latest.note
              const snapshotContent = latest.draftContent
              const startReloadSeq = latest.reloadSeq
              const expectedSha256 = overwriteThisAttempt ? latest.conflictRemoteSha256 : targetNote.sha256
              overwriteThisAttempt = false

              patchSession(notePath, (existing) => ({
                ...existing,
                saving: true,
                saveConflict: false,
                conflictRemoteSha256: undefined,
                saveError: undefined,
              }))
              selfSavesInFlightRef.current += 1
              try {
                const res = (await ctx.callAction('save', {
                  ...vaultActionParam(latest.vaultId),
                  path: targetNote.path,
                  content: snapshotContent,
                  ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
                })) as NoteSaveResult

                const currentAfter = sessionsRef.current[notePath]
                if (
                  currentAfter?.note === undefined ||
                  currentAfter.reloadSeq !== startReloadSeq ||
                  !hasOpenTabAcrossVaults(notePath)
                ) {
                  return false
                }
                recordSelfMutationAck()
                pendingRemoteNoteByPathRef.current.delete(notePath)
                const savedContent = res.content
                const nextTitle = currentAfter.note.title || getNoteBasenameTitle(targetNote.path)
                const lineCount = countSavedNoteLines(savedContent)
                const stillDirty = currentAfter.editing && currentAfter.draftContent !== snapshotContent
                const titleStillDirty = hasPendingTitleRename(currentAfter)
                const updatedNote: NoteReadResult = {
                  ...currentAfter.note,
                  content: savedContent,
                  totalLines: lineCount,
                  startLine: lineCount === 0 ? 0 : 1,
                  endLine: lineCount,
                  hasMore: false,
                  title: nextTitle,
                  sha256: res.sha256,
                  modifiedAt: res.modifiedAt,
                  size: res.size,
                }
                patchSession(notePath, (existing) => ({
                  ...existing,
                  note: updatedNote,
                  draftContent:
                    existing.editing && existing.draftContent !== snapshotContent
                      ? existing.draftContent
                      : savedContent,
                  saving: false,
                  saveConflict: false,
                  conflictRemoteSha256: undefined,
                  saveError: undefined,
                  lastSavedAt: Date.now(),
                }))
                updateTabState((prev) => updateTabMeta(prev, notePath, { dirty: stillDirty || titleStillDirty, label: nextTitle }))
                if (!stillDirty || !currentAfter.editing) return true
              } catch (err) {
                const conflict = isConflictError(err)
                patchSession(notePath, (existing) => ({
                  ...existing,
                  saving: false,
                  saveConflict: conflict,
                  conflictRemoteSha256: undefined,
                  saveError: conflict ? undefined : notesActionFailed(err, locale),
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
    [clearAutoSaveTimer, ctx, hasOpenTabAcrossVaults, locale, mountedRef, patchSession, recordSelfMutationAck, sessionsRef, updateTabState],
  )

  const scheduleAutoSave = useCallback(
    (notePath: string): void => {
      clearAutoSaveTimer(notePath)
      autoSaveTimersRef.current.set(
        notePath,
        setTimeout(() => {
          autoSaveTimersRef.current.delete(notePath)
          void flushSave(notePath)
        }, autoSaveDelayMs),
      )
    },
    [autoSaveDelayMs, clearAutoSaveTimer, flushSave],
  )

  const flushEditingTabIfDirty = useCallback(
    (notePath: string, nextKey?: string): void => {
      if (notePath === '' || (nextKey !== undefined && nextKey === notePath)) return
      const sess = sessionsRef.current[notePath]
      if (!sess?.editing || sess.saveConflict || sess.saveError !== undefined) return
      if (isNoteContentDirty(sess)) {
        void flushSave(notePath)
      }
    },
    [flushSave, sessionsRef],
  )

  const reconcileRemoteNoteIntoEditingSession = useCallback(
    (tabKey: string, res: NoteReadResult, baseSha256: string | undefined): 'synced' | 'conflict' | 'deferred' | 'noop' => {
      const state: { outcome: 'synced' | 'conflict' | 'deferred' | 'noop' } = { outcome: 'noop' }
      patchSession(tabKey, (existing) => {
        if (!existing.editing) return existing
        if (existing.note !== undefined && res.sha256 === existing.note.sha256) {
          state.outcome = 'noop'
          return existing
        }
        if (
          isNoteWriteInFlight(tabKey) ||
          existing.saving ||
          existing.renamingTitle ||
          existing.completing
        ) {
          state.outcome = 'noop'
          return existing
        }
        if (baseSha256 !== undefined && existing.note?.sha256 !== baseSha256) {
          state.outcome = 'noop'
          return existing
        }
        if (composingByPathRef.current.has(tabKey)) {
          pendingRemoteNoteByPathRef.current.set(tabKey, { res, baseSha256 })
          state.outcome = 'deferred'
          return existing
        }
        if (isNoteSessionDirty(existing) || autoSaveTimersRef.current.has(tabKey)) {
          clearAutoSaveTimer(tabKey)
          state.outcome = 'conflict'
          return {
            ...existing,
            loading: false,
            saveConflict: true,
            conflictRemoteSha256: res.sha256,
            saveError: undefined,
          }
        }
        pendingRemoteNoteByPathRef.current.delete(tabKey)
        state.outcome = 'synced'
        return {
          ...existing,
          note: res,
          loading: false,
          error: undefined,
          draftContent: res.content,
          draftTitle: res.title,
          renamingTitle: false,
          titleError: undefined,
          saveConflict: false,
          conflictRemoteSha256: undefined,
          saveError: undefined,
          lastSavedAt: undefined,
          reloadSeq: existing.reloadSeq + 1,
        }
      })
      if (state.outcome === 'synced') {
        const { relPath } = parseNoteTabKey(tabKey)
        updateTabState((prev) =>
          updateTabMeta(prev, tabKey, {
            label: res.title || getNoteBasenameTitle(relPath),
            dirty: false,
          }),
        )
      }
      return state.outcome
    },
    [clearAutoSaveTimer, isNoteWriteInFlight, patchSession, updateTabState],
  )

  const setEditorComposing = useCallback(
    (tabKey: string, composing: boolean): void => {
      if (tabKey === '') return
      if (composing) {
        clearCompositionFlushTimer(tabKey)
        composingByPathRef.current.add(tabKey)
        return
      }
      composingByPathRef.current.delete(tabKey)
      if (!pendingRemoteNoteByPathRef.current.has(tabKey)) return
      clearCompositionFlushTimer(tabKey)
      compositionFlushTimersRef.current.set(
        tabKey,
        setTimeout(() => {
          compositionFlushTimersRef.current.delete(tabKey)
          if (!mountedRef.current || composingByPathRef.current.has(tabKey)) return
          const pending = pendingRemoteNoteByPathRef.current.get(tabKey)
          if (pending === undefined) return
          pendingRemoteNoteByPathRef.current.delete(tabKey)
          reconcileRemoteNoteIntoEditingSession(tabKey, pending.res, pending.baseSha256)
        }, 0),
      )
    },
    [clearCompositionFlushTimer, mountedRef, reconcileRemoteNoteIntoEditingSession],
  )

  // --- Per-note read / create / edit / complete / reload ---
  const fetchNote = useCallback(
    async (tabKey: string, opts: { silent?: boolean; forceResetDraft?: boolean } = {}): Promise<void> => {
      if (tabKey === '') return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (readReqSeqByPathRef.current.get(tabKey) ?? 0) + 1
      readReqSeqByPathRef.current.set(tabKey, reqId)
      const baseSha256 = sessionsRef.current[tabKey]?.note?.sha256

      if (opts.silent !== true || sessionsRef.current[tabKey]?.error !== undefined) {
        patchSession(tabKey, (existing) => ({
          ...existing,
          loading: opts.silent === true ? existing.loading : true,
          error: undefined,
        }))
      }

      try {
        const res = (await ctx.callAction('read', { ...vaultActionParam(vaultId), path: relPath })) as NoteReadResult
        if (readReqSeqByPathRef.current.get(tabKey) !== reqId || !hasOpenTabAcrossVaults(tabKey)) return

        const currentSess = sessionsRef.current[tabKey]
        if (currentSess?.editing === true && opts.forceResetDraft !== true) {
          reconcileRemoteNoteIntoEditingSession(tabKey, res, baseSha256)
          return
        }

        const enterInitialEdit = pendingEditAfterFetchRef.current.delete(tabKey)
        if (opts.forceResetDraft === true) {
          pendingRemoteNoteByPathRef.current.delete(tabKey)
          clearCompositionFlushTimer(tabKey)
        }
        patchSession(tabKey, (existing) => {
          if (existing.editing && opts.forceResetDraft !== true) return existing
          return {
            ...existing,
            note: res,
            loading: false,
            error: undefined,
            ...(enterInitialEdit
              ? {
                  editing: true,
                  draftContent: res.content,
                  draftTitle: res.title,
                  renamingTitle: false,
                  titleError: undefined,
                  saving: false,
                  completing: false,
                  saveConflict: false,
                  conflictRemoteSha256: undefined,
                  saveError: undefined,
                  lastSavedAt: undefined,
                  initialEditFocus: 'title' as const,
                }
              : opts.forceResetDraft === true
                ? {
                    draftContent: res.content,
                    draftTitle: res.title,
                    renamingTitle: false,
                    titleError: undefined,
                    saveConflict: false,
                    conflictRemoteSha256: undefined,
                    saveError: undefined,
                    lastSavedAt: undefined,
                    reloadSeq: existing.reloadSeq + 1,
                  }
                : {}),
          }
        })
        if (enterInitialEdit) pinHostTab?.()
        updateTabState((prev) =>
          updateTabMeta(prev, tabKey, {
            label: res.title || getNoteBasenameTitle(relPath),
            ...(opts.forceResetDraft === true ? { dirty: false } : {}),
          }),
        )
      } catch (err) {
        if (readReqSeqByPathRef.current.get(tabKey) !== reqId || !hasOpenTabAcrossVaults(tabKey)) return
        patchSession(tabKey, (existing) => {
          if (existing.editing && opts.silent === true) {
            return existing.loading ? { ...existing, loading: false } : existing
          }
          return {
            ...existing,
            loading: false,
            error: err instanceof Error ? err.message : String(err),
            ...(opts.silent === true ? {} : { note: undefined }),
          }
        })
      }
    },
    [
      clearCompositionFlushTimer,
      ctx,
      hasOpenTabAcrossVaults,
      patchSession,
      pinHostTab,
      reconcileRemoteNoteIntoEditingSession,
      sessionsRef,
      updateTabState,
    ],
  )

  const createNote = useCallback(
    async (overrideFolder?: string): Promise<void> => {
      if (creatingRef.current) return
      creatingRef.current = true
      if (mountedRef.current) setCreating(true)
      flushEditingTabIfDirty(tabStateRef.current.activeKey)

      const targetVaultId = activeVaultIdRef.current
      const targetFolder = normalizeFolderParam(overrideFolder ?? folder)
      selfSavesInFlightRef.current += 1
      try {
        const created = (await ctx.callAction('create', {
          ...vaultActionParam(targetVaultId),
          ...(targetFolder !== '' ? { folder: targetFolder } : {}),
          title: resolveLocalizedText(NOTES_COPY.defaultNewNoteTitle, locale),
        })) as NoteReadResult
        if (!mountedRef.current) return

        recordSelfMutationAck()
        const createdTabKey = makeNoteTabKey(targetVaultId, created.path)
        expandDirAndAncestors(getParentFolder(created.path))
        invalidateNotesVaultIndex(targetVaultId)
        if (multiDocHosted) {
          markPendingInitialEdit(createdTabKey, created, { editing: true, initialFocus: 'title' })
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
            mountId: createdTabKey,
            vaultId: targetVaultId,
            path: created.path,
            note: created,
            loading: false,
            error: undefined,
            editing: true,
            draftContent: created.content,
            draftTitle: created.title,
            renamingTitle: false,
            titleError: undefined,
            saving: false,
            completing: false,
            saveConflict: false,
            conflictRemoteSha256: undefined,
            saveError: undefined,
            lastSavedAt: undefined,
            reloadSeq: 0,
            initialEditFocus: 'title',
          }))
          const prevTabs = tabStateRef.current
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
          applyTabStateAndSyncUrl(nextTabs, prevTabs.activeKey === '' ? { push: true } : undefined)
          void fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        }
      } catch (err) {
        if (mountedRef.current) ctx.notify(notesActionFailed(err, locale), 'error')
      } finally {
        selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
        creatingRef.current = false
        if (mountedRef.current) setCreating(false)
      }
    },
    [
      activeVaultIdRef,
      applyTabStateAndSyncUrl,
      ctx,
      expandDirAndAncestors,
      fetchIndex,
      flushEditingTabIfDirty,
      folder,
      locale,
      mountedRef,
      multiDocHosted,
      patchSession,
      recordSelfMutationAck,
      sessionUploadedAssetsByPathRef,
      stagedRemovedAssetsByPathRef,
      tabStateRef,
    ],
  )

  const startEdit = useCallback(
    (notePath: string, focusTarget: 'title' | 'body' = 'body'): void => {
      const sess = sessionsRef.current[notePath]
      if (sess?.note === undefined || sess.editing) return
      stagedRemovedAssetsByPathRef.current.delete(notePath)
      sessionUploadedAssetsByPathRef.current.delete(notePath)
      pendingRemoteNoteByPathRef.current.delete(notePath)
      composingByPathRef.current.delete(notePath)
      clearCompositionFlushTimer(notePath)
      const baseContent = sess.note.content
      const baseTitle = sess.note.title
      patchSession(notePath, (existing) => ({
        ...existing,
        editing: true,
        draftContent: baseContent,
        draftTitle: baseTitle,
        renamingTitle: false,
        titleError: undefined,
        saving: false,
        completing: false,
        saveConflict: false,
        conflictRemoteSha256: undefined,
        saveError: undefined,
        lastSavedAt: undefined,
        initialEditFocus: focusTarget,
      }))
      updateTabState((prev) => pinTab(prev, notePath))
      pinHostTab?.()
    },
    [clearCompositionFlushTimer, patchSession, pinHostTab, sessionUploadedAssetsByPathRef, sessionsRef, stagedRemovedAssetsByPathRef, updateTabState],
  )

  const setDraftTitle = useCallback(
    (notePath: string, value: string): void => {
      const cur = sessionsRef.current[notePath]
      if (cur === undefined) return
      const validation = validateClientNoteTitle(value)
      const nextTitleError =
        validation !== null && validation !== 'empty'
          ? resolveTitleValidationMessage(validation, locale)
          : undefined
      const nextSession: NoteTabSession = {
        ...cur,
        draftTitle: value,
        titleError: nextTitleError,
      }
      const nextSessions = { ...sessionsRef.current, [notePath]: nextSession }
      sessionsRef.current = nextSessions
      if (mountedRef.current) setSessionsByPath(nextSessions)
      const dirty = isNoteContentDirty(nextSession) || hasPendingTitleRename(nextSession)
      updateTabState((prev) => updateTabMeta(prev, notePath, { dirty }))
    },
    [locale, mountedRef, sessionsRef, setSessionsByPath, updateTabState],
  )

  const commitTitleRename = useCallback(
    async (
      tabKey: string,
      options?: { keepEditing?: boolean; nextFocus?: 'title' | 'body' | null; skipNavigation?: boolean },
    ): Promise<string | null> => {
      const existingInFlight = renameInFlightByPathRef.current.get(tabKey)
      if (existingInFlight !== undefined) return existingInFlight

      const cur = sessionsRef.current[tabKey]
      if (cur?.note === undefined || !cur.editing) return tabKey
      if (cur.draftTitle === undefined) return tabKey

      const trimmed = cur.draftTitle.replace(/[\r\n]+/g, ' ').trim()
      if (trimmed === '') {
        patchSession(tabKey, (existing) => ({
          ...existing,
          draftTitle: existing.note?.title ?? existing.draftTitle,
          titleError: undefined,
        }))
        updateTabState((prev) => updateTabMeta(prev, tabKey, { dirty: isNoteContentDirty(sessionsRef.current[tabKey]) }))
        return tabKey
      }
      if (trimmed === cur.note.title) {
        if (cur.titleError !== undefined || cur.draftTitle !== trimmed) {
          patchSession(tabKey, (existing) => ({
            ...existing,
            draftTitle: trimmed,
            titleError: undefined,
          }))
        }
        return tabKey
      }

      const validation = validateClientNoteTitle(trimmed)
      if (validation !== null && validation !== 'empty') {
        patchSession(tabKey, (existing) => ({
          ...existing,
          titleError: resolveTitleValidationMessage(validation, locale),
        }))
        return null
      }

      const runPromise = (async (): Promise<string | null> => {
        try {
          if (isNoteContentDirty(sessionsRef.current[tabKey])) {
            const saved = await flushSave(tabKey)
            if (!mountedRef.current || !saved) return null
          }

          const latest = sessionsRef.current[tabKey]
          if (latest?.note === undefined || !latest.editing) return null

          patchSession(tabKey, (existing) => ({
            ...existing,
            renamingTitle: true,
            titleError: undefined,
          }))
          selfSavesInFlightRef.current += 1
          try {
            const res = (await ctx.callAction('rename', {
              ...vaultActionParam(latest.vaultId),
              path: latest.note.path,
              title: trimmed,
            })) as NoteRenameResult

            if (!mountedRef.current) return null
            if (typeof res?.path !== 'string' || res.path.trim() === '') {
              throw new Error('Rename returned an invalid note path')
            }
            recordSelfMutationAck()
            pendingRemoteNoteByPathRef.current.delete(tabKey)
            clearCompositionFlushTimer(tabKey)

            const currentAfter = sessionsRef.current[tabKey] ?? latest
            const currentNote = currentAfter.note ?? latest.note
            const updatedNote: NoteReadResult = {
              ...currentNote,
              path: res.path,
              title: res.title,
              // Rename never returns a digest and keeps file content intact, so `currentNote.sha256`
              // from the spread above stays the CAS token for the next save.
              modifiedAt: res.modifiedAt,
              size: res.size,
            }
            const newTabKey = makeNoteTabKey(latest.vaultId, res.path)
            clearAutoSaveTimer(tabKey)
            migrateAssetPathMapKey(stagedRemovedAssetsByPathRef.current, tabKey, newTabKey)
            migrateAssetPathMapKey(sessionUploadedAssetsByPathRef.current, tabKey, newTabKey)

            const keepEditing = options?.keepEditing ?? true
            if (multiDocHosted) {
              if (options?.skipNavigation !== true) {
                markPendingInitialEdit(newTabKey, updatedNote, {
                  editing: keepEditing,
                  initialFocus: options?.nextFocus ?? null,
                })
              }
              patchSession(tabKey, (existing) => ({
                ...existing,
                note: updatedNote,
                editing: false,
                draftContent: updatedNote.content,
                draftTitle: undefined,
                renamingTitle: false,
                titleError: undefined,
                saving: false,
                completing: false,
              }))
              invalidateNotesVaultIndex(latest.vaultId)
              void fetchIndex({ silent: true, vaultId: latest.vaultId, force: true })
              if (options?.skipNavigation !== true) {
                ctx.openScreen(buildClientNoteDeepLinkTarget(res.path, latest.vaultId), {
                  tabMode: 'pinned',
                  history: 'replace',
                  replaceTarget: buildClientNoteDeepLinkTarget(latest.note.path, latest.vaultId),
                })
              }
              return newTabKey
            }

            const stillDirty =
              keepEditing && currentAfter.draftContent !== updatedNote.content
            const migratedSession: NoteTabSession = {
              ...currentAfter,
              key: newTabKey,
              path: res.path,
              note: updatedNote,
              editing: keepEditing,
              draftTitle: keepEditing ? res.title : undefined,
              renamingTitle: false,
              titleError: undefined,
              lastSavedAt: Date.now(),
              ...(options?.nextFocus !== undefined ? { initialEditFocus: options.nextFocus } : {}),
            }
            const nextSessions = { ...sessionsRef.current }
            if (newTabKey !== tabKey) {
              delete nextSessions[tabKey]
              readReqSeqByPathRef.current.delete(tabKey)
            }
            nextSessions[newTabKey] = migratedSession
            sessionsRef.current = nextSessions
            if (mountedRef.current) setSessionsByPath(nextSessions)

            const nextTabs = replaceTabKeyInState(tabStateRef.current, tabKey, newTabKey, {
              label: res.title,
              title: res.path,
              dirty: stillDirty,
            })
            applyTabStateAndSyncUrl(nextTabs)
            invalidateNotesVaultIndex(latest.vaultId)
            void fetchIndex({ silent: true, vaultId: latest.vaultId, force: true })
            return newTabKey
          } catch (err) {
            if (!mountedRef.current) return null
            const errMsg = isAlreadyExistsError(err)
              ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, locale)
              : notesActionFailed(err, locale)
            patchSession(tabKey, (existing) => ({
              ...existing,
              renamingTitle: false,
              titleError: errMsg,
            }))
            return null
          } finally {
            selfSavesInFlightRef.current = Math.max(0, selfSavesInFlightRef.current - 1)
          }
        } finally {
          renameInFlightByPathRef.current.delete(tabKey)
        }
      })()

      renameInFlightByPathRef.current.set(tabKey, runPromise)
      return await runPromise
    },
    [
      applyTabStateAndSyncUrl,
      clearAutoSaveTimer,
      clearCompositionFlushTimer,
      ctx,
      fetchIndex,
      flushSave,
      locale,
      mountedRef,
      multiDocHosted,
      patchSession,
      recordSelfMutationAck,
      sessionUploadedAssetsByPathRef,
      sessionsRef,
      setSessionsByPath,
      stagedRemovedAssetsByPathRef,
      tabStateRef,
      updateTabState,
    ],
  )

  const completeEdit = useCallback(
    async (
      notePath: string,
      options?: { onBeforeExitEdit?: (finalTabKey: string) => void },
    ): Promise<void> => {
      const cur = sessionsRef.current[notePath]
      if (!cur?.editing || completingPathsRef.current.has(notePath)) return
      completingPathsRef.current.add(notePath)
      patchSession(notePath, (existing) => ({ ...existing, completing: true }))

      let finalTabKey = notePath
      try {
        const ok = await flushSave(notePath)
        if (!mountedRef.current) return
        if (!ok) {
          patchSession(notePath, (existing) => ({ ...existing, completing: false }))
          return
        }

        const afterSave = sessionsRef.current[notePath]
        let renamedInMultiDoc = false
        if (hasPendingTitleRename(afterSave)) {
          const renamedKey = await commitTitleRename(notePath, { keepEditing: false, nextFocus: null })
          if (!mountedRef.current) return
          if (renamedKey === null) {
            patchSession(notePath, (existing) => ({ ...existing, completing: false }))
            return
          }
          finalTabKey = renamedKey
          renamedInMultiDoc = multiDocHosted && renamedKey !== notePath
        }

        const stagedRemoved = consumeAssetPathsFromSessionMap(stagedRemovedAssetsByPathRef.current, finalTabKey)
        const uploaded = consumeAssetPathsFromSessionMap(sessionUploadedAssetsByPathRef.current, finalTabKey)
        const latest = sessionsRef.current[finalTabKey]
        const savedTitle = latest?.note?.title ?? resolveNoteLabel(finalTabKey)
        const savedContent = latest?.note?.content ?? latest?.draftContent ?? ''
        const stillReferenced = new Set(extractAllNoteAssetPaths(parseNoteTabKey(finalTabKey).relPath, savedContent))
        const candidates = [...new Set([...stagedRemoved, ...uploaded])].filter((p) => !stillReferenced.has(p))

        clearAutoSaveTimer(finalTabKey)
        clearCompositionFlushTimer(finalTabKey)
        pendingRemoteNoteByPathRef.current.delete(finalTabKey)
        composingByPathRef.current.delete(finalTabKey)
        if (!renamedInMultiDoc) {
          options?.onBeforeExitEdit?.(finalTabKey)
          patchSession(finalTabKey, (existing) => ({
            ...existing,
            editing: false,
            draftTitle: undefined,
            renamingTitle: false,
            titleError: undefined,
            completing: false,
            saving: false,
            saveConflict: false,
            conflictRemoteSha256: undefined,
            saveError: undefined,
            initialEditFocus: null,
          }))
          updateTabState((prev) => updateTabMeta(prev, finalTabKey, { dirty: false, label: savedTitle }))
        }

        const prunedCount = candidates.length > 0 ? await cleanupUnusedAssetsSilently(candidates, finalTabKey) : 0
        if (prunedCount > 0 && mountedRef.current) ctx.notify(notesSavedNotice(savedTitle, locale, prunedCount), 'info')
        if (deferredIndexTimerRef.current !== null) {
          clearTimeout(deferredIndexTimerRef.current)
          deferredIndexTimerRef.current = null
        }
        const savedVaultId = parseNoteTabKey(finalTabKey).vaultId
        invalidateNotesVaultIndex(savedVaultId)
        await Promise.all([
          ...(renamedInMultiDoc ? [] : [fetchNote(finalTabKey, { silent: true })]),
          fetchIndex({ silent: true, vaultId: savedVaultId, force: true }),
        ])
      } finally {
        completingPathsRef.current.delete(notePath)
        if (mountedRef.current && sessionsRef.current[finalTabKey]?.completing === true) {
          patchSession(finalTabKey, (existing) => ({ ...existing, completing: false }))
        }
      }
    },
    [
      cleanupUnusedAssetsSilently,
      clearAutoSaveTimer,
      clearCompositionFlushTimer,
      commitTitleRename,
      ctx,
      deferredIndexTimerRef,
      fetchIndex,
      fetchNote,
      flushSave,
      locale,
      mountedRef,
      multiDocHosted,
      patchSession,
      resolveNoteLabel,
      sessionUploadedAssetsByPathRef,
      sessionsRef,
      stagedRemovedAssetsByPathRef,
      updateTabState,
    ],
  )

  const setDraftContent = useCallback(
    (notePath: string, value: string): void => {
      const cur = sessionsRef.current[notePath]
      if (cur === undefined) return
      const nextSession: NoteTabSession = { ...cur, draftContent: value, saveError: undefined }
      const nextSessions = { ...sessionsRef.current, [notePath]: nextSession }
      sessionsRef.current = nextSessions
      if (mountedRef.current) setSessionsByPath(nextSessions)

      const contentDirty = isNoteContentDirty(nextSession)
      const computedDirty = contentDirty || hasPendingTitleRename(nextSession)
      updateTabState((prev) => updateTabMeta(prev, notePath, { dirty: computedDirty }))
      if (contentDirty && nextSession.editing && !nextSession.saveConflict) scheduleAutoSave(notePath)
      else clearAutoSaveTimer(notePath)
    },
    [clearAutoSaveTimer, mountedRef, scheduleAutoSave, sessionsRef, setSessionsByPath, updateTabState],
  )

  const saveEdit = useCallback(
    async (notePath: string): Promise<void> => {
      const ok = await flushSave(notePath)
      if (!ok) return
      if (hasPendingTitleRename(sessionsRef.current[notePath])) {
        await commitTitleRename(notePath, { keepEditing: true, nextFocus: null })
      }
    },
    [commitTitleRename, flushSave, sessionsRef],
  )

  const overwriteSave = useCallback(
    async (notePath: string): Promise<void> => {
      const ok = await flushSave(notePath, { forceOverwrite: true })
      if (!ok) return
      if (hasPendingTitleRename(sessionsRef.current[notePath])) {
        await commitTitleRename(notePath, { keepEditing: true, nextFocus: null })
      }
    },
    [commitTitleRename, flushSave, sessionsRef],
  )

  const reloadNote = useCallback(
    (notePath: string): void => {
      if (notePath === '') return
      clearAutoSaveTimer(notePath)
      clearCompositionFlushTimer(notePath)
      pendingRemoteNoteByPathRef.current.delete(notePath)
      composingByPathRef.current.delete(notePath)
      stagedRemovedAssetsByPathRef.current.delete(notePath)
      const uploadedToReclaim = consumeAssetPathsFromSessionMap(sessionUploadedAssetsByPathRef.current, notePath)
      void fetchNote(notePath, { forceResetDraft: true })
      if (uploadedToReclaim.length > 0) void cleanupUnusedAssetsSilently(uploadedToReclaim, notePath)
    },
    [cleanupUnusedAssetsSilently, clearAutoSaveTimer, clearCompositionFlushTimer, fetchNote, sessionUploadedAssetsByPathRef, stagedRemovedAssetsByPathRef],
  )

  const requestReloadNote = useCallback(
    (notePath: string): void => {
      if (notePath === '') return
      const sess = sessionsRef.current[notePath]
      if (isNoteSessionDirty(sess)) {
        setPendingReloadTabKey(notePath)
        return
      }
      reloadNote(notePath)
    },
    [reloadNote, sessionsRef],
  )

  const confirmPendingReload = useCallback((): void => {
    const tabKey = pendingReloadTabKey
    setPendingReloadTabKey(null)
    if (tabKey !== null && tabKey !== '') reloadNote(tabKey)
  }, [pendingReloadTabKey, reloadNote])

  const cancelPendingReload = useCallback((): void => {
    setPendingReloadTabKey(null)
  }, [])

  // --- Git version history drawer ---
  const [historyState, setHistoryState] = useState({
    open: false,
    tabKey: '',
    gitAvailable: false,
    canInitGit: false,
    autoCommit: true,
    isOwnRepo: false,
    initializingGit: false,
    enablingAutoCommit: false,
    entries: [] as NoteHistoryEntry[],
    selectedRev: null as string | null,
    selectedContent: null as string | null,
    loadingHistory: false,
    loadingRevision: false,
    restoring: false,
    error: null as string | null,
  })
  const historyReqSeqRef = useRef(0)
  const revisionReqSeqRef = useRef(0)

  const loadHistoryRevision = useCallback(
    async (tabKey: string, rev: string): Promise<void> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (revisionReqSeqRef.current += 1)
      setHistoryState((s) => ({ ...s, selectedRev: rev, selectedContent: null, loadingRevision: true, error: null }))
      try {
        const res = (await ctx.callAction('revision', {
          ...vaultActionParam(vaultId),
          path: relPath,
          rev,
        })) as NoteRevisionResult
        if (!mountedRef.current || revisionReqSeqRef.current !== reqId) return
        setHistoryState((s) => ({ ...s, selectedContent: res.content, loadingRevision: false }))
      } catch (err) {
        if (!mountedRef.current || revisionReqSeqRef.current !== reqId) return
        setHistoryState((s) => ({
          ...s,
          error: err instanceof Error ? err.message : String(err),
          loadingRevision: false,
        }))
      }
    },
    [ctx, mountedRef],
  )

  const loadHistoryForTab = useCallback(
    async (tabKey: string): Promise<void> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const reqId = (historyReqSeqRef.current += 1)
      setHistoryState((s) => ({
        ...s,
        loadingHistory: true,
        error: null,
        entries: [],
        selectedRev: null,
        selectedContent: null,
      }))
      try {
        const res = (await ctx.callAction('history', {
          ...vaultActionParam(vaultId),
          path: relPath,
          limit: 50,
        })) as NoteHistoryResult
        if (!mountedRef.current || historyReqSeqRef.current !== reqId) return
        setHistoryState((s) => ({
          ...s,
          gitAvailable: res.gitAvailable,
          canInitGit: res.canInitGit,
          autoCommit: typeof res.autoCommit === 'boolean' ? res.autoCommit : vaultId === NOTES_DEFAULT_VAULT_ID,
          isOwnRepo: typeof res.isOwnRepo === 'boolean' ? res.isOwnRepo : res.gitAvailable,
          entries: res.entries,
          loadingHistory: false,
        }))
        if (res.entries.length > 0) void loadHistoryRevision(tabKey, res.entries[0]!.rev)
      } catch (err) {
        if (!mountedRef.current || historyReqSeqRef.current !== reqId) return
        setHistoryState((s) => ({
          ...s,
          error: err instanceof Error ? err.message : String(err),
          loadingHistory: false,
        }))
      }
    },
    [ctx, mountedRef, loadHistoryRevision],
  )

  const openHistoryForTab = useCallback(
    (tabKey: string): void => {
      setHistoryState((s) => ({ ...s, tabKey, open: true }))
      void loadHistoryForTab(tabKey)
    },
    [loadHistoryForTab],
  )

  const closeHistory = useCallback((): void => {
    historyReqSeqRef.current += 1
    revisionReqSeqRef.current += 1
    setHistoryState((s) => ({ ...s, open: false }))
  }, [])

  const selectHistoryRev = useCallback(
    (rev: string): void => {
      if (historyState.tabKey !== '') void loadHistoryRevision(historyState.tabKey, rev)
    },
    [historyState.tabKey, loadHistoryRevision],
  )

  const initHistoryGit = useCallback((): void => {
    if (historyState.tabKey === '' || historyState.initializingGit) return
    const { vaultId } = parseNoteTabKey(historyState.tabKey)
    setHistoryState((s) => ({ ...s, initializingGit: true, error: null }))
    void (async () => {
      try {
        await ctx.callAction('init_git', { ...vaultActionParam(vaultId) })
        if (!mountedRef.current) return
        ctx.notify(notesGitInitializedNotice(locale), 'info')
        setHistoryState((s) => ({ ...s, initializingGit: false }))
        await loadHistoryForTab(historyState.tabKey)
      } catch (err) {
        if (!mountedRef.current) return
        setHistoryState((s) => ({
          ...s,
          error: err instanceof Error ? err.message : String(err),
          initializingGit: false,
        }))
      }
    })()
  }, [ctx, locale, mountedRef, historyState.initializingGit, historyState.tabKey, loadHistoryForTab])

  const enableHistoryAutoCommit = useCallback((): void => {
    if (historyState.tabKey === '' || historyState.enablingAutoCommit) return
    const { vaultId } = parseNoteTabKey(historyState.tabKey)
    if (vaultId === NOTES_DEFAULT_VAULT_ID) return
    setHistoryState((s) => ({ ...s, enablingAutoCommit: true, error: null }))
    void (async () => {
      try {
        const updated = (await ctx.callAction('update_vault', { id: vaultId, autoCommit: true })) as NotesVaultInfo
        if (!mountedRef.current) return
        setHistoryState((s) => ({ ...s, autoCommit: updated.autoCommit === true, enablingAutoCommit: false }))
        ctx.notify(notesVaultAutoCommitNotice(updated.label || vaultId, true, locale), 'info')
        await fetchVaults({ force: true })
      } catch (err) {
        if (!mountedRef.current) return
        setHistoryState((s) => ({
          ...s,
          error: err instanceof Error ? err.message : String(err),
          enablingAutoCommit: false,
        }))
      }
    })()
  }, [ctx, fetchVaults, historyState.enablingAutoCommit, historyState.tabKey, locale, mountedRef])

  const restoreHistoryRev = useCallback(
    (rev: string): void => {
      if (historyState.tabKey === '' || historyState.restoring) return
      const tabKey = historyState.tabKey
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const currentSha = sessionsRef.current[tabKey]?.note?.sha256
      setHistoryState((s) => ({ ...s, restoring: true, error: null }))
      void (async () => {
        try {
          const contentToRestore =
            historyState.selectedRev === rev && historyState.selectedContent !== null
              ? historyState.selectedContent
              : ((await ctx.callAction('revision', { ...vaultActionParam(vaultId), path: relPath, rev })) as NoteRevisionResult)
                  .content
          await ctx.callAction('save', {
            ...vaultActionParam(vaultId),
            path: relPath,
            content: contentToRestore,
            ...(currentSha !== undefined ? { expectedSha256: currentSha } : {}),
          })
          if (!mountedRef.current) return
          const matchedEntry = historyState.entries.find((e) => e.rev === rev)
          ctx.notify(notesHistoryRestoredNotice(matchedEntry?.shortRev ?? rev.slice(0, 7), locale), 'info')
          setHistoryState((s) => ({ ...s, restoring: false, open: false }))
          await Promise.all([
            fetchNote(tabKey, { forceResetDraft: true }),
            fetchIndex({ silent: true, vaultId, force: true }),
          ])
        } catch (err) {
          if (!mountedRef.current) return
          setHistoryState((s) => ({
            ...s,
            error: err instanceof Error ? err.message : String(err),
            restoring: false,
          }))
        }
      })()
    },
    [ctx, fetchIndex, fetchNote, historyState.entries, historyState.restoring, historyState.selectedContent, historyState.selectedRev, historyState.tabKey, locale, mountedRef, sessionsRef],
  )

  const historySession = historyState.tabKey !== '' ? sessionsByPath[historyState.tabKey] : undefined
  const historyParsed = historyState.tabKey !== '' ? parseNoteTabKey(historyState.tabKey) : undefined
  const historyNotePath = historyParsed?.relPath ?? ''
  const historyDrawer: NoteHistoryDrawerModel = {
    open: historyState.open,
    noteTitle: historySession?.note?.title ?? (historyNotePath ? getNoteBasenameTitle(historyNotePath) : ''),
    notePath: historyNotePath,
    isDefaultVault: historyParsed === undefined || historyParsed.vaultId === NOTES_DEFAULT_VAULT_ID,
    gitAvailable: historyState.gitAvailable,
    canInitGit: historyState.canInitGit,
    autoCommit: historyState.autoCommit,
    isOwnRepo: historyState.isOwnRepo,
    initializingGit: historyState.initializingGit,
    enablingAutoCommit: historyState.enablingAutoCommit,
    entries: historyState.entries,
    selectedRev: historyState.selectedRev,
    selectedContent: historyState.selectedContent,
    currentContent: historySession?.note?.content ?? '',
    loadingHistory: historyState.loadingHistory,
    loadingRevision: historyState.loadingRevision,
    restoring: historyState.restoring,
    error: historyState.error,
    openForTab: openHistoryForTab,
    close: closeHistory,
    selectRev: selectHistoryRev,
    initGit: initHistoryGit,
    enableAutoCommit: enableHistoryAutoCommit,
    restore: restoreHistoryRev,
  }

  // --- AI assistant & selection rewrite ---
  const buildNoteContextRef = useCallback(
    (vaultId: string, relPath: string, title: string | undefined, suffix?: string): ContextReference => {
      const label = sanitizeNoteLabel(title, relPath)
      const vaultLabel = vaultsRef.current.find((v) => v.id === vaultId)?.label ?? vaultId
      const baseRefId = formatClientNoteRefId(vaultId, relPath)
      const baseHint = vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultLabel} · ${relPath}`
      return {
        provider: NOTES_CLIENT_PLUGIN_ID,
        id: suffix ? `${baseRefId}${suffix}` : baseRefId,
        label: suffix ? `${label} (${suffix.slice(1)})` : label,
        hint: suffix ? `${baseHint}${suffix}` : baseHint,
        icon: 'file-text',
        target: buildClientNoteDeepLinkTarget(relPath, vaultId),
      }
    },
    [vaultsRef],
  )

  const openAssistant = useCallback((): void => {
    const hasTopLevelHumanNotes = conversations.some(
      (c) =>
        c.profileId === NOTES_CLIENT_PROFILE_ID &&
        c.parentConversationId === undefined &&
        (c.ownedBy ?? 'human') === 'human',
    )
    const target = hasTopLevelHumanNotes
      ? `conversation:profile:${NOTES_CLIENT_PROFILE_ID}`
      : `agent:${NOTES_CLIENT_PROFILE_ID}`
    if (isSplit) ctx.openScreen(target)
    else ctx.openSplitScreen(target)
  }, [conversations, isSplit, ctx])

  const askAiForNote = useCallback(
    (tabKey: string): void => {
      const sess = sessionsRef.current[tabKey]
      if (sess?.editing === true) return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const title = sess?.note?.title ?? allNotes.find((n) => n.path === relPath)?.title
      ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        references: [buildNoteContextRef(vaultId, relPath, title)],
      })
    },
    [allNotes, buildNoteContextRef, ctx, sessionsRef],
  )

  const askAiForSelection = useCallback(
    (tabKey: string, selectionText: string): void => {
      const note = sessionsRef.current[tabKey]?.note
      if (note === undefined) return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const located = locateSelectionLineRange(note.content, selectionText)
      if (located.kind === 'exact') {
        const rangeSuffix =
          located.startLine === located.endLine
            ? `#L${located.startLine}`
            : `#L${located.startLine}-L${located.endLine}`
        ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
          split: true,
          references: [buildNoteContextRef(vaultId, relPath, note.title, rangeSuffix)],
        })
        return
      }
      ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        references: [buildNoteContextRef(vaultId, relPath, note.title)],
        appendText: `${formatSelectionQuote(located.excerpt)}\n\n`,
      })
    },
    [buildNoteContextRef, ctx, sessionsRef],
  )

  const searchNotesForLink = useCallback(
    async (searchQuery: string): Promise<NoteLinkCompleterItem[]> => {
      const res = (await ctx.callAction('search', { query: searchQuery, limit: 15 })) as NotesSearchResult
      const hits = Array.isArray(res?.hits) ? res.hits : []
      return hits.map((hit) => ({
        vault: hit.vault,
        vaultLabel: vaultsRef.current.find((v) => v.id === hit.vault)?.label ?? hit.vault,
        path: hit.path,
        title: hit.title,
      }))
    },
    [ctx, vaultsRef],
  )

  const rewriteSelectionForNote = useCallback(
    async (tabKey: string, request: NoteRewriteRequest): Promise<string> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const res = (await ctx.callAction('rewrite_selection', {
        text: request.text,
        ...(request.preset !== undefined ? { preset: request.preset } : {}),
        ...(request.instruction !== undefined ? { instruction: request.instruction } : {}),
        notePath: relPath,
        ...vaultActionParam(vaultId),
      })) as RewriteSelectionResult
      return res.proposedText
    },
    [ctx],
  )

  return {
    autoSaveTimersRef,
    saveInFlightByPathRef,
    selfSavesInFlightRef,
    selfSaveAckTimestampsRef,
    selfSaveMetaRevConsumedInFlightRef,
    readReqSeqByPathRef,
    pendingEditAfterFetchRef,
    creating,
    creatingRef,
    pendingReloadTabKey,
    isNoteWriteInFlight,
    clearAutoSaveTimer,
    flushSave,
    scheduleAutoSave,
    flushEditingTabIfDirty,
    fetchNote,
    createNote,
    startEdit,
    completeEdit,
    setDraftContent,
    setDraftTitle,
    setEditorComposing,
    commitTitleRename,
    saveEdit,
    overwriteSave,
    reloadNote,
    requestReloadNote,
    confirmPendingReload,
    cancelPendingReload,
    historyDrawer,
    openAssistant,
    askAiForNote,
    askAiForSelection,
    searchNotesForLink,
    rewriteSelectionForNote,
  }
}
