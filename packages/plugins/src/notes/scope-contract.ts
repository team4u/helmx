import type { ResourceRef } from '@helmx/protocol'

export const NOTES_SCOPE_CAPABILITY_ID = 'helmx.notes-scope'

export interface NotesScope {
  vault: string
  bindingId: string
  /** Vault-relative directory, or the empty string for the entire vault. */
  folder: string
  nodeId: string
  vaultPath: string
}

export interface NotesScopeReadResult {
  content: string
  truncated: boolean
  readMoreHint?: string
}

export interface NotesScopeReader {
  /** Authorize the saved association even after unmount. This never authorizes a live read. */
  savedVault(scope: NotesScope): ResourceRef
  /** Resolve the current binding without file I/O. Return [vault] for discovery or [note, vault] for a scoped path. */
  resolveAccess(scope: NotesScope, path?: string): readonly ResourceRef[]
  check(scope: NotesScope, signal?: AbortSignal): Promise<void>
  read(scope: NotesScope, options: { query?: string; path?: string; signal?: AbortSignal }): Promise<NotesScopeReadResult>
}
