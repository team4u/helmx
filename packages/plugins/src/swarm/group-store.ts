/** Swarm runtime. Publish active state and release stale holds only after SQLite commits. */
import type { HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  COORDINATOR_BATCH_WINDOW_MS, assertGroupId, groupClosedError, groupNotFoundError, findActiveMember,
  hasPendingDeliverableWakeup, isLifecycleTeardownError, isStateSeqConflictError, isStatusActiveRun,
  memberRuntimeKeyOf, normalizeThinkingLevel, swarmError,
  type BoardPost, type BoardViewDoc, type CollabGroupRecord, type RecordBlocker,
  type CollabGroupRuntime, type GroupMemberState, type MemberLiveSnapshot, type MemberRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import { guardMember, postReader, readableMember } from './access.js'
import { isWorkerBusy } from './actions-group.js'
import { findMemberBrief, synthesizeBoardView } from './board-router.js'
import { assertPostParticipants, createBoardBatch, replayDeliveryEffects, type DeliveryEffects } from './board-write.js'
import { hasUnresolvedTask, reconcileOrphanConversations, reconcileOrphanWorktreeHolds } from './recovery.js'
import { isIgnorableWorktreeError, releaseWorktreeHold } from './worktree-bridge.js'
import { createBoardProjections } from './projections.js'
import { createMemberHealing } from './member-healing.js'
import { createGroupRepository } from './group-repository.js'
import type { ScanPosts } from './board-storage.js'
import { assertBoardBodySize, createSwarmAdmission, postAdmissionBytes } from './admission.js'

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

export function createCollabGroupRuntime(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator, isDispatching: (id: string, name: string) => boolean): CollabGroupRuntime {
  let stopTask: Promise<void> | undefined
  let lifecycle = 0
  let hydratedFromDisk = false
  const isStopping = () => stopTask !== undefined
  const isAlive = (): boolean => { const c = getCoordinator(); return !isStopping() && c.isActive() && !c.isShutdown() && !ctx.host.isClosing }
  const logDiagnostic = (msg: string): void => console.error(`[swarm] ${ctx.host.redact(msg)}`)
  const redact = (text: string) => ctx.host.redact(text)
  const repository = createGroupRepository(ctx, getCoordinator, isStopping, id => dispatcher.forgetCoordReportCompletion(id))
  const { active: groupsById, catalog: groupCatalog, board, lockKey, getGroup, withGroup, findActiveGroupByCoordinator } = repository
  const findMember = (group: CollabGroupRecord, target: string | number) =>
    group.members.find((m) => (typeof target === 'string' ? m.name : m.conversationId) === target) ?? groupCatalog().findMember(group, target)
  const scanPosts: ScanPosts = (id, scan) => board().scan(id, getGroup(id)?.headSeq ?? 0, scan)
  const countPausedWakeups: CollabGroupRuntime['countPausedWakeups'] = (group, member) => {
    if (member.lifecycle !== 'active' || member.pendingWakeupSeq > member.readCursorSeq || group.headSeq <= member.readCursorSeq) return 0
    return board().countWakeups(group.id, member.name, member.readCursorSeq, group.headSeq)
  }
  const findPostByKey = (id: string, key: string) => board().findByKey(id, ctx.host.redact(key))
  const admitPost = createSwarmAdmission({ count: 128, bytes: 8 * 1024 * 1024, groupCount: 24, groupBytes: 1024 * 1024 })
  const resolveMemberLive = (member: GroupMemberState): MemberLiveSnapshot => resolveMemberLiveSnapshot(getCoordinator(), member)
  const getBusyActiveMemberNames = (group: CollabGroupRecord, excludeMemberKey?: MemberRuntimeKey): Set<string> =>
    collectBusyActiveMemberNames(group, getCoordinator(), excludeMemberKey)

  const syncCoordinatorProjectionSafely = (coordinatorConversationId: number, options?: { syncIndex?: boolean }): void => {
    try {
      if (options?.syncIndex) projections.syncIndex()
      projections.syncCoordinatorProjection(coordinatorConversationId)
    } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`同步协作组投影失败（主控会话 #${coordinatorConversationId}）`, err)
    }
  }

  // Run outside the write lock. Delivery records its intent through the same queue.
  const publish = (group: CollabGroupRecord, effects?: DeliveryEffects) => {
    syncCoordinatorProjectionSafely(group.coordinatorConversationId, { syncIndex: true })
    if (!effects || isStopping()) return
    for (const name of effects.membersToWake) void dispatcher.deliverWorkerWakeup(group.id, name)
    const latest = effects.shouldNotifyCoordinator ? groupsById.get(group.id) : undefined
    if (latest && dispatcher.canFlushPendingReport(latest)) void dispatcher.scheduleCoordinatorReport(group.id, COORDINATOR_BATCH_WINDOW_MS)
  }

  const updateGroupMeta: CollabGroupRuntime['updateGroupMeta'] = async (id, update) => {
    const result = await withGroup(assertGroupId(id), async (current, save) => {
      const batch = createBoardBatch(current, redact)
      const blockers: Parameters<RecordBlocker>[] = []
      if (await update(batch.group, (...args) => { blockers.push(args) }) === false) return
      // Recovery must never see a cleared task without the alert explaining its failure.
      for (const args of blockers) batch.block(...args)
      return { group: save(batch.group, batch.posts), effects: batch.effects }
    })
    if (!result) return false
    publish(result.group, result.effects)
    return true
  }

  const updateMember: CollabGroupRuntime['updateMember'] = (groupId, member, update) => updateGroupMeta(groupId, (group, block) => {
    const target = findActiveMember(group, member.name)
    return target?.conversationId === member.conversationId ? update(target, block) : false
  })

  const acknowledgeArchivedWorkerErrors = async (groupId: string): Promise<void> => {
    if (getGroup(groupId)?.pendingWorkerErrorAcks === undefined) return
    await repository.ifPresent(groupId, async (current, save) => {
      const pending = current.pendingWorkerErrorAcks
      if (pending === undefined) return
      const coord = getCoordinator()
      const ids = pending === 'all' ? groupCatalog().archivedConversationIds(current) : pending
      for (const id of ids) {
        const archived = groupCatalog().findMember(current, id)
        if (archived?.archivedFailureTaskId === undefined) continue
        guardMember(ctx.host, current.id, archived, 'manage', 'write')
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
      save(next)
    })
  }

  const appendPost: CollabGroupRuntime['appendPost'] = async (groupId, draft) => {
    const validId = assertGroupId(groupId)
    const bytes = postAdmissionBytes(draft) + (draft.worktreeSnapshot ? Buffer.byteLength(JSON.stringify(draft.worktreeSnapshot)) : 0)
    const result = await withGroup(validId, async (current, save) => {
      draft.assertBeforeCommit?.()
      if (draft.idempotencyKey !== undefined) {
        const post = findPostByKey(validId, draft.idempotencyKey)
        if (post) return { group: current, post, effects: replayDeliveryEffects(current, post) }
      }
      assertPostParticipants(current, draft)
      const batch = createBoardBatch(current, redact)
      const post = batch.append(draft, getCoordinator().getConfig().maxPeerHopsWithoutCoordinator)
      return { group: save(batch.group, batch.posts), post, effects: batch.effects }
    }, bytes)
    publish(result.group, draft.deferDelivery ? undefined : result.effects)
    return result.post
  }

  const healing = createMemberHealing({
    ctx, getCoordinator, isAlive, logDiagnostic,
    getGroup, scanPosts, countPausedWakeups, updateGroupMeta, updateMember, appendPost,
    delegation: (groupId, seq) => board().delegation(groupId, seq),
    reportLockPath: (id) => lockKey(id, 'report'),
    wakeupLockPath: (id, name) => lockKey(id, `wakeup-${name}`),
    resolveMemberLive, getBusyActiveMemberNames,
  })

  const { dispatcher } = healing
  const projections = createBoardProjections({
    getCoordinator, isStopping,
    getActiveGroups: () => groupsById.values(),
    getRecentClosedGroups: (limit) => groupCatalog().recentClosedProjections(limit),
    getPosts: (id) => { const g = groupsById.get(id); return g && projectPosts(g, 'projection') },
    getArchivedMembers: (g) => groupCatalog().page(g), resolveMemberLive,
  })

  const findGroupByParticipant = (id: number) => {
    for (const g of groupsById.values()) {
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
      if (m.worktreeId && !authored?.worktreeSnapshot) keep(board().latestSnapshot(group.id, m.name))
    }
    return [...posts.values()].sort((a, b) => a.seq - b.seq)
  }

  const flushCoordinatorOrCheckStall = async (group: CollabGroupRecord): Promise<void> => {
    if (!group.coordinatorDetached && dispatcher.canFlushCoordinator(group)) await dispatcher.flushCoordinatorReport(group.id)
    else await healing.checkAndEmitQuiescenceStall(group.id)
  }

  // Queue drains consume their pending entries. Concurrent stops must share the same drain.
  const drainAndClose = (): Promise<void> => stopTask ??= Promise.resolve().then(async () => {
    await dispatcher.drain()
    await repository.drain()
    hydratedFromDisk = false
    repository.close()
    projections.reset()
  })

  const stopAndClear = () => {
    lifecycle++
    return drainAndClose()
  }

  const isGroupOrphaned = (group: CollabGroupRecord): boolean => {
    const coord = getCoordinator()
    if (coord.readConversationOrUndefined(group.coordinatorConversationId) || group.members.some((m) => coord.readConversationOrUndefined(m.conversationId))) return false
    for (const id of groupCatalog().archivedConversationIds(group)) if (coord.readConversationOrUndefined(id)) return false
    return true
  }

  const releaseOrphanWorktrees = async (group: CollabGroupRecord): Promise<void> => {
    if (group.status === 'active') {
      for (const m of group.members) {
        if (m.worktreeId === undefined) continue
        try { await releaseWorktreeHold(ctx, group.id, m.name, m.worktreeId) } catch (err) {
          if (!isIgnorableWorktreeError(err)) logDiagnostic(`回收孤儿协作组 '${group.id}' 时释放成员 @${m.name} worktree 持有锁失败：${errorMessageOf(err)}`)
        }
      }
    }
    if (group.retainedWorktrees?.length) {
      const hints = group.retainedWorktrees.map((w) => `@${w.memberName}:${w.branch}(${w.path})`).join(', ')
      logDiagnostic(`清理全员已删孤儿协作组 '${group.id}'（含未合并保留 worktree 线索：${hints}）`)
    }
  }

  const purgeOrphanGroupIfEligible = async (group: CollabGroupRecord): Promise<boolean> => {
    if (isStopping() || !isGroupOrphaned(group)) return false
    const purged = await repository.removeIf(group.id, current =>
      isGroupOrphaned(current) && !current.members.some(m => dispatcher.hasInflightWakeup(current.id, m.name)), releaseOrphanWorktrees)
    if (purged) publish(purged)
    return !!purged
  }

  // Resume by ID after each await, without holding a SQLite cursor across cleanup or shutdown.
  function* storedGroups(next: (after: string) => string | undefined) {
    let after = ''
    while (isAlive()) {
      const id = next(after)
      if (id === undefined) return
      after = id
      const group = getGroup(id)
      if (group) yield group
    }
  }

  const hydrateFromDisk = async (): Promise<void> => {
    const loading = ++lifecycle
    if (stopTask || repository.isOpen()) await drainAndClose()
    // A later stop can share this drain, but must still cancel the pending reopen.
    if (loading !== lifecycle) return
    stopTask = undefined
    try {
      repository.hydrate()
      hydratedFromDisk = true
    } catch (error) {
      await stopAndClear()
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
      if (!hydratedFromDisk) await hydrateFromDisk()
      if (isStopping()) return
      hydratedFromDisk = false
      try {
        repository.acquireWorkerHolds()
        projections.syncIndex()
        projections.syncProjections()
      } catch (error) {
        await stopAndClear()
        throw error
      }
    },

    async reconcileOrphansOnBoot() { if (!isStopping()) await reconcileOrphanConversations(ctx, groupsById.values()) },

    async reconcileRecoveredGroups() {
      if (!isAlive()) return
      await forEachLiveGroup((group) => healing.prepareGroupRecovery(group.id))
      if (!isAlive()) return
      try {
        await reconcileOrphanWorktreeHolds(ctx, groupsById, isDispatching, logDiagnostic, isAlive)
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
        await purgeOrphanGroupIfEligible(group)
      })
      for (const group of storedGroups(after => groupCatalog().nextClosedId(after))) {
        if (!await purgeOrphanGroupIfEligible(group) && group.pendingWorkerErrorAcks !== undefined && isAlive()) {
          await reconcileWorkerErrorAcks(group.id)
        }
      }
      projections.syncProjections()
    },

    stopAndClear,

    liveTaskLabels: () => dispatcher.liveTaskLabels(),
    inUseItems: () => [...groupsById.values()].map((g) => ({ kind: 'swarm_group', id: g.id, label: `Active swarm collaboration group "${g.title}" (${g.id})` })),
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
      const visible = (m: GroupMemberState) => readableMember(ctx.host, group.id, m)
      const archive = groupCatalog().page(group, archivedBefore)
      const retainedWorktrees = group.retainedWorktrees?.filter(tree => {
        const member = findMember(group, tree.memberName)
        return member && visible(member)
      })
      const view = synthesizeBoardView({
        isBusy: (member, status) => isWorkerBusy(getCoordinator(), member, status, group.id),
        group: { ...group, members: group.members.filter(visible), retainedWorktrees },
        posts: group.status === 'active' ? projectPosts(group, 'status').filter(postReader(ctx.host, group, findMember)) : [],
        archivedMembers: archive.members.filter(visible), nextArchivedBefore: archive.next,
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
      if (isStopping()) return
      const affected = new Set<number>()
      for (const g of groupsById.values()) if (g.coordinatorConversationId === id || g.members.some((m) => m.conversationId === id)) affected.add(g.coordinatorConversationId)
      for (const coordId of affected) syncCoordinatorProjectionSafely(coordId)
      // Approvals outside a running turn can clear without a turn_settled event.
      const group = findActiveGroupByCoordinator(id)
      if (group && !group.inflightReport && (group.coordinatorPendingSeq > group.coordinatorNotifiedSeq || group.lastReportHadActiveWorkers) &&
          getCoordinator().readConversationOrUndefined(id)?.status !== 'blocked' && dispatcher.canFlushCoordinator(group)) {
        void dispatcher.scheduleCoordinatorReport(group.id, COORDINATOR_BATCH_WINDOW_MS)
      }
    },

    async onConversationDeleted(id: number) {
      if (isStopping()) return
      for (const g of groupsById.values()) {
        if (g.coordinatorConversationId === id) {
          if (!g.coordinatorDetached) await updateGroupMeta(g.id, (draft) => {
            if (draft.status !== 'active' || draft.coordinatorDetached) return false
            draft.coordinatorDetached = true
            draft.updatedAt = Date.now()
          })
        } else if (g.members.some((m) => m.conversationId === id && m.lifecycle === 'active')) {
          await healing.reconcileDeletedWorker(g.id, id)
        }
      }
      for (const group of storedGroups(after => groupCatalog().nextRelatedId(id, after))) {
        if (!await purgeOrphanGroupIfEligible(group) && group.status === 'active') syncCoordinatorProjectionSafely(group.coordinatorConversationId)
      }
      projections.forgetCoordinator(id)
    },

    createGroup: input => repository.createGroup(input, publish),

    async updateGroup(groupId, patch) {
      await updateGroupMeta(groupId, (draft) => {
        patch.assertBeforeCommit?.()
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
      const added = await withGroup(validId, async (current, save) => {
        options?.assertBeforeCommit?.()
        const existing = findMember(current, memberInit.name)
        if (existing && memberInit.dispatchKey !== undefined && existing.dispatchKey === redact(memberInit.dispatchKey)) {
          const post = findMemberBrief(scanPosts, current, existing)
          if (post) return { group: current, member: existing, post, replayed: true }
        }
        if (current.status !== 'active') throw groupClosedError(validId, '已结单，无法招募新成员')
        if (existing) throw swarmError('swarm_member_conflict', `协作组 '${validId}' 中成员名 '${memberInit.name}' 已被占用`, 409)

        const batch = createBoardBatch(current, redact)
        const { member, post } = batch.addMember(memberInit, briefPrompt, wake, options?.from)
        const group = save(batch.group, batch.posts)
        return { group, member: group.members.find(m => m.conversationId === member.conversationId) ?? member, post, replayed: false }
      }, 2048 + 2 * briefPrompt.length)

      publish(added.group)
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
      if (!group || group.coordinatorDetached) return
      await flushCoordinatorOrCheckStall(group)
    },
  }
}
