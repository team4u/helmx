import { HelmxError, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import type { WorktreeInspectResult } from '../contracts.js'
import {
  ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, WORKER_TAG,
  assertGroupId, groupClosedError, groupNotFoundError, isExternalMember, isPosIntId, isStateSeqConflictError,
  memberDisplayRef, memberRuntimeKeyOf, normalizeThinkingLevel, setConversationTags, snapshotMemberTiming, swarmError,
  type BoardViewDoc, type CollabGroupRecord, type GroupMemberState, type MemberRuntimeKey, type MemberRuntimeSummary,
  type RetainedWorktreeInfo, type SwarmCoordinator, type UncleanedWorktreeInfo,
} from './contracts.js'
import type {
  CloseGroupInput, CreateGroupInput, DispatchWorkerResult, ListGroupSummary, ListGroupsInput, UpdateGroupInput,
} from './action-schemas.js'
import { computeStallWatermark } from './board-stall.js'
import {
  checkMemberWorktree, inspectManagedWorktree, isIgnorableWorktreeError, settleMemberWorktree, toRetainedWorktreeInfo,
  type CheckedMemberWorktree,
} from './worktree-bridge.js'

export type { DispatchWorkerResult, ListGroupSummary }

export interface SwarmDispatchGuard {
  isClosing(groupId: string): boolean
  beginClosing(groupId: string): void
  endClosing(groupId: string): void
  hasPendingMember(groupId: string, name: string): boolean
  pendingCount(groupId: string): number
  getPendingByKey(groupId: string, key: string): Promise<DispatchWorkerResult> | undefined
  reserve(groupId: string, name: string, key: string | undefined, promise: Promise<DispatchWorkerResult>): () => void
  awaitInflight(groupId: string): Promise<void>
}

export function createSwarmDispatchGuard(): SwarmDispatchGuard {
  const closing = new Set<string>()
  const pending = new Map<string, Map<string, { key?: string; promise: Promise<DispatchWorkerResult> }>>()
  return {
    isClosing: (id) => closing.has(id),
    beginClosing: (id) => void closing.add(id),
    endClosing: (id) => void closing.delete(id),
    hasPendingMember: (id, name) => pending.get(id)?.has(name) === true,
    pendingCount: (id) => pending.get(id)?.size ?? 0,
    getPendingByKey: (id, key) => {
      for (const e of pending.get(id)?.values() ?? []) if (e.key === key) return e.promise
      return undefined
    },
    reserve: (id, name, key, promise) => {
      const map = pending.get(id) ?? new Map()
      pending.set(id, map)
      const entry = { ...(key ? { key } : {}), promise }
      map.set(name, entry)
      let done = false
      return () => {
        if (done) return
        done = true
        const cur = pending.get(id)
        if (cur?.get(name) === entry) {
          cur.delete(name)
          if (cur.size === 0) pending.delete(id)
        }
      }
    },
    awaitInflight: async (id) => {
      for (;;) {
        const map = pending.get(id)
        if (!map || map.size === 0) return
        await Promise.allSettled([...map.values()].map((e) => e.promise))
      }
    },
  }
}

export interface EnsureCoordinatorGroupInput {
  conversationId: number; title: string; objective?: string; reuseExisting?: boolean; createKey?: string
}

const inflightGroupCreations = new WeakMap<SwarmCoordinator, Map<number, Promise<unknown>>>()

export const getInflightGroupCreation = (coordinator: SwarmCoordinator, conversationId: number): Promise<unknown> | undefined =>
  inflightGroupCreations.get(coordinator)?.get(conversationId)

export const isStatusActiveRun = (status: string | undefined): boolean => status === 'working' || status === 'blocked'

export const buildWorkerCapacity = (
  members: readonly GroupMemberState[] | undefined,
  maxWorkersPerGroup: number,
): { activeWorkerCount: number; maxWorkersPerGroup: number; remainingWorkerSlots: number } => {
  const activeWorkerCount = (members ?? []).filter((m) => m.lifecycle === 'active').length
  return { activeWorkerCount, maxWorkersPerGroup, remainingWorkerSlots: Math.max(0, maxWorkersPerGroup - activeWorkerCount) }
}

export const computeActiveStallWatermark = (
  headSeq: number,
  activeMembers: readonly GroupMemberState[],
  readMemberRuntime: (member: GroupMemberState) => MemberRuntimeSummary | undefined,
  override?: { memberKey: MemberRuntimeKey; completionSeq: number },
): string =>
  computeStallWatermark(
    headSeq,
    activeMembers.map((m) => ({
      name: m.name,
      completionSeq:
        override !== undefined && memberRuntimeKeyOf(m) === override.memberKey
          ? override.completionSeq
          : (readMemberRuntime(m)?.completionSeq ?? 0),
    })),
  )

export function archiveMemberDraft(
  m: GroupMemberState,
  now: number,
  readMemberRuntime: (member: GroupMemberState) => MemberRuntimeSummary | undefined,
  options?: { clearTaskState?: boolean },
): void {
  if (m.lifecycle !== 'active') return
  const summary = readMemberRuntime(m)
  const timing = snapshotMemberTiming(summary, now)
  const archivedModel = summary?.model?.trim()
  const archivedThinkingLevel = normalizeThinkingLevel(summary?.thinkingLevel)
  m.lifecycle = 'archived'
  m.archivedAt = now
  if (archivedModel) m.model = archivedModel
  if (archivedThinkingLevel !== undefined) m.thinkingLevel = archivedThinkingLevel
  else delete m.thinkingLevel
  if (timing.runDurationMs !== undefined) m.runDurationMs = timing.runDurationMs
  if (timing.turnCount !== undefined) m.turnCount = timing.turnCount
  delete m.wakeupRecovery
  delete m.nudgeRecovery
  if (options?.clearTaskState) {
    m.readCursorSeq = Math.max(m.readCursorSeq, m.pendingWakeupSeq)
    delete m.lastWakeTaskSeq
    delete m.silentExitNudgeSeq
    delete m.lastWakeCompletionSeq
    delete m.inflightWakeup
    delete m.inflightNudge
  }
}

export function assertCoordinatorAuthority(
  conversationId: number | undefined,
  group: CollabGroupRecord,
  callerPrincipal?: string,
): void {
  if (callerPrincipal !== undefined) {
    throw swarmError(
      'conversation_scope_violation',
      `该操作仅允许协作组 '${group.id}' 的主控会话 #${group.coordinatorConversationId} 执行（受限主体 '${callerPrincipal}' 无权调用）`,
      403,
      { groupId: group.id, coordinatorConversationId: group.coordinatorConversationId, callerPrincipal },
    )
  }
  if (conversationId !== undefined && conversationId !== group.coordinatorConversationId) {
    throw swarmError(
      'conversation_scope_violation',
      `该操作仅允许协作组 '${group.id}' 的主控会话 #${group.coordinatorConversationId} 执行（当前会话 #${conversationId}）`,
      403,
      { groupId: group.id, coordinatorConversationId: group.coordinatorConversationId, conversationId },
    )
  }
}

export const isWorkerBusy = (
  coordinator: Pick<SwarmCoordinator, 'readMemberRuntime' | 'settlingWorkers' | 'groups'>,
  member: Pick<GroupMemberState, 'name' | 'driver' | 'conversationId' | 'agentType' | 'executionId'>,
  status?: string,
  groupId?: string,
): boolean => {
  const s = status ?? coordinator.readMemberRuntime(member)?.status
  return (
    isStatusActiveRun(s) ||
    coordinator.settlingWorkers.has(memberRuntimeKeyOf(member)) ||
    (groupId !== undefined && coordinator.groups.hasInflightWakeup(groupId, member.name))
  )
}

export function resolveCoordinatorGroup(
  groups: SwarmCoordinator['groups'],
  explicitGroupId: string | undefined,
  conversationId: number | undefined,
  requireActive: boolean,
  callerPrincipal?: string,
): CollabGroupRecord {
  if (explicitGroupId?.trim()) {
    const group = groups.getGroup(assertGroupId(explicitGroupId))
    if (!group) throw groupNotFoundError(explicitGroupId)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    if (requireActive && group.status !== 'active') throw groupClosedError(group.id)
    return group
  }
  if (callerPrincipal !== undefined) {
    throw swarmError(
      'conversation_scope_violation',
      `受限主体 '${callerPrincipal}' 无权执行主控操作`,
      403,
      { callerPrincipal },
    )
  }
  if (conversationId !== undefined) {
    const active = groups.findActiveGroupByCoordinator(conversationId)
    if (active) return active
    if (!requireActive) {
      const latest = groups.findLatestGroupForConversation(conversationId)
      if (latest?.coordinatorConversationId === conversationId) return latest
    }
  }
  throw swarmError(
    'swarm_group_not_found',
    '未找到关联的活跃协作组；请显式指定 groupId 或先调用 create_group 建组',
    404,
    conversationId !== undefined ? { conversationId } : undefined,
  )
}

export function checkCoordinatorEligibility(
  conv: ConversationSummary,
  ownership: 'human' | 'helmx' | string,
): { code: 'validation_error' | 'conversation_scope_violation'; message: string; status: 400 | 403; details: Record<string, unknown> } | undefined {
  if (conv.parentConversationId !== undefined) {
    return {
      code: 'validation_error',
      message: `仅允许在顶层会话创建协作组（会话 #${conv.id} 是子会话，父会话 #${conv.parentConversationId}）`,
      status: 400,
      details: { conversationId: conv.id, parentConversationId: conv.parentConversationId },
    }
  }
  if (ownership !== 'human' || conv.tags.includes(WORKER_TAG) || conv.tags.includes(ARCHIVED_WORKER_TAG)) {
    return {
      code: 'conversation_scope_violation',
      message: `禁止在后台会话或 Worker 会话 #${conv.id} 上创建协作组`,
      status: 403,
      details: { conversationId: conv.id },
    }
  }
  return undefined
}

export async function ensureCoordinatorGroup(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  input: EnsureCoordinatorGroupInput,
): Promise<{ groupId: string; group: BoardViewDoc['group']; maxWorkersPerGroup: number }> {
  const { readConversationOrUndefined, enqueueDispatch, groups, getConfig } = coordinator
  const targetId = input.conversationId
  const conv = readConversationOrUndefined(targetId)
  if (!conv) throw new HelmxError('not_found', `目标会话 #${targetId} 不存在`, 404, { conversationId: targetId })
  const err = checkCoordinatorEligibility(conv, ctx.host.getConversationOwnership(targetId))
  if (err) throw new HelmxError(err.code, err.message, err.status, err.details)

  const promise = enqueueDispatch(`coord:${targetId}`, async () => {
    const syncAndReturn = async (groupId: string) => {
      const latest = readConversationOrUndefined(targetId)
      if (latest && !latest.tags.includes(COORDINATOR_TAG)) await setConversationTags(ctx, latest, COORDINATOR_TAG, [ARCHIVED_COORDINATOR_TAG])
      groups.syncCoordinatorProjection(targetId)
      return { groupId, group: groups.buildBoardView(groupId).group, maxWorkersPerGroup: getConfig().maxWorkersPerGroup }
    }
    if (input.reuseExisting || input.createKey !== undefined) {
      const existing = groups.findActiveGroupByCoordinator(targetId)
      if (existing && (input.reuseExisting || existing.createKey === input.createKey)) return syncAndReturn(existing.id)
    }
    const created = await groups.createGroup({
      coordinatorConversationId: targetId,
      title: input.title.trim().slice(0, 120),
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
    })
    return syncAndReturn(created.id)
  })
  let byConv = inflightGroupCreations.get(coordinator)
  if (byConv === undefined) inflightGroupCreations.set(coordinator, (byConv = new Map()))
  byConv.set(targetId, promise)
  const cleanup = (): void => { if (byConv?.get(targetId) === promise) byConv.delete(targetId) }
  void promise.then(cleanup, cleanup)
  return promise
}

interface GroupClosing {
  ctx: HelmxPluginContext
  coordinator: SwarmCoordinator
  signal: AbortSignal | undefined
  abortRunning: boolean
  keepWorktree: boolean
  force: boolean
  allowUnverifiedUsage: boolean
  summary: string | undefined
}

const MAX_ABORT_CAS_RETRIES = 2
const CLOSE_ABORT_SETTLE_TIMEOUT_MS = 5_000

export interface AbortAttemptResult {
  aborted: boolean
  beforeCompletionSeq: number
  /** True when a newer turn (completionSeq > beforeCompletionSeq) was observed already running on CAS conflict; must NOT be killed behind CAS's back. */
  newerTurnStarted?: boolean
}

export async function abortWorkerTurnWithCasRetry(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  groupId: string,
  member: Pick<GroupMemberState, 'name' | 'driver' | 'conversationId' | 'agentType' | 'executionId'>,
  options?: { signal?: AbortSignal; skipPreDrain?: boolean },
): Promise<AbortAttemptResult> {
  const { readMemberRuntime, settlingWorkers, groups, waitForWorkerSettled, drivers } = coordinator
  const memberKey = memberRuntimeKeyOf(member)
  const requireSummary = (): MemberRuntimeSummary => {
    const s = readMemberRuntime(member)
    if (!s) {
      throw new HelmxError(
        'not_found',
        isExternalMember(member)
          ? `外部成员 @${member.name} (${memberDisplayRef(member)}) 运行态不存在`
          : `会话 #${member.conversationId} 不存在`,
        404,
        member.conversationId !== undefined
          ? { workerConversationId: member.conversationId }
          : { executionId: member.executionId },
      )
    }
    return s
  }
  let summary = requireSummary()

  if (
    !options?.skipPreDrain &&
    !isStatusActiveRun(summary.status) &&
    (settlingWorkers.has(memberKey) || groups.hasInflightWakeup(groupId, member.name))
  ) {
    if (waitForWorkerSettled) {
      await waitForWorkerSettled({
        groupId, memberName: member.name, memberKey,
        ...(member.conversationId !== undefined ? { conversationId: member.conversationId } : {}),
        ...(member.executionId !== undefined ? { executionId: member.executionId } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      })
    } else {
      await groups.awaitInflightWakeup(groupId, member.name)
    }
    summary = requireSummary()
  }

  if (!isStatusActiveRun(summary.status)) return { aborted: false, beforeCompletionSeq: summary.completionSeq }

  const externalDriver = isExternalMember(member) && member.agentType ? drivers.requireDriver(member.agentType) : undefined
  const beforeCompletionSeq = summary.completionSeq
  for (let attempt = 0; ; attempt += 1) {
    const attemptedSeq = summary.stateChangeSeq
    try {
      if (externalDriver && member.executionId !== undefined) {
        await externalDriver.abort(member.executionId, {
          ...(attemptedSeq !== undefined ? { expectedStateSeq: attemptedSeq } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        })
      } else {
        await ctx.host.abortConversationGuarded(member.conversationId!, {
          expectedOwnership: 'helmx',
          ...(attemptedSeq !== undefined ? { expectedStateSeq: attemptedSeq } : {}),
        })
      }
      return { aborted: true, beforeCompletionSeq }
    } catch (err) {
      if (!isStateSeqConflictError(err)) throw err
      const fresh = readMemberRuntime(member)
      if (!fresh) throw err
      if (!isStatusActiveRun(fresh.status)) return { aborted: false, beforeCompletionSeq }
      if (fresh.completionSeq > beforeCompletionSeq) return { aborted: false, beforeCompletionSeq, newerTurnStarted: true }
      if (attempt < MAX_ABORT_CAS_RETRIES && fresh.stateChangeSeq !== undefined && fresh.stateChangeSeq !== attemptedSeq) {
        summary = fresh
        continue
      }
      throw err
    }
  }
}

export async function abortAndWaitForWorkerSettled(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  groupId: string,
  member: Pick<GroupMemberState, 'name' | 'driver' | 'conversationId' | 'agentType' | 'executionId'>,
  signal?: AbortSignal,
): Promise<{ attempt: AbortAttemptResult; settled: boolean }> {
  const attempt = await abortWorkerTurnWithCasRetry(ctx, coordinator, groupId, member, signal ? { signal } : undefined)
  if (attempt.newerTurnStarted) return { attempt, settled: false }
  const afterSummary = coordinator.readMemberRuntime(member)
  const minCompletionSeq =
    afterSummary !== undefined && afterSummary.completionSeq > attempt.beforeCompletionSeq ? afterSummary.completionSeq : undefined
  const busy = isWorkerBusy(coordinator, member, afterSummary?.status, groupId)
  const memberKey = memberRuntimeKeyOf(member)
  const settled =
    coordinator.waitForWorkerSettled && (minCompletionSeq !== undefined || busy)
      ? await coordinator.waitForWorkerSettled({
          groupId, memberName: member.name, memberKey,
          ...(member.conversationId !== undefined ? { conversationId: member.conversationId } : {}),
          ...(member.executionId !== undefined ? { executionId: member.executionId } : {}),
          ...(minCompletionSeq !== undefined ? { minCompletionSeq } : {}),
          ...(signal ? { signal } : {}),
        })
      : !busy
  return { attempt, settled }
}

function busyMemberError(freshGroup: CollabGroupRecord, m: GroupMemberState, msg?: string, extra?: Record<string, unknown>): HelmxError {
  return swarmError(
    'swarm_worker_busy',
    msg ?? `协作组 '${freshGroup.id}' 成员 @${m.name} (${memberDisplayRef(m)}) 仍在运行中；请等待完工或传 abortRunning: true`,
    409,
    {
      groupId: freshGroup.id, memberName: m.name,
      ...(m.conversationId !== undefined ? { workerConversationId: m.conversationId } : {}),
      ...(m.executionId !== undefined ? { executionId: m.executionId } : {}),
      ...extra,
    },
  )
}

async function abortOrRejectBusyMembers(
  closing: GroupClosing,
  freshGroup: CollabGroupRecord,
  activeMembers: GroupMemberState[],
): Promise<void> {
  const { ctx, coordinator } = closing
  const { readMemberRuntime, groups, waitForWorkerSettled } = coordinator
  const busyMembers = activeMembers.filter((m) => {
    const s = readMemberRuntime(m)
    return s !== undefined && isWorkerBusy(coordinator, m, s.status, freshGroup.id)
  })
  if (busyMembers.length === 0) return
  if (!closing.abortRunning) throw busyMemberError(freshGroup, busyMembers[0]!)

  const toWait: Array<{ member: GroupMemberState; minCompletionSeq?: number }> = []
  const deferredMembers: GroupMemberState[] = []
  const abortOpts = { ...(closing.signal ? { signal: closing.signal } : {}), skipPreDrain: true as const }

  const abortIfRunning = async (m: GroupMemberState, onIdle: () => void): Promise<void> => {
    const s = readMemberRuntime(m)
    if (!s) return
    if (!isStatusActiveRun(s.status)) { onIdle(); return }
    const res = await abortWorkerTurnWithCasRetry(ctx, coordinator, freshGroup.id, m, abortOpts)
    if (res.newerTurnStarted) throw busyMemberError(freshGroup, m)
    const after = readMemberRuntime(m)
    const minSeq = after !== undefined && after.completionSeq > res.beforeCompletionSeq ? after.completionSeq : undefined
    toWait.push({ member: m, ...(minSeq !== undefined ? { minCompletionSeq: minSeq } : {}) })
  }

  for (const m of busyMembers) await abortIfRunning(m, () => deferredMembers.push(m))

  if (deferredMembers.length > 0) {
    await Promise.all(
      deferredMembers.map((m) =>
        groups.hasInflightWakeup(freshGroup.id, m.name) ? groups.awaitInflightWakeup(freshGroup.id, m.name) : Promise.resolve(),
      ),
    )
    for (const m of deferredMembers) await abortIfRunning(m, () => toWait.push({ member: m }))
  }

  if (waitForWorkerSettled && toWait.length > 0) {
    const deadline = Date.now() + CLOSE_ABORT_SETTLE_TIMEOUT_MS
    await Promise.all(
      toWait.map(({ member, minCompletionSeq }) =>
        waitForWorkerSettled({
          groupId: freshGroup.id, memberName: member.name, memberKey: memberRuntimeKeyOf(member),
          ...(member.conversationId !== undefined ? { conversationId: member.conversationId } : {}),
          ...(member.executionId !== undefined ? { executionId: member.executionId } : {}),
          ...(minCompletionSeq !== undefined ? { minCompletionSeq } : {}),
          timeoutMs: Math.max(0, deadline - Date.now()),
          ...(closing.signal ? { signal: closing.signal } : {}),
        }),
      ),
    )
  }

  for (const m of activeMembers) {
    const s = readMemberRuntime(m)
    if (s && isWorkerBusy(coordinator, m, s.status, freshGroup.id)) {
      throw busyMemberError(
        freshGroup,
        m,
        `协作组 '${freshGroup.id}' 成员 @${m.name} (${memberDisplayRef(m)}) 在中止后仍未进入空闲状态（${s.status}），无法安全结单`,
        { status: s.status },
      )
    }
  }
}

async function inspectRetainedWorktree(closing: GroupClosing, prev: RetainedWorktreeInfo): Promise<RetainedWorktreeInfo | undefined> {
  let inspected: WorktreeInspectResult
  try {
    inspected = await inspectManagedWorktree(closing.ctx, prev.worktreeId, closing.signal)
  } catch (err) {
    if (!isIgnorableWorktreeError(err)) throw err
    return undefined
  }
  const unmergedCommits = inspected.exists ? (inspected.unmergedCommits ?? inspected.commitsAhead ?? 0) : 0
  return inspected.exists && (inspected.summary.dirtyFileCount > 0 || unmergedCommits > 0)
    ? toRetainedWorktreeInfo(prev.memberName, prev.nodeId, prev.worktreeId, inspected, unmergedCommits)
    : undefined
}

function assertNoUnmergedWorktrees(closing: GroupClosing, freshGroup: CollabGroupRecord, checks: CheckedMemberWorktree[]): void {
  if (closing.keepWorktree || closing.force) return
  const unmerged = checks.filter((i) => i.inspected.exists && (i.isDirty || i.unmergedCommits > 0))
  if (unmerged.length === 0) return
  const branches = unmerged.map((i) => `@${i.member.name}:${i.inspected.currentBranch ?? i.inspected.record.branch}`).join(', ')
  throw swarmError(
    'swarm_worktree_unmerged',
    `协作组 '${freshGroup.id}' 含未合入或脏工作树分支（${branches}）；请传 keepWorktree: true 解锁主控合入收尾后再清理，或显式传 force: true 放弃未合入内容直接收尾`,
    409,
    {
      groupId: freshGroup.id,
      unmergedWorktrees: unmerged.map((i) => ({
        ...toRetainedWorktreeInfo(i.member.name, i.member.nodeId, i.worktreeId, i.inspected, i.unmergedCommits),
        dirtyCount: i.inspected.summary.dirtyFileCount,
      })),
    },
  )
}

export function createGroupHandlers(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  dispatchGuard: SwarmDispatchGuard = createSwarmDispatchGuard(),
) {
  const { enqueueDispatch, groups, readConversationOrUndefined, readMemberRuntime, drivers, reportError } = coordinator

  const createGroup = async (
    input: CreateGroupInput,
    contextConvId: number | undefined,
    idempotencyKey?: string,
    callerPrincipal?: string,
  ): Promise<{ groupId: string; group: BoardViewDoc['group']; maxWorkersPerGroup: number }> => {
    if (callerPrincipal !== undefined) {
      throw swarmError('conversation_scope_violation', `受限主体 '${callerPrincipal}' 无权创建协作组`, 403, { callerPrincipal })
    }
    if (typeof input.title !== 'string' || !input.title.trim()) throw new HelmxError('validation_error', 'create_group 需要非空 title', 400, {})
    if (input.conversationId !== undefined && contextConvId !== undefined && input.conversationId !== contextConvId) {
      throw new HelmxError('validation_error', `conversationId 冲突：输入指定 #${input.conversationId} 与调用上下文 #${contextConvId} 不一致`, 400, { inputConversationId: input.conversationId, contextConversationId: contextConvId })
    }
    const targetConvId = input.conversationId ?? contextConvId
    if (!isPosIntId(targetConvId)) throw new HelmxError('validation_error', 'create_group 需要有效的目标主控会话 conversationId', 400, {})
    return ensureCoordinatorGroup(ctx, coordinator, {
      conversationId: targetConvId, title: input.title, reuseExisting: false,
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(idempotencyKey ? { createKey: idempotencyKey } : {}),
    })
  }

  const updateGroup = async (
    input: UpdateGroupInput,
    conversationId: number | undefined,
    callerPrincipal?: string,
  ): Promise<{ groupId: string; group: BoardViewDoc['group']; maxWorkersPerGroup: number }> => {
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, true, callerPrincipal)
    if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim())) {
      throw new HelmxError('validation_error', 'title 必须是非空字符串', 400, {})
    }
    if (input.objective !== undefined && typeof input.objective !== 'string') {
      throw new HelmxError('validation_error', 'objective 必须是字符串', 400, {})
    }
    await groups.updateGroup(group.id, {
      ...(input.title !== undefined ? { title: input.title.trim().slice(0, 120) } : {}),
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
    })
    return { groupId: group.id, group: groups.buildBoardView(group.id).group, maxWorkersPerGroup: coordinator.getConfig().maxWorkersPerGroup }
  }

  const closeGroup = async (
    input: CloseGroupInput,
    conversationId: number | undefined,
    signal?: AbortSignal,
    callerPrincipal?: string,
  ): Promise<{ closed: true; groupId: string; retainedWorktrees: RetainedWorktreeInfo[]; uncleanedWorktrees?: UncleanedWorktreeInfo[] }> => {
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, false, callerPrincipal)
    if (group.status === 'closed') return { closed: true, groupId: group.id, retainedWorktrees: group.retainedWorktrees ?? [] }

    return enqueueDispatch(`group:${group.id}`, async () => {
      dispatchGuard.beginClosing(group.id)
      try {
        await dispatchGuard.awaitInflight(group.id)
        const freshGroup = groups.getGroup(group.id)
        if (!freshGroup) throw groupNotFoundError(group.id)
        if (freshGroup.status === 'closed') return { closed: true, groupId: freshGroup.id, retainedWorktrees: freshGroup.retainedWorktrees ?? [] }

        const closing: GroupClosing = {
          ctx, coordinator, signal,
          abortRunning: input.abortRunning === true,
          keepWorktree: input.keepWorktree === true,
          force: input.force === true,
          allowUnverifiedUsage: input.allowUnverifiedUsage === true,
          summary: input.summary,
        }
        const activeMembers = freshGroup.members.filter((m) => m.lifecycle === 'active')
        await abortOrRejectBusyMembers(closing, freshGroup, activeMembers)

        const worktreeChecks: CheckedMemberWorktree[] = []
        for (const m of activeMembers) {
          const checked = await checkMemberWorktree(ctx, m, signal)
          if (checked) worktreeChecks.push(checked)
        }
        assertNoUnmergedWorktrees(closing, freshGroup, worktreeChecks)

        // Dispose external member runtimes & revoke scoped tokens before cleaning up worktree directories
        // so warm idle external processes do not hold directory handles open during cleanup.
        for (const m of activeMembers) {
          if (!isExternalMember(m)) continue
          await drivers.disposeExternalMember(m, (err) => {
            reportError(`结单时销毁外部成员 @${m.name} (${memberDisplayRef(m)}) 失败`, err)
          })
        }

        const retainedById = new Map<string, RetainedWorktreeInfo>()
        for (const prev of freshGroup.retainedWorktrees ?? []) {
          const stillRetained = await inspectRetainedWorktree(closing, prev)
          if (stillRetained) retainedById.set(prev.worktreeId, stillRetained)
        }
        const uncleanedWorktrees: UncleanedWorktreeInfo[] = []
        for (const item of worktreeChecks) {
          const settled = await settleMemberWorktree(ctx, freshGroup.id, item, {
            keepWorktree: closing.keepWorktree, force: closing.force, allowUnverifiedUsage: closing.allowUnverifiedUsage,
            cleanupCleanWhenKeeping: true, signal,
          })
          if (settled.retained) retainedById.set(settled.retained.worktreeId, settled.retained)
          if (settled.uncleaned) uncleanedWorktrees.push(settled.uncleaned)
        }
        const retainedWorktrees = [...retainedById.values()]
        const now = Date.now()
        await groups.mutateGroup(freshGroup.id, (draft) => {
          draft.status = 'closed'
          draft.closedAt = now
          draft.updatedAt = now
          draft.retainedWorktrees = retainedWorktrees
          delete draft.lastReportHadActiveWorkers
          delete draft.inflightReport
          delete draft.reportRecovery
          delete draft.peerHopsSinceCoordinator
          if (closing.summary?.trim()) draft.closeSummary = closing.summary.trim()
          for (const m of draft.members) archiveMemberDraft(m, now, readMemberRuntime)
          return { group: draft, result: undefined }
        })
        for (const m of activeMembers) {
          if (m.conversationId === undefined) continue
          const s = readConversationOrUndefined(m.conversationId)
          if (s) await setConversationTags(ctx, s, ARCHIVED_WORKER_TAG, [WORKER_TAG])
        }
        const coordConv = readConversationOrUndefined(freshGroup.coordinatorConversationId)
        if (coordConv?.tags.includes(COORDINATOR_TAG)) await setConversationTags(ctx, coordConv, ARCHIVED_COORDINATOR_TAG, [COORDINATOR_TAG])
        groups.syncCoordinatorProjection(freshGroup.coordinatorConversationId)

        return { closed: true, groupId: freshGroup.id, retainedWorktrees, ...(uncleanedWorktrees.length > 0 ? { uncleanedWorktrees } : {}) }
      } finally {
        dispatchGuard.endClosing(group.id)
      }
    })
  }

  const listGroups = (input: ListGroupsInput = {}): { groups: ListGroupSummary[] } => {
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'closed') {
      throw new HelmxError('validation_error', `status 必须是 'active' 或 'closed'（收到：${String(input.status)}）`, 400, { status: input.status })
    }
    if (input.coordinatorConversationId !== undefined && !isPosIntId(input.coordinatorConversationId)) {
      throw new HelmxError('validation_error', `coordinatorConversationId 必须是正整数（收到：${String(input.coordinatorConversationId)}）`, 400, { coordinatorConversationId: input.coordinatorConversationId })
    }
    const summaries: ListGroupSummary[] = []
    for (const g of groups.listGroups()) {
      if (input.status !== undefined && g.status !== input.status) continue
      if (input.coordinatorConversationId !== undefined && g.coordinatorConversationId !== input.coordinatorConversationId) continue
      const activeMembers = g.status === 'active' ? g.members.filter((m) => m.lifecycle === 'active') : []
      summaries.push({
        groupId: g.id, title: g.title,
        ...(g.objective !== undefined ? { objective: g.objective } : {}),
        status: g.status, coordinatorConversationId: g.coordinatorConversationId, headSeq: g.headSeq,
        memberCount: g.members.length, activeMemberCount: activeMembers.length,
        activeWorkingMembers: activeMembers.filter((m) => isWorkerBusy(coordinator, m, undefined, g.id)).map((m) => m.name),
        retainedWorktreeCount: g.retainedWorktrees?.length ?? 0,
        createdAt: g.createdAt,
        ...(g.closedAt !== undefined ? { closedAt: g.closedAt } : {}),
      })
    }
    return { groups: summaries }
  }

  return { createGroup, updateGroup, closeGroup, listGroups }
}
