/**
 * Pure data models, boundary parsers, and URL/path helpers for `builtin:changes`.
 * Zero React/DOM dependencies; self-contained inside `changes/client/` (Fast Refresh compliant).
 */
import {
  GIT_DIFF_FILE_KINDS, GIT_DIFF_FILE_STATUSES, GIT_DIFF_LIMIT_REASONS, GIT_DIFF_ROW_KINDS, GIT_DIFF_SUMMARY_COUNTS,
  NON_GIT_REASONS, WORKSPACE_DIFF_BASES, WORKSPACE_DIFF_SCOPES,
} from '../git-diff-values.js'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffFileResult,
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
  id: string; nodeId: string; repoRoot: string; path: string; branch: string; baseCommit: string
  baseBranch?: string; parentConversationId: number; conversationId?: number
  status: 'active' | 'removed'; createdAt: number
  hold?: { pluginId: string; holdId: string; label: string; acquiredAt: number }
}

export interface WorktreeInspectView {
  record: ManagedWorktreeSummaryView; exists: boolean
  unavailableReason?: 'removed' | 'directory_missing'
  currentBranch?: string; currentHead?: string; branchChanged?: boolean
  commitsAhead?: number; unmergedCommits?: number
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'; scope: WorktreeDiffScope
  selectedCommit?: string; commits: GitDiffCommitEntry[]; commitsTruncated: boolean
  summary: GitDiffSummary; files: GitDiffFileEntry[]; filesTruncated: boolean
}

export type ChangesTargetSelection =
  | { kind: 'worktree'; worktreeId: string }
  | { kind: 'workspace'; conversationId: number; terminalId?: undefined }
  | { kind: 'workspace'; terminalId: string; conversationId?: undefined }

type Decoder<T> = (v: unknown) => T | undefined
export const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const asStr: Decoder<string> = (v) => (typeof v === 'string' ? v : undefined)
export const asNonEmpty: Decoder<string> = (v) => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const asNonEmptyRaw: Decoder<string> = (v) => (typeof v === 'string' && v !== '' ? v : undefined)
const asInt: Decoder<number> = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
const asNum: Decoder<number> = (v) => (typeof v === 'number' ? v : undefined)
const asBool: Decoder<boolean> = (v) => (typeof v === 'boolean' ? v : undefined)
const asTrue: Decoder<true> = (v) => (v === true ? true : undefined)
const oneOf = <T extends string>(...values: readonly T[]): Decoder<T> => {
  const choices = new Set(values)
  return (value) => typeof value === 'string' && choices.has(value as T) ? value as T : undefined
}

function parseStrictArray<T>(raw: unknown, parse: Decoder<T>): T[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: T[] = []
  for (const item of raw) {
    const parsed = parse(item)
    if (parsed === undefined) return undefined
    items.push(parsed)
  }
  return items
}

function decodeRecord<T>(
  raw: unknown,
  req: Record<string, Decoder<unknown>>,
  opt?: Record<string, Decoder<unknown>>,
  strictOpt?: ReadonlySet<string>,
): T | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, dec] of Object.entries(req)) {
    const v = dec(o[k])
    if (v === undefined) return undefined
    out[k] = v
  }
  if (opt) {
    for (const [k, dec] of Object.entries(opt)) {
      if (o[k] === undefined) continue
      const v = dec(o[k])
      if (v === undefined) { if (strictOpt?.has(k)) return undefined; continue }
      out[k] = v
    }
  }
  return out as T
}

const asFileKind = oneOf(...GIT_DIFF_FILE_KINDS)
const asFileStatus = oneOf(...GIT_DIFF_FILE_STATUSES)
const asLimitReason = oneOf(...GIT_DIFF_LIMIT_REASONS)
export const parseWorktreeDiffScope = oneOf<WorktreeDiffScope>('all', 'committed', 'uncommitted')
export const parseWorkspaceDiffScope = oneOf(...WORKSPACE_DIFF_SCOPES)
const asNonGitReason = oneOf(...NON_GIT_REASONS)
const asDiffBase = oneOf(...WORKSPACE_DIFF_BASES)
const asRowKind = oneOf(...GIT_DIFF_ROW_KINDS)

const SUMMARY_COUNT_DECODERS = Object.fromEntries(GIT_DIFF_SUMMARY_COUNTS.map((key) => [key, asInt]))
const parseSummary: Decoder<GitDiffSummary> = (raw) => decodeRecord(raw, SUMMARY_COUNT_DECODERS)
const parseFileEntries: Decoder<GitDiffFileEntry[]> = (raw) => parseStrictArray(raw, (item) =>
  decodeRecord(item, { path: asNonEmptyRaw, status: asFileStatus, additions: asInt, deletions: asInt, binary: asBool, untracked: asBool }, { oldPath: asNonEmptyRaw }),
)
const parseCommitEntries: Decoder<GitDiffCommitEntry[]> = (raw) => parseStrictArray(raw, (item) =>
  decodeRecord(item, { oid: asNonEmpty, shortOid: asNonEmpty, subject: asStr, author: asStr, committedAt: asInt }, { unpushed: asTrue }),
)
const parseHold: Decoder<NonNullable<ManagedWorktreeSummaryView['hold']>> = (raw) =>
  decodeRecord(raw, { pluginId: asNonEmpty, holdId: asNonEmpty, label: asNonEmpty, acquiredAt: asNum })

const COMMON_INSPECT_REQ = {
  diffBase: asDiffBase,
  commitsTruncated: asBool,
  filesTruncated: asBool,
  summary: parseSummary,
  files: parseFileEntries,
  commits: parseCommitEntries,
}

export function parseWorktreeRecord(raw: unknown): ManagedWorktreeSummaryView | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  return decodeRecord<ManagedWorktreeSummaryView>(
    {
      ...o,
      status: o['status'] ?? 'active',
      repoRoot: asStr(o['repoRoot']) ?? '',
      baseCommit: asStr(o['baseCommit']) ?? '',
      parentConversationId: asNum(o['parentConversationId']) ?? 0,
      createdAt: asNum(o['createdAt']) ?? 0,
    },
    { id: asNonEmpty, nodeId: asNonEmpty, path: asNonEmpty, branch: asNonEmpty, status: oneOf('active', 'removed'), repoRoot: asStr, baseCommit: asStr, parentConversationId: asNum, createdAt: asNum },
    { baseBranch: asNonEmpty, conversationId: asNum, hold: parseHold },
  )
}

export function parseWorktreeListResult(raw: unknown): ManagedWorktreeSummaryView[] {
  const list = asObj(raw)?.['worktrees']
  return Array.isArray(list) ? list.map(parseWorktreeRecord).filter((item): item is ManagedWorktreeSummaryView => item !== undefined) : []
}

const WT_STRICT_OPT = new Set(['commitsAhead', 'unmergedCommits'])

export function parseWorktreeInspectResult(raw: unknown): WorktreeInspectView | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const rawUnavailable = asNonEmpty(o['unavailableReason'])
  if (rawUnavailable !== undefined && rawUnavailable !== 'removed' && rawUnavailable !== 'directory_missing') return undefined
  return decodeRecord<WorktreeInspectView>(
    o,
    { record: parseWorktreeRecord, exists: asBool, scope: parseWorktreeDiffScope, ...COMMON_INSPECT_REQ },
    { unavailableReason: oneOf('removed', 'directory_missing'), currentBranch: asNonEmpty, currentHead: asNonEmpty, branchChanged: asTrue, commitsAhead: asInt, unmergedCommits: asInt, selectedCommit: asNonEmpty },
    WT_STRICT_OPT,
  )
}

export function parseWorkspaceInspectResult(raw: unknown): WorkspaceInspectResult | undefined {
  const obj = asObj(raw)
  if (!obj) return undefined
  const { isGitRepo, cwd } = obj
  const nodeId = asNonEmpty(obj['nodeId'])
  if (typeof isGitRepo !== 'boolean' || typeof cwd !== 'string' || nodeId === undefined) return undefined
  if (!isGitRepo) {
    const nonGitReason = asNonGitReason(obj['nonGitReason'])
    return nonGitReason ? { isGitRepo, nodeId, cwd, nonGitReason } : undefined
  }
  type RepoFields = Omit<Extract<WorkspaceInspectResult, { isGitRepo: true }>, 'isGitRepo' | 'nodeId' | 'cwd'>
  const repo = decodeRecord<RepoFields>(
    raw,
    { repoRoot: asNonEmpty, currentBranch: asNonEmpty, scope: parseWorkspaceDiffScope, ...COMMON_INSPECT_REQ },
    { currentHead: asNonEmpty, upstream: asNonEmpty, commitsAheadOfUpstream: asInt, commitsBehindUpstream: asInt, selectedCommit: asNonEmpty, baseCommit: asNonEmpty },
  )
  return repo && { isGitRepo, nodeId, cwd, ...repo }
}

const parseHunkRow = (raw: unknown) => decodeRecord<GitDiffHunkRow>(raw, { kind: asRowKind, text: asStr }, { oldLine: asInt, newLine: asInt })
const parseHunks: Decoder<GitDiffHunk[]> = (raw) => parseStrictArray(raw, (item) =>
  decodeRecord(item, { oldStart: asInt, oldLines: asInt, newStart: asInt, newLines: asInt, header: asStr, rows: (rows) => parseStrictArray(rows, parseHunkRow) }),
)

export function parseGitDiffFileResult(raw: unknown): GitDiffFileResult | undefined {
  const obj = asObj(raw)
  if (!obj) return undefined
  const filePath = asNonEmptyRaw(obj['filePath']), kind = asFileKind(obj['kind'])
  if (filePath === undefined || kind === undefined) return undefined
  if (kind === 'unchanged' || kind === 'absent') return { kind, filePath }
  if (kind === 'special_file') {
    const fileKind = asNonEmpty(obj['fileKind'])
    return fileKind === undefined ? undefined : { kind, filePath, fileKind }
  }

  const status = asFileStatus(obj['status'])
  if (status === undefined) return undefined
  const oldPath = asNonEmptyRaw(obj['oldPath'])
  const size = asInt(obj['size'])
  const pathFields = oldPath === undefined ? {} : { oldPath }
  const sizeFields = size === undefined ? {} : { size }
  if (kind === 'binary') return { kind, filePath, status, ...pathFields, ...sizeFields }

  const additions = asInt(obj['additions']), deletions = asInt(obj['deletions'])
  if (additions === undefined || deletions === undefined) return undefined
  if (kind === 'too_large') {
    const reason = asLimitReason(obj['reason'])
    return reason === undefined ? undefined : { kind, filePath, status, reason, additions, deletions, ...pathFields, ...sizeFields }
  }
  const hunks = parseHunks(obj['hunks'])
  return hunks === undefined ? undefined : { kind, filePath, status, additions, deletions, hunks, ...pathFields }
}

export function buildChangesScreenTarget(params: { wt?: string; conv?: number; term?: string; scope?: string; commit?: string; base?: string; file?: string }): string {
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
  parseWorktreeDiffScope(raw) ?? 'all'

export const normalizeWorkspaceScopeParam = (raw: string | undefined): WorkspaceDiffScope =>
  parseWorkspaceDiffScope(raw) ?? 'working'

export const buildFileCacheKey = (p: { targetKey: string; head?: string; dirtyCount: number; scope: string; commit?: string; base?: string; filePath: string; refreshSeq: number }): string =>
  [p.targetKey, p.head ?? '', String(p.dirtyCount), p.scope, p.commit ?? '', p.base ?? '', p.filePath, String(p.refreshSeq)].join('\u0000')

export function splitFilePath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf('/')
  return idx < 0 ? { dir: '', name: path } : { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) }
}

export function filterFiles(files: readonly GitDiffFileEntry[], query: string): GitDiffFileEntry[] {
  const q = query.trim().toLowerCase()
  return q === '' ? [...files] : files.filter((f) => f.path.toLowerCase().includes(q) || (f.oldPath?.toLowerCase().includes(q) ?? false))
}

export function formatInspectGitCommand(p: { filePath: string; diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'; baseCommit?: string; selectedCommit?: string }): string {
  const quoted = JSON.stringify(p.filePath)
  if (p.diffBase === 'commit' && p.selectedCommit) return `git show ${p.selectedCommit.slice(0, 12)} -- ${quoted}`
  if (p.diffBase === 'upstream') return `git diff @{upstream}..HEAD -- ${quoted}`
  if (p.diffBase === 'baseCommit' && p.baseCommit) return `git diff ${p.baseCommit.slice(0, 12)} -- ${quoted}`
  return `git diff HEAD -- ${quoted}`
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/
const isAbsolutePathLike = (p: string): boolean => p.startsWith('/') || WINDOWS_DRIVE_RE.test(p)

function normalizePosixPath(raw: string): string {
  const slash = raw.replace(/\\/g, '/')
  let prefix = ''
  let rest = slash
  if (WINDOWS_DRIVE_RE.test(slash)) {
    prefix = slash.slice(0, 2) + (slash[2] === '/' ? '/' : '')
    rest = slash.slice(prefix.length)
  } else if (slash.startsWith('/')) {
    prefix = '/'
    rest = slash.slice(1)
  }
  const stack: string[] = []
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (stack.length > 0 && stack.at(-1) !== '..') stack.pop(); else if (prefix === '') stack.push('..') }
    else stack.push(part)
  }
  return `${prefix}${stack.join('/')}`
}

function stripAbsolutePrefix(baseDir: string, fullPath: string): string | undefined {
  const normBase = normalizePosixPath(baseDir).replace(/\/+$/, '')
  if (!normBase || !isAbsolutePathLike(normBase)) return undefined
  const normFull = normalizePosixPath(fullPath)
  const prefix = `${normBase}/`
  const matches = WINDOWS_DRIVE_RE.test(normBase) ? normFull.toLowerCase().startsWith(prefix.toLowerCase()) : normFull.startsWith(prefix)
  return matches && normFull.length > prefix.length ? normFull.slice(prefix.length) : undefined
}

export function joinRepoFilePath(rootDir: string, repoRelPath: string): string {
  const cleanRoot = normalizePosixPath(rootDir).replace(/\/+$/, '')
  const cleanRel = repoRelPath.replace(/\\/g, '/').replace(/^\/+/, '')
  return !cleanRoot ? cleanRel : !cleanRel ? cleanRoot : `${cleanRoot}/${cleanRel}`
}

export function resolveRepoRelativeFilePath(params: { repoRoot: string; cwd: string; path: string; resolvedPath?: string }): string | undefined {
  const candidate =
    params.resolvedPath !== undefined && isAbsolutePathLike(params.resolvedPath)
      ? params.resolvedPath
      : isAbsolutePathLike(params.path)
        ? params.path
        : `${params.cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${params.path}`
  return stripAbsolutePrefix(params.repoRoot, candidate)
}

export function resolveCwdRelativeFilePath(params: { repoRoot: string; cwd: string; repoRelativePath: string }): string | undefined {
  const normRoot = normalizePosixPath(params.repoRoot).replace(/\/+$/, '')
  const cleanRel = params.repoRelativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normRoot || !isAbsolutePathLike(normRoot) || !cleanRel) return undefined
  const rel = stripAbsolutePrefix(params.cwd, `${normRoot}/${cleanRel}`)
  return rel === undefined || rel === '..' || rel.startsWith('../') || rel.includes('/../') ? undefined : rel
}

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
