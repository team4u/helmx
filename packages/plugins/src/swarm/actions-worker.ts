import { assertBoardBodySize, postAdmissionBytes } from './admission.js'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import {
  HelmxError, assertDirectoryOnEnv, assertProfileId, parseModelTierRef,
  type ConversationSummary, type HelmxPluginContext, type ModelCatalog,
} from '@helmx/protocol'
import { MODEL_MCP_READINESS_CAPABILITY_ID, type AcquireWorktreeResult, type ModelMcpReadinessCapability } from '../contracts.js'
import { assertWorkerConversationId, assertWorkerCwd, assertWorkerNodeId, recentEntrySummaries } from '../entry-text.js'
import {
  ARCHIVED_WORKER_TAG, SWARM_PLUGIN_ID, WORKER_TAG, assertGroupId, assertMemberName, groupClosedError, memberDisplayRef,
  normalizeThinkingLevel, setConversationTags, swarmError,
  type CollabGroupRecord, type GroupMemberState, type MemberRuntimeSummary, type RetainedWorktreeInfo,
  type SwarmCoordinator, type UncleanedWorktreeInfo, type WorkerAccess, type WorkerIsolation,
} from './contracts.js'
import {
  abortAndWaitForWorkerSettled, archiveMemberDraft, assertCoordinatorAuthority, buildWorkerCapacity,
  computeActiveStallWatermark, createSwarmDispatchGuard, isWorkerBusy, resolveCoordinatorGroup,
  type DispatchWorkerResult, type SwarmDispatchGuard,
} from './actions-group.js'
import { countPausedUnreadWakeups, findMemberBrief } from './board-router.js'
import {
  WORKTREE_PLUGIN_ID, checkMemberWorktree, cleanupManagedWorktree, releaseWorktreeHold, settleMemberWorktree,
} from './worktree-bridge.js'
import type {
  AbortWorkerResult, ArchiveWorkerInput, DispatchInput, InspectWorkerResult, SwitchModelInput, SwitchModelResult, WorkerIdInput,
} from './action-schemas.js'

export type { DispatchInput, InspectWorkerResult }

interface ResolvedWorkerModel {
  readonly canonicalModel: string; readonly tierThinkingLevel?: string; readonly defaultNodeId?: string; readonly defaultCwd?: string
}

async function tryListModels(ctx: Pick<HelmxPluginContext, 'host'>): Promise<ModelCatalog | undefined> {
  if (typeof ctx.host.listModels !== 'function') return undefined
  try { return await ctx.host.listModels() } catch (err) {
    if (err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')) return undefined
    throw err
  }
}

async function resolveEffectiveWorkerModel(
  ctx: Pick<HelmxPluginContext, 'host'>,
  candidates: { readonly explicitModel?: string; readonly profileModel?: string; readonly forkSourceModel?: string },
): Promise<ResolvedWorkerModel | undefined> {
  const catalog = await tryListModels(ctx)
  const rawModel = candidates.explicitModel?.trim() || candidates.profileModel?.trim() || candidates.forkSourceModel?.trim() || catalog?.defaultModel?.trim() || undefined
  if (rawModel === undefined) return undefined

  let canonicalModel = rawModel
  let tierThinkingLevel: string | undefined, tierDefaultNodeId: string | undefined, tierDefaultCwd: string | undefined
  const tierId = parseModelTierRef(rawModel)
  const tier = tierId !== undefined ? catalog?.modelTiers?.find((entry) => entry.id === tierId) : undefined
  if (tier !== undefined) {
    canonicalModel = tier.model.trim()
    tierThinkingLevel = tier.thinkingLevel?.trim() || undefined
    tierDefaultNodeId = tier.defaultNodeId?.trim() || undefined
    tierDefaultCwd = tier.defaultCwd?.trim() || undefined
  }
  const catalogEntry = catalog?.models.find((entry) => `${entry.provider}/${entry.modelId}` === canonicalModel)
  const defaultNodeId = tierDefaultNodeId ?? (catalogEntry?.defaultNodeId?.trim() || undefined)
  const defaultCwd = tierDefaultCwd ?? (catalogEntry?.defaultCwd?.trim() || undefined)
  return {
    canonicalModel,
    ...(tierThinkingLevel !== undefined ? { tierThinkingLevel } : {}),
    ...(defaultNodeId !== undefined ? { defaultNodeId } : {}),
    ...(defaultCwd !== undefined ? { defaultCwd } : {}),
  }
}

async function assertModelMcpReady(ctx: Pick<HelmxPluginContext, 'consume'>, modelRef: string | undefined, nodeId: string): Promise<void> {
  if (!modelRef || typeof ctx.consume !== 'function') return
  for (const entry of ctx.consume<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID)) {
    if (typeof entry.impl?.assertConversationMcpReady === 'function') await entry.impl.assertConversationMcpReady({ modelRef, nodeId })
  }
}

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
    403, { coordinatorConversationId: coordConvId, resolvedNodeId, coordinatorNodeId: coordNodeId, ...(requestedNodeId ? { requestedNodeId } : {}) },
  )
}

export function createWorkerHandlers(
  ctx: HelmxPluginContext,
  coordinator: SwarmCoordinator,
  dispatchGuard: SwarmDispatchGuard = createSwarmDispatchGuard(),
) {
  const { getConfig, readConversationOrUndefined, readMemberRuntime, reportError, enqueueDispatch, track, groups } = coordinator

  const ensureArchivedTag = async (id: number): Promise<void> => {
    const cur = readConversationOrUndefined(id)
    if (cur?.tags.includes(WORKER_TAG)) await setConversationTags(ctx, cur, ARCHIVED_WORKER_TAG, [WORKER_TAG])
  }

  const assertNotBusy = (groupId: string, m: Pick<GroupMemberState, 'name' | 'conversationId'>, s: MemberRuntimeSummary | undefined, msg: string): void => {
    if (s && isWorkerBusy(coordinator, m, s.status, groupId)) {
      throw swarmError('swarm_worker_busy', msg, 409, { workerConversationId: m.conversationId, name: m.name, status: s.status })
    }
  }

  const resolveTargetWorker = (
    input: { workerConversationId?: number; groupId?: string; name?: string },
    callerConvId: number | undefined,
    callerPrincipal?: string,
  ): { group: CollabGroupRecord; member: GroupMemberState; workerConversationId: number } => {
    if (callerConvId === undefined && callerPrincipal !== undefined) {
      throw swarmError('conversation_scope_violation', `受限主体 '${callerPrincipal}' 未绑定会话，无权定位协作组成员`, 403, { callerPrincipal })
    }
    const hasId = input.workerConversationId !== undefined, hasName = Boolean(input.name?.trim())
    if (!hasId && !hasName) throw new HelmxError('validation_error', '必须指定 workerConversationId 或成员名 name', 400, {})
    const targetGroupId = input.groupId?.trim() ? assertGroupId(input.groupId) : undefined
    if (hasName) {
      const name = assertMemberName(input.name)
      const group = targetGroupId ? groups.getGroup(targetGroupId) : callerConvId !== undefined ? groups.findLatestGroupForConversation(callerConvId) : undefined
      if (!group) throw swarmError('swarm_group_not_found', '未找到目标协作组', 404)
      const member = groups.findMember(group, name)
      if (!member) throw swarmError('swarm_unknown_target', `协作组 '${group.id}' 中不存在成员 '${name}'`, 404, { groupId: group.id, name })
      if (hasId && assertWorkerConversationId(input.workerConversationId) !== member.conversationId) {
        throw new HelmxError('validation_error', 'workerConversationId 与 name 指向不同成员', 400, {})
      }
      return { group, member, workerConversationId: member.conversationId }
    }
    const workerId = assertWorkerConversationId(input.workerConversationId)
    const found = targetGroupId === undefined ? groups.findWorkerMember(workerId) : undefined
    const group = targetGroupId === undefined ? found?.group : groups.getGroup(targetGroupId)
    const member = targetGroupId === undefined ? found?.member : group && groups.findMember(group, workerId)
    if (group && member) return { group, member, workerConversationId: workerId }
    throw swarmError('not_found', `会话 #${workerId} 不是 ${SWARM_PLUGIN_ID} 登记的协作组成员`, 404, { workerConversationId: workerId })
  }

  const dispatchWorker = async (
    input: DispatchInput, conversationId: number | undefined, signal?: AbortSignal, idempotencyKey?: string, callerPrincipal?: string,
  ): Promise<DispatchWorkerResult> => {
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new HelmxError('validation_error', 'dispatch_worker 需要 prompt（非空文本）', 400, {})
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, true, callerPrincipal)
    const memberName = assertMemberName(input.name)
    const admissionBytes = postAdmissionBytes({ body: input.prompt, to: [memberName], idempotencyKey })
    return groups.admitPost(group.id, admissionBytes, () => dispatchAdmittedWorker(input, group, memberName, signal, idempotencyKey))
  }

  const dispatchAdmittedWorker = async (
    input: DispatchInput, group: CollabGroupRecord, memberName: string, signal?: AbortSignal, idempotencyKey?: string,
  ): Promise<DispatchWorkerResult> => {
    const access: WorkerAccess = input.access ?? 'readwrite'
    if (access !== 'readwrite' && access !== 'readonly') throw new HelmxError('validation_error', `access 非法（期望 readwrite | readonly，收到：${String(access)}）`, 400, {})
    const isolation: WorkerIsolation = input.isolation ?? 'inherit'
    if (isolation !== 'inherit' && isolation !== 'worktree') throw new HelmxError('validation_error', `isolation 非法（期望 inherit | worktree，收到：${String(isolation)}）`, 400, {})
    if (input.wake !== undefined && typeof input.wake !== 'boolean') throw new HelmxError('validation_error', `wake 必须是布尔值（收到：${String(input.wake)}）`, 400, {})
    const wake = input.wake ?? true
    if (input.forkEntryId !== undefined && input.forkFrom === undefined) throw new HelmxError('validation_error', '指定 forkEntryId 时必须同时指定 forkFrom', 400, {})

    let sourceConvId: number | undefined
    if (input.forkFrom !== undefined) {
      const token = input.forkFrom.trim()
      if (token === 'coordinator') sourceConvId = group.coordinatorConversationId
      else {
        const peer = groups.findMember(group, token.startsWith('@') ? token.slice(1) : token)
        if (!peer) throw swarmError('swarm_unknown_target', `forkFrom 目标成员 '${token}' 不存在`, 404, { groupId: group.id, forkFrom: token })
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
    }
    const profileRecord = await ctx.host.profiles.get(targetProfile)
    if (!profileRecord) throw new HelmxError('validation_error', `Profile 不存在：${targetProfile}`, 400, { profileId: targetProfile })

    const requestedNodeId = input.nodeId === undefined ? undefined : assertWorkerNodeId(input.nodeId)
    const requestedCwd = input.cwd === undefined ? undefined : assertWorkerCwd(input.cwd)
    const model = input.model?.trim() || undefined, effort = input.effort?.trim() || undefined
    const resolvedModel = await resolveEffectiveWorkerModel(ctx, {
      ...(model !== undefined ? { explicitModel: model } : {}),
      ...(profileRecord.model !== undefined ? { profileModel: profileRecord.model } : {}),
      ...(sourceSummary?.model !== undefined ? { forkSourceModel: sourceSummary.model } : {}),
    })

    type Admission =
      | { kind: 'cached'; result: DispatchWorkerResult }
      | { kind: 'join'; promise: Promise<DispatchWorkerResult> }
      | { kind: 'run'; groupId: string; groupTitle: string; coordinatorConversationId: number; resolveGate: (r: DispatchWorkerResult) => void; rejectGate: (e: unknown) => void; releaseReservation: () => void }

    const admission = await enqueueDispatch<Admission>(`group:${group.id}`, async () => {
      const fresh = groups.getGroup(group.id)
      if (!fresh || fresh.status !== 'active' || dispatchGuard.isClosing(group.id)) throw groupClosedError(group.id, '已不可用或已结单')
      const existing = groups.findMember(fresh, memberName)
      if (existing) {
        if (idempotencyKey && existing.dispatchKey === idempotencyKey) {
          const briefPost = findMemberBrief(groups.scanPosts, fresh, existing)
          return {
            kind: 'cached',
            result: {
              workerConversationId: existing.conversationId, groupId: fresh.id, name: existing.name,
              ...(existing.worktreeId ? { worktreeId: existing.worktreeId } : {}),
              postSeq: existing.briefPostSeq ?? briefPost?.seq ?? existing.lastWakeTaskSeq ?? fresh.headSeq,
              wake: briefPost?.wake ?? true,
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
          409, { groupId: fresh.id, maxWorkersPerGroup: maxMembers },
        )
      }
      let resolveGate!: (r: DispatchWorkerResult) => void, rejectGate!: (e: unknown) => void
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
      let acquiredWorktreeId: string | undefined
      try {
        const baseConvId = sourceConvId ?? admission.coordinatorConversationId
        const isPeerFork = sourceConvId !== undefined && sourceConvId !== admission.coordinatorConversationId
        const activeCoord = readConversationOrUndefined(admission.coordinatorConversationId) ?? coordSummary
        const activeBase = readConversationOrUndefined(baseConvId) ?? (sourceConvId !== undefined ? sourceSummary : coordSummary)
        const coordProfile = isPeerFork && activeCoord
          ? (activeCoord.profileId === targetProfile ? profileRecord : await ctx.host.profiles.get(activeCoord.profileId)) : undefined
        const coordRestricted = coordProfile?.restrictToCwd === true
        const coordNodeId = activeCoord?.nodeId ?? 'local'

        // Apply generic ModelCatalogEntry.{defaultNodeId, defaultCwd} when caller omits nodeId/cwd (same-node cwd guard).
        const forkSameProfile = sourceConvId !== undefined && activeBase?.profileId === targetProfile
        const effectiveRequestedNodeId = requestedNodeId ?? resolvedModel?.defaultNodeId
        const predictedNodeId = effectiveRequestedNodeId ?? (forkSameProfile ? (activeBase?.nodeId ?? profileRecord.nodeId ?? 'local') : (profileRecord.nodeId ?? activeBase?.nodeId ?? 'local'))
        const effectiveRequestedCwd = requestedCwd ?? (resolvedModel?.defaultCwd !== undefined && predictedNodeId === (resolvedModel?.defaultNodeId ?? 'local') ? resolvedModel.defaultCwd : undefined)

        if (coordRestricted) assertRestrictedNodeMatch(admission.coordinatorConversationId, coordNodeId, predictedNodeId, effectiveRequestedNodeId)

        const resolvedTarget = await ctx.host.resolveSpawnTarget({
          parentConversationId: baseConvId, profileId: targetProfile,
          ...(effectiveRequestedNodeId ? { requestNodeId: effectiveRequestedNodeId } : {}),
          ...(effectiveRequestedCwd ? { requestCwd: effectiveRequestedCwd } : {}),
          ...(sourceConvId !== undefined ? { fork: true } : {}),
        })
        if (coordRestricted) {
          assertRestrictedNodeMatch(admission.coordinatorConversationId, coordNodeId, resolvedTarget.nodeId, effectiveRequestedNodeId)
          if (effectiveRequestedCwd) {
            await ctx.host.resolveSpawnTarget({
              parentConversationId: admission.coordinatorConversationId, profileId: targetProfile,
              requestNodeId: resolvedTarget.nodeId, requestCwd: effectiveRequestedCwd,
            })
          }
        }

        let finalNodeId = resolvedTarget.nodeId, finalCwd = resolvedTarget.sourceCwd
        if (finalNodeId !== 'local' && !ctx.host.nodeIpc.isOnline(finalNodeId)) {
          throw swarmError('node_offline', `目标节点 '${finalNodeId}' 离线或未注册，无法派工`, 409, { nodeId: finalNodeId })
        }
        await assertModelMcpReady(ctx, resolvedModel?.canonicalModel, finalNodeId)
        await assertDirectoryOnEnv(
          ctx.host.executionEnv(finalNodeId, finalCwd), finalNodeId, finalCwd,
          signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT),
          ...(typeof ctx.host.redact === 'function' ? [{ redact: (text: string) => ctx.host.redact(text) }] : []),
        )

        const now = Date.now()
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
              ...(effectiveRequestedNodeId ? { requestNodeId: effectiveRequestedNodeId } : {}),
              ...(effectiveRequestedCwd ? { requestCwd: effectiveRequestedCwd } : {}),
              ...(sourceConvId !== undefined ? { fork: true } : {}),
              hold: { holdId: `${admission.groupId}:${memberName}`, label: `Swarm group "${admission.groupTitle}" (${admission.groupId}) member @${memberName} (#${created.id})` },
            },
            signal ? { signal } : undefined,
          )) as AcquireWorktreeResult
          acquiredWorktreeId = wt.worktreeId; finalCwd = wt.path; finalNodeId = wt.nodeId
          await ctx.host.updateConversation(created.id, { cwd: wt.path, nodeId: wt.nodeId })
        }

        const initialSummary = readConversationOrUndefined(created.id)
        const initialModel = initialSummary?.model?.trim() || created.model?.trim() || resolvedModel?.canonicalModel || undefined
        const initialThinkingLevel = normalizeThinkingLevel(initialSummary?.thinkingLevel ?? created.thinkingLevel ?? (effort ?? resolvedModel?.tierThinkingLevel))
        const { group: updatedGroup, post } = await groups.addMemberWithBrief(
          admission.groupId,
          {
            name: memberName, conversationId: created.id, profileId: targetProfile, access, isolation,
            nodeId: finalNodeId, cwd: finalCwd,
            ...(initialModel ? { model: initialModel } : {}),
            ...(initialThinkingLevel ? { thinkingLevel: initialThinkingLevel } : {}),
            ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
            ...(sourceConvId !== undefined ? { forked: true } : {}),
            lifecycle: 'active', ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}), createdAt: now,
          },
          input.prompt, { wake },
        )

        const result: DispatchWorkerResult = {
          workerConversationId: created.id, groupId: admission.groupId, name: memberName,
          ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
          postSeq: post.seq, wake: post.wake,
          ...buildWorkerCapacity((updatedGroup ?? groups.getGroup(admission.groupId))?.members, getConfig().maxWorkersPerGroup),
        }
        admission.resolveGate(result)
        return result
      } catch (err) {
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

  const abortWorker = async (input: WorkerIdInput, conversationId: number | undefined, signal?: AbortSignal, callerPrincipal?: string): Promise<AbortWorkerResult> => {
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    const { attempt, settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
    const freshGroup = groups.getGroup(group.id)
    const freshMember = freshGroup?.members.find((m) => m.name === member.name)
    const pausedWakeupCount = attempt.aborted && freshGroup && freshMember ? countPausedUnreadWakeups(freshMember, groups.scanPosts(freshGroup.id, { sinceSeq: freshMember.readCursorSeq, target: freshMember.name }), freshGroup.headSeq) : 0
    groups.syncCoordinatorProjection(group.coordinatorConversationId)
    return { aborted: attempt.aborted, settled, workerConversationId, name: member.name, ...(pausedWakeupCount > 0 ? { pausedWakeupCount } : {}) }
  }

  const switchWorkerModel = async (
    input: SwitchModelInput, conversationId: number | undefined, idempotencyKey?: string, signal?: AbortSignal, callerPrincipal?: string,
  ): Promise<SwitchModelResult> => {
    if (typeof input.model !== 'string' || !input.model.trim()) throw new HelmxError('validation_error', 'model 必须是非空字符串（格式 provider/model 或 tier/<id>）', 400, {})
    if (input.restart !== undefined && typeof input.restart !== 'boolean') throw new HelmxError('validation_error', 'restart 必须是 boolean', 400, { restart: input.restart })
    const requestedModel = input.model.trim(), effort = optNonEmptyStr(input.effort, 'effort'), prompt = optNonEmptyStr(input.prompt, 'prompt'), restart = input.restart === true

    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    if (prompt !== undefined) assertBoardBodySize(prompt)
    const admissionBytes = postAdmissionBytes({ body: prompt ?? '', to: [member.name], idempotencyKey })
    return groups.admitPost(group.id, admissionBytes, async () => {
      if (group.status !== 'active') throw groupClosedError(group.id, '已结单，无法切换模型')
      if (member.lifecycle !== 'active') throw swarmError('swarm_unknown_target', `成员 @${member.name} 已归档，无法切换模型`, 409, { groupId: group.id, name: member.name })

      const summary = readConversationOrUndefined(workerConversationId)
      if (!summary) throw new HelmxError('not_found', `会话 #${workerConversationId} 不存在`, 404, { workerConversationId })

      const makeRes = (c: ConversationSummary, appliedMode: 'live' | 'restarted' | 'idle', postSeq?: number) => {
        const effectiveEffort = normalizeThinkingLevel(c.thinkingLevel)
        return { workerConversationId: c.id, model: c.model, name: member.name, ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}), appliedMode, ...(postSeq !== undefined ? { postSeq } : {}) }
      }

      if (idempotencyKey) {
        const existing = groups.findPostByKey(group.id, idempotencyKey)
        if (existing) return makeRes(summary, restart ? 'restarted' : 'idle', existing.seq)
      }

      const resolvedTargetModel = await resolveEffectiveWorkerModel(ctx, { explicitModel: requestedModel })
      await assertModelMcpReady(ctx, resolvedTargetModel?.canonicalModel ?? requestedModel, summary.nodeId || member.nodeId || 'local')

      const busy = isWorkerBusy(coordinator, member, summary.status, group.id) || summary.status === 'blocked' || (summary.pendingAskCount ?? 0) > 0
      let appliedMode: 'live' | 'restarted' | 'idle' = busy ? 'live' : 'idle'
      if (restart && busy) {
        const { settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
        if (!settled) {
          throw swarmError(
            'swarm_worker_busy',
            `成员 @${member.name} (#${workerConversationId}) 刹停后尚未稳定（settled=false），无法立即重启切换模型；请稍后检查 swarm_board_status 重试`,
            409, { workerConversationId, name: member.name },
          )
        }
        appliedMode = 'restarted'
      }

      const updated = await ctx.host.updateConversationGuarded(
        workerConversationId, { model: requestedModel, ...(effort ? { thinkingLevel: effort } : {}) },
        { expectedOwnership: 'helmx', ...(appliedMode !== 'restarted' ? { rejectIfPendingAsk: true } : {}) },
      )
      const nextModel = updated.model?.trim(), nextThinkingLevel = normalizeThinkingLevel(updated.thinkingLevel)
      await groups.mutateGroup(group.id, (draft) => {
        const target = draft.members.find((m) => m.name === member.name)
        if (target) {
          if (nextModel) target.model = nextModel
          if (nextThinkingLevel !== undefined) target.thinkingLevel = nextThinkingLevel
          else delete target.thinkingLevel
        }
        return { group: draft, result: undefined }
      })

      const effectiveBrief = prompt ?? (appliedMode === 'restarted'
        ? `模型已切换至 ${updated.model}${nextThinkingLevel !== undefined ? `（思考等级 ${nextThinkingLevel}）` : ''}，请基于当前工作区与黑板状态继续未完成任务。`
        : undefined)
      if (effectiveBrief) {
        const post = await groups.appendPost(group.id, {
          from: 'coordinator', to: [member.name], resolvedTargets: [member.name],
          wake: true, kind: 'brief', refs: [], body: effectiveBrief, ...(idempotencyKey ? { idempotencyKey } : {}),
        })
        return makeRes(updated, appliedMode, post.seq)
      }
      groups.syncCoordinatorProjection(group.coordinatorConversationId)
      return makeRes(updated, appliedMode)
    })
  }

  const inspectWorker = async (input: WorkerIdInput, conversationId: number | undefined, callerPrincipal?: string): Promise<InspectWorkerResult> => {
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    if (conversationId !== undefined && group.coordinatorConversationId !== conversationId && !group.members.some((m) => m.conversationId === conversationId && m.lifecycle === 'active')) {
      throw swarmError('conversation_scope_violation', `当前会话 #${conversationId} 无权检视协作组 '${group.id}' 成员`, 403, { conversationId, groupId: group.id })
    }
    const [detail, artifacts] = await Promise.all([ctx.host.getConversationDetail(workerConversationId, { limit: 20 }), ctx.host.listArtifacts(workerConversationId)])
    return {
      conversationId: detail.id, groupId: group.id, name: member.name, ...(member.worktreeId ? { worktreeId: member.worktreeId } : {}),
      title: detail.title, profileId: detail.profileId, status: detail.status, doing: detail.doing ?? null, completionSeq: detail.completionSeq,
      artifacts: artifacts.map((a) => ({ id: a.id, name: a.name, size: a.size })),
      recentEntries: recentEntrySummaries(ctx.host, detail.entries),
    }
  }

  const archiveWorker = async (
    input: ArchiveWorkerInput, conversationId: number | undefined, signal?: AbortSignal, callerPrincipal?: string,
  ): Promise<{
    archived: true; workerConversationId: number; name: string
    activeWorkerCount: number; maxWorkersPerGroup: number; remainingWorkerSlots: number; uncleanedWorktree?: UncleanedWorktreeInfo
  }> => {
    const capacityOf = (groupId: string) => buildWorkerCapacity(groups.getGroup(groupId)?.members, getConfig().maxWorkersPerGroup)
    const { group, member, workerConversationId } = resolveTargetWorker(input, conversationId, callerPrincipal)
    assertCoordinatorAuthority(conversationId, group, callerPrincipal)
    const idFields = { workerConversationId, name: member.name }
    const finishArchived = async () => {
      await ensureArchivedTag(workerConversationId)
      if (groups.getGroup(group.id)?.pendingWorkerErrorAcks !== undefined) await groups.acknowledgeArchivedWorkerErrors(group.id)
      return { archived: true as const, ...idFields, ...capacityOf(group.id) }
    }
    if (member.lifecycle === 'archived') return finishArchived()
    assertNotBusy(group.id, member, readMemberRuntime(member), `成员 @${member.name} (${memberDisplayRef(member)}) 当前正在运行或结算，拒绝归档（请先 abort_worker 或等待结束）`)

    return enqueueDispatch(`group:${group.id}`, async () => {
      const freshMember = groups.getGroup(group.id)?.members.find((m) => m.name === member.name)
      if (!freshMember || freshMember.lifecycle === 'archived') return finishArchived()
      assertNotBusy(group.id, freshMember, readMemberRuntime(freshMember), `成员 @${freshMember.name} (${memberDisplayRef(freshMember)}) 已进入运行，拒绝归档`)

      let retainedEntry: RetainedWorktreeInfo | undefined, uncleanedWorktree: UncleanedWorktreeInfo | undefined
      const wt = await checkMemberWorktree(ctx, freshMember, signal)
      if (wt && input.keepWorktree !== true && input.force !== true && wt.inspected.exists && (wt.isDirty || wt.unmergedCommits > 0)) {
        const branch = wt.inspected.currentBranch ?? wt.inspected.record.branch
        throw swarmError(
          'swarm_worktree_unmerged',
          `成员 @${freshMember.name} 的工作树 ${wt.worktreeId} (branch: ${branch}) 存在未提交改动(${wt.inspected.summary.dirtyFileCount})或未合入提交(${wt.unmergedCommits})；请先合入或传 keepWorktree: true / force: true`,
          409, { groupId: group.id, memberName: freshMember.name, worktreeId: wt.worktreeId, branch, path: wt.inspected.record.path, dirtyCount: wt.inspected.summary.dirtyFileCount, commitsAhead: wt.unmergedCommits },
        )
      }
      if (wt) {
        const settled = await settleMemberWorktree(ctx, group.id, wt, {
          keepWorktree: input.keepWorktree === true, force: input.force === true, allowUnverifiedUsage: input.allowUnverifiedUsage === true, signal,
        })
        retainedEntry = settled.retained; uncleanedWorktree = settled.uncleaned
      }

      await groups.mutateGroup(group.id, (draft) => {
        const preActive = draft.members.filter((m) => m.lifecycle === 'active')
        const matchedWatermark = draft.lastStallWatermark !== undefined && draft.lastStallWatermark === computeActiveStallWatermark(draft.headSeq, preActive, readMemberRuntime)
        const target = draft.members.find((m) => m.name === freshMember.name)
        const now = Date.now()
        if (target) {
          archiveMemberDraft(target, now, readMemberRuntime, { clearTaskState: true })
          if (input.acknowledgeError === true && target.archivedFailureTaskId !== undefined && draft.pendingWorkerErrorAcks !== 'all') {
            draft.pendingWorkerErrorAcks = [...(draft.pendingWorkerErrorAcks ?? []), target.conversationId]
          }
        }
        if (matchedWatermark) {
          const remainingActive = draft.members.filter((m) => m.lifecycle === 'active')
          if (remainingActive.length > 0) draft.lastStallWatermark = computeActiveStallWatermark(draft.headSeq, remainingActive, readMemberRuntime)
          else delete draft.lastStallWatermark
        }
        if (retainedEntry) draft.retainedWorktrees = [...(draft.retainedWorktrees ?? []).filter((i) => i.worktreeId !== retainedEntry.worktreeId), retainedEntry]
        draft.updatedAt = now
        return { group: draft, result: undefined }
      })

      const freshSummary = readConversationOrUndefined(workerConversationId)
      if (freshSummary) await setConversationTags(ctx, freshSummary, ARCHIVED_WORKER_TAG, [WORKER_TAG])
      if (input.acknowledgeError === true && groups.getGroup(group.id)?.pendingWorkerErrorAcks !== undefined) {
        await groups.acknowledgeArchivedWorkerErrors(group.id)
      }
      await groups.afterMemberArchived(group.id)
      return { archived: true, ...idFields, ...capacityOf(group.id), ...(uncleanedWorktree !== undefined ? { uncleanedWorktree } : {}) }
    })
  }

  return { dispatchWorker, abortWorker, switchWorkerModel, inspectWorker, archiveWorker }
}
