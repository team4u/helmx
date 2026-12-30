/**
 * worktree 隔离生命周期编排门面（`builtin:worktree` 自有资产）。
 */
import { createKeyedMutex } from '@helmx/env-io'
import { nodeResource, pickDefinedFields, HelmxError, isValidNodeId, NODE_ID_PATTERN, type AgentSpawnRequest } from '@helmx/protocol'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { FileError, type Result } from '@earendil-works/pi-durable/env'
import { errorMessageOf } from '../shared-helpers.js'
import { matchesConversationEnvironment } from '../conversation-state.js'
import { guardWorktree, worktrees } from './access.js'
import { WorktreeAllocator, type ManagedWorktreeRecord } from './worktree.js'
import { WorktreeStore, type WorktreeLeaseRecord } from './worktree-store.js'
import { normalizePathValue, probeLinkedWorktree, type WorktreeExecOptions, type WorktreeExecResult } from './worktree-git.js'
import { continueWithWorktree, spawnWithWorktree, type IsolationSpawnContext } from './isolation-spawn.js'
import type {
  AcquireWorktreeInput,
  AcquireWorktreeResult,
  AttachCurrentResult,
  DetachCurrentInput,
  DetachCurrentResult,
  WorktreeIsolationDeps,
} from './isolation-types.js'

export type { WorktreeLeaseRecord }
export type { AcquireWorktreeInput, AcquireWorktreeResult, AttachCurrentResult, DetachCurrentInput, DetachCurrentResult, WorktreeIsolationDeps } from './isolation-types.js'

const errorText = (error: unknown): string => (error instanceof HelmxError ? `${error.code}: ${error.message}` : errorMessageOf(error))
const toWorktreeCoords = (r: ManagedWorktreeRecord): AcquireWorktreeResult => ({
  worktreeId: r.id, path: r.path, branch: r.branch, baseCommit: r.baseCommit, nodeId: r.nodeId,
})

function assertPositiveInt(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `${field} 必须为正整数`, 400, { [field]: value })
  }
}

function assertOptionalNonBlank(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new HelmxError('validation_error', `${field} 必须为非空字符串`, 400, { [field]: value })
  }
}

function assertOptionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new HelmxError('validation_error', `${field} 必须为 boolean（收到 ${typeof value}）`, 400, { [field]: value })
  }
}

export class WorktreeIsolation {
  readonly allocator: WorktreeAllocator
  readonly store: WorktreeStore
  private readonly conversationQueue = createKeyedMutex<number>()

  constructor(private readonly deps: WorktreeIsolationDeps) {
    const redact = (text: string) => deps.host.redact(text)
    this.store = new WorktreeStore({ kv: deps.kv, redact, host: deps.host })
    this.allocator = new WorktreeAllocator({
      store: this.store,
      exec: (nodeId, cwd, args, options) => this.execGit(nodeId, cwd, args, options),
      nodeExists: (nodeId, path) => this.probeFs(nodeId, path, 'exists') as Promise<Result<boolean, FileError>>,
      nodeCanonicalPath: (nodeId, path) => this.probeFs(nodeId, path, 'canonicalPath') as Promise<Result<string, FileError>>,
      executionEnv: (nodeId, path) => deps.host.executionEnv(nodeId, path),
      inspectPathUsage: (nodeId, path, signal) => deps.host.inspectNodePathUsage({ nodeId, path, signal }),
      releaseIdleHolders: deps.host.releaseIdleHolders && ((nodeId, path, conversationId, signal) =>
        deps.host.releaseIdleHolders!({ nodeId, path, ...pickDefinedFields({ conversationId, signal }, 'conversationId', 'signal') })),
      redact,
    })
  }

  flush(): Promise<void> { return this.store.flush() }
  invalidateCache(): void { this.store.invalidateCache() }
  reconcileStoppedNativeLeases(): Promise<number> { return this.store.reconcileStoppedNativeLeases() }
  reconcileDeletedConversations(isConversationAlive: (id: number) => boolean): Promise<number> { return this.store.reconcileDeletedConversations(isConversationAlive) }
  isPathInUse(nodeId: string, path: string): boolean { return this.store.isPathInUse(nodeId, path) }
  getForConversation(conversationId: number): ManagedWorktreeRecord | undefined { return this.store.getForConversation(conversationId) }
  getForExecution(executionId: string): ManagedWorktreeRecord | undefined { return this.store.getForExecution(executionId) }
  pruneConversation(conversationId: number): void { this.store.pruneConversation(conversationId) }

  private spawnCtx(): IsolationSpawnContext { return { deps: this.deps, allocator: this.allocator, store: this.store } }

  private async execGit(nodeId: string, cwd: string, args: readonly string[], options?: WorktreeExecOptions): Promise<WorktreeExecResult> {
    try {
      return await this.deps.host.execEnv(
        { command: [...args], nodeId, cwd, ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
        options?.signal !== undefined ? { signal: options.signal } : undefined,
      )
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'resource_forbidden') throw error
      return { ok: false, exitCode: null, output: `execEnv 调用失败：${errorMessageOf(error)}`, timedOut: false }
    }
  }

  private async probeFs(nodeId: string, path: string, op: 'exists' | 'canonicalPath'): Promise<Result<boolean | string, FileError>> {
    if (typeof nodeId !== 'string' || !nodeId) return { ok: false, error: new FileError('unknown', 'probeFs 需要非空 nodeId', path) }
    if (typeof path !== 'string' || !path) return { ok: false, error: new FileError('unknown', 'probeFs 需要非空 path', path) }
    try {
      const env = this.deps.host.executionEnv(nodeId, path)
      return op === 'exists' ? await env.exists(path, BACKGROUND_CONTEXT) : await env.canonicalPath(path, BACKGROUND_CONTEXT)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'resource_forbidden') throw error
      return { ok: false, error: new FileError('unknown', errorMessageOf(error), path) }
    }
  }

  async aroundSpawn(request: AgentSpawnRequest, next: (finalRequest: AgentSpawnRequest) => Promise<unknown>): Promise<unknown> {
    assertOptionalBoolean(request.fork, 'fork')
    if (request.fork === true && request.resume !== undefined) {
      throw new HelmxError('validation_error', 'fork 与 resume 互斥：不能同时从父会话分叉并续接既有子会话', 400, { resume: request.resume })
    }
    if (request.reattach !== undefined) {
      const childId = request.reattach.conversationId
      if (childId === undefined) return next(request)
      const existing = this.store.getForConversation(childId)
      return existing === undefined ? next({ ...request, isolation: undefined })
        : continueWithWorktree(this.spawnCtx(), request, { kind: 'reattach', childId }, existing, next)
    }
    if (request.resume !== undefined) {
      const resumeChildId = this.store.resolveResumeChildId(request)
      if (resumeChildId !== undefined) {
        const existing = this.store.getForConversation(resumeChildId)
        if (existing !== undefined) return continueWithWorktree(this.spawnCtx(), request, { kind: 'conversation', childId: resumeChildId }, existing, next)
      }
      const existingByExecution = this.store.getForExecution(request.resume)
      if (existingByExecution !== undefined) {
        return continueWithWorktree(this.spawnCtx(), request, { kind: 'execution', executionId: request.resume }, existingByExecution, next)
      }
      if (resumeChildId !== undefined && request.isolation === 'worktree') {
        throw new HelmxError('resume_cwd_conflict', `子会话 ${request.resume} 创建时未启用 worktree 隔离，不支持在 resume 时中途切换为 worktree 隔离`, 409, { resume: request.resume })
      }
      return next(request)
    }
    return request.isolation === 'worktree' ? spawnWithWorktree(this.spawnCtx(), request, next) : next(request)
  }

  async cleanup(
    input: Omit<Parameters<WorktreeAllocator['cleanup']>[0], 'signal'>,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<WorktreeAllocator['cleanup']>>> {
    const record = this.store.resolveRecord(input, 'cleanup')
    const check = guardWorktree(this.deps.host, record, 'manage', 'write')
    if (record.status === 'active' && (record.hold === undefined || (record.hold.pluginId === input.expectedHold?.pluginId && record.hold.holdId === input.expectedHold.holdId))) {
      this.store.assertNoUnknownExecution(record.nodeId, record.path)
    }
    return this.allocator.cleanup({ ...input, signal, assertBeforeRemove: () => {
      check()
      if (this.store.requireById(record.id).conversationId !== record.conversationId) {
        throw new HelmxError('resource_changed', '工作树的会话绑定已变更', 409)
      }
    } })
  }

  private async allocateBound(
    input: Parameters<WorktreeAllocator['allocatePending']>[0],
    bind: (record: ManagedWorktreeRecord) => void,
  ): Promise<ManagedWorktreeRecord> {
    const { record, leaseToken } = await this.allocator.allocatePending(input)
    try {
      bind(record)
    } catch (error) {
      await this.store.settleLease(leaseToken, false, true).catch(() => {})
      throw error
    }
    await this.store.settleLease(leaseToken, false, true)
    await this.store.flush()
    return record
  }

  async acquireWorktree(input: AcquireWorktreeInput, signal?: AbortSignal): Promise<AcquireWorktreeResult> {
    if (input.conversationId !== undefined) assertPositiveInt(input.conversationId, 'conversationId')
    assertOptionalNonBlank(input.executionId, 'executionId')
    assertPositiveInt(input.parentConversationId, 'parentConversationId')
    assertOptionalNonBlank(input.profileId, 'profileId')
    if (input.requestNodeId !== undefined && !isValidNodeId(input.requestNodeId)) {
      throw new HelmxError('validation_error', `requestNodeId 必须匹配 ${NODE_ID_PATTERN}（收到 ${String(input.requestNodeId)}）`, 400, { requestNodeId: input.requestNodeId })
    }
    assertOptionalNonBlank(input.requestCwd, 'requestCwd')
    assertOptionalBoolean(input.fork, 'fork')

    const parent = this.deps.host.guardConversationAccess(input.parentConversationId, 'read')
    const child = input.conversationId === undefined ? undefined : this.deps.host.guardConversationAccess(input.conversationId, 'write')
    const holdIdentity = pickDefinedFields(input, 'parentConversationId', 'conversationId', 'executionId')
    this.store.prepareHold(input.hold, holdIdentity)
    const target = await this.deps.host.resolveSpawnTarget({
      parentConversationId: input.parentConversationId,
      ...pickDefinedFields(input, 'profileId', 'requestNodeId', 'requestCwd', 'fork'),
    })

    this.deps.host.assertResourceAccess([nodeResource(target.nodeId)], 'write')
    const record = await this.allocateBound(
      { nodeId: target.nodeId, sourceCwd: target.sourceCwd, parentConversationId: input.parentConversationId, signal,
        assertBeforeAdd: id => {
          parent(); child?.()
          guardWorktree(this.deps.host, { id, nodeId: target.nodeId }, 'manage', 'write')
        } },
      (allocated) => {
        if (input.conversationId !== undefined) this.allocator.bindConversation(allocated.path, allocated.nodeId, input.conversationId)
        if (input.executionId !== undefined) this.allocator.bindExecution(allocated.path, allocated.nodeId, input.executionId, input.parentConversationId)
        this.allocator.setHold(allocated.id, input.hold, holdIdentity)
      },
    )
    return toWorktreeCoords(record)
  }

  async releaseWorktreeHold(input: { worktreeId: string; pluginId: string; holdId: string }): Promise<{ released: boolean }> {
    const record = this.store.findById(input.worktreeId)
    if (record) guardWorktree(this.deps.host, record, 'manage')
    const released = this.allocator.releaseHold(input.worktreeId, input.pluginId, input.holdId)
    if (released) await this.store.flush()
    return { released }
  }

  activeAt(nodeId: string, cwd: string) {
    return this.store.findByLocation(nodeId, cwd, { activeOnly: true })
  }

  async resolveAttachment(conversationId: number, nodeId: string, cwd: string) {
    const tree = this.activeAt(nodeId, cwd)
    const conversation = this.deps.host.guardConversationAccess(conversationId, 'read')
    const check = tree && guardWorktree(this.deps.host, tree, 'read')
    const probe = await probeLinkedWorktree(this.execGit.bind(this), nodeId, cwd)
    if (tree?.conversationId === conversationId && tree.parentConversationId === conversationId && tree.attachOrigin?.nodeId === nodeId) {
      // A binding can outlive a replaced directory or a nested repository.
      const repoRoot = normalizePathValue(tree.repoRoot)
      if (probe.kind !== 'linked' || probe.root !== normalizePathValue(tree.path) || probe.mainPath !== repoRoot) {
        throw new HelmxError('worktree_mismatch', '当前目录与会话绑定的受管工作树不匹配', 409)
      }
      const source = await probeLinkedWorktree(this.execGit.bind(this), nodeId, tree.attachOrigin.cwd)
      if (source.kind === 'unknown' || source.mainPath !== repoRoot) throw new HelmxError('worktree_mismatch', '原工作目录所属仓库已变更', 409)
      conversation(); check?.()
      return {
        origin: { cwd: tree.attachOrigin.cwd, repoRoot },
        isCurrent: () => { conversation(); check?.(); return this.store.findById(tree.id) === tree },
      }
    }
    if (probe.kind === 'unknown') return
    conversation(); check?.()
    return { origin: { cwd, repoRoot: probe.mainPath }, isCurrent: () => { conversation(); check?.(); return this.activeAt(nodeId, cwd) === tree } }
  }

  async resolveWorktree(conversationId: number, signal?: AbortSignal) {
    const { nodeId = 'local', cwd } = this.deps.host.getConversation(conversationId)
    const conversation = this.deps.host.guardConversationAccess(conversationId, 'read')
    this.deps.host.assertResourceAccess([nodeResource(nodeId)], 'read')
    const location = { conversationId, nodeId, cwd }
    // A binding can outlive a cwd change. A retained path can also be reused by another repository.
    const record = this.activeAt(nodeId, cwd)
    const check = record && guardWorktree(this.deps.host, record, 'read')
    if (record?.conversationId === conversationId && normalizePathValue(record.path) === normalizePathValue(cwd)) return { ...location, kind: 'managed' as const }
    if (!this.deps.host.isNodeOnline(nodeId)) throw new HelmxError('node_offline', `节点 ${nodeId} 离线，无法识别 Git 工作树`, 409)
    const probe = await probeLinkedWorktree(this.execGit.bind(this), nodeId, cwd, signal)
    conversation(); check?.()
    this.deps.host.assertResourceAccess([nodeResource(nodeId)], 'read')
    if (probe.kind !== 'linked') return { ...location, kind: probe.kind }
    const managed = record && normalizePathValue(record.path) === probe.root && normalizePathValue(record.repoRoot) === probe.mainPath
    return { ...location, kind: managed ? 'managed' as const : 'linked' as const }
  }

  async attachCurrent(conversationId: number, signal?: AbortSignal): Promise<AttachCurrentResult> {
    assertPositiveInt(conversationId, 'conversationId')
    return this.conversationQueue.run(conversationId, async () => {
      const conv = this.deps.host.getConversation(conversationId)
      const previous = { nodeId: conv.nodeId ?? 'local', cwd: conv.cwd }
      const conversation = this.deps.host.guardConversationAccess(conversationId, 'write')
      this.deps.host.assertResourceAccess([nodeResource(previous.nodeId)], 'write')
      if (conv.profileId !== undefined && (await this.deps.host.getProfile(conv.profileId))?.restrictToCwd === true) {
        throw new HelmxError(
          'path_outside_workspace',
          `path_outside_workspace: Profile '${conv.profileId}' 设置了 restrictToCwd，本会话被钉在工作目录 ${conv.cwd}；把会话执行目录切到受管工作树会静默改变该边界，拒绝分配。请让用户关闭该 Profile 的 restrictToCwd 后重试，或在当前目录直接工作`,
          403,
          { conversationId, profileId: conv.profileId, cwd: this.deps.host.redact(conv.cwd) },
        )
      }
      if (!this.deps.host.isNodeOnline(previous.nodeId)) {
        throw new HelmxError(
          'node_offline',
          `node_offline: 会话 ${conversationId} 绑定的节点 ${previous.nodeId} 离线，无法在其上分配受管工作树（绝不回退本机）；请等待节点重新上线后重试`,
          409,
          { conversationId, nodeId: previous.nodeId },
        )
      }

      const existing = this.store.findAttachable(conversationId)
      if (existing !== undefined) {
        const check = guardWorktree(this.deps.host, existing, 'write', 'write')
        const { onWorktree } = await this.allocator.verifyForAttach(existing, previous, signal)
        conversation(); check()
        const current = this.deps.host.getConversation(conversationId)
        if (!matchesConversationEnvironment(current, { ...previous, profileId: conv.profileId })) {
          throw new HelmxError('conversation_state_conflict', `会话 ${conversationId} 的执行环境在工作树校验期间已变更，请重试`, 409)
        }
        if (!onWorktree) await this.deps.host.updateConversation(conversationId, { nodeId: existing.nodeId, cwd: existing.path })
        this.allocator.bindConversation(existing.path, existing.nodeId, conversationId)
        await this.store.flush()
        return { ...toWorktreeCoords(existing), reused: true, switched: !onWorktree, previous }
      }

      this.deps.host.assertResourceAccess([worktrees], 'write')
      const record = await this.allocateBound(
        { nodeId: previous.nodeId, sourceCwd: conv.cwd, parentConversationId: conversationId, rejectDirtySource: true, attachOrigin: previous, signal,
          assertBeforeAdd: id => {
            conversation()
            guardWorktree(this.deps.host, { id, nodeId: previous.nodeId }, 'write', 'write')
          } },
        (allocated) => { this.allocator.bindConversation(allocated.path, allocated.nodeId, conversationId) },
      )
      try {
        conversation()
        await this.deps.host.updateConversation(conversationId, { nodeId: record.nodeId, cwd: record.path })
      } catch (error) {
        this.allocator.unbindConversation(record.id)
        try {
          // Roll back only the fresh allocation, even when its creator cannot manage other trees.
          this.store.assertNoUnknownExecution(record.nodeId, record.path)
          await this.allocator.cleanup({ worktreeId: record.id, signal })
        } catch (cleanupError) {
          throw new HelmxError(
            'worktree_attach_failed',
            `工作树 ${record.path}（分支 ${record.branch}，节点 ${record.nodeId}）已分配，但会话 ${conversationId} 切换执行目录失败，且补偿回收也被拒绝；登记已解绑，请人工核对后用 cleanup_worktree 清理（worktreeId: ${record.id}）。切换失败：${errorText(error)}；回收失败：${errorText(cleanupError)}`,
            502,
            {
              conversationId, worktreeId: record.id, path: this.deps.host.redact(record.path), branch: record.branch, nodeId: record.nodeId,
              cause: this.deps.host.redact(errorText(error)), compensationError: this.deps.host.redact(errorText(cleanupError)),
            },
          )
        }
        throw error
      }
      return { ...toWorktreeCoords(record), reused: false, switched: true, previous }
    })
  }

  async detachCurrent(conversationId: number, input: DetachCurrentInput = {}, signal?: AbortSignal): Promise<DetachCurrentResult> {
    assertPositiveInt(conversationId, 'conversationId')
    return this.conversationQueue.run(conversationId, async () => {
      const record = this.store.getForConversation(conversationId)
      if (record === undefined) throw new HelmxError('not_found', `会话 ${conversationId} 未绑定受管工作树，没有可 detach 的工作树`, 404, { conversationId })
      this.deps.host.guardConversationAccess(conversationId, 'write')
      guardWorktree(this.deps.host, record, input.cleanup ? 'manage' : 'write', input.cleanup ? 'write' : 'read')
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
      if (onWorktree) await this.deps.host.updateConversation(conversationId, { nodeId: origin.nodeId, cwd: origin.cwd })
      this.allocator.unbindConversation(record.id)
      await this.store.flush()

      const result: DetachCurrentResult = {
        worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId,
        restoredNodeId: onWorktree ? origin.nodeId : convNodeId,
        restoredCwd: onWorktree ? origin.cwd : conv.cwd,
        cwdRestored: onWorktree,
        worktreeRetained: record.status === 'active',
        branchDeleted: record.branchDeleted === true,
      }
      if (input.cleanup !== true) return result
      try {
        const cleanup = await this.cleanup(
          {
            worktreeId: record.id,
            ...pickDefinedFields(input, 'deleteBranch', 'mergedInto', 'force', 'allowUnverifiedUsage'),
          },
          signal,
        )
        return { ...result, cleanup, worktreeRetained: record.status === 'active' && !cleanup.removed, branchDeleted: cleanup.branchDeleted }
      } catch (error) {
        return {
          ...result,
          cleanupRefused: { code: error instanceof HelmxError ? error.code : 'internal_error', message: this.deps.host.redact(errorText(error)) },
        }
      }
    })
  }
}
