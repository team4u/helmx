import { hold } from '../task-lifetime.js'
import {
  escapeXml, isPluginSummaryActive, isSkillAvailable, matchesConversationScope, parseLeadingSkillInvocations,
  type ExternalAgentMcpActionTool, type HelmxPluginContext,
} from '@helmx/protocol'
import {
  COLLABORATION_TOOL_CAPABILITY_IDS, DISPATCH_TOOLS_CAPABILITY_ID, PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  collectCapabilityToolNames,
} from '../contracts.js'
import { isTopLevelHumanConversation } from '../shared-helpers.js'
import {
  ACTIVE_SWARM_GROUP_SECTION_ID, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, SWARM_PLUGIN_ID, SWARM_SKILL_ID, WORKER_TAG,
  COORDINATOR_SCOPE, HISTORY_PARTICIPANT_SCOPE, PARTICIPANT_SCOPE, SWARM_TOOL_NAMES,
  coordinatorActiveSpawnError, nativeRuntimeKey, type SwarmCoordinator,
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

function coordinatorWorkGuidance(dispatch: string): string {
  return `While active, delegate only through ${dispatch} on the Swarm board. Never mix in external subagents or workflows. Prefer workers for time-consuming work. You may make small edits, resolve conflicts and run necessary integration checks yourself. Use your own managed worktree when isolation is needed. Avoid editing the same files concurrently with workers. Give self-contained briefs covering file ownership, boundaries, acceptance criteria and the next recipient.`
}

/** Byte-constant coordinator system section (zero mutable roster/status). */
export function activeSwarmGroupCoordinatorSection(groupId: string, options?: { skillAvailable?: boolean; maxWorkers?: number }): string {
  const maxWorkers = options?.maxWorkers
  const maxWorkersAttr = maxWorkers !== undefined ? ` maxWorkers="${maxWorkers}"` : ''
  const capSentence = maxWorkers !== undefined
    ? ` Stay within the group limit (${maxWorkers}). Batch larger tasks and free slots with swarm_archive_worker.` : ''
  const skillStep = options?.skillAvailable === false
    ? 'Coordinate directly with swarm_* tools.'
    : `Before coordinating, call load_skill({ skillId: "${SWARM_SKILL_ID}" }).`
  return [
    `<active_swarm_group id="${escapeXml(groupId)}" role="coordinator"${maxWorkersAttr}>`,
    `1. ${skillStep} If the user only sent "/skill:swarm" without a prior goal, confirm readiness and briefly ask what task to coordinate.`,
    `2. ${coordinatorWorkGuidance('swarm_dispatch_worker')} Choose roles, access and isolation to fit the task. Use wake: false for standby workers and swarm_switch_worker_model / swarm_abort_worker for recovery.${capSentence}`,
    '3. Workers run asynchronously. When waiting, reply to the user and end your turn without polling. A <swarm_board_report> arrives on blockers, stalls and wake=true posts to coordinator (done waits for the sender to settle). Use swarm_board_read / swarm_board_status / swarm_inspect_worker on demand. Cite #seq in refs and wake only those who need to act.',
    '4. Never close while activeWorkingMembers is non-empty. After verification, merge worktree branches and call swarm_close_group. Use keepWorktree: true to preserve unmerged branches. force: true discards uncommitted or unmerged work.',
    '</active_swarm_group>',
  ].join('\n')
}

const formatExternalCoordinatorTool = (tool: ExternalAgentMcpActionTool | undefined, fallback: string): string =>
  tool === undefined ? fallback : tool.kind === 'direct' ? `\`${tool.toolName}\`` : `\`${tool.metaToolName}({ actionId: "${tool.actionId}", ... })\``

/** Concise per-turn coordinator collaboration rules for external agents (zero native-only tool names). */
export function activeSwarmGroupExternalCoordinatorSection(
  groupId: string,
  options?: {
    maxWorkers?: number; skillsReadTool?: ExternalAgentMcpActionTool; dispatchTool?: ExternalAgentMcpActionTool
    archiveTool?: ExternalAgentMcpActionTool; closeTool?: ExternalAgentMcpActionTool
    boardReadTool?: ExternalAgentMcpActionTool; boardStatusTool?: ExternalAgentMcpActionTool; inspectTool?: ExternalAgentMcpActionTool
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
  const capSentence = maxWorkers !== undefined ? ` Keep at most ${maxWorkers} active workers. Free finished slots via ${archiveRef}.` : ''
  const skillHint = options?.skillsReadTool !== undefined
    ? ` Read the "${SWARM_SKILL_ID}" skill via ${formatExternalCoordinatorTool(options.skillsReadTool, '')} (id: "${SWARM_SKILL_ID}") for details.` : ''
  return [
    `<active_swarm_group id="${escapeXml(groupId)}" role="coordinator"${maxWorkersAttr}>`,
    `1. ${coordinatorWorkGuidance(dispatchRef)}${capSentence}${skillHint}`,
    `2. Workers run asynchronously. When waiting, reply to the user and end your turn without polling. A <swarm_board_report> arrives on blockers, stalls and wake=true posts to coordinator. Use ${inspectPhrase} on demand. Cite #seq in refs and wake only those who need to act. Never close while activeWorkingMembers is non-empty.`,
    `3. Once all slices pass verification, merge worktree branches and close the group via ${closeRef} (or pass keepWorktree: true to preserve unmerged branches).`,
    '</active_swarm_group>',
  ].join('\n')
}

export function registerSwarmHooks(ctx: HelmxPluginContext, coordinator: SwarmCoordinator): void {
  const { isActive, readConversationOrUndefined, groups, settlingWorkers } = coordinator

  ctx.hook.onInput(async (payload) => {
    if (!isActive() || (payload.input.origin !== undefined && payload.input.origin !== 'human')) return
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
      await ensureCoordinatorGroup(ctx, coordinator, {
        conversationId: conv.id, inputIds: [payload.input.id], title: (firstLine || conv.title.trim() || 'Swarm 协同任务').slice(0, 80),
        ...(rawTask !== '' ? { objective: rawTask.slice(0, 240) } : {}), reuseExisting: true,
      })
    }
    return { action: 'continue' }
  })

  ctx.hook.onBeforeTurn(async (turn) => {
    if (!isActive()) return
    const conv = turn.conversation
    const activeCoordGroup = groups.findActiveGroupByCoordinator(conv.id)
    const participant = groups.findGroupByParticipant(conv.id)
    const drop = new Set<string>()
    // Keep native tool prompts local. Explicit group targets remain discoverable via run_action.
    for (const name of SWARM_TOOL_NAMES) {
      if (name === 'swarm_create_group') continue
      const scope = name === 'swarm_board_read' || name === 'swarm_board_status' ? HISTORY_PARTICIPANT_SCOPE
        : name === 'swarm_board_post' || name === 'swarm_inspect_worker' ? PARTICIPANT_SCOPE : COORDINATOR_SCOPE
      if (!matchesConversationScope(scope, conv)) drop.add(name)
    }
    if (
      conv.tags.includes(COORDINATOR_TAG) || conv.tags.includes(WORKER_TAG) || conv.tags.includes(ARCHIVED_WORKER_TAG) ||
      !isTopLevelHumanConversation(conv) || activeCoordGroup !== undefined
    ) drop.add('swarm_create_group')

    const dropCollaborationTools = (capabilityIds: readonly string[], keepOwn: boolean) => {
      for (const name of collectCapabilityToolNames(ctx, capabilityIds, keepOwn ? { excludePluginId: SWARM_PLUGIN_ID } : undefined)) drop.add(name)
    }
    if (activeCoordGroup !== undefined) dropCollaborationTools(COLLABORATION_TOOL_CAPABILITY_IDS, true)
    if (participant?.role === 'worker' && participant.member.forked === true) {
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
        participant.group.id, participant.member.name, participant.member.access, participant.member.isolation, participant.member.forked === true,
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
    if (activeCoordGroup !== undefined) throw coordinatorActiveSpawnError(parentConversationId, activeCoordGroup.id)
    return { action: 'continue' }
  }
  ctx.hook.onAgentSpawn((request) => {
    if (!isActive() || request.reattach !== undefined) return { action: 'continue' }
    const pendingCreate = getInflightGroupCreation(coordinator, request.parentConversationId)
    return pendingCreate !== undefined
      ? pendingCreate.then(() => assertCoordinatorNotActive(request.parentConversationId), () => assertCoordinatorNotActive(request.parentConversationId))
      : assertCoordinatorNotActive(request.parentConversationId)
  }, { priority: 350 })

  ctx.hook.onTurnSettled(async (payload) => {
    const conv = payload.conversation
    try {
      if (!isActive()) return
      if (groups.findActiveGroupByCoordinator(conv.id) !== undefined) await groups.onCoordinatorTurnSettled(conv.id)
      const participant = groups.findGroupByParticipant(conv.id)
      if (participant?.role !== 'worker' || !readConversationOrUndefined(conv.id)?.tags.includes(WORKER_TAG)) return

      const { group, member } = participant
      const memberKey = nativeRuntimeKey(conv.id)
      const release = hold(settlingWorkers, memberKey)
      try {
        groups.syncCoordinatorProjection(group.coordinatorConversationId)
        const lastReplySummary = payload.outcome === 'completed' ? await collectMemberLastReplySummary(ctx.host, conv.id) : ''
        const still = groups.findGroupByParticipant(conv.id)
        if (still?.role !== 'worker' || still.group.id !== group.id || still.member.name !== member.name || !readConversationOrUndefined(conv.id)?.tags.includes(WORKER_TAG)) return
        await groups.onMemberTurnSettled({
          groupId: group.id, memberName: member.name, memberKey, conversationId: conv.id, completionSeq: conv.completionSeq,
          outcome: payload.outcome, ...(payload.error !== undefined ? { error: payload.error } : {}), lastReplySummary,
        })
      } finally {
        release()
        groups.syncCoordinatorProjection(group.coordinatorConversationId)
      }
    } finally {
      coordinator.noteTurnSettled?.(nativeRuntimeKey(conv.id), conv.completionSeq)
    }
  })
}
