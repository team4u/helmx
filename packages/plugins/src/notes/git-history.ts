/**
 * Read-only Git history inspection (`rev-parse`, `log`, `show`) and safe
 * opt-in `git init` for `builtin:notes`.
 *
 * Safety invariants:
 * - NEVER executes `git checkout`, `git reset`, `git restore`, or any other
 *   working-tree-mutating Git command. Restoring an older revision is performed
 *   at a higher layer by feeding `readNoteGitRevision` output into `saveVaultNote`
 *   with an `expectedSha256` CAS lock.
 * - Enforces `normalizeNoteRelPath` + `lstat`/`realpath` Vault containment on
 *   every path operation, strict hex SHA validation (`^[0-9a-f]{7,40}$`) on
 *   revision reads, and `NOTES_MAX_FILE_BYTES` output caps.
 * - Strips ambient `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` env variables
 *   so outer repository environments never pollute Vault probing.
 */
import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { HelmxError, type HelmxHostReadOnlyGitHistoryApi } from '@helmx/protocol'
import { NOTES_MAX_FILE_BYTES } from './contracts.js'
import { isPathInsideRoot, normalizeNoteRelPath, resolveVaultRealRoot } from './vault.js'

const execFileAsync = promisify(execFile)

const GIT_PROBE_TIMEOUT_MS = 5_000
const GIT_IO_TIMEOUT_MS = 10_000
const DEFAULT_HISTORY_LIMIT = 30
const MAX_HISTORY_LIMIT = 200
const STRICT_HEX_SHA_RE = /^[0-9a-f]{7,40}$/
const GIT_LOG_FORMAT = '%H%x1f%h%x1f%aI%x1f%at%x1f%an%x1f%s%x1e'

export interface GitExecOptions {
  /** Override git executable path (primarily for deterministic unit testing). */
  gitBin?: string
}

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

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  delete env.GIT_COMMON_DIR
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

function sameCanonicalPath(a: string, b: string): boolean {
  if (process.platform === 'win32') {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  }
  return path.resolve(a) === path.resolve(b)
}

function pathEscapeError(relPath: string): HelmxError {
  return new HelmxError(
    'notes_path_escape',
    `Note path '${relPath}' escapes the Notes Vault boundary`,
    403,
    { path: relPath },
  )
}

/**
 * Verify all existing path segments of `relPath` under `vaultReal` do not escape
 * the Vault via symlinks or hidden directories.
 */
async function assertVaultNoteContainment(vaultReal: string, relPath: string): Promise<void> {
  const segments = relPath.split('/')
  let cursor = vaultReal
  let leafExists = false

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    cursor = path.join(cursor, seg)
    let st
    try {
      st = await lstat(cursor)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
        return
      }
      throw err
    }

    if (st.isSymbolicLink()) {
      let targetReal: string
      try {
        targetReal = await realpath(cursor)
      } catch {
        throw pathEscapeError(relPath)
      }
      if (!isPathInsideRoot(vaultReal, targetReal)) {
        throw pathEscapeError(relPath)
      }
      const targetParts = path.relative(vaultReal, targetReal).split(path.sep)
      if (targetParts.some((part) => part.startsWith('.'))) {
        throw pathEscapeError(relPath)
      }
    }

    if (i === segments.length - 1) {
      leafExists = true
    }
  }

  if (leafExists) {
    const finalReal = await realpath(cursor)
    if (!isPathInsideRoot(vaultReal, finalReal)) {
      throw pathEscapeError(relPath)
    }
  }
}

async function isGitBinaryAvailable(gitBin: string): Promise<boolean> {
  try {
    await execFileAsync(gitBin, ['--version'], {
      timeout: GIT_PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizedGitEnv(),
      maxBuffer: 64 * 1024,
    })
    return true
  } catch {
    return false
  }
}

function toRepoPosixRelPath(repoRoot: string, vaultReal: string, relPath: string): string {
  const absTarget = path.join(vaultReal, ...relPath.split('/'))
  const relFromRepo = path.relative(repoRoot, absTarget)
  if (relFromRepo.startsWith('..') || path.isAbsolute(relFromRepo)) {
    throw pathEscapeError(relPath)
  }
  return relFromRepo.split(path.sep).join('/')
}

function extractStderrText(err: unknown): string {
  if (typeof err !== 'object' || err === null) return ''
  const stderr = (err as { stderr?: unknown }).stderr
  if (typeof stderr === 'string') return stderr
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf-8')
  return ''
}

function extractExitCode(err: unknown): number | string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  return (err as { code?: number | string }).code
}

/**
 * Detect whether `vaultRoot` resides inside a Git repository and whether it is
 * safe to initialize a new repository (`canInitGit === true` strictly when git
 * exists AND `vaultRoot` is not inside any existing Git repository).
 */
export async function detectVaultGitRepo(
  vaultRoot: string,
  options: GitExecOptions = {},
): Promise<VaultGitRepoInfo> {
  const gitBin = options.gitBin ?? 'git'
  const vaultReal = await resolveVaultRealRoot(vaultRoot)
  if (vaultReal === undefined) {
    const gitAvailable = await isGitBinaryAvailable(gitBin)
    return {
      gitAvailable,
      isVaultOwnRepo: false,
      canInitGit: false,
    }
  }

  try {
    const { stdout } = await execFileAsync(gitBin, ['rev-parse', '--show-toplevel'], {
      cwd: vaultReal,
      timeout: GIT_PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizedGitEnv(),
      maxBuffer: 256 * 1024,
    })
    const rawRoot = stdout.trim()
    if (rawRoot === '') {
      return {
        gitAvailable: true,
        isVaultOwnRepo: false,
        canInitGit: true,
      }
    }
    const repoRoot = await realpath(rawRoot).catch(() => path.resolve(rawRoot))
    return {
      gitAvailable: true,
      repoRoot,
      isVaultOwnRepo: sameCanonicalPath(repoRoot, vaultReal),
      canInitGit: false,
    }
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return {
        gitAvailable: false,
        isVaultOwnRepo: false,
        canInitGit: false,
      }
    }
    const stderr = extractStderrText(err).toLowerCase()
    const code = extractExitCode(err)
    if (stderr.includes('not a git repository') || code === 128) {
      return {
        gitAvailable: true,
        isVaultOwnRepo: false,
        canInitGit: true,
      }
    }
    return {
      gitAvailable: false,
      isVaultOwnRepo: false,
      canInitGit: false,
    }
  }
}

/**
 * Read-only commit history for a single Vault note (`git log --follow`).
 */
export async function listNoteGitHistory(
  vaultRoot: string,
  relPath: string,
  limit = DEFAULT_HISTORY_LIMIT,
  options: GitExecOptions = {},
): Promise<NoteGitHistoryResult> {
  const normalizedRelPath = normalizeNoteRelPath(relPath)
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    throw new HelmxError(
      'validation_error',
      `History limit must be a positive integer between 1 and ${MAX_HISTORY_LIMIT}`,
      400,
      { limit },
    )
  }
  const effectiveLimit = Math.min(MAX_HISTORY_LIMIT, limit)
  const gitBin = options.gitBin ?? 'git'

  const vaultReal = await resolveVaultRealRoot(vaultRoot)
  if (vaultReal === undefined) {
    const gitAvailable = await isGitBinaryAvailable(gitBin)
    return { gitAvailable, entries: [] }
  }

  await assertVaultNoteContainment(vaultReal, normalizedRelPath)

  const repo = await detectVaultGitRepo(vaultReal, options)
  if (!repo.gitAvailable || repo.repoRoot === undefined) {
    return { gitAvailable: repo.gitAvailable, entries: [] }
  }

  const repoRelPath = toRepoPosixRelPath(repo.repoRoot, vaultReal, normalizedRelPath)

  try {
    const { stdout } = await execFileAsync(
      gitBin,
      [
        'log',
        '--follow',
        `--max-count=${effectiveLimit}`,
        `--format=${GIT_LOG_FORMAT}`,
        '--',
        repoRelPath,
      ],
      {
        cwd: repo.repoRoot,
        timeout: GIT_IO_TIMEOUT_MS,
        windowsHide: true,
        env: sanitizedGitEnv(),
        maxBuffer: 2 * 1024 * 1024,
      },
    )

    const entries: NoteGitHistoryEntry[] = []
    for (const record of stdout.split('\x1e')) {
      const cleaned = record.replace(/^\r?\n/, '')
      if (cleaned === '') continue
      const parts = cleaned.split('\x1f')
      if (parts.length < 6) continue
      const [rev, shortRev, date, rawTimestamp, author, ...subjectParts] = parts
      if (!rev || !shortRev) continue
      const unixSec = Number(rawTimestamp)
      entries.push({
        rev,
        shortRev,
        date: date ?? '',
        timestamp: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
        author: author ?? '',
        subject: subjectParts.join('\x1f').trim(),
      })
    }

    return { gitAvailable: true, entries }
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return { gitAvailable: false, entries: [] }
    }
    const stderr = extractStderrText(err).toLowerCase()
    if (
      stderr.includes('does not have any commits yet') ||
      stderr.includes('unknown revision or path not in the working tree')
    ) {
      return { gitAvailable: true, entries: [] }
    }
    throw new HelmxError(
      'notes_git_error',
      `Failed to read Git history for '${normalizedRelPath}': ${stderr.trim() || String(err)}`,
      500,
      { path: normalizedRelPath },
    )
  }
}

/**
 * Read a historical revision of a Vault note strictly via read-only
 * `git show <rev>:<repoRelativePath>` with strict hex SHA validation and
 * `NOTES_MAX_FILE_BYTES` cap. Never touches the working tree.
 */
export async function readNoteGitRevision(
  vaultRoot: string,
  relPath: string,
  rev: string,
  options: GitExecOptions = {},
): Promise<NoteGitRevisionResult> {
  const normalizedRelPath = normalizeNoteRelPath(relPath)
  if (typeof rev !== 'string' || !STRICT_HEX_SHA_RE.test(rev.trim())) {
    throw new HelmxError(
      'validation_error',
      `Invalid Git revision '${String(rev)}': expected a 7-40 character lowercase hex commit SHA`,
      400,
      { rev },
    )
  }
  const cleanRev = rev.trim()
  const gitBin = options.gitBin ?? 'git'

  const vaultReal = await resolveVaultRealRoot(vaultRoot)
  if (vaultReal === undefined) {
    throw new HelmxError('not_found', `Notes Vault directory not found: '${vaultRoot}'`, 404, {
      vaultRoot,
    })
  }

  await assertVaultNoteContainment(vaultReal, normalizedRelPath)

  const repo = await detectVaultGitRepo(vaultReal, options)
  if (!repo.gitAvailable) {
    throw new HelmxError('notes_git_unavailable', 'Git binary is not available on this host', 501)
  }
  if (repo.repoRoot === undefined) {
    throw new HelmxError('not_found', 'Notes Vault is not inside a Git repository', 404, {
      path: normalizedRelPath,
    })
  }

  const repoRelPath = toRepoPosixRelPath(repo.repoRoot, vaultReal, normalizedRelPath)

  try {
    const { stdout } = await execFileAsync(gitBin, ['show', `${cleanRev}:${repoRelPath}`], {
      cwd: repo.repoRoot,
      encoding: 'buffer',
      timeout: GIT_IO_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizedGitEnv(),
      maxBuffer: NOTES_MAX_FILE_BYTES + 1024,
    })

    if (stdout.byteLength > NOTES_MAX_FILE_BYTES) {
      throw new HelmxError(
        'notes_file_too_large',
        `Revision '${cleanRev}' of '${normalizedRelPath}' exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${stdout.byteLength} bytes)`,
        413,
        {
          path: normalizedRelPath,
          rev: cleanRev,
          size: stdout.byteLength,
          maxBytes: NOTES_MAX_FILE_BYTES,
        },
      )
    }

    return {
      rev: cleanRev,
      path: normalizedRelPath,
      content: stdout.toString('utf-8'),
    }
  } catch (err) {
    if (err instanceof HelmxError) throw err
    if (isErrnoCode(err, 'ENOENT')) {
      throw new HelmxError('notes_git_unavailable', 'Git binary is not available on this host', 501)
    }
    if (extractExitCode(err) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new HelmxError(
        'notes_file_too_large',
        `Revision '${cleanRev}' of '${normalizedRelPath}' exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit`,
        413,
        { path: normalizedRelPath, rev: cleanRev, maxBytes: NOTES_MAX_FILE_BYTES },
      )
    }
    const stderr = extractStderrText(err)
    if (
      stderr.includes('does not exist in') ||
      stderr.includes('exists on disk, but not in') ||
      stderr.includes('invalid object name') ||
      stderr.includes('bad object') ||
      extractExitCode(err) === 128
    ) {
      throw new HelmxError(
        'not_found',
        `Revision '${cleanRev}' for note '${normalizedRelPath}' not found`,
        404,
        { path: normalizedRelPath, rev: cleanRev },
      )
    }
    throw new HelmxError(
      'notes_git_error',
      `Failed to read revision '${cleanRev}' of '${normalizedRelPath}': ${stderr.trim() || String(err)}`,
      500,
      { path: normalizedRelPath, rev: cleanRev },
    )
  }
}

/**
 * Safely initialize a Git repository inside `vaultRoot` ONLY when `canInitGit === true`.
 * Refuses with `409 notes_git_already_initialized` if already inside any Git repo,
 * or `501 notes_git_unavailable` if git binary is missing.
 */
export async function initVaultGitRepo(
  vaultRoot: string,
  options: GitExecOptions = {},
): Promise<InitVaultGitResult> {
  const gitBin = options.gitBin ?? 'git'
  const vaultReal = await resolveVaultRealRoot(vaultRoot)
  if (vaultReal === undefined) {
    throw new HelmxError('not_found', `Notes Vault directory not found: '${vaultRoot}'`, 404, {
      vaultRoot,
    })
  }

  const info = await detectVaultGitRepo(vaultReal, options)
  if (!info.gitAvailable) {
    throw new HelmxError('notes_git_unavailable', 'Git binary is not available on this host', 501)
  }
  if (!info.canInitGit) {
    throw new HelmxError(
      'notes_git_already_initialized',
      `Notes Vault is already inside a Git repository${info.repoRoot ? ` (${info.repoRoot})` : ''}`,
      409,
      { ...(info.repoRoot !== undefined ? { repoRoot: info.repoRoot } : {}) },
    )
  }

  try {
    await execFileAsync(gitBin, ['init'], {
      cwd: vaultReal,
      timeout: GIT_IO_TIMEOUT_MS,
      windowsHide: true,
      env: sanitizedGitEnv(),
      maxBuffer: 256 * 1024,
    })
    return {
      initialized: true,
      repoRoot: vaultReal,
    }
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      throw new HelmxError('notes_git_unavailable', 'Git binary is not available on this host', 501)
    }
    const stderr = extractStderrText(err)
    throw new HelmxError(
      'notes_git_error',
      `Failed to initialize Git repository in '${vaultReal}': ${stderr.trim() || String(err)}`,
      500,
      { vaultRoot: vaultReal },
    )
  }
}

// ---------------------------------------------------------------------------
// Cross-Node Host `readOnlyGitHistory` Adapters (Local + Remote POSIX/Windows)
// ---------------------------------------------------------------------------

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
