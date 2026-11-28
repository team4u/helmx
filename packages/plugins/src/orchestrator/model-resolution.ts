/**
 * Pure model, catalog, and conversation config resolution helpers for `builtin:orchestrator`.
 * All external-tier lookups consume a per-snapshot {@link ExternalTierResolver} to avoid
 * redundant resolution work across batch item/conversation projections.
 */
import {
  HelmxError,
  formatModelShortName,
  parseModelTierRef,
  type ConversationSummary,
  type HelmxHostApi,
  type ModelCatalog,
  type ModelTierSpec,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import {
  isCoordinatorSuppressed,
  isOrchestratorConversationEligible,
  type ExternalTierResolver,
  type OrchestratorConversationOverrideRecord,
  type OrchestratorItem,
  type OrchestratorItemView,
  type OrchestratorResolvedConfig,
  type OrchestratorRuntimeRecord,
  type OrchestratorSessionView,
  type ResolvedOrchestratorModel,
} from './contracts.js'

const MAX_ANCESTOR_HOPS = 32

export interface OrchestratorResolutionReadState {
  readonly itemCache: ReadonlyMap<string, OrchestratorItem>
  readonly convOverrideCache: ReadonlyMap<number, OrchestratorConversationOverrideRecord>
  readonly runtimeCache: ReadonlyMap<number, OrchestratorRuntimeRecord>
}

export function serializeTiersSnapshot(tiers: Readonly<Record<string, ModelTierSpec>>): string {
  const sorted = Object.keys(tiers)
    .sort()
    .map((id) => {
      const s = tiers[id]!
      return [
        id,
        s.model,
        s.thinkingLevel ?? '',
        s.description ?? '',
        s.displayGroup ?? '',
        s.displayLabel ?? '',
        s.displayDetail ?? '',
        s.preserveRef === true ? '1' : '0',
        s.singleTurnEligible === false ? '0' : '1',
      ]
    })
  return JSON.stringify(sorted)
}

export function findConcreteCatalogEntry(
  catalog: ModelCatalog,
  modelRef: string,
): ModelCatalog['models'][number] | undefined {
  const slash = modelRef.indexOf('/')
  if (slash <= 0 || slash >= modelRef.length - 1) return undefined
  const provider = modelRef.slice(0, slash)
  const modelId = modelRef.slice(slash + 1)
  return catalog.models.find((m) => m.provider === provider && m.modelId === modelId)
}

export function buildMountedTiersRecord(
  itemCache: ReadonlyMap<string, OrchestratorItem>,
  resolver: ExternalTierResolver,
): Record<string, ModelTierSpec> {
  const out: Record<string, ModelTierSpec> = {}
  const sorted = [...itemCache.values()].sort((a, b) => a.id.localeCompare(b.id))
  for (const item of sorted) {
    const planner = resolver.resolve(item.plannerModel, item.plannerThinkingLevel)
    if (!planner) {
      // Unresolved external Planner tier: omit orchestrator from mounted ModelCatalog tiers until resolved.
      continue
    }
    const executor = resolver.resolve(item.executorModel, item.executorThinkingLevel)
    const plannerShort = formatModelShortName(planner.model)
    const executorShort = formatModelShortName(executor?.model ?? item.executorModel)
    out[item.id] = {
      model: planner.model,
      ...(planner.thinkingLevel !== undefined ? { thinkingLevel: planner.thinkingLevel } : {}),
      ...(item.description !== undefined ? { description: item.description } : {}),
      displayGroup: 'orchestrator',
      displayLabel: item.name,
      displayDetail: `${plannerShort} → ${executorShort}`,
      preserveRef: true,
      singleTurnEligible: false,
    }
  }
  return out
}

export function buildItemView(
  item: OrchestratorItem,
  catalog: ModelCatalog,
  resolver: ExternalTierResolver,
): OrchestratorItemView {
  const resolvedPlanner = resolver.resolve(item.plannerModel, item.plannerThinkingLevel)
  const resolvedExecutor = resolver.resolve(item.executorModel, item.executorThinkingLevel)

  let available = true
  let unavailableReason: string | undefined

  const checkEndpoint = (
    role: 'Planner' | 'Executor',
    rawRef: string,
    resolved: ResolvedOrchestratorModel | undefined,
  ): void => {
    if (!available) return
    if (!resolved) {
      available = false
      unavailableReason = `${role} tier "${rawRef}" is not available`
      return
    }
    const entry = findConcreteCatalogEntry(catalog, resolved.model)
    if (entry?.disabled === true) {
      available = false
      unavailableReason = `${role} model "${resolved.model}" is disabled`
      return
    }
    if (!entry || entry.available !== true) {
      available = false
      unavailableReason = `${role} model "${resolved.model}" is unavailable`
    }
  }

  checkEndpoint('Planner', item.plannerModel, resolvedPlanner)
  checkEndpoint('Executor', item.executorModel, resolvedExecutor)

  return {
    ...item,
    ...(resolvedPlanner !== undefined
      ? {
          resolvedPlannerModel: resolvedPlanner.model,
          ...(resolvedPlanner.thinkingLevel !== undefined
            ? { resolvedPlannerThinkingLevel: resolvedPlanner.thinkingLevel }
            : {}),
        }
      : {}),
    ...(resolvedExecutor !== undefined
      ? {
          resolvedExecutorModel: resolvedExecutor.model,
          ...(resolvedExecutor.thinkingLevel !== undefined
            ? { resolvedExecutorThinkingLevel: resolvedExecutor.thinkingLevel }
            : {}),
        }
      : {}),
    available,
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
  }
}

export function assertModelRefNotDisabled(
  catalog: ModelCatalog,
  resolver: ExternalTierResolver,
  modelRef: string,
  roleLabel: string,
  options?: { requireExternalTierPresent?: boolean },
): void {
  const tierId = parseModelTierRef(modelRef)
  const resolved = resolver.resolve(modelRef, undefined)
  if (tierId !== undefined && resolved === undefined) {
    if (options?.requireExternalTierPresent) {
      throw new HelmxError(
        'validation_error',
        `${roleLabel} tier "${modelRef}" is not mounted by any model-tiers provider`,
        400,
        { model: modelRef },
      )
    }
    return
  }
  const targetConcrete = resolved?.model ?? modelRef
  const entry = findConcreteCatalogEntry(catalog, targetConcrete)
  if (entry?.disabled === true) {
    throw new HelmxError(
      'model_disabled',
      `${roleLabel} model '${targetConcrete}' is disabled; re-enable it before binding Orchestrator to it`,
      409,
      { model: modelRef, resolvedModel: targetConcrete },
    )
  }
}

export function getItemForConversation(
  itemCache: ReadonlyMap<string, OrchestratorItem>,
  conv: Pick<ConversationSummary, 'effectiveModelRef' | 'modelOverride' | 'parentConversationId' | 'ownedBy'>,
): OrchestratorItem | undefined {
  if (!isOrchestratorConversationEligible(conv)) return undefined
  const ref = conv.effectiveModelRef ?? conv.modelOverride
  if (!ref) return undefined
  const tierId = parseModelTierRef(ref)
  if (tierId === undefined) return undefined
  return itemCache.get(tierId)
}

export function resolveConfigForConversation(
  state: OrchestratorResolutionReadState,
  conv: Pick<
    ConversationSummary,
    'id' | 'model' | 'thinkingLevel' | 'effectiveModelRef' | 'modelOverride' | 'parentConversationId' | 'ownedBy'
  >,
  resolver: ExternalTierResolver,
): { resolved?: OrchestratorResolvedConfig; missingExecutorTier?: string } {
  const item = getItemForConversation(state.itemCache, conv)
  if (!item) return {}
  const override = state.convOverrideCache.get(conv.id)
  const runtime = state.runtimeCache.get(conv.id)

  const plannerFromExternal = resolver.resolve(item.plannerModel, item.plannerThinkingLevel)
  const plannerModel =
    runtime?.phase !== 'execution' && conv.model
      ? conv.model
      : plannerFromExternal?.model ?? item.plannerModel
  const plannerThinkingLevel =
    runtime?.phase !== 'execution' && conv.model
      ? conv.thinkingLevel ?? plannerFromExternal?.thinkingLevel
      : plannerFromExternal?.thinkingLevel

  const rawExecutorModel = override?.executorModel ?? item.executorModel
  const rawExecutorThinking =
    override !== undefined ? override.executorThinkingLevel : item.executorThinkingLevel
  const resolvedExecutor = resolver.resolve(rawExecutorModel, rawExecutorThinking)
  if (!resolvedExecutor) {
    return { missingExecutorTier: rawExecutorModel }
  }

  return {
    resolved: {
      orchestratorId: item.id,
      orchestratorName: item.name,
      plannerModel,
      ...(plannerThinkingLevel !== undefined ? { plannerThinkingLevel } : {}),
      executorModel: resolvedExecutor.model,
      ...(resolvedExecutor.thinkingLevel !== undefined
        ? { executorThinkingLevel: resolvedExecutor.thinkingLevel }
        : {}),
      maxExecutionSteps: override?.maxExecutionSteps ?? item.maxExecutionSteps,
      hasExecutorOverride: override !== undefined,
    },
  }
}

export function buildSessionView(
  state: OrchestratorResolutionReadState,
  conv: ConversationSummary,
  resolver: ExternalTierResolver,
): OrchestratorSessionView | null {
  const item = getItemForConversation(state.itemCache, conv)
  if (!item) return null
  const override = state.convOverrideCache.get(conv.id)
  const runtime = state.runtimeCache.get(conv.id)
  const suppressed = isCoordinatorSuppressed(conv)
  const activePhase = suppressed
    ? 'planning'
    : runtime?.phase === 'execution'
      ? 'execution'
      : 'planning'

  const resolvedPlanner = resolver.resolve(item.plannerModel, item.plannerThinkingLevel)
  const rawExecutorModel = override?.executorModel ?? item.executorModel
  const rawExecutorThinking =
    override !== undefined ? override.executorThinkingLevel : item.executorThinkingLevel
  const resolvedExecutor = resolver.resolve(rawExecutorModel, rawExecutorThinking)

  const plannerModel =
    activePhase === 'planning' && conv.model
      ? conv.model
      : resolvedPlanner?.model ?? item.plannerModel
  const plannerThinkingLevel =
    activePhase === 'planning' && conv.model
      ? conv.thinkingLevel ?? resolvedPlanner?.thinkingLevel
      : resolvedPlanner?.thinkingLevel

  const executorModel = resolvedExecutor?.model ?? rawExecutorModel
  const executorThinkingLevel = resolvedExecutor?.thinkingLevel

  return {
    enabled: true,
    orchestratorId: item.id,
    orchestratorName: item.name,
    phase: activePhase,
    plannerModel,
    ...(plannerThinkingLevel !== undefined ? { plannerThinkingLevel } : {}),
    executorModel,
    ...(executorThinkingLevel !== undefined ? { executorThinkingLevel } : {}),
    maxExecutionSteps: override?.maxExecutionSteps ?? item.maxExecutionSteps,
    executionStepCount: activePhase === 'execution' ? runtime?.executionStepCount ?? 0 : 0,
    stepLimitPaused: activePhase === 'execution' && runtime?.stepLimitPaused === true,
    hasExecutorOverride: override !== undefined,
    ...(suppressed ? { suppressedByCoordinator: true } : {}),
  }
}

export function resolveExecutorFromConversationTree(
  host: Pick<HelmxHostApi, 'getConversation'>,
  state: OrchestratorResolutionReadState,
  startConversationId: number | undefined,
  resolver: ExternalTierResolver,
): { model: string; thinkingLevel?: string } | undefined {
  const visited = new Set<number>()
  let cursor = startConversationId
  let hops = 0
  while (cursor !== undefined && !visited.has(cursor) && hops < MAX_ANCESTOR_HOPS) {
    visited.add(cursor)
    hops += 1
    const conv = getConversationOrUndefined(host, cursor)
    if (!conv) break
    if (isOrchestratorConversationEligible(conv)) {
      const { resolved } = resolveConfigForConversation(state, conv, resolver)
      if (resolved !== undefined) {
        return {
          model: resolved.executorModel,
          ...(resolved.executorThinkingLevel !== undefined
            ? { thinkingLevel: resolved.executorThinkingLevel }
            : {}),
        }
      }
      return undefined
    }
    cursor = conv.parentConversationId
  }
  return undefined
}
