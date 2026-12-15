/** Compatibility boundary re-exporting editor session types & context hook over `NotesWorkspaceStore`. */
import { useNotesWorkspace } from './useNotesLibraryModel.ts'
export type { NoteHistoryDrawerModel } from './notes-workspace-store.ts'
export const useNoteEditorSession = () => useNotesWorkspace()
