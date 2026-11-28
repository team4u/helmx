/**
 * Dual-phase turn hooks (`input`, `before_turn`, `agent_spawn`, `turn_settled`),
 * `exit_plan_mode` / `hand_back_to_planner` tool transitions, `/plan` handoff interop,
 * and conversation/profile lifecycle event handlers for `builtin:orchestrator`.
 */
import {
  errorMessageOf,
  parseModelTierRef,
  type AgentSpawnRequest,
  type BeforeTurnHookPayload,
  type ConversationSummary,
  type HookResult,
  type InputHookPayload,
  type PluginToolResultEnvelope,
  type Profile,
} from '@helmx/protocol'
import {
  PLAN_MODE_ACTIVE_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  type PlanModeActiveCapability,
  type PlanningOrchestrationToolsCapability,
} from '../contracts.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import {
  ORCHESTRATOR_EXECUTE_SECTION_ID,
  ORCHESTRATOR_EXIT_PLAN_MODE_TOOL,
  ORCHESTRATOR_HAND_BACK_TOOL,
  ORCHESTRATOR_ONLY_TOOL_NAMES,
  ORCHESTRATOR_PLAN_BASE_TOOL_WHITELIST,
  ORCHESTRATOR_PLAN_SECTION_ID,
  ORCHESTRATOR_STEP_LIMIT_SECTION_ID,
  isCoordinatorSuppressed,
  isOrchestratorConversationEligible,
  type OrchestratorRuntimeRecord,
  type OrchestratorTransitionMeta,
} from './contracts.js'
import {
  getItemForConversation,
  resolveConfigForConversation,
  resolveExecutorFromConversationTree,
} from './model-resolution.js'
import {
  ORCHESTRATOR_SECTION_IDS,
  PLAN_WORKSPACE_KEEP_TOOLS,
  buildOrchestratorExecutionSection,
  buildOrchestratorPlanningSection,
  buildStepLimitSection,
  parsePlanApprovedEventPayload,
  toolError,
} from './prompts.js'
import type { OrchestratorStore } from './state-store.js'
import type { OrchestratorTierProjection } from './tier-projection.js'

const DISPATCH_TOOLS_CAPABILITY_ID = 'helmx.dispatch-tools' as const

export interface ExitPlanModeToolInput {
  plan?: string
}

export interface HandBackToPlannerToolInput {
  reason?: string
  summary?: string
}

export interface OrchestratorPhaseTransitions {
  handleInput(payload: InputHookPayload): Promise<HookResult<InputHookPayload>>
  handleBeforeTurn(turn: BeforeTurnHookPayload): Promise<HookResult<BeforeTurnHookPayload>>
  handleAgentSpawn(request: AgentSpawnRequest): HookResult<AgentSpawnRequest>
  handleTurnSettled(conversationId: number): Promise<void>
  handlePlanApproved(rawPayload: unknown): Promise<void>
  handleConversationUpsert(payload: unknown): Promise<void>
  handleConversationDeleted(conversationId: number): Promise<void>
  handleConversationReset(conversationId: number): Promise<void>
  handleProfileChanged(payload: unknown): void
  executeExitPlanModeTool(input: ExitPlanModeToolInput, conversationId: number): Promise<PluginToolResultEnvelope>
  executeHandBackTool(input: HandBackToPlannerToolInput, conversationId: number): Promise<PluginToolResultEnvelope>
}

export function createOrchestratorPhaseTransitions(
  store: OrchestratorStore,
  projection: OrchestratorTierProjection,
): OrchestratorPhaseTransitions {
  const { ctx, queue, orchestratorDoc } = store

  const isPlanModeActive = (conversationId: number): boolean => {
    for (const cap of ctx.consume<PlanModeActiveCapability>(PLAN_MODE_ACTIVE_CAPABILITY_ID)) {
      try {
        if (cap.impl.isPlanning(conversationId)) return true
      } catch {
        // Ignore fault in external capability provider.
      }
    }
    return false
  }

  const collectExtraPlanningTools = (): Set<string> => {
    const names = new Set<string>()
    for (const capId of [PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, DISPATCH_TOOLS_CAPABILITY_ID] as const) {
      for (const cap of ctx.consume<PlanningOrchestrationToolsCapability>(capId)) {
        for (const name of cap.impl.toolNames) {
          names.add(name)
        }
      }
    }
    return names
  }

  const restoreToPlanning = (conversationId: number, syncDoc = true): Promise<ConversationSummary | undefined> =>
    store.restoreToPlanning(conversationId, syncDoc, (conv) => projection.syncSessionDocForConversation(conv))

  return {
    async handleInput(payload) {
      if (store.isStopping()) return { action: 'continue' }
      const conv = getConversationOrUndefined(ctx.host, payload.conversationId)
      if (conv === undefined || !isOrchestratorConversationEligible(conv)) {
        return { action: 'continue' }
      }
      if (!store.runtimeCache.has(conv.id)) {
        return { action: 'continue' }
      }

      return queue.enqueue(conv.id, async () => {
        const latestConv = getConversationOrUndefined(ctx.host, conv.id) ?? conv
        const runtime = store.runtimeCache.get(conv.id)
        if (runtime !== undefined) {
          const isBusy = latestConv.status === 'working' || latestConv.status === 'blocked'
          const isSteer = isBusy && (payload.input.whenBusy ?? 'steer') === 'steer'
          if (isSteer && runtime.phase === 'execution') {
            await store.commitRuntimeRecord(conv.id, {
              ...runtime,
              turnHadSteer: true,
              updatedAt: Date.now(),
            })
          } else if (!isBusy) {
            await restoreToPlanning(conv.id, true)
          }
        }
        return { action: 'continue' }
      })
    },

    async handleBeforeTurn(turn) {
      if (store.isStopping()) return { action: 'continue' }
      const conv = getConversationOrUndefined(ctx.host, turn.conversation.id)
      const stripOrchestratorArtifacts = (): HookResult<BeforeTurnHookPayload> => {
        const hasOrchTool = turn.tools.some((t) => ORCHESTRATOR_ONLY_TOOL_NAMES.has(t.name))
        const hasOrchSection = turn.sections.some((s) => ORCHESTRATOR_SECTION_IDS.has(s.id))
        if (!hasOrchTool && !hasOrchSection) return { action: 'continue' }
        return {
          action: 'transform',
          value: {
            ...turn,
            tools: turn.tools.filter((t) => !ORCHESTRATOR_ONLY_TOOL_NAMES.has(t.name)),
            sections: turn.sections.filter((s) => !ORCHESTRATOR_SECTION_IDS.has(s.id)),
          },
        }
      }

      if (conv === undefined || !isOrchestratorConversationEligible(conv)) {
        return stripOrchestratorArtifacts()
      }

      if (getItemForConversation(store.itemCache, conv) === undefined) {
        if (store.runtimeCache.has(conv.id)) {
          await queue.enqueue(conv.id, () => restoreToPlanning(conv.id, true))
        }
        return stripOrchestratorArtifacts()
      }

      const resolver = projection.snapshotExternalTiers()
      const { resolved } = resolveConfigForConversation(store, conv, resolver)
      if (resolved === undefined) {
        if (store.runtimeCache.has(conv.id)) {
          await queue.enqueue(conv.id, () => restoreToPlanning(conv.id, true))
        }
        return stripOrchestratorArtifacts()
      }

      if (isPlanModeActive(conv.id)) {
        if (store.runtimeCache.has(conv.id)) {
          await queue.enqueue(conv.id, () => restoreToPlanning(conv.id, true))
        } else {
          projection.syncSessionDocForConversation(conv, resolver)
        }
        return stripOrchestratorArtifacts()
      }

      if (isCoordinatorSuppressed(conv)) {
        if (store.runtimeCache.has(conv.id)) {
          await queue.enqueue(conv.id, () => restoreToPlanning(conv.id, true))
        } else {
          projection.syncSessionDocForConversation(conv, resolver)
        }
        return stripOrchestratorArtifacts()
      }

      const runtime = store.runtimeCache.get(conv.id)
      const phase = runtime?.phase === 'execution' ? 'execution' : 'planning'

      if (phase === 'planning') {
        const extraAllowed = collectExtraPlanningTools()
        const tools = turn.tools.filter(
          (t) =>
            t.name !== ORCHESTRATOR_HAND_BACK_TOOL &&
            (ORCHESTRATOR_PLAN_BASE_TOOL_WHITELIST.has(t.name) || extraAllowed.has(t.name)),
        )
        const activeDelegationTools = tools
          .filter((t) => extraAllowed.has(t.name) && !ORCHESTRATOR_PLAN_BASE_TOOL_WHITELIST.has(t.name))
          .map((t) => t.name)
        const sections = [
          ...turn.sections.filter((s) => !ORCHESTRATOR_SECTION_IDS.has(s.id)),
          { id: ORCHESTRATOR_PLAN_SECTION_ID, text: buildOrchestratorPlanningSection(resolved, activeDelegationTools) },
        ]
        projection.syncSessionDocForConversation(conv, resolver)
        return { action: 'transform', value: { ...turn, tools, sections } }
      }

      const activeRuntime = runtime!
      const maxSteps = activeRuntime.maxExecutionSteps
      const currentSteps = activeRuntime.executionStepCount
      if (maxSteps > 0 && currentSteps >= maxSteps) {
        const pausedRecord: OrchestratorRuntimeRecord = {
          ...activeRuntime,
          stepLimitPaused: true,
          updatedAt: Date.now(),
        }
        await store.commitRuntimeRecord(conv.id, pausedRecord)
        projection.syncSessionDocForConversation(conv, resolver)

        const tools = turn.tools.filter((t) => PLAN_WORKSPACE_KEEP_TOOLS.has(t.name))
        const sections = [
          ...turn.sections.filter((s) => !ORCHESTRATOR_SECTION_IDS.has(s.id)),
          { id: ORCHESTRATOR_STEP_LIMIT_SECTION_ID, text: buildStepLimitSection(pausedRecord) },
        ]
        return { action: 'transform', value: { ...turn, tools, sections } }
      }

      const nextRecord: OrchestratorRuntimeRecord = {
        ...activeRuntime,
        executionStepCount: currentSteps + 1,
        stepLimitPaused: false,
        updatedAt: Date.now(),
      }
      await store.commitRuntimeRecord(conv.id, nextRecord)
      projection.syncSessionDocForConversation(conv, resolver)

      const tools = turn.tools.filter((t) => t.name !== ORCHESTRATOR_EXIT_PLAN_MODE_TOOL)
      const sections = [
        ...turn.sections.filter((s) => !ORCHESTRATOR_SECTION_IDS.has(s.id)),
        { id: ORCHESTRATOR_EXECUTE_SECTION_ID, text: buildOrchestratorExecutionSection(nextRecord) },
      ]
      return { action: 'transform', value: { ...turn, tools, sections } }
    },

    handleAgentSpawn(request) {
      if (store.isStopping()) return { action: 'continue' }
      if (request.resume !== undefined || request.reattach !== undefined) return { action: 'continue' }
      if (request.model !== undefined && request.model.trim() !== '') return { action: 'continue' }
      if (request.agentType !== undefined && request.agentType.includes(':')) return { action: 'continue' }

      let snapshotResolver: ReturnType<OrchestratorTierProjection['snapshotExternalTiers']> | undefined
      const getResolver = () => (snapshotResolver ??= projection.snapshotExternalTiers())
      let resolvedTarget: { model: string; thinkingLevel?: string } | undefined
      if (request.agentType !== undefined && request.agentType.trim() !== '') {
        const profileModel = store.profileModelsCache.get(request.agentType.trim())
        const profileItemId = profileModel !== undefined ? parseModelTierRef(profileModel) : undefined
        const item = profileItemId !== undefined ? store.itemCache.get(profileItemId) : undefined
        if (item !== undefined) {
          resolvedTarget = getResolver().resolve(item.executorModel, item.executorThinkingLevel)
        }
      }
      if (resolvedTarget === undefined && request.parentConversationId !== undefined) {
        resolvedTarget = resolveExecutorFromConversationTree(
          ctx.host,
          store,
          request.parentConversationId,
          getResolver(),
        )
      }
      if (resolvedTarget === undefined) return { action: 'continue' }

      const nextThinking =
        request.effort !== undefined && request.effort.trim() !== ''
          ? request.effort
          : resolvedTarget.thinkingLevel

      return {
        action: 'transform',
        value: {
          ...request,
          model: resolvedTarget.model,
          ...(nextThinking !== undefined ? { effort: nextThinking } : {}),
        },
      }
    },

    async handleTurnSettled(conversationId) {
      store.pendingPlanHandoffResets.delete(conversationId)
      if (!store.runtimeCache.has(conversationId)) return
      await queue.enqueue(conversationId, async () => {
        store.pendingPlanHandoffResets.delete(conversationId)
        if (!store.runtimeCache.has(conversationId)) return
        await restoreToPlanning(conversationId, true)
      })
    },

    async handlePlanApproved(rawPayload) {
      if (store.isStopping()) return
      const payload = parsePlanApprovedEventPayload(rawPayload)
      if (payload === undefined) return
      await queue.enqueue(payload.conversationId, async () => {
        const conv = getConversationOrUndefined(ctx.host, payload.conversationId)
        if (conv === undefined || !isOrchestratorConversationEligible(conv) || isCoordinatorSuppressed(conv)) {
          return
        }
        const resolver = projection.snapshotExternalTiers()
        const { resolved } = resolveConfigForConversation(store, conv, resolver)
        if (resolved === undefined) return

        const prevRuntime = store.runtimeCache.get(conv.id)
        const activeRuntimeOverride = !payload.modelSwitched
        const planChosenModelActive = payload.modelSwitched
        const nextRecord: OrchestratorRuntimeRecord = {
          conversationId: conv.id,
          orchestratorId: resolved.orchestratorId,
          phase: 'execution',
          executorModel: resolved.executorModel,
          ...(resolved.executorThinkingLevel !== undefined
            ? { executorThinkingLevel: resolved.executorThinkingLevel }
            : {}),
          maxExecutionSteps: resolved.maxExecutionSteps,
          executionStepCount: 0,
          stepLimitPaused: false,
          ...(payload.filePath !== undefined ? { planFilePath: payload.filePath } : {}),
          activeRuntimeOverride,
          planChosenModelActive,
          updatedAt: Date.now(),
        }

        await store.persistRuntimeStateBeforeSwitch(conv.id, nextRecord, prevRuntime)

        let updatedConv: ConversationSummary | undefined
        if (!payload.modelSwitched) {
          try {
            updatedConv = await ctx.host.setConversationRuntimeModel(conv.id, {
              model: resolved.executorModel,
              ...(resolved.executorThinkingLevel !== undefined
                ? { thinkingLevel: resolved.executorThinkingLevel }
                : {}),
              resetOnRunEnd: false,
            })
          } catch {
            await store.rollbackPersistedRuntimeState(conv.id, prevRuntime)
            return
          }
        }

        store.runtimeCache.set(conv.id, nextRecord)
        store.pendingPlanHandoffResets.add(conv.id)
        projection.syncSessionDocForConversation(
          updatedConv ?? getConversationOrUndefined(ctx.host, conv.id) ?? conv,
          resolver,
        )
      })
    },

    async handleConversationUpsert(payload) {
      const event = payload as { type?: unknown; conversation?: ConversationSummary } | undefined
      const conv = event?.type === 'conversation.upsert' ? event.conversation : undefined
      if (!conv || typeof conv.id !== 'number') return

      const item = getItemForConversation(store.itemCache, conv)
      const prevItemId = store.activeItemByConvId.get(conv.id)

      // Clean up temporary overrides / execution runtime when switching away from or changing Orchestrator.
      if (
        (item === undefined && (store.convOverrideCache.has(conv.id) || store.runtimeCache.has(conv.id))) ||
        (item !== undefined && prevItemId !== undefined && prevItemId !== item.id) ||
        (isCoordinatorSuppressed(conv) && store.runtimeCache.has(conv.id))
      ) {
        await queue.enqueue(conv.id, async () => {
          const latestConv = getConversationOrUndefined(ctx.host, conv.id) ?? conv
          const latestItem = getItemForConversation(store.itemCache, latestConv)
          const switchedAwayOrChanged =
            latestItem === undefined || (prevItemId !== undefined && prevItemId !== latestItem.id)
          if (switchedAwayOrChanged) {
            await store.deleteConversationOverride(conv.id)
          }
          if (switchedAwayOrChanged || isCoordinatorSuppressed(latestConv)) {
            await restoreToPlanning(conv.id, true)
            return
          }
          projection.syncSessionDocForConversation(latestConv)
        })
        return
      }

      if (
        item !== undefined ||
        prevItemId !== undefined ||
        store.convOverrideCache.has(conv.id) ||
        store.runtimeCache.has(conv.id) ||
        orchestratorDoc.get(conv.id) !== null
      ) {
        projection.syncSessionDocForConversation(conv)
      }
    },

    async handleConversationDeleted(conversationId) {
      if (store.isStopping()) return
      store.activeItemByConvId.delete(conversationId)
      if (!store.convOverrideCache.has(conversationId) && !store.runtimeCache.has(conversationId)) return
      await queue.enqueue(conversationId, async () => {
        if (store.isStopping()) return
        await store.cleanupDeletedConversation(conversationId)
      })
    },

    async handleConversationReset(conversationId) {
      if (store.pendingPlanHandoffResets.delete(conversationId)) {
        return
      }
      if (!store.runtimeCache.has(conversationId)) return
      await queue.enqueue(conversationId, async () => {
        if (!store.runtimeCache.has(conversationId)) return
        await restoreToPlanning(conversationId, true)
      })
    },

    handleProfileChanged(payload) {
      const event = payload as { profile?: Profile; removed?: boolean } | undefined
      const profile = event?.profile
      if (!profile || typeof profile.id !== 'string' || !profile.id) return
      if (event?.removed === true) {
        store.profileModelsCache.delete(profile.id)
      } else {
        store.profileModelsCache.set(profile.id, profile.model)
      }
      projection.syncAllConversationDocs()
    },

    async executeExitPlanModeTool(input, conversationId) {
      const planText = typeof input?.plan === 'string' ? ctx.host.redact(input.plan).trim() : ''
      if (!planText) {
        return toolError('exit_plan_mode requires a non-empty plan string.')
      }

      return queue.enqueue(conversationId, async () => {
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv === undefined) {
          return toolError(`Conversation ${conversationId} not found.`)
        }
        if (!isOrchestratorConversationEligible(conv)) {
          return toolError('exit_plan_mode is only available in top-level human-owned conversations.')
        }
        if (isPlanModeActive(conv.id)) {
          return toolError('exit_plan_mode is unavailable while read-only /plan mode is active.')
        }
        if (isCoordinatorSuppressed(conv)) {
          return toolError('exit_plan_mode is disabled while coordinating an active Swarm group.')
        }
        const resolver = projection.snapshotExternalTiers()
        const { resolved, missingExecutorTier } = resolveConfigForConversation(store, conv, resolver)
        if (missingExecutorTier !== undefined) {
          return toolError(
            `Failed to switch to executor tier "${missingExecutorTier}": tier is not available. Staying in planning phase.`,
          )
        }
        if (resolved === undefined) {
          return toolError('exit_plan_mode requires an Orchestrator (tier/<id>) on this conversation or Profile.')
        }
        const prevRuntime = store.runtimeCache.get(conv.id)
        if (prevRuntime?.phase === 'execution') {
          return toolError('Conversation is already in execution phase.')
        }

        const fromModel = conv.model || conv.modelOverride || resolved.plannerModel
        const nextRecord: OrchestratorRuntimeRecord = {
          conversationId: conv.id,
          orchestratorId: resolved.orchestratorId,
          phase: 'execution',
          executorModel: resolved.executorModel,
          ...(resolved.executorThinkingLevel !== undefined
            ? { executorThinkingLevel: resolved.executorThinkingLevel }
            : {}),
          maxExecutionSteps: resolved.maxExecutionSteps,
          executionStepCount: 0,
          stepLimitPaused: false,
          planText,
          activeRuntimeOverride: true,
          updatedAt: Date.now(),
        }

        try {
          await store.persistRuntimeStateBeforeSwitch(conv.id, nextRecord, prevRuntime)
        } catch (err) {
          return toolError(
            `Failed to persist execution state: ${ctx.host.redact(errorMessageOf(err))}. Staying in planning phase.`,
          )
        }

        let nextSummary: ConversationSummary
        try {
          nextSummary = await ctx.host.setConversationRuntimeModel(conv.id, {
            model: resolved.executorModel,
            ...(resolved.executorThinkingLevel !== undefined
              ? { thinkingLevel: resolved.executorThinkingLevel }
              : {}),
            resetOnRunEnd: false,
          })
        } catch (err) {
          await store.rollbackPersistedRuntimeState(conv.id, prevRuntime)
          return toolError(
            `Failed to switch to executor model "${resolved.executorModel}": ${ctx.host.redact(errorMessageOf(err))}. Staying in planning phase.`,
          )
        }

        store.runtimeCache.set(conv.id, nextRecord)
        projection.syncSessionDocForConversation(nextSummary, resolver)

        const toModel = nextSummary.model || resolved.executorModel
        const meta: OrchestratorTransitionMeta = {
          tool: ORCHESTRATOR_EXIT_PLAN_MODE_TOOL,
          fromModel,
          toModel,
          fromPhase: 'planning',
          toPhase: 'execution',
        }
        return {
          output: `Entered execution phase on ${toModel}. Execute the plan carefully and verify changes before responding.`,
          presentationMeta: meta,
        }
      })
    },

    async executeHandBackTool(input, conversationId) {
      const reason = typeof input?.reason === 'string' ? ctx.host.redact(input.reason).trim() : ''
      const summary = typeof input?.summary === 'string' ? ctx.host.redact(input.summary).trim() : ''
      if (!reason || !summary) {
        return toolError('hand_back_to_planner requires non-empty reason and summary strings.')
      }

      return queue.enqueue(conversationId, async () => {
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv === undefined) {
          return toolError(`Conversation ${conversationId} not found.`)
        }
        if (!isOrchestratorConversationEligible(conv)) {
          return toolError('hand_back_to_planner is only available in top-level human-owned conversations.')
        }
        if (isCoordinatorSuppressed(conv)) {
          return toolError('hand_back_to_planner is disabled while coordinating an active Swarm group.')
        }
        const current = store.runtimeCache.get(conv.id)
        if (current === undefined || current.phase !== 'execution') {
          return toolError('hand_back_to_planner can only be called while in execution phase.')
        }

        const fromModel = conv.model || current.executorModel
        const restored = await restoreToPlanning(conv.id, true)
        const toModel = restored?.model || restored?.modelOverride || conv.modelOverride || ''
        const meta: OrchestratorTransitionMeta = {
          tool: ORCHESTRATOR_HAND_BACK_TOOL,
          fromModel,
          toModel: toModel || fromModel,
          fromPhase: 'execution',
          toPhase: 'planning',
          reason,
        }
        return {
          output: `Returned control to planner${toModel ? ` (${toModel})` : ''}. Reason: ${reason}\nSummary: ${summary}`,
          presentationMeta: meta,
        }
      })
    },
  }
}
