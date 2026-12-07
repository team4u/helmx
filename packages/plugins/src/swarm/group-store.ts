/**
 * builtin:swarm single-source-of-truth group store & runtime facade.
 * Persistence order: append+datasync board.jsonl BEFORE atomicWriteFile meta.json.
 * Commit boundary: worker protection is acquired before meta.json is written and released after it;
 * only `commitMetaLocked` rejections are pre-commit (WAL rollback), `afterMetaCommit` never throws.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { redactJsonValue, type HelmxPluginContext, type MaybePromise } from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS,
  COORDINATOR_BATCH_WINDOW_MS,
  COORDINATOR_ESCALATION_KINDS,
  assertBoardPost,
  assertCollabGroupRecord,
  assertGroupId,
  groupClosedError,
  groupNotFoundError,
  hasPendingDeliverableWakeup,
  isEnoent,
  isLifecycleTeardownError,
  isPendingReportExhausted,
  normalizeThinkingLevel,
  swarmError,
  type AppendPostDraft,
  type BoardPost,
  type BoardViewDoc,
  type CollabGroupRecord,
  type CollabGroupRuntime,
  type GroupMemberState,
  type MemberLiveSnapshot,
  type SwarmCoordinator,
} from './contracts.js'
import { shouldFlushCoordinatorReport, synthesizeBoardView } from './board-router.js'
import { reconcileOrphanConversations, reconcileOrphanWorktreeHolds } from './recovery.js'
import { createWakeDispatcher } from './wake-dispatcher.js'
import { createBoardProjections } from './projections.js'
import { createMemberHealing } from './member-healing.js'
import {
  appendPostAndPersistMetaLocked,
  commitMetaAndRelease,
  ensureGroupPostsLoaded,
  loadGroupFromDisk,
} from './group-disk.js'

const generateGroupId = (): string => `grp_${Date.now().toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`

function resolveMemberLiveSnapshot(coord: SwarmCoordinator, conversationId: number): MemberLiveSnapshot {
  const s = coord.readConversationOrUndefined(conversationId)
  if (!s) return { liveState: 'missing' }
  const thinkingLevel = normalizeThinkingLevel(s.thinkingLevel)
  return {
    liveState: s.status,
    model: s.model,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(s.runDurationMs !== undefined ? { runDurationMs: s.runDurationMs } : {}),
    ...(s.runStartedAt !== undefined ? { runStartedAt: s.runStartedAt } : {}),
    ...(s.pendingAskSince !== undefined ? { pendingAskSince: s.pendingAskSince } : {}),
    turnCount: s.completionSeq,
  }
}

function collectBusyActiveMemberNames(
  group: CollabGroupRecord,
  coord: SwarmCoordinator,
  excludeConvId?: number,
): Set<string> {
  const busy = new Set<string>()
  for (const m of group.members) {
    if (m.lifecycle !== 'active' || m.conversationId === excludeConvId) continue
    if (coord.settlingWorkers.has(m.conversationId)) {
      busy.add(m.name)
      continue
    }
    const s = coord.readConversationOrUndefined(m.conversationId)
    if (s && (s.status === 'working' || s.status === 'blocked' || hasPendingDeliverableWakeup(m))) {
      busy.add(m.name)
    }
  }
  return busy
}

/** 幂等重放已有帖子时需重新触发的投递副作用（与首次投递的唤醒/通知判定一致）。 */
interface DeliverySideEffects {
  membersToWake: string[]
  shouldNotifyCoordinator: boolean
}

function replayDeliveryEffects(group: CollabGroupRecord, post: BoardPost): DeliverySideEffects {
  if (group.status !== 'active') return { membersToWake: [], shouldNotifyCoordinator: false }
  const membersToWake: string[] = []
  if (post.wake) {
    for (const target of post.resolvedTargets) {
      const member = target !== 'coordinator' ? group.members.find((i) => i.name === target && i.lifecycle === 'active') : undefined
      if (member && hasPendingDeliverableWakeup(member)) membersToWake.push(member.name)
    }
  }
  const shouldNotifyCoordinator =
    post.from !== 'coordinator' &&
    ((post.resolvedTargets.includes('coordinator') && post.wake) || COORDINATOR_ESCALATION_KINDS.has(post.kind)) &&
    group.coordinatorPendingSeq > group.coordinatorNotifiedSeq
  return { membersToWake, shouldNotifyCoordinator }
}

function createManagedWorkerRegistry(
  ctx: HelmxPluginContext,
  getCoordinator: () => SwarmCoordinator,
  isStopping: () => boolean,
) {
  const managedWorkerReleases = new Map<number, () => void>()

  const ensureWorkerManaged = (id: number): void => {
    if (isStopping() || !getCoordinator().isActive() || managedWorkerReleases.has(id)) return
    if (!getCoordinator().readConversationOrUndefined(id)) return
    managedWorkerReleases.set(id, ctx.host.manageConversation(id))
  }

  const releaseManagedWorker = (id: number): void => {
    const release = managedWorkerReleases.get(id)
    if (!release) return
    managedWorkerReleases.delete(id)
    try {
      release()
    } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`释放受管 Worker 会话 #${id} 保护失败`, err)
    }
  }

  /**
   * Pre-commit phase: register protection for every active member of the record about to be committed.
   * Runs before `meta.json` is written so a host refusal aborts the commit instead of leaving a
   * committed active member unprotected; re-running on every commit also repairs holds that were
   * skipped earlier (e.g. the conversation was not readable yet). Returns the holds it newly acquired
   * so the caller can release them if the durable commit fails.
   */
  const acquireRecordWorkerHolds = (record: CollabGroupRecord): number[] => {
    if (isStopping() || !getCoordinator().isActive() || record.status !== 'active') return []
    const acquired: number[] = []
    try {
      for (const m of record.members) {
        if (m.lifecycle !== 'active' || managedWorkerReleases.has(m.conversationId)) continue
        ensureWorkerManaged(m.conversationId)
        if (managedWorkerReleases.has(m.conversationId)) acquired.push(m.conversationId)
      }
    } catch (err) {
      for (const id of acquired) releaseManagedWorker(id)
      throw err
    }
    return acquired
  }

  /**
   * Post-commit phase: release protection for members that left (archived, or the whole group closed).
   * Release-only so it cannot fail the commit; individual release errors are reported by `releaseManagedWorker`.
   */
  const releaseStaleRecordWorkerHolds = (
    record: CollabGroupRecord,
    onClosedGroup: (groupId: string) => void,
  ): void => {
    if (isStopping() || !getCoordinator().isActive()) return
    if (record.status !== 'active') {
      onClosedGroup(record.id)
      for (const m of record.members) releaseManagedWorker(m.conversationId)
      return
    }
    for (const m of record.members) {
      if (m.lifecycle !== 'active') releaseManagedWorker(m.conversationId)
    }
  }

  return {
    ensureWorkerManaged,
    releaseManagedWorker,
    releaseAll: () => {
      for (const id of [...managedWorkerReleases.keys()]) releaseManagedWorker(id)
    },
    acquireRecordWorkerHolds,
    releaseStaleRecordWorkerHolds,
  }
}

interface AppendPostTransition {
  post: BoardPost
  nextGroup: CollabGroupRecord
  membersToWake: string[]
  shouldNotifyCoordinator: boolean
  breakerTrip?: { seq: number; from: string; to: string[]; maxPeerHops: number }
}

function buildAppendPostTransition(
  current: CollabGroupRecord,
  draft: AppendPostDraft,
  maxPeerHops: number,
  redactObject: <T>(value: T) => T,
): AppendPostTransition {
  const next = structuredClone(current)
  const now = Date.now()
  const seq = next.headSeq + 1
  const post = assertBoardPost(
    redactObject<BoardPost>({
      seq,
      groupId: current.id,
      from: draft.from,
      to: [...draft.to],
      resolvedTargets: [...draft.resolvedTargets],
      wake: draft.wake,
      kind: draft.kind,
      refs: [...draft.refs],
      body: draft.body,
      ...(draft.idempotencyKey !== undefined ? { idempotencyKey: draft.idempotencyKey } : {}),
      ...(draft.worktreeSnapshot !== undefined ? { worktreeSnapshot: draft.worktreeSnapshot } : {}),
      createdAt: now,
    }),
  )

  const sender = next.members.find((m) => m.name === post.from && m.lifecycle === 'active')
  if (sender) {
    sender.lastPostSeq = post.seq
    sender.lastOutboundEdge = { seq: post.seq, to: [...post.to], kind: post.kind }
    if (sender.readCursorSeq === current.headSeq) sender.readCursorSeq = post.seq
  }

  const activeNames = new Set(next.members.filter((m) => m.lifecycle === 'active').map((m) => m.name))
  const wakeablePeers =
    post.from !== 'coordinator' && post.from !== 'system' && post.wake && post.kind !== 'blocker'
      ? post.resolvedTargets.filter((t) => t !== 'coordinator' && activeNames.has(t))
      : []

  let breakerTrip: { seq: number; from: string; to: string[]; maxPeerHops: number } | undefined
  if (post.from === 'coordinator' || (post.from === 'system' && COORDINATOR_ESCALATION_KINDS.has(post.kind))) {
    delete next.peerHopsSinceCoordinator
  } else if (wakeablePeers.length > 0) {
    const nextHops = (next.peerHopsSinceCoordinator ?? 0) + 1
    if (nextHops > maxPeerHops) {
      breakerTrip = { seq: post.seq, from: post.from, to: [...post.to], maxPeerHops }
      delete next.peerHopsSinceCoordinator
    } else {
      next.peerHopsSinceCoordinator = nextHops
    }
  }

  const membersToWake: string[] = []
  if (post.wake && !breakerTrip) {
    for (const target of post.resolvedTargets) {
      if (target === 'coordinator') continue
      const m = next.members.find((i) => i.name === target && i.lifecycle === 'active')
      if (m) {
        m.pendingWakeupSeq = post.seq
        if (ACTIONABLE_WAKE_KINDS.has(post.kind)) m.lastWakeTaskSeq = post.seq
        membersToWake.push(m.name)
      }
    }
  }

  let shouldNotifyCoordinator = false
  if (
    post.from !== 'coordinator' &&
    ((post.resolvedTargets.includes('coordinator') && post.wake) || COORDINATOR_ESCALATION_KINDS.has(post.kind))
  ) {
    next.coordinatorPendingSeq = post.seq
    shouldNotifyCoordinator = true
  }

  if (draft.lastStallWatermarkAfterPost !== undefined) next.lastStallWatermark = draft.lastStallWatermarkAfterPost
  next.headSeq = post.seq
  next.updatedAt = now
  return { post, nextGroup: next, membersToWake, shouldNotifyCoordinator, breakerTrip }
}

export function createCollabGroupRuntime(
  ctx: HelmxPluginContext,
  getCoordinator: () => SwarmCoordinator,
): CollabGroupRuntime {
  const groupsRootDir = (): string => join(ctx.dataDir, 'groups')
  const groupsById = new Map<string, CollabGroupRecord>()
  const postsByGroup = new Map<string, BoardPost[]>()
  const groupQueue = createKeyedQueue<string>()
  const coordCreateQueue = createKeyedQueue<number>()
  let stopping = false

  const isAlive = (): boolean => {
    const coord = getCoordinator()
    return !stopping && coord.isActive() && !coord.isShutdown() && !ctx.host.isClosing
  }
  const logDiagnostic = (msg: string): void => console.error(`[swarm] ${ctx.host.redact(msg)}`)
  const groupDirOf = (id: string): string => join(groupsRootDir(), id)
  const metaPathOf = (id: string): string => join(groupDirOf(id), 'meta.json')
  const boardPathOf = (id: string): string => join(groupDirOf(id), 'board.jsonl')
  const redactObject = <T>(value: T): T => redactJsonValue(value, (text) => ctx.host.redact(text)) as T

  const workerHolds = createManagedWorkerRegistry(ctx, getCoordinator, () => stopping)
  const runGroupLocked = <T>(groupId: string, fn: () => Promise<T>): Promise<T> =>
    groupQueue.enqueue(groupId, () => mkdir(groupDirOf(groupId), { recursive: true }).then(() => ctx.host.withFileLock(metaPathOf(groupId), fn)))

  const resolveMemberLive = (conversationId: number): MemberLiveSnapshot =>
    resolveMemberLiveSnapshot(getCoordinator(), conversationId)

  const getBusyActiveMemberNames = (group: CollabGroupRecord, excludeConvId?: number): Set<string> =>
    collectBusyActiveMemberNames(group, getCoordinator(), excludeConvId)

  /**
   * Durable commit boundary: validate -> protect active workers -> atomic `meta.json` -> memory cache.
   * Rejects only while nothing has been committed (protection refusal, write failure); newly acquired
   * holds are released again so a failed commit leaves protection exactly as it was.
   */
  const commitMetaLocked = async (record: CollabGroupRecord): Promise<CollabGroupRecord> => {
    const clean = assertCollabGroupRecord(redactObject(structuredClone(record)))
    const acquired = workerHolds.acquireRecordWorkerHolds(clean)
    try {
      await mkdir(groupDirOf(clean.id), { recursive: true })
      await ctx.host.atomicWriteFile(metaPathOf(clean.id), `${JSON.stringify(clean, null, 2)}\n`)
    } catch (commitErr) {
      for (const id of acquired) workerHolds.releaseManagedWorker(id)
      throw commitErr
    }
    groupsById.set(clean.id, clean)
    return clean
  }

  /**
   * Post-commit effects for a record that is already durable. Must never surface as a failure of the
   * commit: callers (and the WAL rollback in group-disk) would otherwise treat a committed headSeq as
   * uncommitted, so an unexpected throw is reported and the releases are retried by the next commit.
   */
  const afterMetaCommit = (saved: CollabGroupRecord): void => {
    try {
      workerHolds.releaseStaleRecordWorkerHolds(saved, (id) => dispatcher.forgetGroupReportState(id))
    } catch (err) {
      if (!isLifecycleTeardownError(err)) {
        getCoordinator().reportError(`协作组 '${saved.id}'（headSeq=${saved.headSeq}）提交后释放会话保护失败`, err)
      }
    }
  }

  const diskPorts = {
    ctx,
    groupDirOf,
    metaPathOf,
    boardPathOf,
    runGroupLocked,
    commitMeta: commitMetaLocked,
    afterMetaCommit,
    logDiagnostic,
  }

  /** Full commit for store-level callers (no pending WAL rollback): durable meta + post-commit releases. */
  const persistMetaLocked = (record: CollabGroupRecord): Promise<CollabGroupRecord> =>
    commitMetaAndRelease(diskPorts, record)

  const syncCoordinatorProjectionSafely = (
    coordinatorConversationId: number,
    options?: { syncIndex?: boolean },
  ): void => {
    try {
      if (options?.syncIndex) projections.syncIndex()
      projections.syncCoordinatorProjection(coordinatorConversationId)
    } catch (err) {
      if (!isLifecycleTeardownError(err)) {
        getCoordinator().reportError(`同步协作组投影失败（主控会话 #${coordinatorConversationId}）`, err)
      }
    }
  }

  const mutateGroup = async <T>(
    groupId: string,
    fn: (group: CollabGroupRecord, posts: readonly BoardPost[]) => MaybePromise<{ group: CollabGroupRecord; result: T }>,
  ): Promise<T> => {
    const validId = assertGroupId(groupId)
    let coordinatorConversationId = 0
    const out = await runGroupLocked(validId, async () => {
      const current = groupsById.get(validId)
      if (!current) throw groupNotFoundError(validId)
      const { group: next, result } = await fn(structuredClone(current), postsByGroup.get(validId) ?? [])
      const saved = await persistMetaLocked(next)
      coordinatorConversationId = saved.coordinatorConversationId
      if (saved.status !== 'active') postsByGroup.delete(validId)
      return result
    })
    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })
    return out
  }

  const updateGroupMeta = (groupId: string, fn: (draft: CollabGroupRecord) => void): Promise<void> =>
    mutateGroup(groupId, (draft) => {
      fn(draft)
      return { group: draft, result: undefined }
    })

  const updateMember = (groupId: string, memberName: string, fn: (member: GroupMemberState) => void): Promise<void> =>
    updateGroupMeta(groupId, (draft) => {
      const target = draft.members.find((m) => m.name === memberName)
      if (target) fn(target)
    })

  const appendPost = async (groupId: string, draft: AppendPostDraft): Promise<BoardPost> => {
    const validId = assertGroupId(groupId)
    let membersToWake: string[] = []
    let shouldNotifyCoordinator = false
    let breakerTrip: { seq: number; from: string; to: string[]; maxPeerHops: number } | undefined
    let coordinatorConversationId = 0

    const createdPost = await runGroupLocked(validId, async () => {
      const current = groupsById.get(validId)
      if (!current) throw groupNotFoundError(validId)
      coordinatorConversationId = current.coordinatorConversationId

      if (draft.idempotencyKey !== undefined) {
        const replayed = (postsByGroup.get(validId) ?? []).find((p) => p.idempotencyKey === draft.idempotencyKey)
        if (replayed) {
          const replayedEffects = replayDeliveryEffects(current, replayed)
          membersToWake = replayedEffects.membersToWake
          shouldNotifyCoordinator = replayedEffects.shouldNotifyCoordinator
          return replayed
        }
      }

      if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法追加黑板消息')

      const transition = buildAppendPostTransition(
        current,
        draft,
        getCoordinator().getConfig().maxPeerHopsWithoutCoordinator,
        redactObject,
      )
      membersToWake = transition.membersToWake
      shouldNotifyCoordinator = transition.shouldNotifyCoordinator
      breakerTrip = transition.breakerTrip

      await appendPostAndPersistMetaLocked(diskPorts, validId, transition.post, transition.nextGroup)
      const list = postsByGroup.get(validId) ?? []
      list.push(transition.post)
      postsByGroup.set(validId, list)
      return transition.post
    })

    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })

    if (breakerTrip) {
      await appendPost(validId, {
        from: 'system',
        to: ['coordinator'],
        resolvedTargets: ['coordinator'],
        wake: true,
        kind: 'blocker',
        refs: [breakerTrip.seq],
        body: `Peer handoff circuit breaker tripped after ${breakerTrip.maxPeerHops} consecutive peer-to-peer wakeups without coordinator intervention (latest #${breakerTrip.seq} from @${breakerTrip.from} -> ${breakerTrip.to.join(', ')}). Automated peer wakeups paused for coordinator decision.`,
      })
      return createdPost
    }

    if (!draft.deferDelivery) {
      for (const memberName of membersToWake) void dispatcher.deliverWorkerWakeup(validId, memberName)
      if (shouldNotifyCoordinator) {
        const latest = groupsById.get(validId)
        if (
          latest &&
          !isPendingReportExhausted(latest) &&
          shouldFlushCoordinatorReport({
            group: latest,
            posts: postsByGroup.get(validId) ?? [],
            busyMemberNames: getBusyActiveMemberNames(latest),
          })
        ) {
          void dispatcher.scheduleCoordinatorReport(validId, COORDINATOR_BATCH_WINDOW_MS)
        }
      }
    }
    return createdPost
  }

  const dispatcher = createWakeDispatcher({
    ctx,
    getCoordinator,
    isAlive,
    getGroup: (id) => groupsById.get(id),
    getPosts: (id) => postsByGroup.get(id) ?? [],
    updateGroupMeta,
    updateMember,
    reportLockPath: (id) => join(groupDirOf(id), 'report.lock'),
    wakeupLockPath: (id, name) => join(groupDirOf(id), `wakeup-${name}.lock`),
    resolveMemberLive,
    getBusyActiveMemberNames,
    onWakeupRecoveryFailed: async (groupId, memberName, fromSeq, toSeq, err) => {
      const safeErr = ctx.host.redact(errorMessageOf(err))
      await appendPost(groupId, {
        from: 'system',
        to: ['coordinator'],
        resolvedTargets: ['coordinator'],
        wake: true,
        kind: 'blocker',
        refs: [toSeq],
        body: `Member @${memberName} wakeup recovery retry (#${fromSeq}..#${toSeq}) failed: ${safeErr}`,
      })
    },
  })

  const projections = createBoardProjections({
    getCoordinator,
    isStopping: () => stopping,
    getAllGroups: () => [...groupsById.values()],
    getPosts: (id) => postsByGroup.get(id),
    resolveMemberLive,
  })

  const healing = createMemberHealing({
    ctx,
    getCoordinator,
    isAlive,
    store: {
      getGroup: (id) => groupsById.get(id),
      getPosts: (id) => postsByGroup.get(id),
      updateGroupMeta,
      updateMember,
      appendPost,
      releaseManagedWorker: workerHolds.releaseManagedWorker,
    },
    logDiagnostic,
    dispatcher,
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
    for (const g of groupsById.values()) {
      if (g.status !== 'active') continue
      const member = g.members.find((m) => m.conversationId === id && m.lifecycle === 'active')
      if (member) return { group: g, member }
    }
    const sorted = [...groupsById.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    for (const g of sorted) {
      const member = g.members.find((m) => m.conversationId === id)
      if (member) return { group: g, member }
    }
    return undefined
  }

  const findLatestGroupForConversation = (id: number): CollabGroupRecord | undefined =>
    findGroupByParticipant(id)?.group ??
    [...groupsById.values()]
      .filter((g) => g.coordinatorConversationId === id || g.members.some((m) => m.conversationId === id))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0]

  const flushCoordinatorOrCheckStall = async (group: CollabGroupRecord): Promise<void> => {
    if (!group.coordinatorDetached && dispatcher.canFlushCoordinator(group)) {
      await dispatcher.flushCoordinatorReport(group.id)
      return
    }
    await healing.checkAndEmitQuiescenceStall(group.id)
  }

  return {
    async loadAllFromDisk() {
      stopping = false
      workerHolds.releaseAll()
      groupsById.clear()
      postsByGroup.clear()
      groupQueue.clear()
      coordCreateQueue.clear()
      projections.reset()
      dispatcher.resetWatermarks()

      let dirEntries: Array<{ name: string; isDirectory(): boolean }> = []
      try {
        dirEntries = await readdir(groupsRootDir(), { withFileTypes: true })
      } catch (err) {
        if (!isEnoent(err)) throw err
      }
      const groupIds = dirEntries.filter((entry) => entry.isDirectory()).map((entry) => assertGroupId(entry.name))
      const loadedGroups = await Promise.all(
        groupIds.map(async (groupId) => ({
          groupId,
          loaded: await loadGroupFromDisk(
            {
              ...diskPorts,
              isCoordinatorMissing: (coordId) => !getCoordinator().readConversationOrUndefined(coordId),
            },
            groupId,
          ),
        })),
      )
      for (const { groupId, loaded } of loadedGroups) {
        groupsById.set(groupId, loaded.record)
        if (loaded.posts !== undefined) postsByGroup.set(groupId, loaded.posts)
      }
      for (const g of [...groupsById.values()]) {
        if (g.status !== 'active') continue
        for (const m of [...g.members]) {
          if (m.lifecycle === 'active' && getCoordinator().readConversationOrUndefined(m.conversationId)) {
            workerHolds.ensureWorkerManaged(m.conversationId)
          }
        }
      }
      projections.syncIndex()
      projections.syncProjections()
    },

    async reconcileOrphansOnBoot() {
      if (stopping) return
      await reconcileOrphanConversations(ctx, groupsById.values())
    },

    async reconcileRecoveredGroups() {
      if (!isAlive()) return
      for (const g of [...groupsById.values()]) {
        if (!isAlive()) return
        if (g.status === 'active') await healing.prepareGroupRecovery(g.id)
      }
      if (!isAlive()) return
      await reconcileOrphanWorktreeHolds(ctx, groupsById.values(), logDiagnostic)
      for (const g of [...groupsById.values()]) {
        if (!isAlive()) return
        if (g.status === 'active') await healing.reconcileSingleRecoveredGroup(g.id)
      }
      projections.syncProjections()
    },

    async stopAndClear() {
      stopping = true
      await dispatcher.drain()
      workerHolds.releaseAll()
      groupQueue.clear()
      coordCreateQueue.clear()
      groupsById.clear()
      postsByGroup.clear()
      projections.reset()
    },

    liveTaskLabels: () => dispatcher.liveTaskLabels(),
    inUseItems: () =>
      [...groupsById.values()]
        .filter((g) => g.status === 'active')
        .map((g) => ({ kind: 'swarm_group', id: g.id, label: `Active swarm collaboration group "${g.title}" (${g.id})` })),
    listGroups: () => [...groupsById.values()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    getGroup: (id) => groupsById.get(id),
    findActiveGroupByCoordinator,
    findGroupByParticipant,
    findWorkerMember,
    findLatestGroupForConversation,
    getPosts: (id) => postsByGroup.get(id) ?? [],
    ensurePostsLoaded: (groupId) =>
      ensureGroupPostsLoaded(
        {
          ctx,
          boardPathOf,
          runGroupLocked,
          logDiagnostic,
          getGroup: (id) => groupsById.get(id),
          getPosts: (id) => postsByGroup.get(id),
          setPostsCache: (id, posts) => {
            postsByGroup.set(id, posts)
          },
        },
        groupId,
      ),

    buildBoardView(groupId: string, postsOverride?: readonly BoardPost[]): BoardViewDoc {
      const validId = assertGroupId(groupId)
      const group = groupsById.get(validId)
      if (!group) throw groupNotFoundError(validId)
      const posts = postsOverride ?? postsByGroup.get(validId) ?? []
      const cfg = getCoordinator().getConfig()
      return synthesizeBoardView({
        group,
        posts,
        previewLimit: cfg.boardPreviewLimit,
        maxWorkersPerGroup: cfg.maxWorkersPerGroup,
        resolveMemberLive,
      }).view
    },

    syncProjections: projections.syncProjections,
    syncCoordinatorProjection: (coordinatorConversationId: number) => syncCoordinatorProjectionSafely(coordinatorConversationId),

    onConversationUpsert(id: number) {
      if (stopping) return
      const affected = new Set<number>()
      for (const g of groupsById.values()) {
        if (g.coordinatorConversationId === id || g.members.some((m) => m.conversationId === id)) affected.add(g.coordinatorConversationId)
      }
      for (const coordId of affected) syncCoordinatorProjectionSafely(coordId)
    },

    async onConversationDeleted(id: number) {
      if (stopping) return
      workerHolds.releaseManagedWorker(id)
      for (const g of [...groupsById.values()]) {
        if (g.coordinatorConversationId === id && !g.coordinatorDetached) {
          await updateGroupMeta(g.id, (d) => {
            d.coordinatorDetached = true
            d.updatedAt = Date.now()
          })
        } else if (g.status === 'active' && g.members.some((m) => m.conversationId === id && m.lifecycle === 'active')) {
          await healing.reconcileDeletedWorker(g.id, id)
        } else if (g.members.some((m) => m.conversationId === id)) {
          syncCoordinatorProjectionSafely(g.coordinatorConversationId)
        }
      }
      projections.forgetCoordinator(id)
    },

    async createGroup(input) {
      // Serialize per-coordinator creation to eliminate TOCTOU duplicate active groups.
      return coordCreateQueue.enqueue(input.coordinatorConversationId, async () => {
        const existing = findActiveGroupByCoordinator(input.coordinatorConversationId)
        if (existing) {
          if (input.createKey !== undefined && existing.createKey === input.createKey) return existing
          throw swarmError(
            'swarm_group_already_active',
            `会话 #${input.coordinatorConversationId} 已存在活跃协作组 '${existing.id}'（同会话限 1 个活跃组）`,
            409,
            { conversationId: input.coordinatorConversationId, groupId: existing.id },
          )
        }
        const now = Date.now()
        const groupId = generateGroupId()
        const record: CollabGroupRecord = {
          id: groupId,
          title: input.title.trim(),
          ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
          coordinatorConversationId: input.coordinatorConversationId,
          ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
          status: 'active',
          members: [],
          headSeq: 0,
          coordinatorNotifiedSeq: 0,
          coordinatorPendingSeq: 0,
          createdAt: now,
          updatedAt: now,
        }
        const saved = await runGroupLocked(groupId, () => {
          postsByGroup.set(groupId, [])
          return persistMetaLocked(record)
        })
        syncCoordinatorProjectionSafely(saved.coordinatorConversationId, { syncIndex: true })
        return saved
      })
    },

    updateGroup: (groupId, patch) =>
      mutateGroup(groupId, (draft) => {
        if (draft.status !== 'active') throw groupClosedError(draft.id, '已结单，无法修改')
        if (patch.title !== undefined) {
          const t = patch.title.trim()
          if (!t) throw swarmError('validation_error', 'title 不能为空', 400)
          draft.title = t
        }
        if (patch.objective !== undefined) {
          const obj = patch.objective.trim()
          if (obj) draft.objective = obj
          else delete draft.objective
        }
        draft.updatedAt = Date.now()
        return { group: draft, result: draft }
      }),

    async addMemberWithBrief(groupId, memberInit, briefPrompt) {
      const validId = assertGroupId(groupId)
      const added = await runGroupLocked(validId, async () => {
        const current = groupsById.get(validId)
        if (!current) throw groupNotFoundError(validId)
        if (memberInit.dispatchKey !== undefined) {
          const existingM = current.members.find((m) => m.name === memberInit.name && m.dispatchKey === memberInit.dispatchKey)
          if (existingM) {
            const list = postsByGroup.get(validId) ?? []
            const existingP =
              (existingM.briefPostSeq !== undefined ? list.find((p) => p.seq === existingM.briefPostSeq) : undefined) ??
              list.find((p) => p.kind === 'brief' && p.to.includes(existingM.name))
            if (existingP) return { group: current, member: existingM, post: existingP, replayed: true }
          }
        }
        if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法招募新成员')

        const next = structuredClone(current)
        const now = Date.now()
        const seq = next.headSeq + 1
        const memberState: GroupMemberState = {
          ...memberInit,
          briefPostSeq: seq,
          readCursorSeq: current.headSeq,
          pendingWakeupSeq: seq,
          lastWakeTaskSeq: seq,
        }
        next.members.push(memberState)
        const post = assertBoardPost(
          redactObject<BoardPost>({
            seq,
            groupId: validId,
            from: 'coordinator',
            to: [memberState.name],
            resolvedTargets: [memberState.name],
            wake: true,
            kind: 'brief',
            refs: [],
            body: briefPrompt,
            createdAt: now,
          }),
        )
        delete next.peerHopsSinceCoordinator
        next.headSeq = seq
        next.updatedAt = now
        const savedGroup = await appendPostAndPersistMetaLocked(diskPorts, validId, post, next)
        const list = postsByGroup.get(validId) ?? []
        list.push(post)
        postsByGroup.set(validId, list)
        const savedMember = savedGroup.members.find((m) => m.name === memberState.name) ?? memberState
        return { group: savedGroup, member: savedMember, post, replayed: false }
      })

      syncCoordinatorProjectionSafely(added.group.coordinatorConversationId, { syncIndex: true })
      if (!added.replayed || (added.member.pendingWakeupSeq > added.member.readCursorSeq && !added.member.inflightWakeup)) {
        await dispatcher.deliverWorkerWakeup(validId, added.member.name)
      }
      return { group: added.group, member: added.member, post: added.post }
    },

    appendPost,
    mutateGroup,
    onMemberTurnSettled: healing.onMemberTurnSettled,

    async onCoordinatorTurnSettled(id: number) {
      if (!isAlive()) return
      const group = findActiveGroupByCoordinator(id)
      if (!group) return
      dispatcher.forgetCoordReportCompletion(group.id)
      syncCoordinatorProjectionSafely(group.coordinatorConversationId)
      await flushCoordinatorOrCheckStall(group)
    },

    hasInflightWakeup: (groupId, memberName) => dispatcher.hasInflightWakeup(groupId, memberName),
    awaitInflightWakeup: (groupId, memberName) => dispatcher.awaitInflightWakeup(groupId, memberName),

    async afterMemberArchived(groupId: string) {
      if (!isAlive()) return
      const group = groupsById.get(groupId)
      if (!group || group.status !== 'active' || group.coordinatorDetached) return
      await flushCoordinatorOrCheckStall(group)
    },
  }
}
