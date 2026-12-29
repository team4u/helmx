import { workIdentity, workSettlement } from '../contracts.js'
/**
 * builtin:swarm worker wakeup delivery & micro-batched coordinator report dispatcher.
 */
import { errorMessageOf } from '../shared-helpers.js'
import { taskWait } from '../task-lifetime.js'
import { setImmediate as retryAfterIo } from 'node:timers/promises'
import type { ScanPosts } from './board-storage.js'
import type { HelmxPluginContext } from '@helmx/protocol'
import {
  BOARD_REPORT_RENDERER, BOARD_WAKEUP_RENDERER, MAX_STATE_SEQ_CONFLICT_RETRIES,
  findActiveMember, hasPendingDeliverableWakeup, isIdleCatchupExhausted, isLifecycleTeardownError, isMemberStandby,
  isPendingReportExhausted, isStateSeqConflictError, isStatusActiveRun, memberRuntimeKeyOf, withRetryAttemptSuffix,
  type CollabGroupRecord, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import {
  buildReceiptPostSnapshots, findIdleCatchupAnchorPost, formatCoordinatorReportEnvelope, formatWorkerWakeupEnvelope,
  shouldFlushCoordinatorReport, summarizeDelivery, truncateUtf8,
} from './board-router.js'
import { advanceWakeCursor, clearWakeLatch, completeCoordinatorReport, isWakeCompletionLatchInFlight, noteWakeLatch, submitWorkerInput } from './recovery.js'

export interface WakeDispatcherPorts {
  readonly ctx: HelmxPluginContext; readonly getCoordinator: () => SwarmCoordinator; readonly isAlive: () => boolean
  readonly getGroup: (groupId: string) => CollabGroupRecord | undefined; readonly scanPosts: ScanPosts
  readonly updateGroupMeta: SwarmCoordinator['groups']['updateGroupMeta']
  readonly updateMember: SwarmCoordinator['groups']['updateMember']
  readonly reportLockPath: (groupId: string) => string; readonly wakeupLockPath: (groupId: string, memberName: string) => string
  readonly resolveMemberLive: (member: GroupMemberState) => MemberLiveSnapshot
  readonly getBusyActiveMemberNames: (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey) => Set<string>
}

const recoveryAttemptFor = (recovery: { toSeq: number; nextAttempt: number; exhausted?: boolean } | undefined, toSeq: number): number =>
  recovery !== undefined && !recovery.exhausted && toSeq <= recovery.toSeq ? recovery.nextAttempt : 0

export function createWakeDispatcher(ports: WakeDispatcherPorts) {
  const inflightWakeups = new Map<string, { promise: Promise<void>; requestRetry: (fromTurnSettled?: boolean) => void }>()
  const scheduledReports = new Map<string, { promise: Promise<void>; trigger: (delayMs: number, excludeMemberKey?: MemberRuntimeKey) => void; cancel: () => void }>()
  const lastCoordReportCompletionSeq = new Map<string, number>()

  const liveDeliveries = new Set<string>()
  const ownsDelivery = (intent: { requestId: string } | undefined): boolean =>
    intent !== undefined && liveDeliveries.has(intent.requestId)

  // Recovery may see a persisted intent before the host commits its submission.
  async function withLiveDelivery<T>(requestId: string, deliver: () => Promise<T>): Promise<T | undefined> {
    if (liveDeliveries.has(requestId)) return undefined
    liveDeliveries.add(requestId)
    try {
      return await deliver()
    } finally {
      liveDeliveries.delete(requestId)
    }
  }

  const hasInflightWakeupsForGroup = (groupId: string): boolean => {
    const prefix = `${groupId}:`
    for (const key of inflightWakeups.keys()) if (key.startsWith(prefix)) return true
    return false
  }

  const idleCatchupAnchor = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey) => {
    if (group.lastReportHadActiveWorkers !== true || isIdleCatchupExhausted(group) ||
      ports.getBusyActiveMemberNames(group, excludeMemberKey).size > 0 || hasInflightWakeupsForGroup(group.id)) return undefined
    return findIdleCatchupAnchorPost(group, ports.scanPosts(group.id, { descending: true, beforeSeq: group.headSeq + 1 }), (name, seq) => {
      for (const post of ports.scanPosts(group.id, { from: name, sinceSeq: seq - 1, beforeSeq: group.headSeq + 1 })) if (post.kind !== 'comment') return true
      return false
    })
  }

  const canFlushPendingReport = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): boolean =>
    !isPendingReportExhausted(group) && shouldFlushCoordinatorReport({
      group, posts: ports.scanPosts(group.id, { sinceSeq: group.coordinatorNotifiedSeq, beforeSeq: group.coordinatorPendingSeq + 1, descending: true }),
      busyMemberNames: ports.getBusyActiveMemberNames(group, excludeMemberKey),
    })

  const canFlushCoordinator = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): boolean =>
    canFlushPendingReport(group, excludeMemberKey) || idleCatchupAnchor(group, excludeMemberKey) !== undefined

  const executeSingleMemberWakeup = async (
    groupId: string, memberName: string, fromTurnSettled: boolean, casConflictCount = 0,
  ): Promise<'cas_retry' | void> => {
    if (!ports.isAlive()) return
    const coord = ports.getCoordinator(), group = ports.getGroup(groupId)
    const member = findActiveMember(group, memberName)
    if (!group || !member || !hasPendingDeliverableWakeup(member)) return

    const summary = coord.readConversationOrUndefined(member.conversationId), memberKey = memberRuntimeKeyOf(member)
    if (!summary || isStatusActiveRun(summary.status) || (!fromTurnSettled && coord.settlingWorkers.has(memberKey))) return

    if (member.lastWakeCompletionSeq !== undefined && summary.completionSeq <= member.lastWakeCompletionSeq) {
      if (await isWakeCompletionLatchInFlight(ports.ctx.host, member, summary)) return
      if (!ports.isAlive()) return
      if (!await ports.updateMember(groupId, member, (target) => clearWakeLatch(target, member))) return
      if (!ports.isAlive()) return
    }

    const fromSeq = member.readCursorSeq + 1, toSeq = member.pendingWakeupSeq
    const selected = summarizeDelivery(
      ports.scanPosts(groupId, { sinceSeq: fromSeq - 1, beforeSeq: toSeq + 1, target: member.name }),
      (p) => p.from !== member.name, member.briefPostSeq,
    )
    if (selected.count === 0) {
      await ports.updateMember(groupId, member, (t) => advanceWakeCursor(t, toSeq))
      return
    }

    const envelope = formatWorkerWakeupEnvelope({ group, member, posts: selected.posts, postCount: selected.count, fromSeq, toSeq })
    const receipt = buildReceiptPostSnapshots(selected.posts, selected.count)
    const attempt = recoveryAttemptFor(member.wakeupRecovery, toSeq)
    const requestId = withRetryAttemptSuffix(`swarm-wakeup:${groupId}:${memberName}:${fromSeq}-${toSeq}`, attempt)
    const baseCompletionSeq = summary.completionSeq

    const intent = { requestId, fromSeq, toSeq, baseCompletionSeq, ...(attempt > 0 ? { attempt } : {}) }
    return withLiveDelivery(requestId, async (): Promise<'cas_retry' | void> => {
      if (!await ports.updateMember(groupId, member, (t) => { t.inflightWakeup = intent })) return

      try {
        await submitWorkerInput(ports.ctx.host, member.conversationId, envelope, requestId, summary.stateChangeSeq, {
          renderer: BOARD_WAKEUP_RENDERER, groupId, workerName: memberName, fromSeq, toSeq, postCount: selected.count, posts: receipt.posts,
          ...(receipt.truncatedPostsCount > 0 ? { truncatedPostsCount: receipt.truncatedPostsCount } : {}),
        })
      } catch (err) {
        const teardown = isLifecycleTeardownError(err), casConflict = isStateSeqConflictError(err)
        await ports.updateMember(groupId, member, (t, block) => {
          if (t.inflightWakeup?.requestId !== requestId) return false
          delete t.inflightWakeup
          clearWakeLatch(t, { lastWakeCompletionSeq: baseCompletionSeq, lastWakeRequestId: requestId })
          if (!teardown && !casConflict && attempt > 0) {
            t.wakeupRecovery = { toSeq, nextAttempt: attempt, exhausted: true }
            block(`Member @${memberName} wakeup recovery retry (#${fromSeq}..#${toSeq}) failed: ${truncateUtf8(ports.ctx.host.redact(errorMessageOf(err)), 4096)}`, toSeq)
          }
        }).catch(() => {})
        if (!teardown && casConflict) {
          if (ports.isAlive() && casConflictCount < MAX_STATE_SEQ_CONFLICT_RETRIES) return 'cas_retry'
          coord.reportError(`协作组 ${groupId} 成员 @${memberName} 唤醒投递状态水位冲突`, err)
          return
        }
        if (!teardown) coord.reportError(`协作组 ${groupId} 成员 @${memberName} 唤醒投递失败`, err)
        return
      }
      // A failed cursor commit after host acceptance must leave the request ID for recovery.
      await ports.updateMember(groupId, member, (t) => {
        if (t.inflightWakeup?.requestId !== requestId) return false
        advanceWakeCursor(t, toSeq, selected.actionableSeq)
        noteWakeLatch(t, intent)
        delete t.inflightWakeup
      })
    })
  }

  const deliverWorkerWakeup = (groupId: string, memberName: string, opts?: { fromTurnSettled?: boolean }): Promise<void> => {
    if (!ports.isAlive()) return Promise.resolve()
    const coord = ports.getCoordinator(), lockKey = `${groupId}:${memberName}`
    const existing = inflightWakeups.get(lockKey)
    if (existing) { existing.requestRetry(opts?.fromTurnSettled); return existing.promise }

    const coordinatorId = ports.getGroup(groupId)?.coordinatorConversationId
    const sync = () => {
      if (coordinatorId !== undefined && ports.isAlive()) coord.groups.syncCoordinatorProjection(coordinatorId)
    }
    let requestedFromSettled: boolean | undefined = opts?.fromTurnSettled ?? false
    const promise = coord.track(`board-wakeup:${lockKey}`, () =>
      ports.ctx.host.withFileLock(ports.wakeupLockPath(groupId, memberName), async () => {
        let conflicts = 0
        while (requestedFromSettled !== undefined && ports.isAlive()) {
          const fromSettled: boolean = requestedFromSettled
          requestedFromSettled = undefined
          if (await executeSingleMemberWakeup(groupId, memberName, fromSettled, conflicts) === 'cas_retry') {
            conflicts += 1
            await retryAfterIo()
            requestedFromSettled = requestedFromSettled || fromSettled
          } else conflicts = 0
        }
      }),
    ).catch((err) => {
      if (!isLifecycleTeardownError(err)) coord.reportError(`协作组 ${groupId} 唤醒任务异常`, err)
    }).finally(() => { inflightWakeups.delete(lockKey); sync() })
    const entryRef = { promise, requestRetry: (fromSettled = false) => { requestedFromSettled ||= fromSettled } }

    inflightWakeups.set(lockKey, entryRef)
    sync()
    return promise
  }

  const executeCoordinatorReportFlush = async (groupId: string, excludeMemberKey?: MemberRuntimeKey): Promise<void> => {
    if (!ports.isAlive()) return
    const coord = ports.getCoordinator(), group = ports.getGroup(groupId)
    if (!group || group.status !== 'active' || group.coordinatorDetached) return

    const route = group.workId && group.revision ? workSettlement(ports.ctx,group.coordinatorConversationId,group.workId,group.revision) : 'direct'
    if (route === 'retain') return
    const hasPending = group.coordinatorPendingSeq > group.coordinatorNotifiedSeq
    const canFlushPending = hasPending && canFlushPendingReport(group, excludeMemberKey)
    const anchor = hasPending ? undefined : idleCatchupAnchor(group, excludeMemberKey)
    const isIdleCatchup = anchor !== undefined
    if (!canFlushPending && !isIdleCatchup) return

    const coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    if (!coordSummary) { await ports.updateGroupMeta(groupId, (d) => { d.coordinatorDetached = true; d.updatedAt = Date.now() }); return }
    const prevCompletion = lastCoordReportCompletionSeq.get(groupId)
    if (isStatusActiveRun(coordSummary.status) || (prevCompletion !== undefined && coordSummary.completionSeq <= prevCompletion)) return

    const fromSeq = anchor?.seq ?? group.coordinatorNotifiedSeq + 1
    const toSeq = anchor ? group.headSeq : group.coordinatorPendingSeq
    const selected = summarizeDelivery(ports.scanPosts(groupId, { sinceSeq: fromSeq - 1, beforeSeq: toSeq + 1 }), (p) => p.from !== 'coordinator', anchor?.seq, true)
    if (selected.count === 0) {
      if (canFlushPending) await ports.updateGroupMeta(groupId, (d) => { d.coordinatorNotifiedSeq = Math.max(d.coordinatorNotifiedSeq, toSeq); delete d.reportRecovery })
      return
    }
    const baseRequestId = anchor
      ? `swarm-report-idle:${groupId}:${group.headSeq}:${coordSummary.completionSeq}`
      : `swarm-report:${groupId}:${fromSeq}-${toSeq}`
    const attempt = recoveryAttemptFor(group.reportRecovery, toSeq), cfg = coord.getConfig()
    const requestId = withRetryAttemptSuffix(baseRequestId, attempt)
    const receipt = buildReceiptPostSnapshots(selected.posts, selected.count)
    const activeWorkingMembers: string[] = [], idleMembers: string[] = []
    for (const m of group.members) {
      if (m.lifecycle !== 'active') continue
      const live = ports.resolveMemberLive(m)
      if (live.liveState === 'working' || live.liveState === 'blocked') activeWorkingMembers.push(m.name)
      else if (live.liveState === 'idle' || live.liveState === 'done') idleMembers.push(isMemberStandby({ ...m, ...live }) ? `@${m.name} (standby)` : `@${m.name}`)
    }
    const envelope = formatCoordinatorReportEnvelope({ group, posts: selected.posts, postCount: selected.count, fromSeq, toSeq, preferredSeq: selected.preferredSeq, activeWorkingMembers, idleMembers, maxWorkersPerGroup: cfg.maxWorkersPerGroup })
    const baseCompletionSeq = coordSummary.completionSeq, hadActiveWorkers = activeWorkingMembers.length > 0

    const intent = { requestId, fromSeq, toSeq, baseCompletionSeq, hadActiveWorkers, ...(attempt > 0 ? { attempt } : {}) }
    await withLiveDelivery(requestId, async () => {
      if (!await ports.updateGroupMeta(groupId, (d) => {
        if (d.status !== 'active' || d.coordinatorDetached) return false
        d.inflightReport = intent
      })) return
      lastCoordReportCompletionSeq.set(groupId, baseCompletionSeq)

      try {
        await ports.ctx.host.deliverAgentReport(group.coordinatorConversationId, envelope, {
          whenBusy: 'followUp', requestId, ...(route === 'internal' && {quiet:true}),
          meta: {
            ...workIdentity(group), renderer: BOARD_REPORT_RENDERER, groupId, fromSeq, toSeq, postCount: selected.count, posts: receipt.posts,
            ...(receipt.truncatedPostsCount > 0 ? { truncatedPostsCount: receipt.truncatedPostsCount } : {}),
            ...(activeWorkingMembers.length > 0 ? { activeWorkingMembers: activeWorkingMembers } : {}),
            ...(isIdleCatchup ? { idleCatchup: true } : {}),
          },
        })
      } catch (err) {
        const teardown = isLifecycleTeardownError(err)
        if (lastCoordReportCompletionSeq.get(groupId) === baseCompletionSeq) lastCoordReportCompletionSeq.delete(groupId)
        await ports.updateGroupMeta(groupId, (d) => {
          if (d.inflightReport?.requestId !== requestId) return false
          delete d.inflightReport
          if (!teardown && attempt > 0) d.reportRecovery = { toSeq, nextAttempt: attempt, exhausted: true }
        }).catch(() => {})
        if (!teardown) coord.reportError(`协作组 ${groupId} 主控汇总投递失败`, err)
        return
      }
      await ports.updateGroupMeta(groupId, (d) => {
        if (d.inflightReport?.requestId !== requestId) return false
        completeCoordinatorReport(d, intent)
      })
    })
  }

  const scheduleCoordinatorReport = (groupId: string, delayMs: number, excludeMemberKey?: MemberRuntimeKey): Promise<void> => {
    if (!ports.isAlive()) return Promise.resolve()
    const coord = ports.getCoordinator(), existing = scheduledReports.get(groupId)
    if (existing) { existing.trigger(delayMs, excludeMemberKey); return existing.promise }

    type ReportSchedule = { delayMs: number; excludeMemberKey?: MemberRuntimeKey }
    let current: ReportSchedule = { delayMs, excludeMemberKey }
    let pending: ReportSchedule | undefined
    const takePending = () => {
      const next = pending
      pending = undefined
      return next
    }
    let wake: (() => void) | undefined
    let cancelled = false
    const stopped = () => cancelled || !ports.isAlive()
    const expedite = () => {
      current.delayMs = 0
      wake?.()
    }

    const promise = coord.track(`board-report:${groupId}`, () =>
      ports.ctx.host.withFileLock(ports.reportLockPath(groupId), async () => {
        while (!stopped()) {
          if (current.delayMs > 0) {
            const delay = taskWait(undefined, { timeoutMs: current.delayMs, onTimeout: () => delay.resolve() })
            wake = delay.resolve
            await delay.promise
            wake = undefined
          }
          if (stopped()) return
          current.delayMs = 0
          pending = undefined
          await executeCoordinatorReportFlush(groupId, current.excludeMemberKey)
          const next = takePending()
          const group = ports.getGroup(groupId)
          if (stopped() || !next || !group || !canFlushCoordinator(group, next.excludeMemberKey)) return
          current = next
        }
      }),
    ).catch((err) => {
      if (!isLifecycleTeardownError(err)) coord.reportError(`协作组 ${groupId} 汇总任务异常`, err)
    }).finally(() => { scheduledReports.delete(groupId) })

    scheduledReports.set(groupId, {
      promise,
      trigger(delayMs, excludeMemberKey) {
        if (cancelled) return
        if (current.delayMs > 0) {
          current.excludeMemberKey = excludeMemberKey ?? current.excludeMemberKey
          if (delayMs <= 0) expedite()
        } else {
          pending = { delayMs: Math.min(delayMs, pending?.delayMs ?? delayMs), excludeMemberKey: excludeMemberKey ?? pending?.excludeMemberKey }
        }
      },
      cancel() { cancelled = true; expedite() },
    })
    return promise
  }

  return {
    deliverWorkerWakeup, scheduleCoordinatorReport, ownsDelivery, withLiveDelivery,
    flushCoordinatorReport: (groupId: string, excludeMemberKey?: MemberRuntimeKey) => scheduleCoordinatorReport(groupId, 0, excludeMemberKey),
    canFlushPendingReport, canFlushCoordinator,
    hasInflightWakeup: (groupId: string, memberName: string) => inflightWakeups.has(`${groupId}:${memberName}`),
    awaitInflightWakeup: (groupId: string, memberName: string): Promise<void> => inflightWakeups.get(`${groupId}:${memberName}`)?.promise ?? Promise.resolve(),
    hasInflightDeliveriesForGroup: (groupId: string) => scheduledReports.has(groupId) || hasInflightWakeupsForGroup(groupId),
    liveTaskLabels: () => [...[...scheduledReports.keys()].map((id) => `board-report-schedule:${id}`), ...[...inflightWakeups.keys()].map((key) => `board-wakeup:${key}`)],
    getLastCoordReportCompletionSeq: (groupId: string) => lastCoordReportCompletionSeq.get(groupId),
    noteCoordReportInflight: (groupId: string, seq: number) => void lastCoordReportCompletionSeq.set(groupId, seq),
    forgetCoordReportCompletion: (groupId: string) => void lastCoordReportCompletionSeq.delete(groupId),
    async drain() {
      const reports = [...scheduledReports.values()]
      for (const e of reports) e.cancel()
      await Promise.allSettled([...reports.map((e) => e.promise), ...[...inflightWakeups.values()].map((e) => e.promise)])
      scheduledReports.clear(); inflightWakeups.clear(); lastCoordReportCompletionSeq.clear()
    },
  }
}
