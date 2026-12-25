/**
 * 受管 worktree 只读检视与 resume 续接校验。
 */
import { HelmxError } from '@helmx/protocol'
import type { GitDiffFileResult, WorktreeDiffScope, WorktreeInspectResult } from '../contracts.js'
import { probeGitFileDiff, probeGitSummary, type GitDiffNodePorts } from '../git-diff/git-diff-probe.js'
import { validateGitCommitSha } from '../git-diff/git-diff-parser.js'
import {
  countUnmergedCommits,
  dirExistsOnNode,
  gitExec,
  probeWorktreeSource,
  resolveMergeReferenceHead,
  resolveRepoAuthority,
  verifyRegisteredWorktree,
  type WorktreeNodePorts,
} from './worktree-git.js'
import type { ManagedWorktreeRecord, WorktreeStore } from './worktree-store.js'

export type { WorktreeInspectResult }

export interface WorktreeInspectInput {
  worktreeId?: string
  conversationId?: number
  path?: string
  nodeId?: string
  scope?: WorktreeDiffScope
  commit?: string
  signal?: AbortSignal
}

export interface WorktreeInspectFileInput extends WorktreeInspectInput {
  filePath: string
  oldPath?: string
  contextLines?: number
}

const VALID_WORKTREE_SCOPES = new Set<WorktreeDiffScope>(['all', 'committed', 'uncommitted'])

function resolveInspectTarget(store: WorktreeStore, input: WorktreeInspectInput) {
  if (input.scope !== undefined && (typeof input.scope !== 'string' || !VALID_WORKTREE_SCOPES.has(input.scope))) {
    throw new HelmxError('validation_error', `scope must be one of all | committed | uncommitted (received ${String(input.scope)})`, 400)
  }
  return {
    scope: (input.scope ?? 'all') as WorktreeDiffScope,
    commit: input.commit !== undefined ? validateGitCommitSha(input.commit, 'commit') : undefined,
    record: store.resolveRecord(input, 'inspect'),
  }
}

function toGitDiffPorts(ports: WorktreeNodePorts, redact: (text: string) => string): GitDiffNodePorts {
  return {
    exec: (nodeId, cwd, args, options) => ports.exec(nodeId, cwd, args, options),
    executionEnv: (nodeId, cwd) => {
      if (ports.executionEnv === undefined) {
        throw new HelmxError('unsupported', 'executionEnv port is required to read untracked worktree files', 501)
      }
      return ports.executionEnv(nodeId, cwd)
    },
    redact,
  }
}

function rethrowAsWorktreeCheckError(record: ManagedWorktreeRecord, err: unknown): never {
  if (err instanceof HelmxError && err.code === 'changes_probe_failed') {
    throw new HelmxError('worktree_check_failed', err.message, err.status, { worktreeId: record.id, ...(err.details ?? {}) })
  }
  throw err
}

async function verifyInspectTarget(ports: WorktreeNodePorts, record: ManagedWorktreeRecord, signal?: AbortSignal) {
  const { id: worktreeId, nodeId, path, repoRoot } = record
  const mismatch = (reason: string) => new HelmxError(
    'worktree_mismatch', `无法检视受管工作树 '${path}'（节点 ${nodeId}，主仓 ${repoRoot}）：${reason}`,
    409, { worktreeId, nodeId, path, repoRoot },
  )
  if (!repoRoot?.trim()) throw mismatch('缺少主仓登记')
  const authority = await resolveRepoAuthority(ports, nodeId, repoRoot, signal)
  await verifyRegisteredWorktree(record, authority, mismatch, async () => {
    const tree = await probeWorktreeSource(ports, nodeId, path, signal)
    if (!tree.rev.ok || tree.bareFlag !== 'false' || !tree.commonDir || !tree.sourceToplevel) {
      const output = (ports.redact?.(tree.rev.output) ?? tree.rev.output).slice(0, 2000)
      throw new HelmxError('worktree_check_failed', `无法确认工作树 '${path}'（节点 ${nodeId}）的树根和 git common-dir：${output.trim()}`, 502, {
        worktreeId, nodeId, path, output,
      })
    }
    return tree
  })
  return authority
}

export async function inspectWorktree(
  ports: WorktreeNodePorts,
  store: WorktreeStore,
  redact: (text: string) => string,
  input: WorktreeInspectInput,
  signal?: AbortSignal,
): Promise<WorktreeInspectResult> {
  const { scope, commit, record } = resolveInspectTarget(store, input)
  const fallbackDiffBase: WorktreeInspectResult['diffBase'] =
    commit !== undefined ? 'commit' : record.baseCommit !== '' && scope !== 'uncommitted' ? 'baseCommit' : 'HEAD'

  const unavailable = (unavailableReason: 'removed' | 'directory_missing'): WorktreeInspectResult => ({
    record, exists: false, unavailableReason, diffBase: fallbackDiffBase, scope,
    ...(commit !== undefined ? { selectedCommit: commit } : {}),
    commits: [], commitsTruncated: false,
    summary: { totalFiles: 0, additions: 0, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
    files: [], filesTruncated: false,
  })
  if (record.status === 'removed') return unavailable('removed')
  if (!(await dirExistsOnNode(ports, record.nodeId, record.path))) return unavailable('directory_missing')

  const authority = await verifyInspectTarget(ports, record, signal)
  const [summaryRes, referenceHead] = await Promise.all([
    probeGitSummary(toGitDiffPorts(ports, redact), {
      mode: 'worktree', nodeId: record.nodeId, repoRoot: record.path, scope, baseCommit: record.baseCommit,
      ...(commit !== undefined ? { commit } : {}), signal,
    }).catch((err) => rethrowAsWorktreeCheckError(record, err)),
    resolveMergeReferenceHead(ports, {
      nodeId: record.nodeId, repoRoot: authority.mainPath, mainHead: authority.entries[0]!.head,
      mergedInto: undefined, baseBranch: record.baseBranch, signal,
    }),
  ])

  const targetRef = summaryRes.currentBranch && summaryRes.currentBranch !== 'HEAD' ? summaryRes.currentBranch : summaryRes.currentHead
  const unmergedCommits = targetRef
    ? await countUnmergedCommits(ports, record.nodeId, authority.mainPath, referenceHead, targetRef, signal)
    : undefined

  return {
    record, exists: true, currentBranch: summaryRes.currentBranch,
    ...(summaryRes.currentHead !== undefined ? { currentHead: summaryRes.currentHead } : {}),
    ...(summaryRes.currentBranch !== record.branch ? { branchChanged: true } : {}),
    ...(summaryRes.commitsAhead !== undefined ? { commitsAhead: summaryRes.commitsAhead } : {}),
    ...(unmergedCommits !== undefined ? { unmergedCommits } : {}),
    diffBase: summaryRes.diffBase, scope,
    ...(summaryRes.selectedCommit !== undefined ? { selectedCommit: summaryRes.selectedCommit } : {}),
    commits: summaryRes.commits, commitsTruncated: summaryRes.commitsTruncated,
    summary: summaryRes.summary, files: summaryRes.files, filesTruncated: summaryRes.filesTruncated,
  }
}

export async function inspectWorktreeFile(
  ports: WorktreeNodePorts,
  store: WorktreeStore,
  redact: (text: string) => string,
  input: WorktreeInspectFileInput,
  signal?: AbortSignal,
): Promise<GitDiffFileResult> {
  const { scope, commit, record } = resolveInspectTarget(store, input)
  if (record.status === 'removed' || !(await dirExistsOnNode(ports, record.nodeId, record.path))) {
    const reason = record.status === 'removed' ? '已被清理' : '目录不存在'
    throw new HelmxError('worktree_missing', `受管 worktree '${record.path}'（节点 ${record.nodeId}）${reason}，无法检视文件差异`, 409, {
      worktreeId: record.id, path: record.path, nodeId: record.nodeId,
    })
  }
  await verifyInspectTarget(ports, record, signal)
  return probeGitFileDiff(toGitDiffPorts(ports, redact), {
    mode: 'worktree', nodeId: record.nodeId, repoRoot: record.path, filePath: input.filePath,
    ...(input.oldPath !== undefined ? { oldPath: input.oldPath } : {}),
    scope, baseCommit: record.baseCommit,
    ...(commit !== undefined ? { commit } : {}),
    ...(input.contextLines !== undefined ? { contextLines: input.contextLines } : {}),
    signal,
  }).catch((err) => rethrowAsWorktreeCheckError(record, err))
}

export async function verifyWorktreeForResume(
  ports: WorktreeNodePorts,
  record: ManagedWorktreeRecord,
  explicitCwd?: string,
  signal?: AbortSignal,
): Promise<ManagedWorktreeRecord> {
  if (explicitCwd !== undefined && explicitCwd !== record.path) {
    throw new HelmxError('resume_cwd_conflict', `子会话已绑定隔离 worktree '${record.path}'，不支持在 resume 时改写 cwd 为 '${explicitCwd}'`, 409, {
      existingCwd: record.path, requestedCwd: explicitCwd,
    })
  }
  if (record.status === 'removed') {
    throw new HelmxError('worktree_missing', `子会话绑定的隔离 worktree '${record.path}' 已被清理（branch: ${record.branch}）`, 409, {
      path: record.path, branch: record.branch,
    })
  }
  if (!(await dirExistsOnNode(ports, record.nodeId, record.path))) {
    throw new HelmxError('worktree_missing', `子会话绑定的隔离 worktree '${record.path}'（节点 ${record.nodeId}）目录已不存在（节点真实 fs 探测证实）`, 409, {
      path: record.path, branch: record.branch, nodeId: record.nodeId,
    })
  }
  const probe = await gitExec(ports, record.nodeId, record.path, ['-C', record.path, 'rev-parse', '--is-inside-work-tree'], signal)
  if (!probe.ok) {
    throw new HelmxError('worktree_check_failed', `无法确认 worktree '${record.path}'（节点 ${record.nodeId}）仍是 Git 工作树（不当作缺失，续接中止）：\n${probe.output.trim()}`, 502, {
      path: record.path, branch: record.branch, nodeId: record.nodeId, output: probe.output.slice(0, 2000),
    })
  }
  if (probe.output.trim() !== 'true') {
    throw new HelmxError('worktree_missing', `子会话绑定的隔离 worktree '${record.path}'（节点 ${record.nodeId}）已不是 Git 工作树（可能已被替换）`, 409, {
      path: record.path, branch: record.branch, nodeId: record.nodeId,
    })
  }
  return record
}

export function ownerMismatchError(
  record: ManagedWorktreeRecord,
  reason: string,
  detail: string,
  extra?: Record<string, unknown>,
): HelmxError {
  return new HelmxError(
    'worktree_owner_mismatch',
    `受管 worktree '${record.path}'（节点 ${record.nodeId}）${detail}（reason: ${reason}）：登记路径上的工作树已不归属本记录，拒绝清理（force 也不可越过归属校验）`,
    409,
    { path: record.path, branch: record.branch, nodeId: record.nodeId, reason, ...extra },
  )
}
