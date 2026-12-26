/** Pure git-diff validation and `-z` / unified-diff parsers (zero Node/env side effects). */
import { omitUndefined, HelmxError } from '@helmx/protocol'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffHunk,
  GitDiffSummary,
} from './git-diff-types.js'

export interface ParsedPorcelainV2 {
  oid: string
  branch: string
  upstream?: string
  ahead?: number
  behind?: number
  dirtyFileCount: number
  untrackedPaths: string[]
}

export type NumstatEntry = Omit<GitDiffFileEntry, 'status' | 'untracked'>
export type NameStatusEntry = Pick<GitDiffFileEntry, 'path' | 'oldPath' | 'status'>

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Validate a repo-relative POSIX path from client/action input; rejects absolute paths, backslashes, traversal, and control chars. */
export function validateRelativeGitPath(rawPath: unknown, fieldName = 'filePath'): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new HelmxError('validation_error', `${fieldName} must be a non-empty relative path`, 400, { fieldName })
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new HelmxError('validation_error', `${fieldName} must not contain control characters`, 400, { fieldName })
  }
  if (rawPath.startsWith('/') || rawPath.includes('\\')) {
    throw new HelmxError('validation_error', `${fieldName} must be a relative POSIX path without leading "/" or "\\"`, 400, { fieldName, value: rawPath })
  }
  if (rawPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new HelmxError('validation_error', `${fieldName} must not contain empty, ".", or ".." path segments`, 400, { fieldName, value: rawPath })
  }
  return rawPath
}

/** Validate a commit SHA (7..64 hex chars) to prevent flag injection or arbitrary ref resolution. */
export function validateGitCommitSha(rawSha: unknown, fieldName = 'commit'): string {
  if (typeof rawSha !== 'string' || !COMMIT_SHA_RE.test(rawSha.trim())) {
    throw new HelmxError('validation_error', `${fieldName} must be a 7-64 character hexadecimal commit SHA`, 400, { fieldName })
  }
  return rawSha.trim()
}

/** Parse `git status --porcelain=v2 --branch --untracked-files=all -z`. */
export function parsePorcelainV2Z(output: string): ParsedPorcelainV2 {
  const tokens = output.split('\0')
  let oid = ''
  let branch = 'HEAD'
  let upstream: string | undefined
  let ahead: number | undefined
  let behind: number | undefined
  let dirtyFileCount = 0
  const untrackedPaths: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token === '') continue
    if (token.startsWith('# branch.oid ')) {
      const val = token.slice(13).trim()
      if (val !== '' && val !== '(initial)') oid = val
    } else if (token.startsWith('# branch.head ')) {
      const val = token.slice(14).trim()
      branch = val === '' || val === '(detached)' ? 'HEAD' : val
    } else if (token.startsWith('# branch.upstream ')) {
      const val = token.slice(18).trim()
      if (val !== '') upstream = val
    } else if (token.startsWith('# branch.ab ')) {
      const match = /^\+(\d+)\s+-(\d+)$/.exec(token.slice(12).trim())
      if (match) {
        ahead = Number.parseInt(match[1]!, 10)
        behind = Number.parseInt(match[2]!, 10)
      }
    } else if (token.startsWith('? ')) {
      dirtyFileCount += 1
      const path = token.slice(2)
      if (path !== '') untrackedPaths.push(path)
    } else if (token.startsWith('1 ') || token.startsWith('u ')) {
      dirtyFileCount += 1
    } else if (token.startsWith('2 ')) {
      dirtyFileCount += 1
      // In `-z` mode, rename/copy entries emit `<origPath>` as the immediately following NUL token.
      i += 1
    }
  }

  return {
    oid,
    branch,
    ...omitUndefined({ upstream, ahead, behind }),
    dirtyFileCount,
    untrackedPaths,
  }
}

// Both -z formats consume an extra original path for renames and copies.
function readPaths(tokens: Iterator<string, undefined>, paired: boolean) {
  const oldPath = paired ? tokens.next().value : undefined
  const path = tokens.next().value
  return path ? { path, ...(oldPath ? { oldPath } : {}) } : undefined
}

/** Parse `git diff --numstat -z --find-renames`. */
export function parseNumstatZ(output: string): NumstatEntry[] {
  const tokens = output.split('\0').values()
  const entries: NumstatEntry[] = []
  for (const token of tokens) {
    const fields = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(token)
    if (!fields) continue
    const paths = fields[3] ? { path: fields[3] } : readPaths(tokens, true)
    if (!paths) continue
    const binary = fields[1] === '-' || fields[2] === '-'
    const count = (v: string) => binary ? 0 : Math.max(0, Number.parseInt(v, 10) || 0)
    entries.push({ ...paths, additions: count(fields[1]!), deletions: count(fields[2]!), binary })
  }
  return entries
}

/** Parse `git diff --name-status -z --find-renames`. */
export function parseNameStatusZ(output: string): NameStatusEntry[] {
  const tokens = output.split('\0').values()
  const entries: NameStatusEntry[] = []
  for (const token of tokens) {
    if (!token) continue
    const code = token.charAt(0).toUpperCase()
    const paths = readPaths(tokens, code === 'R' || code === 'C')
    const status = code === 'A' || code === 'D' || code === 'R' || code === 'C' ? code : 'M'
    if (paths) entries.push({ ...paths, status })
  }
  return entries
}

/** Merge numstat, name-status, and untracked paths into a sorted bounded file list plus accurate full-set summary. */
export function mergeDiffFileEntries(
  numstats: readonly NumstatEntry[],
  nameStatuses: readonly NameStatusEntry[],
  untrackedPaths: readonly string[],
  dirtyFileCount: number,
  maxFiles = 500,
): { files: GitDiffFileEntry[]; filesTruncated: boolean; summary: GitDiffSummary } {
  const byPath = new Map<string, GitDiffFileEntry>()

  const empty = { additions: 0, deletions: 0, binary: false }
  for (const { path, oldPath, status } of nameStatuses) {
    byPath.set(path, { ...empty, path, status, ...omitUndefined({ oldPath }), untracked: false })
  }
  for (const { path, oldPath, additions, deletions, binary } of numstats) {
    const existing = byPath.get(path)
    byPath.set(path, {
      path, ...omitUndefined({ oldPath: existing?.oldPath ?? oldPath }),
      status: existing?.status ?? (oldPath !== undefined ? 'R' : 'M'),
      additions, deletions, binary, untracked: false,
    })
  }
  for (const path of untrackedPaths) {
    if (!byPath.has(path)) byPath.set(path, { ...empty, path, status: 'U', untracked: true })
  }

  const allFiles = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
  let additions = 0
  let deletions = 0
  for (const e of allFiles) { additions += e.additions; deletions += e.deletions }

  const filesTruncated = allFiles.length > maxFiles
  return {
    files: filesTruncated ? allFiles.slice(0, maxFiles) : allFiles,
    filesTruncated,
    summary: { totalFiles: allFiles.length, additions, deletions, untrackedCount: untrackedPaths.length, dirtyFileCount },
  }
}

/** Parse `git log -z --format=%H%x1f%h%x1f%s%x1f%an%x1f%ct`. */
export function parseGitLogZ(
  output: string,
  maxCommits: number,
  unpushedOids?: ReadonlySet<string>,
): { commits: GitDiffCommitEntry[]; commitsTruncated: boolean } {
  const records = output.split('\0').filter(Boolean)
  const commits: GitDiffCommitEntry[] = []

  for (const rec of records) {
    const parts = rec.split('\x1f')
    if (parts.length < 5) continue
    const oid = parts[0]!.trim()
    if (oid === '') continue
    if (commits.length < maxCommits) {
      const epochSec = Number.parseInt(parts[4] ?? '0', 10)
      commits.push({
        oid,
        shortOid: parts[1]!.trim() || oid.slice(0, 7),
        subject: parts[2] ?? '',
        author: parts[3] ?? '',
        committedAt: Number.isFinite(epochSec) && epochSec > 0 ? epochSec * 1000 : 0,
        ...(unpushedOids?.has(oid) ? { unpushed: true } : {}),
      })
    }
  }
  return { commits, commitsTruncated: records.length > maxCommits }
}

/** Parse a unified diff patch into structured hunks with real old/new line numbers. */
export function parseUnifiedDiffHunks(patch: string): GitDiffHunk[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const hunks: GitDiffHunk[] = []
  let current: GitDiffHunk | undefined
  let oldLine = 0
  let newLine = 0
  let oldRemaining = 0
  let newRemaining = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const m = HUNK_HEADER_RE.exec(line)
    if (m) {
      const oldStart = Number.parseInt(m[1]!, 10)
      const oldLines = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1
      const newStart = Number.parseInt(m[3]!, 10)
      const newLines = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1
      oldLine = oldStart
      newLine = newStart
      oldRemaining = oldLines
      newRemaining = newLines
      current = { oldStart, oldLines, newStart, newLines, header: line, rows: [] }
      hunks.push(current)
      continue
    }
    if (!current || (i === lines.length - 1 && line === '')) continue
    if (
      line.startsWith('diff --git ') ||
      (line.startsWith('--- ') &&
        (oldRemaining <= 0 ||
          ((lines[i + 1]?.startsWith('+++ ') ?? false) &&
            HUNK_HEADER_RE.test(lines[i + 2] ?? '') &&
            (oldRemaining !== 1 || newRemaining !== 1)))) ||
      (line.startsWith('+++ ') && newRemaining <= 0)
    ) {
      current = undefined
      continue
    }
    if (line.startsWith('\\ ')) continue
    if (line.startsWith('+')) {
      current.rows.push({ kind: 'add', newLine: newLine++, text: line.slice(1) })
      newRemaining -= 1
    } else if (line.startsWith('-')) {
      current.rows.push({ kind: 'remove', oldLine: oldLine++, text: line.slice(1) })
      oldRemaining -= 1
    } else if (line.startsWith(' ')) {
      current.rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) })
      oldRemaining -= 1
      newRemaining -= 1
    }
  }

  return hunks
}
