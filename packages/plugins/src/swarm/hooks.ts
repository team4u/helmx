import {
  escapeXml,
  isPluginSummaryActive,
  isSkillAvailable,
  parseLeadingSkillInvocations,
  type ExternalAgentMcpActionTool,
  type HelmxPluginContext,
} from '@helmx/protocol'
import {
  COLLABORATION_TOOL_CAPABILITY_IDS,
  DISPATCH_TOOLS_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  collectCapabilityToolNames,
} from '../contracts.js'
import { isTopLevelHumanConversation } from '../shared-helpers.js'
import {
  ACTIVE_SWARM_GROUP_SECTION_ID,
  ARCHIVED_WORKER_TAG,
  COORDINATOR_TAG,
  SWARM_PLUGIN_ID,
  SWARM_SKILL_ID,
  WORKER_TAG,
  coordinatorActiveSpawnError,
  nativeRuntimeKey,
  type SwarmCoordinator,
} from './contracts.js'
import { activeSwarmGroupExternalWorkerSection, activeSwarmGroupWorkerSection } from './board-router.js'
import { checkCoordinatorEligibility, ensureCoordinatorGroup, getInflightGroupCreation } from './actions.js'
import { collectMemberLastReplySummary } from './recovery.js'

export { activeSwarmGroupExternalWorkerSection, activeSwarmGroupWorkerSection }

const INELIGIBLE_SWARM_SLASH_REASON =
  '不能在子成员或后台会话中使用 /skill:swarm 发起协同，请在顶层对话输入 /skill:swarm <任务>'

async function isSwarmSkillAllowed(ctx: HelmxPluginContext, profileId: string): Promise<boolean> {
  const [profile, allSkills] = await Promise.all([ctx.host.profiles.get(profileId), ctx.host.skills.list()])
  const skill = allSkills.find((s) => s.id === SWARM_SKILL_ID)
  if (profile === undefined || skill === undefined) return false
  const activePluginIds = new Set(ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
  return isSkillAvailable(skill, profile, activePluginIds)
}

/** Byte-constant coordinator system section (zero mutable roster/status). */
export function activeSwarmGroupCoordinatorSection(
  groupId: string,
  options?: { skillAvailable?: boolean; maxWorkers?: number },
): string {
  const maxWorkers = options?.maxWorkers
  const maxWorkersAttr = maxWorkers !== undefined ? ` maxWorkers="${maxWorkers}"` : ''
  const capSentence =
    maxWorkers !== undefined
      ? ` Keep concurrent active workers within the group limit (${maxWorkers}); for larger workloads, batch slices and archive finished idle workers with swarm_archive_worker to free slots.`
      : ''
  const skillStep =
    options?.skillAvailable === false
      ? '1. Coordinate the squad on the blackboard directly with swarm_* tools (profile skills policy disables load_skill). If the user only sent "/skill:swarm" with no task and no prior goal, confirm swarm mode is ready and briefly ask what task to coordinate.'
      : `1. Before coordinating, call load_skill({ skillId: "${SWARM_SKILL_ID}" }) for the full blackboard collaboration rules. If the user only sent "/skill:swarm" with no task and no prior goal, confirm swarm mode is ready and briefly ask what task to coordinate.`
  return [
    `<active_swarm_group id="${escapeXml(groupId)}" role="coordinator"${maxWorkersAttr}>`,
    skillStep,
    `2. Do not write business code or sit inside long blocking builds yourself; stay on the single Swarm track while this group is active and delegate all implementation, deep reconnaissance ("readonly" scouts), blind verification, and integration checks through swarm_dispatch_worker on the shared board (never mix external subagents or workflows while active; quick read-only lookups to size and split the work are fine). Dynamically decide the squad for the task itself (never follow fixed role-name templates): choose worker count, lowercase names, directory access ("readwrite" / "readonly"), workspace isolation ("worktree" / "inherit"), optional wake: false for standby roles (e.g. pre-positioning a readonly/inherit verifier alongside an active author so peer handoff wakes it with zero coordinator bounce), and optional profileId / model via swarm_dispatch_worker, writing self-contained briefs (owned files, off-limits boundaries, acceptance criteria, and next-hop @peer or coordinator) and recovering or tuning workers in place via swarm_switch_worker_model / swarm_abort_worker (swarm_switch_worker_model supports live hot-switch on working workers and restart: true).${capSentence}`,
    '3. Workers dispatched via swarm_dispatch_worker run asynchronously in the background: finish your turn to respond to the user instead of sleeping or polling. A <swarm_board_report> arrives automatically whenever a worker posts to coordinator with wake=true (mid-flight review/handoff/brief/comment wakes immediately even while the sender keeps working; per-slice done wakes as soon as that sender settles without waiting for slower peers) or on any blocker / group-wide stall. Use swarm_board_read / swarm_board_status / swarm_inspect_worker only on demand (after a report, when the user asks, before merge/close, or to inspect a suspected stuck/blocked worker), cite #seq pointers in refs without copy-pasting diffs, keep wake=true strictly for the next actor who must act, and never close the group while activeWorkingMembers is non-empty.',
    '4. When all slices pass verification, merge worktree branches and call swarm_close_group (or pass keepWorktree: true to release holds while preserving unmerged branches; force: true closes past the uncommitted/unmerged guard and discards such content).',
    '</active_swarm_group>',
  ].join('\n')
}

function formatExternalCoordinatorTool(tool: ExternalAgentMcpActionTool | undefined, fallback: string): string {
  if (tool === undefined) return fallback
  return tool.kind === 'direct'
    ? `\`${tool.toolName}\``
    : `\`${tool.metaToolName}({ actionId: "${tool.actionId}", ... })\``
}

/** Concise per-turn coordinator collaboration rules for external agents (zero native-only tool names). */
export function activeSwarmGroupExternalCoordinatorSection(
  groupId: string,
  options?: {
    maxWorkers?: number
    skillsReadTool?: ExternalAgentMcpActionTool
    dispatchTool?: ExternalAgentMcpActionTool
    archiveTool?: ExternalAgentMcpActionTool
    closeTool?: ExternalAgentMcpActionTool
    boardReadTool?: ExternalAgentMcpActionTool
    boardStatusTool?: ExternalAgentMcpActionTool
    inspectTool?: ExternalAgentMcpActionTool
  },
): string {
  const maxWorkers = options?.maxWorkers
  const maxWorkersAttr = maxWorkers !== undefined ? ` maxWorkers="${maxWorkers}"` : ''
  const dispatchRef = formatExternalCoordinatorTool(options?.dispatchTool, 'swarm worker dispatch')
  const archiveRef = formatExternalCoordinatorTool(options?.archiveTool, 'worker archiving')
  const closeRef = formatExternalCoordinatorTool(options?.closeTool, 'closing the swarm group')
  const inspectRefs = [options?.boardReadTool, options?.boardStatusTool, options?.inspectTool]
    .filter((tool): tool is ExternalAgentMcpActionTool => tool !== undefined)
    .map((tool) => formatExternalCoordinatorTool(tool, ''))
  const inspectPhrase = inspectRefs.length > 0 ? inspectRefs.join(' / ') : 'board read/status/inspect actions'
  const capSentence =
    maxWorkers !== undefined
      ? ` Keep concurrent active workers within ${maxWorkers}; batch larger workloads and release idle finished slots via ${archiveRef}.`
      : ''
  const skillHint =
    options?.skillsReadTool !== undefined
      ? ` Read the "${SWARM_SKILL_ID}" skill via ${formatExternalCoordinatorTool(options.skillsReadTool, '')} (id: "${SWARM_SKILL_ID}") if you need the full blackboard SOP.`
      : ''
  return [
    `<active_swarm_group id="${escapeXml(groupId)}" role="coordinator"${maxWorkersAttr}>`,
    `1. Stay on the single Swarm track while this group is active: delegate implementation, deep reconnaissance ("readonly"), blind verification, and integration checks via ${dispatchRef} on the shared board instead of writing business code or running long blocking builds yourself (quick read-only lookups to size and split work are fine). Write self-contained briefs (owned files, off-limits boundaries, acceptance criteria, and next-hop @peer or coordinator).${capSentence}${skillHint}`,
    `2. Dispatched workers run asynchronously in the background: finish your turn to reply to the user instead of sleeping or polling. A <swarm_board_report> arrives automatically when a worker posts to coordinator with wake=true or on any blocker/stall. Use ${inspectPhrase} only on demand, cite #seq in refs without copy-pasting diffs, keep wake=true strictly for the next actor who must act, and never close the group while activeWorkingMembers is non-empty.`,
    `3. Once all slices pass verification, merge worktree branches and close the group via ${closeRef} (or pass keepWorktree: true to preserve unmerged branches).`,
    '</active_swarm_group>',
  ].join('\n')
}

export function registerSwarmHooks(ctx: HelmxPluginContext, coordinator: SwarmCoordinator): void {
  const { isActive, readConversationOrUndefined, groups, settlingWorkers } = coordinator

  ctx.hook.onInput(async (payload) => {
    if (!isActive() || (payload.input.origin !== undefined && payload.input.origin !== 'human')) return
    // Shared parser: `/skill:worktree /skill:swarm <task>` counts too, and the task is only the text after the whole
    // leading skill run (sibling `/skill:` tokens must never leak into the group title / objective).
    const parsed = parseLeadingSkillInvocations(payload.input.text)
    if (parsed.kind !== 'match' || !parsed.skillIds.includes(SWARM_SKILL_ID)) return

    const conv = readConversationOrUndefined(payload.conversationId)
    if (conv === undefined || checkCoordinatorEligibility(conv, ctx.host.getConversationOwnership(conv.id)) !== undefined) {
      return { action: 'block', reason: INELIGIBLE_SWARM_SLASH_REASON }
    }
    if (!(await isSwarmSkillAllowed(ctx, conv.profileId))) {
      return { action: 'block', reason: `当前 Profile '${conv.profileId}' 未开放 '${SWARM_SKILL_ID}' 技能，无法使用 /skill:swarm` }
    }

    const rawTask = parsed.remainder
    if (groups.findActiveGroupByCoordinator(conv.id) === undefined) {
      const firstLine = rawTask.split(/\r?\n/, 1)[0]?.trim() ?? ''
      const title = (firstLine || conv.title.trim() || 'Swarm 协同任务').slice(0, 80)
      await ensureCoordinatorGroup(ctx, coordinator, {
        conversationId: conv.id,
        title,
        ...(rawTask !== '' ? { objective: rawTask.slice(0, 240) } : {}),
        reuseExisting: true,
      })
    }
    return { action: 'continue' }
  })

  ctx.hook.onBeforeTurn(async (turn) => {
    if (!isActive()) return
    const conv = turn.conversation
    const activeCoordGroup = groups.findActiveGroupByCoordinator(conv.id)
    const participant = groups.findGroupByParticipant(conv.id)

    const hideCreateGroup =
      conv.tags.includes(COORDINATOR_TAG) ||
      conv.tags.includes(WORKER_TAG) ||
      conv.tags.includes(ARCHIVED_WORKER_TAG) ||
      !isTopLevelHumanConversation(conv) ||
      activeCoordGroup !== undefined
    const drop = new Set<string>()
    if (hideCreateGroup) {
      drop.add('swarm_create_group')
    }
    // 单轨守卫：待剥离的协作工具只取派工 / 规划协调能力清单，不在此硬编码工具名；
    // excludePluginId = 自家 → 主控与分叉 Worker 保留自家 swarm_* 面板工具。
    const dropCollaborationTools = (capabilityIds: readonly string[], keepOwn: boolean) => {
      for (const name of collectCapabilityToolNames(
        ctx,
        capabilityIds,
        keepOwn ? { excludePluginId: SWARM_PLUGIN_ID } : undefined,
      )) {
        drop.add(name)
      }
    }
    if (activeCoordGroup !== undefined) {
      // 主控是唯一轨道：剥离全部外部派工与规划协调工具，仅保留自家 swarm_* 工具。
      dropCollaborationTools(COLLABORATION_TOOL_CAPABILITY_IDS, true)
    }
    if (participant?.role === 'worker' && participant.member.forked === true) {
      // 分叉 Worker 不得再派工（含自家 swarm_dispatch_worker），但保留自家面板工具；其余轨道全部剥离。
      dropCollaborationTools([DISPATCH_TOOLS_CAPABILITY_ID], false)
      dropCollaborationTools([PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID], true)
    }
    const nextTools = drop.size > 0 ? turn.tools.filter((t) => !drop.has(t.name)) : turn.tools
    const toolsChanged = nextTools.length !== turn.tools.length

    let sectionText: string | undefined
    if (activeCoordGroup !== undefined) {
      sectionText = activeSwarmGroupCoordinatorSection(activeCoordGroup.id, {
        skillAvailable: await isSwarmSkillAllowed(ctx, conv.profileId),
        maxWorkers: coordinator.getConfig().maxWorkersPerGroup,
      })
    } else if (participant?.role === 'worker') {
      sectionText = activeSwarmGroupWorkerSection(
        participant.group.id,
        participant.member.name,
        participant.member.access,
        participant.member.isolation,
        participant.member.forked === true,
      )
    }

    if (!toolsChanged && sectionText === undefined) return
    return {
      action: 'transform',
      value: {
        ...turn,
        ...(toolsChanged ? { tools: nextTools } : {}),
        ...(sectionText !== undefined ? { sections: [...turn.sections, { id: ACTIVE_SWARM_GROUP_SECTION_ID, text: sectionText }] } : {}),
      },
    }
  })

  // 最外层单轨守卫（priority 350 > workflow 300 > worktree 200）：活跃主控不得混派外部 subagent/workflow，重启 reattach 例外。
  const assertCoordinatorNotActive = (parentConversationId: number): { action: 'continue' } => {
    const activeCoordGroup = groups.findActiveGroupByCoordinator(parentConversationId)
    if (activeCoordGroup !== undefined) {
      throw coordinatorActiveSpawnError(parentConversationId, activeCoordGroup.id)
    }
    return { action: 'continue' }
  }
  ctx.hook.onAgentSpawn((request) => {
    if (!isActive() || request.reattach !== undefined) return { action: 'continue' }
    const pendingCreate = getInflightGroupCreation(coordinator, request.parentConversationId)
    if (pendingCreate !== undefined) {
      return pendingCreate.then(
        () => assertCoordinatorNotActive(request.parentConversationId),
        () => assertCoordinatorNotActive(request.parentConversationId),
      )
    }
    return assertCoordinatorNotActive(request.parentConversationId)
  }, { priority: 350 })

  ctx.hook.onTurnSettled(async (payload) => {
    const conv = payload.conversation
    try {
      if (!isActive()) return
      if (groups.findActiveGroupByCoordinator(conv.id) !== undefined) {
        await groups.onCoordinatorTurnSettled(conv.id)
      }

      const participant = groups.findGroupByParticipant(conv.id)
      if (participant?.role !== 'worker') return
      if (!readConversationOrUndefined(conv.id)?.tags.includes(WORKER_TAG)) return

      const { group, member } = participant
      const memberKey = nativeRuntimeKey(conv.id)
      settlingWorkers.set(memberKey, (settlingWorkers.get(memberKey) ?? 0) + 1)
      try {
        const lastReplySummary = payload.outcome === 'completed' ? await collectMemberLastReplySummary(ctx.host, conv.id) : ''
        const still = groups.findGroupByParticipant(conv.id)
        if (
          still?.role !== 'worker' ||
          still.group.id !== group.id ||
          still.member.name !== member.name ||
          !readConversationOrUndefined(conv.id)?.tags.includes(WORKER_TAG)
        ) {
          return
        }
        await groups.onMemberTurnSettled({
          groupId: group.id,
          memberName: member.name,
          memberKey,
          conversationId: conv.id,
          completionSeq: conv.completionSeq,
          outcome: payload.outcome,
          ...(payload.error !== undefined ? { error: payload.error } : {}),
          lastReplySummary,
        })
      } finally {
        const remaining = (settlingWorkers.get(memberKey) ?? 1) - 1
        if (remaining === 0) settlingWorkers.delete(memberKey)
        else settlingWorkers.set(memberKey, remaining)
      }
    } finally {
      coordinator.noteTurnSettled?.(nativeRuntimeKey(conv.id), conv.completionSeq)
    }
  })
}
