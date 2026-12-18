/**
 * builtin:swarm single-source-of-truth group store & runtime facade.
 * Persistence order: append+datasync board.jsonl BEFORE atomicWriteFile meta.json.
 * Commit boundary: worker protection is acquired before meta.json is written and released after it;
 * only `commitMetaLocked` rejections are pre-commit (WAL rollback), `afterMetaCommit` never throws.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, opendir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { redactJsonValue, type HelmxPluginContext, type MaybePromise } from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, COORDINATOR_BATCH_WINDOW_MS, COORDINATOR_ESCALATION_KINDS, MAX_INDEX_CLOSED_GROUPS,
  assertBoardPost, assertCollabGroupRecord, assertGroupId, groupClosedError, groupNotFoundError,
  hasPendingDeliverableWakeup, isLifecycleTeardownError, isPendingReportExhausted, isStateSeqConflictError,
  memberRuntimeKeyOf, normalizeThinkingLevel, swarmError,
  type AppendPostDraft, type BoardPost, type BoardViewDoc, type CollabGroupRecord,
  type CollabGroupRuntime, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import { countPausedUnreadWakeups, findMemberBrief, synthesizeBoardView, truncateUtf8 } from './board-router.js'
import { reconcileOrphanConversations, reconcileOrphanWorktreeHolds } from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import { createWakeDispatcher } from './wake-dispatcher.js'
import { createBoardProjections } from './projections.js'
import { createMemberHealing } from './member-healing.js'
import { appendPostAndPersistMetaLocked, commitMetaAndRelease, loadGroupFromDisk } from './group-disk.js'

import { createBoardStorage, type ScanPosts } from './board-storage.js'
import { createGroupCatalog, MAX_GROUP_META_BYTES } from './group-catalog.js'
import { assertBoardBodySize, createSwarmAdmission, postAdmissionBytes } from './admission.js'

const generateGroupId = (): string => `grp_${Date.now().toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`

function resolveMemberLiveSnapshot(coord: SwarmCoordinator, member: GroupMemberState): MemberLiveSnapshot {
  const s = coord.readMemberRuntime(member)
  if (!s) return { liveState: 'missing' }
  const thinkingLevel = normalizeThinkingLevel(s.thinkingLevel)
  return {
    liveState: s.status, turnCount: s.completionSeq,
    ...(s.model !== undefined ? { model: s.model } : {}),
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

function buildAppendPostTransition(
  current: CollabGroupRecord, draft: AppendPostDraft, maxPeerHops: number, redactObject: <T>(value: T) => T,
): AppendPostTransition {
  const next = structuredClone(current)
  const now = Date.now(), seq = next.headSeq + 1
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
  const wakeablePeers = post.from !== 'coordinator' && post.from !== 'system' && post.wake && post.kind !== 'blocker'
    ? post.resolvedTargets.filter((t) => t !== 'coordinator' && activeNames.has(t)) : []

  let breakerTrip: AppendPostTransition['breakerTrip']
  if (post.from === 'coordinator' || (post.from === 'system' && COORDINATOR_ESCALATION_KINDS.has(post.kind))) {
    delete next.peerHopsSinceCoordinator
  } else if (wakeablePeers.length > 0) {
    const nextHops = (next.peerHopsSinceCoordinator ?? 0) + 1
    if (nextHops > maxPeerHops) { breakerTrip = { seq: post.seq, from: post.from, to: [...post.to], maxPeerHops }; delete next.peerHopsSinceCoordinator }
    else next.peerHopsSinceCoordinator = nextHops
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

  const shouldNotifyCoordinator =
    post.from !== 'coordinator' && ((post.resolvedTargets.includes('coordinator') && post.wake) || COORDINATOR_ESCALATION_KINDS.has(post.kind))
  if (shouldNotifyCoordinator) next.coordinatorPendingSeq = post.seq
  if (draft.lastStallWatermarkAfterPost !== undefined) next.lastStallWatermark = draft.lastStallWatermarkAfterPost
  next.headSeq = post.seq
  next.updatedAt = now
  return { post, nextGroup: next, membersToWake, shouldNotifyCoordinator, breakerTrip }
}

export function createCollabGroupRuntime(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator): CollabGroupRuntime {
  const groupsRootDir = (): string => join(ctx.dataDir, 'groups')
  const groupsById = new Map<string, CollabGroupRecord>()
  const pendingCatalog = new Map<string, CollabGroupRecord>()
  let board: ReturnType<typeof createBoardStorage> | undefined
  let catalog: ReturnType<typeof createGroupCatalog> | undefined
  const boardStore = () => board ??= createBoardStorage(join(ctx.dataDir, 'board-index.sqlite'))
  const groupCatalog = () => catalog ??= createGroupCatalog(join(ctx.dataDir, 'group-catalog.sqlite'))
  const getGroup = (id: string) => pendingCatalog.get(id) ?? groupsById.get(id) ?? groupCatalog().getClosed(id)
  const repairCatalog = (): void => {
    for (const [id, saved] of pendingCatalog) {
      try { groupCatalog().put(saved) }
      catch (error) {
        throw swarmError('swarm_catalog_unavailable', `协作组 '${id}' 的目录索引暂时无法更新：${errorMessageOf(error)}`, 503, { groupId: id })
      }
      pendingCatalog.delete(id)
    }
  }
  const findMember = (group: CollabGroupRecord, target: string | number) =>
    group.members.find((m) => (typeof target === 'string' ? m.name : m.conversationId) === target) ?? groupCatalog().findMember(group, target)
  const scanPosts: ScanPosts = (id, scan) => boardStore().scan(id, getGroup(id)?.headSeq ?? 0, scan)
  const findPostByKey = (id: string, key: string) => boardStore().findByKey(id, getGroup(id)?.headSeq ?? 0, ctx.host.redact(key))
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
  const groupDirOf = (id: string): string => join(groupsRootDir(), id)
  const metaPathOf = (id: string): string => join(groupDirOf(id), 'meta.json')
  const boardPathOf = (id: string): string => join(groupDirOf(id), 'board.jsonl')
  const redactObject = <T>(value: T): T => redactJsonValue(value, (text) => ctx.host.redact(text)) as T

  const workerHolds = createManagedWorkerRegistry(ctx, getCoordinator, () => stopping)
  const runGroupLocked = <T>(groupId: string, fn: () => Promise<T>, bytes?: number): Promise<T> =>
    (bytes === undefined ? admitControlWrite : admitGroupWrite)(groupId, bytes ?? 1024, () => groupQueue.enqueue(groupId, async () => {
      if (stopping) throw swarmError('swarm_stopping', 'Swarm 正在停止', 409)
      repairCatalog()
      await mkdir(groupDirOf(groupId), { recursive: true })
      return ctx.host.withFileLock(metaPathOf(groupId), fn)
    }))

  const prepareBoardRead = async (group: CollabGroupRecord): Promise<void> => {
    if (group.status === 'active') return
    await runGroupLocked(group.id, async () => {
      const current = getGroup(group.id)
      if (!current) throw groupNotFoundError(group.id)
      await boardStore().recover(group.id, current.headSeq, boardPathOf(group.id), logDiagnostic)
    })
  }

  const resolveMemberLive = (member: GroupMemberState): MemberLiveSnapshot => resolveMemberLiveSnapshot(getCoordinator(), member)
  const getBusyActiveMemberNames = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): Set<string> =>
    collectBusyActiveMemberNames(group, getCoordinator(), excludeMemberKey)

  const commitMetaLocked = async (record: CollabGroupRecord): Promise<CollabGroupRecord> => {
    const clean = assertCollabGroupRecord(redactObject(structuredClone(record)))
    const archived = clean.members.filter((m) => m.lifecycle === 'archived')
    const previousCount = clean.archivedMemberCount ?? 0
    const saved = { ...clean, members: clean.members.filter((m) => m.lifecycle === 'active') }
    if (archived.length > 0) saved.archivedMemberCount = previousCount + archived.length
    const encoded = `${JSON.stringify(saved, null, 2)}\n`
    if (Buffer.byteLength(encoded) > MAX_GROUP_META_BYTES) throw swarmError('swarm_meta_too_large', '协作组元数据超过 512 KiB', 413, { groupId: record.id })
    const acquired = workerHolds.acquireRecordWorkerHolds(clean)
    try {
      await mkdir(groupDirOf(clean.id), { recursive: true })
      if (archived.length > 0) groupCatalog().stageArchive(clean.id, previousCount, archived)
      await ctx.host.atomicWriteFile(metaPathOf(clean.id), encoded)
    } catch (commitErr) {
      for (const id of acquired) workerHolds.releaseManagedWorker(id)
      throw commitErr
    }
    if (saved.status === 'active') groupsById.set(saved.id, saved)
    else groupsById.delete(saved.id)
    try { groupCatalog().put(saved) } catch (err) {
      // meta.json has committed. Keep the authoritative record readable while the derived index is repaired.
      pendingCatalog.set(saved.id, saved)
      logDiagnostic(`更新协作组 '${saved.id}' 目录失败：${errorMessageOf(err)}`)
    }
    return { ...saved, members: clean.members }
  }

  const afterMetaCommit = (saved: CollabGroupRecord): void => {
    try { workerHolds.releaseStaleRecordWorkerHolds(saved, (id) => dispatcher.forgetGroupReportState(id)) } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`协作组 '${saved.id}'（headSeq=${saved.headSeq}）提交后释放会话保护失败`, err)
    }
  }

  const pendingRollbacks = new Map<string, number>()
  const diskPorts = {
    groupDirOf, metaPathOf, boardPathOf, pendingRollbacks, commitMeta: commitMetaLocked, afterMetaCommit, logDiagnostic,
    indexPost: (post: BoardPost, json: string) => boardStore().write(post, json),
    checkpointBoard: (id: string, head: number, path: string) => boardStore().checkpoint(id, head, path),
  }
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
    fn: (group: CollabGroupRecord) => MaybePromise<{ group: CollabGroupRecord; result: T }>,
  ): Promise<T> => {
    const validId = assertGroupId(groupId)
    let coordinatorConversationId = 0
    const out = await runGroupLocked(validId, async () => {
      const current = getGroup(validId)
      if (!current) throw groupNotFoundError(validId)
      const { group: next, result } = await fn(structuredClone(current))
      const saved = await persistMetaLocked(next)
      coordinatorConversationId = saved.coordinatorConversationId
      return result
    })
    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })
    return out
  }

  const updateGroupMeta = (groupId: string, fn: (draft: CollabGroupRecord) => void): Promise<void> =>
    mutateGroup(groupId, (draft) => { fn(draft); return { group: draft, result: undefined } })

  const updateMember = (groupId: string, memberName: string, fn: (member: GroupMemberState) => void): Promise<void> =>
    updateGroupMeta(groupId, (draft) => { const t = draft.members.find((m) => m.name === memberName); if (t) fn(t) })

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
      await persistMetaLocked(next)
    })
  }

  const appendPost = async (groupId: string, draft: AppendPostDraft): Promise<BoardPost> => {
    const validId = assertGroupId(groupId)
    const bytes = postAdmissionBytes(draft) + (draft.worktreeSnapshot ? Buffer.byteLength(JSON.stringify(draft.worktreeSnapshot)) : 0)
    let membersToWake: string[] = [], shouldNotifyCoordinator = false, coordinatorConversationId = 0

    const createdPost = await runGroupLocked(validId, async () => {
      const current = getGroup(validId)
      if (!current) throw groupNotFoundError(validId)
      coordinatorConversationId = current.coordinatorConversationId
      if (draft.idempotencyKey !== undefined) {
        if (current.status === 'closed') await boardStore().recover(validId, current.headSeq, boardPathOf(validId), logDiagnostic)
        const replayed = findPostByKey(validId, draft.idempotencyKey)
        if (replayed) { ({ membersToWake, shouldNotifyCoordinator } = replayDeliveryEffects(current, replayed)); return replayed }
      }
      if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法追加黑板消息')

      const maxHops = getCoordinator().getConfig().maxPeerHopsWithoutCoordinator
      const transition = buildAppendPostTransition(current, draft, maxHops, redactObject)
      ;({ membersToWake, shouldNotifyCoordinator } = transition)
      const saved = await appendPostAndPersistMetaLocked(diskPorts, validId, transition.post, transition.nextGroup)
      const trip = transition.breakerTrip
      if (trip) {
        const blocker = buildAppendPostTransition(saved, {
          from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker', refs: [trip.seq],
          body: `Peer handoff circuit breaker tripped after ${trip.maxPeerHops} consecutive peer-to-peer wakeups without coordinator intervention (latest #${trip.seq} from @${trip.from} -> ${trip.to.join(', ')}). Automated peer wakeups paused for coordinator decision.`,
        }, maxHops, redactObject)
        await appendPostAndPersistMetaLocked(diskPorts, validId, blocker.post, blocker.nextGroup)
        shouldNotifyCoordinator = true
      }
      return transition.post
    }, bytes)

    syncCoordinatorProjectionSafely(coordinatorConversationId, { syncIndex: true })

    if (!draft.deferDelivery) {
      for (const memberName of membersToWake) void dispatcher.deliverWorkerWakeup(validId, memberName)
      if (shouldNotifyCoordinator) {
        const latest = groupsById.get(validId)
        if (latest && !isPendingReportExhausted(latest) && dispatcher.canFlushPendingReport(latest)) {
          void dispatcher.scheduleCoordinatorReport(validId, COORDINATOR_BATCH_WINDOW_MS)
        }
      }
    }
    return createdPost
  }

  const dispatcher = createWakeDispatcher({
    ctx, getCoordinator, isAlive,
    getGroup, scanPosts,
    updateGroupMeta, updateMember,
    reportLockPath: (id) => join(groupDirOf(id), 'report.lock'),
    wakeupLockPath: (id, name) => join(groupDirOf(id), `wakeup-${name}.lock`),
    resolveMemberLive, getBusyActiveMemberNames,
    onWakeupRecoveryFailed: async (groupId, memberName, fromSeq, toSeq, err) => {
      await appendPost(groupId, {
        from: 'system', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: true, kind: 'blocker', refs: [toSeq],
        body: `Member @${memberName} wakeup recovery retry (#${fromSeq}..#${toSeq}) failed: ${truncateUtf8(ctx.host.redact(errorMessageOf(err)), 4096)}`,
      })
    },
  })

  const projections = createBoardProjections({
    getCoordinator, isStopping: () => stopping,
    getAllGroups: () => [...groupsById.values(), ...Array.from(groupCatalog().recentClosedIds(MAX_INDEX_CLOSED_GROUPS), (id) => groupCatalog().getClosedProjection(id)!)],
    getPosts: (id) => { const g = groupsById.get(id); return g && projectPosts(g) },
    getArchivedMembers: (g) => groupCatalog().page(g), resolveMemberLive,
  })

  const healing = createMemberHealing({
    ctx, getCoordinator, isAlive, logDiagnostic, dispatcher,
    store: { getGroup, scanPosts, updateGroupMeta, updateMember, appendPost, releaseManagedWorker: workerHolds.releaseManagedWorker },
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

  const projectPosts = (group: CollabGroupRecord): BoardPost[] => {
    const posts = new Map<number, BoardPost>()
    const keep = (post: BoardPost | undefined) => { if (post) posts.set(post.seq, post) }
    const first = (query: Parameters<ScanPosts>[1], match: (post: BoardPost) => boolean = () => true) => {
      for (const post of scanPosts(group.id, { ...query, descending: true })) if (match(post)) return post
      return undefined
    }
    keep(first({})); keep(first({ kind: 'done' }))
    for (const m of group.members) {
      const authored = first({ from: m.name })
      keep(authored)
      if (!authored) keep(first({ target: m.name }))
      if (m.worktreeId && !authored?.worktreeSnapshot) keep(first({ from: m.name }, (p) => p.worktreeSnapshot !== undefined))
    }
    return [...posts.values()].sort((a, b) => a.seq - b.seq)
  }

  const flushCoordinatorOrCheckStall = async (group: CollabGroupRecord): Promise<void> => {
    if (!group.coordinatorDetached && dispatcher.canFlushCoordinator(group)) await dispatcher.flushCoordinatorReport(group.id)
    else await healing.checkAndEmitQuiescenceStall(group.id)
  }

  const resetRuntimeMaps = (): void => {
    hydratedFromDisk = false; workerHolds.releaseAll(); groupQueue.clear(); coordCreateQueue.clear()
    groupsById.clear(); pendingCatalog.clear(); pendingRollbacks.clear(); projections.reset()
    board?.close(); board = undefined; catalog?.close(); catalog = undefined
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
      await rm(groupDirOf(groupId), { recursive: true, force: true })
      groupsById.delete(groupId); pendingRollbacks.delete(groupId); groupCatalog().remove(groupId); boardStore().remove(groupId); dispatcher.forgetGroupReportState(groupId)
      purgedCoordinatorId = current.coordinatorConversationId
      return true
    })
    if (purged && purgedCoordinatorId !== undefined) { projections.syncIndex(); projections.forgetCoordinator(purgedCoordinatorId) }
    return purged
  }

  const hydrateFromDisk = async (): Promise<void> => {
    stopping = false; resetRuntimeMaps(); dispatcher.resetWatermarks()
    await mkdir(groupsRootDir(), { recursive: true })
    groupCatalog().resetGroups()
    for await (const entry of await opendir(groupsRootDir())) {
      if (!entry.isDirectory()) continue
      const id = assertGroupId(entry.name)
      await runGroupLocked(id, async () => {
        const { record, compacted } = await loadGroupFromDisk(diskPorts, id, (count, members) => {
          groupCatalog().stageLoaded(id, count, members.map((member) => redactObject(member)))
        })
        if (compacted) {
          groupCatalog().promoteLoaded(id)
          for (const member of record.members) {
            if (groupCatalog().findMember(record, member.name)) throw swarmError('swarm_doc_corrupt', `协作组 '${id}' 含重复成员名 '${member.name}'`, 500)
          }
        }
        if (record.status === 'active') await boardStore().recover(id, record.headSeq, boardPathOf(id), logDiagnostic)
        const detached = record.status === 'active' && !record.coordinatorDetached && !getCoordinator().readConversationOrUndefined(record.coordinatorConversationId)
        if (compacted || detached || record.members.some((m) => m.lifecycle === 'archived')) {
          if (detached) { record.coordinatorDetached = true; record.updatedAt = Date.now() }
          await persistMetaLocked(record)
        } else {
          groupCatalog().stageArchive(id, record.archivedMemberCount ?? 0, [])
          groupCatalog().put(record)
          if (record.status === 'active') groupsById.set(id, record)
        }
      })
    }
    hydratedFromDisk = true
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
          if (hasPendingDeliverableWakeup(m) || m.inflightWakeup !== undefined || m.inflightNudge !== undefined || m.lastWakeCompletionSeq !== undefined || (m.lastWakeTaskSeq !== undefined && (m.lastPostSeq ?? 0) < m.lastWakeTaskSeq)) {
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
      for (const g of [...groupsById.values()]) { if (!isAlive()) return; if (g.status === 'active') await healing.prepareGroupRecovery(g.id) }
      if (!isAlive()) return
      await reconcileOrphanWorktreeHolds(ctx, groupsById.values(), logDiagnostic)
      for (const g of [...groupsById.values()]) { if (!isAlive()) return; if (g.status === 'active') await healing.reconcileSingleRecoveredGroup(g.id) }
      const reconcileWorkerErrorAcks = async (id: string): Promise<void> => {
        try { await acknowledgeArchivedWorkerErrors(id) }
        catch (err) { if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`协作组 '${id}' 确认归档成员错误失败`, err) }
      }
      for (const g of [...groupsById.values()]) {
        if (!isAlive()) return
        await reconcileWorkerErrorAcks(g.id)
        if (isGroupOrphaned(g)) await purgeOrphanGroupIfEligible(g.id)
      }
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
      repairCatalog()
      const after = afterId === undefined ? undefined : getGroup(assertGroupId(afterId))
      if (afterId !== undefined && !after) throw groupNotFoundError(afterId)
      for (const id of groupCatalog().ids(after)) { const group = getGroup(id); if (group) yield group }
    },
    getGroup, findMember, admitPost, acknowledgeArchivedWorkerErrors,
    findActiveGroupByCoordinator, findGroupByParticipant, findWorkerMember, findLatestGroupForConversation,
    scanPosts, findPostByKey, prepareBoardRead,

    buildBoardView(groupId, archivedBefore): BoardViewDoc {
      const validId = assertGroupId(groupId)
      const group = getGroup(validId)
      if (!group) throw groupNotFoundError(validId)
      const cfg = getCoordinator().getConfig(), posts: BoardPost[] = []
      let bytes = 0
      for (const post of archivedBefore === undefined ? scanPosts(group.id, { descending: true }) : []) {
        posts.push(post); bytes += Buffer.byteLength(JSON.stringify(post))
        if (posts.length >= cfg.boardPreviewLimit || bytes >= 256 * 1024) break
      }
      const archive = groupCatalog().page(group, archivedBefore)
      const { view } = synthesizeBoardView({ group, posts: posts.reverse(), headlinePosts: group.status === 'active' ? projectPosts(group) : [], archivedMembers: archive.members,
        nextArchivedBefore: archive.next, previewLimit: cfg.boardPreviewLimit, maxWorkersPerGroup: cfg.maxWorkersPerGroup, resolveMemberLive })
      for (const member of view.members) {
        if (member.lifecycle !== 'active' || member.liveState !== 'idle') continue
        const paused = countPausedUnreadWakeups(member, scanPosts(group.id, { sinceSeq: member.readCursorSeq, target: member.name }), group.headSeq)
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
          if (input.createKey !== undefined && existing.createKey === input.createKey) return existing
          throw swarmError('swarm_group_already_active', `会话 #${input.coordinatorConversationId} 已存在活跃协作组 '${existing.id}'（同会话限 1 个活跃组）`, 409, { conversationId: input.coordinatorConversationId, groupId: existing.id })
        }
        const now = Date.now(), groupId = generateGroupId()
        const record: CollabGroupRecord = {
          id: groupId, title: input.title.trim(), coordinatorConversationId: input.coordinatorConversationId,
          status: 'active', members: [], headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0, createdAt: now, updatedAt: now,
          ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
          ...(input.createKey !== undefined ? { createKey: input.createKey } : {}),
        }
        const saved = await runGroupLocked(groupId, () => persistMetaLocked(record), 1024 + 2 * (record.title.length + (record.objective?.length ?? 0)))
        syncCoordinatorProjectionSafely(saved.coordinatorConversationId, { syncIndex: true })
        return saved
      }))
    },

    updateGroup: (groupId, patch) => mutateGroup(groupId, (draft) => {
      if (draft.status !== 'active') throw groupClosedError(draft.id, '已结单，无法修改')
      if (patch.title !== undefined) { const t = patch.title.trim(); if (!t) throw swarmError('validation_error', 'title 不能为空', 400); draft.title = t }
      if (patch.objective !== undefined) { const obj = patch.objective.trim(); if (obj) draft.objective = obj; else delete draft.objective }
      draft.updatedAt = Date.now()
      return { group: draft, result: draft }
    }),

    async addMemberWithBrief(groupId, memberInit, briefPrompt, options) {
      const validId = assertGroupId(groupId), wake = options?.wake !== false
      assertBoardBodySize(briefPrompt)
      const added = await runGroupLocked(validId, async () => {
        const current = getGroup(validId)
        if (!current) throw groupNotFoundError(validId)
        if (memberInit.dispatchKey !== undefined) {
          const candidate = findMember(current, memberInit.name)
          const existingM = candidate?.dispatchKey === memberInit.dispatchKey ? candidate : undefined
          if (existingM) {
            const existingP = findMemberBrief(scanPosts, current, existingM)
            if (existingP) return { group: current, member: existingM, post: existingP, replayed: true }
          }
        }
        if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法招募新成员')

        if (findMember(current, memberInit.name)) throw swarmError('swarm_member_conflict', `协作组 '${validId}' 中成员名 '${memberInit.name}' 已被占用`, 409)

        const next = structuredClone(current), now = Date.now(), seq = next.headSeq + 1
        // Standby members (`wake: false`) keep `readCursorSeq = pendingWakeupSeq = current.headSeq` so their initial brief stays unread until first wakeup.
        const memberState: GroupMemberState = wake
          ? { ...memberInit, briefPostSeq: seq, readCursorSeq: current.headSeq, pendingWakeupSeq: seq, lastWakeTaskSeq: seq }
          : { ...memberInit, briefPostSeq: seq, readCursorSeq: current.headSeq, pendingWakeupSeq: current.headSeq }
        next.members.push(memberState)
        const post = assertBoardPost(redactObject<BoardPost>({
          seq, groupId: validId, from: 'coordinator', to: [memberState.name], resolvedTargets: [memberState.name],
          wake, kind: 'brief', refs: [], body: briefPrompt, createdAt: now,
        }))
        delete next.peerHopsSinceCoordinator; next.headSeq = seq; next.updatedAt = now
        const savedGroup = await appendPostAndPersistMetaLocked(diskPorts, validId, post, next)
        return { group: savedGroup, member: savedGroup.members.find((m) => m.name === memberState.name) ?? memberState, post, replayed: false }
      }, 2048 + 2 * briefPrompt.length)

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
