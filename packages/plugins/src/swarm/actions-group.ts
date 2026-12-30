import { HelmxError, type ConversationSummary, type HelmxPluginContext } from '@helmx/protocol'
import { assertCanDispatch, type ExecutionSource, sameSource } from '../contracts.js'
import {
  ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, WORKER_TAG,
  assertGroupId, groupClosedError, groupNotFoundError, isPosIntId, isStateSeqConflictError, isStatusActiveRun,
  memberDisplayRef, memberRuntimeKeyOf, normalizeThinkingLevel, setConversationTags, snapshotMemberTiming, swarmError,
  type CollabGroupRecord, type GroupMemberState,
  type RetainedWorktreeInfo, type SwarmCoordinator, type UncleanedWorktreeInfo, type WaitForWorkerSettledInput,
} from './contracts.js'
import type {
  CloseGroupInput, CreateGroupInput, GroupResult, DispatchWorkerResult, ListGroupSummary, ListGroupsInput, UpdateGroupInput,
} from './action-schemas.js'
import { allGroups, guardGroup, guardMember, readableGroup, readableMember, readableWorktree } from './access.js'
import { worktreeChain } from '../worktree/access.js'
import { clearMemberTaskFields } from './recovery.js'
import {
  checkMemberWorktree, isIgnorableWorktreeError, settleMemberWorktree,
  type CheckedMemberWorktree,
} from './worktree-bridge.js'

export type { DispatchWorkerResult, ListGroupSummary }

export type SwarmDispatchGuard = ReturnType<typeof createSwarmDispatchGuard>

export function createSwarmDispatchGuard() {
  type Dispatch = { key?: string; source?: ExecutionSource; brief?: string; promise: Promise<DispatchWorkerResult> }
  const closing = new Set<string>()
  const pending = new Map<string, Map<string, Dispatch>>()
  return {
    isDispatching: (id: string, name: string) => pending.get(id)?.has(name) === true,
    isClosing: (id: string) => closing.has(id),
    hasBrief: (id: string, source: ExecutionSource, brief: string) =>
      [...(pending.get(id)?.values() ?? [])].some(d => sameSource(source, d.source) && d.brief === brief),
    endClosing: (id: string) => closing.delete(id),
    async beginClosing(id: string) {
      closing.add(id)
      const running = pending.get(id)
      if (running) await Promise.allSettled([...running.values()].map((entry) => entry.promise))
    },
    start(
      group: CollabGroupRecord, name: string, key: string | undefined,
      getConfig: SwarmCoordinator['getConfig'], run: () => Promise<DispatchWorkerResult>, source?: ExecutionSource, brief?: string,
    ) {
      const running = pending.get(group.id) ?? new Map<string, Dispatch>()
      if (key) for (const entry of running.values()) if (entry.key === key) return entry.promise
      if (running.has(name)) {
        throw swarmError('swarm_member_conflict', `协作组 '${group.id}' 中成员名 '${name}' 正在派工中`, 409, { groupId: group.id, name })
      }
      const maxMembers = getConfig().maxWorkersPerGroup
      if (group.members.filter((m) => m.lifecycle === 'active').length + running.size >= maxMembers) {
        throw swarmError(
          'swarm_group_member_limit',
          `协作组 '${group.id}' 活跃成员数已达上限 ${maxMembers}；请先调用 builtin:swarm.archive_worker 归档已完成切片的空闲成员释放名额，或分批派工`,
          409, { groupId: group.id, maxWorkersPerGroup: maxMembers },
        )
      }
      const promise = Promise.resolve().then(run)
      pending.set(group.id, running)
      running.set(name, { key, promise, source, brief })
      const release = () => {
        running.delete(name)
        if (!running.size) pending.delete(group.id)
      }
      void promise.then(release, release)
      return promise
    },
  }
}

export interface EnsureCoordinatorGroupInput {
  conversationId: number; title: string; objective?: string; source?: ExecutionSource; reuseExisting?: boolean; createKey?: string
}

export const buildWorkerCapacity = (
  members: readonly GroupMemberState[] | undefined,
  maxWorkersPerGroup: number,
): { activeWorkerCount: number; maxWorkersPerGroup: number; remainingWorkerSlots: number } => {
  const activeWorkerCount = (members ?? []).filter((m) => m.lifecycle === 'active').length
  return { activeWorkerCount, maxWorkersPerGroup, remainingWorkerSlots: Math.max(0, maxWorkersPerGroup - activeWorkerCount) }
}

export function archiveMemberDraft(
  m: GroupMemberState,
  now: number,
  readConversationOrUndefined: SwarmCoordinator['readConversationOrUndefined'],
  options?: { clearTaskState?: boolean },
): void {
  if (m.lifecycle !== 'active') return
  const summary = readConversationOrUndefined(m.conversationId)
  const timing = snapshotMemberTiming(summary, now)
  const archivedModel = summary?.model?.trim()
  const archivedThinkingLevel = normalizeThinkingLevel(summary?.thinkingLevel)
  m.lifecycle = 'archived'
  m.archivedAt = now
  if (summary?.status === 'error' && summary.failureTaskId !== undefined) m.archivedFailureTaskId = summary.failureTaskId
  if (archivedModel) m.model = archivedModel
  if (archivedThinkingLevel !== undefined) m.thinkingLevel = archivedThinkingLevel
  else delete m.thinkingLevel
  if (timing.runDurationMs !== undefined) m.runDurationMs = timing.runDurationMs
  if (timing.turnCount !== undefined) m.turnCount = timing.turnCount
  delete m.wakeupRecovery
  delete m.nudgeRecovery
  if (options?.clearTaskState) {
    m.readCursorSeq = Math.max(m.readCursorSeq, m.pendingWakeupSeq)
    clearMemberTaskFields(m, true)
  }
}

export function assertCoordinatorAuthority(conversationId: number | undefined, group: CollabGroupRecord, callerPrincipal?: string, explicit = true): void {
  if (conversationId === group.coordinatorConversationId || (explicit && !callerPrincipal)) return
  throw swarmError('conversation_scope_violation', '受限主体或未指定目标时只能管理当前会话主持的协作组', 403, { groupId: group.id, conversationId })
}

export function assertOtherWorker(caller: number | undefined, workerId: number): void {
  if (caller === workerId) throw swarmError('self_mutation_forbidden', '不能中止、重启或归档当前成员会话', 409, { workerId })
}

export const isWorkerBusy = (
  coordinator: Pick<SwarmCoordinator, 'readConversationOrUndefined' | 'settlingWorkers' | 'groups'>,
  member: Worker,
  status?: string,
  groupId?: string,
): boolean =>
  isStatusActiveRun(status ?? coordinator.readConversationOrUndefined(member.conversationId)?.status) ||
  coordinator.settlingWorkers.has(memberRuntimeKeyOf(member)) ||
  (groupId !== undefined && coordinator.groups.hasInflightWakeup(groupId, member.name))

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
  if (conversationId === undefined && callerPrincipal !== undefined) {
    throw swarmError('conversation_scope_violation', `受限主体 '${callerPrincipal}' 未绑定会话，无权执行主控操作`, 403, { callerPrincipal })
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
    404, conversationId !== undefined ? { conversationId } : undefined,
  )
}

export function checkCoordinatorEligibility(
  conv: ConversationSummary,
  ownership: 'human' | 'helmx' | string,
): { code: 'validation_error' | 'conversation_scope_violation'; message: string; status: 400 | 403; details: Record<string, unknown> } | undefined {
  if (conv.parentConversationId !== undefined) {
    return {
      code: 'validation_error', status: 400,
      message: `仅允许在顶层会话创建协作组（会话 #${conv.id} 是子会话，父会话 #${conv.parentConversationId}）`,
      details: { conversationId: conv.id, parentConversationId: conv.parentConversationId },
    }
  }
  if (ownership !== 'human' || conv.tags.includes(WORKER_TAG) || conv.tags.includes(ARCHIVED_WORKER_TAG)) {
    return { code: 'conversation_scope_violation', status: 403, message: `禁止在后台会话或 Worker 会话 #${conv.id} 上创建协作组`, details: { conversationId: conv.id } }
  }
  return undefined
}

export async function ensureCoordinatorGroup(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  input: EnsureCoordinatorGroupInput,
): Promise<GroupResult> {
  const { readConversationOrUndefined, enqueueDispatch, groups, getConfig } = coordinator
  const targetId = input.conversationId
  const check = ctx.host.guardConversationAccess(targetId, 'write')
  const conv = readConversationOrUndefined(targetId)
  if (!conv) throw new HelmxError('not_found', `目标会话 #${targetId} 不存在`, 404, { conversationId: targetId })
  const err = checkCoordinatorEligibility(conv, ctx.host.getConversationOwnership(targetId))
  if (err) throw new HelmxError(err.code, err.message, err.status, err.details)

  return enqueueDispatch(`coord:${targetId}`, async () => {
    check()
    const syncAndReturn = async (groupId: string) => {
      check()
      const latest = readConversationOrUndefined(targetId)
      if (latest && !latest.tags.includes(COORDINATOR_TAG)) await setConversationTags(ctx, latest, COORDINATOR_TAG, [ARCHIVED_COORDINATOR_TAG])
      groups.syncCoordinatorProjection(targetId)
      return { groupId, group: groups.buildBoardView(groupId).group, maxWorkersPerGroup: getConfig().maxWorkersPerGroup }
    }
    if (input.reuseExisting || input.createKey !== undefined) {
      const existing = groups.findActiveGroupByCoordinator(targetId)
      if (existing && (input.reuseExisting || existing.createKey === input.createKey)) {
        guardGroup(ctx.host, existing, 'write')
        return syncAndReturn(existing.id)
      }
    }
    ctx.host.assertResourceAccess([allGroups], 'write')
    const created = await groups.createGroup({
      assertBeforeCommit: check,
      coordinatorConversationId: targetId, source: input.source, title: input.title.trim().slice(0, 120),
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
    })
    return syncAndReturn(created.id)
  })
}

interface GroupClosing {
  ctx: HelmxPluginContext; coordinator: SwarmCoordinator; signal: AbortSignal | undefined
  abortRunning: boolean; keepWorktree: boolean; force: boolean; allowUnverifiedUsage: boolean; summary: string | undefined
}

const MAX_ABORT_CAS_RETRIES = 2
const CLOSE_ABORT_SETTLE_TIMEOUT_MS = 5_000

interface AbortAttemptResult {
  aborted: boolean; beforeCompletionSeq: number
  /** True when a newer turn (completionSeq > beforeCompletionSeq) was observed already running on CAS conflict; must NOT be killed behind CAS's back. */
  newerTurnStarted?: boolean
}

type Worker = Pick<GroupMemberState, 'name' | 'conversationId'>

function settlement(groupId: string, member: Worker, signal?: AbortSignal): WaitForWorkerSettledInput {
  return { groupId, memberName: member.name, memberKey: memberRuntimeKeyOf(member), conversationId: member.conversationId, ...(signal && { signal }) }
}

// The host may publish completion before the Swarm settlement hook drains.
function afterAbort(coordinator: SwarmCoordinator, wait: WaitForWorkerSettledInput, attempt: AbortAttemptResult) {
  const current = coordinator.readConversationOrUndefined(wait.conversationId)
  if (current && current.completionSeq > attempt.beforeCompletionSeq) wait.minCompletionSeq = current.completionSeq
  return current
}

async function abortWorkerTurnWithCasRetry(
  ctx: HelmxPluginContext, coordinator: SwarmCoordinator, id: number, summary: ConversationSummary,
): Promise<AbortAttemptResult> {
  if (!isStatusActiveRun(summary.status)) return { aborted: false, beforeCompletionSeq: summary.completionSeq }

  const beforeCompletionSeq = summary.completionSeq
  for (let attempt = 0; ; attempt += 1) {
    const attemptedSeq = summary.stateChangeSeq
    try {
      await ctx.host.abortConversationGuarded(id, {
        expectedOwnership: 'helmx', ...(attemptedSeq !== undefined ? { expectedStateSeq: attemptedSeq } : {}),
      })
      return { aborted: true, beforeCompletionSeq }
    } catch (err) {
      if (!isStateSeqConflictError(err)) throw err
      const fresh = coordinator.readConversationOrUndefined(id)
      if (!fresh) throw err
      if (!isStatusActiveRun(fresh.status)) return { aborted: false, beforeCompletionSeq }
      if (fresh.completionSeq > beforeCompletionSeq) return { aborted: false, beforeCompletionSeq, newerTurnStarted: true }
      if (attempt < MAX_ABORT_CAS_RETRIES && fresh.stateChangeSeq !== undefined && fresh.stateChangeSeq !== attemptedSeq) {
        summary = fresh; continue
      }
      throw err
    }
  }
}

export async function abortAndWaitForWorkerSettled(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  groupId: string,
  member: Worker,
  signal?: AbortSignal,
): Promise<{ attempt: AbortAttemptResult; settled: boolean }> {
  const { groups, waitForWorkerSettled } = coordinator
  const wait = settlement(groupId, member, signal)
  const requireSummary = () => {
    const s = coordinator.readConversationOrUndefined(member.conversationId)
    if (!s) throw new HelmxError('not_found', `会话 #${member.conversationId} 不存在`, 404, { workerConversationId: member.conversationId })
    return s
  }
  let summary = requireSummary()
  if (!isStatusActiveRun(summary.status) && isWorkerBusy(coordinator, member, summary.status, groupId)) {
    if (waitForWorkerSettled) await waitForWorkerSettled(wait)
    else await groups.awaitInflightWakeup(groupId, member.name)
    summary = requireSummary()
  }
  const attempt = await abortWorkerTurnWithCasRetry(ctx, coordinator, member.conversationId, summary)
  if (attempt.newerTurnStarted) return { attempt, settled: false }
  const after = afterAbort(coordinator, wait, attempt)
  const busy = isWorkerBusy(coordinator, member, after?.status, groupId)
  const settled = waitForWorkerSettled && (wait.minCompletionSeq !== undefined || busy) ? await waitForWorkerSettled(wait) : !busy
  return { attempt, settled }
}

const busyMemberError = (freshGroup: CollabGroupRecord, m: GroupMemberState, msg?: string, extra?: Record<string, unknown>): HelmxError =>
  swarmError(
    'swarm_worker_busy',
    msg ?? `协作组 '${freshGroup.id}' 成员 @${m.name} (${memberDisplayRef(m)}) 仍在运行中；请等待完工或传 abortRunning: true`,
    409, { groupId: freshGroup.id, memberName: m.name, workerConversationId: m.conversationId, ...extra },
  )

async function abortOrRejectBusyMembers(closing: GroupClosing, freshGroup: CollabGroupRecord, activeMembers: GroupMemberState[]): Promise<void> {
  const { ctx, coordinator } = closing
  const { readConversationOrUndefined, groups, waitForWorkerSettled } = coordinator
  const busyMembers = activeMembers.filter((m) => { const s = readConversationOrUndefined(m.conversationId); return s !== undefined && isWorkerBusy(coordinator, m, s.status, freshGroup.id) })
  if (busyMembers.length === 0) return
  if (!closing.abortRunning) throw busyMemberError(freshGroup, busyMembers[0]!)

  const toWait: WaitForWorkerSettledInput[] = []
  const deferredMembers: GroupMemberState[] = []

  const abortIfRunning = async (m: GroupMemberState, onIdle: () => void): Promise<void> => {
    const s = readConversationOrUndefined(m.conversationId)
    if (!s) return
    if (!isStatusActiveRun(s.status)) { onIdle(); return }
    const res = await abortWorkerTurnWithCasRetry(ctx, coordinator, m.conversationId, s)
    if (res.newerTurnStarted) throw busyMemberError(freshGroup, m)
    const wait = settlement(freshGroup.id, m, closing.signal)
    afterAbort(coordinator, wait, res)
    toWait.push(wait)
  }

  for (const m of busyMembers) await abortIfRunning(m, () => deferredMembers.push(m))
  if (deferredMembers.length > 0) {
    await Promise.all(deferredMembers.map((m) => groups.hasInflightWakeup(freshGroup.id, m.name) ? groups.awaitInflightWakeup(freshGroup.id, m.name) : Promise.resolve()))
    for (const m of deferredMembers) await abortIfRunning(m, () => toWait.push(settlement(freshGroup.id, m, closing.signal)))
  }

  if (waitForWorkerSettled && toWait.length > 0) {
    const deadline = Date.now() + CLOSE_ABORT_SETTLE_TIMEOUT_MS
    await Promise.all(toWait.map(wait => waitForWorkerSettled({ ...wait, timeoutMs: Math.max(0, deadline - Date.now()) })))
  }

  for (const m of activeMembers) {
    const s = readConversationOrUndefined(m.conversationId)
    if (s && isWorkerBusy(coordinator, m, s.status, freshGroup.id)) {
      throw busyMemberError(
        freshGroup, m,
        `协作组 '${freshGroup.id}' 成员 @${m.name} (${memberDisplayRef(m)}) 在中止后仍未进入空闲状态（${s.status}），无法安全结单`,
        { status: s.status },
      )
    }
  }
}

async function inspectRetainedWorktree(closing: GroupClosing, prev: RetainedWorktreeInfo): Promise<RetainedWorktreeInfo | undefined> {
  try {
    return (await checkMemberWorktree(closing.ctx, { ...prev, name: prev.memberName }, closing.signal))?.retained
  } catch (err) {
    if (!isIgnorableWorktreeError(err)) throw err
  }
}

function assertNoUnmergedWorktrees(closing: GroupClosing, freshGroup: CollabGroupRecord, checks: CheckedMemberWorktree[]): void {
  if (closing.keepWorktree || closing.force) return
  const unmergedWorktrees = checks.flatMap(({ retained, dirtyCount }) => retained ? [{ ...retained, dirtyCount }] : [])
  if (!unmergedWorktrees.length) return
  const branches = unmergedWorktrees.map(w => `@${w.memberName}:${w.branch}`).join(', ')
  throw swarmError(
    'swarm_worktree_unmerged',
    `协作组 '${freshGroup.id}' 含未合入或脏工作树分支（${branches}）；请传 keepWorktree: true 解锁主控合入收尾后再清理，或显式传 force: true 放弃未合入内容直接收尾`,
    409,
    { groupId: freshGroup.id, unmergedWorktrees },
  )
}

export function createGroupHandlers(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  dispatchGuard: SwarmDispatchGuard = createSwarmDispatchGuard(),
) {
  const { enqueueDispatch, groups, readConversationOrUndefined } = coordinator

  const createGroup = async (
    input: CreateGroupInput, contextConvId: number | undefined, idempotencyKey?: string, callerPrincipal?: string, source?: ExecutionSource,
  ): Promise<GroupResult> => {
    if (callerPrincipal !== undefined && (contextConvId === undefined || (input.conversationId !== undefined && input.conversationId !== contextConvId))) {
      throw swarmError('conversation_scope_violation', `受限主体 '${callerPrincipal}' 只能在绑定会话创建协作组`, 403, { callerPrincipal })
    }
    if (typeof input.title !== 'string' || !input.title.trim()) throw new HelmxError('validation_error', 'create_group 需要非空 title', 400, {})
    const targetConvId = input.conversationId ?? contextConvId
    if (!isPosIntId(targetConvId)) throw new HelmxError('validation_error', 'create_group 需要有效的目标主控会话 conversationId', 400, {})
    assertCanDispatch(ctx, targetConvId, contextConvId)
    return ensureCoordinatorGroup(ctx, coordinator, {
      conversationId: targetConvId, source, title: input.title, reuseExisting: false,
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(idempotencyKey ? { createKey: idempotencyKey } : {}),
    })
  }

  const updateGroup = async (
    input: UpdateGroupInput, conversationId: number | undefined, callerPrincipal?: string,
  ): Promise<GroupResult> => {
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, true, callerPrincipal)
    if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim())) throw new HelmxError('validation_error', 'title 必须是非空字符串', 400, {})
    if (input.objective !== undefined && typeof input.objective !== 'string') throw new HelmxError('validation_error', 'objective 必须是字符串', 400, {})
    const check = guardGroup(ctx.host, group, 'write')
    await groups.updateGroup(group.id, {
      assertBeforeCommit: check,
      ...(input.title !== undefined ? { title: input.title.trim().slice(0, 120) } : {}),
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
    })
    return { groupId: group.id, group: groups.buildBoardView(group.id).group, maxWorkersPerGroup: coordinator.getConfig().maxWorkersPerGroup }
  }

  const closeGroup = async (
    input: CloseGroupInput, conversationId: number | undefined, signal?: AbortSignal, callerPrincipal?: string,
  ): Promise<{ closed: true; groupId: string; retainedWorktrees: RetainedWorktreeInfo[]; uncleanedWorktrees?: UncleanedWorktreeInfo[] }> => {
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, false, callerPrincipal)
    const check = guardGroup(ctx.host, group, 'manage', 'write')
    if (group.status === 'closed') {
      if (group.pendingWorkerErrorAcks !== undefined) await groups.acknowledgeArchivedWorkerErrors(group.id)
      return { closed: true, groupId: group.id, retainedWorktrees: group.retainedWorktrees?.filter(w => readableWorktree(ctx.host, group, groups.findMember, w)) ?? [] }
    }

    return enqueueDispatch(`group:${group.id}`, async () => {
      try {
        await dispatchGuard.beginClosing(group.id)
        const freshGroup = groups.getGroup(group.id)
        if (!freshGroup) throw groupNotFoundError(group.id)
        if (freshGroup.status === 'closed') {
          if (freshGroup.pendingWorkerErrorAcks !== undefined) await groups.acknowledgeArchivedWorkerErrors(freshGroup.id)
          return { closed: true, groupId: freshGroup.id, retainedWorktrees: freshGroup.retainedWorktrees?.filter(w => readableWorktree(ctx.host, freshGroup, groups.findMember, w)) ?? [] }
        }

        const closing: GroupClosing = {
          ctx, coordinator, signal, abortRunning: input.abortRunning === true,
          keepWorktree: input.keepWorktree === true, force: input.force === true,
          allowUnverifiedUsage: input.allowUnverifiedUsage === true, summary: input.summary,
        }
        const activeMembers = freshGroup.members.filter((m) => m.lifecycle === 'active')
        check()
        const checks = activeMembers.map(member => {
          assertOtherWorker(conversationId, member.conversationId)
          if (member.worktreeId) ctx.host.assertResourceAccess(worktreeChain(member.worktreeId), 'manage')
          return guardMember(ctx.host, freshGroup.id, member, 'manage', 'write')
        })
        const recheck = () => { check(); for (const checkMember of checks) checkMember() }
        await abortOrRejectBusyMembers(closing, freshGroup, activeMembers)

        const worktreeChecks: CheckedMemberWorktree[] = []
        for (const m of activeMembers) {
          const checked = await checkMemberWorktree(ctx, m, signal)
          if (checked) worktreeChecks.push(checked)
        }
        assertNoUnmergedWorktrees(closing, freshGroup, worktreeChecks)

        const retainedById = new Map<string, RetainedWorktreeInfo>()
        for (const prev of freshGroup.retainedWorktrees ?? []) {
          if (!readableWorktree(ctx.host, freshGroup, groups.findMember, prev)) throw swarmError('resource_forbidden', '无权检视保留的工作树', 403)
          const still = await inspectRetainedWorktree(closing, prev)
          if (still) retainedById.set(prev.worktreeId, still)
        }
        const uncleanedWorktrees: UncleanedWorktreeInfo[] = []
        for (const item of worktreeChecks) {
          recheck()
          const settled = await settleMemberWorktree(ctx, freshGroup.id, item, {
            keepWorktree: closing.keepWorktree, force: closing.force, allowUnverifiedUsage: closing.allowUnverifiedUsage,
            cleanupCleanWhenKeeping: true, signal,
          })
          if (settled.retained) retainedById.set(settled.retained.worktreeId, settled.retained)
          if (settled.uncleaned) uncleanedWorktrees.push(settled.uncleaned)
        }
        const retainedWorktrees = [...retainedById.values()]
        const now = Date.now()
        await groups.updateGroupMeta(freshGroup.id, (draft) => {
          recheck()
          draft.status = 'closed'; draft.closedAt = now; draft.updatedAt = now; draft.retainedWorktrees = retainedWorktrees
          delete draft.lastReportHadActiveWorkers; delete draft.inflightReport; delete draft.reportRecovery; delete draft.peerHopsSinceCoordinator
          if (closing.summary?.trim()) draft.closeSummary = closing.summary.trim()
          if (input.acknowledgeWorkerErrors === true) draft.pendingWorkerErrorAcks = 'all'
          for (const m of draft.members) archiveMemberDraft(m, now, readConversationOrUndefined)
        })
        for (const m of activeMembers) {
          const s = readConversationOrUndefined(m.conversationId)
          if (s) await setConversationTags(ctx, s, ARCHIVED_WORKER_TAG, [WORKER_TAG])
        }
        const coordConv = readConversationOrUndefined(freshGroup.coordinatorConversationId)
        if (coordConv?.tags.includes(COORDINATOR_TAG)) await setConversationTags(ctx, coordConv, ARCHIVED_COORDINATOR_TAG, [COORDINATOR_TAG])
        if (input.acknowledgeWorkerErrors === true || freshGroup.pendingWorkerErrorAcks !== undefined) {
          await groups.acknowledgeArchivedWorkerErrors(freshGroup.id)
        }
        groups.syncCoordinatorProjection(freshGroup.coordinatorConversationId)

        return { closed: true, groupId: freshGroup.id, retainedWorktrees, ...(uncleanedWorktrees.length > 0 ? { uncleanedWorktrees } : {}) }
      } finally {
        dispatchGuard.endClosing(group.id)
      }
    })
  }

  const listGroups = (input: ListGroupsInput = {}): { groups: ListGroupSummary[]; nextAfterGroupId?: string } => {
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'closed') {
      throw new HelmxError('validation_error', `status 必须是 'active' 或 'closed'（收到：${String(input.status)}）`, 400, { status: input.status })
    }
    if (input.coordinatorConversationId !== undefined && !isPosIntId(input.coordinatorConversationId)) {
      throw new HelmxError('validation_error', `coordinatorConversationId 必须是正整数（收到：${String(input.coordinatorConversationId)}）`, 400, { coordinatorConversationId: input.coordinatorConversationId })
    }
    const limit = input.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new HelmxError('validation_error', 'limit 必须是 1..200 整数', 400, {})
    const summaries: ListGroupSummary[] = []
    let bytes = 1024
    for (const g of groups.listGroups(input.afterGroupId)) {
      if (input.status !== undefined && g.status !== input.status) continue
      if (input.coordinatorConversationId !== undefined && g.coordinatorConversationId !== input.coordinatorConversationId) continue
      if (!readableGroup(ctx.host, g)) continue
      const visible = g.members.filter(m => readableMember(ctx.host, g.id, m))
      const activeMembers = g.status === 'active' ? visible.filter(m => m.lifecycle === 'active') : []
      const summary: ListGroupSummary = {
        ...(g.source && { source: g.source }),
        groupId: g.id, title: g.title, ...(g.objective !== undefined ? { objective: g.objective } : {}),
        status: g.status, coordinatorConversationId: g.coordinatorConversationId, headSeq: g.headSeq,
        memberCount: visible.length + (g.archivedMemberCount ?? 0), activeMemberCount: activeMembers.length,
        activeWorkingMembers: activeMembers.filter((m) => isWorkerBusy(coordinator, m, undefined, g.id)).map((m) => m.name),
        retainedWorktreeCount: g.retainedWorktrees?.filter(w => readableWorktree(ctx.host, g, groups.findMember, w)).length ?? 0,
        createdAt: g.createdAt, ...(g.closedAt !== undefined ? { closedAt: g.closedAt } : {}),
      }
      const size = Buffer.byteLength(JSON.stringify(summary)) + 1
      if (summaries.length > 0 && (summaries.length === limit || bytes + size > 256 * 1024)) {
        return { groups: summaries, nextAfterGroupId: summaries.at(-1)!.groupId }
      }
      summaries.push(summary); bytes += size
    }
    return { groups: summaries }
  }

  return { createGroup, updateGroup, closeGroup, listGroups }
}
