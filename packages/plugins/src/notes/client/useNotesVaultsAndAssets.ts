/** Compatibility boundary re-exporting vault/asset helpers & context hook over `NotesWorkspaceStore`. */
import { useNotesWorkspace } from './useNotesLibraryModel.ts'
export { addAssetPathToSessionMap, consumeAssetPathsFromSessionMap } from './notes-workspace-store.ts'
export const useNotesVaultsAndAssets = () => useNotesWorkspace()
