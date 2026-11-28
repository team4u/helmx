/**
 * Composition facade for `builtin:orchestrator` Orchestrator.
 *
 * Delegates persistence/rollback (`state-store.ts`), per-snapshot external-tier model resolution
 * (`model-resolution.ts`), tier capability & session-doc projection (`tier-projection.ts`),
 * CRUD/search/overrides (`items-service.ts`), and dual-phase turn/tool transitions
 * (`phase-transitions.ts`) while preserving the public `OrchestratorManager` surface.
 */
import type {
  AgentSpawnRequest,
  BeforeTurnHookPayload,
  HookResult,
  InputHookPayload,
  ModelTiersCapability,
  PluginInUseItem,
  PluginSearchItem,
  PluginSearchQuery,
  PluginToolResultEnvelope,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import type { OrchestratorItemView, OrchestratorSessionView } from './contracts.js'
import {
  createOrchestratorItemsService,
  type OverrideOrchestratorExecutorInput,
  type RemoveOrchestratorItemInput,
  type SetOrchestratorItemInput,
} from './items-service.js'
import { getItemForConversation, resolveExecutorFromConversationTree } from './model-resolution.js'
import {
  createOrchestratorPhaseTransitions,
  type ExitPlanModeToolInput,
  type HandBackToPlannerToolInput,
} from './phase-transitions.js'
import { createOrchestratorStore, type OrchestratorStoreDeps } from './state-store.js'
import { createOrchestratorTierProjection } from './tier-projection.js'

export type {
  ExitPlanModeToolInput,
  HandBackToPlannerToolInput,
  OverrideOrchestratorExecutorInput,
  RemoveOrchestratorItemInput,
  SetOrchestratorItemInput,
}

export type OrchestratorManagerDeps = OrchestratorStoreDeps

export interface OrchestratorManager {
  readonly modelTiersCapability: ModelTiersCapability
  start(): Promise<void>
  reconcile(): Promise<void>
  stop(): Promise<void>
  inUseItems(): Promise<PluginInUseItem[]>
  listItems(): Promise<OrchestratorItemView[]>
  getItem(id: string): Promise<OrchestratorItemView>
  setItem(input: SetOrchestratorItemInput): Promise<OrchestratorItemView>
  removeItem(input: RemoveOrchestratorItemInput): Promise<{ removed: boolean }>
  getStatus(conversationId: number): OrchestratorSessionView | null
  overrideExecutor(input: OverrideOrchestratorExecutorInput): Promise<OrchestratorSessionView>
  clearOverride(conversationId: number): Promise<OrchestratorSessionView | null>
  searchItems(input: PluginSearchQuery, signal: AbortSignal): PluginSearchItem[]
  resolveDefaultChildModel(parentConversationId: number): { model: string; thinkingLevel?: string } | undefined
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

export function createOrchestratorManager(deps: OrchestratorManagerDeps): OrchestratorManager {
  const store = createOrchestratorStore(deps)
  const projection = createOrchestratorTierProjection(store)
  const items = createOrchestratorItemsService(store, projection)
  const transitions = createOrchestratorPhaseTransitions(store, projection)

  return {
    modelTiersCapability: projection.modelTiersCapability,

    async start() {
      store.setStopping(false)
      store.loadFromKv()
      await store.refreshProfileModelsCache()
      await store.syncStateDoc()
      projection.startSubscriptions()
    },

    async reconcile() {
      if (store.isStopping()) return
      await store.refreshProfileModelsCache()
      projection.reconcileExternalTierSubscriptions()
      projection.refreshEmittedSnapshotAndNotify()

      for (const [convId] of [...store.runtimeCache.entries()]) {
        await store.queue.enqueue(convId, async () => {
          if (store.isStopping()) return
          const conv = getConversationOrUndefined(store.ctx.host, convId)
          if (conv === undefined) {
            await store.clearRuntimeRecord(convId)
            store.orchestratorDoc.set(convId, null)
            return
          }
          const isBusy = conv.status === 'working' || conv.status === 'blocked'
          if (!isBusy) {
            await store.restoreToPlanning(convId, true, (c) => projection.syncSessionDocForConversation(c))
          }
        })
      }

      // Drop orphaned per-conversation overrides whose conversation deleted or left Orchestrator.
      await store.pruneOrphanedOverrides(
        (conv) => conv !== undefined && getItemForConversation(store.itemCache, conv) !== undefined,
      )

      projection.syncAllConversationDocs()
    },

    async stop() {
      store.setStopping(true)
      projection.disposeSubscriptions()
      await store.stopAndCleanRuntime()
    },

    inUseItems: items.inUseItems,
    listItems: items.listItems,
    getItem: items.getItem,
    setItem: items.setItem,
    removeItem: items.removeItem,
    getStatus: items.getStatus,
    overrideExecutor: items.overrideExecutor,
    clearOverride: items.clearOverride,
    searchItems: items.searchItems,

    resolveDefaultChildModel(parentConversationId) {
      return resolveExecutorFromConversationTree(
        store.ctx.host,
        store,
        parentConversationId,
        projection.snapshotExternalTiers(),
      )
    },

    handleInput: transitions.handleInput,
    handleBeforeTurn: transitions.handleBeforeTurn,
    handleAgentSpawn: transitions.handleAgentSpawn,
    handleTurnSettled: transitions.handleTurnSettled,
    handlePlanApproved: transitions.handlePlanApproved,
    handleConversationUpsert: transitions.handleConversationUpsert,
    handleConversationDeleted: transitions.handleConversationDeleted,
    handleConversationReset: transitions.handleConversationReset,
    handleProfileChanged: transitions.handleProfileChanged,
    executeExitPlanModeTool: transitions.executeExitPlanModeTool,
    executeHandBackTool: transitions.executeHandBackTool,
  }
}
