/**
 * Per-note tab session shape shared by `useNotesLibraryModel` and its sub-hooks.
 * Lives in a leaf module so sub-hooks (save / tabs / history / assets / delete)
 * never need to import the orchestrating model hook.
 */
import type { NoteReadResult } from './models.ts'

export interface NoteTabSession {
  key: string
  /** Stable React key preserved across in-place filename renames so Milkdown never remounts. */
  mountId: string
  vaultId: string
  path: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  draftContent: string
  /** Live title draft while editing; commits atomically via `notes.rename` on blur / Enter / Save / Done. */
  draftTitle: string | undefined
  renamingTitle: boolean
  titleError: string | undefined
  saving: boolean
  completing: boolean
  saveConflict: boolean
  /** Latest remote sha256 observed when a conflict was detected (enables safe CAS overwrite-save). */
  conflictRemoteSha256: string | undefined
  saveError: string | undefined
  lastSavedAt: number | undefined
  reloadSeq: number
  initialEditFocus: 'title' | 'body' | null
}

export function isNoteContentDirty(session: NoteTabSession | undefined): boolean {
  return (
    session !== undefined &&
    session.editing &&
    session.note !== undefined &&
    session.draftContent !== session.note.content
  )
}

export function hasPendingTitleRename(session: NoteTabSession | undefined): boolean {
  if (session === undefined || !session.editing || session.note === undefined) return false
  if (session.draftTitle === undefined) return false
  const trimmed = session.draftTitle.trim()
  return trimmed !== '' && trimmed !== session.note.title
}

export function isNoteSessionDirty(session: NoteTabSession | undefined): boolean {
  return isNoteContentDirty(session) || hasPendingTitleRename(session)
}
