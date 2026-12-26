/** Swarm runtime. Publish active state and release stale holds only after SQLite commits. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { redactJsonValue, type HelmxPluginContext } from '@helmx/protocol'
import { resolveWorkBinding, workIdentity } from '../contracts.js'
import { createKeyedQueue, errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, COORDINATOR_BATCH_WINDOW_MS, COORDINATOR_ESCALATION_KINDS,
  assertBoardPost, assertCollabGroupRecord, assertGroupId, groupClosedError, groupNotFoundError,
  findActiveMember, hasPendingDeliverableWakeup, isLifecycleTeardownError, isStateSeqConflictError, isStatusActiveRun,
  memberRuntimeKeyOf, normalizeThinkingLevel, swarmError,
  type AppendPostDraft, type BoardPost, type BoardViewDoc, type CollabGroupRecord,
  type CollabGroupRuntime, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import { findMemberBrief, synthesizeBoardView } from './board-router.js'
import { hasUnresolvedTask, reconcileOrphanConversations, reconcileOrphanWorktreeHolds } from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import { createBoardProjections } from './projections.js'
import { createMemberHealing } from './member-healing.js'
import { openSwarmStore } from './group-disk.js'
import type { ScanPosts } from './board-storage.js'
import { assertBoardBodySize, createSwarmAdmission, postAdmissionBytes } from './admission.js'

const generateGroupId = (): string => `grp_${Date.now().toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`

function resolveMemberLiveSnapshot(coord: SwarmCoordinator, member: GroupMemberState): MemberLiveSnapshot {
  const summary = coord.readConversationOrUndefined(member.conversationId)
  if (!summary) return { liveState: 'missing' }
  return {
    liveState: summary.status, turnCount: summary.completionSeq, model: summary.model,
    thinkingLevel: normalizeThinkingLevel(summary.thinkingLevel), doing: summary.doing ?? null,
    runDurationMs: summary.runDurationMs, runStartedAt: summary.runStartedAt, pendingAskSince: summary.pendingAskSince,
  }
}

function collectBusyActiveMemberNames(group: CollabGroupRecord, coord: SwarmCoordinator, excludeMemberKey?: MemberRuntimeKey): Set<string> {
  const busy = new Set<string>()
  for (const m of group.members) {
    const key = memberRuntimeKeyOf(m)
    if (m.lifecycle !== 'active' || key === excludeMemberKey) continue
    if (coord.settlingWorkers.has(key)) { busy.add(m.name); continue }
    const s = coord.readConversationOrUndefined(m.conversationId)
    if (s && (isStatusActiveRun(s.status) || hasPendingDeliverableWakeup(m))) busy.add(m.name)
  }
  return busy
}

function* wakeTargets(group: CollabGroupRecord, post: BoardPost): Iterable<GroupMemberState> {
  if (!post.wake) return
  for (const target of post.resolvedTargets) {
    if (target === 'coordinator') continue
    const member = findActiveMember(group, target)
    if (member) yield member
  }
}

const notifiesCoordinator = (post: BoardPost): boolean =>
  post.from !== 'coordinator' && ((post.wake && post.resolvedTargets.includes('coordinator')) || COORDINATOR_ESCALATION_KINDS.has(post.kind))

function replayDeliveryEffects(group: CollabGroupRecord, post: BoardPost): { membersToWake: string[]; shouldNotifyCoordinator: boolean } {
  return {
    membersToWake: Array.from(wakeTargets(group, post)).filter(hasPendingDeliverableWakeup).map((m) => m.name),
    shouldNotifyCoordinator: group.status === 'active' && notifiesCoordinator(post) && group.coordinatorPendingSeq > group.coordinatorNotifiedSeq,
  }
}

function createManagedWorkerRegistry(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator, isStopping: () => boolean) {
  const releases = new Map<number, () => void>()
  const ensureWorkerManaged = (id: number): void => {
    if (isStopping() || !getCoordinator().isActive() || releases.has(id) || !getCoordinator().readConversationOrUndefined(id)) return
    releases.set(id, ctx.host.manageConversation(id))
  }
  const releaseManagedWorker = (id: number): void => {
    const release = releases.get(id)
    if (!release) return
    releases.delete(id)
    try { release() } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`释放受管 Worker 会话 #${id} 保护失败`, err)
    }
  }
  const acquireRecordWorkerHolds = (record: CollabGroupRecord): number[] => {
    if (isStopping() || !getCoordinator().isActive() || record.status !== 'active') return []
    const acquired: number[] = []
    try {
      for (const m of record.members) {
        if (m.lifecycle !== 'active' || releases.has(m.conversationId)) continue
        ensureWorkerManaged(m.conversationId)
        if (releases.has(m.conversationId)) acquired.push(m.conversationId)
      }
    } catch (err) {
      for (const id of acquired) releaseManagedWorker(id)
      throw err
    }
    return acquired
  }
  const releaseStaleRecordWorkerHolds = (record: CollabGroupRecord, onClosedGroup: (groupId: string) => void): void => {
    if (!getCoordinator().isActive()) return
    if (record.status !== 'active') { onClosedGroup(record.id); for (const m of record.members) releaseManagedWorker(m.conversationId); return }
    for (const m of record.members) if (m.lifecycle !== 'active') releaseManagedWorker(m.conversationId)
  }
  return {
    ensureWorkerManaged, releaseManagedWorker, acquireRecordWorkerHolds, releaseStaleRecordWorkerHolds,
    releaseAll: () => { for (const id of [...releases.keys()]) releaseManagedWorker(id) },
  }
}

interface AppendPostTransition {
  post: BoardPost; nextGroup: CollabGroupRecord; membersToWake: string[]; shouldNotifyCoordinator: boolean
  breakerTrip?: { seq: number; from: string; to: string[]; maxPeerHops: number }
}

function createBoardPost(
  current: CollabGroupRecord, draft: AppendPostDraft, redact: <T>(value: T) => T,
): BoardPost {
  const { from, wake, kind, body, idempotencyKey, worktreeSnapshot } = draft
  return assertBoardPost(redact<BoardPost>({
    seq: current.headSeq + 1, groupId: current.id, from, to: [...draft.to], resolvedTargets: [...draft.resolvedTargets],
    wake, kind, refs: [...draft.refs], body, createdAt: Date.now(),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}), ...(worktreeSnapshot !== undefined ? { worktreeSnapshot } : {}),
  }))
}

function buildAppendPostTransition(
  current: CollabGroupRecord, draft: AppendPostDraft, maxPeerHops: number, redactObject: <T>(value: T) => T,
): AppendPostTransition {
  const next = structuredClone(current)
  const post = createBoardPost(current, draft, redactObject)

  const sender = findActiveMember(next, post.from)
  if (sender) {
    sender.lastPostSeq = post.seq
    sender.lastOutboundEdge = { seq: post.seq, to: [...post.to], kind: post.kind }
    if (sender.readCursorSeq === current.headSeq) sender.readCursorSeq = post.seq
  }

  const targets = Array.from(wakeTargets(next, post))
  const countsAsPeerHop = post.from !== 'coordinator' && post.from !== 'system' && post.kind !== 'blocker' && targets.length > 0

  let breakerTrip: AppendPostTransition['breakerTrip']
  if (post.from === 'coordinator' || (post.from === 'system' && COORDINATOR_ESCALATION_KINDS.has(post.kind))) {
    delete next.peerHopsSinceCoordinator
  } else if (countsAsPeerHop) {
    const nextHops = (next.peerHopsSinceCoordinator ?? 0) + 1
    if (nextHops > maxPeerHops) { breakerTrip = { seq: post.seq, from: post.from, to: [...post.to], maxPeerHops }; delete next.peerHopsSinceCoordinator }
    else next.peerHopsSinceCoordinator = nextHops
  }

  const membersToWake: string[] = []
  if (!breakerTrip) {
    for (const member of targets) {
      member.pendingWakeupSeq = post.seq
      if (ACTIONABLE_WAKE_KINDS.has(post.kind)) member.lastWakeTaskSeq = post.seq
      membersToWake.push(member.name)
    }
  }

  const shouldNotifyCoordinator = notifiesCoordinator(post)
  if (shouldNotifyCoordinator) next.coordinatorPendingSeq = post.seq
  if (draft.lastStallWatermarkAfterPost !== undefined) next.lastStallWatermark = draft.lastStallWatermarkAfterPost
  next.headSeq = post.seq
  next.updatedAt = post.createdAt
  return { post, nextGroup: next, membersToWake, shouldNotifyCoordinator, breakerTrip }
}

export function createCollabGroupRuntime(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator, isDispatching: (id: string, name: string) => boolean): CollabGroupRuntime {
  const groupsById = new Map<string, CollabGroupRecord>()
  let storage: ReturnType<typeof openSwarmStore> | undefined
  const store = () => {
    if (stopping && !storage) throw swarmError('swarm_stopping', 'Swarm 已停止', 409)
    return storage ??= openSwarmStore(ctx.dataDir)
  }
  const groupCatalog = () => store().catalog
  const getGroup = (id: string) => groupsById.get(id) ?? groupCatalog().getClosed(id)
  const findMember = (group: CollabGroupRecord, target: string | number) =>
    group.members.find((m) => (typeof target === 'string' ? m.name : m.conversationId) === target) ?? groupCatalog().findMember(group, target)
  const scanPosts: ScanPosts = (id, scan) => store().board.scan(id, getGroup(id)?.headSeq ?? 0, scan)
  const countPausedWakeups: CollabGroupRuntime['countPausedWakeups'] = (group, member) => {
    if (member.lifecycle !== 'active' || member.pendingWakeupSeq > member.readCursorSeq || group.headSeq <= member.readCursorSeq) return 0
    return store().board.countWakeups(group.id, member.name, member.readCursorSeq, group.headSeq)
  }
  const findPostByKey = (id: string, key: string) => store().board.findByKey(id, ctx.host.redact(key))
  const admitPost = createSwarmAdmission({ count: 128, bytes: 8 * 1024 * 1024, groupCount: 24, groupBytes: 1024 * 1024 })
  const admitControlWrite = createSwarmAdmission({ count: 256, bytes: 1024 * 1024, groupCount: 48, groupBytes: 128 * 1024 })
  const admitGroupWrite = createSwarmAdmission({ count: 256, bytes: 8 * 1024 * 1024, groupCount: 48, groupBytes: 1024 * 1024 })
  const groupQueue = createKeyedQueue<string>()
  const admitCreate = createSwarmAdmission({ count: 128, bytes: 2 * 1024 * 1024, groupCount: 24, groupBytes: 256 * 1024 })
  const coordCreateQueue = createKeyedQueue<number>()
  let stopping = false
  let hydratedFromDisk = false

  const isAlive = (): boolean => { const c = getCoordinator(); return !stopping && c.isActive() && !c.isShutdown() && !ctx.host.isClosing }
  const logDiagnostic = (msg: string): void => console.error(`[swarm] ${ctx.host.redact(msg)}`)
  const lockKey = (id: string, task: string) => join(ctx.dataDir, 'locks', id, task)
  const redactObject = <T>(value: T): T => redactJsonValue(value, (text) => ctx.host.redact(text)) as T

  const workerHolds = createManagedWorkerRegistry(ctx, getCoordinator, () => stopping)
  const runGroupLocked = <T>(groupId: string, fn: () => Promise<T>, bytes?: number): Promise<T> =>
    (bytes === undefined ? admitControlWrite : admitGroupWrite)(groupId, bytes ?? 1024, () => groupQueue.enqueue(groupId, async () => {
      if (stopping) throw swarmError('swarm_stopping', 'Swarm 正在停止', 409)
      return ctx.host.withFileLock(lockKey(groupId, 'write'), fn)
    }))

  const resolveMemberLive = (member: GroupMemberState): MemberLiveSnapshot => resolveMemberLiveSnapshot(getCoordinator(), member)
  const getBusyActiveMemberNames = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): Set<string> =>
    collectBusyActiveMemberNames(group, getCoordinator(), excludeMemberKey)

  const persistLocked = (record: CollabGroupRecord, posts?: readonly BoardPost[]): CollabGroupRecord => {
    const clean = assertCollabGroupRecord(redactObject(record))
    const acquired = workerHolds.acquireRecordWorkerHolds(clean)
    let saved: CollabGroupRecord
    try { saved = store().commit(clean, posts) }
    catch (error) {
      for (const id of acquired) workerHolds.releaseManagedWorker(id)
      throw error
    }
    if (saved.status === 'active') groupsById.set(saved.id, saved)
    else groupsById.delete(saved.id)
    try { workerHolds.releaseStaleRecordWorkerHolds(clean, (id) => dispatcher.forgetCoordReportCompletion(id)) } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`协作组 '${saved.id}'（headSeq=${saved.headSeq}）提交后释放会话保护失败`, err)
    }
    return saved
  }

  const syncCoordinatorProjectionSafely = (coordinatorConversationId: number, options?: { syncIndex?: boolean }): void => {
    try {
      if (options?.syncIndex) projections.syncIndex()
      projections.syncCoordinatorProjection(coordinatorConversationId)
    } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`同步协作组投影失败（主控会话 #${coordinatorConversationId}）`, err)
    }
  }

  const withGroup = <T>(id: string, fn: (group: CollabGroupRecord) => Promise<T>, bytes?: number): Promise<T> =>
    runGroupLocked(id, async () => {
      const group = getGroup(id)
      if (!group) throw groupNotFoundError(id)
      return fn(group)
    }, bytes)

  const updateGroupMeta: CollabGroupRuntime['updateGroupMeta'] = async (id, update) => {
    let notify = false
    const saved = await withGroup(assertGroupId(id), async (current) => {
      let draft = structuredClone(current)
      const blockers: AppendPostDraft[] = []
      if (await update(draft, (body, refSeq, options) => {
        blockers.push({ from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], kind: 'blocker',
          wake: true, body, refs: refSeq === undefined ? [] : [refSeq] })
        if (!options?.deferDelivery) notify = true
      }) === false) return
      // Recovery must never see a cleared task without the alert explaining its failure.
      const posts = blockers.map(blocker => {
        if (draft.status !== 'active') throw groupClosedError(id, '已结单，无法追加告警')
        const transition = buildAppendPostTransition(draft, blocker, getCoordinator().getConfig().maxPeerHopsWithoutCoordinator, redactObject)
        draft = transition.nextGroup
        return transition.post
      })
      return persistLocked(draft, posts)
    })
    if (saved) {
      syncCoordinatorProjectionSafely(saved.coordinatorConversationId, { syncIndex: true })
      if (notify && dispatcher.canFlushPendingReport(saved)) void dispatcher.scheduleCoordinatorReport(id, COORDINATOR_BATCH_WINDOW_MS)
    }
    return saved !== undefined
  }

  const updateMember: CollabGroupRuntime['updateMember'] = (groupId, member, update) => updateGroupMeta(groupId, (group, block) => {
    if (group.status !== 'active') return false
    const target = group.members.find((m) => m.name === member.name && m.conversationId === member.conversationId && m.lifecycle === 'active')
    return target ? update(target, block) : false
  })

  const acknowledgeArchivedWorkerErrors = async (groupId: string): Promise<void> => {
    if (getGroup(groupId)?.pendingWorkerErrorAcks === undefined) return
    await runGroupLocked(groupId, async () => {
      const current = getGroup(groupId)
      const pending = current?.pendingWorkerErrorAcks
      if (!current || pending === undefined) return
      const coord = getCoordinator()
      const ids = pending === 'all' ? groupCatalog().archivedConversationIds(current) : pending
      for (const id of ids) {
        const archived = groupCatalog().findMember(current, id)
        if (archived?.archivedFailureTaskId === undefined) continue
        const summary = coord.readConversationOrUndefined(id)
        if (summary?.status !== 'error' || summary.failureTaskId !== archived.archivedFailureTaskId ||
          summary.parentConversationId !== current.coordinatorConversationId || summary.ownedBy !== 'helmx') continue
        try {
          await ctx.host.updateConversationGuarded(id, { clearError: true }, { expectedOwnership: 'helmx', expectedStateSeq: summary.stateChangeSeq })
        } catch (err) {
          // A concurrent mutation may have introduced a different failure or handed the session to a human.
          if (!isConversationNotFoundError(err) && !isStateSeqConflictError(err)) throw err
        }
      }
      const next = { ...current }
      delete next.pendingWorkerErrorAcks
      persistLocked(next)
    })
  }

  const appendPost = async (groupId: string, draft: AppendPostDraft): Promise<BoardPost> => {
    const validId = assertGroupId(groupId)
    const bytes = postAdmissionBytes(draft) + (draft.worktreeSnapshot ? Buffer.byteLength(JSON.stringify(draft.worktreeSnapshot)) : 0)
    const { post, membersToWake, shouldNotifyCoordinator, coordinatorConversationId } = await withGroup(validId, async (current) => {
      const coordinatorConversationId = current.coordinatorConversationId
      if (draft.idempotencyKey !== undefined) {
        const replayed = findPostByKey(validId, draft.idempotencyKey)
        if (replayed) return { post: replayed, coordinatorConversationId, ...replayDeliveryEffects(current, replayed) }
      }
      if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法追加黑板消息')

      // Worktree sampling happens outside the group queue. Its sender or a recipient may have retired.
      if (draft.from !== 'coordinator' && draft.from !== 'system' && !findActiveMember(current, draft.from)) {
        throw swarmError('conversation_scope_violation', `发帖成员 @${draft.from} 已不在活跃协作组中`, 403, { groupId: validId })
      }
      for (const target of draft.resolvedTargets) {
        if (target !== 'coordinator' && !findActiveMember(current, target)) {
          throw swarmError('swarm_unknown_target', `未知或已归档的协同目标 '${target}'`, 404, { groupId: validId, target })
        }
      }
      const maxHops = getCoordinator().getConfig().maxPeerHopsWithoutCoordinator
      const transition = buildAppendPostTransition(current, draft, maxHops, redactObject)
      const trip = transition.breakerTrip
      if (trip) {
        const blocker = buildAppendPostTransition(transition.nextGroup, {
          from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker', refs: [trip.seq],
          body: `Peer handoff circuit breaker tripped after ${trip.maxPeerHops} consecutive peer-to-peer wakeups without coordinator intervention (latest #${trip.seq} from @${trip.from} -> ${trip.to.join(', ')}). Automated peer wakeups paused for coordinator decision.`,
        }, maxHops, redactObject)
        persistLocked(blocker.nextGroup, [transition.post, blocker.post])
      } else persistLocked(transition.nextGroup, [transition.post])
      return { ...transition, coordinatorConversationId, shouldNotifyCoordinator: trip !== undefined || transition.shouldNotifyCoordinator }
    }, bytes)

    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })
    if (!draft.deferDelivery) {
      for (const memberName of membersToWake) void dispatcher.deliverWorkerWakeup(validId, memberName)
      const latest = shouldNotifyCoordinator ? groupsById.get(validId) : undefined
      if (latest && dispatcher.canFlushPendingReport(latest)) void dispatcher.scheduleCoordinatorReport(validId, COORDINATOR_BATCH_WINDOW_MS)
    }
    return post
  }

  const healing = createMemberHealing({
    ctx, getCoordinator, isAlive, logDiagnostic,
    getGroup, scanPosts, countPausedWakeups, updateGroupMeta, updateMember, appendPost,
    releaseManagedWorker: workerHolds.releaseManagedWorker,
    reportLockPath: (id) => lockKey(id, 'report'),
    wakeupLockPath: (id, name) => lockKey(id, `wakeup-${name}`),
    resolveMemberLive, getBusyActiveMemberNames,
  })

  const { dispatcher } = healing
  const projections = createBoardProjections({
    getCoordinator, isStopping: () => stopping,
    getActiveGroups: () => groupsById.values(),
    getRecentClosedGroups: (limit) => groupCatalog().recentClosedProjections(limit),
    getPosts: (id) => { const g = groupsById.get(id); return g && projectPosts(g, 'projection') },
    getArchivedMembers: (g) => groupCatalog().page(g), resolveMemberLive,
  })

  const findActiveGroupByCoordinator = (id: number): CollabGroupRecord | undefined => {
    for (const g of groupsById.values()) if (g.status === 'active' && g.coordinatorConversationId === id) return g
    return undefined
  }

  const findGroupByParticipant = (id: number) => {
    for (const g of groupsById.values()) {
      if (g.status !== 'active') continue
      if (g.coordinatorConversationId === id) return { group: g, role: 'coordinator' as const }
      const member = g.members.find((m) => m.conversationId === id && m.lifecycle === 'active')
      if (member) return { group: g, role: 'worker' as const, member }
    }
    return undefined
  }

  const findWorkerMember = (id: number): { group: CollabGroupRecord; member: GroupMemberState } | undefined => {
    const active = findGroupByParticipant(id)
    if (active?.role === 'worker') return { group: active.group, member: active.member }
    for (const groupId of groupCatalog().idsFor(id)) {
      const group = getGroup(groupId)
      const member = group && findMember(group, id)
      if (group && member) return { group, member }
    }
    return undefined
  }

  const findLatestGroupForConversation = (id: number): CollabGroupRecord | undefined => {
    const live = findGroupByParticipant(id)
    if (live) return live.group
    for (const groupId of groupCatalog().idsFor(id)) return getGroup(groupId)
    return undefined
  }

  const projectPosts = (group: CollabGroupRecord, mode: 'status' | 'projection'): BoardPost[] => {
    if (group.headSeq === 0) return []
    const posts = new Map<number, BoardPost>()
    const keep = (post: BoardPost | undefined) => { if (post) posts.set(post.seq, post) }
    const first = (query: Parameters<ScanPosts>[1]) => {
      for (const post of scanPosts(group.id, { ...query, descending: true })) return post
      return undefined
    }
    keep(first({})); keep(first({ kind: 'done' }))
    if (mode === 'projection') for (const m of group.members) {
      const authored = first({ from: m.name })
      keep(authored)
      if (!authored) keep(first({ target: m.name }))
      if (m.worktreeId && !authored?.worktreeSnapshot) keep(store().board.latestSnapshot(group.id, m.name))
    }
    return [...posts.values()].sort((a, b) => a.seq - b.seq)
  }

  const flushCoordinatorOrCheckStall = async (group: CollabGroupRecord): Promise<void> => {
    if (!group.coordinatorDetached && dispatcher.canFlushCoordinator(group)) await dispatcher.flushCoordinatorReport(group.id)
    else await healing.checkAndEmitQuiescenceStall(group.id)
  }

  const resetRuntimeMaps = (): void => {
    hydratedFromDisk = false; workerHolds.releaseAll(); groupQueue.clear(); coordCreateQueue.clear()
    groupsById.clear(); projections.reset()
    storage?.close(); storage = undefined
  }

  const isGroupOrphaned = (group: CollabGroupRecord): boolean => {
    const coord = getCoordinator()
    if (coord.readConversationOrUndefined(group.coordinatorConversationId) || group.members.some((m) => coord.readConversationOrUndefined(m.conversationId))) return false
    for (const id of groupCatalog().archivedConversationIds(group)) if (coord.readConversationOrUndefined(id)) return false
    return true
  }

  const purgeOrphanGroupIfEligible = async (groupId: string): Promise<boolean> => {
    if (stopping) return false
    let purgedCoordinatorId: number | undefined
    const purged = await runGroupLocked(groupId, async () => {
      if (stopping) return false
      const current = getGroup(groupId)
      if (!current || !isGroupOrphaned(current) || current.members.some((m) => dispatcher.hasInflightWakeup(groupId, m.name))) return false
      store().remove(groupId)
      groupsById.delete(groupId)
      dispatcher.forgetCoordReportCompletion(groupId)
      if (current.status === 'active') {
        for (const m of current.members) {
          workerHolds.releaseManagedWorker(m.conversationId)
          if (m.worktreeId === undefined) continue
          try { await releaseWorktreeHold(ctx, current.id, m.name, m.worktreeId) } catch (err) {
            if (!isIgnorableWorktreeError(err)) logDiagnostic(`回收孤儿协作组 '${current.id}' 时释放成员 @${m.name} worktree 持有锁失败：${errorMessageOf(err)}`)
          }
        }
      }
      if (current.retainedWorktrees?.length) {
        const hints = current.retainedWorktrees.map((w) => `@${w.memberName}:${w.branch}(${w.path})`).join(', ')
        logDiagnostic(`清理全员已删孤儿协作组 '${current.id}'（含未合并保留 worktree 线索：${hints}）`)
      }
      purgedCoordinatorId = current.coordinatorConversationId
      return true
    })
    if (purged && purgedCoordinatorId !== undefined) { projections.syncIndex(); projections.forgetCoordinator(purgedCoordinatorId) }
    return purged
  }

  const hydrateFromDisk = async (): Promise<void> => {
    stopping = false; resetRuntimeMaps(); dispatcher.resetWatermarks()
    try {
      for (const group of groupCatalog().activeGroups()) groupsById.set(group.id, group)
      for (const group of groupsById.values()) {
        if (!group.coordinatorDetached && !getCoordinator().readConversationOrUndefined(group.coordinatorConversationId)) {
          persistLocked({ ...group, coordinatorDetached: true, updatedAt: Date.now() })
        }
      }
      hydratedFromDisk = true
    } catch (error) {
      stopping = true; resetRuntimeMaps()
      throw error
    }
  }

  const forEachLiveGroup = async (run: (group: CollabGroupRecord) => Promise<void>): Promise<void> => {
    for (const id of [...groupsById.keys()]) {
      if (!isAlive()) return
      const current = groupsById.get(id)
      if (current) await run(current)
    }
  }

  return {
    hydrateFromDisk,

    collectRecoveryNodeIds(): Set<string> {
      const coord = getCoordinator(), nodeIds = new Set<string>()
      const addRemote = (nodeId: string | undefined): void => { if (typeof nodeId === 'string' && nodeId !== '' && nodeId !== 'local') nodeIds.add(nodeId) }
      for (const g of groupsById.values()) {
        if (g.status !== 'active') continue
        for (const m of g.members) {
          if (m.lifecycle !== 'active') continue
          if (hasPendingDeliverableWakeup(m) || m.inflightWakeup !== undefined || m.inflightNudge !== undefined || m.lastWakeCompletionSeq !== undefined || hasUnresolvedTask(m)) {
            addRemote(coord.readConversationOrUndefined(m.conversationId)?.nodeId ?? m.nodeId)
          }
        }
        if (!g.coordinatorDetached && (g.inflightReport !== undefined || g.coordinatorPendingSeq > g.coordinatorNotifiedSeq)) {
          addRemote(coord.readConversationOrUndefined(g.coordinatorConversationId)?.nodeId)
        }
      }
      return nodeIds
    },

    async loadAllFromDisk() {
      stopping = false
      if (!hydratedFromDisk) await hydrateFromDisk()
      hydratedFromDisk = false
      for (const g of groupsById.values()) {
        if (g.status !== 'active') continue
        for (const m of g.members) {
          if (m.lifecycle === 'active' && getCoordinator().readConversationOrUndefined(m.conversationId)) workerHolds.ensureWorkerManaged(m.conversationId)
        }
      }
      projections.syncIndex()
      projections.syncProjections()
    },

    async reconcileOrphansOnBoot() { if (!stopping) await reconcileOrphanConversations(ctx, groupsById.values()) },

    async reconcileRecoveredGroups() {
      if (!isAlive()) return
      await forEachLiveGroup((group) => healing.prepareGroupRecovery(group.id))
      if (!isAlive()) return
      try {
        await reconcileOrphanWorktreeHolds(ctx, groupsById, isDispatching, logDiagnostic)
      } catch (error) {
        if (!isLifecycleTeardownError(error)) getCoordinator().reportError('核查 Swarm 工作树持有锁失败，已跳过本次回收', error)
      }
      await forEachLiveGroup((group) => healing.reconcileSingleRecoveredGroup(group.id))
      const reconcileWorkerErrorAcks = async (id: string): Promise<void> => {
        try { await acknowledgeArchivedWorkerErrors(id) }
        catch (err) { if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`协作组 '${id}' 确认归档成员错误失败`, err) }
      }
      await forEachLiveGroup(async (group) => {
        await reconcileWorkerErrorAcks(group.id)
        if (isGroupOrphaned(group)) await purgeOrphanGroupIfEligible(group.id)
      })
      for (let id = groupCatalog().nextClosedId(''); id !== undefined && isAlive(); id = groupCatalog().nextClosedId(id)) {
        const group = getGroup(id)
        if (group && isGroupOrphaned(group)) await purgeOrphanGroupIfEligible(id)
        else if (group?.pendingWorkerErrorAcks !== undefined) await reconcileWorkerErrorAcks(id)
      }
      projections.syncProjections()
    },

    async stopAndClear() { stopping = true; await dispatcher.drain(); await coordCreateQueue.drain(); await groupQueue.drain(); resetRuntimeMaps() },

    liveTaskLabels: () => dispatcher.liveTaskLabels(),
    inUseItems: () => [...groupsById.values()].filter((g) => g.status === 'active').map((g) => ({ kind: 'swarm_group', id: g.id, label: `Active swarm collaboration group "${g.title}" (${g.id})` })),
    activeGroups: () => groupsById.values(),
    *listGroups(afterId) {
      const after = afterId === undefined ? undefined : getGroup(assertGroupId(afterId))
      if (afterId !== undefined && !after) throw groupNotFoundError(afterId)
      for (const id of groupCatalog().ids(after)) { const group = getGroup(id); if (group) yield group }
    },
    getGroup, findMember, admitPost, acknowledgeArchivedWorkerErrors,
    findActiveGroupByCoordinator, findGroupByParticipant, findWorkerMember, findLatestGroupForConversation,
    scanPosts, countPausedWakeups, findPostByKey,

    buildBoardView(groupId, archivedBefore): BoardViewDoc {
      const validId = assertGroupId(groupId)
      const group = getGroup(validId)
      if (!group) throw groupNotFoundError(validId)
      const archive = groupCatalog().page(group, archivedBefore)
      const view = synthesizeBoardView({
        group, posts: group.status === 'active' ? projectPosts(group, 'status') : [],
        archivedMembers: archive.members, nextArchivedBefore: archive.next,
        maxWorkersPerGroup: getCoordinator().getConfig().maxWorkersPerGroup, resolveMemberLive,
      })
      for (const member of view.members) {
        if (member.lifecycle !== 'active' || member.liveState !== 'idle') continue
        const paused = countPausedWakeups(group, member)
        if (paused > 0) member.pausedWakeupCount = paused
      }
      return view
    },

    syncProjections: projections.syncProjections,
    syncCoordinatorProjection: (coordinatorConversationId: number) => syncCoordinatorProjectionSafely(coordinatorConversationId),

    onConversationUpsert(id: number) {
      if (stopping) return
      const affected = new Set<number>()
      for (const g of groupsById.values()) if (g.coordinatorConversationId === id || g.members.some((m) => m.conversationId === id)) affected.add(g.coordinatorConversationId)
      for (const coordId of affected) syncCoordinatorProjectionSafely(coordId)
    },

    async onConversationDeleted(id: number) {
      if (stopping) return
      workerHolds.releaseManagedWorker(id)
      for (const g of groupsById.values()) {
        if (g.coordinatorConversationId === id) {
          if (!g.coordinatorDetached) await updateGroupMeta(g.id, (d) => { d.coordinatorDetached = true; d.updatedAt = Date.now() })
        } else if (g.members.some((m) => m.conversationId === id && m.lifecycle === 'active')) {
          await healing.reconcileDeletedWorker(g.id, id)
        }
      }
      for (let groupId = groupCatalog().nextRelatedId(id, ''); groupId !== undefined && !stopping; groupId = groupCatalog().nextRelatedId(id, groupId)) {
        const latest = getGroup(groupId)
        if (latest && isGroupOrphaned(latest)) await purgeOrphanGroupIfEligible(groupId)
        else if (latest?.status === 'active') syncCoordinatorProjectionSafely(latest.coordinatorConversationId)
      }
      projections.forgetCoordinator(id)
    },

    async createGroup(input) {
      const bytes = 1024 + 2 * (input.title.length + (input.objective?.length ?? 0) + (input.createKey?.length ?? 0))
      return admitCreate(String(input.coordinatorConversationId), bytes, () => coordCreateQueue.enqueue(input.coordinatorConversationId, async () => {
        const existing = findActiveGroupByCoordinator(input.coordinatorConversationId)
        if (existing) {
          if (input.createKey !== undefined && existing.createKey === ctx.host.redact(input.createKey)) return existing
          throw swarmError('swarm_group_already_active', `会话 #${input.coordinatorConversationId} 已存在活跃协作组 '${existing.id}'（同会话限 1 个活跃组）`, 409, { conversationId: input.coordinatorConversationId, groupId: existing.id })
        }
        if (input.createKey !== undefined) {
          const closedId = groupCatalog().closedCreationId(input.coordinatorConversationId, ctx.host.redact(input.createKey))
          if (closedId) throw groupClosedError(closedId, '原建组请求已结单，不能重放')
        }
        const now = Date.now(), groupId = generateGroupId()
        const record: CollabGroupRecord = {
          id: groupId, title: input.title.trim(), coordinatorConversationId: input.coordinatorConversationId,
          status: 'active', members: [], headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0, createdAt: now, updatedAt: now,
          ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
          ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
        }
        const saved = await runGroupLocked(groupId, async () => {
          const binding = resolveWorkBinding(ctx, input.coordinatorConversationId, input.workId, input.inputIds)
          return persistLocked({ ...record, ...workIdentity(binding) })
        }, 1024 + 2 * (record.title.length + (record.objective?.length ?? 0)))
        syncCoordinatorProjectionSafely(saved.coordinatorConversationId, { syncIndex: true })
        return saved
      }))
    },

    async updateGroup(groupId, patch) {
      await updateGroupMeta(groupId, (draft) => {
        if (draft.status !== 'active') throw groupClosedError(draft.id, '已结单，无法修改')
        if (patch.title !== undefined) {
          const title = patch.title.trim()
          if (!title) throw swarmError('validation_error', 'title 不能为空', 400)
          draft.title = title
        }
        if (patch.objective !== undefined) {
          const objective = patch.objective.trim()
          if (objective) draft.objective = objective
          else delete draft.objective
        }
        draft.updatedAt = Date.now()
      })
    },

    async addMemberWithBrief(groupId, memberInit, briefPrompt, options) {
      const validId = assertGroupId(groupId), wake = options?.wake !== false
      assertBoardBodySize(briefPrompt)
      const added = await withGroup(validId, async (current) => {
        if (memberInit.dispatchKey !== undefined) {
          const candidate = findMember(current, memberInit.name)
          const existingM = candidate?.dispatchKey === ctx.host.redact(memberInit.dispatchKey) ? candidate : undefined
          if (existingM) {
            const existingP = findMemberBrief(scanPosts, current, existingM)
            if (existingP) return { group: current, member: existingM, post: existingP, replayed: true }
          }
        }
        if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法招募新成员')

        if (findMember(current, memberInit.name)) throw swarmError('swarm_member_conflict', `协作组 '${validId}' 中成员名 '${memberInit.name}' 已被占用`, 409)

        const nextGroup = structuredClone(current)
        const post = createBoardPost(current, {
          from: 'coordinator', to: [memberInit.name], resolvedTargets: [memberInit.name], wake, kind: 'brief', refs: [], body: briefPrompt,
        }, redactObject)
        delete nextGroup.peerHopsSinceCoordinator
        nextGroup.headSeq = post.seq
        nextGroup.updatedAt = post.createdAt
        // Standby keeps the old cursor so the first wakeup can include the initial brief.
        const memberState: GroupMemberState = {
          ...memberInit, briefPostSeq: post.seq, readCursorSeq: current.headSeq,
          pendingWakeupSeq: wake ? post.seq : current.headSeq,
          ...(wake ? { lastWakeTaskSeq: post.seq } : {}),
        }
        nextGroup.members.push(memberState)
        const savedGroup = persistLocked(nextGroup, [post])
        return { group: savedGroup, member: savedGroup.members.find((m) => m.name === memberState.name) ?? memberState, post, replayed: false }
      }, 2048 + 2 * briefPrompt.length)

      syncCoordinatorProjectionSafely(added.group.coordinatorConversationId, { syncIndex: true })
      if (added.post.wake && (!added.replayed || (added.member.pendingWakeupSeq > added.member.readCursorSeq && !added.member.inflightWakeup))) {
        await dispatcher.deliverWorkerWakeup(validId, added.member.name)
      }
      return { group: added.group, member: added.member, post: added.post }
    },

    appendPost, updateGroupMeta, updateMember,
    onMemberTurnSettled: healing.onMemberTurnSettled,

    async onCoordinatorTurnSettled(id: number) {
      if (!isAlive()) return
      const group = findActiveGroupByCoordinator(id)
      if (!group) return
      dispatcher.forgetCoordReportCompletion(group.id)
      syncCoordinatorProjectionSafely(group.coordinatorConversationId)
      await flushCoordinatorOrCheckStall(group)
    },

    hasInflightWakeup: dispatcher.hasInflightWakeup,
    awaitInflightWakeup: dispatcher.awaitInflightWakeup,

    async afterMemberArchived(groupId: string) {
      if (!isAlive()) return
      const group = groupsById.get(groupId)
      if (!group || group.status !== 'active' || group.coordinatorDetached) return
      await flushCoordinatorOrCheckStall(group)
    },
  }
}
