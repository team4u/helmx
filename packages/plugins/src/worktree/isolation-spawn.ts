/**
 * `agent_spawn` 隔离生命周期流程：新建 / resume / reattach 共享统一元数据注入与租约收尾。
 */
import {
  nodeResource, DEFAULT_PROFILE_ID,
  HelmxError,
  isValidNodeId,
  NODE_ID_PATTERN,
  sanitizeAgentExecutionInfo as sanitizeExecutionInfo,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
} from '@helmx/protocol'
import { worktreeExecutionMeta, type WorktreeExecutionDescriptor } from '../contracts.js'
import { errorMessageOf } from '../shared-helpers.js'
import type { ManagedWorktreeRecord, WorktreeAllocator } from './worktree.js'
import { guardWorktree, worktrees } from './access.js'
import type { WorktreeStore } from './worktree-store.js'
import type { WorktreeIsolationDeps } from './isolation-types.js'

export interface IsolationSpawnContext {
  deps: WorktreeIsolationDeps
  allocator: WorktreeAllocator
  store: WorktreeStore
}

type SpawnNext = (finalRequest: AgentSpawnRequest) => Promise<unknown>

type Continuation =
  | { kind: 'reattach'; childId: number }
  | { kind: 'conversation'; childId: number }
  | { kind: 'execution'; executionId: string }

function toExecutionDescriptor(record: ManagedWorktreeRecord): WorktreeExecutionDescriptor {
  return {
    path: record.path, branch: record.branch, id: record.id,
    ...(record.repoRoot !== '' ? { repoRoot: record.repoRoot } : {}),
    ...(record.baseCommit !== '' ? { baseCommit: record.baseCommit, dirtySource: record.dirtySource } : {}),
    ...(record.baseBranch ? { baseBranch: record.baseBranch } : {}),
    ...(record.parentWorktreeId ? { parentWorktreeId: record.parentWorktreeId } : {}),
  }
}

async function runNextWithWorktreeLease(params: {
  ctx: IsolationSpawnContext
  request: AgentSpawnRequest
  record: ManagedWorktreeRecord
  leaseToken: string
  mode: 'spawn' | 'resume' | 'reattach'
  next: SpawnNext
}): Promise<unknown> {
  const { ctx, request, record, leaseToken, mode, next } = params
  const descriptor = toExecutionDescriptor(record)
  let execution: AgentExecutionInfo | undefined
  try {
    const result = await next({
      ...request,
      ...(mode !== 'reattach' ? { cwd: record.path } : {}),
      isolation: undefined,
      onResolved: (raw: unknown) => {
        const info = sanitizeExecutionInfo(raw, { agentId: request.agentId ?? 'subagent' })
        const enriched: AgentExecutionInfo = {
          ...info,
          nodeId: info.nodeId ?? record.nodeId,
          meta: worktreeExecutionMeta({ worktree: descriptor }, info.meta),
        }
        if (mode === 'spawn' && info.conversationId !== undefined) {
          ctx.allocator.bindConversation(record.path, record.nodeId, info.conversationId)
          ctx.store.recordAgentBinding(request.agentId, info.conversationId, request.parentConversationId)
        }
        if (info.executionId !== undefined) {
          ctx.allocator.bindExecution(record.path, record.nodeId, info.executionId, request.parentConversationId)
        }
        ctx.store.updateLease(leaseToken, enriched)
        void ctx.store.flush().catch((err: unknown) => {
          process.stderr.write(`builtin:worktree: worktree ${record.id} 绑定落盘失败: ${errorMessageOf(err)}\n`)
        })
        execution = enriched
        request.onResolved?.(enriched)
      },
    })
    await ctx.store.settleLease(leaseToken, true, false)
    if (mode !== 'spawn') {
      await ctx.store.clearStaleLeases(record.id).catch((err: unknown) => {
        process.stderr.write(`builtin:worktree: worktree ${record.id} 残留租约清理失败: ${errorMessageOf(err)}\n`)
      })
    }
    return result
  } catch (error) {
    if (ctx.deps.host.isClosing !== true) {
      await ctx.store.settleLeaseAfterNextFailure(leaseToken, execution).catch(() => {})
    }
    throw error
  }
}

export async function spawnWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  next: SpawnNext,
): Promise<unknown> {
  if (request.nodeId !== undefined && !isValidNodeId(request.nodeId)) {
    throw new HelmxError('validation_error', `nodeId must match ${NODE_ID_PATTERN} (received ${String(request.nodeId)})`, 400, { nodeId: request.nodeId })
  }
  const { host } = ctx.deps
  const parent = host.guardConversationAccess(request.parentConversationId, 'run')
  host.assertResourceAccess([worktrees], 'write')
  const explicitProfileId = request.agentType || undefined
  const target = await ctx.deps.host.resolveSpawnTarget({
    parentConversationId: request.parentConversationId,
    ...(request.fork === true
      ? { fork: true, ...(explicitProfileId !== undefined ? { profileId: explicitProfileId } : {}) }
      : { profileId: explicitProfileId ?? DEFAULT_PROFILE_ID }),
    ...(request.nodeId !== undefined ? { requestNodeId: request.nodeId } : {}),
    ...(request.cwd !== undefined ? { requestCwd: request.cwd } : {}),
  })

  host.assertResourceAccess([nodeResource(target.nodeId)], 'write')
  const { record, leaseToken } = await ctx.allocator.allocatePending({
    assertBeforeAdd: id => {
      parent()
      guardWorktree(host, { id, nodeId: target.nodeId }, 'write', 'write')
    },
    nodeId: target.nodeId, sourceCwd: target.sourceCwd,
    parentConversationId: request.parentConversationId, signal: request.signal,
  })
  return runNextWithWorktreeLease({ ctx, request, record, leaseToken, mode: 'spawn', next })
}

export async function continueWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  target: Continuation,
  record: ManagedWorktreeRecord,
  next: SpawnNext,
): Promise<unknown> {
  const reattach = target.kind === 'reattach'
  if (!reattach && request.nodeId !== undefined) {
    throw new HelmxError('validation_error', 'nodeId and resume are mutually exclusive: cannot switch compute node when resuming an existing subagent', 400, {
      nodeId: request.nodeId, resume: request.resume,
    })
  }
  const { store } = ctx
  const subjectLabel = target.kind === 'execution' ? `外部执行 ${target.executionId}` : '子会话'
  const { fresh, leaseToken } = await store.withWorktreeLock(record.id, async () => {
    const fresh = store.requireById(record.id)
    const check = guardWorktree(ctx.deps.host, fresh, 'run', 'run')
    if (fresh.status === 'removed') {
      throw new HelmxError('worktree_missing', `${subjectLabel}绑定的隔离 worktree '${fresh.path}' 已被清理（branch: ${fresh.branch}）`, 409)
    }
    if (fresh.hold || fresh.parentConversationId !== request.parentConversationId) {
      throw new HelmxError('worktree_in_use', '工作树由其他执行持有，禁止作为子代理续接', 409, { worktreeId: fresh.id })
    }
    if (target.kind === 'conversation' && (ctx.deps.host.getConversation(target.childId).nodeId ?? 'local') !== fresh.nodeId) {
      throw new HelmxError('resume_cwd_conflict', '隔离子会话必须在原节点和工作树上续接，不能切换节点', 409, { conversationId: target.childId, nodeId: fresh.nodeId })
    }
    if (!reattach && request.cwd !== undefined && request.cwd !== fresh.path) {
      throw new HelmxError('resume_cwd_conflict', `${subjectLabel}已绑定隔离 worktree '${fresh.path}'，不支持在 resume 时改写 cwd 为 '${request.cwd}'`, 409, {
        existingCwd: fresh.path, requestedCwd: request.cwd,
      })
    }
    const coords = { worktreeId: fresh.id, nodeId: fresh.nodeId, path: fresh.path }
    const { token, previous } = reattach
      ? await store.acquireReattachLease(coords, { nodeId: fresh.nodeId, conversationId: target.childId, effectiveCwd: fresh.path })
      : { token: await store.openPendingLease(coords), previous: undefined }
    try {
      await ctx.allocator.verifyForResume(fresh, reattach ? undefined : request.cwd, request.signal)
      check()
      return { fresh, leaseToken: token }
    } catch (error) {
      await (previous ? store.restoreLease(token, previous) : store.settleLease(token, false, true)).catch(() => {})
      throw error
    }
  })
  return runNextWithWorktreeLease({ ctx, request, record: fresh, leaseToken, mode: reattach ? 'reattach' : 'resume', next })
}
