/**
 * Orchestrator configuration CRUD, reference protection, per-conversation Executor overrides,
 * and omnibox search for `builtin:orchestrator`.
 */
import {
  HelmxError,
  formatModelShortName,
  parseModelTierRef,
  type PluginInUseItem,
  type PluginSearchItem,
  type PluginSearchQuery,
} from '@helmx/protocol'
import { compactOneLine, rankSearchCandidates } from '../search-utils.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import {
  MAX_ORCHESTRATORS_COUNT,
  ORCHESTRATOR_DEFAULT_MAX_STEPS,
  ORCHESTRATOR_PLUGIN_ID,
  ORCHESTRATOR_SCREEN_ID,
  assertOrchestratorId,
  isOrchestratorConversationEligible,
  normalizeMaxExecutionSteps,
  normalizeOrchestratorDescription,
  normalizeOrchestratorModelRef,
  normalizeOrchestratorName,
  normalizeOrchestratorThinkingLevel,
  type OrchestratorConversationOverrideRecord,
  type OrchestratorItem,
  type OrchestratorItemView,
  type OrchestratorSessionView,
} from './contracts.js'
import {
  assertModelRefNotDisabled,
  buildItemView,
  buildSessionView,
  getItemForConversation,
} from './model-resolution.js'
import type { OrchestratorStore } from './state-store.js'
import type { OrchestratorTierProjection } from './tier-projection.js'

export interface SetOrchestratorItemInput {
  id: string
  name: string
  description?: string
  plannerModel: string
  plannerThinkingLevel?: string
  executorModel: string
  executorThinkingLevel?: string
  maxExecutionSteps?: number
}

export interface RemoveOrchestratorItemInput {
  id: string
  force?: boolean
}

export interface OverrideOrchestratorExecutorInput {
  conversationId: number
  executorModel: string
  executorThinkingLevel?: string
  maxExecutionSteps?: number
}

export interface OrchestratorItemsService {
  inUseItems(): Promise<PluginInUseItem[]>
  listItems(): Promise<OrchestratorItemView[]>
  getItem(id: string): Promise<OrchestratorItemView>
  setItem(input: SetOrchestratorItemInput): Promise<OrchestratorItemView>
  removeItem(input: RemoveOrchestratorItemInput): Promise<{ removed: boolean }>
  getStatus(conversationId: number): OrchestratorSessionView | null
  overrideExecutor(input: OverrideOrchestratorExecutorInput): Promise<OrchestratorSessionView>
  clearOverride(conversationId: number): Promise<OrchestratorSessionView | null>
  searchItems(input: PluginSearchQuery, signal: AbortSignal): PluginSearchItem[]
}

export function createOrchestratorItemsService(
  store: OrchestratorStore,
  projection: OrchestratorTierProjection,
): OrchestratorItemsService {
  const { ctx, queue, orchestratorDoc } = store

  const findItemReferences = async (
    targetIds?: ReadonlySet<string>,
  ): Promise<PluginInUseItem[]> => {
    const idsToCheck = targetIds ?? new Set(store.itemCache.keys())
    if (idsToCheck.size === 0) return []
    const [catalog, profiles] = await Promise.all([
      ctx.host.listModels(),
      ctx.host.profiles.list(),
    ])
    const refs: PluginInUseItem[] = []
    const checkGlobal = (modelRef: string | undefined, kind: string, fieldName: string): void => {
      const tid = modelRef !== undefined ? parseModelTierRef(modelRef) : undefined
      if (tid !== undefined && idsToCheck.has(tid)) {
        refs.push({
          kind,
          id: `tier/${tid}`,
          label: `Global ${fieldName} references tier/${tid}`,
        })
      }
    }
    checkGlobal(catalog.defaultModel, 'model_default', 'defaultModel')
    checkGlobal(catalog.defaultCompactionModel, 'compaction_model', 'defaultCompactionModel')
    for (const p of profiles) {
      const tid = p.model !== undefined ? parseModelTierRef(p.model) : undefined
      if (tid !== undefined && idsToCheck.has(tid)) {
        refs.push({
          kind: 'profile',
          id: p.id,
          label: `Profile "${p.name}" (${p.id}) uses tier/${tid}`,
        })
      }
    }
    try {
      const convs = ctx.host.listConversations({ topLevelOnly: true, ownedBy: 'human' })
      for (const conv of convs) {
        const overrideTid = conv.modelOverride ? parseModelTierRef(conv.modelOverride) : undefined
        const effectiveTid = conv.effectiveModelRef ? parseModelTierRef(conv.effectiveModelRef) : undefined
        const tid = overrideTid ?? effectiveTid
        if (tid !== undefined && idsToCheck.has(tid)) {
          refs.push({
            kind: 'conversation',
            id: String(conv.id),
            label: `Conversation #${conv.id} (${conv.title || 'untitled'}) uses tier/${tid}`,
          })
        }
      }
    } catch {
      // Ignore if host conversation index is unavailable.
    }
    return refs
  }

  const clearOverridesAndRuntimeForItem = async (orchestratorId: string): Promise<void> => {
    const affectedConvIds = new Set<number>()
    for (const [convId, trackedId] of store.activeItemByConvId.entries()) {
      if (trackedId === orchestratorId) affectedConvIds.add(convId)
    }
    for (const convId of store.convOverrideCache.keys()) {
      const conv = getConversationOrUndefined(ctx.host, convId)
      const ref = conv?.effectiveModelRef ?? conv?.modelOverride
      const tid = ref ? parseModelTierRef(ref) : undefined
      if (tid === orchestratorId || tid === undefined) affectedConvIds.add(convId)
    }
    for (const [convId, rt] of store.runtimeCache.entries()) {
      if (rt.orchestratorId === orchestratorId) affectedConvIds.add(convId)
    }
    for (const convId of affectedConvIds) {
      await queue.enqueue(convId, async () => {
        await store.deleteConversationOverride(convId)
        if (store.runtimeCache.has(convId)) {
          await store.restoreToPlanning(convId, false, (conv) => projection.syncSessionDocForConversation(conv))
        }
        store.activeItemByConvId.delete(convId)
        orchestratorDoc.set(convId, null)
      })
    }
  }

  return {
    async inUseItems() {
      return findItemReferences()
    },

    async listItems() {
      const catalog = await ctx.host.listModels()
      const resolver = projection.snapshotExternalTiers()
      return [...store.itemCache.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((item) => buildItemView(item, catalog, resolver))
    },

    async getItem(rawId) {
      const id = assertOrchestratorId(rawId)
      const item = store.itemCache.get(id)
      if (!item) {
        throw new HelmxError('orchestrator_not_found', `Orchestrator '${id}' does not exist`, 404, { id })
      }
      const catalog = await ctx.host.listModels()
      return buildItemView(item, catalog, projection.snapshotExternalTiers())
    },

    async setItem(input) {
      const id = assertOrchestratorId(input.id)
      if (!store.itemCache.has(id) && store.itemCache.size >= MAX_ORCHESTRATORS_COUNT) {
        throw new HelmxError(
          'validation_error',
          `Maximum number of Orchestrators (${MAX_ORCHESTRATORS_COUNT}) reached`,
          400,
          { count: store.itemCache.size },
        )
      }
      const conflictingPlugin = projection.findExternalTierConflict(id)
      if (conflictingPlugin !== undefined) {
        throw new HelmxError(
          'model_tier_conflict',
          `Model tier id '${id}' conflicts with provider ${conflictingPlugin}`,
          409,
          { id, conflictingPluginId: conflictingPlugin },
        )
      }

      const name = normalizeOrchestratorName(input.name)
      const description = normalizeOrchestratorDescription(input.description)
      const plannerModel = normalizeOrchestratorModelRef(input.plannerModel, 'plannerModel')
      const executorModel = normalizeOrchestratorModelRef(input.executorModel, 'executorModel')

      for (const [roleField, ref] of [
        ['plannerModel', plannerModel],
        ['executorModel', executorModel],
      ] as const) {
        const tierId = parseModelTierRef(ref)
        if (tierId !== undefined && (tierId === id || store.itemCache.has(tierId))) {
          throw new HelmxError(
            'validation_error',
            `${roleField} cannot reference Orchestrator "tier/${tierId}"`,
            400,
            { field: roleField, model: ref },
          )
        }
      }

      const plannerThinkingLevel = normalizeOrchestratorThinkingLevel(
        input.plannerThinkingLevel,
        'plannerThinkingLevel',
      )
      const executorThinkingLevel = normalizeOrchestratorThinkingLevel(
        input.executorThinkingLevel,
        'executorThinkingLevel',
      )
      const maxExecutionSteps = normalizeMaxExecutionSteps(
        input.maxExecutionSteps,
        ORCHESTRATOR_DEFAULT_MAX_STEPS,
      )

      const catalog = await ctx.host.listModels()
      const validateResolver = projection.snapshotExternalTiers()
      assertModelRefNotDisabled(catalog, validateResolver, plannerModel, 'Planner')
      assertModelRefNotDisabled(catalog, validateResolver, executorModel, 'Executor')

      const next: OrchestratorItem = {
        id,
        name,
        ...(description !== undefined ? { description } : {}),
        plannerModel,
        ...(plannerThinkingLevel !== undefined ? { plannerThinkingLevel } : {}),
        executorModel,
        ...(executorThinkingLevel !== undefined ? { executorThinkingLevel } : {}),
        maxExecutionSteps,
        updatedAt: Date.now(),
      }

      await store.setItemRecord(next)
      const afterResolver = projection.refreshEmittedSnapshotAndNotify({
        forceNotify: true,
        alwaysSyncDocs: true,
      })
      return buildItemView(next, catalog, afterResolver)
    },

    async removeItem(input) {
      const id = assertOrchestratorId(input.id)
      if (!store.itemCache.has(id)) {
        return { removed: false }
      }
      const refs = await findItemReferences(new Set([id]))
      if (refs.length > 0 && input.force !== true) {
        throw new HelmxError(
          'model_tier_in_use',
          `Orchestrator 'tier/${id}' is in use by ${refs.map((r) => r.label).join('; ')} (pass force: true to remove anyway)`,
          409,
          { id, references: refs },
        )
      }

      await store.deleteItemRecord(id)
      await clearOverridesAndRuntimeForItem(id)
      projection.refreshEmittedSnapshotAndNotify({ forceNotify: true, alwaysSyncDocs: true })
      return { removed: true }
    },

    getStatus(conversationId) {
      const conv = getConversationOrUndefined(ctx.host, conversationId)
      if (conv === undefined) {
        throw new HelmxError('conversation_not_found', `Conversation ${conversationId} not found`, 404)
      }
      return buildSessionView(store, conv, projection.snapshotExternalTiers())
    },

    async overrideExecutor(input) {
      const conv = getConversationOrUndefined(ctx.host, input.conversationId)
      if (conv === undefined) {
        throw new HelmxError('conversation_not_found', `Conversation ${input.conversationId} not found`, 404)
      }
      if (!isOrchestratorConversationEligible(conv)) {
        throw new HelmxError(
          'validation_error',
          'Orchestrator executor overrides are only available on top-level human-owned conversations',
          400,
        )
      }
      const item = getItemForConversation(store.itemCache, conv)
      if (!item) {
        throw new HelmxError(
          'validation_error',
          'Conversation must select an Orchestrator (tier/<id>) before overriding its Executor',
          400,
        )
      }

      const executorModel = normalizeOrchestratorModelRef(input.executorModel, 'executorModel')
      const tierId = parseModelTierRef(executorModel)
      if (tierId !== undefined && store.itemCache.has(tierId)) {
        throw new HelmxError(
          'validation_error',
          `executorModel cannot reference Orchestrator "tier/${tierId}"`,
          400,
        )
      }
      const resolver = projection.snapshotExternalTiers()
      const catalog = await ctx.host.listModels()
      assertModelRefNotDisabled(catalog, resolver, executorModel, 'Executor', {
        requireExternalTierPresent: true,
      })

      const executorThinkingLevel = normalizeOrchestratorThinkingLevel(
        input.executorThinkingLevel,
        'executorThinkingLevel',
      )
      const existing = store.convOverrideCache.get(conv.id)
      const maxExecutionSteps =
        input.maxExecutionSteps !== undefined
          ? normalizeMaxExecutionSteps(input.maxExecutionSteps)
          : existing?.maxExecutionSteps

      return queue.enqueue(conv.id, async () => {
        const next: OrchestratorConversationOverrideRecord = {
          conversationId: conv.id,
          executorModel,
          ...(executorThinkingLevel !== undefined ? { executorThinkingLevel } : {}),
          ...(maxExecutionSteps !== undefined ? { maxExecutionSteps } : {}),
          updatedAt: Date.now(),
        }
        await store.setConversationOverride(conv.id, next)
        const latestConv = getConversationOrUndefined(ctx.host, conv.id) ?? conv
        return projection.syncSessionDocForConversation(latestConv)!
      })
    },

    async clearOverride(conversationId) {
      const conv = getConversationOrUndefined(ctx.host, conversationId)
      if (conv === undefined) {
        throw new HelmxError('conversation_not_found', `Conversation ${conversationId} not found`, 404)
      }
      return queue.enqueue(conv.id, async () => {
        await store.deleteConversationOverride(conv.id)
        const latestConv = getConversationOrUndefined(ctx.host, conv.id) ?? conv
        return projection.syncSessionDocForConversation(latestConv)
      })
    },

    searchItems(input, signal) {
      if (signal.aborted) return []
      const resolver = projection.snapshotExternalTiers()
      interface SearchCandidate {
        item: OrchestratorItem
        description?: string
        plannerResolved?: string
        executorResolved?: string
        available: boolean
      }
      const candidates: SearchCandidate[] = []
      for (const item of store.itemCache.values()) {
        if (signal.aborted) return []
        const description =
          item.description !== undefined ? compactOneLine(ctx.host.redact(item.description)) : undefined
        const resolvedPlanner = resolver.resolve(item.plannerModel, item.plannerThinkingLevel)
        const resolvedExecutor = resolver.resolve(item.executorModel, item.executorThinkingLevel)
        candidates.push({
          item,
          description,
          plannerResolved: resolvedPlanner?.model,
          executorResolved: resolvedExecutor?.model,
          available: resolvedPlanner !== undefined && resolvedExecutor !== undefined,
        })
      }

      return rankSearchCandidates<SearchCandidate, PluginSearchItem>({
        query: input.query,
        limit: input.limit,
        signal,
        items: candidates,
        fields: (entry) => ({
          primary: [entry.item.name, `tier/${entry.item.id}`, entry.item.id],
          secondary: [
            entry.description,
            entry.item.plannerModel,
            entry.item.executorModel,
            entry.plannerResolved,
            entry.executorResolved,
          ],
          keywords: ['orchestrator', '编排器', 'planner', 'executor', 'dual-phase', 'pair', '双相', '协同'],
        }),
        tieBreaker: (entry) => entry.item.id,
        toResult: (entry, score) => {
          const plannerShort = formatModelShortName(entry.plannerResolved ?? entry.item.plannerModel)
          const executorShort = formatModelShortName(entry.executorResolved ?? entry.item.executorModel)
          const pairSummary = `tier/${entry.item.id} · ${plannerShort} → ${executorShort}`
          const subtitle =
            entry.description !== undefined
              ? compactOneLine(`${pairSummary} · ${entry.description}`)
              : pairSummary
          return {
            id: `orchestrator:${entry.item.id}`,
            kind: 'resource',
            title: entry.item.name,
            subtitle,
            breadcrumb: [{ en: 'Orchestrator', 'zh-CN': '编排器' }],
            icon: 'git-pull-request',
            ...(!entry.available ? { badge: { en: 'Unavailable', 'zh-CN': '不可用' } } : {}),
            target: `screen:${ORCHESTRATOR_PLUGIN_ID}/${ORCHESTRATOR_SCREEN_ID}?edit=${encodeURIComponent(entry.item.id)}`,
            score,
          }
        },
      })
    },
  }
}
