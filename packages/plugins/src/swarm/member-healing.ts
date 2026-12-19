import type { ScanPosts } from './board-storage.js'
/**
 * builtin:swarm member self-healing, turn settlement nudging, and startup recovery reconciliation.
 */
import { setImmediate as retryAfterIo } from 'node:timers/promises'
import type { ConversationEntry, HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, MAX_STATE_SEQ_CONFLICT_RETRIES, SILENT_EXIT_NUDGE_RENDERER,
  findActiveMember, hasPendingDeliverableWakeup, isIdleCatchupExhausted, isStatusActiveRun,
  isLifecycleTeardownError, isStateSeqConflictError, memberDisplayRef, memberRuntimeKeyOf, withRetryAttemptSuffix,
  type AppendPostDraft, type BoardPost, type CollabGroupRecord, type GroupMemberState, type MemberLiveState,
  type MemberRuntimeKey, type MemberTurnSettledInput, type SwarmCoordinator,
} from './contracts.js'
import { computeStallWatermark, evaluateGroupQuiescence, evaluateSilentExit, type MemberRuntimeSnapshot } from './board-stall.js'
import { countPausedUnreadWakeups, truncateUtf8 } from './board-router.js'
import {
  advanceWakeCursor, classifyInflightIntent, classifyMemberDetailOutcome, clearMemberTaskFields, clearWakeLatch,
  collectMemberLastReplySummary, completeCoordinatorReport, hasUnresolvedTask, nextUnansweredRecovery, noteWakeLatch, submitWorkerInput,
  isWakeCompletionLatchInFlight, type InflightIntentStatus,
} from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import type { WakeDispatcher } from './wake-dispatcher.js'

export interface MemberHealingStorePort {
  getGroup(groupId: string): CollabGroupRecord | undefined
  scanPosts: ScanPosts
  updateGroupMeta: SwarmCoordinator['groups']['updateGroupMeta']
  updateMember: SwarmCoordinator['groups']['updateMember']
  appendPost(groupId: string, draft: AppendPostDraft): Promise<BoardPost>
  releaseManagedWorker(conversationId: number): void
}

export interface MemberHealingPorts {
  readonly ctx: HelmxPluginContext; readonly getCoordinator: () => SwarmCoordinator; readonly isAlive: () => boolean
  readonly store: MemberHealingStorePort; readonly logDiagnostic: (message: string) => void; readonly dispatcher: WakeDispatcher
}

type SettlementGuard = (member: GroupMemberState) => boolean

function memberSettlementState(member: GroupMemberState): string {
  return JSON.stringify([
    member.readCursorSeq, member.pendingWakeupSeq, member.lastPostSeq, member.lastWakeTaskSeq,
    member.silentExitNudgeSeq, member.lastWakeCompletionSeq, member.lastWakeRequestId,
    member.inflightWakeup, member.inflightNudge, member.wakeupRecovery, member.nudgeRecovery,
  ])
}

function applyWakeCompletionSeq(
  target: GroupMemberState, status: InflightIntentStatus, intent: { baseCompletionSeq: number; requestId: string }, liveCompletionSeq?: number,
): void {
  if (status === 'active') noteWakeLatch(target, intent, liveCompletionSeq)
  else if (status !== 'missing_conv' && target.lastWakeCompletionSeq === intent.baseCompletionSeq) clearWakeLatch(target)
}

function resolveDeliveredTaskSeq(member: GroupMemberState, posts: Iterable<BoardPost>): number | undefined {
  if (member.lastWakeTaskSeq !== undefined && member.lastWakeTaskSeq <= member.readCursorSeq) return member.lastWakeTaskSeq
  for (const p of posts) {
    if (p.seq <= member.readCursorSeq && p.from !== member.name && p.wake && ACTIONABLE_WAKE_KINDS.has(p.kind) && p.resolvedTargets.includes(member.name)) return p.seq
  }
  return undefined
}

function applyRecoveredWakeup(
  target: GroupMemberState, status: InflightIntentStatus, liveCompletionSeq: number | undefined, groupId: string,
  logDiagnostic: (message: string) => void, scan: ScanPosts,
): { fromSeq: number; toSeq: number } | undefined {
  const inf = target.inflightWakeup
  if (!inf) return undefined
  if (status === 'active' || status === 'settled') {
    let actionableSeq: number | undefined
    for (const post of scan(groupId, { sinceSeq: inf.fromSeq - 1, beforeSeq: inf.toSeq + 1, descending: true, target: target.name })) {
      if (post.from === target.name || !ACTIONABLE_WAKE_KINDS.has(post.kind)) continue
      actionableSeq = post.seq
      break
    }
    advanceWakeCursor(target, inf.toSeq, actionableSeq)
  }
  applyWakeCompletionSeq(target, status, inf, liveCompletionSeq)
  let exhausted: { fromSeq: number; toSeq: number } | undefined
  if (status === 'unanswered') {
    const tr = nextUnansweredRecovery(inf, inf.toSeq)
    target.wakeupRecovery = tr
    if (tr.exhausted) exhausted = { fromSeq: inf.fromSeq, toSeq: inf.toSeq }
    else logDiagnostic(`协作组 '${groupId}' 成员 @${target.name} 唤醒投递 (#${inf.fromSeq}..#${inf.toSeq}) 为 unanswered，保留未读游标并排入恢复重试 #${tr.nextAttempt}`)
  }
  delete target.inflightWakeup
  return exhausted
}

function applyRecoveredNudge(
  target: GroupMemberState, status: InflightIntentStatus, liveCompletionSeq: number | undefined, groupId: string, logDiagnostic: (message: string) => void,
): { taskSeq: number } | undefined {
  const inf = target.inflightNudge
  if (!inf) return undefined
  if (status === 'active' || status === 'settled') delete target.nudgeRecovery
  applyWakeCompletionSeq(target, status, inf, liveCompletionSeq)
  if (status === 'uncommitted' && target.silentExitNudgeSeq === inf.taskSeq) delete target.silentExitNudgeSeq
  let exhausted: { taskSeq: number } | undefined
  if (status === 'unanswered') {
    const tr = nextUnansweredRecovery(inf, inf.taskSeq)
    if (tr.exhausted) { clearMemberTaskFields(target); exhausted = { taskSeq: inf.taskSeq } }
    else {
      if (target.silentExitNudgeSeq === inf.taskSeq) delete target.silentExitNudgeSeq
      target.nudgeRecovery = tr
      logDiagnostic(`协作组 '${groupId}' 成员 @${target.name} 哑巴退场续催 (#${inf.taskSeq}) 为 unanswered，排入恢复重试 #${tr.nextAttempt}`)
    }
  }
  delete target.inflightNudge
  return exhausted
}

export function createMemberHealing(ports: MemberHealingPorts) {
  const { dispatcher, store } = ports
  const hasLiveMemberDelivery = (member: GroupMemberState): boolean =>
    dispatcher.ownsDelivery(member.inflightWakeup) || dispatcher.ownsDelivery(member.inflightNudge)

  const postSystemBlocker = (groupId: string, body: string, refSeq?: number, opts?: { deferDelivery?: boolean }): Promise<BoardPost> =>
    store.appendPost(groupId, {
      from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker',
      refs: refSeq !== undefined ? [refSeq] : [], body, ...(opts?.deferDelivery ? { deferDelivery: true } : {}),
    })

  const flushCoordinatorIfReady = async (groupId: string, settlingMemberKey?: MemberRuntimeKey): Promise<void> => {
    const latest = store.getGroup(groupId)
    if (latest?.status === 'active' && !latest.coordinatorDetached && dispatcher.canFlushCoordinator(latest, settlingMemberKey)) {
      await dispatcher.flushCoordinatorReport(groupId, settlingMemberKey)
    }
  }

  const checkAndEmitQuiescenceStall = async (groupId: string, settlingMemberKey?: MemberRuntimeKey): Promise<void> => {
    if (!ports.isAlive()) return
    const coord = ports.getCoordinator(), group = store.getGroup(groupId)
    if (!group || group.status !== 'active' || group.coordinatorDetached) return

    const coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    const prevCoordCompletion = dispatcher.getLastCoordReportCompletionSeq(groupId)
    const coordInFlight = prevCoordCompletion !== undefined && coordSummary !== undefined && coordSummary.completionSeq <= prevCoordCompletion
    const coordinatorState: { exists: boolean; liveState: MemberLiveState } = coordSummary
      ? { exists: true, liveState: coordInFlight ? 'working' : coordSummary.status } : { exists: false, liveState: 'missing' }

    const memberSnapshots: MemberRuntimeSnapshot[] = group.members.filter((m) => m.lifecycle === 'active').map((m) => {
      const s = coord.readMemberRuntime(m), key = memberRuntimeKeyOf(m)
      return {
        name: m.name, liveState: s?.status ?? 'missing', completionSeq: s?.completionSeq ?? 0,
        isSettling: key !== settlingMemberKey && coord.settlingWorkers.has(key),
        ...(m.lastWakeCompletionSeq !== undefined ? { lastWakeCompletionSeq: m.lastWakeCompletionSeq } : {}),
      }
    })

    const verdict = evaluateGroupQuiescence({
      group, posts: () => store.scanPosts(groupId, { beforeSeq: group.headSeq + 1, descending: true }),
      hasInflightDeliveries: dispatcher.hasInflightDeliveriesForGroup(groupId) || group.members.some(hasLiveMemberDelivery),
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
    const targetMember = current?.status === 'active' ? current.members.find((m) => m.conversationId === conversationId && m.lifecycle === 'active') : undefined
    if (!targetMember) return
    if (targetMember.worktreeId) {
      try { await releaseWorktreeHold(ports.ctx, groupId, targetMember.name, targetMember.worktreeId) } catch (err) {
        if (!isIgnorableWorktreeError(err)) ports.getCoordinator().reportError(`释放已删除成员 @${targetMember.name} 的工作树持有锁失败`, err)
      }
    }
    let archivedName: string | undefined, prevTaskSeq: number | undefined
    await store.updateGroupMeta(groupId, (draft) => {
      const target = findActiveMember(draft, targetMember.name)
      if (target?.conversationId !== conversationId) return false
      archivedName = target.name; prevTaskSeq = target.lastWakeTaskSeq
      target.lifecycle = 'archived'; target.archivedAt = Date.now()
      clearMemberTaskFields(target, true)
      draft.updatedAt = Date.now()
    })
    if (archivedName) {
      await postSystemBlocker(groupId, `Member @${archivedName} (#${conversationId}) conversation was deleted while active; worktree hold released and member archived.`, prevTaskSeq, opts)
    }
  }

  const reconcileMemberRecoveryState = async (groupId: string, m: GroupMemberState): Promise<void> => {
    if (hasLiveMemberDelivery(m)) return
    const coord = ports.getCoordinator(), summary = coord.readConversationOrUndefined(m.conversationId)
    const wake = m.inflightWakeup, nudge = m.inflightNudge
    const classify = (intent: { requestId: string } | undefined) => intent && classifyInflightIntent(ports.ctx.host, m.conversationId, summary, intent)
    const wakeStatus = await classify(wake)
    const nudgeStatus = await classify(nudge)
    const latch = m.lastWakeCompletionSeq
    const stale = !wakeStatus && !nudgeStatus && summary && !isStatusActiveRun(summary.status) && latch !== undefined && summary.completionSeq <= latch
      && !hasUnresolvedTask(m) && !(await isWakeCompletionLatchInFlight(ports.ctx.host, m, summary))
    if (!wakeStatus && !nudgeStatus && !stale) return

    let wakeupExhausted: { fromSeq: number; toSeq: number } | undefined, nudgeExhausted: { taskSeq: number } | undefined
    await store.updateMember(groupId, m, (target) => {
      if (hasLiveMemberDelivery(target)) return false
      if (stale) return clearWakeLatch(target, m)
      const matchWake = wakeStatus && target.inflightWakeup?.requestId === wake?.requestId
      const matchNudge = nudgeStatus && target.inflightNudge?.requestId === nudge?.requestId
      if (!matchWake && !matchNudge) return false
      if (matchWake) wakeupExhausted = applyRecoveredWakeup(target, wakeStatus, summary?.completionSeq, groupId, ports.logDiagnostic, store.scanPosts)
      if (matchNudge) nudgeExhausted = applyRecoveredNudge(target, nudgeStatus, summary?.completionSeq, groupId, ports.logDiagnostic)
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

  const handleFailedOrAbortedMemberTurn = async (
    input: MemberTurnSettledInput, prevMember: GroupMemberState, isCurrent?: SettlementGuard,
  ): Promise<void> => {
    const coord = ports.getCoordinator()
    if (prevMember.inflightWakeup !== undefined && dispatcher.hasInflightWakeup(input.groupId, input.memberName)) {
      await dispatcher.awaitInflightWakeup(input.groupId, input.memberName)
    }

    let deliveredTaskSeq: number | undefined
    const applied = await store.updateGroupMeta(input.groupId, (draft) => {
      const target = findActiveMember(draft, input.memberName)
      if (target?.conversationId !== input.conversationId || isCurrent?.(target) === false) return false
      deliveredTaskSeq = resolveDeliveredTaskSeq(target, store.scanPosts(input.groupId, { beforeSeq: target.readCursorSeq + 1, descending: true, target: target.name }))
      clearMemberTaskFields(target)
      target.pendingWakeupSeq = Math.min(target.pendingWakeupSeq, target.readCursorSeq)
      delete target.wakeupRecovery

      if (input.outcome === 'aborted' && draft.headSeq > 0) {
        const activeMembers = draft.members.filter((m) => m.lifecycle === 'active')
        const allIdle = activeMembers.length > 0 && activeMembers.every((m) => {
          if (m.pendingWakeupSeq > m.readCursorSeq || m.inflightWakeup !== undefined || dispatcher.hasInflightWakeup(draft.id, m.name)) return false
          const key = memberRuntimeKeyOf(m)
          if (key !== input.memberKey && coord.settlingWorkers.has(key)) return false
          const s = coord.readMemberRuntime(m)
          return s !== undefined && !isStatusActiveRun(s.status) && (m.lastWakeCompletionSeq === undefined || s.completionSeq > m.lastWakeCompletionSeq)
        })
        if (allIdle) {
          draft.lastStallWatermark = computeStallWatermark(draft.headSeq, activeMembers.map((m) => ({
            name: m.name, completionSeq: memberRuntimeKeyOf(m) === input.memberKey ? input.completionSeq : (coord.readMemberRuntime(m)?.completionSeq ?? 0),
          })))
        }
      }
    })

    if (!applied) return
    if (input.outcome === 'failed') {
      const summary = coord.readMemberRuntime(prevMember)
      const safeErr = truncateUtf8(ports.ctx.host.redact(input.error ?? summary?.lastError ?? 'unknown turn failure'), 4096)
      const freshGroup = store.getGroup(input.groupId), freshMember = findActiveMember(freshGroup, input.memberName)
      const pausedCount = freshGroup && freshMember ? countPausedUnreadWakeups(freshMember, store.scanPosts(input.groupId, { sinceSeq: freshMember.readCursorSeq, target: freshMember.name }), freshGroup.headSeq) : 0
      const pausedSuffix = pausedCount > 0 ? ` (${pausedCount} pending wakeup post${pausedCount === 1 ? '' : 's'} paused; send a new brief or use swarm_switch_worker_model with prompt to resume)` : ''
      await postSystemBlocker(input.groupId, `Member @${input.memberName} (${memberDisplayRef(prevMember)}, model: ${summary?.model ?? prevMember.model ?? 'unknown'}) turn failed: ${safeErr}${pausedSuffix}`, deliveredTaskSeq)
    }
    await flushCoordinatorIfReady(input.groupId, input.memberKey)
  }

  const handleSilentExitNudge = async (
    input: MemberTurnSettledInput, member: GroupMemberState, taskSeq: number, prompt: string, isCurrent?: SettlementGuard,
  ): Promise<void> => {
    const coord = ports.getCoordinator()
    const attempt = member.nudgeRecovery !== undefined && !member.nudgeRecovery.exhausted && member.nudgeRecovery.toSeq === taskSeq ? member.nudgeRecovery.nextAttempt : 0
    const requestId = withRetryAttemptSuffix(`swarm-nudge:${input.groupId}:${input.memberName}:${taskSeq}`, attempt)

    await dispatcher.withLiveDelivery(requestId, async () => {
      for (let casAttempt = 0; casAttempt <= MAX_STATE_SEQ_CONFLICT_RETRIES; casAttempt += 1) {
        if (!ports.isAlive()) return
        const currentGroup = store.getGroup(input.groupId), currentMember = findActiveMember(currentGroup, input.memberName)
        if (currentMember?.conversationId !== input.conversationId || hasPendingDeliverableWakeup(currentMember)) return
        if (currentMember.lastWakeTaskSeq === undefined || (currentMember.lastPostSeq ?? 0) >= taskSeq) return
        const summary = coord.readMemberRuntime(currentMember)
        if (casAttempt > 0 && (summary === undefined || isStatusActiveRun(summary.status))) return
        const baseCompletionSeq = summary?.completionSeq ?? input.completionSeq

        const intent = { requestId, taskSeq, baseCompletionSeq, ...(attempt > 0 ? { attempt } : {}) }
        if (!await store.updateMember(input.groupId, currentMember, (t) => {
          if (isCurrent?.(t) === false) return false
          if (t.lastWakeTaskSeq !== currentMember.lastWakeTaskSeq || (t.lastPostSeq ?? 0) >= taskSeq || hasPendingDeliverableWakeup(t)) return false
          t.silentExitNudgeSeq = taskSeq
          t.inflightNudge = intent
        })) return
        try {
          await submitWorkerInput(ports.ctx.host, currentMember.conversationId, prompt, requestId, summary?.stateChangeSeq, {
            renderer: SILENT_EXIT_NUDGE_RENDERER, groupId: input.groupId, workerName: input.memberName, taskSeq, ...(attempt > 0 ? { attempt } : {}),
          })
          await store.updateMember(input.groupId, currentMember, (t) => {
            if (t.inflightNudge?.requestId !== requestId) return false
            delete t.inflightNudge
            delete t.nudgeRecovery
            noteWakeLatch(t, intent)
          })
          return
        } catch (err) {
          const teardown = isLifecycleTeardownError(err), casConflict = isStateSeqConflictError(err)
          await store.updateMember(input.groupId, currentMember, (t) => {
            if (t.inflightNudge?.requestId !== requestId) return false
            if (!teardown && !casConflict && attempt > 0) clearMemberTaskFields(t)
            else {
              delete t.inflightNudge
              if (t.silentExitNudgeSeq === taskSeq) delete t.silentExitNudgeSeq
              clearWakeLatch(t, { lastWakeCompletionSeq: baseCompletionSeq, lastWakeRequestId: requestId })
            }
          }).catch(() => {})
          if (teardown) return
          if (casConflict) {
            if (ports.isAlive() && casAttempt < MAX_STATE_SEQ_CONFLICT_RETRIES) { await retryAfterIo(); continue }
            coord.reportError(`协作组 ${input.groupId} 成员 @${input.memberName} 哑巴退场续催状态水位冲突`, err)
            return
          }
          coord.reportError(`协作组 ${input.groupId} 成员 @${input.memberName} 哑巴退场续催失败`, err)
          if (attempt > 0) {
            await postSystemBlocker(input.groupId, `Member @${input.memberName} silent-exit nudge recovery retry failed for task #${taskSeq}: ${truncateUtf8(ports.ctx.host.redact(errorMessageOf(err)), 4096)}`, taskSeq)
            await flushCoordinatorIfReady(input.groupId, input.memberKey)
          }
          return
        }
      }
    })
  }

  const settleCompletedInflightWakeup = async (
    input: MemberTurnSettledInput, member: GroupMemberState, isCurrent?: SettlementGuard,
  ): Promise<GroupMemberState> => {
    const inf = member.inflightWakeup
    if (!inf) return member
    const summary = ports.getCoordinator().readConversationOrUndefined(member.conversationId)
    const status = await classifyInflightIntent(ports.ctx.host, member.conversationId, summary, inf)
    if (status !== 'settled') return member
    const applied = await store.updateMember(input.groupId, member, (t) => {
      if (t.inflightWakeup?.requestId !== inf.requestId || isCurrent?.(t) === false) return false
      applyRecoveredWakeup(t, status, summary?.completionSeq, input.groupId, ports.logDiagnostic, store.scanPosts)
    })
    if (applied && dispatcher.hasInflightWakeup(input.groupId, input.memberName)) await dispatcher.deliverWorkerWakeup(input.groupId, input.memberName)
    return findActiveMember(store.getGroup(input.groupId), input.memberName) ?? member
  }

  const onMemberTurnSettled = async (input: MemberTurnSettledInput, isCurrent?: SettlementGuard): Promise<void> => {
    if (!ports.isAlive()) return
    const group = store.getGroup(input.groupId), member = findActiveMember(group, input.memberName)
    if (!group || member?.conversationId !== input.conversationId || isCurrent?.(member) === false) return
    if (input.outcome === 'failed' || input.outcome === 'aborted') {
      await handleFailedOrAbortedMemberTurn(input, member, isCurrent)
      return
    }

    const settledMember = await settleCompletedInflightWakeup(input, member, isCurrent)
    if (isCurrent?.(settledMember) === false) return
    if (hasPendingDeliverableWakeup(settledMember)) { await dispatcher.deliverWorkerWakeup(input.groupId, input.memberName, { fromTurnSettled: true }); return }

    const silentAction = evaluateSilentExit(group, settledMember, input.lastReplySummary)
    if (silentAction.kind === 'nudge') {
      await handleSilentExitNudge(input, settledMember, silentAction.taskSeq, silentAction.prompt, isCurrent)
      return
    }
    if (silentAction.kind === 'fallback_blocker') {
      const applied = await store.updateMember(input.groupId, member, (t) => {
        if (isCurrent?.(t) === false) return false
        clearMemberTaskFields(t)
      })
      if (!applied) return
      await postSystemBlocker(input.groupId, silentAction.body, silentAction.taskSeq)
      await flushCoordinatorIfReady(input.groupId, input.memberKey)
      return
    }
    await flushCoordinatorIfReady(input.groupId, input.memberKey)
    await checkAndEmitQuiescenceStall(input.groupId, input.memberKey)
  }

  const reconcileInflightReportState = async (group: CollabGroupRecord): Promise<void> => {
    const inf = group.inflightReport
    if (!inf || dispatcher.ownsDelivery(inf)) return
    if (group.coordinatorDetached) {
      await store.updateGroupMeta(group.id, (d) => {
        if (d.inflightReport?.requestId !== inf.requestId || dispatcher.ownsDelivery(d.inflightReport)) return false
        delete d.inflightReport
        delete d.reportRecovery
      })
      return
    }
    const coord = ports.getCoordinator(), coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    const reportStatus = await classifyInflightIntent(ports.ctx.host, group.coordinatorConversationId, coordSummary, inf)
    let reportExhausted = false
    const applied = await store.updateGroupMeta(group.id, (d) => {
      if (d.inflightReport?.requestId !== inf.requestId || dispatcher.ownsDelivery(d.inflightReport)) return false
      if (reportStatus === 'missing_conv') {
        d.coordinatorDetached = true
        d.updatedAt = Date.now()
        delete d.reportRecovery
      } else if (reportStatus === 'active' || reportStatus === 'settled') {
        completeCoordinatorReport(d, inf)
        return
      } else if (reportStatus === 'unanswered') {
        const tr = nextUnansweredRecovery(inf, inf.toSeq)
        d.reportRecovery = tr
        if (tr.exhausted) reportExhausted = true
        else ports.logDiagnostic(`协作组 '${group.id}' 主控汇总 (#${inf.fromSeq}..#${inf.toSeq}) 为 unanswered，保留未通知游标并排入恢复重试 #${tr.nextAttempt}`)
      }
      delete d.inflightReport
    })
    if (!applied) return
    if (reportStatus === 'active') dispatcher.noteCoordReportInflight(group.id, Math.max(inf.baseCompletionSeq, coordSummary?.completionSeq ?? inf.baseCompletionSeq))
    else if (reportExhausted) {
      coord.reportError(`协作组 ${group.id} 主控汇总恢复投递失败`, `主控汇总 (#${inf.fromSeq}..#${inf.toSeq}) 在恢复重试后仍为 unanswered，已暂停自动重投（board seq 未标为已通知），请手动检查协作看板`)
    }
  }

  const resumePendingRecoveredMember = async (groupId: string, member: GroupMemberState): Promise<void> => {
    if (hasLiveMemberDelivery(member)) return
    const convId = member.conversationId
    const coord = ports.getCoordinator()
    const summary = coord.readConversationOrUndefined(convId)
    // Timeline reads can overlap a live settlement or a newly delivered board task.
    const classifiedState = memberSettlementState(member)
    const isCurrent: SettlementGuard = (target) => {
      if (target.conversationId !== convId || hasLiveMemberDelivery(target) || memberSettlementState(target) !== classifiedState) return false
      const live = coord.readConversationOrUndefined(convId)
      if (!live || !summary) return false
      // Display updates can advance the host CAS without changing the classified turn.
      return live.completionSeq === summary.completionSeq && live.lastEntryId === summary.lastEntryId &&
        live.ownedBy === summary.ownedBy && live.failureTaskId === summary.failureTaskId &&
        (live.status === 'error') === (summary.status === 'error') &&
        isStatusActiveRun(live.status) === isStatusActiveRun(summary.status)
    }
    const inactive = summary !== undefined && !isStatusActiveRun(summary.status)
    const completionLatch = member.lastWakeCompletionSeq
    const staleLatch = inactive && completionLatch !== undefined && summary.completionSeq <= completionLatch
    if (staleLatch && (await isWakeCompletionLatchInFlight(ports.ctx.host, member, summary) || !ports.isAlive())) return
    const flushPending = async (): Promise<void> => {
      const current = findActiveMember(store.getGroup(groupId), member.name)
      if (!current || !isCurrent(current)) return
      if (staleLatch && !await store.updateMember(groupId, member, (target) => isCurrent(target) ? clearWakeLatch(target, member) : false)) return
      if (hasPendingDeliverableWakeup(member)) await dispatcher.deliverWorkerWakeup(groupId, member.name)
    }

    const unresolvedTask = hasUnresolvedTask(member)
    const hasUnsettledRun = inactive && (summary.status === 'error' || (completionLatch !== undefined && summary.completionSeq > completionLatch))
    const pendingWake = member.pendingWakeupSeq > member.readCursorSeq
    if (pendingWake && !hasUnsettledRun && !(staleLatch && unresolvedTask)) return flushPending()
    if (!inactive || (!pendingWake && !unresolvedTask)) return

    const retryNudge = member.nudgeRecovery && !member.nudgeRecovery.exhausted && member.nudgeRecovery.toSeq === member.lastWakeTaskSeq
    let classified: ReturnType<typeof classifyMemberDetailOutcome> = { kind: 'completed' }
    if (!retryNudge) {
      const delivered = resolveDeliveredTaskSeq(member, store.scanPosts(groupId, { beforeSeq: member.readCursorSeq + 1, descending: true, target: member.name }))
        ?? member.lastWakeTaskSeq ?? (member.readCursorSeq || undefined)
      let entries: readonly ConversationEntry[] = []
      if (summary.status !== 'error') {
        try { entries = (await ports.ctx.host.getConversationDetail(convId, { limit: 30 })).entries } catch (err) {
          if (isConversationNotFoundError(err)) return
          throw err
        }
      }
      classified = classifyMemberDetailOutcome(entries, summary, groupId, { ...member, lastWakeTaskSeq: delivered })
      if (classified.kind === 'pending_queue') return flushPending()
    }
    const lastReplySummary = classified.kind === 'completed' ? await collectMemberLastReplySummary(ports.ctx.host, convId) : ''
    await onMemberTurnSettled({
      groupId, memberName: member.name, memberKey: memberRuntimeKeyOf(member), conversationId: convId, completionSeq: summary.completionSeq,
      outcome: classified.kind, ...(classified.kind === 'failed' && classified.error !== undefined ? { error: classified.error } : {}),
      lastReplySummary,
    }, isCurrent)
  }

  const forEachActiveMember = async (groupId: string, fn: (m: GroupMemberState) => Promise<void>): Promise<void> => {
    const g = store.getGroup(groupId)
    if (!g || g.status !== 'active') return
    for (const m of [...g.members]) { if (m.lifecycle !== 'active') continue; if (!ports.isAlive()) return; await fn(m) }
  }

  return {
    checkAndEmitQuiescenceStall,
    reconcileDeletedWorker,
    onMemberTurnSettled,
    async prepareGroupRecovery(groupId: string) {
      if (!ports.isAlive()) return
      const initialGroup = store.getGroup(groupId)
      if (!initialGroup || initialGroup.status !== 'active') return
      await reconcileInflightReportState(initialGroup)
      const coord = ports.getCoordinator()
      await forEachActiveMember(groupId, async (m) => {
        if (!coord.readConversationOrUndefined(m.conversationId)) await reconcileDeletedWorker(groupId, m.conversationId, { deferDelivery: true })
      })
    },
    async reconcileSingleRecoveredGroup(groupId: string) {
      if (!ports.isAlive()) return
      await forEachActiveMember(groupId, (m) => reconcileMemberRecoveryState(groupId, m))
      await forEachActiveMember(groupId, (m) => resumePendingRecoveredMember(groupId, m))
      const latest = store.getGroup(groupId)
      if (!latest || latest.status !== 'active' || latest.coordinatorDetached) return
      if (dispatcher.canFlushCoordinator(latest)) await dispatcher.scheduleCoordinatorReport(latest.id, 0)
      else if (latest.coordinatorPendingSeq <= latest.coordinatorNotifiedSeq && !isIdleCatchupExhausted(latest) && !dispatcher.hasInflightDeliveriesForGroup(latest.id)) {
        await checkAndEmitQuiescenceStall(latest.id)
      }
    },
  }
}
