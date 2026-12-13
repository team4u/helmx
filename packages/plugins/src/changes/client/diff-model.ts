/**
 * Pure data models, boundary parsers, URL target builders, and bounded word-diff
 * highlighter for `builtin:changes`. Zero React/DOM dependencies (Fast Refresh compliant).
 */
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffFileResult,
  GitDiffFileStatus,
  GitDiffHunk,
  GitDiffHunkRow,
  GitDiffSummary,
  WorkspaceDiffScope,
  WorkspaceInspectResult,
  WorktreeDiffScope,
} from '../../contracts-types.js'

const CHANGES_PLUGIN_ID = 'builtin:changes' as const
const CHANGES_SCREEN_ID = 'inspector' as const

export interface ManagedWorktreeSummaryView {
  id: string
  nodeId: string
  repoRoot: string
  path: string
  branch: string
  baseCommit: string
  baseBranch?: string
  parentConversationId: number
  conversationId?: number
  status: 'active' | 'removed'
  createdAt: number
  hold?: { pluginId: string; holdId: string; label: string; acquiredAt: number }
}

export interface WorktreeInspectView {
  record: ManagedWorktreeSummaryView
  exists: boolean
  unavailableReason?: 'removed' | 'directory_missing'
  currentBranch?: string
  currentHead?: string
  branchChanged?: boolean
  commitsAhead?: number
  unmergedCommits?: number
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  scope: WorktreeDiffScope
  selectedCommit?: string
  commits: GitDiffCommitEntry[]
  commitsTruncated: boolean
  summary: GitDiffSummary
  files: GitDiffFileEntry[]
  filesTruncated: boolean
}

export type ChangesTargetSelection =
  | { kind: 'worktree'; worktreeId: string }
  | { kind: 'workspace'; conversationId: number; terminalId?: undefined }
  | { kind: 'workspace'; terminalId: string; conversationId?: undefined }

export interface WordSegment {
  text: string
  changed: boolean
}

export interface DecoratedHunkRow extends GitDiffHunkRow {
  word?: WordSegment[]
}

export interface DecoratedHunk extends Omit<GitDiffHunk, 'rows'> {
  rows: DecoratedHunkRow[]
}

const FILE_STATUSES = new Set<GitDiffFileStatus>(['M', 'A', 'D', 'R', 'C', 'U'])
const WORKTREE_SCOPES = new Set<WorktreeDiffScope>(['all', 'committed', 'uncommitted'])
const WORKSPACE_SCOPES = new Set<WorkspaceDiffScope>(['working', 'unpushed', 'commit', 'since'])
const DIFF_BASES = new Set<'baseCommit' | 'HEAD' | 'upstream' | 'commit'>(['baseCommit', 'HEAD', 'upstream', 'commit'])

const WORD_DIFF_MAX_LINE_CHARS = 2_048
const WORD_DIFF_MAX_CELLS = 12_000

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const asNonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const asNonEmptyRaw = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const asInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
const asBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const asIn = <T extends string>(v: unknown, set: ReadonlySet<T>): T | undefined =>
  typeof v === 'string' && set.has(v as T) ? (v as T) : undefined

function parseStrictList<T>(raw: unknown, parseItem: (o: Record<string, unknown>) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: T[] = []
  for (const item of raw) {
    const o = asObj(item)
    const parsed = o !== undefined ? parseItem(o) : undefined
    if (parsed === undefined) return undefined
    out.push(parsed)
  }
  return out
}

function parseSummary(raw: unknown): GitDiffSummary | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const totalFiles = asInt(o['totalFiles'])
  const additions = asInt(o['additions'])
  const deletions = asInt(o['deletions'])
  const untrackedCount = asInt(o['untrackedCount'])
  const dirtyFileCount = asInt(o['dirtyFileCount'])
  if (
    totalFiles === undefined ||
    additions === undefined ||
    deletions === undefined ||
    untrackedCount === undefined ||
    dirtyFileCount === undefined
  ) {
    return undefined
  }
  return { totalFiles, additions, deletions, untrackedCount, dirtyFileCount }
}

const parseFileEntries = (raw: unknown): GitDiffFileEntry[] | undefined =>
  parseStrictList(raw, (o) => {
    const path = asNonEmptyRaw(o['path'])
    const status = asIn(o['status'], FILE_STATUSES)
    const additions = asInt(o['additions'])
    const deletions = asInt(o['deletions'])
    const binary = asBool(o['binary'])
    const untracked = asBool(o['untracked'])
    if (
      path === undefined ||
      status === undefined ||
      additions === undefined ||
      deletions === undefined ||
      binary === undefined ||
      untracked === undefined
    ) {
      return undefined
    }
    const oldPath = asNonEmptyRaw(o['oldPath'])
    return { path, ...(oldPath ? { oldPath } : {}), status, additions, deletions, binary, untracked }
  })

const parseCommitEntries = (raw: unknown): GitDiffCommitEntry[] | undefined =>
  parseStrictList(raw, (o) => {
    const oid = asNonEmpty(o['oid'])
    const shortOid = asNonEmpty(o['shortOid'])
    const subject = asStr(o['subject'])
    const author = asStr(o['author'])
    const committedAt = asInt(o['committedAt'])
    if (
      oid === undefined ||
      shortOid === undefined ||
      subject === undefined ||
      author === undefined ||
      committedAt === undefined
    ) {
      return undefined
    }
    return { oid, shortOid, subject, author, committedAt, ...(o['unpushed'] === true ? { unpushed: true } : {}) }
  })

export function parseWorktreeRecord(raw: unknown): ManagedWorktreeSummaryView | undefined {
  const rec = asObj(raw)
  if (!rec) return undefined
  const id = asNonEmpty(rec['id'])
  const nodeId = asNonEmpty(rec['nodeId'])
  const path = asNonEmpty(rec['path'])
  const branch = asNonEmpty(rec['branch'])
  const status = rec['status'] ?? 'active'
  if (!id || !nodeId || !path || !branch || (status !== 'active' && status !== 'removed')) return undefined

  const baseBranch = asNonEmpty(rec['baseBranch'])
  const conversationId = typeof rec['conversationId'] === 'number' ? rec['conversationId'] : undefined
  const h = asObj(rec['hold'])
  const holdPlugin = h ? asNonEmpty(h['pluginId']) : undefined
  const holdId = h ? asNonEmpty(h['holdId']) : undefined
  const holdLabel = h ? asNonEmpty(h['label']) : undefined
  const hold =
    h && holdPlugin && holdId && holdLabel && typeof h['acquiredAt'] === 'number'
      ? { pluginId: holdPlugin, holdId, label: holdLabel, acquiredAt: h['acquiredAt'] }
      : undefined

  return {
    id,
    nodeId,
    repoRoot: asStr(rec['repoRoot']) ?? '',
    path,
    branch,
    baseCommit: asStr(rec['baseCommit']) ?? '',
    ...(baseBranch ? { baseBranch } : {}),
    parentConversationId: typeof rec['parentConversationId'] === 'number' ? rec['parentConversationId'] : 0,
    ...(conversationId !== undefined ? { conversationId } : {}),
    status,
    createdAt: typeof rec['createdAt'] === 'number' ? rec['createdAt'] : 0,
    ...(hold ? { hold } : {}),
  }
}

export function parseWorktreeListResult(raw: unknown): ManagedWorktreeSummaryView[] {
  const list = asObj(raw)?.['worktrees']
  if (!Array.isArray(list)) return []
  return list.map(parseWorktreeRecord).filter((item): item is ManagedWorktreeSummaryView => item !== undefined)
}

export function parseWorktreeInspectResult(raw: unknown): WorktreeInspectView | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const record = parseWorktreeRecord(o['record'])
  const exists = asBool(o['exists'])
  const commitsTruncated = asBool(o['commitsTruncated'])
  const filesTruncated = asBool(o['filesTruncated'])
  const scope = asIn(o['scope'], WORKTREE_SCOPES)
  const diffBase = asIn(o['diffBase'], DIFF_BASES)
  const summary = parseSummary(o['summary'])
  const files = parseFileEntries(o['files'])
  const commits = parseCommitEntries(o['commits'])
  if (
    !record ||
    exists === undefined ||
    commitsTruncated === undefined ||
    filesTruncated === undefined ||
    !scope ||
    !diffBase ||
    !summary ||
    !files ||
    !commits
  ) {
    return undefined
  }
  const rawUnavailable = asNonEmpty(o['unavailableReason'])
  if (rawUnavailable !== undefined && rawUnavailable !== 'removed' && rawUnavailable !== 'directory_missing') {
    return undefined
  }
  const unavailableReason: 'removed' | 'directory_missing' | undefined = rawUnavailable
  const commitsAhead = o['commitsAhead'] !== undefined ? asInt(o['commitsAhead']) : undefined
  const unmergedCommits = o['unmergedCommits'] !== undefined ? asInt(o['unmergedCommits']) : undefined
  if (
    (o['commitsAhead'] !== undefined && commitsAhead === undefined) ||
    (o['unmergedCommits'] !== undefined && unmergedCommits === undefined)
  ) {
    return undefined
  }
  const currentBranch = asNonEmpty(o['currentBranch'])
  const currentHead = asNonEmpty(o['currentHead'])
  const selectedCommit = asNonEmpty(o['selectedCommit'])

  return {
    record,
    exists,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(currentBranch ? { currentBranch } : {}),
    ...(currentHead ? { currentHead } : {}),
    ...(o['branchChanged'] === true ? { branchChanged: true } : {}),
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    ...(unmergedCommits !== undefined ? { unmergedCommits } : {}),
    diffBase,
    scope,
    ...(selectedCommit ? { selectedCommit } : {}),
    commits,
    commitsTruncated,
    summary,
    files,
    filesTruncated,
  }
}

export function parseWorkspaceInspectResult(raw: unknown): WorkspaceInspectResult | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const isGitRepo = asBool(o['isGitRepo'])
  const nodeId = asNonEmpty(o['nodeId'])
  const cwd = asStr(o['cwd'])
  if (isGitRepo === undefined || !nodeId || cwd === undefined) return undefined

  if (!isGitRepo) {
    const reason = o['nonGitReason']
    return reason === 'not_a_git_repo' || reason === 'bare_repository'
      ? { isGitRepo: false, nodeId, cwd, nonGitReason: reason }
      : undefined
  }

  const repoRoot = asNonEmpty(o['repoRoot'])
  const currentBranch = asNonEmpty(o['currentBranch'])
  const scope = asIn(o['scope'], WORKSPACE_SCOPES)
  const diffBase = asIn(o['diffBase'], DIFF_BASES)
  const commitsTruncated = asBool(o['commitsTruncated'])
  const filesTruncated = asBool(o['filesTruncated'])
  const summary = parseSummary(o['summary'])
  const files = parseFileEntries(o['files'])
  const commits = parseCommitEntries(o['commits'])
  if (
    !repoRoot ||
    !currentBranch ||
    !scope ||
    !diffBase ||
    commitsTruncated === undefined ||
    filesTruncated === undefined ||
    !summary ||
    !files ||
    !commits
  ) {
    return undefined
  }
  const currentHead = asNonEmpty(o['currentHead'])
  const upstream = asNonEmpty(o['upstream'])
  const ahead = asInt(o['commitsAheadOfUpstream'])
  const behind = asInt(o['commitsBehindUpstream'])
  const selectedCommit = asNonEmpty(o['selectedCommit'])
  const baseCommit = asNonEmpty(o['baseCommit'])

  return {
    isGitRepo: true,
    nodeId,
    cwd,
    repoRoot,
    currentBranch,
    ...(currentHead ? { currentHead } : {}),
    ...(upstream ? { upstream } : {}),
    ...(ahead !== undefined ? { commitsAheadOfUpstream: ahead } : {}),
    ...(behind !== undefined ? { commitsBehindUpstream: behind } : {}),
    scope,
    diffBase,
    ...(selectedCommit ? { selectedCommit } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    commits,
    commitsTruncated,
    summary,
    files,
    filesTruncated,
  }
}

export function parseGitDiffFileResult(raw: unknown): GitDiffFileResult | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const kind = o['kind']
  const filePath = asNonEmptyRaw(o['filePath'])
  if (!filePath) return undefined
  const oldPath = asNonEmptyRaw(o['oldPath'])

  if (kind === 'unchanged' || kind === 'absent') return { kind, filePath }
  if (kind === 'special_file') {
    const fileKind = asNonEmpty(o['fileKind'])
    return fileKind ? { kind: 'special_file', filePath, fileKind } : undefined
  }

  const status = asIn(o['status'], FILE_STATUSES)
  if (!status) return undefined
  const size = o['size'] !== undefined ? asInt(o['size']) : undefined

  if (kind === 'binary') {
    return { kind: 'binary', filePath, ...(oldPath ? { oldPath } : {}), status, ...(size !== undefined ? { size } : {}) }
  }

  const additions = asInt(o['additions'])
  const deletions = asInt(o['deletions'])
  if (additions === undefined || deletions === undefined) return undefined

  if (kind === 'too_large') {
    const reason = o['reason']
    if (reason !== 'line_budget_exceeded' && reason !== 'byte_limit_exceeded') return undefined
    return {
      kind: 'too_large',
      filePath,
      ...(oldPath ? { oldPath } : {}),
      status,
      reason,
      additions,
      deletions,
      ...(size !== undefined ? { size } : {}),
    }
  }

  if (kind !== 'diff' && kind !== 'untracked') return undefined
  const hunks = parseStrictList<GitDiffHunk>(o['hunks'], (ho) => {
    const oldStart = asInt(ho['oldStart'])
    const oldLines = asInt(ho['oldLines'])
    const newStart = asInt(ho['newStart'])
    const newLines = asInt(ho['newLines'])
    const header = asStr(ho['header'])
    if (
      oldStart === undefined ||
      oldLines === undefined ||
      newStart === undefined ||
      newLines === undefined ||
      header === undefined
    ) {
      return undefined
    }
    const rows = parseStrictList<GitDiffHunkRow>(ho['rows'], (ro) => {
      const rowKind = ro['kind']
      const text = asStr(ro['text'])
      if ((rowKind !== 'add' && rowKind !== 'remove' && rowKind !== 'context') || text === undefined) return undefined
      const oldLine = ro['oldLine'] !== undefined ? asInt(ro['oldLine']) : undefined
      const newLine = ro['newLine'] !== undefined ? asInt(ro['newLine']) : undefined
      return { kind: rowKind, ...(oldLine !== undefined ? { oldLine } : {}), ...(newLine !== undefined ? { newLine } : {}), text }
    })
    return rows ? { oldStart, oldLines, newStart, newLines, header, rows } : undefined
  })
  return hunks ? { kind, filePath, ...(oldPath ? { oldPath } : {}), status, additions, deletions, hunks } : undefined
}

/** Build declarative `screen:builtin:changes/inspector?...` target string (omitting empty params). */
export function buildChangesScreenTarget(params: {
  wt?: string
  conv?: number
  term?: string
  scope?: string
  commit?: string
  base?: string
  file?: string
}): string {
  const pairs: Array<[string, string]> = []
  for (const key of ['wt', 'term', 'scope', 'commit', 'base', 'file'] as const) {
    const val = params[key]?.trim()
    if (val) pairs.push([key, val])
  }
  if (params.conv !== undefined && Number.isSafeInteger(params.conv) && params.conv > 0) {
    pairs.splice(pairs.some(([k]) => k === 'wt') ? 1 : 0, 0, ['conv', String(params.conv)])
  }
  const base = `screen:${CHANGES_PLUGIN_ID}/${CHANGES_SCREEN_ID}`
  return pairs.length === 0 ? base : `${base}?${new URLSearchParams(pairs).toString()}`
}

export const normalizeWorktreeScopeParam = (raw: string | undefined): WorktreeDiffScope =>
  raw === 'committed' || raw === 'uncommitted' ? raw : 'all'

export const normalizeWorkspaceScopeParam = (raw: string | undefined): WorkspaceDiffScope =>
  raw === 'unpushed' || raw === 'commit' || raw === 'since' ? raw : 'working'

export function buildFileCacheKey(parts: {
  targetKey: string
  head?: string
  dirtyCount: number
  scope: string
  commit?: string
  base?: string
  filePath: string
  refreshSeq: number
}): string {
  return [
    parts.targetKey,
    parts.head ?? '',
    String(parts.dirtyCount),
    parts.scope,
    parts.commit ?? '',
    parts.base ?? '',
    parts.filePath,
    String(parts.refreshSeq),
  ].join('\u0000')
}

export function splitFilePath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf('/')
  return idx < 0 ? { dir: '', name: path } : { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) }
}

export function filterFiles(files: readonly GitDiffFileEntry[], query: string): GitDiffFileEntry[] {
  const q = query.trim().toLowerCase()
  return q === ''
    ? [...files]
    : files.filter((f) => f.path.toLowerCase().includes(q) || (f.oldPath?.toLowerCase().includes(q) ?? false))
}

function mergeSegments(segments: WordSegment[]): WordSegment[] {
  const merged: WordSegment[] = []
  for (const seg of segments) {
    if (seg.text === '') continue
    const last = merged.at(-1)
    if (last && last.changed === seg.changed) last.text += seg.text
    else merged.push({ ...seg })
  }
  return merged
}

/**
 * Compute bounded word-level diff segments for an isolated remove+add line pair.
 * Guarantees exact text reconstruction and skips huge/complex lines cleanly.
 */
export function computeWordDiffSegments(
  oldLine: string,
  newLine: string,
): { oldSegments: WordSegment[]; newSegments: WordSegment[] } | undefined {
  if (oldLine.length > WORD_DIFF_MAX_LINE_CHARS || newLine.length > WORD_DIFF_MAX_LINE_CHARS) return undefined
  const a = oldLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  const b = newLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  const m = a.length
  const n = b.length
  if (m === 0 || n === 0 || m * n > WORD_DIFF_MAX_CELLS) return undefined

  const width = n + 1
  const dp = new Uint16Array((m + 1) * width)
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * width
    const next = row + width
    const ai = a[i]!
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[row + j] = ai === b[j]! ? dp[next + j + 1]! + 1 : Math.max(dp[next + j]!, dp[row + j + 1]!)
    }
  }

  const oldSegs: WordSegment[] = []
  const newSegs: WordSegment[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i]! === b[j]!) {
      oldSegs.push({ text: a[i]!, changed: false })
      newSegs.push({ text: b[j]!, changed: false })
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      oldSegs.push({ text: a[i++]!, changed: true })
    } else {
      newSegs.push({ text: b[j++]!, changed: true })
    }
  }
  while (i < m) oldSegs.push({ text: a[i++]!, changed: true })
  while (j < n) newSegs.push({ text: b[j++]!, changed: true })
  return { oldSegments: mergeSegments(oldSegs), newSegments: mergeSegments(newSegs) }
}

export function decorateHunksWithWordDiff(hunks: readonly GitDiffHunk[]): DecoratedHunk[] {
  return hunks.map((hunk) => {
    const rows: DecoratedHunkRow[] = hunk.rows.map((r) => ({ ...r }))
    for (let i = 0; i < rows.length - 1; i += 1) {
      const cur = rows[i]!
      const nxt = rows[i + 1]!
      if (cur.kind !== 'remove' || nxt.kind !== 'add') continue
      if (rows[i - 1]?.kind === 'remove' || rows[i + 2]?.kind === 'add') continue
      const word = computeWordDiffSegments(cur.text, nxt.text)
      if (word) {
        cur.word = word.oldSegments
        nxt.word = word.newSegments
      }
    }
    return { ...hunk, rows }
  })
}

export function formatInspectGitCommand(params: {
  filePath: string
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  baseCommit?: string
  selectedCommit?: string
}): string {
  const quoted = JSON.stringify(params.filePath)
  if (params.diffBase === 'commit' && params.selectedCommit) {
    return `git show ${params.selectedCommit.slice(0, 12)} -- ${quoted}`
  }
  if (params.diffBase === 'upstream') return `git diff @{upstream}..HEAD -- ${quoted}`
  if (params.diffBase === 'baseCommit' && params.baseCommit) {
    return `git diff ${params.baseCommit.slice(0, 12)} -- ${quoted}`
  }
  return `git diff HEAD -- ${quoted}`
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

function isAbsolutePathLike(p: string): boolean {
  return p.startsWith('/') || WINDOWS_DRIVE_RE.test(p)
}

function normalizePosixPath(raw: string): string {
  const slash = raw.replace(/\\/g, '/')
  let prefix = ''
  let rest = slash
  if (WINDOWS_DRIVE_RE.test(slash)) {
    prefix = slash.slice(0, 2)
    rest = slash.slice(2)
    if (rest.startsWith('/')) {
      prefix += '/'
      rest = rest.slice(1)
    }
  } else if (slash.startsWith('/')) {
    prefix = '/'
    rest = slash.slice(1)
  }
  const stack: string[] = []
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack.at(-1) !== '..') stack.pop()
      else if (prefix === '') stack.push('..')
      continue
    }
    stack.push(part)
  }
  return `${prefix}${stack.join('/')}`
}

/** Joins an authoritative repository or worktree root with a repo-relative POSIX file path. */
export function joinRepoFilePath(rootDir: string, repoRelPath: string): string {
  const cleanRoot = normalizePosixPath(rootDir).replace(/\/+$/, '')
  const cleanRel = repoRelPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (cleanRoot === '') return cleanRel
  if (cleanRel === '') return cleanRoot
  return `${cleanRoot}/${cleanRel}`
}

/**
 * Resolves a workspace file preview's `(path, resolvedPath)` relative to `repoRoot`.
 * Returns `undefined` when the file lies outside `repoRoot` or cannot be normalized.
 */
export function resolveRepoRelativeFilePath(params: {
  repoRoot: string
  cwd: string
  path: string
  resolvedPath?: string
}): string | undefined {
  const normRoot = normalizePosixPath(params.repoRoot).replace(/\/+$/, '')
  if (normRoot === '' || !isAbsolutePathLike(normRoot)) return undefined

  const candidate =
    params.resolvedPath !== undefined && isAbsolutePathLike(params.resolvedPath)
      ? params.resolvedPath
      : isAbsolutePathLike(params.path)
        ? params.path
        : `${params.cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${params.path}`
  const normFull = normalizePosixPath(candidate)
  const rootPrefix = `${normRoot}/`
  const matches = WINDOWS_DRIVE_RE.test(normRoot)
    ? normFull.toLowerCase().startsWith(rootPrefix.toLowerCase())
    : normFull.startsWith(rootPrefix)
  if (!matches) return undefined
  const rel = normFull.slice(rootPrefix.length)
  return rel !== '' ? rel : undefined
}

/**
 * Resolves a repo-relative POSIX path against `(repoRoot, cwd)` into a cwd-relative POSIX path
 * suitable for `core:workspace` context references. Returns `undefined` when the file lies
 * outside `cwd` (e.g., a sibling package in a monorepo above the conversation's `cwd`).
 */
export function resolveCwdRelativeFilePath(params: {
  repoRoot: string
  cwd: string
  repoRelativePath: string
}): string | undefined {
  const normRoot = normalizePosixPath(params.repoRoot).replace(/\/+$/, '')
  const normCwd = normalizePosixPath(params.cwd).replace(/\/+$/, '')
  if (normRoot === '' || normCwd === '' || !isAbsolutePathLike(normRoot) || !isAbsolutePathLike(normCwd)) {
    return undefined
  }
  const cleanRel = params.repoRelativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (cleanRel === '') return undefined
  const normFull = normalizePosixPath(`${normRoot}/${cleanRel}`)
  const cwdPrefix = `${normCwd}/`
  const matches = WINDOWS_DRIVE_RE.test(normCwd)
    ? normFull.toLowerCase().startsWith(cwdPrefix.toLowerCase())
    : normFull.startsWith(cwdPrefix)
  if (!matches) return undefined
  const rel = normFull.slice(cwdPrefix.length)
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.includes('/../')) return undefined
  return rel
}

/** Returns the first 1-based changed line number in the new file for a structured diff result. */
export function firstDiffStartLine(result: GitDiffFileResult | undefined): number | undefined {
  if (result?.kind !== 'diff') return undefined
  for (const hunk of result.hunks) {
    for (const row of hunk.rows) {
      if (row.kind === 'add' && row.newLine !== undefined && row.newLine > 0) return row.newLine
    }
    if (hunk.newStart > 0) return hunk.newStart
  }
  return undefined
}
