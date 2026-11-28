/**
 * In-memory caches and atomic KV / public-doc persistence (including rollback semantics)
 * for `builtin:orchestrator`.
 */
import {
  HelmxError,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginDocHandle,
  type PluginKvHandle,
  type PluginSessionDocHandle,
} from '@helmx/protocol'
import {
  createKeyedQueue,
  getConversationOrUndefined,
  ignoreConversationNotFound,
  listAllKvEntries,
  type KeyedQueue,
} from '../shared-helpers.js'
import type {
  OrchestratorConversationOverrideRecord,
  OrchestratorItem,
  OrchestratorRuntimeRecord,
  OrchestratorSessionView,
  OrchestratorStateDocSnapshot,
} from './contracts.js'

export interface OrchestratorStoreDeps {
  ctx: HelmxPluginContext
  stateDoc: PluginDocHandle<OrchestratorStateDocSnapshot>
  itemsKv: PluginKvHandle<OrchestratorItem>
  convOverridesKv: PluginKvHandle<OrchestratorConversationOverrideRecord>
  statesKv: PluginKvHandle<OrchestratorRuntimeRecord>
  orchestratorDoc: PluginSessionDocHandle<OrchestratorSessionView | null>
}

export interface OrchestratorStore {
  readonly ctx: HelmxPluginContext
  readonly orchestratorDoc: PluginSessionDocHandle<OrchestratorSessionView | null>
  readonly queue: KeyedQueue<number>
  readonly activeItemByConvId: Map<number, string>
  readonly pendingPlanHandoffResets: Set<number>
  readonly itemCache: Map<string, OrchestratorItem>
  readonly convOverrideCache: Map<number, OrchestratorConversationOverrideRecord>
  readonly runtimeCache: Map<number, OrchestratorRuntimeRecord>
  readonly profileModelsCache: Map<string, string | undefined>
  isStopping(): boolean
  setStopping(next: boolean): void
  loadFromKv(): void
  refreshProfileModelsCache(): Promise<void>
  syncStateDoc(): Promise<void>
  setItemRecord(item: OrchestratorItem): Promise<void>
  deleteItemRecord(id: string): Promise<void>
  setConversationOverride(convId: number, record: OrchestratorConversationOverrideRecord): Promise<void>
  deleteConversationOverride(convId: number): Promise<boolean>
  revertRuntimeStateKv(conversationId: number, prevRuntime: OrchestratorRuntimeRecord | undefined): void
  persistRuntimeStateBeforeSwitch(
    conversationId: number,
    nextRecord: OrchestratorRuntimeRecord,
    prevRuntime: OrchestratorRuntimeRecord | undefined,
  ): Promise<void>
  rollbackPersistedRuntimeState(
    conversationId: number,
    prevRuntime: OrchestratorRuntimeRecord | undefined,
  ): Promise<void>
  commitRuntimeRecord(conversationId: number, nextRecord: OrchestratorRuntimeRecord): Promise<void>
  clearRuntimeRecord(conversationId: number): Promise<void>
  restoreToPlanning(
    conversationId: number,
    syncDoc: boolean,
    syncSessionDoc: (conv: ConversationSummary) => void,
  ): Promise<ConversationSummary | undefined>
  pruneOrphanedOverrides(isStillActive: (conv: ConversationSummary | undefined) => boolean): Promise<void>
  cleanupDeletedConversation(conversationId: number): Promise<void>
  stopAndCleanRuntime(): Promise<void>
}

export function createOrchestratorStore(deps: OrchestratorStoreDeps): OrchestratorStore {
  const { ctx, stateDoc, itemsKv, convOverridesKv, statesKv, orchestratorDoc } = deps
  const queue = createKeyedQueue<number>()

  let stopping = false
  const itemCache = new Map<string, OrchestratorItem>()
  const convOverrideCache = new Map<number, OrchestratorConversationOverrideRecord>()
  const runtimeCache = new Map<number, OrchestratorRuntimeRecord>()
  const profileModelsCache = new Map<string, string | undefined>()
  const activeItemByConvId = new Map<number, string>()
  const pendingPlanHandoffResets = new Set<number>()

  const syncStateDoc = async (): Promise<void> => {
    const sorted = Object.fromEntries(
      [...itemCache.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, item]) => [id, item]),
    )
    stateDoc.set({ items: sorted })
    await stateDoc.flush()
  }

  const revertRuntimeStateKv = (
    conversationId: number,
    prevRuntime: OrchestratorRuntimeRecord | undefined,
  ): void => {
    const key = String(conversationId)
    if (prevRuntime !== undefined) {
      statesKv.set(key, prevRuntime)
    } else {
      statesKv.delete(key)
    }
  }

  const clearRuntimeRecord = async (conversationId: number): Promise<void> => {
    const prevRuntime = runtimeCache.get(conversationId)
    const prevKv = statesKv.get(String(conversationId))
    statesKv.delete(String(conversationId))
    try {
      await statesKv.flush()
    } catch (err) {
      revertRuntimeStateKv(conversationId, prevKv ?? prevRuntime)
      throw err
    }
    runtimeCache.delete(conversationId)
    pendingPlanHandoffResets.delete(conversationId)
  }

  return {
    ctx,
    orchestratorDoc,
    queue,
    activeItemByConvId,
    pendingPlanHandoffResets,
    itemCache,
    convOverrideCache,
    runtimeCache,
    profileModelsCache,

    isStopping() {
      return stopping
    },

    setStopping(next) {
      stopping = next
    },

    loadFromKv() {
      itemCache.clear()
      for (const entry of listAllKvEntries(itemsKv)) {
        if (entry.value && typeof entry.value.id === 'string') {
          itemCache.set(entry.key, entry.value)
        }
      }

      convOverrideCache.clear()
      for (const entry of listAllKvEntries(convOverridesKv)) {
        const convId = Number(entry.key)
        if (Number.isSafeInteger(convId) && convId > 0 && entry.value?.executorModel) {
          convOverrideCache.set(convId, entry.value)
        }
      }

      runtimeCache.clear()
      for (const entry of listAllKvEntries(statesKv)) {
        const convId = Number(entry.key)
        if (Number.isSafeInteger(convId) && convId > 0 && entry.value) {
          runtimeCache.set(convId, entry.value)
        }
      }
    },

    async refreshProfileModelsCache() {
      try {
        const profiles = await ctx.host.profiles.list()
        profileModelsCache.clear()
        for (const p of profiles) {
          profileModelsCache.set(p.id, p.model)
        }
      } catch {
        // Non-fatal during partial shutdown.
      }
    },

    syncStateDoc,

    async setItemRecord(item) {
      itemCache.set(item.id, item)
      itemsKv.set(item.id, item)
      await itemsKv.flush()
      await syncStateDoc()
    },

    async deleteItemRecord(id) {
      itemCache.delete(id)
      itemsKv.delete(id)
      await itemsKv.flush()
      await syncStateDoc()
    },

    async setConversationOverride(convId, record) {
      convOverrideCache.set(convId, record)
      convOverridesKv.set(String(convId), record)
      await convOverridesKv.flush()
    },

    async deleteConversationOverride(convId) {
      if (!convOverrideCache.delete(convId)) return false
      convOverridesKv.delete(String(convId))
      await convOverridesKv.flush()
      return true
    },

    revertRuntimeStateKv,

    async persistRuntimeStateBeforeSwitch(conversationId, nextRecord, prevRuntime) {
      // Persist execution state before switching the runtime model so a flush failure
      // cannot leave an active model override without a durable recovery record.
      statesKv.set(String(conversationId), nextRecord)
      try {
        await statesKv.flush()
      } catch (err) {
        revertRuntimeStateKv(conversationId, prevRuntime)
        throw err
      }
    },

    async rollbackPersistedRuntimeState(conversationId, prevRuntime) {
      revertRuntimeStateKv(conversationId, prevRuntime)
      await statesKv.flush().catch(() => {})
    },

    async commitRuntimeRecord(conversationId, nextRecord) {
      runtimeCache.set(conversationId, nextRecord)
      statesKv.set(String(conversationId), nextRecord)
      await statesKv.flush()
    },

    clearRuntimeRecord,

    async restoreToPlanning(conversationId, syncDoc, syncSessionDoc) {
      const runtime = runtimeCache.get(conversationId)
      const shouldRestoreModel =
        runtime?.activeRuntimeOverride === true || runtime?.planChosenModelActive === true
      let restoredConv: ConversationSummary | undefined
      if (shouldRestoreModel) {
        restoredConv = await ignoreConversationNotFound(() =>
          ctx.host.setConversationRuntimeModel(conversationId, null),
        )
      }
      await clearRuntimeRecord(conversationId)
      const latestConv = restoredConv ?? getConversationOrUndefined(ctx.host, conversationId)
      if (syncDoc && latestConv !== undefined) {
        syncSessionDoc(latestConv)
      } else if (syncDoc && latestConv === undefined) {
        orchestratorDoc.set(conversationId, null)
      }
      return latestConv
    },

    async pruneOrphanedOverrides(isStillActive) {
      let removedOverride = false
      for (const convId of [...convOverrideCache.keys()]) {
        const conv = getConversationOrUndefined(ctx.host, convId)
        if (!isStillActive(conv)) {
          convOverrideCache.delete(convId)
          convOverridesKv.delete(String(convId))
          removedOverride = true
        }
      }
      if (removedOverride) {
        await convOverridesKv.flush()
      }
    },

    async cleanupDeletedConversation(conversationId) {
      if (convOverrideCache.delete(conversationId)) {
        convOverridesKv.delete(String(conversationId))
        await convOverridesKv.flush()
      }
      runtimeCache.delete(conversationId)
      statesKv.delete(String(conversationId))
      await statesKv.flush()
      pendingPlanHandoffResets.delete(conversationId)
    },

    async stopAndCleanRuntime() {
      await queue.drain()
      for (const [convId] of [...runtimeCache.entries()]) {
        await queue.enqueue(convId, async () => {
          const runtime = runtimeCache.get(convId)
          let keepStateForReconcile = false
          if (runtime?.activeRuntimeOverride === true || runtime?.planChosenModelActive === true) {
            try {
              await ignoreConversationNotFound(() => ctx.host.setConversationRuntimeModel(convId, null))
            } catch (err) {
              if (err instanceof HelmxError && err.code === 'plugin_context_closed') {
                keepStateForReconcile = true
              } else {
                throw err
              }
            }
          }
          runtimeCache.delete(convId)
          if (!keepStateForReconcile) {
            statesKv.delete(String(convId))
            await statesKv.flush()
          }
          orchestratorDoc.set(convId, null)
        })
      }
      for (const convId of [...activeItemByConvId.keys()]) {
        orchestratorDoc.set(convId, null)
      }
      activeItemByConvId.clear()
    },
  }
}
