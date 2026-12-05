/**
 * Per-note tab session shape shared by `useNotesLibraryModel` and its sub-hooks.
 * Lives in a leaf module so sub-hooks (save / tabs / history / assets / delete)
 * never need to import the orchestrating model hook.
 */
import type { NoteReadResult } from './models.ts'

export interface NoteTabSession {
  key: string
  vaultId: string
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

export function isNoteSessionDirty(session: NoteTabSession | undefined): boolean {
  return (
    session !== undefined &&
    session.editing &&
    session.note !== undefined &&
    session.draftContent !== session.note.content
  )
}
