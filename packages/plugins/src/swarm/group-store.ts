/**
 * builtin:swarm single-source-of-truth group store & runtime facade.
 * Persistence order: append+datasync board.jsonl BEFORE atomicWriteFile meta.json.
 * Commit boundary: worker protection is acquired before meta.json is written and released after it;
 * only `commitMetaLocked` rejections are pre-commit (WAL rollback), `afterMetaCommit` never throws.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { redactJsonValue, type HelmxPluginContext, type MaybePromise } from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, COORDINATOR_BATCH_WINDOW_MS, COORDINATOR_ESCALATION_KINDS,
  assertBoardPost, assertCollabGroupRecord, assertGroupId, groupClosedError, groupNotFoundError,
  hasPendingDeliverableWakeup, isEnoent, isLifecycleTeardownError, isPendingReportExhausted,
  memberRuntimeKeyOf, normalizeThinkingLevel, swarmError,
  type AppendPostDraft, type BoardPost, type BoardViewDoc, type CollabGroupRecord,
  type CollabGroupRuntime, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import { shouldFlushCoordinatorReport, synthesizeBoardView } from './board-router.js'
import { reconcileOrphanConversations, reconcileOrphanWorktreeHolds } from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import { createWakeDispatcher } from './wake-dispatcher.js'
import { createBoardProjections } from './projections.js'
import { createMemberHealing } from './member-healing.js'
import { appendPostAndPersistMetaLocked, commitMetaAndRelease, ensureGroupPostsLoaded, loadGroupFromDisk } from './group-disk.js'

const generateGroupId = (): string => `grp_${Date.now().toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`
const sortByUpdatedDesc = (groups: Iterable<CollabGroupRecord>): CollabGroupRecord[] =>
  [...groups].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)

function resolveMemberLiveSnapshot(coord: SwarmCoordinator, member: GroupMemberState): MemberLiveSnapshot {
  const s = coord.readMemberRuntime(member)
  if (!s) return { liveState: 'missing' }
  const thinkingLevel = normalizeThinkingLevel(s.thinkingLevel)
  return {
    liveState: s.status,
    ...(s.model !== undefined ? { model: s.model } : {}),
    turnCount: s.completionSeq,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(s.doing !== undefined ? { doing: s.doing } : {}),
    ...(s.runDurationMs !== undefined ? { runDurationMs: s.runDurationMs } : {}),
    ...(s.runStartedAt !== undefined ? { runStartedAt: s.runStartedAt } : {}),
    ...(s.pendingAskSince !== undefined ? { pendingAskSince: s.pendingAskSince } : {}),
  }
}

function collectBusyActiveMemberNames(group: CollabGroupRecord, coord: SwarmCoordinator, excludeMemberKey?: MemberRuntimeKey): Set<string> {
  const busy = new Set<string>()
  for (const m of group.members) {
    const key = memberRuntimeKeyOf(m)
    if (m.lifecycle !== 'active' || key === excludeMemberKey) continue
    if (coord.settlingWorkers.has(key)) { busy.add(m.name); continue }
    const s = coord.readMemberRuntime(m)
    if (s && (s.status === 'working' || s.status === 'blocked' || hasPendingDeliverableWakeup(m))) busy.add(m.name)
  }
  return busy
}

function replayDeliveryEffects(group: CollabGroupRecord, post: BoardPost): { membersToWake: string[]; shouldNotifyCoordinator: boolean } {
  if (group.status !== 'active') return { membersToWake: [], shouldNotifyCoordinator: false }
  const membersToWake: string[] = []
  if (post.wake) {
    for (const target of post.resolvedTargets) {
      const m = target !== 'coordinator' ? group.members.find((i) => i.name === target && i.lifecycle === 'active') : undefined
      if (m && hasPendingDeliverableWakeup(m)) membersToWake.push(m.name)
    }
  }
  const shouldNotifyCoordinator =
    post.from !== 'coordinator' &&
    ((post.resolvedTargets.includes('coordinator') && post.wake) || COORDINATOR_ESCALATION_KINDS.has(post.kind)) &&
    group.coordinatorPendingSeq > group.coordinatorNotifiedSeq
  return { membersToWake, shouldNotifyCoordinator }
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

  /** Pre-commit: protect active members before meta.json write; rollback newly acquired holds on failure. */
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

  /** Post-commit: release holds for archived members or closed groups (never throws). */
  const releaseStaleRecordWorkerHolds = (record: CollabGroupRecord, onClosedGroup: (groupId: string) => void): void => {
    if (isStopping() || !getCoordinator().isActive()) return
    if (record.status !== 'active') {
      onClosedGroup(record.id)
      for (const m of record.members) releaseManagedWorker(m.conversationId)
      return
    }
    for (const m of record.members) if (m.lifecycle !== 'active') releaseManagedWorker(m.conversationId)
  }

  return {
    ensureWorkerManaged, releaseManagedWorker, acquireRecordWorkerHolds, releaseStaleRecordWorkerHolds,
    releaseAll: () => { for (const id of [...releases.keys()]) releaseManagedWorker(id) },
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
  const post = assertBoardPost(redactObject<BoardPost>({
    seq, groupId: current.id, from: draft.from, to: [...draft.to], resolvedTargets: [...draft.resolvedTargets],
    wake: draft.wake, kind: draft.kind, refs: [...draft.refs], body: draft.body, createdAt: now,
    ...(draft.idempotencyKey !== undefined ? { idempotencyKey: draft.idempotencyKey } : {}),
    ...(draft.worktreeSnapshot !== undefined ? { worktreeSnapshot: draft.worktreeSnapshot } : {}),
  }))

  const sender = next.members.find((m) => m.name === post.from && m.lifecycle === 'active')
  if (sender) {
    sender.lastPostSeq = post.seq
    sender.lastOutboundEdge = { seq: post.seq, to: [...post.to], kind: post.kind }
    if (sender.readCursorSeq === current.headSeq) sender.readCursorSeq = post.seq
  }

  const activeNames = new Set(next.members.filter((m) => m.lifecycle === 'active').map((m) => m.name))
  const wakeablePeers =
    post.from !== 'coordinator' && post.from !== 'system' && post.wake && post.kind !== 'blocker'
      ? post.resolvedTargets.filter((t) => t !== 'coordinator' && activeNames.has(t)) : []

  let breakerTrip: AppendPostTransition['breakerTrip']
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
  if (post.from !== 'coordinator' && ((post.resolvedTargets.includes('coordinator') && post.wake) || COORDINATOR_ESCALATION_KINDS.has(post.kind))) {
    next.coordinatorPendingSeq = post.seq
    shouldNotifyCoordinator = true
  }

  if (draft.lastStallWatermarkAfterPost !== undefined) next.lastStallWatermark = draft.lastStallWatermarkAfterPost
  next.headSeq = post.seq
  next.updatedAt = now
  return { post, nextGroup: next, membersToWake, shouldNotifyCoordinator, breakerTrip }
}

export function createCollabGroupRuntime(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator): CollabGroupRuntime {
  const groupsRootDir = (): string => join(ctx.dataDir, 'groups')
  const groupsById = new Map<string, CollabGroupRecord>()
  const postsByGroup = new Map<string, BoardPost[]>()
  const groupQueue = createKeyedQueue<string>()
  const coordCreateQueue = createKeyedQueue<number>()
  let stopping = false
  let hydratedFromDisk = false

  const isAlive = (): boolean => { const c = getCoordinator(); return !stopping && c.isActive() && !c.isShutdown() && !ctx.host.isClosing }
  const logDiagnostic = (msg: string): void => console.error(`[swarm] ${ctx.host.redact(msg)}`)
  const groupDirOf = (id: string): string => join(groupsRootDir(), id)
  const metaPathOf = (id: string): string => join(groupDirOf(id), 'meta.json')
  const boardPathOf = (id: string): string => join(groupDirOf(id), 'board.jsonl')
  const redactObject = <T>(value: T): T => redactJsonValue(value, (text) => ctx.host.redact(text)) as T

  const workerHolds = createManagedWorkerRegistry(ctx, getCoordinator, () => stopping)
  const runGroupLocked = <T>(groupId: string, fn: () => Promise<T>): Promise<T> =>
    groupQueue.enqueue(groupId, () => mkdir(groupDirOf(groupId), { recursive: true }).then(() => ctx.host.withFileLock(metaPathOf(groupId), fn)))

  const resolveMemberLive = (member: GroupMemberState): MemberLiveSnapshot => resolveMemberLiveSnapshot(getCoordinator(), member)
  const getBusyActiveMemberNames = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): Set<string> =>
    collectBusyActiveMemberNames(group, getCoordinator(), excludeMemberKey)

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

  const afterMetaCommit = (saved: CollabGroupRecord): void => {
    try {
      workerHolds.releaseStaleRecordWorkerHolds(saved, (id) => dispatcher.forgetGroupReportState(id))
    } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`协作组 '${saved.id}'（headSeq=${saved.headSeq}）提交后释放会话保护失败`, err)
    }
  }

  const diskPorts = { ctx, groupDirOf, metaPathOf, boardPathOf, runGroupLocked, commitMeta: commitMetaLocked, afterMetaCommit, logDiagnostic }
  const persistMetaLocked = (record: CollabGroupRecord): Promise<CollabGroupRecord> => commitMetaAndRelease(diskPorts, record)

  const syncCoordinatorProjectionSafely = (coordinatorConversationId: number, options?: { syncIndex?: boolean }): void => {
    try {
      if (options?.syncIndex) projections.syncIndex()
      projections.syncCoordinatorProjection(coordinatorConversationId)
    } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`同步协作组投影失败（主控会话 #${coordinatorConversationId}）`, err)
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
    mutateGroup(groupId, (draft) => { fn(draft); return { group: draft, result: undefined } })

  const updateMember = (groupId: string, memberName: string, fn: (member: GroupMemberState) => void): Promise<void> =>
    updateGroupMeta(groupId, (draft) => { const t = draft.members.find((m) => m.name === memberName); if (t) fn(t) })

  const appendPost = async (groupId: string, draft: AppendPostDraft): Promise<BoardPost> => {
    const validId = assertGroupId(groupId)
    let membersToWake: string[] = []
    let shouldNotifyCoordinator = false
    let breakerTrip: AppendPostTransition['breakerTrip']
    let coordinatorConversationId = 0

    const createdPost = await runGroupLocked(validId, async () => {
      const current = groupsById.get(validId)
      if (!current) throw groupNotFoundError(validId)
      coordinatorConversationId = current.coordinatorConversationId

      if (draft.idempotencyKey !== undefined) {
        const replayed = (postsByGroup.get(validId) ?? []).find((p) => p.idempotencyKey === draft.idempotencyKey)
        if (replayed) {
          ({ membersToWake, shouldNotifyCoordinator } = replayDeliveryEffects(current, replayed))
          return replayed
        }
      }
      if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法追加黑板消息')

      const transition = buildAppendPostTransition(current, draft, getCoordinator().getConfig().maxPeerHopsWithoutCoordinator, redactObject)
      ;({ membersToWake, shouldNotifyCoordinator, breakerTrip } = transition)

      await appendPostAndPersistMetaLocked(diskPorts, validId, transition.post, transition.nextGroup)
      const list = postsByGroup.get(validId) ?? []
      list.push(transition.post)
      postsByGroup.set(validId, list)
      return transition.post
    })

    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })

    if (breakerTrip) {
      await appendPost(validId, {
        from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker', refs: [breakerTrip.seq],
        body: `Peer handoff circuit breaker tripped after ${breakerTrip.maxPeerHops} consecutive peer-to-peer wakeups without coordinator intervention (latest #${breakerTrip.seq} from @${breakerTrip.from} -> ${breakerTrip.to.join(', ')}). Automated peer wakeups paused for coordinator decision.`,
      })
      return createdPost
    }

    if (!draft.deferDelivery) {
      for (const memberName of membersToWake) void dispatcher.deliverWorkerWakeup(validId, memberName)
      if (shouldNotifyCoordinator) {
        const latest = groupsById.get(validId)
        if (
          latest && !isPendingReportExhausted(latest) &&
          shouldFlushCoordinatorReport({ group: latest, posts: postsByGroup.get(validId) ?? [], busyMemberNames: getBusyActiveMemberNames(latest) })
        ) {
          void dispatcher.scheduleCoordinatorReport(validId, COORDINATOR_BATCH_WINDOW_MS)
        }
      }
    }
    return createdPost
  }

  const dispatcher = createWakeDispatcher({
    ctx, getCoordinator, isAlive,
    getGroup: (id) => groupsById.get(id), getPosts: (id) => postsByGroup.get(id) ?? [],
    updateGroupMeta, updateMember,
    reportLockPath: (id) => join(groupDirOf(id), 'report.lock'),
    wakeupLockPath: (id, name) => join(groupDirOf(id), `wakeup-${name}.lock`),
    resolveMemberLive, getBusyActiveMemberNames,
    onWakeupRecoveryFailed: async (groupId, memberName, fromSeq, toSeq, err) => {
      await appendPost(groupId, {
        from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker', refs: [toSeq],
        body: `Member @${memberName} wakeup recovery retry (#${fromSeq}..#${toSeq}) failed: ${ctx.host.redact(errorMessageOf(err))}`,
      })
    },
  })

  const projections = createBoardProjections({
    getCoordinator, isStopping: () => stopping,
    getAllGroups: () => [...groupsById.values()], getPosts: (id) => postsByGroup.get(id), resolveMemberLive,
  })

  const healing = createMemberHealing({
    ctx, getCoordinator, isAlive, logDiagnostic, dispatcher,
    store: {
      getGroup: (id) => groupsById.get(id), getPosts: (id) => postsByGroup.get(id),
      updateGroupMeta, updateMember, appendPost, releaseManagedWorker: workerHolds.releaseManagedWorker,
    },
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
    for (const g of sortByUpdatedDesc(groupsById.values())) {
      const member = g.members.find((m) => m.conversationId === id)
      if (member) return { group: g, member }
    }
    return undefined
  }

  const findLatestGroupForConversation = (id: number): CollabGroupRecord | undefined =>
    findGroupByParticipant(id)?.group ??
    sortByUpdatedDesc(groupsById.values()).find((g) => g.coordinatorConversationId === id || g.members.some((m) => m.conversationId === id))

  const flushCoordinatorOrCheckStall = async (group: CollabGroupRecord): Promise<void> => {
    if (!group.coordinatorDetached && dispatcher.canFlushCoordinator(group)) await dispatcher.flushCoordinatorReport(group.id)
    else await healing.checkAndEmitQuiescenceStall(group.id)
  }

  const resetRuntimeMaps = (): void => {
    hydratedFromDisk = false
    workerHolds.releaseAll()
    groupQueue.clear()
    coordCreateQueue.clear()
    groupsById.clear()
    postsByGroup.clear()
    projections.reset()
  }

  const isGroupOrphaned = (group: CollabGroupRecord): boolean => {
    const coord = getCoordinator()
    if (coord.readConversationOrUndefined(group.coordinatorConversationId) !== undefined) return false
    return group.members.every((m) => coord.readConversationOrUndefined(m.conversationId) === undefined)
  }

  const purgeOrphanGroupIfEligible = async (groupId: string): Promise<boolean> => {
    if (stopping) return false
    let purgedCoordinatorId: number | undefined
    const purged = await groupQueue.enqueue(groupId, async () => {
      if (stopping) return false
      const current = groupsById.get(groupId)
      if (!current || !isGroupOrphaned(current)) return false
      if (current.members.some((m) => dispatcher.hasInflightWakeup(groupId, m.name))) return false

      // Release worker protections & worktree holds before deleting the group directory; log retained unmerged branch hints.
      if (current.status === 'active') {
        for (const m of current.members) {
          workerHolds.releaseManagedWorker(m.conversationId)
          if (m.worktreeId === undefined) continue
          try {
            await releaseWorktreeHold(ctx, current.id, m.name, m.worktreeId)
          } catch (err) {
            if (!isIgnorableWorktreeError(err)) {
              logDiagnostic(`回收孤儿协作组 '${current.id}' 时释放成员 @${m.name} worktree 持有锁失败：${errorMessageOf(err)}`)
            }
          }
        }
      }
      if (current.retainedWorktrees && current.retainedWorktrees.length > 0) {
        const hints = current.retainedWorktrees.map((w) => `@${w.memberName}:${w.branch}(${w.path})`).join(', ')
        logDiagnostic(`清理全员已删孤儿协作组 '${current.id}'（含未合并保留 worktree 线索：${hints}）`)
      }

      groupsById.delete(groupId)
      postsByGroup.delete(groupId)
      dispatcher.forgetGroupReportState(groupId)
      purgedCoordinatorId = current.coordinatorConversationId
      // Delete directory inside per-group serial queue (outside `withFileLock(metaPath)`) so no lockfile/mkdir race revives it.
      await rm(groupDirOf(groupId), { recursive: true, force: true })
      return true
    })
    if (purged && purgedCoordinatorId !== undefined) {
      projections.syncIndex()
      projections.forgetCoordinator(purgedCoordinatorId)
    }
    return purged
  }

  const hydrateFromDisk = async (): Promise<void> => {
    stopping = false
    resetRuntimeMaps()
    dispatcher.resetWatermarks()

    let dirEntries: Array<{ name: string; isDirectory(): boolean }> = []
    try { dirEntries = await readdir(groupsRootDir(), { withFileTypes: true }) } catch (err) { if (!isEnoent(err)) throw err }
    const groupIds = dirEntries.filter((e) => e.isDirectory()).map((e) => assertGroupId(e.name))
    const loadedGroups = await Promise.all(
      groupIds.map(async (groupId) => ({
        groupId,
        loaded: await loadGroupFromDisk({ ...diskPorts, isCoordinatorMissing: (cid) => !getCoordinator().readConversationOrUndefined(cid) }, groupId),
      })),
    )
    for (const { groupId, loaded } of loadedGroups) {
      groupsById.set(groupId, loaded.record)
      if (loaded.posts !== undefined) postsByGroup.set(groupId, loaded.posts)
    }
    hydratedFromDisk = true
  }

  return {
    hydrateFromDisk,

    collectRecoveryNodeIds(): Set<string> {
      const coord = getCoordinator()
      const nodeIds = new Set<string>()
      const addRemote = (nodeId: string | undefined): void => {
        if (typeof nodeId === 'string' && nodeId !== '' && nodeId !== 'local') {
          nodeIds.add(nodeId)
        }
      }
      for (const g of groupsById.values()) {
        if (g.status !== 'active') continue
        for (const m of g.members) {
          if (m.lifecycle !== 'active') continue
          const needsRecovery =
            hasPendingDeliverableWakeup(m) ||
            m.inflightWakeup !== undefined ||
            m.inflightNudge !== undefined ||
            m.lastWakeCompletionSeq !== undefined ||
            (m.lastWakeTaskSeq !== undefined && (m.lastPostSeq ?? 0) < m.lastWakeTaskSeq)
          if (!needsRecovery) continue
          addRemote(coord.readConversationOrUndefined(m.conversationId)?.nodeId ?? m.nodeId)
        }
        if (!g.coordinatorDetached && (g.inflightReport !== undefined || g.coordinatorPendingSeq > g.coordinatorNotifiedSeq)) {
          addRemote(coord.readConversationOrUndefined(g.coordinatorConversationId)?.nodeId)
        }
      }
      return nodeIds
    },

    async loadAllFromDisk() {
      stopping = false
      if (!hydratedFromDisk) {
        await hydrateFromDisk()
      }
      hydratedFromDisk = false
      for (const g of groupsById.values()) {
        if (g.status !== 'active') continue
        for (const m of g.members) {
          if (m.lifecycle === 'active' && getCoordinator().readConversationOrUndefined(m.conversationId)) {
            workerHolds.ensureWorkerManaged(m.conversationId)
          }
        }
      }
      projections.syncIndex()
      projections.syncProjections()
    },

    async reconcileOrphansOnBoot() { if (!stopping) await reconcileOrphanConversations(ctx, groupsById.values()) },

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
      for (const g of [...groupsById.values()]) {
        if (!isAlive()) return
        if (isGroupOrphaned(g)) await purgeOrphanGroupIfEligible(g.id)
      }
      projections.syncProjections()
    },

    async stopAndClear() {
      stopping = true
      await dispatcher.drain()
      resetRuntimeMaps()
    },

    liveTaskLabels: () => dispatcher.liveTaskLabels(),
    inUseItems: () =>
      [...groupsById.values()]
        .filter((g) => g.status === 'active')
        .map((g) => ({ kind: 'swarm_group', id: g.id, label: `Active swarm collaboration group "${g.title}" (${g.id})` })),
    listGroups: () => [...groupsById.values()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    getGroup: (id) => groupsById.get(id),
    findActiveGroupByCoordinator, findGroupByParticipant, findWorkerMember, findLatestGroupForConversation,
    getPosts: (id) => postsByGroup.get(id) ?? [],
    ensurePostsLoaded: (groupId) =>
      ensureGroupPostsLoaded(
        {
          ctx, boardPathOf, runGroupLocked, logDiagnostic,
          getGroup: (id) => groupsById.get(id), getPosts: (id) => postsByGroup.get(id),
          setPostsCache: (id, posts) => { postsByGroup.set(id, posts) },
        },
        groupId,
      ),

    buildBoardView(groupId: string, postsOverride?: readonly BoardPost[]): BoardViewDoc {
      const validId = assertGroupId(groupId)
      const group = groupsById.get(validId)
      if (!group) throw groupNotFoundError(validId)
      const cfg = getCoordinator().getConfig()
      return synthesizeBoardView({
        group, posts: postsOverride ?? postsByGroup.get(validId) ?? [],
        previewLimit: cfg.boardPreviewLimit, maxWorkersPerGroup: cfg.maxWorkersPerGroup, resolveMemberLive,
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
      const affectedGroupIds = new Set<string>()
      for (const g of [...groupsById.values()]) {
        if (g.coordinatorConversationId === id) {
          affectedGroupIds.add(g.id)
          if (!g.coordinatorDetached) {
            await updateGroupMeta(g.id, (d) => { d.coordinatorDetached = true; d.updatedAt = Date.now() })
          }
        } else if (g.status === 'active' && g.members.some((m) => m.conversationId === id && m.lifecycle === 'active')) {
          affectedGroupIds.add(g.id)
          await healing.reconcileDeletedWorker(g.id, id)
        } else if (g.members.some((m) => m.conversationId === id)) {
          affectedGroupIds.add(g.id)
          syncCoordinatorProjectionSafely(g.coordinatorConversationId)
        }
      }
      for (const groupId of affectedGroupIds) {
        const latest = groupsById.get(groupId)
        if (latest && isGroupOrphaned(latest)) {
          await purgeOrphanGroupIfEligible(groupId)
        }
      }
      projections.forgetCoordinator(id)
    },

    async createGroup(input) {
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
          id: groupId, title: input.title.trim(), coordinatorConversationId: input.coordinatorConversationId,
          status: 'active', members: [], headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0,
          createdAt: now, updatedAt: now,
          ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
          ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
        }
        const saved = await runGroupLocked(groupId, () => { postsByGroup.set(groupId, []); return persistMetaLocked(record) })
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

    async addMemberWithBrief(groupId, memberInit, briefPrompt, options) {
      const validId = assertGroupId(groupId)
      const wake = options?.wake !== false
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
        // Standby members (`wake: false`) leave `readCursorSeq = pendingWakeupSeq = current.headSeq` so the
        // initial brief is preserved unread and automatically bundled into their very first wakeup envelope.
        const memberState: GroupMemberState = wake
          ? { ...memberInit, briefPostSeq: seq, readCursorSeq: current.headSeq, pendingWakeupSeq: seq, lastWakeTaskSeq: seq }
          : { ...memberInit, briefPostSeq: seq, readCursorSeq: current.headSeq, pendingWakeupSeq: current.headSeq }
        next.members.push(memberState)
        const post = assertBoardPost(redactObject<BoardPost>({
          seq, groupId: validId, from: 'coordinator', to: [memberState.name], resolvedTargets: [memberState.name],
          wake, kind: 'brief', refs: [], body: briefPrompt, createdAt: now,
        }))
        delete next.peerHopsSinceCoordinator
        next.headSeq = seq
        next.updatedAt = now
        const savedGroup = await appendPostAndPersistMetaLocked(diskPorts, validId, post, next)
        const list = postsByGroup.get(validId) ?? []
        list.push(post)
        postsByGroup.set(validId, list)
        return { group: savedGroup, member: savedGroup.members.find((m) => m.name === memberState.name) ?? memberState, post, replayed: false }
      })

      syncCoordinatorProjectionSafely(added.group.coordinatorConversationId, { syncIndex: true })
      if (added.post.wake && (!added.replayed || (added.member.pendingWakeupSeq > added.member.readCursorSeq && !added.member.inflightWakeup))) {
        await dispatcher.deliverWorkerWakeup(validId, added.member.name)
      }
      return { group: added.group, member: added.member, post: added.post }
    },

    appendPost, mutateGroup,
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
