/**
 * External `helmx.model-tiers` subscription lifecycle, mounted Orchestrator tier projection,
 * and conversation session-doc synchronization for `builtin:orchestrator`.
 */
import type {
  ConversationSummary,
  ModelTiersCapability,
  ModelTierSpec,
  ProvidedCapability,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import {
  ORCHESTRATOR_PLUGIN_ID,
  collectExternalTierMap,
  createExternalTierResolver,
  type ExternalTierResolver,
  type OrchestratorSessionView,
} from './contracts.js'
import {
  buildMountedTiersRecord,
  buildSessionView,
  getItemForConversation,
  serializeTiersSnapshot,
} from './model-resolution.js'
import type { OrchestratorStore } from './state-store.js'

export interface RefreshEmittedSnapshotOptions {
  forceNotify?: boolean
  alwaysSyncDocs?: boolean
  resolver?: ExternalTierResolver
}

export interface OrchestratorTierProjection {
  readonly modelTiersCapability: ModelTiersCapability
  snapshotExternalTiers(): ExternalTierResolver
  findExternalTierConflict(id: string): string | undefined
  reconcileExternalTierSubscriptions(): void
  startSubscriptions(): void
  disposeSubscriptions(): void
  refreshEmittedSnapshotAndNotify(options?: RefreshEmittedSnapshotOptions): ExternalTierResolver
  syncSessionDocForConversation(
    conv: ConversationSummary,
    resolver?: ExternalTierResolver,
  ): OrchestratorSessionView | null
  syncAllConversationDocs(resolver?: ExternalTierResolver): void
}

export function createOrchestratorTierProjection(store: OrchestratorStore): OrchestratorTierProjection {
  const { ctx, orchestratorDoc } = store

  const orchestratorTierListeners = new Set<() => void>()
  let externalCapabilityUnsub: (() => void) | undefined
  const externalTierUnsubs = new Map<ModelTiersCapability, () => void>()
  let lastExternalSnapshot = ''
  let lastEmittedTiersSnapshot = ''

  const getExternalTierEntries = (): ReadonlyArray<ProvidedCapability<ModelTiersCapability>> =>
    ctx
      .consume<ModelTiersCapability>('helmx.model-tiers')
      .filter((entry: ProvidedCapability<ModelTiersCapability>) => entry.pluginId !== ORCHESTRATOR_PLUGIN_ID)

  const snapshotExternalTiers = (): ExternalTierResolver =>
    createExternalTierResolver(collectExternalTierMap(ctx.consume<ModelTiersCapability>('helmx.model-tiers')))

  const findExternalTierConflict = (id: string): string | undefined => {
    for (const entry of getExternalTierEntries()) {
      let tiers: Readonly<Record<string, ModelTierSpec>> | undefined
      try {
        tiers = entry.impl.getTiers()
      } catch {
        continue
      }
      if (tiers && Object.hasOwn(tiers, id)) {
        return entry.pluginId
      }
    }
    return undefined
  }

  const syncSessionDocForConversation = (
    conv: ConversationSummary,
    resolver?: ExternalTierResolver,
  ): OrchestratorSessionView | null => {
    const activeResolver = resolver ?? snapshotExternalTiers()
    const item = getItemForConversation(store.itemCache, conv)
    if (item !== undefined) {
      store.activeItemByConvId.set(conv.id, item.id)
    } else {
      store.activeItemByConvId.delete(conv.id)
    }
    const view = buildSessionView(store, conv, activeResolver)
    orchestratorDoc.set(conv.id, view)
    return view
  }

  const syncAllConversationDocs = (resolver?: ExternalTierResolver): void => {
    const activeResolver = resolver ?? snapshotExternalTiers()
    const seen = new Set<number>()
    try {
      const list = ctx.host.listConversations({ topLevelOnly: true, ownedBy: 'human' })
      for (const conv of list) {
        seen.add(conv.id)
        const item = getItemForConversation(store.itemCache, conv)
        if (
          item !== undefined ||
          store.convOverrideCache.has(conv.id) ||
          store.runtimeCache.has(conv.id) ||
          orchestratorDoc.get(conv.id) !== null
        ) {
          syncSessionDocForConversation(conv, activeResolver)
        }
      }
    } catch {
      // Ignore if host conversation listing is unavailable during early startup/shutdown.
    }
    for (const convId of new Set<number>([
      ...store.activeItemByConvId.keys(),
      ...store.convOverrideCache.keys(),
      ...store.runtimeCache.keys(),
    ])) {
      if (seen.has(convId)) continue
      const conv = getConversationOrUndefined(ctx.host, convId)
      if (conv !== undefined) {
        syncSessionDocForConversation(conv, activeResolver)
      } else {
        store.activeItemByConvId.delete(convId)
        orchestratorDoc.set(convId, null)
      }
    }
  }

  const notifyOrchestratorTiersChanged = (): void => {
    for (const listener of [...orchestratorTierListeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber error during tear-down/update.
      }
    }
  }

  const refreshEmittedSnapshotAndNotify = (
    options?: RefreshEmittedSnapshotOptions,
  ): ExternalTierResolver => {
    const activeResolver = options?.resolver ?? snapshotExternalTiers()
    const nextExternal = serializeTiersSnapshot(activeResolver.externalTiers)
    const mounted = buildMountedTiersRecord(store.itemCache, activeResolver)
    const nextEmitted = serializeTiersSnapshot(mounted)
    const externalChanged = nextExternal !== lastExternalSnapshot
    const emittedChanged = nextEmitted !== lastEmittedTiersSnapshot
    if (externalChanged) lastExternalSnapshot = nextExternal
    if (emittedChanged) lastEmittedTiersSnapshot = nextEmitted
    if (externalChanged || emittedChanged || options?.alwaysSyncDocs === true) {
      syncAllConversationDocs(activeResolver)
    }
    if (options?.forceNotify === true || emittedChanged) {
      notifyOrchestratorTiersChanged()
    }
    return activeResolver
  }

  const reconcileExternalTierSubscriptions = (): void => {
    const externalEntries = getExternalTierEntries()
    const activeImpls = new Set(externalEntries.map((entry) => entry.impl))
    for (const [impl, unsub] of [...externalTierUnsubs.entries()]) {
      if (!activeImpls.has(impl)) {
        try {
          unsub()
        } catch {
          // Ignore unsub failure.
        }
        externalTierUnsubs.delete(impl)
      }
    }
    for (const entry of externalEntries) {
      if (externalTierUnsubs.has(entry.impl) || typeof entry.impl.onChanged !== 'function') {
        continue
      }
      const unsub = entry.impl.onChanged(() => {
        if (!store.isStopping()) {
          refreshEmittedSnapshotAndNotify()
        }
      })
      externalTierUnsubs.set(entry.impl, typeof unsub === 'function' ? unsub : () => {})
    }
  }

  const modelTiersCapability: ModelTiersCapability = {
    getTiers() {
      return buildMountedTiersRecord(store.itemCache, snapshotExternalTiers())
    },
    onChanged(listener) {
      orchestratorTierListeners.add(listener)
      return () => {
        orchestratorTierListeners.delete(listener)
      }
    },
  }

  return {
    modelTiersCapability,
    snapshotExternalTiers,
    findExternalTierConflict,
    reconcileExternalTierSubscriptions,

    startSubscriptions() {
      externalCapabilityUnsub = ctx.onCapabilityChanged('helmx.model-tiers', () => {
        if (store.isStopping()) return
        reconcileExternalTierSubscriptions()
        refreshEmittedSnapshotAndNotify()
      })
      reconcileExternalTierSubscriptions()
      const initialResolver = snapshotExternalTiers()
      lastExternalSnapshot = serializeTiersSnapshot(initialResolver.externalTiers)
      lastEmittedTiersSnapshot = serializeTiersSnapshot(
        buildMountedTiersRecord(store.itemCache, initialResolver),
      )

      if (store.itemCache.size > 0) {
        notifyOrchestratorTiersChanged()
      }
      syncAllConversationDocs(initialResolver)
    },

    disposeSubscriptions() {
      if (externalCapabilityUnsub !== undefined) {
        try {
          externalCapabilityUnsub()
        } catch {
          // Ignore unsub failure.
        }
        externalCapabilityUnsub = undefined
      }
      for (const unsub of externalTierUnsubs.values()) {
        try {
          unsub()
        } catch {
          // Ignore unsub failure.
        }
      }
      externalTierUnsubs.clear()
    },

    refreshEmittedSnapshotAndNotify,
    syncSessionDocForConversation,
    syncAllConversationDocs,
  }
}
