/**
 * Read-only Git history inspection and opt-in `git init` for `builtin:notes`.
 */
import { HelmxError, type HelmxHostReadOnlyGitHistoryApi } from '@helmx/protocol'
import { NOTES_MAX_FILE_BYTES } from './contracts.js'
import { normalizeNoteRelPath } from './vault-path.js'

export interface VaultGitRepoInfo { gitAvailable: boolean; repoRoot?: string; isVaultOwnRepo: boolean; canInitGit: boolean }
export interface NoteGitHistoryEntry { rev: string; shortRev: string; date: string; timestamp: number; author: string; subject: string; path?: string }
export interface NoteGitHistoryResult { gitAvailable: boolean; entries: NoteGitHistoryEntry[] }
export interface NoteGitRevisionResult { rev: string; path: string; content: string }
export interface InitVaultGitResult { initialized: true; repoRoot: string }

const GIT_ERROR_MAP: Readonly<Record<string, [string, number, boolean]>> = {
  path_escape: ['notes_path_escape', 403, true],
  payload_too_large: ['notes_file_too_large', 413, true],
  git_unavailable: ['notes_git_unavailable', 501, false],
  git_already_initialized: ['notes_git_already_initialized', 409, false],
  git_error: ['notes_git_error', 500, false],
}

function mapHostGitError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    const mapped = GIT_ERROR_MAP[err.code]
    if (mapped) {
      const [code, status, attachPath] = mapped
      const details = attachPath ? { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) } : err.details
      throw new HelmxError(code, err.message, status, details)
    }
  }
  throw err
}

export async function detectVaultGitRepoViaHost(
  git: HelmxHostReadOnlyGitHistoryApi, nodeId: string, vaultRoot: string, signal?: AbortSignal,
): Promise<VaultGitRepoInfo> {
  try {
    const info = await git.detectRepo(nodeId, vaultRoot, signal)
    return { gitAvailable: info.gitAvailable, ...(info.repoRoot !== undefined ? { repoRoot: info.repoRoot } : {}), isVaultOwnRepo: info.isOwnRepo, canInitGit: info.canInitGit }
  } catch (err) {
    mapHostGitError(err)
  }
}

export async function listNoteGitHistoryViaHost(
  git: HelmxHostReadOnlyGitHistoryApi, nodeId: string, vaultRoot: string, relPath: string, limit?: number, signal?: AbortSignal,
): Promise<NoteGitHistoryResult> {
  const norm = normalizeNoteRelPath(relPath)
  return git.listFileHistory(nodeId, vaultRoot, norm, { ...(limit !== undefined ? { limit } : {}), ...(signal !== undefined ? { signal } : {}) })
    .catch((err) => mapHostGitError(err, norm))
}

export async function readNoteGitRevisionViaHost(
  git: HelmxHostReadOnlyGitHistoryApi, nodeId: string, vaultRoot: string, relPath: string, rev: string, signal?: AbortSignal,
): Promise<NoteGitRevisionResult> {
  const norm = normalizeNoteRelPath(relPath)
  return git.readFileRevision(nodeId, vaultRoot, norm, rev, { maxBytes: NOTES_MAX_FILE_BYTES, ...(signal !== undefined ? { signal } : {}) })
    .catch((err) => mapHostGitError(err, norm))
}

export async function initVaultGitRepoViaHost(
  git: HelmxHostReadOnlyGitHistoryApi, nodeId: string, vaultRoot: string, signal?: AbortSignal,
): Promise<InitVaultGitResult> {
  return git.initRepo(nodeId, vaultRoot, signal).catch((err) => mapHostGitError(err))
}
