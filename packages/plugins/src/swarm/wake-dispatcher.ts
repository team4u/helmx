/**
 * builtin:swarm worker wakeup delivery & micro-batched coordinator report dispatcher.
 */
import { errorMessageOf } from '../shared-helpers.js'
import { claimDelivery, taskWait } from '../task-lifetime.js'
import { setImmediate as retryAfterIo } from 'node:timers/promises'
import type { ScanPosts } from './board-storage.js'
import { delegationOrigins, HelmxError, type HelmxPluginContext, type ResourceDelegation } from '@helmx/protocol'
import { groupChain, guardGroup, guardMember, memberChain } from './access.js'
import {
  BOARD_REPORT_RENDERER, BOARD_WAKEUP_RENDERER, MAX_STATE_SEQ_CONFLICT_RETRIES,
  findActiveMember, hasPendingDeliverableWakeup, isIdleCatchupExhausted, isLifecycleTeardownError, isMemberStandby,
  isPendingReportExhausted, isStateSeqConflictError, isStatusActiveRun, memberRuntimeKeyOf, withRetryAttemptSuffix,
  type CollabGroupRecord, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type InflightNudgeIntent, type InflightWakeupIntent, type SwarmCoordinator,
} from './contracts.js'
import {
  buildReceiptPostSnapshots, findIdleCatchupAnchorPost, formatCoordinatorReportEnvelope, formatWorkerWakeupEnvelope,
  shouldFlushCoordinatorReport, summarizeDelivery, truncateUtf8,
} from './board-router.js'
import { advanceWakeCursor, clearMemberTaskFields, clearWakeLatch, completeCoordinatorReport, isWakeCompletionLatchInFlight, noteWakeLatch } from './recovery.js'

export interface WakeDispatcherPorts {
  readonly ctx: HelmxPluginContext; readonly getCoordinator: () => SwarmCoordinator; readonly isAlive: () => boolean
  readonly getGroup: (groupId: string) => CollabGroupRecord | undefined; readonly scanPosts: ScanPosts
  readonly delegation: (groupId: string, seq: number) => ResourceDelegation
  readonly updateGroupMeta: SwarmCoordinator['groups']['updateGroupMeta']
  readonly updateMember: SwarmCoordinator['groups']['updateMember']
  readonly reportLockPath: (groupId: string) => string; readonly wakeupLockPath: (groupId: string, memberName: string) => string
  readonly resolveMemberLive: (member: GroupMemberState) => MemberLiveSnapshot
  readonly getBusyActiveMemberNames: (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey) => Set<string>
}

const recoveryAttemptFor = (recovery: { toSeq: number; nextAttempt: number; exhausted?: boolean } | undefined, toSeq: number): number =>
  recovery !== undefined && !recovery.exhausted && toSeq <= recovery.toSeq ? recovery.nextAttempt : 0

function boardReceipt(groupId: string, fromSeq: number, toSeq: number, selected: ReturnType<typeof summarizeDelivery>) {
  const { posts, truncatedPostsCount } = buildReceiptPostSnapshots(selected.posts, selected.count)
  return { groupId, fromSeq, toSeq, postCount: selected.count, posts, ...(truncatedPostsCount > 0 && { truncatedPostsCount }) }
}

export function createWakeDispatcher(ports: WakeDispatcherPorts) {
  const inflightWakeups = new Map<string, { promise: Promise<void>; requestRetry: (fromTurnSettled?: boolean) => void }>()
  const scheduledReports = new Map<string, { promise: Promise<void>; trigger: (delayMs: number, excludeMemberKey?: MemberRuntimeKey) => void; cancel: () => void }>()
  const lastCoordReportCompletionSeq = new Map<string, number>()

  const liveDeliveries = new Set<string>()
  const ownsDelivery = (intent: { requestId: string } | undefined): boolean =>
    intent !== undefined && liveDeliveries.has(intent.requestId)

  // Recovery may see a persisted intent before the host commits its submission.
  const claim = (requestId: string) => claimDelivery(liveDeliveries, requestId)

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

  // A blocker can overtake an unfinished worker's done post. Revisit only those gaps and new posts.
  function* pendingPosts(group: CollabGroupRecord, descending = false) {
    const partial = group.partialReport
    if (partial && !descending) yield* ports.scanPosts(group.id, { seqs: partial.deferredDone })
    yield* ports.scanPosts(group.id, { sinceSeq: partial?.throughSeq ?? group.coordinatorNotifiedSeq, beforeSeq: group.coordinatorPendingSeq + 1, descending })
    if (partial && descending) yield* ports.scanPosts(group.id, { seqs: partial.deferredDone, descending })
  }

  const canFlushPendingReport = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): boolean =>
    !isPendingReportExhausted(group) && shouldFlushCoordinatorReport({
      group, posts: pendingPosts(group, true),
      busyMemberNames: ports.getBusyActiveMemberNames(group, excludeMemberKey),
    })

  const canFlushCoordinator = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): boolean =>
    canFlushPendingReport(group, excludeMemberKey) || idleCatchupAnchor(group, excludeMemberKey) !== undefined

  // A coalesced delivery keeps the triggering post's origin and every contributor's restrictions.
  function batchDelegation(groupId: string, trigger: number, posts: readonly { seq: number }[]): ResourceDelegation {
    const primary = ports.delegation(groupId, trigger)
    const subjects = new Set(primary.subjects)
    let allowActions = primary.allowActions, query = primary.query
    const origins = [primary]
    for (const { seq } of posts) {
      if (seq === trigger) continue
      const limit = ports.delegation(groupId, seq)
      origins.push(limit)
      for (const subject of limit.subjects) subjects.add(subject)
      const allowed = limit.allowActions
      if (allowed) allowActions = allowActions?.filter(id => allowed.includes(id)) ?? allowed
      query ||= limit.query
    }
    if (query) throw new HelmxError('resource_forbidden', '只读委托不能投递协作消息', 403)
    return { ...primary, ...delegationOrigins(...origins), subjects: [...subjects], allowActions }
  }

  // The caller has persisted the intent and owns its live delivery through the final write.
  async function submitWorkerIntent(
    groupId: string, member: GroupMemberState, intent: InflightWakeupIntent | InflightNudgeIntent,
    input: { text: string; meta: Record<string, unknown>; expectedStateSeq?: number; conflicts: number; actionableSeq?: number; posts?: readonly { seq: number }[] },
  ): Promise<'cas_retry' | 'recovery_failed' | void> {
    const { requestId, baseCompletionSeq, attempt = 0 } = intent
    const { text, meta, expectedStateSeq, conflicts, actionableSeq } = input
    const { host } = ports.ctx
    const nudge = 'taskSeq' in intent
    const field = nudge ? 'inflightNudge' : 'inflightWakeup'
    try {
      const limit = batchDelegation(groupId, nudge ? intent.taskSeq : intent.toSeq, input.posts ?? [])
      await host.withDelegation(limit, () => {
        guardMember(host, groupId, member, 'run')
        host.assertResourceAccess(memberChain(groupId, member.name), 'read', member.conversationId)
        host.guardConversationAccess(member.conversationId, 'send')
        return host.submitInputGuarded(member.conversationId, text, { whenBusy: 'followUp', requestId, meta }, {
          expectedOwnership: 'helmx', ...(expectedStateSeq !== undefined && { expectedStateSeq }),
        })
      })
    } catch (err) {
      const teardown = isLifecycleTeardownError(err), conflict = isStateSeqConflictError(err)
      const exhausted = !teardown && !conflict && attempt > 0
      await ports.updateMember(groupId, member, (t, block) => {
        if (t[field]?.requestId !== requestId) return false
        delete t[field]
        clearWakeLatch(t, { lastWakeCompletionSeq: baseCompletionSeq, lastWakeRequestId: requestId })
        if (nudge && t.silentExitNudgeSeq === intent.taskSeq) delete t.silentExitNudgeSeq
        if (!exhausted) return
        const detail = truncateUtf8(host.redact(errorMessageOf(err)), 4096)
        if (nudge) {
          clearMemberTaskFields(t)
          block(`Member @${member.name} silent-exit nudge recovery retry failed for task #${intent.taskSeq}: ${detail}`, intent.taskSeq)
        } else {
          const { fromSeq, toSeq } = intent
          t.wakeupRecovery = { toSeq, nextAttempt: attempt, exhausted: true }
          block(`Member @${member.name} wakeup recovery retry (#${fromSeq}..#${toSeq}) failed: ${detail}`, toSeq)
        }
      }).catch(() => {})
      if (teardown) return
      if (conflict && ports.isAlive() && conflicts < MAX_STATE_SEQ_CONFLICT_RETRIES) return 'cas_retry'
      const label = nudge ? '哑巴退场续催' : '唤醒投递'
      ports.getCoordinator().reportError(`协作组 ${groupId} 成员 @${member.name} ${label}${conflict ? '状态水位冲突' : '失败'}`, err)
      if (exhausted) return 'recovery_failed'
      return
    }
    // A failed cursor commit after host acceptance must leave the request ID for recovery.
    await ports.updateMember(groupId, member, (t) => {
      if (t[field]?.requestId !== requestId) return false
      if (nudge) delete t.nudgeRecovery
      else advanceWakeCursor(t, intent.toSeq, actionableSeq)
      noteWakeLatch(t, intent)
      delete t[field]
    })
  }

  const executeSingleMemberWakeup = async (
    groupId: string, memberName: string, fromTurnSettled: boolean, casConflictCount = 0,
  ) => {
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
    const receipt = boardReceipt(groupId, fromSeq, toSeq, selected)
    const attempt = recoveryAttemptFor(member.wakeupRecovery, toSeq)
    const requestId = withRetryAttemptSuffix(`swarm-wakeup:${groupId}:${memberName}:${fromSeq}-${toSeq}`, attempt)
    const baseCompletionSeq = summary.completionSeq

    const intent = { requestId, fromSeq, toSeq, baseCompletionSeq, ...(attempt > 0 ? { attempt } : {}) }
    using delivery = claim(requestId)
    if (!delivery || !await ports.updateMember(groupId, member, (t) => { t.inflightWakeup = intent })) return
    return await submitWorkerIntent(groupId, member, intent, {
      text: envelope, posts: selected.posts, meta: { renderer: BOARD_WAKEUP_RENDERER, workerName: memberName, ...receipt },
      expectedStateSeq: summary.stateChangeSeq, conflicts: casConflictCount, actionableSeq: selected.actionableSeq,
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
    // Recovery must classify a persisted submission before a newer range can claim its cursor.
    if (!group || group.status !== 'active' || group.coordinatorDetached || group.inflightReport) return

    const hasPending = group.coordinatorPendingSeq > group.coordinatorNotifiedSeq
    const canFlushPending = hasPending && canFlushPendingReport(group, excludeMemberKey)
    const anchor = hasPending ? undefined : idleCatchupAnchor(group, excludeMemberKey)
    const isIdleCatchup = anchor !== undefined
    if (!canFlushPending && !isIdleCatchup) return

    const coordSummary = coord.readConversationOrUndefined(group.coordinatorConversationId)
    if (!coordSummary) { await ports.updateGroupMeta(groupId, (d) => { d.coordinatorDetached = true; d.updatedAt = Date.now() }); return }
    // Completion guards stall detection. Distinct report ranges can steer the same turn.
    if (coordSummary.status === 'blocked') return

    const toSeq = anchor ? group.headSeq : group.coordinatorPendingSeq
    const posts = anchor ? ports.scanPosts(groupId, { sinceSeq: anchor.seq - 1, beforeSeq: toSeq + 1 }) : pendingPosts(group)
    const busy = ports.getBusyActiveMemberNames(group, excludeMemberKey)
    const deferredDone: number[] = []
    let firstReady: number | undefined
    const selected = summarizeDelivery(posts, (p) => {
      if (p.from === 'coordinator') return false
      if (p.kind === 'done' && p.wake && p.resolvedTargets.includes('coordinator') && busy.has(p.from)) {
        deferredDone.push(p.seq)
        return false
      }
      firstReady ??= p.seq
      return true
    }, anchor?.seq, true)
    if (firstReady === undefined) {
      if (canFlushPending && !deferredDone.length) await ports.updateGroupMeta(groupId, (d) => {
        d.coordinatorNotifiedSeq = Math.max(d.coordinatorNotifiedSeq, toSeq)
        delete d.partialReport
        delete d.reportRecovery
      })
      return
    }
    // Partial batches can share an end cursor. The first delivered post identifies a distinct batch.
    const fromSeq = group.partialReport || deferredDone.length ? firstReady : anchor?.seq ?? group.coordinatorNotifiedSeq + 1
    const baseRequestId = anchor
      ? `swarm-report-idle:${groupId}:${group.headSeq}:${coordSummary.completionSeq}`
      : `swarm-report:${groupId}:${fromSeq}-${toSeq}`
    const attempt = recoveryAttemptFor(group.reportRecovery, toSeq), cfg = coord.getConfig()
    const requestId = withRetryAttemptSuffix(baseRequestId, attempt)
    const receipt = boardReceipt(groupId, fromSeq, toSeq, selected)
    const activeWorkingMembers: string[] = [], idleMembers: string[] = []
    for (const m of group.members) {
      if (m.lifecycle !== 'active') continue
      const live = ports.resolveMemberLive(m)
      if (isStatusActiveRun(live.liveState)) activeWorkingMembers.push(m.name)
      else if (live.liveState === 'idle' || live.liveState === 'done') idleMembers.push(isMemberStandby({ ...m, ...live }) ? `@${m.name} (standby)` : `@${m.name}`)
    }
    const envelope = formatCoordinatorReportEnvelope({ group, posts: selected.posts, postCount: selected.count, fromSeq, toSeq, preferredSeq: selected.preferredSeq, activeWorkingMembers, idleMembers, maxWorkersPerGroup: cfg.maxWorkersPerGroup })
    const baseCompletionSeq = coordSummary.completionSeq, hadActiveWorkers = activeWorkingMembers.length > 0

    const intent = { requestId, fromSeq, toSeq, baseCompletionSeq, hadActiveWorkers, ...(attempt > 0 ? { attempt } : {}),
      ...(deferredDone.length && { partialReport: { throughSeq: toSeq, deferredDone } }) }
    using delivery = claim(requestId)
    if (!delivery || !await ports.updateGroupMeta(groupId, (d) => {
      if (d.status !== 'active' || d.coordinatorDetached || d.inflightReport) return false
      d.inflightReport = intent
    })) return
    lastCoordReportCompletionSeq.set(groupId, baseCompletionSeq)

    try {
      const { host } = ports.ctx
      const limit = batchDelegation(groupId, anchor?.seq ?? firstReady, selected.posts)
      const check = host.withDelegation(limit, () => {
        const groupAccess = guardGroup(host, group, 'send', 'send')
        const recipient = () => host.assertResourceAccess(groupChain(group.id), 'read', group.coordinatorConversationId)
        recipient()
        return () => { groupAccess(); recipient() }
      })
      await host.withDelegation(limit, () => host.deliverAgentReport(group.coordinatorConversationId, envelope, {
        requestId, whenPendingAsk: 'reject',
        assertBeforeCommit() {
          check()
          const live = ports.getGroup(groupId)
          if (live?.status !== 'active' || live.coordinatorDetached || live.inflightReport?.requestId !== requestId) {
            throw new HelmxError('swarm_report_superseded', '协作组汇报已失效', 409)
          }
        },
        meta: {
          ...(group.source && { source: group.source }), renderer: BOARD_REPORT_RENDERER, ...receipt,
          ...(activeWorkingMembers.length > 0 && { activeWorkingMembers }),
          ...(isIdleCatchup && { idleCatchup: true }),
        },
      }))
    } catch (err) {
      const waiting = err instanceof HelmxError && err.code === 'ask_pending'
      const teardown = isLifecycleTeardownError(err) || (err instanceof HelmxError && err.code === 'swarm_report_superseded')
      if (lastCoordReportCompletionSeq.get(groupId) === baseCompletionSeq) lastCoordReportCompletionSeq.delete(groupId)
      await ports.updateGroupMeta(groupId, (d) => {
        if (d.inflightReport?.requestId !== requestId) return false
        delete d.inflightReport
        if (!teardown && !waiting && attempt > 0) d.reportRecovery = { toSeq, nextAttempt: attempt, exhausted: true }
      }).catch(() => {})
      if (waiting) {
        if (coord.readConversationOrUndefined(group.coordinatorConversationId)?.pendingAskCount === 0) void scheduleCoordinatorReport(groupId, 0)
        return
      }
      if (!teardown) coord.reportError(`协作组 ${groupId} 主控汇总投递失败`, err)
      return
    }
    await ports.updateGroupMeta(groupId, (d) => {
      if (d.inflightReport?.requestId !== requestId) return false
      completeCoordinatorReport(d, intent)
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
    deliverWorkerWakeup, scheduleCoordinatorReport, ownsDelivery, claim, submitWorkerIntent,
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
