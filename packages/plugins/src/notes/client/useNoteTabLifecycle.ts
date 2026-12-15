/** Compatibility boundary re-exporting tab lifecycle types & context hook over `NotesWorkspaceStore`. */
import { useNotesWorkspace } from './useNotesLibraryModel.ts'
export type { PendingDeleteAssetItem, PendingDeleteAssetsState, PendingDeleteTarget, PendingTabCloseRequest } from './notes-workspace-store.ts'
export const useNoteTabLifecycle = () => useNotesWorkspace()
