/**
 * worktree 隔离生命周期编排门面（`builtin:worktree` 自有资产）：
 * - 单一 `WorktreeStore` 承载受管记录、durable 租约、agentId 绑定与占用判定，
 *   `WorktreeIsolation -> WorktreeAllocator -> WorktreeStore` 单向依赖、零循环回调；
 * - 节点命令执行直接透传 `ctx.host.execEnv`（无二次 Result 包装）；
 * - `aroundSpawn` 编排新建 / resume / reattach / 外部运行时回填；
 * - `attachCurrent` / `detachCurrent`：当前会话原地取得 / 释放受管工作树（切换会话执行目录 `(nodeId, cwd)`，不派生子会话）；
 * - `pruneConversation` 在会话删除时裁剪绑定与已 `removed` 记录（保留 `active` 记录与租约）。
 */
import { HelmxError, isValidNodeId, NODE_ID_PATTERN, type AgentSpawnRequest } from '@helmx/protocol'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { FileError, type Result } from '@earendil-works/pi-durable/env'
import { WorktreeAllocator, type ManagedWorktreeRecord } from './worktree.js'
import { WorktreeStore, type WorktreeLeaseRecord } from './worktree-store.js'
import type { WorktreeExecOptions, WorktreeExecResult } from './worktree-git.js'
import {
  reattachWithWorktree,
  resumeWithWorktree,
  spawnWithWorktree,
  type IsolationSpawnContext,
} from './isolation-spawn.js'
import type {
  AcquireWorktreeInput,
  AcquireWorktreeResult,
  AttachCurrentResult,
  DetachCurrentInput,
  DetachCurrentResult,
  WorktreeIsolationDeps,
} from './isolation-types.js'

export type { WorktreeLeaseRecord }
export type {
  AcquireWorktreeInput,
  AcquireWorktreeResult,
  AttachCurrentResult,
  DetachCurrentInput,
  DetachCurrentResult,
  WorktreeIsolationDeps,
} from './isolation-types.js'

function errorText(error: unknown): string {
  if (error instanceof HelmxError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

export class WorktreeIsolation {
  readonly allocator: WorktreeAllocator
  private readonly store: WorktreeStore
  /** 当前会话 attach / detach 的会话级串行队列：同一会话的并发调用按先后顺序看到彼此的登记结果（后到者复用而非重复分配）。 */
  private readonly conversationLocks = new Map<number, Promise<unknown>>()

  constructor(private readonly deps: WorktreeIsolationDeps) {
    const redact = (text: string) => deps.host.redact(text)
    this.store = new WorktreeStore({
      kv: deps.kv,
      redact,
      host: deps.host,
    })
    this.allocator = new WorktreeAllocator({
      store: this.store,
      exec: (nodeId, cwd, args, options) => this.execGit(nodeId, cwd, args, options),
      nodeExists: (nodeId, path) => this.probeFs(nodeId, path, 'exists') as Promise<Result<boolean, FileError>>,
      nodeCanonicalPath: (nodeId, path) => this.probeFs(nodeId, path, 'canonicalPath') as Promise<Result<string, FileError>>,
      executionEnv: (nodeId, path) => deps.host.executionEnv(nodeId, path),
      inspectPathUsage: (nodeId, path, signal) => deps.host.inspectNodePathUsage({ nodeId, path, signal }),
      ...(deps.host.releaseIdleHolders
        ? {
            releaseIdleHolders: (nodeId, path, conversationId, signal) =>
              deps.host.releaseIdleHolders!({ nodeId, path, ...(conversationId !== undefined ? { conversationId } : {}), ...(signal !== undefined ? { signal } : {}) }),
          }
        : {}),
      redact,
    })
  }

  flush(): Promise<void> {
    return this.store.flush()
  }

  invalidateCache(): void {
    this.store.invalidateCache()
  }

  private spawnCtx(): IsolationSpawnContext {
    return { deps: this.deps, allocator: this.allocator, store: this.store }
  }

  private withConversationLock<T>(conversationId: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.conversationLocks.get(conversationId) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.conversationLocks.set(conversationId, tail)
    void tail.then(() => {
      if (this.conversationLocks.get(conversationId) === tail) this.conversationLocks.delete(conversationId)
    })
    return run
  }

  private async execGit(
    nodeId: string,
    cwd: string,
    args: readonly string[],
    options?: WorktreeExecOptions,
  ): Promise<WorktreeExecResult> {
    try {
      return await this.deps.host.execEnv(
        {
          command: [...args],
          nodeId,
          cwd,
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
        options?.signal !== undefined ? { signal: options.signal } : undefined,
      )
    } catch (error) {
      return {
        ok: false,
        exitCode: null,
        output: `execEnv 调用失败：${error instanceof Error ? error.message : String(error)}`,
        timedOut: false,
      }
    }
  }

  private async probeFs(
    nodeId: string,
    path: string,
    op: 'exists' | 'canonicalPath',
  ): Promise<Result<boolean | string, FileError>> {
    if (typeof nodeId !== 'string' || nodeId === '') {
      return { ok: false, error: new FileError('unknown', 'probeFs 需要非空 nodeId', path) }
    }
    if (typeof path !== 'string' || path === '') {
      return { ok: false, error: new FileError('unknown', 'probeFs 需要非空 path', path) }
    }
    try {
      const env = this.deps.host.executionEnv(nodeId, path)
      return op === 'exists'
        ? await env.exists(path, BACKGROUND_CONTEXT)
        : await env.canonicalPath(path, BACKGROUND_CONTEXT)
    } catch (error) {
      return {
        ok: false,
        error: new FileError('unknown', error instanceof Error ? error.message : String(error), path),
      }
    }
  }

  async aroundSpawn(
    request: AgentSpawnRequest,
    next: (finalRequest: AgentSpawnRequest) => Promise<unknown>,
  ): Promise<unknown> {
    if (request.fork !== undefined && typeof request.fork !== 'boolean') {
      throw new HelmxError('validation_error', `fork 必须为 boolean（收到 ${typeof request.fork}）`, 400, {
        fork: request.fork,
      })
    }
    if (request.fork === true && request.resume !== undefined) {
      throw new HelmxError(
        'validation_error',
        'fork 与 resume 互斥：不能同时从父会话分叉并续接既有子会话',
        400,
        { resume: request.resume },
      )
    }
    if (request.reattach !== undefined) {
      if (request.reattach.conversationId !== undefined) {
        const existing = this.allocator.getForConversation(request.reattach.conversationId)
        if (existing !== undefined) {
          return reattachWithWorktree(this.spawnCtx(), request, existing, next)
        }
        return next({ ...request, isolation: undefined })
      }
      return next(request)
    }
    if (request.resume !== undefined) {
      const resumeChildId = this.store.resolveResumeChildId(request)
      if (resumeChildId !== undefined) {
        const existing = this.allocator.getForConversation(resumeChildId)
        if (existing !== undefined) {
          return resumeWithWorktree(this.spawnCtx(), request, { kind: 'conversation', childId: resumeChildId }, existing, next)
        }
        const existingByExecution = this.allocator.getForExecution(request.resume)
        if (existingByExecution !== undefined) {
          return resumeWithWorktree(
            this.spawnCtx(),
            request,
            { kind: 'execution', executionId: request.resume },
            existingByExecution,
            next,
          )
        }
        if (request.isolation === 'worktree') {
          throw new HelmxError(
            'resume_cwd_conflict',
            `子会话 ${request.resume} 创建时未启用 worktree 隔离，不支持在 resume 时中途切换为 worktree 隔离`,
            409,
            { resume: request.resume },
          )
        }
        return next(request)
      }
      const existingByExecution = this.allocator.getForExecution(request.resume)
      if (existingByExecution !== undefined) {
        return resumeWithWorktree(
          this.spawnCtx(),
          request,
          { kind: 'execution', executionId: request.resume },
          existingByExecution,
          next,
        )
      }
      return next(request)
    }
    if (request.isolation === 'worktree') {
      return spawnWithWorktree(this.spawnCtx(), request, next)
    }
    return next(request)
  }

  reconcileStoppedNativeLeases(): Promise<number> {
    return this.store.reconcileStoppedNativeLeases()
  }

  reconcileDeletedConversations(isConversationAlive: (id: number) => boolean): Promise<number> {
    return this.store.reconcileDeletedConversations(isConversationAlive)
  }

  assertNoUnknownExecution(nodeId: string, path: string): void {
    this.store.assertNoUnknownExecution(nodeId, path)
  }

  async cleanup(
    input: Omit<Parameters<WorktreeAllocator['cleanup']>[0], 'signal'>,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<WorktreeAllocator['cleanup']>>> {
    const record = this.allocator.findActive({
      ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    })
    if (
      record !== undefined &&
      (record.hold === undefined || (input.callerPluginId !== undefined && record.hold.pluginId === input.callerPluginId))
    ) {
      this.store.assertNoUnknownExecution(record.nodeId, record.path)
    }
    return this.allocator.cleanup({ ...input, signal })
  }

  /** 查询目标节点路径是否仍被在途 spawn、持久租约或活跃持有锁占用。 */
  isPathInUse(nodeId: string, path: string): boolean {
    return this.store.isPathInUse(nodeId, path)
  }

  /**
   * 分配受管隔离工作树并原子挂载跨回合持久持有锁：
   * resolveSpawnTarget -> openPendingLease -> allocator.allocate ->
   * bindConversation -> 脱敏/密检写入 hold -> 释放临时 pending 租约并 flush。
   */
  async acquireWorktree(input: AcquireWorktreeInput, signal?: AbortSignal): Promise<AcquireWorktreeResult> {
    if (input.conversationId !== undefined && (!Number.isSafeInteger(input.conversationId) || input.conversationId < 1)) {
      throw new HelmxError('validation_error', 'conversationId 必须为正整数', 400, {
        conversationId: input.conversationId,
      })
    }
    if (input.executionId !== undefined && (typeof input.executionId !== 'string' || input.executionId.trim() === '')) {
      throw new HelmxError('validation_error', 'executionId 必须为非空字符串', 400, {
        executionId: input.executionId,
      })
    }
    if (!Number.isSafeInteger(input.parentConversationId) || input.parentConversationId < 1) {
      throw new HelmxError('validation_error', 'parentConversationId 必须为正整数', 400, {
        parentConversationId: input.parentConversationId,
      })
    }
    if (input.profileId !== undefined && (typeof input.profileId !== 'string' || input.profileId.trim() === '')) {
      throw new HelmxError('validation_error', 'profileId 必须为非空字符串', 400, { profileId: input.profileId })
    }
    if (input.requestNodeId !== undefined && !isValidNodeId(input.requestNodeId)) {
      throw new HelmxError(
        'validation_error',
        `requestNodeId 必须匹配 ${NODE_ID_PATTERN}（收到 ${String(input.requestNodeId)}）`,
        400,
        { requestNodeId: input.requestNodeId },
      )
    }
    if (input.requestCwd !== undefined && (typeof input.requestCwd !== 'string' || input.requestCwd.trim() === '')) {
      throw new HelmxError('validation_error', 'requestCwd 必须为非空字符串', 400, { requestCwd: input.requestCwd })
    }
    if (input.fork !== undefined && typeof input.fork !== 'boolean') {
      throw new HelmxError('validation_error', `fork 必须为 boolean（收到 ${typeof input.fork}）`, 400, {
        fork: input.fork,
      })
    }
    const holdIdentity = {
      parentConversationId: input.parentConversationId,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
    }
    // 在任何远端解析与 git 副作用前先做 hold 形状校验与机密检查，防遗留孤儿工作树。
    this.allocator.prepareHold(input.hold, holdIdentity)

    const target = await this.deps.host.resolveSpawnTarget({
      parentConversationId: input.parentConversationId,
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
      ...(input.requestNodeId !== undefined ? { requestNodeId: input.requestNodeId } : {}),
      ...(input.requestCwd !== undefined ? { requestCwd: input.requestCwd } : {}),
      ...(input.fork !== undefined ? { fork: input.fork } : {}),
    })

    let leaseToken = ''
    let holdPersisted = false
    try {
      const record = await this.allocator.allocate({
        nodeId: target.nodeId,
        sourceCwd: target.sourceCwd,
        parentConversationId: input.parentConversationId,
        signal,
        beforeCreate: async (pending) => {
          leaseToken = await this.store.openPendingLease({ nodeId: pending.nodeId, path: pending.path })
        },
      })
      if (input.conversationId !== undefined) {
        this.allocator.bindConversation(record.path, record.nodeId, input.conversationId)
      }
      if (input.executionId !== undefined) {
        this.allocator.bindExecution(record.path, record.nodeId, input.executionId, input.parentConversationId)
      }
      this.allocator.setHold(record.id, input.hold, holdIdentity)
      holdPersisted = true
      if (leaseToken !== '') {
        await this.store.settleLease(leaseToken, false, true)
      }
      await this.store.flush()
      return {
        worktreeId: record.id,
        path: record.path,
        branch: record.branch,
        baseCommit: record.baseCommit,
        nodeId: record.nodeId,
      }
    } catch (error) {
      if (leaseToken !== '' && !holdPersisted) {
        await this.store.settleLease(leaseToken, false, true).catch(() => {})
      }
      throw error
    }
  }

  /**
   * 释放受管工作树的持久持有锁：缺失或无锁幂等返回 { released: false }，
   * pluginId/holdId 不一致显式抛 409 worktree_hold_mismatch，匹配则清除并 flush。
   */
  async releaseWorktreeHold(input: {
    worktreeId: string
    pluginId: string
    holdId: string
  }): Promise<{ released: boolean }> {
    const released = this.allocator.releaseHold(input.worktreeId, input.pluginId, input.holdId)
    if (released) {
      await this.store.flush()
    }
    return { released }
  }

  getForConversation(conversationId: number): ManagedWorktreeRecord | undefined {
    return this.allocator.getForConversation(conversationId)
  }

  getForExecution(executionId: string): ManagedWorktreeRecord | undefined {
    return this.allocator.getForExecution(executionId)
  }

  private static requireConversationId(conversationId: number): void {
    if (!Number.isSafeInteger(conversationId) || conversationId < 1) {
      throw new HelmxError('validation_error', 'conversationId 必须为正整数', 400, { conversationId })
    }
  }

  /**
   * 当前会话取得受管工作树并原地切换执行目录（不派生子会话）。
   *
   * 会话级串行锁内依次：Profile.restrictToCwd 显式拒绝 → 节点离线显式拒绝 → 已绑定活跃工作树则复用
   * （目录已不在该树上时对齐回去）→ 否则 `allocate({ rejectDirtySource: true })`（脏源仓 / 非 Git 工作树 /
   * 裸仓均显式拒绝）并记录原始目录 `attachOrigin` → `updateConversation` 切换 `(nodeId, cwd)`。
   * 切换失败时解绑并按 `cleanup_worktree` 规则回收刚建的工作树，不留孤儿；回收也被拒绝则如实上报坐标。
   */
  async attachCurrent(conversationId: number, signal?: AbortSignal): Promise<AttachCurrentResult> {
    WorktreeIsolation.requireConversationId(conversationId)
    return this.withConversationLock(conversationId, async () => {
      const conv = this.deps.host.getConversation(conversationId)
      const previous = { nodeId: conv.nodeId ?? 'local', cwd: conv.cwd }
      if (conv.profileId !== undefined) {
        const profile = await this.deps.host.getProfile(conv.profileId)
        if (profile?.restrictToCwd === true) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: Profile '${conv.profileId}' 设置了 restrictToCwd，本会话被钉在工作目录 ${conv.cwd}；把会话执行目录切到受管工作树会静默改变该边界，拒绝分配。请让用户关闭该 Profile 的 restrictToCwd 后重试，或在当前目录直接工作`,
            403,
            { conversationId, profileId: conv.profileId, cwd: this.deps.host.redact(conv.cwd) },
          )
        }
      }
      if (!this.deps.host.isNodeOnline(previous.nodeId)) {
        throw new HelmxError(
          'node_offline',
          `node_offline: 会话 ${conversationId} 绑定的节点 ${previous.nodeId} 离线，无法在其上分配受管工作树（绝不回退本机）；请等待节点重新上线后重试`,
          409,
          { conversationId, nodeId: previous.nodeId },
        )
      }

      // 复用范围含 detach 后保留（已解绑）的工作树：再次 attach 不得从 HEAD 另建一棵而丢下保留的提交。
      const existing = this.allocator.findAttachable(conversationId)
      if (existing !== undefined) {
        await this.allocator.verifyForResume(existing, undefined, signal).catch((error: unknown) => {
          if (error instanceof HelmxError && error.code === 'worktree_missing') {
            throw new HelmxError(
              'worktree_missing',
              `会话 ${conversationId} 保留的受管工作树 '${existing.path}'（节点 ${existing.nodeId}）已被清理或目录缺失，无法复用也不会重复分配；请先 cleanup_worktree（worktreeId: ${existing.id}，目录缺失时传 force: true）清掉陈旧登记后重试`,
              409,
              { worktreeId: existing.id, path: existing.path, nodeId: existing.nodeId, branch: existing.branch },
            )
          }
          throw error
        })
        const onWorktree =
          previous.nodeId === existing.nodeId && this.store.containsPath(existing.path, conv.cwd)
        if (!onWorktree) {
          await this.deps.host.updateConversation(conversationId, { nodeId: existing.nodeId, cwd: existing.path })
        }
        // detach 后保留的树重新绑定（bindConversation 幂等），再次 detach / cleanup 守卫照常生效。
        this.allocator.bindConversation(existing.path, existing.nodeId, conversationId)
        await this.store.flush()
        return {
          worktreeId: existing.id,
          path: existing.path,
          branch: existing.branch,
          baseCommit: existing.baseCommit,
          nodeId: existing.nodeId,
          reused: true,
          switched: !onWorktree,
          previous,
        }
      }

      let leaseToken = ''
      let record: ManagedWorktreeRecord
      try {
        record = await this.allocator.allocate({
          nodeId: previous.nodeId,
          sourceCwd: conv.cwd,
          parentConversationId: conversationId,
          rejectDirtySource: true,
          attachOrigin: previous,
          signal,
          beforeCreate: async (pending) => {
            leaseToken = await this.store.openPendingLease({ nodeId: pending.nodeId, path: pending.path })
          },
        })
        this.allocator.bindConversation(record.path, record.nodeId, conversationId)
        if (leaseToken !== '') await this.store.settleLease(leaseToken, false, true)
        await this.store.flush()
      } catch (error) {
        if (leaseToken !== '') await this.store.settleLease(leaseToken, false, true).catch(() => {})
        throw error
      }

      try {
        await this.deps.host.updateConversation(conversationId, { nodeId: record.nodeId, cwd: record.path })
      } catch (error) {
        this.allocator.unbindConversation(record.id)
        try {
          // 与 cleanup_worktree 同一套拒绝规则（脏 / 未合入 / 占用 / 持有锁 / 进程扫描），不加任何捷径。
          await this.cleanup({ worktreeId: record.id }, signal)
        } catch (cleanupError) {
          throw new HelmxError(
            'worktree_attach_failed',
            `工作树 ${record.path}（分支 ${record.branch}，节点 ${record.nodeId}）已分配，但会话 ${conversationId} 切换执行目录失败，且补偿回收也被拒绝；登记已解绑，请人工核对后用 cleanup_worktree 清理（worktreeId: ${record.id}）。切换失败：${errorText(error)}；回收失败：${errorText(cleanupError)}`,
            502,
            {
              conversationId,
              worktreeId: record.id,
              path: this.deps.host.redact(record.path),
              branch: record.branch,
              nodeId: record.nodeId,
              cause: this.deps.host.redact(errorText(error)),
              compensationError: this.deps.host.redact(errorText(cleanupError)),
            },
          )
        }
        throw error
      }
      return {
        worktreeId: record.id,
        path: record.path,
        branch: record.branch,
        baseCommit: record.baseCommit,
        nodeId: record.nodeId,
        reused: false,
        switched: true,
        previous,
      }
    })
  }

  /**
   * 当前会话 detach：把会话切回 attach 时记录的原始目录（会话已不在该树上则保留现状并如实报告）、
   * 解除会话与工作树的活动绑定；工作树与分支默认保留供检视 / 合入，传 `cleanup` 时交由 `cleanup_worktree`
   * 全部门禁处理（脏 / 未合入 / 占用 / 持有锁一律照常拒绝，拒绝原因写入结果而不是吞掉）。
   */
  async detachCurrent(conversationId: number, input: DetachCurrentInput = {}, signal?: AbortSignal): Promise<DetachCurrentResult> {
    WorktreeIsolation.requireConversationId(conversationId)
    return this.withConversationLock(conversationId, async () => {
      const record = this.allocator.getForConversation(conversationId)
      if (record === undefined) {
        throw new HelmxError(
          'not_found',
          `会话 ${conversationId} 未绑定受管工作树，没有可 detach 的工作树`,
          404,
          { conversationId },
        )
      }
      if (record.attachOrigin === undefined) {
        throw new HelmxError(
          'worktree_not_attached',
          `工作树 '${record.path}'（分支 ${record.branch}）由子代理派生绑定到会话 ${conversationId}，不是本会话经 attach 取得的，没有可恢复的原始目录；收尾请用 cleanup_worktree`,
          409,
          { conversationId, worktreeId: record.id, path: this.deps.host.redact(record.path), branch: record.branch },
        )
      }
      const origin = record.attachOrigin
      const conv = this.deps.host.getConversation(conversationId)
      const convNodeId = conv.nodeId ?? 'local'
      const onWorktree = convNodeId === record.nodeId && this.store.containsPath(record.path, conv.cwd)
      let restoredNodeId = convNodeId
      let restoredCwd = conv.cwd
      let cwdRestored = false
      if (onWorktree) {
        await this.deps.host.updateConversation(conversationId, { nodeId: origin.nodeId, cwd: origin.cwd })
        restoredNodeId = origin.nodeId
        restoredCwd = origin.cwd
        cwdRestored = true
      }
      this.allocator.unbindConversation(record.id)
      await this.store.flush()

      const result: DetachCurrentResult = {
        worktreeId: record.id,
        path: record.path,
        branch: record.branch,
        nodeId: record.nodeId,
        restoredNodeId,
        restoredCwd,
        cwdRestored,
        worktreeRetained: record.status === 'active',
        branchDeleted: record.branchDeleted === true,
      }
      if (input.cleanup !== true) return result

      try {
        const cleanup = await this.cleanup(
          {
            worktreeId: record.id,
            ...(input.deleteBranch !== undefined ? { deleteBranch: input.deleteBranch } : {}),
            ...(input.mergedInto !== undefined ? { mergedInto: input.mergedInto } : {}),
            ...(input.force !== undefined ? { force: input.force } : {}),
            ...(input.allowUnverifiedUsage !== undefined ? { allowUnverifiedUsage: input.allowUnverifiedUsage } : {}),
          },
          signal,
        )
        return {
          ...result,
          cleanup,
          worktreeRetained: record.status === 'active' && !cleanup.removed,
          branchDeleted: cleanup.branchDeleted,
        }
      } catch (error) {
        return {
          ...result,
          cleanupRefused: {
            code: error instanceof HelmxError ? error.code : 'internal_error',
            message: this.deps.host.redact(errorText(error)),
          },
        }
      }
    })
  }

  pruneConversation(conversationId: number): void {
    this.store.pruneConversation(conversationId)
  }
}
