/**
 * 跨节点通用 WorktreeAllocator：`isolation: 'worktree'` 机制层门面。
 */
import { randomUUID } from 'node:crypto'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { HelmxError, assertDirectoryOnEnv, cwdNotFoundError, pathRulesForShape, targetPathShape } from '@helmx/protocol'
import type { GitDiffFileResult } from '../contracts.js'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import { COMMIT_HEX_RE, dirExistsOnNode, gitExec, matchWorktreeEntry, normalizePathValue, parseStatusPorcelainV2, resolveRepoAuthority } from './worktree-git.js'
import { WorktreeStore, type ManagedWorktreeRecord, type WorktreeRecordSelector } from './worktree-store.js'
import { inspectWorktree, inspectWorktreeFile, verifyWorktreeForResume, type WorktreeInspectFileInput, type WorktreeInspectInput, type WorktreeInspectResult } from './worktree-inspect.js'
import { cleanupWorktree } from './worktree-cleanup.js'
import type { AllocateInput, CleanupInput, CleanupResult, WorktreeAllocatorDeps } from './worktree-types.js'

export type { ManagedWorktreeHold, ManagedWorktreeRecord } from './worktree-store.js'
export type { WorktreeInspectFileInput, WorktreeInspectInput, WorktreeInspectResult } from './worktree-inspect.js'
export type { CleanupInput, CleanupResult, WorktreeAllocatorDeps } from './worktree-types.js'

export class WorktreeAllocator {
  private readonly repoQueue = createKeyedQueue<string>()
  private readonly redact: (text: string) => string
  private readonly store: WorktreeStore

  constructor(private readonly deps: WorktreeAllocatorDeps) {
    this.redact = deps.redact ?? ((t: string) => t)
    if (deps.store !== undefined) this.store = deps.store
    else if (deps.kv !== undefined) this.store = new WorktreeStore({ kv: deps.kv, redact: this.redact })
    else throw new HelmxError('validation_error', 'WorktreeAllocator requires either store or kv', 500)
  }

  private withRepoLock<T>(nodeId: string, canonicalCommonDir: string, fn: () => Promise<T>): Promise<T> {
    return this.repoQueue.enqueue(`${nodeId}\u0000${canonicalCommonDir}`, fn)
  }

  private async readSource(nodeId: string, sourceCwd: string, signal?: AbortSignal) {
    const redactOpt = this.deps.redact !== undefined ? { redact: this.deps.redact } : {}

    const rev = await gitExec(this.deps, nodeId, sourceCwd, ['rev-parse', '--path-format=absolute', '--is-bare-repository', '--git-common-dir', '--show-toplevel'], signal)
    if (!rev.ok) {
      if (!(await dirExistsOnNode(this.deps, nodeId, sourceCwd))) throw cwdNotFoundError(nodeId, sourceCwd, { detailField: 'sourceCwd', ...redactOpt })
      if (this.deps.executionEnv !== undefined) {
        const probeCtx = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)
        await assertDirectoryOnEnv(this.deps.executionEnv(nodeId, sourceCwd), nodeId, sourceCwd, probeCtx, { detailField: 'sourceCwd', ...redactOpt })
      }
      const firstLine = rev.output.replace(/\r\n/g, '\n').split('\n')[0]?.trim()
      let isBare = firstLine === 'true'
      if (!isBare && !rev.output.toLowerCase().includes('not a git repository')) {
        const bare = await gitExec(this.deps, nodeId, sourceCwd, ['rev-parse', '--is-bare-repository'], signal)
        isBare = bare.ok && bare.output.trim() === 'true'
      }
      if (isBare) {
        throw new HelmxError('worktree_unsupported_layout', `目录 ${sourceCwd}（节点 ${nodeId}）是裸仓库（bare）：没有可检出的工作树，不支持派生隔离 worktree`, 400, { nodeId, sourceCwd })
      }
      throw new HelmxError('not_a_git_repo', `目录 ${sourceCwd}（节点 ${nodeId}）不是 Git 仓库（git rev-parse --show-toplevel 失败）：\n${rev.output.trim()}`, 400, {
        nodeId, sourceCwd, output: rev.output.slice(0, 2000),
      })
    }

    const revLines = rev.output.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
    const [bareFlag = '', commonDir = '', sourceToplevel = ''] = revLines
    if (bareFlag.trim() === 'true') {
      throw new HelmxError('worktree_unsupported_layout', `目录 ${sourceCwd}（节点 ${nodeId}）位于裸仓库（bare）：没有可检出的工作树，不支持派生隔离 worktree`, 400, { nodeId, sourceCwd })
    }
    if (revLines.length < 3 || !commonDir || !sourceToplevel) {
      throw new HelmxError('not_a_git_repo', `目录 ${sourceCwd}（节点 ${nodeId}）不是有效 Git 工作树：\n${rev.output.trim()}`, 400, {
        nodeId, sourceCwd, output: rev.output.slice(0, 2000),
      })
    }

    return { commonDir, sourceToplevel }
  }

  async verifyForAttach(record: ManagedWorktreeRecord, source: { nodeId: string; cwd: string }, signal?: AbortSignal) {
    const { nodeId, cwd } = source
    const mismatch = (reason: string) => new HelmxError(
      'worktree_mismatch',
      `当前目录 '${this.redact(cwd)}'（节点 ${nodeId}）与保留的工作树 '${record.path}'（节点 ${record.nodeId}，主仓 ${record.repoRoot}）不匹配：${reason}，拒绝切换。请回到原仓库或先检视并清理保留的工作树`,
      409, { worktreeId: record.id, nodeId, cwd: this.redact(cwd), repoRoot: record.repoRoot, path: record.path },
    )
    if (nodeId !== record.nodeId) throw mismatch('节点已变更')
    if (!(await dirExistsOnNode(this.deps, nodeId, record.path))) {
      throw new HelmxError(
        'worktree_missing',
        `会话 ${record.parentConversationId} 保留的受管工作树 '${record.path}'（节点 ${nodeId}）目录缺失，无法复用也不会重复分配；请先 cleanup_worktree（worktreeId: ${record.id}，目录缺失时传 force: true）清掉陈旧登记后重试`,
        409, { worktreeId: record.id, path: record.path, nodeId, branch: record.branch },
      )
    }
    const current = await this.readSource(nodeId, cwd, signal)
    const authority = await resolveRepoAuthority(this.deps, nodeId, current.sourceToplevel, signal, current.commonDir)
    if (normalizePathValue(authority.mainPath) !== normalizePathValue(record.repoRoot)) throw mismatch('源仓库已变更')
    const entry = matchWorktreeEntry(authority.entries, record.path)
    if (!entry || entry.prunable || entry === authority.entries[0]) throw mismatch('原仓库中没有对应的有效工作树登记')

    // 目录被另一个仓库替换后，原仓库仍可能保留旧路径登记。
    const tree = cwd === record.path ? current : await this.readSource(nodeId, record.path, signal)
    if (normalizePathValue(tree.commonDir) !== normalizePathValue(current.commonDir)
      || normalizePathValue(tree.sourceToplevel) !== normalizePathValue(record.path)) {
      throw mismatch('登记目录已被替换')
    }
    const onWorktree = this.store.containsPath(record.path, cwd) && normalizePathValue(current.sourceToplevel) === normalizePathValue(record.path)
    return { onWorktree }
  }

  async allocate(input: AllocateInput): Promise<ManagedWorktreeRecord> {
    const { nodeId, sourceCwd, signal } = input
    const { commonDir, sourceToplevel } = await this.readSource(nodeId, sourceCwd, signal)
    const authority = await resolveRepoAuthority(this.deps, nodeId, sourceToplevel, signal, commonDir)
    const status = await gitExec(this.deps, nodeId, sourceCwd, ['status', '--porcelain=v2', '--branch'], signal)
    if (!status.ok) {
      throw new HelmxError('worktree_failed', `读取目录 ${sourceCwd}（节点 ${nodeId}）状态失败：\n${status.output.trim()}`, 502, {
        nodeId, sourceCwd, output: status.output.slice(0, 2000),
      })
    }
    const { oid: baseCommit, branch: baseBranch, dirty: dirtySource } = parseStatusPorcelainV2(status.output)
    if (!COMMIT_HEX_RE.test(baseCommit)) {
      throw new HelmxError('worktree_failed', `目录 ${sourceCwd}（节点 ${nodeId}）尚无有效 HEAD 提交（${JSON.stringify(baseCommit)}），无法派生隔离 worktree`, 502, {
        nodeId, sourceCwd, head: baseCommit,
      })
    }
    if (dirtySource && input.rejectDirtySource === true) {
      throw new HelmxError(
        'worktree_dirty_source',
        `目录 ${sourceCwd}（节点 ${nodeId}）存在未提交修改或未跟踪文件，拒绝分配：新工作树只能基于源 HEAD（${baseCommit.slice(0, 12)}）创建，不会携带这些改动，当前会话切进去后会误以为改动已带过去。请先在源目录 git add / git commit 或 git stash 后重试`,
        409,
        { nodeId, sourceCwd: this.redact(sourceCwd), baseCommit, ...(baseBranch !== undefined ? { baseBranch } : {}) },
      )
    }

    const pathRules = pathRulesForShape(targetPathShape(authority.mainPath))
    const repoName = pathRules.basename(authority.mainPath).replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
    const shortId = randomUUID().replaceAll('-', '').slice(0, 8)
    const branch = `helmx/spawn-${shortId}`
    const worktreePath = pathRules.join(pathRules.join(pathRules.dirname(authority.mainPath), '.helmx-worktrees'), `${repoName}-${shortId}`)

    this.store.assertMetadataSecretFree(
      {
        repoRoot: authority.mainPath, path: worktreePath, branch,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(input.attachOrigin !== undefined ? { attachOriginCwd: input.attachOrigin.cwd } : {}),
      },
      { nodeId, parentConversationId: input.parentConversationId },
    )

    return this.withRepoLock(nodeId, authority.canonicalCommonDir, async () => {
      const normalizedSource = normalizePathValue(sourceToplevel)
      const parent = this.store
        .records()
        .filter((r) => r.status === 'active' && r.nodeId === nodeId && normalizePathValue(r.path) === normalizedSource)
        .reduce<ManagedWorktreeRecord | undefined>((a, b) => (a === undefined || b.createdAt >= a.createdAt ? b : a), undefined)
      const parentWorktreeId = parent?.id
      if (parentWorktreeId !== undefined) {
        this.store.assertMetadataSecretFree({ parentWorktreeId }, { nodeId, parentConversationId: input.parentConversationId })
      }
      await input.beforeCreate?.({ nodeId, repoRoot: authority.mainPath, path: worktreePath, branch, baseCommit, dirtySource })
      const add = await gitExec(this.deps, nodeId, authority.mainPath, ['worktree', 'add', '-b', branch, worktreePath, baseCommit], signal)
      if (!add.ok) {
        throw new HelmxError('worktree_failed', `在仓库 ${authority.mainPath}（节点 ${nodeId}）创建 worktree ${worktreePath} 失败：\n${add.output.trim()}`, 502, {
          nodeId, repoRoot: authority.mainPath, path: worktreePath, branch, baseCommit, output: add.output.slice(0, 2000),
        })
      }
      const record: ManagedWorktreeRecord = {
        id: `${nodeId}:${worktreePath}`, nodeId, repoRoot: authority.mainPath, path: worktreePath, branch, baseCommit,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(parentWorktreeId !== undefined ? { parentWorktreeId } : {}),
        dirtySource, parentConversationId: input.parentConversationId, origin: 'native', status: 'active', createdAt: Date.now(),
        ...(input.attachOrigin !== undefined ? { attachOrigin: { nodeId: input.attachOrigin.nodeId, cwd: input.attachOrigin.cwd } } : {}),
      }
      try {
        this.store.append(record)
      } catch (error) {
        const cause = errorMessageOf(error)
        throw new HelmxError(
          'worktree_register_failed',
          `worktree ${worktreePath}（分支 ${branch}，节点 ${nodeId}）已创建，但登记持久化失败（资源坐标保留在 details，未擅自回收；请人工核对后清理或重新登记）：${cause}`,
          502,
          { nodeId, repoRoot: this.redact(authority.mainPath), path: this.redact(worktreePath), branch, baseCommit, cause },
        )
      }
      return record
    })
  }

  bindConversation(worktreePath: string, nodeId: string, conversationId: number): void {
    const id = `${nodeId}:${worktreePath}`
    if (this.store.findById(id) === undefined) throw new HelmxError('not_found', `受管 worktree 记录 ${id} 不存在，无法绑定会话 ${conversationId}`, 404, { id, conversationId })
    this.store.updateRecord(id, (r) => ({ ...r, conversationId }))
  }

  bindExecution(worktreePath: string, nodeId: string, executionId: string, parentConversationId: number): void {
    const id = `${nodeId}:${worktreePath}`
    if (this.store.findById(id) === undefined) throw new HelmxError('not_found', `受管 worktree 记录 ${id} 不存在，无法绑定外部执行 ${executionId}`, 404, { id, executionId })
    this.store.recordExecutionBinding(executionId, id, parentConversationId)
  }

  unbindConversation(worktreeId: string): void { this.store.updateRecord(worktreeId, ({ conversationId: _u, ...rest }) => rest) }
  prepareHold(hold: { pluginId: string; holdId: string; label: string; acquiredAt?: number }, identity: Record<string, string | number | undefined> = {}) { return this.store.prepareHold(hold, identity) }
  setHold(worktreeId: string, hold: { pluginId: string; holdId: string; label: string; acquiredAt?: number }, identity: Record<string, string | number | undefined> = {}): ManagedWorktreeRecord { return this.store.setHold(worktreeId, hold, identity) }
  releaseHold(worktreeId: string, pluginId: string, holdId: string): boolean { return this.store.releaseHold(worktreeId, pluginId, holdId) }
  getForConversation(conversationId: number): ManagedWorktreeRecord | undefined { return this.store.getForConversation(conversationId) }
  getForExecution(executionId: string): ManagedWorktreeRecord | undefined { return this.store.getForExecution(executionId) }
  findAttachable(conversationId: number): ManagedWorktreeRecord | undefined { return this.store.findAttachable(conversationId) }
  hasActiveRecords(): boolean { return this.store.hasActiveRecords() }
  invalidateCache(): void { this.store.invalidateCache() }
  list(): ManagedWorktreeRecord[] { return this.store.list() }
  findActive(query: WorktreeRecordSelector): ManagedWorktreeRecord | undefined { return this.store.findActive(query) }
  findActiveByLocation(nodeId: string, cwd: string): ManagedWorktreeRecord | undefined { return this.store.findActiveByLocation(nodeId, cwd) }
  findByLocation(nodeId: string, cwd: string): ManagedWorktreeRecord | undefined { return this.store.findByLocation(nodeId, cwd) }
  inspect(input: WorktreeInspectInput, signal?: AbortSignal): Promise<WorktreeInspectResult> { return inspectWorktree(this.deps, this.store, this.redact, input, signal) }
  inspectFile(input: WorktreeInspectFileInput, signal?: AbortSignal): Promise<GitDiffFileResult> { return inspectWorktreeFile(this.deps, this.store, this.redact, input, signal) }
  verifyForResume(record: ManagedWorktreeRecord, explicitCwd?: string, signal?: AbortSignal): Promise<ManagedWorktreeRecord> { return verifyWorktreeForResume(this.deps, record, explicitCwd, signal) }
  cleanup(input: CleanupInput): Promise<CleanupResult> { return cleanupWorktree(this.deps, this.store, this.redact, (nodeId, dir, fn) => this.withRepoLock(nodeId, dir, fn), input) }
}
