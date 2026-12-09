/**
 * Read-only Git history inspection and safe opt-in `git init` for `builtin:notes`,
 * always delegated to the host `readOnlyGitHistory` port so local and remote
 * POSIX/Windows Vaults share one code path.
 *
 * Safety invariants:
 * - NEVER executes `git checkout`, `git reset`, `git restore`, or any other
 *   working-tree-mutating Git command. Restoring an older revision is performed
 *   at a higher layer by feeding `readNoteGitRevisionViaHost` output into
 *   `saveVaultNoteWithFs` with an `expectedSha256` CAS lock.
 * - `normalizeNoteRelPath` rejects illegal/hidden/traversal paths before any host
 *   call; the host enforces Vault symlink containment, strict hex SHA validation
 *   (`^[0-9a-f]{7,40}$`), and the `NOTES_MAX_FILE_BYTES` revision cap.
 * - Generic host errors are mapped to `builtin:notes` contract codes
 *   (`notes_path_escape` / `notes_file_too_large` / `notes_git_unavailable` /
 *   `notes_git_already_initialized` / `notes_git_error`).
 */
import { HelmxError, type HelmxHostReadOnlyGitHistoryApi } from '@helmx/protocol'
import { NOTES_MAX_FILE_BYTES } from './contracts.js'
import { normalizeNoteRelPath } from './vault.js'

export interface VaultGitRepoInfo {
  gitAvailable: boolean
  repoRoot?: string
  isVaultOwnRepo: boolean
  canInitGit: boolean
}

export interface NoteGitHistoryEntry {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
  path?: string
}

export interface NoteGitHistoryResult {
  gitAvailable: boolean
  entries: NoteGitHistoryEntry[]
}

export interface NoteGitRevisionResult {
  rev: string
  path: string
  content: string
}

export interface InitVaultGitResult {
  initialized: true
  repoRoot: string
}

function mapHostGitError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    if (err.code === 'path_escape') {
      throw new HelmxError('notes_path_escape', err.message, 403, {
        ...(err.details ?? {}),
        ...(relPath !== undefined ? { path: relPath } : {}),
      })
    }
    if (err.code === 'payload_too_large') {
      throw new HelmxError('notes_file_too_large', err.message, 413, {
        ...(err.details ?? {}),
        ...(relPath !== undefined ? { path: relPath } : {}),
      })
    }
    if (err.code === 'git_unavailable') {
      throw new HelmxError('notes_git_unavailable', err.message, 501, err.details)
    }
    if (err.code === 'git_already_initialized') {
      throw new HelmxError('notes_git_already_initialized', err.message, 409, err.details)
    }
    if (err.code === 'git_error') {
      throw new HelmxError('notes_git_error', err.message, 500, err.details)
    }
    throw err
  }
  throw err
}

/** Detect Git repo status for a local or remote Vault via `ctx.host.readOnlyGitHistory.detectRepo`. */
export async function detectVaultGitRepoViaHost(
  git: HelmxHostReadOnlyGitHistoryApi,
  nodeId: string,
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<VaultGitRepoInfo> {
  try {
    const info = await git.detectRepo(nodeId, vaultRoot, signal)
    return {
      gitAvailable: info.gitAvailable,
      ...(info.repoRoot !== undefined ? { repoRoot: info.repoRoot } : {}),
      isVaultOwnRepo: info.isOwnRepo,
      canInitGit: info.canInitGit,
    }
  } catch (err) {
    mapHostGitError(err)
  }
}

/** List read-only Git history for a single Vault note via `ctx.host.readOnlyGitHistory.listFileHistory`. */
export async function listNoteGitHistoryViaHost(
  git: HelmxHostReadOnlyGitHistoryApi,
  nodeId: string,
  vaultRoot: string,
  relPath: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<NoteGitHistoryResult> {
  const normalizedRelPath = normalizeNoteRelPath(relPath)
  try {
    return await git.listFileHistory(nodeId, vaultRoot, normalizedRelPath, {
      ...(limit !== undefined ? { limit } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  } catch (err) {
    mapHostGitError(err, normalizedRelPath)
  }
}

/** Read a historical Git revision for a single Vault note via `ctx.host.readOnlyGitHistory.readFileRevision`. */
export async function readNoteGitRevisionViaHost(
  git: HelmxHostReadOnlyGitHistoryApi,
  nodeId: string,
  vaultRoot: string,
  relPath: string,
  rev: string,
  signal?: AbortSignal,
): Promise<NoteGitRevisionResult> {
  const normalizedRelPath = normalizeNoteRelPath(relPath)
  try {
    return await git.readFileRevision(nodeId, vaultRoot, normalizedRelPath, rev, {
      maxBytes: NOTES_MAX_FILE_BYTES,
      ...(signal !== undefined ? { signal } : {}),
    })
  } catch (err) {
    mapHostGitError(err, normalizedRelPath)
  }
}

/** Initialize a Git repo in a local or remote Vault via `ctx.host.readOnlyGitHistory.initRepo`. */
export async function initVaultGitRepoViaHost(
  git: HelmxHostReadOnlyGitHistoryApi,
  nodeId: string,
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<InitVaultGitResult> {
  try {
    return await git.initRepo(nodeId, vaultRoot, signal)
  } catch (err) {
    mapHostGitError(err)
  }
}
