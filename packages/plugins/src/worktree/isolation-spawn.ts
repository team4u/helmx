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
import type { ManagedWorktreeRecord, WorktreeAllocator } from './worktree.js'
import type { WorktreeLeaseRecord, WorktreeStore } from './worktree-store.js'
import type { WorktreeIsolationDeps } from './isolation-types.js'

export interface IsolationSpawnContext {
  deps: WorktreeIsolationDeps
  allocator: WorktreeAllocator
  store: WorktreeStore
}

function toExecutionDescriptor(record: ManagedWorktreeRecord): WorktreeExecutionDescriptor {
  return {
    path: record.path,
    branch: record.branch,
    id: record.id,
    ...(record.repoRoot !== '' ? { repoRoot: record.repoRoot } : {}),
    ...(record.baseCommit !== '' ? { baseCommit: record.baseCommit, dirtySource: record.dirtySource } : {}),
    ...(record.baseBranch !== undefined && record.baseBranch !== '' ? { baseBranch: record.baseBranch } : {}),
    ...(record.parentWorktreeId !== undefined && record.parentWorktreeId !== ''
      ? { parentWorktreeId: record.parentWorktreeId }
      : {}),
  }
}

function makeOnResolved(params: {
  ctx: IsolationSpawnContext
  request: AgentSpawnRequest
  record: ManagedWorktreeRecord
  fallbackNodeId: string
  leaseToken: string
  bindConversation?: boolean
  flushOnResolve?: boolean
  onCapture: (info: AgentExecutionInfo) => void
}): (raw: unknown) => void {
  const descriptor = toExecutionDescriptor(params.record)
  return (raw: unknown) => {
    const info = sanitizeExecutionInfo(raw, { agentId: params.request.agentId ?? 'subagent' })
    const enriched: AgentExecutionInfo = {
      ...info,
      nodeId: info.nodeId ?? params.fallbackNodeId,
      meta: worktreeExecutionMeta({ worktree: descriptor }, info.meta),
    }
    if (params.bindConversation && info.conversationId !== undefined) {
      params.ctx.allocator.bindConversation(params.record.path, params.record.nodeId, info.conversationId)
      params.ctx.store.recordAgentBinding(params.request.agentId, info.conversationId, params.request.parentConversationId)
    }
    if (info.executionId !== undefined) {
      params.ctx.allocator.bindExecution(
        params.record.path,
        params.record.nodeId,
        info.executionId,
        params.request.parentConversationId,
      )
    }
    params.ctx.store.updateLease(params.leaseToken, enriched)
    if (params.flushOnResolve) {
      void params.ctx.store.flush().catch((flushError: unknown) => {
        process.stderr.write(
          `builtin:worktree: worktree ${params.record.id} 绑定落盘失败: ${
            flushError instanceof Error ? flushError.message : String(flushError)
          }\n`,
        )
      })
    }
    params.onCapture(enriched)
    params.request.onResolved?.(enriched)
  }
}

async function settleFailedNativeSpawn(
  ctx: IsolationSpawnContext,
  leaseToken: string,
  enteredNext: boolean,
  execution: AgentExecutionInfo | undefined,
): Promise<void> {
  if (enteredNext && ctx.deps.host.isClosing === true) return
  await (enteredNext
    ? ctx.store.settleLeaseAfterNextFailure(leaseToken, execution)
    : ctx.store.settleLease(leaseToken, false, true)
  ).catch(() => {})
}

async function clearStaleLeasesBestEffort(ctx: IsolationSpawnContext, worktreeId: string): Promise<void> {
  await ctx.store.clearStaleLeases(worktreeId).catch((error: unknown) => {
    process.stderr.write(
      `builtin:worktree: worktree ${worktreeId} 残留租约清理失败: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    )
  })
}

export async function spawnWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  next: (finalRequest: AgentSpawnRequest) => Promise<unknown>,
): Promise<unknown> {
  if (request.nodeId !== undefined && !isValidNodeId(request.nodeId)) {
    throw new HelmxError('validation_error', `nodeId must match ${NODE_ID_PATTERN} (received ${String(request.nodeId)})`, 400, {
      nodeId: request.nodeId,
    })
  }
  const explicitProfileId = request.agentType !== undefined && request.agentType !== '' ? request.agentType : undefined
  const target = await ctx.deps.host.resolveSpawnTarget({
    parentConversationId: request.parentConversationId,
    ...(request.fork === true
      ? { fork: true, ...(explicitProfileId !== undefined ? { profileId: explicitProfileId } : {}) }
      : { profileId: explicitProfileId ?? 'assistant' }),
    ...(request.nodeId !== undefined ? { requestNodeId: request.nodeId } : {}),
    ...(request.cwd !== undefined ? { requestCwd: request.cwd } : {}),
  })

  let leaseToken = ''
  let enteredNext = false
  let execution: AgentExecutionInfo | undefined
  try {
    const record = await ctx.allocator.allocate({
      nodeId: target.nodeId,
      sourceCwd: target.sourceCwd,
      parentConversationId: request.parentConversationId,
      signal: request.signal,
      beforeCreate: async (pending) => {
        leaseToken = await ctx.store.openPendingLease({ nodeId: pending.nodeId, path: pending.path })
      },
    })
    enteredNext = true
    const result = await next({
      ...request,
      cwd: record.path,
      isolation: undefined,
      onResolved: makeOnResolved({
        ctx,
        request,
        record,
        fallbackNodeId: target.nodeId,
        leaseToken,
        bindConversation: true,
        flushOnResolve: true,
        onCapture: (info) => {
          execution = info
        },
      }),
    })
    await ctx.store.settleLease(leaseToken, true, false)
    return result
  } catch (error) {
    await settleFailedNativeSpawn(ctx, leaseToken, enteredNext, execution)
    throw error
  }
}

export type ResumeWorktreeTarget =
  | { kind: 'conversation'; childId: number }
  | { kind: 'execution'; executionId: string }

export async function resumeWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  target: ResumeWorktreeTarget,
  record: ManagedWorktreeRecord,
  next: (finalRequest: AgentSpawnRequest) => Promise<unknown>,
): Promise<unknown> {
  if (request.nodeId !== undefined) {
    throw new HelmxError(
      'validation_error',
      'nodeId and resume are mutually exclusive: cannot switch compute node when resuming an existing subagent',
      400,
      { nodeId: request.nodeId, resume: request.resume },
    )
  }
  const subjectLabel = target.kind === 'conversation' ? '子会话' : `外部执行 ${target.executionId}`
  let currentRecord = record
  let leaseToken = ''
  await ctx.store.withWorktreeLock(record.id, async () => {
    const fresh = ctx.store.findById(record.id)
    if (fresh === undefined) {
      throw new HelmxError('not_found', `受管 worktree 记录 ${record.id} 不存在（存储状态不一致）`, 404, { id: record.id })
    }
    currentRecord = fresh
    if (fresh.status === 'removed') {
      throw new HelmxError('worktree_missing', `${subjectLabel}绑定的隔离 worktree '${fresh.path}' 已被清理（branch: ${fresh.branch}）`, 409)
    }
    if (target.kind === 'conversation') {
      const conv = ctx.deps.host.getConversation(target.childId)
      if ((conv.nodeId ?? 'local') !== fresh.nodeId) {
        throw new HelmxError('resume_cwd_conflict', '隔离子会话必须在原节点和工作树上续接，不能切换节点', 409, {
          conversationId: target.childId,
          nodeId: fresh.nodeId,
        })
      }
    }
    if (request.cwd !== undefined && request.cwd !== fresh.path) {
      throw new HelmxError(
        'resume_cwd_conflict',
        `${subjectLabel}已绑定隔离 worktree '${fresh.path}'，不支持在 resume 时改写 cwd 为 '${request.cwd}'`,
        409,
        { existingCwd: fresh.path, requestedCwd: request.cwd },
      )
    }

    leaseToken = await ctx.store.openPendingLease({ nodeId: fresh.nodeId, path: fresh.path, worktreeId: fresh.id })
    try {
      await ctx.allocator.verifyForResume(fresh, request.cwd, request.signal)
    } catch (error) {
      await ctx.store.settleLease(leaseToken, false, true).catch(() => {})
      throw error
    }
  })

  let execution: AgentExecutionInfo | undefined
  try {
    const result = await next({
      ...request,
      cwd: currentRecord.path,
      isolation: undefined,
      onResolved: makeOnResolved({
        ctx,
        request,
        record: currentRecord,
        fallbackNodeId: currentRecord.nodeId,
        leaseToken,
        flushOnResolve: true,
        onCapture: (info) => {
          execution = info
        },
      }),
    })
    await ctx.store.settleLease(leaseToken, true, false)
    await clearStaleLeasesBestEffort(ctx, currentRecord.id)
    return result
  } catch (error) {
    await settleFailedNativeSpawn(ctx, leaseToken, true, execution)
    throw error
  }
}

export async function reattachWithWorktree(
  ctx: IsolationSpawnContext,
  request: AgentSpawnRequest,
  record: ManagedWorktreeRecord,
  next: (finalRequest: AgentSpawnRequest) => Promise<unknown>,
): Promise<unknown> {
  const convId = request.reattach?.conversationId
  let currentRecord = record
  let leaseToken = ''
  await ctx.store.withWorktreeLock(record.id, async () => {
    const fresh = ctx.store.findById(record.id)
    if (fresh === undefined) {
      throw new HelmxError('not_found', `受管 worktree 记录 ${record.id} 不存在（存储状态不一致）`, 404, { id: record.id })
    }
    currentRecord = fresh
    if (fresh.status === 'removed') {
      throw new HelmxError('worktree_missing', `子会话绑定的隔离 worktree '${fresh.path}' 已被清理（branch: ${fresh.branch}）`, 409)
    }

    let previousLease: { token: string; lease: WorktreeLeaseRecord } | undefined
    if (convId !== undefined) {
      for (const [token, lease] of ctx.store.listLeases()) {
        if (lease.worktreeId === fresh.id && lease.info.conversationId === convId) {
          previousLease = { token, lease }
          break
        }
      }
    }

    leaseToken = await ctx.store.acquireReattachLease(
      { worktreeId: fresh.id, nodeId: fresh.nodeId, path: fresh.path },
      { ...(convId !== undefined ? { conversationId: convId } : {}) },
      { nodeId: fresh.nodeId, ...(convId !== undefined ? { conversationId: convId } : {}), effectiveCwd: fresh.path },
    )
    try {
      await ctx.allocator.verifyForResume(fresh, undefined, request.signal)
    } catch (error) {
      if (previousLease !== undefined) {
        await ctx.store.restoreLease(previousLease.token, previousLease.lease).catch(() => {})
      } else {
        await ctx.store.settleLease(leaseToken, false, true).catch(() => {})
      }
      throw error
    }
  })

  let execution: AgentExecutionInfo | undefined
  try {
    const result = await next({
      ...request,
      isolation: undefined,
      onResolved: makeOnResolved({
        ctx,
        request,
        record: currentRecord,
        fallbackNodeId: currentRecord.nodeId,
        leaseToken,
        flushOnResolve: true,
        onCapture: (info) => {
          execution = info
        },
      }),
    })
    await ctx.store.settleLease(leaseToken, true, false)
    await clearStaleLeasesBestEffort(ctx, currentRecord.id)
    return result
  } catch (error) {
    if (ctx.deps.host.isClosing !== true) {
      await ctx.store.settleLeaseAfterNextFailure(leaseToken, execution).catch(() => {})
    }
    throw error
  }
}
