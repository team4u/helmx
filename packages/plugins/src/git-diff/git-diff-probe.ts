/**
 * Shared read-only Git probe engine for `builtin:worktree` and `builtin:changes`.
 * Uses `-z` metadata summaries, budgeted single-file diffs, and TOCTOU-safe `readFileBounded`.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { HelmxError, pathRulesForShape, targetPathShape } from '@helmx/protocol'
import { readFileBounded } from '@helmx/env-io'
import {
  mergeDiffFileEntries,
  parseGitLogZ,
  parseNameStatusZ,
  parseNumstatZ,
  parsePorcelainV2Z,
  parseUnifiedDiffHunks,
  validateGitCommitSha,
  validateRelativeGitPath,
  type ParsedPorcelainV2,
} from './git-diff-parser.js'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffFileResult,
  GitDiffFileStatus,
  GitDiffHunk,
  GitDiffSummary,
  WorkspaceDiffScope,
  WorktreeDiffScope,
} from './git-diff-types.js'

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
export const MAX_SUMMARY_FILES = 500
export const MAX_WORKTREE_COMMITS = 50
export const MAX_WORKSPACE_COMMITS = 30
export const MAX_FILE_DIFF_LINES = 4_000
export const MAX_FILE_DIFF_BYTES = 256 * 1024
const DEFAULT_CONTEXT_LINES = 3
const MAX_CONTEXT_LINES = 20
const GIT_PROBE_TIMEOUT_MS = 120_000
const DIAG_LIMIT = 2_000
const GIT_DIFF_BASE_ARGS = ['diff', '--no-ext-diff', '--no-textconv', '--find-renames'] as const
const GIT_SHOW_BASE_ARGS = ['show', '--format=', '--root', '-m', '--first-parent', '--no-ext-diff', '--no-textconv', '--find-renames'] as const

export interface GitDiffExecResult { ok: boolean; exitCode: number | null; output: string; timedOut: boolean }
export interface GitDiffNodePorts {
  exec: (nodeId: string, cwd: string, args: readonly string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<GitDiffExecResult>
  executionEnv: (nodeId: string, cwd: string) => ExecutionEnv
  redact: (text: string) => string
}
export type ProbeRepoRootResult =
  | { isGitRepo: true; repoRoot: string }
  | { isGitRepo: false; nonGitReason: 'not_a_git_repo' | 'bare_repository' }

export interface ProbeSummaryResult {
  currentBranch: string
  currentHead?: string
  upstream?: string
  commitsAheadOfUpstream?: number
  commitsBehindUpstream?: number
  commitsAhead?: number
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  selectedCommit?: string
  baseCommit?: string
  commits: GitDiffCommitEntry[]
  commitsTruncated: boolean
  summary: GitDiffSummary
  files: GitDiffFileEntry[]
  filesTruncated: boolean
}

type ProbeScopeTarget =
  | { mode: 'worktree'; scope: WorktreeDiffScope; baseCommit?: string; commit?: string }
  | { mode: 'workspace'; scope: WorkspaceDiffScope; commit?: string; baseCommit?: string }

export type ProbeSummaryOptions = ProbeScopeTarget & { nodeId: string; repoRoot: string; signal?: AbortSignal }
export type ProbeFileOptions = ProbeSummaryOptions & { filePath: string; oldPath?: string; contextLines?: number }

interface ResolvedDiffTarget {
  diffArgs: string[]
  includeUntracked: boolean
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  selectedCommit?: string
  baseCommit?: string
  emptyResult: boolean
}

function normalizeContextLines(contextLines?: number): number {
  if (contextLines === undefined) return DEFAULT_CONTEXT_LINES
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_CONTEXT_LINES) {
    throw new HelmxError('validation_error', `contextLines must be an integer in [0, ${MAX_CONTEXT_LINES}]`, 400, { contextLines })
  }
  return contextLines
}

function probeError(ports: Pick<GitDiffNodePorts, 'redact'>, nodeId: string, repoRoot: string, subcmd: string, output: string): HelmxError {
  const diag = ports.redact(output.trim()).slice(0, DIAG_LIMIT)
  return new HelmxError(
    'changes_probe_failed',
    `节点 ${nodeId} 执行 git ${subcmd} 失败（工作区 '${ports.redact(repoRoot)}'）：\n${diag}`,
    502,
    { nodeId, path: ports.redact(repoRoot), output: diag },
  )
}

const formatGitFailure = (res: GitDiffExecResult): string =>
  res.timedOut && !res.output.includes('timeout') ? `${res.output}\n[git timeout]` : res.output

const runGit = (
  ports: GitDiffNodePorts, nodeId: string, repoRoot: string, args: readonly string[], signal?: AbortSignal,
): Promise<GitDiffExecResult> =>
  ports.exec(nodeId, repoRoot, ['git', '-C', repoRoot, ...args], { timeoutMs: GIT_PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) })

async function runGitOrThrow(
  ports: GitDiffNodePorts, nodeId: string, repoRoot: string, args: readonly string[], signal?: AbortSignal,
): Promise<string> {
  const res = await runGit(ports, nodeId, repoRoot, args, signal)
  if (!res.ok || res.exitCode !== 0 || res.timedOut) {
    throw probeError(ports, nodeId, repoRoot, args[0] ?? 'command', formatGitFailure(res))
  }
  return res.output
}

/** Probe whether `(nodeId, cwd)` is inside a non-bare Git worktree; fails closed on offline/unexpected errors. */
export async function probeRepoRoot(
  ports: GitDiffNodePorts, nodeId: string, cwd: string, signal?: AbortSignal,
): Promise<ProbeRepoRootResult> {
  const rev = await runGit(ports, nodeId, cwd, ['rev-parse', '--path-format=absolute', '--is-bare-repository', '--show-toplevel'], signal)
  if (!rev.ok || rev.exitCode !== 0 || rev.timedOut) {
    if (rev.output.toLowerCase().includes('not a git repository')) return { isGitRepo: false, nonGitReason: 'not_a_git_repo' }
    let isBare = rev.output.replace(/\r\n/g, '\n').split('\n')[0]?.trim() === 'true'
    if (!isBare) {
      const bare = await runGit(ports, nodeId, cwd, ['rev-parse', '--is-bare-repository'], signal)
      isBare = bare.ok && bare.exitCode === 0 && bare.output.trim() === 'true'
    }
    if (isBare) return { isGitRepo: false, nonGitReason: 'bare_repository' }
    throw probeError(ports, nodeId, cwd, 'rev-parse', rev.output)
  }
  const lines = rev.output.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const [bareFlag = '', toplevel = ''] = lines
  if (bareFlag.trim() === 'true') return { isGitRepo: false, nonGitReason: 'bare_repository' }
  if (lines.length < 2 || toplevel.trim() === '') throw probeError(ports, nodeId, cwd, 'rev-parse', rev.output)
  return { isGitRepo: true, repoRoot: toplevel.trim() }
}

function resolveProbeDiffTarget(options: ProbeScopeTarget, status: ParsedPorcelainV2): ResolvedDiffTarget {
  const headOid = status.oid
  if (options.mode === 'worktree') {
    const safeBase = options.baseCommit ? validateGitCommitSha(options.baseCommit, 'baseCommit') : undefined
    const withBase = safeBase !== undefined ? { baseCommit: safeBase } : {}
    if (options.commit !== undefined) {
      const safeCommit = validateGitCommitSha(options.commit, 'commit')
      return { diffArgs: [...GIT_SHOW_BASE_ARGS, safeCommit], includeUntracked: false, diffBase: 'commit', selectedCommit: safeCommit, ...withBase, emptyResult: false }
    }
    if (options.scope === 'committed') {
      if (!safeBase || headOid === '') return { diffArgs: [], includeUntracked: false, diffBase: 'baseCommit', ...withBase, emptyResult: true }
      return { diffArgs: [...GIT_DIFF_BASE_ARGS, `${safeBase}..${headOid}`], includeUntracked: false, diffBase: 'baseCommit', baseCommit: safeBase, emptyResult: false }
    }
    const headOrEmpty = headOid !== '' ? 'HEAD' : EMPTY_TREE_SHA
    const ref = options.scope === 'uncommitted' ? headOrEmpty : (safeBase ?? headOrEmpty)
    return { diffArgs: [...GIT_DIFF_BASE_ARGS, ref], includeUntracked: true, diffBase: safeBase !== undefined ? 'baseCommit' : 'HEAD', ...withBase, emptyResult: false }
  }

  if (options.scope === 'unpushed') {
    if (!status.upstream || (status.ahead ?? 0) <= 0 || headOid === '') {
      return { diffArgs: [], includeUntracked: false, diffBase: 'upstream', emptyResult: true }
    }
    return { diffArgs: [...GIT_DIFF_BASE_ARGS, '@{upstream}..HEAD'], includeUntracked: false, diffBase: 'upstream', emptyResult: false }
  }
  if (options.scope === 'commit') {
    const targetCommit = options.commit !== undefined
      ? validateGitCommitSha(options.commit, 'commit')
      : headOid !== '' ? validateGitCommitSha(headOid, 'HEAD') : undefined
    if (!targetCommit) return { diffArgs: [], includeUntracked: false, diffBase: 'commit', emptyResult: true }
    return { diffArgs: [...GIT_SHOW_BASE_ARGS, targetCommit], includeUntracked: false, diffBase: 'commit', selectedCommit: targetCommit, emptyResult: false }
  }
  if (options.scope === 'since') {
    const safeBase = validateGitCommitSha(options.baseCommit, 'baseCommit')
    return { diffArgs: [...GIT_DIFF_BASE_ARGS, safeBase], includeUntracked: true, diffBase: 'baseCommit', baseCommit: safeBase, emptyResult: false }
  }
  return { diffArgs: [...GIT_DIFF_BASE_ARGS, headOid !== '' ? 'HEAD' : EMPTY_TREE_SHA], includeUntracked: true, diffBase: 'HEAD', emptyResult: false }
}

/** Lightweight structured summary probe (never runs unbounded full `git diff`). */
export async function probeGitSummary(ports: GitDiffNodePorts, options: ProbeSummaryOptions): Promise<ProbeSummaryResult> {
  const { nodeId, repoRoot, signal } = options
  const status = parsePorcelainV2Z(
    await runGitOrThrow(ports, nodeId, repoRoot, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'], signal),
  )
  if (status.oid !== '' && !/^[0-9a-f]{7,64}$/i.test(status.oid)) {
    throw probeError(ports, nodeId, repoRoot, 'status', `invalid branch.oid ${status.oid}`)
  }

  const target = resolveProbeDiffTarget(options, status)
  const maxCommits = options.mode === 'worktree' ? MAX_WORKTREE_COMMITS : MAX_WORKSPACE_COMMITS
  const worktreeRange =
    options.mode === 'worktree' && options.baseCommit && status.oid !== ''
      ? `${validateGitCommitSha(options.baseCommit, 'baseCommit')}..${status.oid}`
      : undefined
  const logRange = options.mode === 'worktree' ? worktreeRange : status.oid !== '' ? 'HEAD' : undefined

  const [numstatOut, nameStatusOut, logOut, unpushedOut, aheadOut] = await Promise.all([
    target.emptyResult ? '' : runGitOrThrow(ports, nodeId, repoRoot, [...target.diffArgs, '--numstat', '-z'], signal),
    target.emptyResult ? '' : runGitOrThrow(ports, nodeId, repoRoot, [...target.diffArgs, '--name-status', '-z'], signal),
    logRange
      ? runGitOrThrow(ports, nodeId, repoRoot, ['log', '--no-show-signature', '-z', `--max-count=${maxCommits + 1}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct', logRange], signal)
      : '',
    options.mode === 'workspace' && status.upstream && (status.ahead ?? 0) > 0 && status.oid !== ''
      ? runGitOrThrow(ports, nodeId, repoRoot, ['rev-list', '--max-count=200', '@{upstream}..HEAD'], signal)
      : '',
    worktreeRange ? runGitOrThrow(ports, nodeId, repoRoot, ['rev-list', '--count', worktreeRange], signal) : undefined,
  ])

  const unpushedOids = unpushedOut !== '' ? new Set(unpushedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) : undefined
  const parsedLog = parseGitLogZ(logOut, maxCommits, unpushedOids)
  const merged = mergeDiffFileEntries(
    parseNumstatZ(numstatOut),
    parseNameStatusZ(nameStatusOut),
    target.includeUntracked ? status.untrackedPaths : [],
    status.dirtyFileCount,
    MAX_SUMMARY_FILES,
  )

  const commitsAhead = aheadOut !== undefined ? Number.parseInt(aheadOut.trim(), 10) : undefined
  if (aheadOut !== undefined && (commitsAhead === undefined || !Number.isFinite(commitsAhead))) {
    throw probeError(ports, nodeId, repoRoot, 'rev-list', aheadOut)
  }

  return {
    currentBranch: ports.redact(status.branch),
    ...(status.oid !== '' ? { currentHead: ports.redact(status.oid) } : {}),
    ...(status.upstream !== undefined ? { upstream: ports.redact(status.upstream) } : {}),
    ...(status.ahead !== undefined ? { commitsAheadOfUpstream: status.ahead } : {}),
    ...(status.behind !== undefined ? { commitsBehindUpstream: status.behind } : {}),
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    diffBase: target.diffBase,
    ...(target.selectedCommit !== undefined ? { selectedCommit: target.selectedCommit } : {}),
    ...(target.baseCommit !== undefined ? { baseCommit: target.baseCommit } : {}),
    commits: parsedLog.commits.map((c) => ({ ...c, subject: ports.redact(c.subject), author: ports.redact(c.author) })),
    commitsTruncated: parsedLog.commitsTruncated,
    summary: merged.summary,
    files: merged.files.map((f) => ({ ...f, path: ports.redact(f.path), ...(f.oldPath !== undefined ? { oldPath: ports.redact(f.oldPath) } : {}) })),
    filesTruncated: merged.filesTruncated,
  }
}

const tooLargeResult = (
  filePath: string, oldPath: string | undefined, status: GitDiffFileStatus,
  reason: 'byte_limit_exceeded' | 'line_budget_exceeded', additions: number, deletions: number, size?: number,
): GitDiffFileResult => ({
  kind: 'too_large', filePath, ...(oldPath !== undefined ? { oldPath } : {}),
  status, reason, additions, deletions, ...(size !== undefined ? { size } : {}),
})

async function probeUntrackedFile(
  ports: GitDiffNodePorts, nodeId: string, repoRoot: string, filePath: string,
): Promise<GitDiffFileResult> {
  const env = ports.executionEnv(nodeId, repoRoot)
  const rootCanonical = await env.canonicalPath(repoRoot, BACKGROUND_CONTEXT)
  if (!rootCanonical.ok) {
    throw probeError(ports, nodeId, repoRoot, 'canonicalPath', `${rootCanonical.error.code}: ${rootCanonical.error.message}`)
  }
  const absPath = pathRulesForShape(targetPathShape(repoRoot)).join(repoRoot, ...filePath.split('/'))
  const read = await readFileBounded(env, absPath, {
    maxBytes: MAX_FILE_DIFF_BYTES, withinDir: rootCanonical.value, rejectBinary: true, context: BACKGROUND_CONTEXT,
  })
  const redactedPath = ports.redact(filePath)
  if (read.kind === 'absent') return { kind: 'absent', filePath: redactedPath }
  if (read.kind === 'refused') {
    const f = read.failure
    if (f.stage === 'outside_dir') return { kind: 'special_file', filePath: redactedPath, fileKind: 'symlink_outside_repo' }
    if (f.stage === 'not_regular_file') return { kind: 'special_file', filePath: redactedPath, fileKind: f.fileKind }
    if (f.stage === 'binary_file') return { kind: 'binary', filePath: redactedPath, status: 'U', size: f.size }
    if (f.stage === 'size_exceeded' || f.stage === 'read_exceeded') {
      return tooLargeResult(redactedPath, undefined, 'U', 'byte_limit_exceeded', 0, 0, f.stage === 'size_exceeded' ? f.size : f.bytesRead)
    }
    throw probeError(ports, nodeId, repoRoot, 'read_untracked', 'message' in f ? f.message : `bounded read failed (${f.stage})`)
  }

  const redactedText = ports.redact(read.text)
  const lines = redactedText === '' ? [] : redactedText.split(/\r?\n/)
  if (lines.length > 0 && lines.at(-1) === '') lines.pop()
  if (lines.length > MAX_FILE_DIFF_LINES) {
    return tooLargeResult(redactedPath, undefined, 'U', 'line_budget_exceeded', lines.length, 0)
  }
  const hunks: GitDiffHunk[] = [{
    oldStart: 0, oldLines: 0, newStart: lines.length > 0 ? 1 : 0, newLines: lines.length,
    header: lines.length > 0 ? `@@ -0,0 +1,${lines.length} @@` : '@@ -0,0 +0,0 @@',
    rows: lines.map((line, index) => ({ kind: 'add' as const, newLine: index + 1, text: line })),
  }]
  return { kind: 'untracked', filePath: redactedPath, status: 'U', additions: lines.length, deletions: 0, hunks }
}

/** Single-file on-demand diff or untracked preview probe with strict path validation and size/line budgets. */
export async function probeGitFileDiff(ports: GitDiffNodePorts, options: ProbeFileOptions): Promise<GitDiffFileResult> {
  const filePath = validateRelativeGitPath(options.filePath, 'filePath')
  const oldPath = options.oldPath !== undefined ? validateRelativeGitPath(options.oldPath, 'oldPath') : undefined
  const contextLines = normalizeContextLines(options.contextLines)
  const { nodeId, repoRoot, signal } = options

  const status = parsePorcelainV2Z(
    await runGitOrThrow(ports, nodeId, repoRoot, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z', '--', filePath], signal),
  )
  const target = resolveProbeDiffTarget(options, status)
  if (target.includeUntracked && status.untrackedPaths.includes(filePath)) {
    return probeUntrackedFile(ports, nodeId, repoRoot, filePath)
  }
  if (target.emptyResult) return { kind: 'unchanged', filePath: ports.redact(filePath) }

  const pathspecs = oldPath !== undefined && oldPath !== filePath ? ['--', oldPath, filePath] : ['--', filePath]
  const [numstatOut, nameStatusOut] = await Promise.all([
    runGitOrThrow(ports, nodeId, repoRoot, [...target.diffArgs, '--numstat', '-z', ...pathspecs], signal),
    runGitOrThrow(ports, nodeId, repoRoot, [...target.diffArgs, '--name-status', '-z', ...pathspecs], signal),
  ])
  const numstats = parseNumstatZ(numstatOut)
  const nameStatuses = parseNameStatusZ(nameStatusOut)
  const matchedStat = numstats.find((e) => e.path === filePath) ?? numstats[0]
  const matchedNameStatus = nameStatuses.find((e) => e.path === filePath) ?? nameStatuses[0]
  if (!matchedStat && !matchedNameStatus) return { kind: 'unchanged', filePath: ports.redact(filePath) }

  const resolvedStatus: GitDiffFileStatus = matchedNameStatus?.status ?? (matchedStat?.oldPath !== undefined ? 'R' : 'M')
  const resolvedOldPath = matchedNameStatus?.oldPath ?? matchedStat?.oldPath ?? oldPath
  const additions = matchedStat?.additions ?? 0
  const deletions = matchedStat?.deletions ?? 0
  const redactedFile = ports.redact(filePath)
  const redactedOld = resolvedOldPath !== undefined ? ports.redact(resolvedOldPath) : undefined

  if (matchedStat?.binary) {
    return { kind: 'binary', filePath: redactedFile, ...(redactedOld !== undefined ? { oldPath: redactedOld } : {}), status: resolvedStatus }
  }
  if (additions + deletions > MAX_FILE_DIFF_LINES) {
    return tooLargeResult(redactedFile, redactedOld, resolvedStatus, 'line_budget_exceeded', additions, deletions)
  }

  const patchArgs = [...target.diffArgs, `-U${contextLines}`, ...pathspecs]
  const patchRes = await runGit(ports, nodeId, repoRoot, patchArgs, signal)
  if (!patchRes.ok || patchRes.exitCode !== 0 || patchRes.timedOut) {
    if (patchRes.output.includes('output_limit_exceeded')) {
      return tooLargeResult(redactedFile, redactedOld, resolvedStatus, 'byte_limit_exceeded', additions, deletions)
    }
    throw probeError(ports, nodeId, repoRoot, patchArgs[0] ?? 'diff', formatGitFailure(patchRes))
  }

  const patchBytes = Buffer.byteLength(patchRes.output, 'utf8')
  if (patchBytes > MAX_FILE_DIFF_BYTES) {
    return tooLargeResult(redactedFile, redactedOld, resolvedStatus, 'byte_limit_exceeded', additions, deletions, patchBytes)
  }

  const hunks = parseUnifiedDiffHunks(patchRes.output).map((h) => ({
    ...h, header: ports.redact(h.header), rows: h.rows.map((r) => ({ ...r, text: ports.redact(r.text) })),
  }))
  return {
    kind: 'diff', filePath: redactedFile, ...(redactedOld !== undefined ? { oldPath: redactedOld } : {}),
    status: resolvedStatus, additions, deletions, hunks,
  }
}
