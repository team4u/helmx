import { assertBoardBodySize, postAdmissionBytes } from './admission.js'
import { optionalModelCatalog, switchChildModel } from '../conversation-guards.js'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import {
  nodeResource, omitUndefined,
  DEFAULT_PROFILE_ID, HelmxError, assertDirectoryOnEnv, assertProfileId, parseModelTierRef,
  type ConversationSummary, type HelmxPluginContext,
} from '@helmx/protocol'
import { assertCanDispatch, assertIndependentBrief, type ExecutionSource, type SpawnParent, MODEL_MCP_READINESS_CAPABILITY_ID, type AcquireWorktreeResult, type ModelMcpReadinessCapability } from '../contracts.js'
import { assertWorkerConversationId, assertWorkerCwd, assertWorkerNodeId, recentEntrySummaries } from '../entry-text.js'
import {
  ARCHIVED_WORKER_TAG, SWARM_PLUGIN_ID, WORKER_TAG, assertGroupId, assertMemberName, groupClosedError, memberDisplayRef,
  managementSender, normalizeThinkingLevel, setConversationTags, swarmError,
  type CollabGroupRecord, type GroupMemberState, type RetainedWorktreeInfo,
  type SwarmCoordinator, type UncleanedWorktreeInfo, type WorkerAccess, type WorkerIsolation,
} from './contracts.js'
import {
  abortAndWaitForWorkerSettled, archiveMemberDraft, assertCoordinatorAuthority, assertOtherWorker, buildWorkerCapacity,
  createSwarmDispatchGuard, isWorkerBusy, resolveCoordinatorGroup,
  type DispatchWorkerResult, type SwarmDispatchGuard,
} from './actions-group.js'
import { worktrees } from '../worktree/access.js'
import { guardGroup, guardMember, memberChain } from './access.js'
import { computeActiveStallWatermark } from './board-stall.js'
import { findMemberBrief } from './board-router.js'
import {
  WORKTREE_PLUGIN_ID, checkMemberWorktree, memberHoldId, cleanupManagedWorktree, releaseWorktreeHold, settleMemberWorktree,
} from './worktree-bridge.js'
import type {
  AbortWorkerResult, ArchiveWorkerInput, ArchiveWorkerResult, DispatchInput, InspectWorkerResult, SwitchModelInput, SwitchModelResult, WorkerIdInput,
} from './action-schemas.js'

export type { DispatchInput, InspectWorkerResult }

interface ResolvedWorkerModel {
  readonly canonicalModel: string; readonly tierThinkingLevel?: string; readonly defaultNodeId?: string; readonly defaultCwd?: string
}

async function resolveEffectiveWorkerModel(
  ctx: Pick<HelmxPluginContext, 'host'>, requested?: string,
): Promise<ResolvedWorkerModel | undefined> {
  const catalog = await optionalModelCatalog(ctx.host)
  const raw = requested || catalog?.defaultModel?.trim()
  if (!raw) return undefined
  const tierId = parseModelTierRef(raw)
  const tier = tierId !== undefined ? catalog?.modelTiers?.find((entry) => entry.id === tierId) : undefined
  const canonicalModel = tier?.model.trim() ?? raw
  const entry = catalog?.models.find((m) => `${m.provider}/${m.modelId}` === canonicalModel)
  return omitUndefined({
    canonicalModel,
    tierThinkingLevel: tier?.thinkingLevel?.trim() || undefined,
    defaultNodeId: tier?.defaultNodeId?.trim() || entry?.defaultNodeId?.trim() || undefined,
    defaultCwd: tier?.defaultCwd?.trim() || entry?.defaultCwd?.trim() || undefined,
  })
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
  const { getConfig, readConversationOrUndefined, reportError, enqueueDispatch, track, groups } = coordinator

  const ensureArchivedTag = async (id: number): Promise<void> => {
    const cur = readConversationOrUndefined(id)
    if (cur?.tags.includes(WORKER_TAG)) await setConversationTags(ctx, cur, ARCHIVED_WORKER_TAG, [WORKER_TAG])
  }

  const assertNotBusy = (groupId: string, m: Pick<GroupMemberState, 'name' | 'conversationId'>, s: ConversationSummary | undefined, msg: string): void => {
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
    const name = input.name === undefined ? undefined : assertMemberName(input.name)
    const workerId = input.workerConversationId === undefined ? undefined : assertWorkerConversationId(input.workerConversationId)
    const selector = workerId ?? name
    if (selector === undefined) throw new HelmxError('validation_error', '必须指定 workerConversationId 或成员名 name', 400)
    const found = input.groupId === undefined && workerId !== undefined ? groups.findWorkerMember(workerId) : undefined
    const group = input.groupId !== undefined ? groups.getGroup(assertGroupId(input.groupId))
      : workerId !== undefined ? found?.group : callerConvId !== undefined ? groups.findLatestGroupForConversation(callerConvId) : undefined
    const member = found?.member ?? (group && groups.findMember(group, selector))
    if (!group || !member) {
      if (workerId !== undefined) throw swarmError('not_found', `会话 #${workerId} 不是 ${SWARM_PLUGIN_ID} 登记的协作组成员`, 404, { workerConversationId: workerId })
      if (!group) throw swarmError('swarm_group_not_found', '未找到目标协作组', 404)
      throw swarmError('swarm_unknown_target', `协作组 '${group.id}' 中不存在成员 '${name}'`, 404, { groupId: group.id, name })
    }
    if (name !== undefined && member.name !== name) throw new HelmxError('validation_error', 'workerConversationId 与 name 指向不同成员', 400)
    return { group, member, workerConversationId: member.conversationId }
  }

  const managedWorker = (input: WorkerIdInput, caller: number | undefined, principal?: string) => {
    const target = resolveTargetWorker(input, caller, principal)
    assertCoordinatorAuthority(caller, target.group, principal, input.groupId !== undefined || input.workerConversationId !== undefined)
    return target
  }

  const dispatchWorker = async (
    input: DispatchInput, conversationId: number | undefined, signal?: AbortSignal, idempotencyKey?: string, callerPrincipal?: string, source?: ExecutionSource, upstream?: SpawnParent,
  ): Promise<DispatchWorkerResult> => {
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new HelmxError('validation_error', 'dispatch_worker 需要 prompt（非空文本）', 400, {})
    const group = resolveCoordinatorGroup(groups, input.groupId, conversationId, true, callerPrincipal)
    const checkGroup = guardGroup(ctx.host, group, 'run', 'run')
    const spawnParent = assertCanDispatch(ctx, group.coordinatorConversationId, conversationId, upstream)
    if (conversationId !== undefined && conversationId !== group.coordinatorConversationId) {
      const { profileId } = ctx.host.getConversation(conversationId)
      if ((await ctx.host.profiles.get(profileId))?.restrictToCwd) {
        throw swarmError('path_outside_workspace', '受工作目录限制的会话不能借用其他主控的执行环境派工', 403)
      }
    }
    const memberName = assertMemberName(input.name)
    const admissionBytes = postAdmissionBytes({ body: input.prompt, to: [memberName], idempotencyKey })
    return groups.admitPost(group.id, admissionBytes, () => dispatchAdmittedWorker(input, group, checkGroup, memberName, managementSender(group, conversationId), signal, idempotencyKey, source, spawnParent))
  }

  const dispatchAdmittedWorker = async (
    input: DispatchInput, group: CollabGroupRecord, checkGroup: () => void, memberName: string, from: string, signal?: AbortSignal, idempotencyKey?: string, source?: ExecutionSource, spawnParent?: SpawnParent,
  ): Promise<DispatchWorkerResult> => {
    const access: WorkerAccess = input.access ?? 'readwrite'
    if (access !== 'readwrite' && access !== 'readonly') throw new HelmxError('validation_error', `access 非法（期望 readwrite | readonly，收到：${String(access)}）`, 400, {})
    const isolation: WorkerIsolation = input.isolation ?? 'inherit'
    if (isolation !== 'inherit' && isolation !== 'worktree') throw new HelmxError('validation_error', `isolation 非法（期望 inherit | worktree，收到：${String(isolation)}）`, 400, {})
    if (input.wake !== undefined && typeof input.wake !== 'boolean') throw new HelmxError('validation_error', `wake 必须是布尔值（收到：${String(input.wake)}）`, 400, {})
    const wake = input.wake ?? true
    if (input.forkEntryId !== undefined && input.forkFrom === undefined) throw new HelmxError('validation_error', '指定 forkEntryId 时必须同时指定 forkFrom', 400, {})

    const checkMember = () => ctx.host.assertResourceAccess(memberChain(group.id, memberName), 'run')
    checkMember()
    let checkSource: (() => void) | undefined
    let sourceConvId: number | undefined
    if (input.forkFrom !== undefined) {
      const token = input.forkFrom.trim()
      if (token === 'coordinator') sourceConvId = group.coordinatorConversationId
      else {
        const peer = groups.findMember(group, token.startsWith('@') ? token.slice(1) : token)
        if (!peer) throw swarmError('swarm_unknown_target', `forkFrom 目标成员 '${token}' 不存在`, 404, { groupId: group.id, forkFrom: token })
        checkSource = guardMember(ctx.host, group.id, peer, 'read')
        sourceConvId = peer.conversationId
      }
    }

    const check = () => { checkGroup(); checkMember(); checkSource?.() }
    const sourceSummary = sourceConvId !== undefined ? readConversationOrUndefined(sourceConvId) : undefined
    const coordSummary = readConversationOrUndefined(group.coordinatorConversationId)
    let targetProfile = sourceSummary?.profileId ?? coordSummary?.profileId ?? DEFAULT_PROFILE_ID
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
    const resolvedModel = await resolveEffectiveWorkerModel(ctx, model || profileRecord.model?.trim() || sourceSummary?.model?.trim())

    // Serialize admission only. The shared dispatch promise must not hold the group queue.
    const { result } = await enqueueDispatch(`group:${group.id}`, async () => {
      check()
      const fresh = groups.getGroup(group.id)
      if (!fresh || fresh.status !== 'active' || dispatchGuard.isClosing(group.id)) throw groupClosedError(group.id, '已不可用或已结单')
      const existing = groups.findMember(fresh, memberName)
      if (existing) {
        if (idempotencyKey && existing.dispatchKey === ctx.host.redact(idempotencyKey)) {
          guardMember(ctx.host, fresh.id, existing, 'read')
          const briefPost = findMemberBrief(groups.scanPosts, fresh, existing)
          return {
            result: {
              workerConversationId: existing.conversationId, groupId: fresh.id, name: existing.name,
              ...existing.dispatchSnapshot,
              ...(existing.worktreeId ? { worktreeId: existing.worktreeId } : {}),
              postSeq: existing.briefPostSeq ?? briefPost?.seq ?? existing.lastWakeTaskSeq ?? fresh.headSeq,
              wake: briefPost?.wake ?? true,
              ...buildWorkerCapacity(fresh.members, getConfig().maxWorkersPerGroup),
            },
          }
        }
        throw swarmError('swarm_member_conflict', `协作组 '${fresh.id}' 中成员名 '${memberName}' 已被占用`, 409, { groupId: fresh.id, name: memberName })
      }
      assertIndependentBrief(ctx, fresh.coordinatorConversationId, source, input.prompt)
      const delegation = ctx.host.captureDelegation()
      const run = () => track(`dispatch-worker:${fresh.id}:${memberName}`, () => ctx.host.withDelegation(delegation, () => recruit(fresh)))
      return { result: dispatchGuard.start(fresh, memberName, idempotencyKey, getConfig, run, source, ctx.host.redact(input.prompt.trim())) }
    })
    return result

    async function recruit({ id: groupId, title, coordinatorConversationId }: CollabGroupRecord): Promise<DispatchWorkerResult> {
      let createdId: number | undefined
      let acquiredWorktreeId: string | undefined
      try {
        const baseConvId = sourceConvId ?? coordinatorConversationId
        const isPeerFork = sourceConvId !== undefined && sourceConvId !== coordinatorConversationId
        const activeCoord = readConversationOrUndefined(coordinatorConversationId) ?? coordSummary
        const activeBase = readConversationOrUndefined(baseConvId) ?? (sourceConvId !== undefined ? sourceSummary : coordSummary)
        const coordProfile = isPeerFork && activeCoord
          ? (activeCoord.profileId === targetProfile ? profileRecord : await ctx.host.profiles.get(activeCoord.profileId)) : undefined
        const coordRestricted = coordProfile?.restrictToCwd === true
        const coordNodeId = activeCoord?.nodeId ?? 'local'

        // Apply generic ModelCatalogEntry.{defaultNodeId, defaultCwd} when caller omits nodeId/cwd (same-node cwd guard).
        const effectiveRequestedNodeId = requestedNodeId ?? resolvedModel?.defaultNodeId
        const predictedNodeId = effectiveRequestedNodeId ?? activeBase?.nodeId ?? 'local'
        const effectiveRequestedCwd = requestedCwd ?? (resolvedModel?.defaultCwd !== undefined && predictedNodeId === (resolvedModel?.defaultNodeId ?? 'local') ? resolvedModel.defaultCwd : undefined)

        if (coordRestricted) assertRestrictedNodeMatch(coordinatorConversationId, coordNodeId, predictedNodeId, effectiveRequestedNodeId)

        const spawnTarget = {
          parentConversationId: baseConvId, profileId: targetProfile,
          ...(effectiveRequestedNodeId ? { requestNodeId: effectiveRequestedNodeId } : {}),
          ...(effectiveRequestedCwd ? { requestCwd: effectiveRequestedCwd } : {}),
          ...(sourceConvId !== undefined ? { fork: true } : {}),
        }
        const resolvedTarget = await ctx.host.resolveSpawnTarget(spawnTarget)
        if (coordRestricted) {
          assertRestrictedNodeMatch(coordinatorConversationId, coordNodeId, resolvedTarget.nodeId, effectiveRequestedNodeId)
          if (effectiveRequestedCwd) {
            await ctx.host.resolveSpawnTarget({
              parentConversationId: coordinatorConversationId, profileId: targetProfile,
              requestNodeId: resolvedTarget.nodeId, requestCwd: effectiveRequestedCwd,
            })
          }
        }

        let finalNodeId = resolvedTarget.nodeId, finalCwd = resolvedTarget.sourceCwd
        const checkTarget = () => {
          check()
          ctx.host.assertResourceAccess([nodeResource(finalNodeId)], 'run')
          if (isolation === 'worktree') {
            ctx.host.assertResourceAccess([worktrees], 'manage')
            ctx.host.assertResourceAccess([nodeResource(finalNodeId)], 'write')
          }
        }
        checkTarget()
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
        const workerTitle = (input.title?.trim() || `[${title}] @${memberName}`).slice(0, 80)
        checkTarget()
        const created = sourceConvId !== undefined
          ? await ctx.host.forkConversation(sourceConvId, {
              ...(input.forkEntryId !== undefined ? { entryId: input.forkEntryId } : {}),
              title: workerTitle, parentConversationId: coordinatorConversationId, ownedBy: 'helmx',
            })
          : await ctx.host.createConversation({
              title: workerTitle, profileId: targetProfile, tags: [WORKER_TAG],
              parentConversationId: coordinatorConversationId, nodeId: finalNodeId, cwd: finalCwd,
              ownedBy: 'helmx', ...(model ? { model } : {}),
            })
        createdId = created.id
        const worker = ctx.host.guardConversationAccess(created.id, wake ? 'run' : 'read')
        checkTarget()

        if (sourceConvId !== undefined || effort !== undefined) {
          await ctx.host.updateConversation(created.id, {
            profileId: targetProfile, tags: [WORKER_TAG], nodeId: finalNodeId, cwd: finalCwd,
            ...(model ? { model } : {}), ...(effort ? { thinkingLevel: effort } : {}),
          })
        }

        if (isolation === 'worktree') {
          checkTarget(); worker()
          const wt = (await ctx.host.invokeAction(
            WORKTREE_PLUGIN_ID, 'acquire_worktree',
            {
              ...spawnTarget, conversationId: created.id,
              hold: { holdId: memberHoldId(groupId, memberName), label: `Swarm group "${title}" (${groupId}) member @${memberName} (#${created.id})` },
            },
            signal ? { signal } : undefined,
          )) as AcquireWorktreeResult
          acquiredWorktreeId = wt.worktreeId; finalCwd = wt.path; finalNodeId = wt.nodeId
          checkTarget(); worker()
          await ctx.host.updateConversation(created.id, { cwd: wt.path, nodeId: wt.nodeId })
        }

        const initialSummary = readConversationOrUndefined(created.id)
        const initialModel = initialSummary?.model?.trim() || created.model?.trim() || resolvedModel?.canonicalModel || undefined
        const initialThinkingLevel = normalizeThinkingLevel(initialSummary?.thinkingLevel ?? created.thinkingLevel ?? (effort ?? resolvedModel?.tierThinkingLevel))
        const dispatchSnapshot = omitUndefined({ model: initialModel, effort: initialThinkingLevel })
        const { group: updatedGroup, post } = await groups.addMemberWithBrief(
          groupId,
          {
            name: memberName, conversationId: created.id, profileId: targetProfile, access, isolation,
            nodeId: finalNodeId, cwd: finalCwd,
            dispatchSnapshot, ...(spawnParent && { spawnParent }),
            ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
            ...(sourceConvId !== undefined ? { forked: true } : {}),
            lifecycle: 'active', ...(source && { source }), ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}), createdAt: now,
          },
          input.prompt, { wake, from, assertBeforeCommit() {
            checkTarget(); worker()
            if (wake) ctx.host.guardConversationAccess(created.id, 'send')
          } },
        )

        return {
          workerConversationId: created.id, groupId, name: memberName,
          ...dispatchSnapshot,
          ...(acquiredWorktreeId ? { worktreeId: acquiredWorktreeId } : {}),
          postSeq: post.seq, wake: post.wake,
          ...buildWorkerCapacity((updatedGroup ?? groups.getGroup(groupId))?.members, getConfig().maxWorkersPerGroup),
        }
      } catch (err) {
        if (createdId !== undefined) {
          reportError(`协作组 ${groupId} 成员 @${memberName} (#${createdId}) 派工失败，执行回滚`, err)
          await ensureArchivedTag(createdId).catch(error => reportError('派工回滚时归档成员失败', error))
        }
        if (acquiredWorktreeId) {
          try { await cleanupManagedWorktree(ctx, acquiredWorktreeId, memberHoldId(groupId, memberName)) }
          catch (error) {
            reportError(`派工回滚时保留了工作树 ${acquiredWorktreeId}`, error)
            await releaseWorktreeHold(ctx, groupId, memberName, acquiredWorktreeId).catch(e => reportError('派工回滚时释放持有锁失败', e))
          }
        }
        throw err
      }
    }
  }

  const abortWorker = async (input: WorkerIdInput, conversationId: number | undefined, signal?: AbortSignal, callerPrincipal?: string): Promise<AbortWorkerResult> => {
    const { group, member, workerConversationId } = managedWorker(input, conversationId, callerPrincipal)
    assertOtherWorker(conversationId, workerConversationId)
    const check = guardMember(ctx.host, group.id, member, 'control')
    const { attempt, settled } = await abortAndWaitForWorkerSettled(ctx, coordinator, group.id, member, signal)
    check()
    const freshGroup = groups.getGroup(group.id)
    const freshMember = freshGroup?.members.find((m) => m.name === member.name)
    const pausedWakeupCount = attempt.aborted && freshGroup && freshMember ? groups.countPausedWakeups(freshGroup, freshMember) : 0
    groups.syncCoordinatorProjection(group.coordinatorConversationId)
    return { aborted: attempt.aborted, settled, workerConversationId, name: member.name, ...(pausedWakeupCount > 0 ? { pausedWakeupCount } : {}) }
  }

  const switchWorkerModel = async (
    input: SwitchModelInput, conversationId: number | undefined, idempotencyKey?: string, signal?: AbortSignal, callerPrincipal?: string,
  ): Promise<SwitchModelResult> => {
    if (typeof input.model !== 'string' || !input.model.trim()) throw new HelmxError('validation_error', 'model 必须是非空字符串（格式 provider/model 或 tier/<id>）', 400, {})
    if (input.restart !== undefined && typeof input.restart !== 'boolean') throw new HelmxError('validation_error', 'restart 必须是 boolean', 400, { restart: input.restart })
    const requestedModel = input.model.trim(), effort = optNonEmptyStr(input.effort, 'effort'), prompt = optNonEmptyStr(input.prompt, 'prompt'), restart = input.restart === true

    const { group, member, workerConversationId } = managedWorker(input, conversationId, callerPrincipal)
    if (restart) assertOtherWorker(conversationId, workerConversationId)
    const control = guardMember(ctx.host, group.id, member, 'control', 'write')
    const wake = prompt !== undefined || restart ? guardMember(ctx.host, group.id, member, 'run') : undefined
    const check = () => { control(); wake?.() }
    if (prompt !== undefined) assertBoardBodySize(prompt)
    const admissionBytes = postAdmissionBytes({ body: prompt ?? '', to: [member.name], idempotencyKey })
    return groups.admitPost(group.id, admissionBytes, async () => {
      if (group.status !== 'active') throw groupClosedError(group.id, '已结单，无法切换模型')
      if (member.lifecycle !== 'active') throw swarmError('swarm_unknown_target', `成员 @${member.name} 已归档，无法切换模型`, 409, { groupId: group.id, name: member.name })

      const summary = readConversationOrUndefined(workerConversationId)
      if (!summary) throw new HelmxError('not_found', `会话 #${workerConversationId} 不存在`, 404, { workerConversationId })

      const makeRes = (c: { model: string; thinkingLevel?: string }, appliedMode: SwitchModelResult['appliedMode'], postSeq?: number) =>
        omitUndefined({ workerConversationId, model: c.model, name: member.name, effort: normalizeThinkingLevel(c.thinkingLevel), appliedMode, postSeq })

      if (idempotencyKey) {
        const existing = groups.findPostByKey(group.id, idempotencyKey)
        if (existing) return makeRes(summary, restart ? 'restarted' : 'idle', existing.seq)
      }

      const resolvedTargetModel = await resolveEffectiveWorkerModel(ctx, requestedModel)
      await assertModelMcpReady(ctx, resolvedTargetModel?.canonicalModel ?? requestedModel, summary.nodeId || member.nodeId || 'local')

      check()
      const busy = isWorkerBusy(coordinator, member, summary.status, group.id) || (summary.pendingAskCount ?? 0) > 0
      let appliedMode: SwitchModelResult['appliedMode'] = busy ? 'live' : 'idle'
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

      check()
      const updated = await switchChildModel(ctx.host, workerConversationId, requestedModel, effort, appliedMode)
      const nextThinkingLevel = updated.thinkingLevel
      const effectiveBrief = prompt ?? (appliedMode === 'restarted'
        ? `模型已切换至 ${updated.model}${nextThinkingLevel !== undefined ? `（思考等级 ${nextThinkingLevel}）` : ''}，请基于当前工作区与黑板状态继续未完成任务。`
        : undefined)
      if (effectiveBrief) {
        const post = await groups.appendPost(group.id, {
          assertBeforeCommit: check, from: managementSender(group, conversationId), to: [member.name], resolvedTargets: [member.name],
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
    if (callerPrincipal && conversationId !== undefined && group.coordinatorConversationId !== conversationId && !group.members.some((m) => m.conversationId === conversationId && m.lifecycle === 'active')) {
      throw swarmError('conversation_scope_violation', `当前会话 #${conversationId} 无权检视协作组 '${group.id}' 成员`, 403, { conversationId, groupId: group.id })
    }
    const check = guardMember(ctx.host, group.id, member, 'read')
    const [detail, artifacts] = await Promise.all([ctx.host.getConversationDetail(workerConversationId, { limit: 20 }), ctx.host.listArtifacts(workerConversationId)])
    check()
    return {
      conversationId: detail.id, groupId: group.id, name: member.name, ...(member.worktreeId ? { worktreeId: member.worktreeId } : {}),
      title: detail.title, profileId: detail.profileId, status: detail.status, doing: detail.doing ?? null, completionSeq: detail.completionSeq,
      artifacts: artifacts.map((a) => ({ id: a.id, name: a.name, size: a.size })),
      recentEntries: recentEntrySummaries(ctx.host, detail.entries),
    }
  }

  const archiveWorker = async (
    input: ArchiveWorkerInput, conversationId: number | undefined, signal?: AbortSignal, callerPrincipal?: string,
  ): Promise<ArchiveWorkerResult & { archived: true; name: string }> => {
    const capacityOf = (groupId: string) => buildWorkerCapacity(groups.getGroup(groupId)?.members, getConfig().maxWorkersPerGroup)
    const { group, member, workerConversationId } = managedWorker(input, conversationId, callerPrincipal)
    assertOtherWorker(conversationId, workerConversationId)
    const check = guardMember(ctx.host, group.id, member, 'manage', 'write')
    const idFields = { workerConversationId, name: member.name }
    const finishArchived = async () => {
      await ensureArchivedTag(workerConversationId)
      if (groups.getGroup(group.id)?.pendingWorkerErrorAcks !== undefined) await groups.acknowledgeArchivedWorkerErrors(group.id)
      return { archived: true as const, ...idFields, ...capacityOf(group.id) }
    }
    if (member.lifecycle === 'archived') return finishArchived()
    assertNotBusy(group.id, member, readConversationOrUndefined(member.conversationId), `成员 @${member.name} (${memberDisplayRef(member)}) 当前正在运行或结算，拒绝归档（请先 abort_worker 或等待结束）`)

    return enqueueDispatch(`group:${group.id}`, async () => {
      check()
      const freshMember = groups.getGroup(group.id)?.members.find((m) => m.name === member.name)
      if (!freshMember || freshMember.lifecycle === 'archived') return finishArchived()
      assertNotBusy(group.id, freshMember, readConversationOrUndefined(freshMember.conversationId), `成员 @${freshMember.name} (${memberDisplayRef(freshMember)}) 已进入运行，拒绝归档`)

      let retainedEntry: RetainedWorktreeInfo | undefined, uncleanedWorktree: UncleanedWorktreeInfo | undefined
      const wt = await checkMemberWorktree(ctx, freshMember, signal)
      if (wt?.retained && input.keepWorktree !== true && input.force !== true) {
        const { branch, path, worktreeId, commitsAhead } = wt.retained
        throw swarmError(
          'swarm_worktree_unmerged',
          `成员 @${freshMember.name} 的工作树 ${worktreeId} (branch: ${branch}) 存在未提交改动(${wt.dirtyCount})或未合入提交(${commitsAhead})；请先合入或传 keepWorktree: true / force: true`,
          409, { groupId: group.id, memberName: freshMember.name, worktreeId, branch, path, dirtyCount: wt.dirtyCount, commitsAhead },
        )
      }
      if (wt) {
        check()
        const settled = await settleMemberWorktree(ctx, group.id, wt, {
          keepWorktree: input.keepWorktree === true, force: input.force === true, allowUnverifiedUsage: input.allowUnverifiedUsage === true, signal,
        })
        retainedEntry = settled.retained; uncleanedWorktree = settled.uncleaned
      }

      await groups.updateGroupMeta(group.id, (draft) => {
        check()
        const preActive = draft.members.filter((m) => m.lifecycle === 'active')
        const matchedWatermark = draft.lastStallWatermark !== undefined && draft.lastStallWatermark === computeActiveStallWatermark(draft.headSeq, preActive, readConversationOrUndefined)
        const target = draft.members.find((m) => m.name === freshMember.name)
        const now = Date.now()
        if (target) {
          archiveMemberDraft(target, now, readConversationOrUndefined, { clearTaskState: true })
          if (input.acknowledgeError === true && target.archivedFailureTaskId !== undefined && draft.pendingWorkerErrorAcks !== 'all') {
            draft.pendingWorkerErrorAcks = [...(draft.pendingWorkerErrorAcks ?? []), target.conversationId]
          }
        }
        if (matchedWatermark) {
          const remainingActive = draft.members.filter((m) => m.lifecycle === 'active')
          if (remainingActive.length > 0) draft.lastStallWatermark = computeActiveStallWatermark(draft.headSeq, remainingActive, readConversationOrUndefined)
          else delete draft.lastStallWatermark
        }
        if (retainedEntry) draft.retainedWorktrees = [...(draft.retainedWorktrees ?? []).filter((i) => i.worktreeId !== retainedEntry.worktreeId), retainedEntry]
        draft.updatedAt = now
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

  return { dispatchWorker, abortWorker, switchWorkerModel, inspectWorker, archiveWorker, resolveTargetWorker }
}
