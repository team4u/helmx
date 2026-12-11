import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import {
  HelmxError, agentTypeSyntaxError, assertDirectoryOnEnv, assertProfileId, parseModelTierRef,
  type ConversationSummary, type HelmxPluginContext,
} from '@helmx/protocol'
import type { AcquireWorktreeResult, SwarmMemberDriverCapability } from '../contracts.js'
import { assertWorkerConversationId, assertWorkerCwd, assertWorkerNodeId, recentEntrySummaries } from '../entry-text.js'
import {
  ARCHIVED_WORKER_TAG, SWARM_PLUGIN_ID, WORKER_TAG,
  assertGroupId, assertMemberName, formatSwarmMemberPrincipal, groupClosedError, isExternalMember, memberDisplayRef,
  normalizeThinkingLevel, parseSwarmMemberPrincipal, setConversationTags, swarmError,
  type CollabGroupRecord, type GroupMemberState, type MemberRuntimeSummary, type RetainedWorktreeInfo,
  type SwarmCoordinator, type UncleanedWorktreeInfo, type WorkerAccess, type WorkerIsolation,
} from './contracts.js'
import {
  parseNamespacedAgentModelRef,
  resolveExternalDriverForModel,
  resolveTierModelRef,
  synthesizeExternalAllowActions,
} from './driver-bridge.js'
import { activeSwarmGroupWorkerSection } from './hooks.js'
import {
  abortAndWaitForWorkerSettled, archiveMemberDraft, assertCoordinatorAuthority, buildWorkerCapacity,
  computeActiveStallWatermark, createSwarmDispatchGuard, isWorkerBusy, resolveCoordinatorGroup,
  type DispatchWorkerResult, type SwarmDispatchGuard,
} from './actions-group.js'
import { countPausedUnreadWakeups } from './board-router.js'
import {
  WORKTREE_PLUGIN_ID, checkMemberWorktree, cleanupManagedWorktree, releaseWorktreeHold, settleMemberWorktree,
} from './worktree-bridge.js'
import type {
  AbortWorkerResult, ArchiveWorkerInput, DispatchInput, InspectWorkerResult, SwitchModelInput, SwitchModelResult, WorkerIdInput,
} from './action-schemas.js'

export type { DispatchInput, InspectWorkerResult }

function optNonEmptyStr(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new HelmxError('validation_error', `${field} 必须是非空字符串`, 400, {})
  return value.trim()
}

function assertRestrictedNodeMatch(coordConvId: number, coordNodeId: string, resolvedNodeId: string, requestedNodeId?: string): void {
  if (resolvedNodeId === coordNodeId) return
  throw swarmError(
    'path_outside_workspace',
    `path_outside_workspace: resolved spawn target node '${resolvedNodeId}' differs from coordinator conversation node '${coordNodeId}'; this conversation is restricted to its working directory (Profile.restrictToCwd)`,
    403,
    { coordinatorConversationId: coordConvId, resolvedNodeId, coordinatorNodeId: coordNodeId, ...(requestedNodeId ? { requestedNodeId } : {}) },
  )
}

export function createWorkerHandlers(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  dispatchGuard: SwarmDispatchGuard = createSwarmDispatchGuard(),
) {
  const { getConfig, readConversationOrUndefined, readMemberRuntime, drivers, reportError, enqueueDispatch, track, groups } = coordinator

  const ensureArchivedTag = async (id: number | undefined): Promise<void> => {
    if (id === undefined) return
    const cur = readConversationOrUndefined(id)
    if (cur?.tags.includes(WORKER_TAG)) await setConversationTags(ctx, cur, ARCHIVED_WORKER_TAG, [WORKER_TAG])
  }

  const assertNotBusy = (
    groupId: string,
    m: Pick<GroupMemberState, 'name' | 'driver' | 'conversationId' | 'agentType' | 'executionId'>,
    s: MemberRuntimeSummary | undefined,
    msg: string,
  ): void => {
    if (s && isWorkerBusy(coordinator, m, s.status, groupId)) {
      throw swarmError('swarm_worker_busy', msg, 409, {
        ...(m.conversationId !== undefined ? { workerConversationId: m.conversationId } : {}),
        ...(m.executionId !== undefined ? { executionId: m.executionId } : {}),
        name: m.name,
        status: s.status,
      })
    }
  }

  const resolveTargetWorker = (
    input: { workerConversationId?: number; groupId?: string; name?: string },
    callerConvId: number | undefined,
    callerPrincipal?: string,
  ): { group: CollabGroupRecord; member: GroupMemberState; workerConversationId?: number } => {
    const hasId = input.workerConversationId !== undefined
    const hasName = Boolean(input.name?.trim())
    if (!hasId && !hasName) throw new HelmxError('validation_error', '必须指定 workerConversationId 或成员名 name', 400, {})
    const parsedPrincipal = callerPrincipal !== undefined ? parseSwarmMemberPrincipal(callerPrincipal) : undefined
    if (hasName) {
      const name = assertMemberName(input.name)
      const explicitGroupId = input.groupId?.trim() ? assertGroupId(input.groupId) : undefined
      const group = explicitGroupId
        ? groups.getGroup(explicitGroupId)
        : parsedPrincipal !== undefined
          ? groups.getGroup(parsedPrincipal.groupId)
          : callerConvId !== undefined ? groups.findLatestGroupForConversation(callerConvId) : undefined
      if (!group) throw swarmError('swarm_group_not_found', '未找到目标协作组', 404)
      const member = group.members.find((m) => m.name === name)
      if (!member) throw swarmError('swarm_unknown_target', `协作组 '${group.id}' 中不存在成员 '${name}'`, 404, { groupId: group.id, name })
      if (hasId) {
        const expectedId = assertWorkerConversationId(input.workerConversationId)
        if (member.conversationId === undefined || expectedId !== member.conversationId) {
          throw new HelmxError('validation_error', 'workerConversationId 与 name 指向不同成员或目标为外部成员', 400, {})
        }
      }
      return { group, member, ...(member.conversationId !== undefined ? { workerConversationId: member.conversationId } : {}) }
    }
    const workerId = assertWorkerConversationId(input.workerConversationId)
    const targetGroupId = input.groupId?.trim() ? assertGroupId(input.groupId) : undefined
    for (const g of groups.listGroups()) {
      if (targetGroupId && g.id !== targetGroupId) continue
      const m = g.members.find((i) => i.conversationId === workerId)
      if (m) return { group: g, member: m, workerConversationId: workerId }
    }
    throw swarmError('not_found', `会话 #${workerId} 不是 ${SWARM_PLUGIN_ID} 登记的协作组成员`, 404, { workerConversationId: workerId })
  }

  const dispatchWorker = async (
    input: DispatchInput,
    conversationId: number | undefined,
    signal?: AbortSignal,
    idempotencyKey?: string,
    callerPrincipal?: string,
  ): Promise<DispatchWorkerResult> => {
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) {
      throw new HelmxError('validation_error', 'dispatch_worker 需要 prompt（非空文本）', 400, {})
    }
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, true, callerPrincipal)
    const memberName = assertMemberName(input.name)
    const access: WorkerAccess = input.access ?? 'readwrite'
    if (access !== 'readwrite' && access !== 'readonly') {
      throw new HelmxError('validation_error', `access 非法（期望 readwrite | readonly，收到：${String(access)}）`, 400, {})
    }
    const isolation: WorkerIsolation = input.isolation ?? 'inherit'
    if (isolation !== 'inherit' && isolation !== 'worktree') {
      throw new HelmxError('validation_error', `isolation 非法（期望 inherit | worktree，收到：${String(isolation)}）`, 400, {})
    }

    let rawAgentType: string | undefined
    if (input.agentType !== undefined) {
      if (typeof input.agentType !== 'string') {
        throw new HelmxError('validation_error', `agentType 必须是字符串（收到：${typeof input.agentType}）`, 400, { agentType: input.agentType })
      }
      const trimmed = input.agentType.trim()
      const syntaxErr = agentTypeSyntaxError(trimmed)
      if (syntaxErr !== undefined) {
        throw new HelmxError('validation_error', syntaxErr, 400, { agentType: input.agentType })
      }
      if (trimmed.startsWith('acp:')) {
        throw new HelmxError(
          'validation_error',
          `agentType '${trimmed}' 已废弃；请改用 model: 'acp/${trimmed.slice(4)}/<modelId>' 或对应 'tier/<id>' 路由外部 ACP 成员`,
          400,
          { agentType: trimmed },
        )
      }
      if (trimmed !== '') rawAgentType = trimmed
    }
    const explicitExternalAgentType = rawAgentType !== undefined && rawAgentType.includes(':') ? rawAgentType : undefined

    if (input.wake !== undefined && typeof input.wake !== 'boolean') {
      throw new HelmxError('validation_error', `wake 必须是布尔值（收到：${String(input.wake)}）`, 400, {})
    }
    const wake = input.wake ?? true

    if (explicitExternalAgentType !== undefined) {
      if (input.forkFrom !== undefined || input.forkEntryId !== undefined) {
        throw swarmError(
          'unsupported_runtime',
          `外部运行时 '${explicitExternalAgentType}' 不支持跨引擎 forkFrom / forkEntryId 派工`,
          400,
          { agentType: explicitExternalAgentType },
        )
      }
    } else if (input.forkEntryId !== undefined && input.forkFrom === undefined) {
      throw new HelmxError('validation_error', '指定 forkEntryId 时必须同时指定 forkFrom', 400, {})
    }

    let sourceConvId: number | undefined
    if (input.forkFrom !== undefined) {
      const token = input.forkFrom.trim()
      if (token === 'coordinator') {
        sourceConvId = group.coordinatorConversationId
      } else {
        const peer = group.members.find((m) => m.name === (token.startsWith('@') ? token.slice(1) : token))
        if (!peer) throw swarmError('swarm_unknown_target', `forkFrom 目标成员 '${token}' 不存在`, 404, { groupId: group.id, forkFrom: token })
        if (isExternalMember(peer) || peer.conversationId === undefined) {
          throw swarmError(
            'unsupported_runtime',
            `无法从外部运行时成员 '@${peer.name}' (${memberDisplayRef(peer)}) 分叉原生会话`,
            400,
            { groupId: group.id, forkFrom: token, ...(peer.agentType ? { agentType: peer.agentType } : {}) },
          )
        }
        sourceConvId = peer.conversationId
      }
    }

    const sourceSummary = sourceConvId !== undefined ? readConversationOrUndefined(sourceConvId) : undefined
    const coordSummary = readConversationOrUndefined(group.coordinatorConversationId)
    let targetProfile = sourceSummary?.profileId ?? coordSummary?.profileId ?? 'assistant'
    if (input.profileId !== undefined) {
      if (typeof input.profileId !== 'string') throw new HelmxError('validation_error', 'profileId 必须是字符串', 400, {})
      assertProfileId(input.profileId)
      targetProfile = input.profileId
    } else if (explicitExternalAgentType === undefined && rawAgentType !== undefined) {
      targetProfile = rawAgentType
    }
    const profileRecord = await ctx.host.profiles.get(targetProfile)
    if (!profileRecord) throw new HelmxError('validation_error', `Profile 不存在：${targetProfile}`, 400, { profileId: targetProfile })

    const requestedNodeId = input.nodeId === undefined ? undefined : assertWorkerNodeId(input.nodeId)
    const requestedCwd = input.cwd === undefined ? undefined : assertWorkerCwd(input.cwd)
    const model = input.model?.trim() || undefined
    const effort = input.effort?.trim() || undefined

    const modelDriverMatch =
      explicitExternalAgentType === undefined
        ? await resolveExternalDriverForModel(ctx, drivers, {
            ...(model !== undefined ? { explicitModel: model } : {}),
            ...(profileRecord.model !== undefined ? { profileModel: profileRecord.model } : {}),
            ...(sourceSummary?.model !== undefined ? { forkSourceModel: sourceSummary.model } : {}),
          })
        : undefined
    const effectiveExternalAgentType = explicitExternalAgentType ?? modelDriverMatch?.agentType
    const isExternal = effectiveExternalAgentType !== undefined
    if (isExternal && (input.forkFrom !== undefined || input.forkEntryId !== undefined)) {
      throw swarmError(
        'unsupported_runtime',
        `外部运行时 '${effectiveExternalAgentType}' 不支持跨引擎 forkFrom / forkEntryId 派工`,
        400,
        {
          agentType: effectiveExternalAgentType,
          ...(modelDriverMatch !== undefined ? { model: modelDriverMatch.canonicalModel } : {}),
        },
      )
    }
    const externalDriver =
      explicitExternalAgentType !== undefined
        ? drivers.requireDriver(explicitExternalAgentType)
        : modelDriverMatch?.driver
    const externalSpawnModel =
      modelDriverMatch !== undefined ? modelDriverMatch.driverModel : model
    const externalSpawnEffort = effort ?? modelDriverMatch?.tierThinkingLevel

    type Admission =
      | { kind: 'cached'; result: DispatchWorkerResult }
      | { kind: 'join'; promise: Promise<DispatchWorkerResult> }
      | { kind: 'run'; groupId: string; groupTitle: string; coordinatorConversationId: number; resolveGate: (r: DispatchWorkerResult) => void; rejectGate: (e: unknown) => void; releaseReservation: () => void }

    const admission = await enqueueDispatch<Admission>(`group:${group.id}`, async () => {
      const fresh = groups.getGroup(group.id)
      if (!fresh || fresh.status !== 'active' || dispatchGuard.isClosing(group.id)) throw groupClosedError(group.id, '已不可用或已结单')
      const existing = fresh.members.find((m) => m.name === memberName)
      if (existing) {
        if (idempotencyKey && existing.dispatchKey === idempotencyKey) {
          const allPosts = groups.getPosts(fresh.id)
          const briefPost =
            (existing.briefPostSeq !== undefined ? allPosts.find((p) => p.seq === existing.briefPostSeq) : undefined) ??
            allPosts.find((p) => p.kind === 'brief' && p.to.includes(existing.name))
          const postSeq = existing.briefPostSeq ?? briefPost?.seq ?? existing.lastWakeTaskSeq ?? fresh.headSeq
          return {
            kind: 'cached',
            result: {
              ...(existing.conversationId !== undefined ? { workerConversationId: existing.conversationId } : {}),
              ...(existing.driver !== undefined ? { driver: existing.driver } : {}),
              ...(existing.agentType !== undefined ? { agentType: existing.agentType } : {}),
              ...(existing.executionId !== undefined ? { executionId: existing.executionId } : {}),
              groupId: fresh.id, name: existing.name,
              ...(existing.worktreeId ? { worktreeId: existing.worktreeId } : {}),
              postSeq, wake: briefPost?.wake ?? true,
              ...buildWorkerCapacity(fresh.members, getConfig().maxWorkersPerGroup),
            },
          }
        }
        throw swarmError('swarm_member_conflict', `协作组 '${fresh.id}' 中成员名 '${memberName}' 已被占用`, 409, { groupId: fresh.id, name: memberName })
      }
      if (idempotencyKey) {
        const inflight = dispatchGuard.getPendingByKey(fresh.id, idempotencyKey)
        if (inflight) return { kind: 'join', promise: inflight }
      }
      if (dispatchGuard.hasPendingMember(fresh.id, memberName)) {
        throw swarmError('swarm_member_conflict', `协作组 '${fresh.id}' 中成员名 '${memberName}' 正在派工中`, 409, { groupId: fresh.id, name: memberName })
      }
      const maxMembers = getConfig().maxWorkersPerGroup
      if (fresh.members.filter((m) => m.lifecycle === 'active').length + dispatchGuard.pendingCount(fresh.id) >= maxMembers) {
        throw swarmError(
          'swarm_group_member_limit',
          `协作组 '${fresh.id}' 活跃成员数已达上限 ${maxMembers}；请先调用 swarm_archive_worker 归档已完成切片的空闲成员释放名额，或分批派工`,
          409,
          { groupId: fresh.id, maxWorkersPerGroup: maxMembers },
        )
      }

      let resolveGate!: (r: DispatchWorkerResult) => void
      let rejectGate!: (e: unknown) => void
      const inflightPromise = new Promise<DispatchWorkerResult>((res, rej) => { resolveGate = res; rejectGate = rej })
      inflightPromise.catch(() => undefined)
      return {
        kind: 'run', groupId: fresh.id, groupTitle: fresh.title, coordinatorConversationId: fresh.coordinatorConversationId,
        resolveGate, rejectGate, releaseReservation: dispatchGuard.reserve(fresh.id, memberName, idempotencyKey, inflightPromise),
      }
    })

    if (admission.kind === 'cached') return admission.result
    if (admission.kind === 'join') return admission.promise

    return track(`dispatch-worker:${admission.groupId}:${memberName}`, async () => {
      let createdId: number | undefined
      let spawnedExecutionId: string | undefined
      let spawnedDriver: SwarmMemberDriverCapability | undefined
      let acquiredWorktreeId: string | undefined
      try {
        const baseConvId = sourceConvId ?? admission.coordinatorConversationId
        const isPeerFork = sourceConvId !== undefined && sourceConvId !== admission.coordinatorConversationId
        const activeCoord = readConversationOrUndefined(admission.coordinatorConversationId) ?? coordSummary
        const coordProfile = isPeerFork && activeCoord
          ? (activeCoord.profileId === targetProfile ? profileRecord : await ctx.host.profiles.get(activeCoord.profileId))
          : undefined
        const coordRestricted = coordProfile?.restrictToCwd === true
        const coordNodeId = activeCoord?.nodeId ?? 'local'
        const externalDefaultTarget = isExternal ? externalDriver?.resolveDefaultTarget?.(effectiveExternalAgentType!) : undefined
        const effectiveRequestedNodeId = requestedNodeId ?? externalDefaultTarget?.nodeId
        const predictedExternalNodeId = effectiveRequestedNodeId ?? coordNodeId
        const defaultTargetNodeId = externalDefaultTarget?.nodeId ?? 'local'
        const effectiveRequestedCwd =
          requestedCwd ??
          (externalDefaultTarget?.cwd !== undefined && predictedExternalNodeId === defaultTargetNodeId
            ? externalDefaultTarget.cwd
            : undefined)
        const resolveTargetProfileId = isExternal ? effectiveExternalAgentType! : targetProfile

        if (coordRestricted) {
          const activeSource = readConversationOrUndefined(sourceConvId!) ?? sourceSummary
          const predictedNode = effectiveRequestedNodeId ?? (activeSource?.profileId === targetProfile ? (activeSource?.nodeId ?? profileRecord.nodeId ?? 'local') : (profileRecord.nodeId ?? activeSource?.nodeId ?? 'local'))
          assertRestrictedNodeMatch(admission.coordinatorConversationId, coordNodeId, predictedNode, effectiveRequestedNodeId)
        }

        const resolvedTarget = await ctx.host.resolveSpawnTarget({
          parentConversationId: baseConvId, profileId: resolveTargetProfileId,
          ...(effectiveRequestedNodeId ? { requestNodeId: effectiveRequestedNodeId } : {}),
          ...(effectiveRequestedCwd ? { requestCwd: effectiveRequestedCwd } : {}),
          ...(sourceConvId !== undefined ? { fork: true } : {}),
        })
        if (coordRestricted) {
          assertRestrictedNodeMatch(admission.coordinatorConversationId, coordNodeId, resolvedTarget.nodeId, effectiveRequestedNodeId)
          if (effectiveRequestedCwd) {
            await ctx.host.resolveSpawnTarget({
              parentConversationId: admission.coordinatorConversationId, profileId: resolveTargetProfileId,
              requestNodeId: resolvedTarget.nodeId, requestCwd: effectiveRequestedCwd,
            })
          }
        }

        let finalNodeId = resolvedTarget.nodeId
        let finalCwd = resolvedTarget.sourceCwd
        if (finalNodeId !== 'local' && !ctx.host.nodeIpc.isOnline(finalNodeId)) {
          throw swarmError('node_offline', `目标节点 '${finalNodeId}' 离线或未注册，无法派工`, 409, { nodeId: finalNodeId })
        }
        await assertDirectoryOnEnv(
          ctx.host.executionEnv(finalNodeId, finalCwd), finalNodeId, finalCwd,
          signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT),
          ...(typeof ctx.host.redact === 'function' ? [{ redact: (text: string) => ctx.host.redact(text) }] : []),
        )

        const now = Date.now()
        if (isExternal && externalDriver) {
          if (isolation === 'worktree') {
            const wt = (await ctx.host.invokeAction(
              WORKTREE_PLUGIN_ID, 'acquire_worktree',
              {
                parentConversationId: baseConvId, profileId: resolveTargetProfileId,
                ...(effectiveRequestedNodeId ? { requestNodeId: effectiveRequestedNodeId } : {}),
                ...(effectiveRequestedCwd ? { requestCwd: effectiveRequestedCwd } : {}),
                hold: {
                  holdId: `${admission.groupId}:${memberName}`,
                  label: `Swarm group "${admission.groupTitle}" (${admission.groupId}) external member @${memberName} (${effectiveExternalAgentType})`,
                },
              },
              signal ? { signal } : undefined,
            )) as AcquireWorktreeResult
            acquiredWorktreeId = wt.worktreeId
            finalCwd = wt.path
            finalNodeId = wt.nodeId
          }

          const principal = formatSwarmMemberPrincipal(admission.groupId, memberName)
          const allowActions = await synthesizeExternalAllowActions(ctx, profileRecord, admission.coordinatorConversationId)
          const systemSection = activeSwarmGroupWorkerSection(admission.groupId, memberName, access, isolation, false)
          const spawned = await externalDriver.spawn({
            groupId: admission.groupId,
            memberName,
            agentType: effectiveExternalAgentType!,
            parentConversationId: admission.coordinatorConversationId,
            nodeId: finalNodeId,
            cwd: finalCwd,
            ...(externalSpawnModel ? { model: externalSpawnModel } : {}),
            ...(externalSpawnEffort ? { effort: externalSpawnEffort } : {}),
            principal,
            allowActions,
            systemSection,
            ...(signal ? { signal } : {}),
          })
          spawnedExecutionId = spawned.executionId
          spawnedDriver = externalDriver

          const initialModel = spawned.model?.trim() || externalSpawnModel || modelDriverMatch?.canonicalModel || undefined
          const initialThinkingLevel = normalizeThinkingLevel(spawned.thinkingLevel ?? externalSpawnEffort)
          const { group: updatedGroup, post } = await groups.addMemberWithBrief(
            admission.groupId,
            {
              name: memberName,
              driver: 'external',
              agentType: effectiveExternalAgentType!,
              executionId: spawned.executionId,
              profileId: targetProfile,
              access,
              isolation,
              nodeId: spawned.nodeId,
              cwd: spawned.cwd,
              ...(initialModel ? { model: initialModel } : {}),
              ...(initialThinkingLevel ? { thinkingLevel: initialThinkingLevel } : {}),
              ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
              lifecycle: 'active',
              ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}),
              createdAt: now,
            },
            input.prompt,
            { wake },
          )

          const result: DispatchWorkerResult = {
            driver: 'external',
            agentType: effectiveExternalAgentType!,
            executionId: spawned.executionId,
            groupId: admission.groupId,
            name: memberName,
            ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
            postSeq: post.seq,
            wake: post.wake,
            ...buildWorkerCapacity((updatedGroup ?? groups.getGroup(admission.groupId))?.members, getConfig().maxWorkersPerGroup),
          }
          admission.resolveGate(result)
          return result
        }

        const workerTitle = (input.title?.trim() || `[${admission.groupTitle}] @${memberName}`).slice(0, 80)
        const created = sourceConvId !== undefined
          ? await ctx.host.forkConversation(sourceConvId, {
              ...(input.forkEntryId !== undefined ? { entryId: input.forkEntryId } : {}),
              title: workerTitle, parentConversationId: admission.coordinatorConversationId, ownedBy: 'helmx',
            })
          : await ctx.host.createConversation({
              title: workerTitle, profileId: targetProfile, tags: [WORKER_TAG],
              parentConversationId: admission.coordinatorConversationId, nodeId: finalNodeId, cwd: finalCwd,
              ownedBy: 'helmx', ...(model ? { model } : {}),
            })
        createdId = created.id

        if (sourceConvId !== undefined || effort !== undefined) {
          await ctx.host.updateConversation(created.id, {
            profileId: targetProfile, tags: [WORKER_TAG], nodeId: finalNodeId, cwd: finalCwd,
            ...(model ? { model } : {}), ...(effort ? { thinkingLevel: effort } : {}),
          })
        }

        if (isolation === 'worktree') {
          const wt = (await ctx.host.invokeAction(
            WORKTREE_PLUGIN_ID, 'acquire_worktree',
            {
              conversationId: created.id, parentConversationId: baseConvId, profileId: targetProfile,
              ...(requestedNodeId ? { requestNodeId: requestedNodeId } : {}),
              ...(requestedCwd ? { requestCwd: requestedCwd } : {}),
              ...(sourceConvId !== undefined ? { fork: true } : {}),
              hold: { holdId: `${admission.groupId}:${memberName}`, label: `Swarm group "${admission.groupTitle}" (${admission.groupId}) member @${memberName} (#${created.id})` },
            },
            signal ? { signal } : undefined,
          )) as AcquireWorktreeResult
          acquiredWorktreeId = wt.worktreeId
          finalCwd = wt.path
          finalNodeId = wt.nodeId
          await ctx.host.updateConversation(created.id, { cwd: wt.path, nodeId: wt.nodeId })
        }

        const initialSummary = readConversationOrUndefined(created.id)
        const initialModel = initialSummary?.model?.trim() || created.model?.trim() || undefined
        const initialThinkingLevel = normalizeThinkingLevel(initialSummary?.thinkingLevel ?? created.thinkingLevel)
        const { group: updatedGroup, post } = await groups.addMemberWithBrief(
          admission.groupId,
          {
            name: memberName, driver: 'native', conversationId: created.id, profileId: targetProfile, access, isolation,
            nodeId: finalNodeId, cwd: finalCwd,
            ...(initialModel ? { model: initialModel } : {}),
            ...(initialThinkingLevel ? { thinkingLevel: initialThinkingLevel } : {}),
            ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
            ...(sourceConvId !== undefined ? { forked: true } : {}),
            lifecycle: 'active', ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}), createdAt: now,
          },
          input.prompt,
          { wake },
        )

        const result: DispatchWorkerResult = {
          workerConversationId: created.id, driver: 'native', groupId: admission.groupId, name: memberName,
          ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
          postSeq: post.seq, wake: post.wake,
          ...buildWorkerCapacity((updatedGroup ?? groups.getGroup(admission.groupId))?.members, getConfig().maxWorkersPerGroup),
        }
        admission.resolveGate(result)
        return result
      } catch (err) {
        if (spawnedExecutionId !== undefined && spawnedDriver !== undefined) {
          reportError(`协作组 ${admission.groupId} 外部成员 @${memberName} (${spawnedExecutionId}) 派工失败，执行回滚`, err)
          await spawnedDriver.dispose(spawnedExecutionId).catch(() => {})
        }
        if (createdId !== undefined) {
          reportError(`协作组 ${admission.groupId} 成员 @${memberName} (#${createdId}) 派工失败，执行回滚`, err)
          const freshConv = readConversationOrUndefined(createdId)
          if (freshConv) await setConversationTags(ctx, freshConv, ARCHIVED_WORKER_TAG, [WORKER_TAG]).catch(() => {})
        }
        if (acquiredWorktreeId) {
          await releaseWorktreeHold(ctx, admission.groupId, memberName, acquiredWorktreeId).catch(() => {})
          await cleanupManagedWorktree(ctx, acquiredWorktreeId, { force: true }).catch(() => {})
        }
        admission.rejectGate(err)
        throw err
      } finally {
        admission.releaseReservation()
      }
    })
  }

  const abortWorker = async (
    input: WorkerIdInput,
    conversationId: number | undefined,
    signal?: AbortSignal,
    callerPrincipal?: string,
  ): Promise<AbortWorkerResult> => {
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    const { attempt, settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
    const freshGroup = groups.getGroup(group.id)
    const freshMember = freshGroup?.members.find((m) => m.name === member.name)
    const pausedWakeupCount =
      attempt.aborted && freshGroup && freshMember
        ? countPausedUnreadWakeups(freshMember, groups.getPosts(freshGroup.id), freshGroup.headSeq)
        : 0
    groups.syncCoordinatorProjection(group.coordinatorConversationId)
    return {
      aborted: attempt.aborted, settled,
      ...(workerConversationId !== undefined ? { workerConversationId } : {}),
      ...(member.executionId !== undefined ? { executionId: member.executionId } : {}),
      name: member.name,
      ...(pausedWakeupCount > 0 ? { pausedWakeupCount } : {}),
    }
  }

  const switchWorkerModel = async (
    input: SwitchModelInput,
    conversationId: number | undefined,
    idempotencyKey?: string,
    signal?: AbortSignal,
    callerPrincipal?: string,
  ): Promise<SwitchModelResult> => {
    if (typeof input.model !== 'string' || !input.model.trim()) {
      throw new HelmxError('validation_error', 'model 必须是非空字符串（格式 provider/model 或 tier/<id>）', 400, {})
    }
    if (input.restart !== undefined && typeof input.restart !== 'boolean') {
      throw new HelmxError('validation_error', 'restart 必须是 boolean', 400, { restart: input.restart })
    }
    const effort = optNonEmptyStr(input.effort, 'effort')
    const prompt = optNonEmptyStr(input.prompt, 'prompt')
    const restart = input.restart === true

    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    if (group.status !== 'active') throw groupClosedError(group.id, '已结单，无法切换模型')
    if (member.lifecycle !== 'active') {
      throw swarmError('swarm_unknown_target', `成员 @${member.name} 已归档，无法切换模型`, 409, { groupId: group.id, name: member.name })
    }

    if (isExternalMember(member) && member.executionId !== undefined) {
      const driver = drivers.requireDriver(member.agentType!)
      const summary = readMemberRuntime(member)
      if (!summary) {
        throw new HelmxError('not_found', `外部成员 @${member.name} (${memberDisplayRef(member)}) 运行态不存在`, 404, { executionId: member.executionId })
      }
      const makeExtRes = (m: string, thinking: string | undefined, appliedMode: 'live' | 'restarted' | 'idle', postSeq?: number): SwitchModelResult => ({
        executionId: member.executionId,
        model: m,
        name: member.name,
        ...(thinking !== undefined ? { effort: thinking } : {}),
        appliedMode,
        ...(postSeq !== undefined ? { postSeq } : {}),
      })
      if (idempotencyKey) {
        const existing = groups.getPosts(group.id).find((p) => p.idempotencyKey === idempotencyKey)
        if (existing) {
          return makeExtRes(summary.model ?? member.model ?? input.model.trim(), normalizeThinkingLevel(summary.thinkingLevel ?? member.thinkingLevel), restart ? 'restarted' : 'idle', existing.seq)
        }
      }
      const busy = isWorkerBusy(coordinator, member, summary.status, group.id) || summary.status === 'blocked'
      let appliedMode: 'live' | 'restarted' | 'idle' = busy ? 'live' : 'idle'
      if (restart && busy) {
        const { settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
        if (!settled) {
          throw swarmError(
            'swarm_worker_busy',
            `成员 @${member.name} (${memberDisplayRef(member)}) 刹停后尚未稳定（settled=false），无法立即重启切换模型；请稍后检查 swarm_board_status 重试`,
            409,
            { executionId: member.executionId, name: member.name },
          )
        }
        appliedMode = 'restarted'
      }
      const rawRequestedModel = input.model.trim()
      const tierRef = parseModelTierRef(rawRequestedModel)
      const resolvedTier = await resolveTierModelRef(ctx, rawRequestedModel)
      if (tierRef !== undefined && resolvedTier.canonicalModel === rawRequestedModel) {
        throw new HelmxError(
          'model_tier_not_found',
          `Model tier '${rawRequestedModel}' not found`,
          404,
          { model: rawRequestedModel },
        )
      }
      let targetDriverModel = resolvedTier.canonicalModel
      const parsedModelRef = parseNamespacedAgentModelRef(resolvedTier.canonicalModel)
      if (parsedModelRef !== undefined) {
        const targetAgentType = `${parsedModelRef.provider}:${parsedModelRef.agentId}`
        if (targetAgentType !== member.agentType) {
          throw swarmError(
            'unsupported_runtime',
            `无法将外部成员 @${member.name} (${member.agentType}) 切换至不同外部运行时的模型 '${resolvedTier.canonicalModel}'`,
            400,
            { name: member.name, agentType: member.agentType, model: resolvedTier.canonicalModel },
          )
        }
        targetDriverModel = parsedModelRef.modelId
      } else if (member.agentType?.startsWith('acp:') && resolvedTier.canonicalModel.includes('/')) {
        throw swarmError(
          'unsupported_runtime',
          `无法将外部 ACP 成员 @${member.name} (${member.agentType}) 切换至非 ACP 模型 '${resolvedTier.canonicalModel}'`,
          400,
          { name: member.name, agentType: member.agentType, model: resolvedTier.canonicalModel },
        )
      }
      const targetDriverEffort = effort ?? resolvedTier.tierThinkingLevel
      const switched = await driver.switchModel(member.executionId, {
        model: targetDriverModel,
        ...(targetDriverEffort ? { effort: targetDriverEffort } : {}),
      })
      const nextModel = switched.model.trim()
      const nextThinkingLevel = normalizeThinkingLevel(switched.thinkingLevel)
      await groups.mutateGroup(group.id, (draft) => {
        const target = draft.members.find((m) => m.name === member.name)
        if (target) {
          if (nextModel) target.model = nextModel
          if (nextThinkingLevel !== undefined) target.thinkingLevel = nextThinkingLevel
          else delete target.thinkingLevel
        }
        return { group: draft, result: undefined }
      })
      const effectiveBrief =
        prompt ??
        (appliedMode === 'restarted'
          ? `模型已切换至 ${nextModel}${nextThinkingLevel !== undefined ? `（思考等级 ${nextThinkingLevel}）` : ''}，请基于当前工作区与黑板状态继续未完成任务。`
          : undefined)
      if (effectiveBrief) {
        const post = await groups.appendPost(group.id, {
          from: 'coordinator', to: [member.name], resolvedTargets: [member.name],
          wake: true, kind: 'brief', refs: [], body: effectiveBrief,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        })
        return makeExtRes(nextModel, nextThinkingLevel, appliedMode, post.seq)
      }
      groups.syncCoordinatorProjection(group.coordinatorConversationId)
      return makeExtRes(nextModel, nextThinkingLevel, appliedMode)
    }

    const summary = readConversationOrUndefined(workerConversationId)
    if (!summary) throw new HelmxError('not_found', `会话 #${workerConversationId} 不存在`, 404, { workerConversationId })

    const makeRes = (c: ConversationSummary, appliedMode: 'live' | 'restarted' | 'idle', postSeq?: number) => {
      const effectiveEffort = normalizeThinkingLevel(c.thinkingLevel)
      return {
        workerConversationId: c.id, model: c.model, name: member.name,
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        appliedMode, ...(postSeq !== undefined ? { postSeq } : {}),
      }
    }

    if (idempotencyKey) {
      const existing = groups.getPosts(group.id).find((p) => p.idempotencyKey === idempotencyKey)
      if (existing) return makeRes(summary, restart ? 'restarted' : 'idle', existing.seq)
    }

    const busy =
      isWorkerBusy(coordinator, member, summary.status, group.id) ||
      summary.status === 'blocked' || (summary.pendingAskCount ?? 0) > 0

    let appliedMode: 'live' | 'restarted' | 'idle' = busy ? 'live' : 'idle'
    if (restart && busy) {
      const { settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
      if (!settled) {
        throw swarmError(
          'swarm_worker_busy',
          `成员 @${member.name} (#${workerConversationId}) 刹停后尚未稳定（settled=false），无法立即重启切换模型；请稍后检查 swarm_board_status 重试`,
          409,
          { workerConversationId, name: member.name },
        )
      }
      appliedMode = 'restarted'
    }

    const updated = await ctx.host.updateConversationGuarded(
      workerConversationId!,
      { model: input.model.trim(), ...(effort ? { thinkingLevel: effort } : {}) },
      { expectedOwnership: 'helmx', ...(appliedMode !== 'restarted' ? { rejectIfPendingAsk: true } : {}) },
    )
    const nextModel = updated.model?.trim()
    const nextThinkingLevel = normalizeThinkingLevel(updated.thinkingLevel)
    await groups.mutateGroup(group.id, (draft) => {
      const target = draft.members.find((m) => m.name === member.name)
      if (target) {
        if (nextModel) target.model = nextModel
        if (nextThinkingLevel !== undefined) target.thinkingLevel = nextThinkingLevel
        else delete target.thinkingLevel
      }
      return { group: draft, result: undefined }
    })

    const effectiveBrief =
      prompt ??
      (appliedMode === 'restarted'
        ? `模型已切换至 ${updated.model}${nextThinkingLevel !== undefined ? `（思考等级 ${nextThinkingLevel}）` : ''}，请基于当前工作区与黑板状态继续未完成任务。`
        : undefined)
    if (effectiveBrief) {
      const post = await groups.appendPost(group.id, {
        from: 'coordinator', to: [member.name], resolvedTargets: [member.name],
        wake: true, kind: 'brief', refs: [], body: effectiveBrief,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      })
      return makeRes(updated, appliedMode, post.seq)
    }
    groups.syncCoordinatorProjection(group.coordinatorConversationId)
    return makeRes(updated, appliedMode)
  }

  const inspectWorker = async (
    input: WorkerIdInput,
    conversationId: number | undefined,
    callerPrincipal?: string,
  ): Promise<InspectWorkerResult> => {
    if (callerPrincipal !== undefined) {
      const parsed = parseSwarmMemberPrincipal(callerPrincipal)
      if (!parsed) {
        throw swarmError('conversation_scope_violation', `主体 '${callerPrincipal}' 无权检视协作组成员`, 403, { callerPrincipal })
      }
      if (input.groupId !== undefined && assertGroupId(input.groupId) !== parsed.groupId) {
        throw swarmError('conversation_scope_violation', `主体 '${callerPrincipal}' 无权检视协作组 '${input.groupId}' 成员`, 403, { callerPrincipal, groupId: input.groupId })
      }
    }
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    if (callerPrincipal !== undefined) {
      const parsed = parseSwarmMemberPrincipal(callerPrincipal)!
      if (
        group.id !== parsed.groupId ||
        !group.members.some((m) => m.name === parsed.memberName && m.lifecycle === 'active')
      ) {
        throw swarmError('conversation_scope_violation', `主体 '${callerPrincipal}' 无权检视协作组 '${group.id}' 成员`, 403, { callerPrincipal, groupId: group.id })
      }
    } else if (
      conversationId !== undefined &&
      group.coordinatorConversationId !== conversationId &&
      !group.members.some((m) => m.conversationId === conversationId && m.lifecycle === 'active')
    ) {
      throw swarmError('conversation_scope_violation', `当前会话 #${conversationId} 无权检视协作组 '${group.id}' 成员`, 403, { conversationId, groupId: group.id })
    }

    if (isExternalMember(member) && member.executionId !== undefined) {
      const driver = member.agentType ? drivers.findDriver(member.agentType) : undefined
      if (driver) {
        try {
          const info = await driver.inspect(member.executionId)
          const recentEntries: Array<{ id: string; kind: string; text: string }> = [
            ...info.toolCalls.slice(-15).map((tc) => ({
              id: tc.id,
              kind: `tool:${tc.status}`,
              text: `${tc.name}${tc.title ? ` — ${tc.title}` : ''}${tc.detail ? `: ${tc.detail}` : ''}`,
            })),
            ...(info.outputPreview.trim() !== ''
              ? [{ id: `${info.executionId}:output`, kind: 'assistant', text: info.outputPreview.trim() }]
              : []),
          ]
          return {
            driver: 'external',
            agentType: info.agentType || member.agentType!,
            executionId: info.executionId,
            groupId: group.id,
            name: member.name,
            ...(member.worktreeId ? { worktreeId: member.worktreeId } : {}),
            title: `[${group.title}] @${member.name}`,
            profileId: member.profileId,
            nodeId: info.nodeId,
            cwd: info.cwd,
            ...(info.model !== undefined ? { model: info.model } : member.model !== undefined ? { model: member.model } : {}),
            ...(info.thinkingLevel !== undefined ? { thinkingLevel: info.thinkingLevel } : member.thinkingLevel !== undefined ? { thinkingLevel: member.thinkingLevel } : {}),
            status: info.status,
            doing: info.doing ?? null,
            completionSeq: info.completionSeq,
            artifacts: [],
            recentEntries,
            toolCalls: info.toolCalls,
            ...(info.thoughtSummary !== undefined ? { thoughtSummary: info.thoughtSummary } : {}),
            outputPreview: info.outputPreview,
            ...(info.usage !== undefined ? { usage: info.usage } : {}),
            ...(info.lastError !== undefined ? { lastError: info.lastError } : {}),
            updatedAt: info.updatedAt,
          }
        } catch (err) {
          if (member.lifecycle !== 'archived') throw err
        }
      } else if (member.lifecycle !== 'archived') {
        throw swarmError('unsupported_runtime', `未找到支持外部运行时 '${member.agentType ?? 'unknown'}' 的 Swarm 成员驱动插件`, 400, { agentType: member.agentType })
      }
      return {
        driver: 'external',
        ...(member.agentType !== undefined ? { agentType: member.agentType } : {}),
        executionId: member.executionId,
        groupId: group.id,
        name: member.name,
        ...(member.worktreeId ? { worktreeId: member.worktreeId } : {}),
        title: `[${group.title}] @${member.name}`,
        profileId: member.profileId,
        nodeId: member.nodeId,
        cwd: member.cwd,
        ...(member.model !== undefined ? { model: member.model } : {}),
        ...(member.thinkingLevel !== undefined ? { thinkingLevel: member.thinkingLevel } : {}),
        status: 'idle',
        doing: null,
        completionSeq: member.turnCount ?? 0,
        artifacts: [],
        recentEntries: [],
        toolCalls: [],
        outputPreview: '',
      }
    }

    const [detail, artifacts] = await Promise.all([
      ctx.host.getConversationDetail(workerConversationId!, { limit: 20 }),
      ctx.host.listArtifacts(workerConversationId!),
    ])
    return {
      conversationId: detail.id, driver: 'native', groupId: group.id, name: member.name,
      ...(member.worktreeId ? { worktreeId: member.worktreeId } : {}),
      title: detail.title, profileId: detail.profileId, status: detail.status, doing: detail.doing ?? null,
      completionSeq: detail.completionSeq,
      artifacts: artifacts.map((a) => ({ id: a.id, name: a.name, size: a.size })),
      recentEntries: recentEntrySummaries(ctx.host, detail.entries),
    }
  }

  const archiveWorker = async (
    input: ArchiveWorkerInput,
    conversationId: number | undefined,
    signal?: AbortSignal,
    callerPrincipal?: string,
  ): Promise<{
    archived: true; workerConversationId?: number; executionId?: string; name: string
    activeWorkerCount: number; maxWorkersPerGroup: number
    remainingWorkerSlots: number; uncleanedWorktree?: UncleanedWorktreeInfo
  }> => {
    const capacityOf = (groupId: string) => buildWorkerCapacity(groups.getGroup(groupId)?.members, getConfig().maxWorkersPerGroup)
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    const idFields = {
      ...(workerConversationId !== undefined ? { workerConversationId } : {}),
      ...(member.executionId !== undefined ? { executionId: member.executionId } : {}),
      name: member.name,
    }
    if (member.lifecycle === 'archived') {
      await ensureArchivedTag(workerConversationId)
      return { archived: true, ...idFields, ...capacityOf(group.id) }
    }
    assertNotBusy(group.id, member, readMemberRuntime(member), `成员 @${member.name} (${memberDisplayRef(member)}) 当前正在运行或结算，拒绝归档（请先 abort_worker 或等待结束）`)

    return enqueueDispatch(`group:${group.id}`, async () => {
      const freshMember = groups.getGroup(group.id)?.members.find((m) => m.name === member.name)
      if (!freshMember || freshMember.lifecycle === 'archived') {
        await ensureArchivedTag(workerConversationId)
        return { archived: true, ...idFields, ...capacityOf(group.id) }
      }
      const freshRuntime = readMemberRuntime(freshMember)
      assertNotBusy(group.id, freshMember, freshRuntime, `成员 @${freshMember.name} (${memberDisplayRef(freshMember)}) 已进入运行，拒绝归档`)

      let retainedEntry: RetainedWorktreeInfo | undefined
      let uncleanedWorktree: UncleanedWorktreeInfo | undefined
      const wt = await checkMemberWorktree(ctx, freshMember, signal)
      if (wt && input.keepWorktree !== true && input.force !== true && wt.inspected.exists && (wt.isDirty || wt.unmergedCommits > 0)) {
        const branch = wt.inspected.currentBranch ?? wt.inspected.record.branch
        throw swarmError(
          'swarm_worktree_unmerged',
          `成员 @${freshMember.name} 的工作树 ${wt.worktreeId} (branch: ${branch}) 存在未提交改动(${wt.inspected.summary.dirtyFileCount})或未合入提交(${wt.unmergedCommits})；请先合入或传 keepWorktree: true / force: true`,
          409,
          { groupId: group.id, memberName: freshMember.name, worktreeId: wt.worktreeId, branch, path: wt.inspected.record.path, dirtyCount: wt.inspected.summary.dirtyFileCount, commitsAhead: wt.unmergedCommits },
        )
      }

      if (isExternalMember(freshMember)) {
        await drivers.disposeExternalMember(freshMember, (err) => {
          reportError(`归档时销毁外部成员 @${freshMember.name} (${memberDisplayRef(freshMember)}) 失败`, err)
        })
      }

      if (wt) {
        const settled = await settleMemberWorktree(ctx, group.id, wt, {
          keepWorktree: input.keepWorktree === true, force: input.force === true, allowUnverifiedUsage: input.allowUnverifiedUsage === true, signal,
        })
        retainedEntry = settled.retained
        uncleanedWorktree = settled.uncleaned
      }

      await groups.mutateGroup(group.id, (draft) => {
        const preActive = draft.members.filter((m) => m.lifecycle === 'active')
        const matchedWatermark =
          draft.lastStallWatermark !== undefined &&
          draft.lastStallWatermark === computeActiveStallWatermark(draft.headSeq, preActive, readMemberRuntime)
        const target = draft.members.find((m) => m.name === freshMember.name)
        const now = Date.now()
        if (target) archiveMemberDraft(target, now, readMemberRuntime, { clearTaskState: true })
        if (matchedWatermark) {
          const remainingActive = draft.members.filter((m) => m.lifecycle === 'active')
          if (remainingActive.length > 0) draft.lastStallWatermark = computeActiveStallWatermark(draft.headSeq, remainingActive, readMemberRuntime)
          else delete draft.lastStallWatermark
        }
        if (retainedEntry) {
          draft.retainedWorktrees = [...(draft.retainedWorktrees ?? []).filter((i) => i.worktreeId !== retainedEntry.worktreeId), retainedEntry]
        }
        draft.updatedAt = now
        return { group: draft, result: undefined }
      })

      if (workerConversationId !== undefined) {
        const freshSummary = readConversationOrUndefined(workerConversationId)
        if (freshSummary) await setConversationTags(ctx, freshSummary, ARCHIVED_WORKER_TAG, [WORKER_TAG])
      }
      await groups.afterMemberArchived(group.id)
      return { archived: true, ...idFields, ...capacityOf(group.id), ...(uncleanedWorktree !== undefined ? { uncleanedWorktree } : {}) }
    })
  }

  return { dispatchWorker, abortWorker, switchWorkerModel, inspectWorker, archiveWorker }
}
