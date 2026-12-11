/**
 * Async asset, plugin-sync, conversation detail/artifact, and plugin-doc
 * request actions for HelmxExternalStore.
 */
import type {
  ArtifactMetadata,
  ConversationDetail,
  ConversationEntry,
  ConversationSummary,
  NodeInfo,
  PluginSummary,
} from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import { assetsApi, conversationsApi, coreRpc, pluginsApi } from '../api.js'
import { errorText } from '../error-text.js'
import {
  applyConversationEntry,
  isPluginSummaryActive,
  mergeConversationDetail,
  omitPluginDocLoadErrors,
  reconcilePluginsState,
  sortNodes,
  type LiveState,
} from '../live-state.js'
import { reconcilePluginClientCache } from '../plugin-client.js'
import { isAbortError, type StoreRequestManager } from '../request-manager.js'
import { evictSessionDocSubscriptions, restoreSessionDocSubscriptions } from '../session-docs.js'
import { defaultConversationDetailTurns, type HelmxStoreValue, type ToastNotice } from '../types.js'
import { isConversationStatusActive } from '../sync-watermarks.js'
import { reconcileArtifactList } from './helpers.js'
import type { CatalogSlice, StoreUpdater } from './types.js'

const TURN_BOUNDARY_KINDS: ReadonlySet<string> = new Set([
  'helmx.input',
  'pi.user',
  'pi.reset',
  'pi.compaction',
])

function hasTurnBoundaryEntry(entries: ReadonlyArray<ConversationEntry>): boolean {
  return entries.some((entry) => TURN_BOUNDARY_KINDS.has(entry.kind))
}

function hasAssistantTextBlock(entry: ConversationEntry): boolean {
  if (!Array.isArray(entry.model)) return false
  for (const msg of entry.model) {
    if (msg === null || typeof msg !== 'object') continue
    const content = (msg as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string' &&
        (block as { text: string }).text.trim() !== ''
      ) {
        return true
      }
    }
  }
  return false
}

function hasMeaningfulTimelineEntry(entries: ReadonlyArray<ConversationEntry>): boolean {
  for (const entry of entries) {
    if (TURN_BOUNDARY_KINDS.has(entry.kind)) return true
    if (entry.kind === 'pi.assistant') {
      if (hasAssistantTextBlock(entry)) return true
      continue
    }
    if (
      entry.kind === 'pi.tool-result' ||
      entry.kind === 'pi.system' ||
      entry.kind === 'helmx.rewind'
    ) {
      continue
    }
    return true
  }
  return false
}

/**
 * Secondary catalog reads of `refreshAssets`. A failed read keeps the previously loaded slice,
 * reports a titled notice, and (when `loadErrorKey` is set) records the message under that key
 * so `modelsLoaded` stays false instead of presenting an empty catalog as loaded.
 */
const CATALOG_READS = [
  catalogRead(
    'shell.assets.modelsLoadFailed',
    (signal) => assetsApi.listModels({ signal }),
    (patch, catalog) => {
      const { models, ...modelDefaults } = catalog
      patch.models = models
      patch.modelDefaults = modelDefaults
    },
    'assets:models',
  ),
  catalogRead('shell.assets.providersLoadFailed', (signal) => coreRpc.call('providers.list', undefined, { signal }), (patch, value) => {
    patch.providers = value
  }),
  catalogRead('shell.assets.credentialsLoadFailed', (signal) => coreRpc.call('credentials.list', undefined, { signal }), (patch, value) => {
    patch.credentials = value
  }),
  catalogRead('shell.assets.skillsLoadFailed', (signal) => coreRpc.call('skills.list', undefined, { signal }), (patch, value) => {
    patch.skills = value
  }),
  catalogRead('shell.assets.actionsLoadFailed', (signal) => pluginsApi.listActions({ signal }), (patch, value) => {
    patch.actions = value
  }),
  catalogRead('shell.assets.pluginConfigCatalogLoadFailed', (signal) => coreRpc.call('plugins.config_catalog', undefined, { signal }), (patch, value) => {
    if (Array.isArray(value)) patch.pluginConfigCatalog = value
  }),
  catalogRead('shell.assets.templatesLoadFailed', (signal) => coreRpc.call('templates.list', undefined, { signal }), (patch, value) => {
    if (Array.isArray(value)) patch.templates = value
  }),
]

/** One secondary read: `run` resolves to a commit closure so the value type stays local to the entry. */
function catalogRead<T>(
  title: WebMessageKey,
  fetch: (signal: AbortSignal) => Promise<T>,
  apply: (patch: Partial<CatalogSlice>, value: T) => void,
  loadErrorKey?: string,
) {
  return {
    title,
    loadErrorKey,
    run: async (signal: AbortSignal) => {
      const value = await fetch(signal)
      return (patch: Partial<CatalogSlice>) => apply(patch, value)
    },
  }
}

export interface StoreRequestsHost {
  readonly requests: StoreRequestManager
  getLiveState(): LiveState
  getConversationSummary(id: number): ConversationSummary | undefined
  getConversationArtifactsMap(): Record<number, ArtifactMetadata[]>
  getLoadErrorsMap(): Record<string, string>
  tt(key: WebMessageKey, params?: Record<string, string | number>): string
  runInBatch<T>(fn: () => T): T
  patchCatalog(patch: Partial<CatalogSlice>): void
  updateLive(update: (state: LiveState) => LiveState): void
  setConversationArtifacts(update: StoreUpdater<Record<number, ArtifactMetadata[]>>): void
  setLoadErrors(update: StoreUpdater<Record<string, string>>): void
  reportLoad(key: string, error?: unknown): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
}

/** The request slice of the public action bundle; signatures live once in `HelmxStoreValue`. */
export type StoreRequestActions = Pick<
  HelmxStoreValue,
  | 'refreshAssets'
  | 'syncPlugins'
  | 'refreshNodes'
  | 'loadConversationDetail'
  | 'loadEarlierEntries'
  | 'backfillConversationEntry'
  | 'loadConversationArtifacts'
  | 'ensurePluginDoc'
  | 'retryPluginDoc'
  | 'getPluginSessionDoc'
  | 'invokePluginAction'
>

export function createStoreRequestActions(host: StoreRequestsHost): StoreRequestActions {
  const refreshAssets = async (): Promise<void> => {
    const { generation, controller } = host.requests.beginAssetRefresh()
    const signal = controller.signal
    const isStale = (): boolean => generation !== host.requests.assetGeneration || signal.aborted

    // Profiles gate home landing on their own (`profilesLoaded`), so they settle ahead of the rest.
    const profilesTask = coreRpc.call('profiles.list', undefined, { signal }).then(
      (list) => {
        if (isStale()) return
        host.runInBatch(() => {
          host.patchCatalog({ profiles: list, profilesLoaded: true })
          host.reportLoad('assets:profiles')
        })
      },
      (reason: unknown) => {
        if (isAbortError(reason) || isStale()) return
        const message = errorText(reason)
        host.runInBatch(() => {
          host.patchCatalog({ profilesLoaded: true })
          host.reportLoad('assets:profiles', reason)
          host.pushNotice({
            type: 'notification',
            level: 'error',
            title: host.tt('shell.assets.profilesLoadFailed'),
            body: message,
          })
        })
      },
    )

    const otherTasks = Promise.allSettled(CATALOG_READS.map((read) => read.run(signal))).then((results) => {
      if (isStale()) return
      host.runInBatch(() => {
        const patch: Partial<CatalogSlice> = {}
        const loadErrors = host.getLoadErrorsMap()
        let nextErrors: Record<string, string> | undefined
        results.forEach((result, index) => {
          const read = CATALOG_READS[index]!
          if (result.status === 'fulfilled') {
            result.value(patch)
            if (read.loadErrorKey !== undefined && Object.hasOwn(loadErrors, read.loadErrorKey)) {
              nextErrors ??= { ...loadErrors }
              delete nextErrors[read.loadErrorKey]
            }
            return
          }
          if (isAbortError(result.reason)) return
          const message = errorText(result.reason)
          if (read.loadErrorKey !== undefined && loadErrors[read.loadErrorKey] !== message) {
            nextErrors ??= { ...loadErrors }
            nextErrors[read.loadErrorKey] = message
          }
          host.pushNotice({ type: 'notification', level: 'error', title: host.tt(read.title), body: message })
        })
        host.patchCatalog(patch)
        if (nextErrors !== undefined) host.setLoadErrors(nextErrors)
      })
    })

    await Promise.all([profilesTask, otherTasks])
    if (isStale()) return
    host.requests.finishAssetRefresh(controller)
    host.patchCatalog({ assetsLoaded: true })
  }

  /**
   * HTTP 全量插件摘要校准（如 PluginCenter 安装/更新/卸载后的 GET /api/plugins）。
   */
  const syncPlugins = (next: PluginSummary[]): void => {
    if (!Array.isArray(next)) return
    const liveState = host.getLiveState()
    const reconciled = reconcilePluginsState(liveState, next)

    host.runInBatch(() => {
      if (reconciled.state !== liveState) {
        host.updateLive(() => reconciled.state)
      }

      if (reconciled.invalidatedDocPluginIds.size > 0) {
        for (const pluginId of reconciled.invalidatedDocPluginIds) {
          host.requests.invalidatePluginDocRequests(pluginId)
        }
        host.setLoadErrors((prev) => omitPluginDocLoadErrors(prev, reconciled.invalidatedDocPluginIds))
      }

      reconcilePluginClientCache(reconciled.state.plugins)
      for (const pluginId of reconciled.inactivePluginIds) {
        evictSessionDocSubscriptions(pluginId)
      }
      for (const plugin of reconciled.state.plugins) {
        if (isPluginSummaryActive(plugin)) {
          restoreSessionDocSubscriptions(plugin.id, {
            includePermanentErrors: reconciled.invalidatedDocPluginIds.has(plugin.id),
          })
        }
      }
    })
  }

  /** Resolves with the authoritative list only on a successful commit; `undefined` on failure, abort or stale finish. */
  const refreshNodes = async (): Promise<NodeInfo[] | undefined> => {
    const nodesBeforeRequest = host.getLiveState().nodes
    return host.requests.runControlled<NodeInfo[]>({
      key: 'nodes',
      exec: async ({ signal, isStale }) => {
        const sorted = sortNodes(await coreRpc.call('nodes.list', undefined, { signal }))
        if (isStale()) return undefined
        // SSE `node.changed` may have delivered a fresher list meanwhile; keep it.
        host.updateLive((state) =>
          state.nodes === nodesBeforeRequest || !state.nodesLoaded
            ? { ...state, nodes: sorted, nodesLoaded: true }
            : state,
        )
        return host.getLiveState().nodes
      },
      onError: (error) => {
        host.pushNotice({
          type: 'notification',
          level: 'error',
          title: host.tt('shell.assets.nodesLoadFailed'),
          body: errorText(error),
        })
      },
    })
  }

  const loadConversationDetail = async (
    id: number,
    force = false,
    opts?: { silent?: boolean; limit?: number; turns?: number },
  ): Promise<ConversationDetail | undefined> => {
    const key = `conversation:${id}`
    const existing = host.requests.inFlight.get(key)
    if (existing) return existing as Promise<ConversationDetail | undefined>
    const cachedDetail = host.getLiveState().conversationDetails[id]
    if (!force && cachedDetail) return cachedDetail

    const silent = opts?.silent === true
    const hasCached = cachedDetail !== undefined
    const detailQuery =
      opts?.limit !== undefined
        ? { limit: opts.limit }
        : { turns: opts?.turns ?? defaultConversationDetailTurns() }

    return host.requests.runControlled({
      key,
      onStart: () => {
        if (!silent || !hasCached) host.reportLoad(key)
      },
      onError: (error) => {
        if (!silent || host.getLiveState().conversationDetails[id] === undefined) {
          host.reportLoad(key, error)
        }
      },
      exec: async ({ signal, isStale, release }) => {
        const detail = await conversationsApi.getDetail(id, { ...detailQuery, signal })
        if (isStale()) return undefined
        release()
        host.runInBatch(() => {
          host.reportLoad(key)
          host.updateLive((state) => mergeConversationDetail(state, detail))
        })
        return detail
      },
    })
  }

  const loadEarlierEntries = async (id: number, opts?: { quiet?: boolean }): Promise<void> => {
    const detail = host.getLiveState().conversationDetails[id]
    if (!detail?.nextCursor) return
    const key = `history:${id}`
    if (host.requests.inFlight.has(key)) return
    const turns = defaultConversationDetailTurns()
    const cursor = detail.nextCursor

    await host.requests.runControlled<void>({
      key,
      onStart: () => {
        host.reportLoad(key)
      },
      onError: (error) => {
        host.reportLoad(key, error)
      },
      exec: async ({ signal, isStale, release }) => {
        const page1 = await conversationsApi.getDetail(id, { turns, cursor, signal })
        if (isStale()) return undefined
        let pages: ConversationDetail[] = [page1]
        if (!hasTurnBoundaryEntry(page1.entries) && Boolean(page1.nextCursor)) {
          let page2: ConversationDetail
          try {
            page2 = await conversationsApi.getDetail(id, {
              turns,
              cursor: page1.nextCursor,
              signal,
            })
          } catch (error) {
            if (!isAbortError(error) && !isStale()) {
              host.updateLive((state) => mergeConversationDetail(state, page1, true))
            }
            throw error
          }
          if (isStale()) return undefined
          pages = [page1, page2]
        }
        release()
        host.updateLive((state) =>
          pages.reduce((acc, page) => mergeConversationDetail(acc, page, true), state),
        )
        const latestPage = pages[pages.length - 1]!
        const loadedEntries = pages.flatMap((page) => page.entries)
        if (
          opts?.quiet !== true &&
          Boolean(latestPage.nextCursor) &&
          !hasMeaningfulTimelineEntry(loadedEntries)
        ) {
          host.pushNotice({
            type: 'notification',
            level: 'info',
            target: { kind: 'conversation', conversationId: id },
            title: host.tt('shell.history.earlierStepsLoadedTitle'),
            body: host.tt('shell.history.earlierStepsLoadedBody'),
          })
        }
        return undefined
      },
    })
  }

  const backfillConversationEntry = (conversationId: number, entry: ConversationEntry): void => {
    host.updateLive((state) => applyConversationEntry(state, conversationId, entry))
  }

  const loadConversationArtifacts = async (
    id: number,
    opts?: { silent?: boolean },
  ): Promise<ArtifactMetadata[] | undefined> => {
    const key = `artifacts:${id}`
    const existing = host.requests.inFlight.get(key)
    if (existing) {
      const latest = host.getConversationSummary(id) ?? host.getLiveState().conversationDetails[id]
      const inFlight = host.requests.artifactsInFlight.get(id)
      const latestActive = latest !== undefined && isConversationStatusActive(latest.status)
      if (
        latest !== undefined &&
        !latestActive &&
        (inFlight === undefined ||
          inFlight.active ||
          inFlight.watermark === undefined ||
          inFlight.watermark.stateChangeSeq !== latest.stateChangeSeq ||
          inFlight.watermark.lastEntryId !== latest.lastEntryId)
      ) {
        host.requests.dirtyArtifacts.add(id)
      }
      return existing as Promise<ArtifactMetadata[] | undefined>
    }

    const silent = opts?.silent === true
    const hasCached = host.getConversationArtifactsMap()[id] !== undefined
    const sampledSummary = host.getConversationSummary(id)
    const sampledActive = sampledSummary !== undefined && isConversationStatusActive(sampledSummary.status)
    const sampledWatermark =
      sampledSummary !== undefined && !sampledActive
        ? { stateChangeSeq: sampledSummary.stateChangeSeq, lastEntryId: sampledSummary.lastEntryId }
        : undefined
    const sessionEpoch = host.requests.sessionEpoch
    const reqEpochBefore = host.requests.requestEpochs.get(key) ?? 0
    host.requests.artifactsInFlight.set(id, { active: sampledActive, watermark: sampledWatermark })
    host.requests.dirtyArtifacts.delete(id)

    const result = await host.requests.runControlled({
      key,
      onStart: () => {
        if (!silent || !hasCached) host.reportLoad(key)
      },
      onError: (error) => {
        if (!silent || host.getConversationArtifactsMap()[id] === undefined) {
          host.reportLoad(key, error)
          host.pushNotice({
            type: 'notification',
            level: 'error',
            title: host.tt('shell.assets.artifactsLoadFailed'),
            body: errorText(error),
            target: { kind: 'conversation', conversationId: id },
          })
        }
      },
      exec: async ({ signal, isStale }) => {
        const list = await coreRpc.call('conversations.artifacts_list', { conversationId: id }, { signal })
        if (isStale()) return undefined
        const reconciled = reconcileArtifactList(host.getConversationArtifactsMap()[id], list)
        host.runInBatch(() => {
          host.reportLoad(key)
          host.setConversationArtifacts((prev) =>
            prev[id] === reconciled ? prev : { ...prev, [id]: reconciled },
          )
        })
        const latestSummary = host.getConversationSummary(id) ?? host.getLiveState().conversationDetails[id]
        const latestActive = latestSummary !== undefined && isConversationStatusActive(latestSummary.status)
        if (!sampledActive && !latestActive && !host.requests.dirtyArtifacts.has(id)) {
          const resolvedWatermark =
            sampledWatermark ??
            (latestSummary !== undefined
              ? { stateChangeSeq: latestSummary.stateChangeSeq, lastEntryId: latestSummary.lastEntryId }
              : undefined)
          if (resolvedWatermark !== undefined) host.requests.artifactsWatermarks.set(id, resolvedWatermark)
          else host.requests.artifactsWatermarks.delete(id)
        } else {
          host.requests.artifactsWatermarks.delete(id)
        }
        return reconciled
      },
    })

    if (sessionEpoch === host.requests.sessionEpoch && (host.requests.requestEpochs.get(key) ?? 0) === reqEpochBefore + 1) {
      host.requests.artifactsInFlight.delete(id)
      if (host.requests.dirtyArtifacts.delete(id)) {
        return await loadConversationArtifacts(id, { silent: true })
      }
    }
    return result
  }

  const ensurePluginDoc = async (
    pluginId: string,
    name: string,
    options?: { force?: boolean },
  ): Promise<unknown> => {
    const docKey = `${pluginId}/${name}`
    const key = `doc:${docKey}`
    const force = options?.force === true
    if (!force && Object.hasOwn(host.getLiveState().pluginDocs, docKey)) {
      return host.getLiveState().pluginDocs[docKey]
    }
    if (force) {
      host.requests.clearDocFailure(key)
      host.reportLoad(key)
    } else if (host.requests.isDocFailureSuppressed(key)) {
      return undefined
    }
    const pluginVersion = host.requests.pluginEpoch.get(pluginId)
    return host.requests.runControlled<unknown>({
      key,
      exec: async ({ signal, isStale }) => {
        const doc = await coreRpc.call('plugins.doc', { pluginId, name }, { signal })
        const pluginCurrent = !isStale() && pluginVersion === host.requests.pluginEpoch.get(pluginId)
        if (pluginCurrent && host.getLiveState().plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p))) {
          host.requests.clearDocFailure(key)
          host.runInBatch(() => {
            if (force || !Object.hasOwn(host.getLiveState().pluginDocs, docKey)) {
              host.updateLive((state) =>
                (!force && Object.hasOwn(state.pluginDocs, docKey)) ||
                !state.plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p))
                  ? state
                  : { ...state, pluginDocs: { ...state.pluginDocs, [docKey]: doc.value } },
              )
            }
            host.reportLoad(key)
          })
        }
        return doc.value
      },
      onError: (error) => {
        if (pluginVersion !== host.requests.pluginEpoch.get(pluginId)) return
        host.requests.markDocFailed(key)
        host.reportLoad(key, error)
        host.pushNotice({
          type: 'notification',
          level: 'error',
          title: host.tt('shell.assets.pluginStateLoadFailed'),
          body: host.tt('shell.assets.pluginStateLoadFailedBody', {
            pluginId,
            name,
            error: errorText(error),
          }),
        })
      },
    })
  }

  const retryPluginDoc = (pluginId: string, name: string): Promise<unknown> =>
    ensurePluginDoc(pluginId, name, { force: true })

  const getPluginSessionDoc = async (pluginId: string, docName: string, conversationId: number): Promise<unknown> => {
    const doc = await coreRpc.call('plugins.doc', { pluginId, name: docName, conversationId })
    return doc.value
  }

  const invokePluginAction = async (pluginId: string, actionId: string, input: unknown, conversationId?: number) =>
    pluginsApi.invokeAction(pluginId, actionId, input, conversationId)

  return {
    refreshAssets,
    syncPlugins,
    refreshNodes,
    loadConversationDetail,
    loadEarlierEntries,
    backfillConversationEntry,
    loadConversationArtifacts,
    ensurePluginDoc,
    retryPluginDoc,
    getPluginSessionDoc,
    invokePluginAction,
  }
}
