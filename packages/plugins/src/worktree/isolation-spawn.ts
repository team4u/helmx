/**
 * `agent_spawn` 隔离生命周期流程：新建 / resume / reattach 共享统一元数据注入与租约收尾。
 */
import {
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
import type { WorktreeStore } from './worktree-store.js'
import type { WorktreeIsolationDeps } from './isolation-types.js'

export interface IsolationSpawnContext {
  deps: WorktreeIsolationDeps
  allocator: WorktreeAllocator
  store: WorktreeStore
}

type SpawnNext = (finalRequest: AgentSpawnRequest) => Promise<unknown>

export type ResumeWorktreeTarget =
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
  fallbackNodeId: string
  leaseToken: string
  overrideCwd: boolean
  bindConversation?: boolean
  clearStale?: boolean
  next: SpawnNext
}): Promise<unknown> {
  const { ctx, request, record, fallbackNodeId, leaseToken, overrideCwd, bindConversation, clearStale, next } = params
  const descriptor = toExecutionDescriptor(record)
  let execution: AgentExecutionInfo | undefined
  try {
    const result = await next({
      ...request,
      ...(overrideCwd ? { cwd: record.path } : {}),
      isolation: undefined,
      onResolved: (raw: unknown) => {
        const info = sanitizeExecutionInfo(raw, { agentId: request.agentId ?? 'subagent' })
        const enriched: AgentExecutionInfo = {
          ...info,
          nodeId: info.nodeId ?? fallbackNodeId,
          meta: worktreeExecutionMeta({ worktree: descriptor }, info.meta),
        }
        if (bindConversation && info.conversationId !== undefined) {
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
    if (clearStale) {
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
  const explicitProfileId = request.agentType || undefined
  const target = await ctx.deps.host.resolveSpawnTarget({
    parentConversationId: request.parentConversationId,
    ...(request.fork === true
      ? { fork: true, ...(explicitProfileId !== undefined ? { profileId: explicitProfileId } : {}) }
      : { profileId: explicitProfileId ?? 'assistant' }),
    ...(request.nodeId !== undefined ? { requestNodeId: request.nodeId } : {}),
    ...(request.cwd !== undefined ? { requestCwd: request.cwd } : {}),
  })

  let leaseToken = ''
  let record: ManagedWorktreeRecord
  try {
    record = await ctx.allocator.allocate({
      nodeId: target.nodeId,
      sourceCwd: target.sourceCwd,
      parentConversationId: request.parentConversationId,
      signal: request.signal,
      beforeCreate: async (pending) => {
        leaseToken = await ctx.store.openPendingLease({ nodeId: pending.nodeId, path: pending.path })
      },
    })
  } catch (error) {
    await ctx.store.settleLease(leaseToken, false, true).catch(() => {})
    throw error
  }
  return runNextWithWorktreeLease({
    ctx, request, record, fallbackNodeId: target.nodeId, leaseToken, overrideCwd: true, bindConversation: true, next,
  })
}

export async function resumeWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  target: ResumeWorktreeTarget,
  record: ManagedWorktreeRecord,
  next: SpawnNext,
): Promise<unknown> {
  if (request.nodeId !== undefined) {
    throw new HelmxError('validation_error', 'nodeId and resume are mutually exclusive: cannot switch compute node when resuming an existing subagent', 400, {
      nodeId: request.nodeId, resume: request.resume,
    })
  }
  return continueWithWorktree(ctx, request, record, next, target)
}

export function reattachWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  record: ManagedWorktreeRecord,
  next: SpawnNext,
): Promise<unknown> {
  return continueWithWorktree(ctx, request, record, next, { kind: 'reattach', childId: request.reattach?.conversationId })
}

async function continueWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  record: ManagedWorktreeRecord,
  next: SpawnNext,
  target: ResumeWorktreeTarget | { kind: 'reattach'; childId?: number },
): Promise<unknown> {
  const { store } = ctx
  const subjectLabel = target.kind === 'execution' ? `外部执行 ${target.executionId}` : '子会话'
  const reattach = target.kind === 'reattach'
  const { fresh, leaseToken } = await store.withWorktreeLock(record.id, async () => {
    const fresh = store.requireById(record.id)
    if (fresh.status === 'removed') {
      throw new HelmxError('worktree_missing', `${subjectLabel}绑定的隔离 worktree '${fresh.path}' 已被清理（branch: ${fresh.branch}）`, 409)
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
    const conversationId = reattach ? target.childId : undefined
    const match = conversationId !== undefined ? { conversationId } : {}
    const previous = conversationId !== undefined ? store.findConversationLease(fresh.id, conversationId) : undefined
    const leaseToken = reattach
      ? await store.acquireReattachLease(coords, match, { nodeId: fresh.nodeId, ...match, effectiveCwd: fresh.path })
      : await store.openPendingLease(coords)
    try {
      await ctx.allocator.verifyForResume(fresh, reattach ? undefined : request.cwd, request.signal)
      return { fresh, leaseToken }
    } catch (error) {
      await (previous ? store.restoreLease(previous.token, previous.lease) : store.settleLease(leaseToken, false, true)).catch(() => {})
      throw error
    }
  })
  return runNextWithWorktreeLease({
    ctx, request, record: fresh, fallbackNodeId: fresh.nodeId, leaseToken, overrideCwd: !reattach, clearStale: true, next,
  })
}
