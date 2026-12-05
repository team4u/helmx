/**
 * Autosave machinery for note sessions (`builtin:notes`): the per-note debounce timers,
 * the in-flight save ledger that serialises concurrent `flushSave` callers, the self-save
 * ack window used by the silent `meta.rev` refresh to defer, and `flushEditingTabIfDirty`
 * used before any tab switch / vault switch. Extracted from `useNotesLibraryModel`
 * because it is a self-contained state machine over `sessionsRef` + `updateTabState`.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import type { HelmxLocale, PluginClientContext } from '@helmx/protocol/browser'
import { updateTabMeta, type TabStripState } from '@helmx/ui'
import {
  getNoteBasenameTitle,
  isConflictError,
  vaultActionParam,
  type NoteReadResult,
  type NoteSaveResult,
} from './models.ts'
import { splitNoteSegments } from './note-segments.ts'
import { notesActionFailed } from './copy.ts'
import { isNoteSessionDirty, type NoteTabSession } from './note-session.ts'

function countSavedNoteLines(content: string): number {
  if (content === '') return 0
  const normalized = content.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (normalized.endsWith('\n')) lines.pop()
  return lines.length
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

export interface UseNoteSessionSaveInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  mountedRef: RefObject<boolean>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  patchSession: (notePath: string, updater: (prev: NoteTabSession) => NoteTabSession) => void
  updateTabState: (updater: (prev: TabStripState) => TabStripState) => void
  hasOpenTabAcrossVaults: (tabKey: string) => boolean
  autoSaveDelayMs: number
}

export interface NoteSessionSaveApi {
  autoSaveTimersRef: RefObject<Map<string, ReturnType<typeof setTimeout>>>
  saveInFlightByPathRef: RefObject<Map<string, Promise<boolean>>>
  selfSavesInFlightRef: RefObject<number>
  selfSaveAckTimestampsRef: RefObject<number[]>
  clearAutoSaveTimer: (notePath: string) => void
  flushSave: (notePath: string) => Promise<boolean>
  scheduleAutoSave: (notePath: string) => void
  flushEditingTabIfDirty: (notePath: string, nextKey?: string) => void
}

export function useNoteSessionSave(input: UseNoteSessionSaveInput): NoteSessionSaveApi {
  const {
    ctx,
    locale,
    mountedRef,
    sessionsRef,
    patchSession,
    updateTabState,
    hasOpenTabAcrossVaults,
    autoSaveDelayMs,
  } = input

  const autoSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const saveInFlightByPathRef = useRef<Map<string, Promise<boolean>>>(new Map())
  const selfSavesInFlightRef = useRef(0)
  const selfSaveAckTimestampsRef = useRef<number[]>([])

  useEffect(() => {
    return () => {
      for (const timer of autoSaveTimersRef.current.values()) {
        clearTimeout(timer)
      }
      autoSaveTimersRef.current.clear()
    }
  }, [])

  const clearAutoSaveTimer = useCallback((notePath: string): void => {
    const timer = autoSaveTimersRef.current.get(notePath)
    if (timer !== undefined) {
      clearTimeout(timer)
      autoSaveTimersRef.current.delete(notePath)
    }
  }, [])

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
              const targetVaultId = latest.vaultId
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
                  ...vaultActionParam(targetVaultId),
                  path: targetNote.path,
                  content: snapshotContent,
                  expectedSha256: targetNote.sha256,
                })) as NoteSaveResult

                const currentAfter = sessionsRef.current[notePath]
                if (
                  currentAfter === undefined ||
                  currentAfter.note === undefined ||
                  currentAfter.reloadSeq !== startReloadSeq ||
                  !hasOpenTabAcrossVaults(notePath)
                ) {
                  return false
                }

                selfSaveAckTimestampsRef.current.push(Date.now())
                // The server owns the title-source contract: adopt the normalized content it
                // actually wrote so the next autosave never re-persists a duplicate H1.
                const savedContent = res.content
                const nextTitle = deriveSavedNoteTitle(savedContent, targetNote.path)
                const lineCount = countSavedNoteLines(savedContent)
                const stillDirty =
                  currentAfter.editing && currentAfter.draftContent !== snapshotContent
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
                  // Only sync the draft when the user did not type during the in-flight save;
                  // a newer draft must never be clobbered (its own save re-normalizes).
                  draftContent:
                    existing.editing && existing.draftContent !== snapshotContent
                      ? existing.draftContent
                      : savedContent,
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
    [
      clearAutoSaveTimer,
      ctx,
      hasOpenTabAcrossVaults,
      locale,
      mountedRef,
      patchSession,
      sessionsRef,
      updateTabState,
    ],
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
      if (notePath === '') return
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
    [flushSave, sessionsRef],
  )

  return {
    autoSaveTimersRef,
    saveInFlightByPathRef,
    selfSavesInFlightRef,
    selfSaveAckTimestampsRef,
    clearAutoSaveTimer,
    flushSave,
    scheduleAutoSave,
    flushEditingTabIfDirty,
  }
}
