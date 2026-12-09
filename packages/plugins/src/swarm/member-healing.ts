/**
 * builtin:swarm member self-healing, turn settlement nudging, and startup recovery reconciliation.
 */
import type { HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, MAX_STATE_SEQ_CONFLICT_RETRIES, MAX_UNANSWERED_RECOVERY_RETRIES, SILENT_EXIT_NUDGE_RENDERER,
  formatSwarmMemberPrincipal, hasPendingDeliverableWakeup, isExternalMember, isIdleCatchupExhausted,
  isLifecycleTeardownError, isStateSeqConflictError, memberDisplayRef, memberRuntimeKeyOf, withRetryAttemptSuffix,
  type AppendPostDraft, type BoardPost, type CollabGroupRecord, type GroupMemberState, type MemberLiveState,
  type MemberRuntimeKey, type MemberTurnSettledInput, type SwarmCoordinator,
} from './contracts.js'
import { synthesizeExternalAllowActionsByProfileId } from './driver-bridge.js'
import { computeStallWatermark, evaluateGroupQuiescence, evaluateSilentExit, type MemberRuntimeSnapshot } from './board-stall.js'
import { countPausedUnreadWakeups, maxActionablePostSeq, selectPostsForMemberWakeup } from './board-router.js'
import {
  classifyInflightIntent, classifyMemberDetailOutcome, collectMemberLastReplySummary, type InflightIntentStatus,
} from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import type { WakeDispatcher } from './wake-dispatcher.js'

export interface MemberHealingStorePort {
  getGroup(groupId: string): CollabGroupRecord | undefined
  getPosts(groupId: string): readonly BoardPost[] | undefined
  updateGroupMeta(groupId: string, fn: (draft: CollabGroupRecord) => void): Promise<void>
  updateMember(groupId: string, memberName: string, fn: (member: GroupMemberState) => void): Promise<void>
  appendPost(groupId: string, draft: AppendPostDraft): Promise<BoardPost>
  releaseManagedWorker(conversationId: number): void
}

export interface MemberHealingPorts {
  readonly ctx: HelmxPluginContext
  readonly getCoordinator: () => SwarmCoordinator
  readonly isAlive: () => boolean
  readonly store: MemberHealingStorePort
  readonly logDiagnostic: (message: string) => void
  readonly dispatcher: WakeDispatcher
}

type UnansweredRecoveryTransition =
  | { exhausted: false; nextAttempt: number; state: { toSeq: number; nextAttempt: number } }
  | { exhausted: true; nextAttempt: number; state: { toSeq: number; nextAttempt: number; exhausted: true } }

const isActiveStatus = (status: string | undefined): boolean => status === 'working' || status === 'blocked'
const findActiveMember = (group: CollabGroupRecord | undefined, name: string): GroupMemberState | undefined =>
  group?.status === 'active' ? group.members.find((m) => m.name === name && m.lifecycle === 'active') : undefined

function resolveUnansweredRecoveryTransition(
  intent: { requestId: string; attempt?: number },
  toSeq: number,
): UnansweredRecoveryTransition {
  const prevAttempt = intent.attempt ?? Number(/:r(\d+)$/.exec(intent.requestId)?.[1] ?? 0)
  if (prevAttempt < MAX_UNANSWERED_RECOVERY_RETRIES) {
    const nextAttempt = prevAttempt + 1
    return { exhausted: false, nextAttempt, state: { toSeq, nextAttempt } }
  }
  return { exhausted: true, nextAttempt: prevAttempt, state: { toSeq, nextAttempt: prevAttempt, exhausted: true } }
}

function applyWakeCompletionSeq(
  target: GroupMemberState,
  status: InflightIntentStatus,
  baseCompletionSeq: number,
  liveCompletionSeq: number | undefined,
): void {
  if (status === 'active') {
    target.lastWakeCompletionSeq = Math.max(baseCompletionSeq, liveCompletionSeq ?? baseCompletionSeq)
  } else if (
    (status === 'settled' || status === 'uncommitted' || status === 'unanswered') &&
    target.lastWakeCompletionSeq === baseCompletionSeq
  ) {
    delete target.lastWakeCompletionSeq
  }
}

function clearMemberTaskFields(target: GroupMemberState, includeWakeup = false): void {
  delete target.lastWakeTaskSeq
  delete target.silentExitNudgeSeq
  delete target.lastWakeCompletionSeq
  delete target.inflightNudge
  delete target.nudgeRecovery
  if (includeWakeup) {
    delete target.inflightWakeup
    delete target.wakeupRecovery
  }
}

function resolveDeliveredTaskSeq(member: GroupMemberState, posts: readonly BoardPost[]): number | undefined {
  if (member.lastWakeTaskSeq !== undefined && member.lastWakeTaskSeq <= member.readCursorSeq) return member.lastWakeTaskSeq
  let latestSeq: number | undefined
  for (const p of posts) {
    if (
      p.seq <= member.readCursorSeq && p.from !== member.name && p.wake &&
      ACTIONABLE_WAKE_KINDS.has(p.kind) && p.resolvedTargets.includes(member.name) &&
      (latestSeq === undefined || p.seq > latestSeq)
    ) {
      latestSeq = p.seq
    }
  }
  return latestSeq
}

function applyRecoveredWakeup(
  target: GroupMemberState,
  status: InflightIntentStatus,
  liveCompletionSeq: number | undefined,
  groupId: string,
  logDiagnostic: (message: string) => void,
  posts?: readonly BoardPost[],
): { fromSeq: number; toSeq: number } | undefined {
  const inf = target.inflightWakeup
  if (!inf) return undefined
  if (status === 'active' || status === 'settled') {
    target.readCursorSeq = Math.max(target.readCursorSeq, inf.toSeq)
    if (posts !== undefined) {
      const maxActionableSeq = maxActionablePostSeq(selectPostsForMemberWakeup(target, posts, inf.fromSeq, inf.toSeq))
      if (maxActionableSeq !== undefined) target.lastWakeTaskSeq = Math.max(target.lastWakeTaskSeq ?? 0, maxActionableSeq)
    }
    delete target.wakeupRecovery
  }
  applyWakeCompletionSeq(target, status, inf.baseCompletionSeq, liveCompletionSeq)

  let exhausted: { fromSeq: number; toSeq: number } | undefined
  if (status === 'unanswered') {
    const tr = resolveUnansweredRecoveryTransition(inf, inf.toSeq)
    target.wakeupRecovery = tr.state
    if (tr.exhausted) exhausted = { fromSeq: inf.fromSeq, toSeq: inf.toSeq }
    else logDiagnostic(`协作组 '${groupId}' 成员 @${target.name} 唤醒投递 (#${inf.fromSeq}..#${inf.toSeq}) 为 unanswered，保留未读游标并排入恢复重试 #${tr.nextAttempt}`)
  }
  delete target.inflightWakeup
  return exhausted
}

function applyRecoveredNudge(
  target: GroupMemberState,
  status: InflightIntentStatus,
  liveCompletionSeq: number | undefined,
  groupId: string,
  logDiagnostic: (message: string) => void,
): { taskSeq: number } | undefined {
  const inf = target.inflightNudge
  if (!inf) return undefined
  if (status === 'active' || status === 'settled') delete target.nudgeRecovery
  applyWakeCompletionSeq(target, status, inf.baseCompletionSeq, liveCompletionSeq)
  if (status === 'uncommitted' && target.silentExitNudgeSeq === inf.taskSeq) delete target.silentExitNudgeSeq

  let exhausted: { taskSeq: number } | undefined
  if (status === 'unanswered') {
    const tr = resolveUnansweredRecoveryTransition(inf, inf.taskSeq)
    if (tr.exhausted) {
      clearMemberTaskFields(target)
      exhausted = { taskSeq: inf.taskSeq }
    } else {
      if (target.silentExitNudgeSeq === inf.taskSeq) delete target.silentExitNudgeSeq
      target.nudgeRecovery = tr.state
      logDiagnostic(`协作组 '${groupId}' 成员 @${target.name} 哑巴退场续催 (#${inf.taskSeq}) 为 unanswered，排入恢复重试 #${tr.nextAttempt}`)
    }
  }
  delete target.inflightNudge
  return exhausted
}

export function createMemberHealing(ports: MemberHealingPorts) {
  const { dispatcher, store } = ports

  const postSystemBlocker = (groupId: string, body: string, refSeq?: number, opts?: { deferDelivery?: boolean }): Promise<BoardPost> =>
    store.appendPost(groupId, {
      from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker',
      refs: refSeq !== undefined ? [refSeq] : [], body,
      ...(opts?.deferDelivery ? { deferDelivery: true } : {}),
    })

  const flushCoordinatorIfReady = async (groupId: string, settlingMemberKey?: MemberRuntimeKey): Promise<void> => {
    const latest = store.getGroup(groupId)
    if (latest?.status === 'active' && !latest.coordinatorDetached && dispatcher.canFlushCoordinator(latest, settlingMemberKey)) {
      await dispatcher.flushCoordinatorReport(groupId, settlingMemberKey)
    }
  }

  const checkAndEmitQuiescenceStall = async (groupId: string, settlingMemberKey?: MemberRuntimeKey): Promise<void> => {
    if (!ports.isAlive()) return
    const coord = ports.getCoordinator()
    const group = store.getGroup(groupId)
    if (!group || group.status !== 'active' || group.coordinatorDetached) return

    const coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    const prevCoordCompletion = dispatcher.getLastCoordReportCompletionSeq(groupId)
    const coordInFlight = prevCoordCompletion !== undefined && coordSummary !== undefined && coordSummary.completionSeq <= prevCoordCompletion
    const coordinatorState: { exists: boolean; liveState: MemberLiveState } = coordSummary
      ? { exists: true, liveState: coordInFlight ? 'working' : coordSummary.status }
      : { exists: false, liveState: 'missing' }

    const memberSnapshots: MemberRuntimeSnapshot[] = group.members
      .filter((m) => m.lifecycle === 'active')
      .map((m) => {
        const s = coord.readMemberRuntime(m)
        const key = memberRuntimeKeyOf(m)
        return {
          name: m.name, liveState: s?.status ?? 'missing', completionSeq: s?.completionSeq ?? 0,
          isSettling: key !== settlingMemberKey && coord.settlingWorkers.has(key),
          ...(m.lastWakeCompletionSeq !== undefined ? { lastWakeCompletionSeq: m.lastWakeCompletionSeq } : {}),
        }
      })

    const verdict = evaluateGroupQuiescence({
      group, posts: store.getPosts(groupId) ?? [],
      hasInflightDeliveries: dispatcher.hasInflightDeliveriesForGroup(groupId),
      coordinatorState, memberSnapshots,
    })
    if (!verdict.shouldEmitStall) return

    await store.appendPost(groupId, {
      from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'stall',
      refs: verdict.diagnosis.refSeq !== undefined ? [verdict.diagnosis.refSeq] : [],
      body: verdict.diagnosis.body, lastStallWatermarkAfterPost: verdict.nextWatermarkAfterPost,
    })
    await dispatcher.flushCoordinatorReport(groupId)
  }

  const reconcileDeletedWorker = async (groupId: string, conversationId: number, opts?: { deferDelivery?: boolean }): Promise<void> => {
    store.releaseManagedWorker(conversationId)
    const current = store.getGroup(groupId)
    const targetMember =
      current?.status === 'active' ? current.members.find((m) => m.conversationId === conversationId && m.lifecycle === 'active') : undefined
    if (!targetMember) return

    if (targetMember.worktreeId) {
      try {
        await releaseWorktreeHold(ports.ctx, groupId, targetMember.name, targetMember.worktreeId)
      } catch (err) {
        if (!isIgnorableWorktreeError(err)) ports.getCoordinator().reportError(`释放已删除成员 @${targetMember.name} 的工作树持有锁失败`, err)
      }
    }

    let archivedName: string | undefined
    let prevTaskSeq: number | undefined
    await store.updateGroupMeta(groupId, (draft) => {
      if (draft.status !== 'active') return
      const target = draft.members.find((m) => m.conversationId === conversationId && m.lifecycle === 'active')
      if (!target) return
      archivedName = target.name
      prevTaskSeq = target.lastWakeTaskSeq
      target.lifecycle = 'archived'
      target.archivedAt = Date.now()
      clearMemberTaskFields(target, true)
      draft.updatedAt = Date.now()
    })
    if (archivedName) {
      await postSystemBlocker(
        groupId,
        `Member @${archivedName} (#${conversationId}) conversation was deleted while active; worktree hold released and member archived.`,
        prevTaskSeq, opts,
      )
    }
  }

  const classifyExternalInflightIntent = (
    summary: ReturnType<SwarmCoordinator['readMemberRuntime']>,
    intent: { baseCompletionSeq: number },
  ): InflightIntentStatus | undefined => {
    if (summary === undefined) return undefined
    if (isActiveStatus(summary.status)) return 'active'
    if (summary.completionSeq > intent.baseCompletionSeq) return 'settled'
    return 'uncommitted'
  }

  const reconcileMemberRecoveryState = async (groupId: string, m: GroupMemberState): Promise<void> => {
    const coord = ports.getCoordinator()
    const external = isExternalMember(m)
    const summary = external ? coord.readMemberRuntime(m) : coord.readConversationOrUndefined(m.conversationId)
    const wakeStatus = m.inflightWakeup
      ? (external
          ? classifyExternalInflightIntent(summary, m.inflightWakeup)
          : await classifyInflightIntent(ports.ctx.host, m.conversationId!, coord.readConversationOrUndefined(m.conversationId), m.inflightWakeup))
      : undefined
    const nudgeStatus = m.inflightNudge
      ? (external
          ? classifyExternalInflightIntent(summary, m.inflightNudge)
          : await classifyInflightIntent(ports.ctx.host, m.conversationId!, coord.readConversationOrUndefined(m.conversationId), m.inflightNudge))
      : undefined
    const clearStale =
      !wakeStatus && !nudgeStatus && summary !== undefined && !isActiveStatus(summary.status) &&
      m.pendingWakeupSeq <= m.readCursorSeq && m.lastWakeCompletionSeq !== undefined &&
      summary.completionSeq <= m.lastWakeCompletionSeq &&
      (m.lastWakeTaskSeq === undefined || (m.lastPostSeq ?? 0) >= m.lastWakeTaskSeq)
    if (!wakeStatus && !nudgeStatus && !clearStale) return

    let wakeupExhausted: { fromSeq: number; toSeq: number } | undefined
    let nudgeExhausted: { taskSeq: number } | undefined
    const groupPosts = store.getPosts(groupId)
    await store.updateMember(groupId, m.name, (t) => {
      if (wakeStatus) wakeupExhausted = applyRecoveredWakeup(t, wakeStatus, summary?.completionSeq, groupId, ports.logDiagnostic, groupPosts)
      if (nudgeStatus) nudgeExhausted = applyRecoveredNudge(t, nudgeStatus, summary?.completionSeq, groupId, ports.logDiagnostic)
      if (clearStale) delete t.lastWakeCompletionSeq
    })

    if (wakeupExhausted) {
      const msg = `Member @${m.name} wakeup (#${wakeupExhausted.fromSeq}..#${wakeupExhausted.toSeq}) remained unanswered after recovery retry; automatic redelivery paused for coordinator intervention.`
      await postSystemBlocker(groupId, msg, wakeupExhausted.toSeq, { deferDelivery: true })
      coord.reportError(`协作组 ${groupId} 成员 @${m.name} 唤醒恢复重试耗尽`, msg)
    }
    if (nudgeExhausted) {
      const msg = `Member @${m.name} silent-exit nudge for task #${nudgeExhausted.taskSeq} remained unanswered after recovery retry; coordinator intervention required.`
      await postSystemBlocker(groupId, msg, nudgeExhausted.taskSeq, { deferDelivery: true })
      coord.reportError(`协作组 ${groupId} 成员 @${m.name} 哑巴退场续催恢复重试耗尽`, msg)
    }
  }

  const handleFailedOrAbortedMemberTurn = async (input: MemberTurnSettledInput, prevMember: GroupMemberState): Promise<void> => {
    const coord = ports.getCoordinator()
    if (prevMember.inflightWakeup !== undefined && dispatcher.hasInflightWakeup(input.groupId, input.memberName)) {
      await dispatcher.awaitInflightWakeup(input.groupId, input.memberName)
    }

    let deliveredTaskSeq: number | undefined
    await store.updateGroupMeta(input.groupId, (draft) => {
      const target = findActiveMember(draft, input.memberName)
      if (!target) return
      deliveredTaskSeq = resolveDeliveredTaskSeq(target, store.getPosts(input.groupId) ?? [])
      clearMemberTaskFields(target)
      // Disarm automatic wakeup doorbell without advancing readCursorSeq so unread posts remain intact.
      target.pendingWakeupSeq = Math.min(target.pendingWakeupSeq, target.readCursorSeq)
      delete target.wakeupRecovery

      if (input.outcome === 'aborted' && draft.headSeq > 0) {
        const activeMembers = draft.members.filter((m) => m.lifecycle === 'active')
        const allIdle =
          activeMembers.length > 0 &&
          activeMembers.every((m) => {
            if (m.pendingWakeupSeq > m.readCursorSeq || m.inflightWakeup !== undefined || dispatcher.hasInflightWakeup(draft.id, m.name)) return false
            const key = memberRuntimeKeyOf(m)
            if (key !== input.memberKey && coord.settlingWorkers.has(key)) return false
            const s = coord.readMemberRuntime(m)
            return s !== undefined && !isActiveStatus(s.status) && (m.lastWakeCompletionSeq === undefined || s.completionSeq > m.lastWakeCompletionSeq)
          })
        if (allIdle) {
          draft.lastStallWatermark = computeStallWatermark(
            draft.headSeq,
            activeMembers.map((m) => ({
              name: m.name,
              completionSeq: memberRuntimeKeyOf(m) === input.memberKey ? input.completionSeq : (coord.readMemberRuntime(m)?.completionSeq ?? 0),
            })),
          )
        }
      }
    })

    if (input.outcome === 'failed') {
      const summary = coord.readMemberRuntime(prevMember)
      const safeErr = ports.ctx.host.redact(input.error ?? summary?.lastError ?? 'unknown turn failure')
      const freshGroup = store.getGroup(input.groupId)
      const freshMember = findActiveMember(freshGroup, input.memberName)
      const pausedCount = freshGroup && freshMember ? countPausedUnreadWakeups(freshMember, store.getPosts(input.groupId) ?? [], freshGroup.headSeq) : 0
      const pausedSuffix = pausedCount > 0
        ? ` (${pausedCount} pending wakeup post${pausedCount === 1 ? '' : 's'} paused; send a new brief or use swarm_switch_worker_model with prompt to resume)`
        : ''
      await postSystemBlocker(input.groupId, `Member @${input.memberName} (${memberDisplayRef(prevMember)}, model: ${summary?.model ?? prevMember.model ?? 'unknown'}) turn failed: ${safeErr}${pausedSuffix}`, deliveredTaskSeq)
    }
    await flushCoordinatorIfReady(input.groupId, input.memberKey)
  }

  const handleSilentExitNudge = async (
    input: MemberTurnSettledInput,
    member: GroupMemberState,
    taskSeq: number,
    prompt: string,
  ): Promise<void> => {
    const coord = ports.getCoordinator()
    const attempt = member.nudgeRecovery !== undefined && !member.nudgeRecovery.exhausted && member.nudgeRecovery.toSeq === taskSeq
      ? member.nudgeRecovery.nextAttempt : 0
    const requestId = withRetryAttemptSuffix(`swarm-nudge:${input.groupId}:${input.memberName}:${taskSeq}`, attempt)

    for (let casAttempt = 0; casAttempt <= MAX_STATE_SEQ_CONFLICT_RETRIES; casAttempt += 1) {
      if (!ports.isAlive()) return
      const currentGroup = store.getGroup(input.groupId)
      const currentMember = findActiveMember(currentGroup, input.memberName)
      if (!currentGroup || !currentMember || hasPendingDeliverableWakeup(currentMember)) return
      if (currentMember.lastWakeTaskSeq === undefined || (currentMember.lastPostSeq ?? 0) >= taskSeq) return
      const summary = coord.readMemberRuntime(currentMember)
      if (casAttempt > 0 && (summary === undefined || isActiveStatus(summary.status))) return
      const baseCompletionSeq = summary?.completionSeq ?? input.completionSeq

      await store.updateMember(input.groupId, input.memberName, (t) => {
        t.silentExitNudgeSeq = taskSeq
        t.inflightNudge = { requestId, taskSeq, baseCompletionSeq, ...(attempt > 0 ? { attempt } : {}) }
      })
      try {
        if (isExternalMember(currentMember) && currentMember.executionId !== undefined) {
          const driver = coord.drivers.requireDriver(currentMember.agentType!)
          const principal = formatSwarmMemberPrincipal(input.groupId, input.memberName)
          const allowActions = await synthesizeExternalAllowActionsByProfileId(
            ports.ctx,
            currentMember.profileId,
            currentGroup.coordinatorConversationId,
          )
          await driver.deliverInput(currentMember.executionId, prompt, {
            requestId,
            ...(summary?.stateChangeSeq !== undefined ? { expectedStateSeq: summary.stateChangeSeq } : {}),
            parentConversationId: currentGroup.coordinatorConversationId,
            principal,
            allowActions,
          })
        } else {
          await ports.ctx.host.submitInputGuarded(
            currentMember.conversationId!, prompt,
            {
              origin: 'agent', whenBusy: 'followUp', requestId,
              meta: { renderer: SILENT_EXIT_NUDGE_RENDERER, groupId: input.groupId, workerName: input.memberName, taskSeq, ...(attempt > 0 ? { attempt } : {}) },
            },
            { expectedOwnership: 'helmx', ...(summary?.stateChangeSeq !== undefined ? { expectedStateSeq: summary.stateChangeSeq } : {}) },
          )
        }
        await store.updateMember(input.groupId, input.memberName, (t) => {
          if (t.inflightNudge?.requestId === requestId) delete t.inflightNudge
          delete t.nudgeRecovery
          t.lastWakeCompletionSeq = baseCompletionSeq
        })
        return
      } catch (err) {
        const teardown = isLifecycleTeardownError(err)
        const casConflict = isStateSeqConflictError(err)
        await store.updateMember(input.groupId, input.memberName, (t) => {
          if (!teardown && !casConflict && attempt > 0) clearMemberTaskFields(t)
          else {
            if (t.inflightNudge?.requestId === requestId) delete t.inflightNudge
            if (t.silentExitNudgeSeq === taskSeq) delete t.silentExitNudgeSeq
            if (t.lastWakeCompletionSeq === baseCompletionSeq) delete t.lastWakeCompletionSeq
          }
        }).catch(() => {})
        if (teardown) return
        if (casConflict) {
          if (ports.isAlive() && casAttempt < MAX_STATE_SEQ_CONFLICT_RETRIES) {
            await new Promise<void>((resolve) => setImmediate(resolve))
            continue
          }
          coord.reportError(`协作组 ${input.groupId} 成员 @${input.memberName} 哑巴退场续催状态水位冲突`, err)
          return
        }
        coord.reportError(`协作组 ${input.groupId} 成员 @${input.memberName} 哑巴退场续催失败`, err)
        if (attempt > 0) {
          await postSystemBlocker(input.groupId, `Member @${input.memberName} silent-exit nudge recovery retry failed for task #${taskSeq}: ${ports.ctx.host.redact(errorMessageOf(err))}`, taskSeq)
          await flushCoordinatorIfReady(input.groupId, input.memberKey)
        }
        return
      }
    }
  }

  /**
   * 结算归并"仍挂在 inflightWakeup、但提交已达终态 done"的唤醒，并等这次投递收尾。
   * Why: 唤醒投递的游标推进可能晚于该回合 turn_settled，需先归并避免误判待投递或漏报 [stall]。
   */
  const settleCompletedInflightWakeup = async (input: MemberTurnSettledInput, member: GroupMemberState): Promise<GroupMemberState> => {
    const inf = member.inflightWakeup
    if (!inf) return member
    const coord = ports.getCoordinator()
    let status: InflightIntentStatus | undefined
    let liveCompletionSeq: number | undefined
    if (isExternalMember(member)) {
      const summary = coord.readMemberRuntime(member)
      status = classifyExternalInflightIntent(summary, inf)
      liveCompletionSeq = summary?.completionSeq
    } else {
      const summary = coord.readConversationOrUndefined(member.conversationId)
      status = await classifyInflightIntent(ports.ctx.host, member.conversationId!, summary, inf)
      liveCompletionSeq = summary?.completionSeq
    }
    if (status !== 'settled') return member
    const groupPosts = store.getPosts(input.groupId)
    await store.updateMember(input.groupId, input.memberName, (t) => {
      if (t.inflightWakeup?.requestId !== inf.requestId) return
      applyRecoveredWakeup(t, status, liveCompletionSeq, input.groupId, ports.logDiagnostic, groupPosts)
    })
    if (dispatcher.hasInflightWakeup(input.groupId, input.memberName)) await dispatcher.deliverWorkerWakeup(input.groupId, input.memberName)
    return findActiveMember(store.getGroup(input.groupId), input.memberName) ?? member
  }

  const onMemberTurnSettled = async (input: MemberTurnSettledInput): Promise<void> => {
    if (!ports.isAlive()) return
    const group = store.getGroup(input.groupId)
    const member = findActiveMember(group, input.memberName)
    if (!group || !member) return

    if (input.outcome === 'failed' || input.outcome === 'aborted') {
      await handleFailedOrAbortedMemberTurn(input, member)
      return
    }
    const settledMember = await settleCompletedInflightWakeup(input, member)
    if (hasPendingDeliverableWakeup(settledMember)) {
      await dispatcher.deliverWorkerWakeup(input.groupId, input.memberName, { fromTurnSettled: true })
      return
    }

    const silentAction = evaluateSilentExit(group, settledMember, input.lastReplySummary)
    if (silentAction.kind === 'nudge') {
      await handleSilentExitNudge(input, settledMember, silentAction.taskSeq, silentAction.prompt)
      return
    }
    if (silentAction.kind === 'fallback_blocker') {
      await store.updateMember(input.groupId, input.memberName, (t) => clearMemberTaskFields(t))
      await postSystemBlocker(input.groupId, silentAction.body, silentAction.taskSeq)
      await flushCoordinatorIfReady(input.groupId, input.memberKey)
      return
    }

    await flushCoordinatorIfReady(input.groupId, input.memberKey)
    await checkAndEmitQuiescenceStall(input.groupId, input.memberKey)
  }

  const reconcileInflightReportState = async (group: CollabGroupRecord): Promise<void> => {
    const inf = group.inflightReport
    if (!inf) return
    if (group.coordinatorDetached) {
      await store.updateGroupMeta(group.id, (d) => { delete d.inflightReport; delete d.reportRecovery })
      return
    }
    const coord = ports.getCoordinator()
    const coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    const reportStatus = await classifyInflightIntent(ports.ctx.host, group.coordinatorConversationId, coordSummary, inf)
    let reportExhausted = false
    await store.updateGroupMeta(group.id, (d) => {
      if (d.inflightReport?.requestId !== inf.requestId) return
      if (reportStatus === 'missing_conv') {
        d.coordinatorDetached = true
        d.updatedAt = Date.now()
        delete d.reportRecovery
      } else if (reportStatus === 'active' || reportStatus === 'settled') {
        if (!inf.requestId.startsWith('swarm-report-idle:')) d.coordinatorNotifiedSeq = Math.max(d.coordinatorNotifiedSeq, inf.toSeq)
        if (inf.hadActiveWorkers) d.lastReportHadActiveWorkers = true
        else delete d.lastReportHadActiveWorkers
        delete d.reportRecovery
      } else if (reportStatus === 'unanswered') {
        const tr = resolveUnansweredRecoveryTransition(inf, inf.toSeq)
        d.reportRecovery = tr.state
        if (tr.exhausted) reportExhausted = true
        else ports.logDiagnostic(`协作组 '${group.id}' 主控汇总 (#${inf.fromSeq}..#${inf.toSeq}) 为 unanswered，保留未通知游标并排入恢复重试 #${tr.nextAttempt}`)
      }
      delete d.inflightReport
    })
    if (reportStatus === 'active') {
      dispatcher.noteCoordReportInflight(group.id, Math.max(inf.baseCompletionSeq, coordSummary?.completionSeq ?? inf.baseCompletionSeq))
    } else if (reportExhausted) {
      coord.reportError(
        `协作组 ${group.id} 主控汇总恢复投递失败`,
        `主控汇总 (#${inf.fromSeq}..#${inf.toSeq}) 在恢复重试后仍为 unanswered，已暂停自动重投（board seq 未标为已通知），请手动检查协作看板`,
      )
    }
  }

  const resumePendingRecoveredMember = async (groupId: string, member: GroupMemberState): Promise<void> => {
    const coord = ports.getCoordinator()
    if (isExternalMember(member)) {
      const summary = coord.readMemberRuntime(member)
      if (summary && !isActiveStatus(summary.status) && hasPendingDeliverableWakeup(member)) {
        void dispatcher.deliverWorkerWakeup(groupId, member.name)
      }
      return
    }
    const convId = member.conversationId!
    const summary = coord.readConversationOrUndefined(convId)
    const hasUnsettledRun =
      summary !== undefined && !isActiveStatus(summary.status) &&
      (summary.status === 'error' || (member.lastWakeCompletionSeq !== undefined && summary.completionSeq > member.lastWakeCompletionSeq))

    if (member.pendingWakeupSeq > member.readCursorSeq) {
      if (!hasUnsettledRun) {
        if (hasPendingDeliverableWakeup(member)) void dispatcher.deliverWorkerWakeup(groupId, member.name)
        return
      }
    } else if (member.lastWakeTaskSeq === undefined || (member.lastPostSeq ?? 0) >= member.lastWakeTaskSeq) {
      return
    }
    if (!summary || isActiveStatus(summary.status)) return

    const deliveredTaskSeq =
      resolveDeliveredTaskSeq(member, store.getPosts(groupId) ?? []) ?? member.lastWakeTaskSeq ?? (member.readCursorSeq > 0 ? member.readCursorSeq : undefined)

    if (member.nudgeRecovery !== undefined && !member.nudgeRecovery.exhausted && member.nudgeRecovery.toSeq === member.lastWakeTaskSeq) {
      const lastReplySummary = await collectMemberLastReplySummary(ports.ctx.host, convId)
      await onMemberTurnSettled({
        groupId, memberName: member.name, memberKey: memberRuntimeKeyOf(member),
        conversationId: convId, completionSeq: summary.completionSeq, outcome: 'completed', lastReplySummary,
      })
      return
    }

    let entries = [] as Awaited<ReturnType<typeof ports.ctx.host.getConversationDetail>>['entries']
    if (summary.status !== 'error') {
      try {
        entries = (await ports.ctx.host.getConversationDetail(convId, { limit: 30 })).entries
      } catch (err) {
        if (isConversationNotFoundError(err)) return
        throw err
      }
    }
    const memberForClassify = deliveredTaskSeq === member.lastWakeTaskSeq ? member : { ...member, ...(deliveredTaskSeq !== undefined ? { lastWakeTaskSeq: deliveredTaskSeq } : {}) }
    const classified = classifyMemberDetailOutcome(entries, summary, groupId, memberForClassify)
    if (classified.kind === 'pending_queue') {
      if (hasPendingDeliverableWakeup(member)) void dispatcher.deliverWorkerWakeup(groupId, member.name)
      return
    }
    const lastReplySummary = classified.kind === 'completed' ? await collectMemberLastReplySummary(ports.ctx.host, convId) : ''
    await onMemberTurnSettled({
      groupId, memberName: member.name, memberKey: memberRuntimeKeyOf(member),
      conversationId: convId, completionSeq: summary.completionSeq,
      outcome: classified.kind, ...(classified.kind === 'failed' && classified.error !== undefined ? { error: classified.error } : {}), lastReplySummary,
    })
  }

  const forEachActiveMember = async (groupId: string, fn: (m: GroupMemberState) => Promise<void>): Promise<void> => {
    const g = store.getGroup(groupId)
    if (!g || g.status !== 'active') return
    for (const m of [...g.members]) {
      if (m.lifecycle !== 'active') continue
      if (!ports.isAlive()) return
      await fn(m)
    }
  }

  const prepareGroupRecovery = async (groupId: string): Promise<void> => {
    if (!ports.isAlive()) return
    const initialGroup = store.getGroup(groupId)
    if (!initialGroup || initialGroup.status !== 'active') return
    await reconcileInflightReportState(initialGroup)
    const coord = ports.getCoordinator()
    await forEachActiveMember(groupId, async (m) => {
      if (!isExternalMember(m) && m.conversationId !== undefined && !coord.readConversationOrUndefined(m.conversationId)) {
        await reconcileDeletedWorker(groupId, m.conversationId, { deferDelivery: true })
      }
    })
  }

  const reconcileSingleRecoveredGroup = async (groupId: string): Promise<void> => {
    if (!ports.isAlive()) return
    await forEachActiveMember(groupId, (m) => reconcileMemberRecoveryState(groupId, m))
    await forEachActiveMember(groupId, (m) => resumePendingRecoveredMember(groupId, m))
    const latest = store.getGroup(groupId)
    if (!latest || latest.status !== 'active' || latest.coordinatorDetached) return
    if (dispatcher.canFlushCoordinator(latest)) {
      void dispatcher.scheduleCoordinatorReport(latest.id, 0)
    } else if (
      latest.coordinatorPendingSeq <= latest.coordinatorNotifiedSeq &&
      !isIdleCatchupExhausted(latest) &&
      !dispatcher.hasInflightDeliveriesForGroup(latest.id)
    ) {
      await checkAndEmitQuiescenceStall(latest.id)
    }
  }

  return { checkAndEmitQuiescenceStall, reconcileDeletedWorker, prepareGroupRecovery, reconcileSingleRecoveredGroup, onMemberTurnSettled }
}
