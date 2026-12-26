/**
 * Pure data models, boundary parsers, and URL/path helpers for `builtin:changes`.
 * Zero React/DOM dependencies; self-contained inside `changes/client/` (Fast Refresh compliant).
 */
import { asRecord, isNonNegInt } from '@helmx/plugin-client'
import {
  GIT_DIFF_FILE_KINDS, GIT_DIFF_FILE_STATUSES, GIT_DIFF_LIMIT_REASONS, GIT_DIFF_ROW_KINDS, GIT_DIFF_SUMMARY_COUNTS,
  NON_GIT_REASONS, WORKSPACE_DIFF_BASES, WORKSPACE_DIFF_SCOPES,
} from '../git-diff-values.js'
import type { ManagedWorktreeRecord, WorktreeInspectResult } from '../../contracts.js'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffFileResult,
  GitDiffHunk,
  GitDiffSummary,
  WorkspaceDiffScope,
  WorkspaceInspectResult,
  WorktreeDiffScope,
} from '../../contracts-types.js'

const CHANGES_PLUGIN_ID = 'builtin:changes' as const
const CHANGES_SCREEN_ID = 'inspector' as const

export interface ManagedWorktreeSummaryView extends Pick<ManagedWorktreeRecord,
  'id' | 'nodeId' | 'repoRoot' | 'path' | 'branch' | 'baseCommit' | 'baseBranch' | 'parentConversationId' |
  'conversationId' | 'status' | 'createdAt' | 'hold'> {}

export interface WorktreeInspectView extends Omit<WorktreeInspectResult, 'record'> {
  record: ManagedWorktreeSummaryView
}

export type ChangesFileResult = GitDiffFileResult & { truncated?: true }

export type ChangesTargetSelection =
  | { kind: 'worktree'; worktreeId: string }
  | { kind: 'workspace'; conversationId: number; terminalId?: undefined }
  | { kind: 'workspace'; terminalId: string; conversationId?: undefined }

type Decoder<T> = (v: unknown) => T | undefined
export { asRecord as asObj }
const asObj = asRecord
const asStr: Decoder<string> = (v) => (typeof v === 'string' ? v : undefined)
export const asNonEmpty: Decoder<string> = (v) => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const asNonEmptyRaw: Decoder<string> = (v) => (typeof v === 'string' && v !== '' ? v : undefined)
const asInt: Decoder<number> = (v) => (isNonNegInt(v) ? v : undefined)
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

type Fields = Record<string, Decoder<unknown>>
type Decoded<F extends Fields> = { [K in keyof F]: Exclude<ReturnType<F[K]>, undefined> }

function decodeRecord<R extends Fields, O extends Fields = {}>(
  raw: unknown, req: R, opt?: O, strictOpt?: ReadonlySet<keyof O>,
): (Decoded<R> & Partial<Decoded<O>>) | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, dec] of Object.entries(req)) {
    const v = dec(o[k])
    if (v === undefined) return undefined
    out[k] = v
  }
  for (const [k, dec] of Object.entries(opt ?? {})) {
    if (o[k] === undefined) continue
    const v = dec(o[k])
    if (v !== undefined) out[k] = v
    else if (strictOpt?.has(k)) return undefined
  }
  return out as Decoded<R> & Partial<Decoded<O>>
}

const asFileKind = oneOf(...GIT_DIFF_FILE_KINDS)
const asFileStatus = oneOf(...GIT_DIFF_FILE_STATUSES)
const asLimitReason = oneOf(...GIT_DIFF_LIMIT_REASONS)
export const parseWorktreeDiffScope = oneOf<WorktreeDiffScope>('all', 'committed', 'uncommitted')
export const parseWorkspaceDiffScope = oneOf(...WORKSPACE_DIFF_SCOPES)
const asNonGitReason = oneOf(...NON_GIT_REASONS)
const asDiffBase = oneOf(...WORKSPACE_DIFF_BASES)
const asRowKind = oneOf(...GIT_DIFF_ROW_KINDS)

const SUMMARY_COUNT_DECODERS = Object.fromEntries(GIT_DIFF_SUMMARY_COUNTS.map((key) => [key, asInt])) as Record<keyof GitDiffSummary, typeof asInt>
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
  return decodeRecord(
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

const WT_STRICT_OPT = new Set(['commitsAhead', 'unmergedCommits'] as const)

export function parseWorktreeInspectResult(raw: unknown): WorktreeInspectView | undefined {
  const o = asObj(raw)
  if (!o) return undefined
  const rawUnavailable = asNonEmpty(o['unavailableReason'])
  if (rawUnavailable !== undefined && rawUnavailable !== 'removed' && rawUnavailable !== 'directory_missing') return undefined
  return decodeRecord(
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
  const repo = decodeRecord(
    raw,
    { repoRoot: asNonEmpty, currentBranch: asNonEmpty, scope: parseWorkspaceDiffScope, ...COMMON_INSPECT_REQ },
    { currentHead: asNonEmpty, upstream: asNonEmpty, commitsAheadOfUpstream: asInt, commitsBehindUpstream: asInt, selectedCommit: asNonEmpty, baseCommit: asNonEmpty },
  )
  return repo && { isGitRepo, nodeId, cwd, ...repo }
}

const parseHunkRow = (raw: unknown) => decodeRecord(raw, { kind: asRowKind, text: asStr }, { oldLine: asInt, newLine: asInt })
const parseHunks: Decoder<GitDiffHunk[]> = (raw) => parseStrictArray(raw, (item) =>
  decodeRecord(item, { oldStart: asInt, oldLines: asInt, newStart: asInt, newLines: asInt, header: asStr, rows: (rows) => parseStrictArray(rows, parseHunkRow) }),
)

export function parseGitDiffFileResult(raw: unknown): GitDiffFileResult | undefined {
  const obj = asObj(raw)
  if (!obj) return undefined
  const kind = asFileKind(obj.kind)
  if (!kind) return undefined
  const path = { filePath: asNonEmptyRaw }
  if (kind === 'unchanged' || kind === 'absent') return decodeRecord(obj, { kind: () => kind, ...path })
  if (kind === 'special_file') return decodeRecord(obj, { kind: () => kind, ...path, fileKind: asNonEmpty })

  const tracked = { ...path, status: asFileStatus }
  const optional = { oldPath: asNonEmptyRaw, size: asInt }
  if (kind === 'binary') return decodeRecord(obj, { kind: () => kind, ...tracked }, optional)
  const counts = { ...tracked, additions: asInt, deletions: asInt }
  if (kind === 'too_large') return decodeRecord(obj, { kind: () => kind, ...counts, reason: asLimitReason }, optional)
  return decodeRecord(obj, { kind: () => kind, ...counts, hunks: parseHunks }, { oldPath: asNonEmptyRaw })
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
const slashPath = (path: string) => path.replace(/\\/g, '/')
const absolute = (path: string) => path.startsWith('/') || WINDOWS_DRIVE_RE.test(path)

function normalizePath(raw: string) {
  const path = slashPath(raw)
  const prefix = /^(?:[a-z]:\/?|\/)/i.exec(path)?.[0] ?? ''
  const stack: string[] = []
  for (const part of path.slice(prefix.length).split('/')) {
    if (!part || part === '.') continue
    if (part !== '..') stack.push(part)
    else if (stack.length && stack.at(-1) !== '..') stack.pop()
    else if (!prefix) stack.push('..')
  }
  return prefix + stack.join('/')
}

function relativeTo(root: string, full: string) {
  const base = normalizePath(root)
  if (!absolute(base)) return
  const prefix = base.endsWith('/') ? base : `${base}/`
  const path = normalizePath(full)
  const same = WINDOWS_DRIVE_RE.test(base) ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix)
  if (same && path.length > prefix.length) return path.slice(prefix.length)
}

export function joinRepoFilePath(rootDir: string, repoRelPath: string): string {
  const root = normalizePath(rootDir)
  const file = slashPath(repoRelPath).replace(/^\/+/, '')
  return root && file && !root.endsWith('/') ? `${root}/${file}` : root + file
}

export function resolveRepoRelativeFilePath({ repoRoot, cwd, path, resolvedPath }: { repoRoot: string; cwd: string; path: string; resolvedPath?: string }): string | undefined {
  const file = resolvedPath && absolute(slashPath(resolvedPath)) ? resolvedPath : path
  return relativeTo(repoRoot, absolute(slashPath(file)) ? file : joinRepoFilePath(cwd, file))
}

export function resolveCwdRelativeFilePath({ repoRoot, cwd, repoRelativePath }: { repoRoot: string; cwd: string; repoRelativePath: string }): string | undefined {
  const file = slashPath(repoRelativePath)
  if (!file || file.split('/').includes('..') || !absolute(slashPath(repoRoot))) return
  return relativeTo(cwd, joinRepoFilePath(repoRoot, file))
}

export function normalizeTurnFilePath(rawPath: string, workspaceCwd?: string): { path: string; outsideCwd: boolean } {
  const path = rawPath.trim()
  const file = slashPath(path)
  // Never turn parent traversal into a draggable workspace reference, even after a matching prefix.
  if (file.split('/').includes('..') || file.startsWith('~/')) return { path, outsideCwd: true }
  if (!absolute(file)) return { path: file.replace(/^\.\//, '').replace(/\/+$/, ''), outsideCwd: false }
  const cwd = workspaceCwd?.trim()
  if (cwd && normalizePath(cwd) === normalizePath(file)) return { path: '.', outsideCwd: false }
  const relative = cwd && relativeTo(cwd, file)
  return relative ? { path: relative, outsideCwd: false } : { path, outsideCwd: true }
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
