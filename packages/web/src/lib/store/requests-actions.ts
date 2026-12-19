/**
 * Async asset, plugin-sync, conversation detail/artifact, and plugin-doc
 * request actions for HelmxExternalStore.
 */
import { CoreRpcError, type PublicArtifactMetadata, type ConversationDetail, type ConversationEntry, type NodeInfo, type PluginSummary } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import { assetsApi, conversationsApi, coreRpc, pluginsApi } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import {
  applyConversationEntry,
  isPluginSummaryActive,
  isTurnBoundaryKind,
  mergeConversationDetail,
  omitPluginDocLoadErrors,
  reconcilePluginsState,
  sortNodes,
} from '../live-state.js'
import { reconcilePluginClientCache } from '../plugin-client.js'
import { isConversationTailTrimmed } from '../../conversation/entry-window-model.js'
import { isAbortError } from '../request-manager.js'
import { evictSessionDocSubscriptions, restoreSessionDocSubscriptions } from '../session-docs.js'
import { isConversationStatusActive } from '../sync-watermarks.js'
import { defaultConversationDetailTurns, type HelmxStoreValue } from '../types.js'
import type { CatalogSlice } from './types.js'
import { reconcileArtifactList } from './zustand-state.js'

const NON_MEANINGFUL_KINDS: ReadonlySet<string> = new Set(['pi.tool-result', 'pi.system', 'helmx.rewind'])

const hasTurnBoundaryEntry = (entries: ReadonlyArray<ConversationEntry>): boolean => entries.some((e) => isTurnBoundaryKind(e.kind))

function hasAssistantTextBlock(entry: ConversationEntry): boolean {
  if (!Array.isArray(entry.model)) return false
  return entry.model.some((msg) => {
    const content = msg && typeof msg === 'object' ? (msg as { content?: unknown }).content : undefined
    return Array.isArray(content) && content.some((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' && (b as { text: string }).text.trim() !== '')
  })
}

const hasMeaningfulTimelineEntry = (entries: ReadonlyArray<ConversationEntry>): boolean =>
  entries.some((e) => isTurnBoundaryKind(e.kind) || (e.kind === 'pi.assistant' ? hasAssistantTextBlock(e) : !NON_MEANINGFUL_KINDS.has(e.kind)))

function catalogRead<T>(
  title: WebMessageKey,
  fetch: (signal: AbortSignal) => Promise<T>,
  apply: (patch: Partial<CatalogSlice>, value: T) => void,
  loadErrorKey?: string,
) {
  return { title, loadErrorKey, run: async (signal: AbortSignal) => { const v = await fetch(signal); return (p: Partial<CatalogSlice>) => apply(p, v) } }
}

const CATALOG_READS = [
  catalogRead('shell.assets.modelsLoadFailed', (signal) => assetsApi.listModels({ signal }), (p, { models, ...defaults }) => { p.models = models; p.modelDefaults = defaults }, 'assets:models'),
  catalogRead('shell.assets.providersLoadFailed', (signal) => coreRpc.call('providers.list', undefined, { signal }), (p, v) => { p.providers = v }),
  catalogRead('shell.assets.credentialsLoadFailed', (signal) => coreRpc.call('credentials.list', undefined, { signal }), (p, v) => { p.credentials = v }),
  catalogRead('shell.assets.skillsLoadFailed', (signal) => coreRpc.call('skills.list', undefined, { signal }), (p, v) => { p.skills = v }),
  catalogRead('shell.assets.actionsLoadFailed', (signal) => pluginsApi.listActions({ signal }), (p, v) => { p.actions = v }),
  catalogRead('shell.assets.pluginConfigCatalogLoadFailed', (signal) => coreRpc.call('plugins.config_catalog', undefined, { signal }), (p, v) => { if (Array.isArray(v)) p.pluginConfigCatalog = v }),
  catalogRead('shell.assets.templatesLoadFailed', (signal) => coreRpc.call('templates.list', undefined, { signal }), (p, v) => { if (Array.isArray(v)) p.templates = v }),
]

export type StoreRequestActions = Pick<
  HelmxStoreValue,
  | 'refreshAssets' | 'syncPlugins' | 'refreshNodes'
  | 'loadConversationDetail' | 'loadConversationAroundEntry' | 'loadEarlierEntries' | 'loadNewerEntries' | 'backfillConversationEntry' | 'loadConversationArtifacts'
  | 'ensurePluginDoc' | 'retryPluginDoc' | 'getPluginSessionDoc' | 'invokePluginAction'
>

export function createStoreRequestActions(store: HelmxExternalStore): StoreRequestActions {
  const { requests } = store

  const refreshAssets = async (): Promise<void> => {
    const { generation, controller } = requests.beginAssetRefresh()
    const { signal } = controller
    const isStale = (): boolean => generation !== requests.assetGeneration || signal.aborted

    const profilesTask = coreRpc.call('profiles.list', undefined, { signal }).then(
      (list) => {
        if (isStale()) return
        store.runInBatch(() => { store.patchCatalog({ profiles: list, profilesLoaded: true }); store.reportLoad('assets:profiles') })
      },
      (reason: unknown) => {
        if (isAbortError(reason) || isStale()) return
        store.runInBatch(() => {
          store.patchCatalog({ profilesLoaded: true })
          store.reportLoad('assets:profiles', reason)
          store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal('shell.assets.profilesLoadFailed'), body: errorText(reason) })
        })
      },
    )

    const otherTasks = Promise.allSettled(CATALOG_READS.map((r) => r.run(signal))).then((results) => {
      if (isStale()) return
      store.runInBatch(() => {
        const patch: Partial<CatalogSlice> = {}
        const loadErrors = store.getLoadErrorsMap()
        let nextErrors: Record<string, string> | undefined
        results.forEach((result, i) => {
          const read = CATALOG_READS[i]!
          if (result.status === 'fulfilled') {
            result.value(patch)
            if (read.loadErrorKey && Object.hasOwn(loadErrors, read.loadErrorKey)) {
              nextErrors ??= { ...loadErrors }
              delete nextErrors[read.loadErrorKey]
            }
            return
          }
          if (isAbortError(result.reason)) return
          const body = errorText(result.reason)
          if (read.loadErrorKey && loadErrors[read.loadErrorKey] !== body) {
            nextErrors ??= { ...loadErrors }
            nextErrors[read.loadErrorKey] = body
          }
          store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal(read.title), body })
        })
        store.patchCatalog(patch)
        if (nextErrors) store.setLoadErrors(nextErrors)
      })
    })

    await Promise.all([profilesTask, otherTasks])
    if (isStale()) return
    requests.finishAssetRefresh(controller)
    store.patchCatalog({ assetsLoaded: true })
  }

  const syncPlugins = (next: PluginSummary[]): void => {
    if (!Array.isArray(next)) return
    const liveState = store.getLiveState()
    const reconciled = reconcilePluginsState(liveState, next)
    store.runInBatch(() => {
      if (reconciled.state !== liveState) store.updateLive(() => reconciled.state)
      if (reconciled.invalidatedDocPluginIds.size > 0) {
        for (const id of reconciled.invalidatedDocPluginIds) requests.invalidatePluginDocRequests(id)
        store.setLoadErrors((prev) => omitPluginDocLoadErrors(prev, reconciled.invalidatedDocPluginIds))
      }
      reconcilePluginClientCache(reconciled.state.plugins)
      for (const id of reconciled.inactivePluginIds) evictSessionDocSubscriptions(id)
      for (const plugin of reconciled.state.plugins) {
        if (isPluginSummaryActive(plugin)) restoreSessionDocSubscriptions(plugin.id, { includePermanentErrors: reconciled.invalidatedDocPluginIds.has(plugin.id) })
      }
    })
  }

  const refreshNodes = async (): Promise<NodeInfo[] | undefined> => {
    const before = store.getLiveState().nodes
    return requests.runControlled<NodeInfo[]>({
      key: 'nodes',
      exec: async ({ signal, isStale }) => {
        const sorted = sortNodes(await coreRpc.call('nodes.list', undefined, { signal }))
        if (isStale()) return undefined
        store.updateLive((s) => (s.nodes === before || !s.nodesLoaded ? { ...s, nodes: sorted, nodesLoaded: true } : s))
        return store.getLiveState().nodes
      },
      onError: (err) => store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal('shell.assets.nodesLoadFailed'), body: errorText(err) }),
    })
  }

  const loadConversationDetail = async (
    id: number,
    force = false,
    opts?: { silent?: boolean; limit?: number; turns?: number; latest?: boolean },
  ): Promise<ConversationDetail | undefined> => {
    const key = `conversation:${id}`
    const existing = requests.inFlight.get(key)
    const cached = store.getLiveState().conversationDetails[id]
    if (existing) {
      if (!isConversationTailTrimmed(cached) || opts?.latest !== true) return existing as Promise<ConversationDetail | undefined>
      requests.abortRequestKey(key)
    }
    if (cached && (!force || (isConversationTailTrimmed(cached) && opts?.latest !== true))) return cached
    const silent = opts?.silent === true
    const query = opts?.limit !== undefined ? { limit: opts.limit } : { turns: opts?.turns ?? defaultConversationDetailTurns() }
    return requests.runControlled({
      key,
      onStart: () => { if (!silent || !cached) store.reportLoad(key) },
      onError: (err) => { if (!silent || store.getLiveState().conversationDetails[id] === undefined) store.reportLoad(key, err) },
      exec: async ({ signal, isStale, release }) => {
        const detail = await conversationsApi.getDetail(id, { ...query, signal })
        if (isStale()) return undefined
        release()
        store.runInBatch(() => {
          store.reportLoad(key)
          store.updateLive((s) => opts?.latest !== true && isConversationTailTrimmed(s.conversationDetails[id])
            ? s : mergeConversationDetail(s, detail, { replaceWindow: opts?.latest === true }))
        })
        return detail
      },
    })
  }

  const loadConversationAroundEntry: HelmxStoreValue['loadConversationAroundEntry'] = async (id, entryId, opts) => {
    const current = () => !opts?.signal?.aborted && opts?.isCurrent?.() !== false
      && (store.getConversationSummary(id) !== undefined || store.getConversationDetail(id) !== undefined)
    for (let attempt = 0; attempt < 2 && current(); attempt += 1) {
      const epoch = requests.sessionEpoch
      try {
        const page = await conversationsApi.getDetail(id, { turns: defaultConversationDetailTurns(), aroundEntryId: entryId, signal: opts?.signal })
        if (!current()) break
        // The initial SSE snapshot can replace the catalog while history is loading.
        if (epoch !== requests.sessionEpoch) continue
        if (opts?.savedAtEntryId !== undefined && (page.latestResetEntryId ?? 0) > opts.savedAtEntryId) return 'missing'
        if (!page.entries.some((entry) => entry.id === entryId)) return 'missing'
        store.updateLive((s) => mergeConversationDetail(s, page, { replaceWindow: true }))
        return 'ready'
      } catch (error) {
        if (!current()) break
        if (epoch !== requests.sessionEpoch) continue
        if (error instanceof CoreRpcError && error.status === 404) return 'missing'
        break
      }
    }
    return 'unavailable'
  }

  const loadNewerEntries = async (id: number): Promise<void> => {
    const detail = store.getLiveState().conversationDetails[id]
    const tail = detail?.entries.at(-1)?.id
    if (!detail || !tail || !isConversationTailTrimmed(detail)) return
    const cursor = detail.newerCursor
    await requests.runControlled<void>({
      key: `history:${id}`,
      onStart: () => store.reportLoad(`history:${id}`),
      onError: (error) => store.reportLoad(`history:${id}`, error),
      exec: async ({ signal, isStale }) => {
        const page = await conversationsApi.getDetail(id, { turns: defaultConversationDetailTurns(), ...(cursor ? { cursor } : { aroundEntryId: tail }), signal })
        if (isStale() || store.getLiveState().conversationDetails[id]?.entries.at(-1)?.id !== tail) return
        store.updateLive((s) => mergeConversationDetail(s, page, { newerPage: true }))
      },
    })
  }

  const loadEarlierEntries = async (id: number, opts?: { quiet?: boolean }): Promise<void> => {
    const detail = store.getLiveState().conversationDetails[id]
    if (!detail?.nextCursor || requests.inFlight.has(`history:${id}`)) return
    const key = `history:${id}`
    const turns = defaultConversationDetailTurns()
    const cursor = detail.nextCursor
    await requests.runControlled<void>({
      key,
      onStart: () => store.reportLoad(key),
      onError: (err) => store.reportLoad(key, err),
      exec: async ({ signal, isStale, release }) => {
        const page1 = await conversationsApi.getDetail(id, { turns, cursor, signal })
        if (isStale() || store.getConversationDetail(id)?.nextCursor !== cursor) return undefined
        let pages: ConversationDetail[] = [page1]
        if (!hasTurnBoundaryEntry(page1.entries) && Boolean(page1.nextCursor)) {
          try {
            const page2 = await conversationsApi.getDetail(id, { turns, cursor: page1.nextCursor, signal })
            if (isStale()) return undefined
            pages = [page1, page2]
          } catch (error) {
            if (!isAbortError(error) && !isStale() && store.getConversationDetail(id)?.nextCursor === cursor) store.updateLive((s) => mergeConversationDetail(s, page1, { olderPage: true, cursor }))
            throw error
          }
        }
        if (store.getConversationDetail(id)?.nextCursor !== cursor) return undefined
        release()
        // Each page is merged with the cursor it was fetched with so head trims keep `nextCursor` exact.
        store.updateLive((s) => pages.reduce((acc, p, i) => mergeConversationDetail(acc, p, { olderPage: true, cursor: i === 0 ? cursor : pages[i - 1]!.nextCursor }), s))
        if (opts?.quiet !== true && Boolean(pages[pages.length - 1]!.nextCursor) && !hasMeaningfulTimelineEntry(pages.flatMap((p) => p.entries))) {
          store.pushNotice({
            type: 'notification', level: 'info', target: { kind: 'conversation', conversationId: id },
            title: store.ttInternal('shell.history.earlierStepsLoadedTitle'), body: store.ttInternal('shell.history.earlierStepsLoadedBody'),
          })
        }
        return undefined
      },
    })
  }

  const loadConversationArtifacts = async (id: number, opts?: { silent?: boolean }): Promise<PublicArtifactMetadata[] | undefined> => {
    const key = `artifacts:${id}`
    const existing = requests.inFlight.get(key)
    if (existing) {
      const latest = store.getConversationSummary(id) ?? store.getLiveState().conversationDetails[id]
      const inFlight = requests.artifactsInFlight.get(id)
      if (latest && !isConversationStatusActive(latest.status) && (!inFlight || inFlight.active || !inFlight.watermark || inFlight.watermark.stateChangeSeq !== latest.stateChangeSeq || inFlight.watermark.lastEntryId !== latest.lastEntryId)) {
        requests.dirtyArtifacts.add(id)
      }
      return existing as Promise<PublicArtifactMetadata[] | undefined>
    }
    const silent = opts?.silent === true
    const hasCached = store.getConversationArtifactsMap()[id] !== undefined
    const sampled = store.getConversationSummary(id)
    const sampledActive = sampled !== undefined && isConversationStatusActive(sampled.status)
    const sampledWm = sampled && !sampledActive ? { stateChangeSeq: sampled.stateChangeSeq, lastEntryId: sampled.lastEntryId } : undefined
    const sessionEpoch = requests.sessionEpoch
    const reqEpochBefore = requests.requestEpochs.get(key) ?? 0
    requests.artifactsInFlight.set(id, { active: sampledActive, watermark: sampledWm })
    requests.dirtyArtifacts.delete(id)

    const result = await requests.runControlled({
      key,
      onStart: () => { if (!silent || !hasCached) store.reportLoad(key) },
      onError: (err) => {
        if (!silent || store.getConversationArtifactsMap()[id] === undefined) {
          store.reportLoad(key, err)
          store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal('shell.assets.artifactsLoadFailed'), body: errorText(err), target: { kind: 'conversation', conversationId: id } })
        }
      },
      exec: async ({ signal, isStale }) => {
        const list = await coreRpc.call('conversations.artifacts_list', { conversationId: id }, { signal })
        if (isStale()) return undefined
        const reconciled = reconcileArtifactList(store.getConversationArtifactsMap()[id], list)
        store.runInBatch(() => {
          store.reportLoad(key)
          store.setConversationArtifacts((prev) => (prev[id] === reconciled ? prev : { ...prev, [id]: reconciled }))
        })
        const latest = store.getConversationSummary(id) ?? store.getLiveState().conversationDetails[id]
        const latestActive = latest !== undefined && isConversationStatusActive(latest.status)
        const wm = !sampledActive && !latestActive && !requests.dirtyArtifacts.has(id)
          ? (sampledWm ?? (latest ? { stateChangeSeq: latest.stateChangeSeq, lastEntryId: latest.lastEntryId } : undefined))
          : undefined
        if (wm) requests.artifactsWatermarks.set(id, wm)
        else requests.artifactsWatermarks.delete(id)
        return reconciled
      },
    })

    if (sessionEpoch === requests.sessionEpoch && (requests.requestEpochs.get(key) ?? 0) === reqEpochBefore + 1) {
      requests.artifactsInFlight.delete(id)
      if (requests.dirtyArtifacts.delete(id)) return loadConversationArtifacts(id, { silent: true })
    }
    return result
  }

  const ensurePluginDoc = async (pluginId: string, name: string, options?: { force?: boolean }): Promise<unknown> => {
    const docKey = `${pluginId}/${name}`
    const key = `doc:${docKey}`
    const force = options?.force === true
    if (!force && Object.hasOwn(store.getLiveState().pluginDocs, docKey)) return store.getLiveState().pluginDocs[docKey]
    if (force) { requests.clearDocFailure(key); store.reportLoad(key) }
    else if (requests.isDocFailureSuppressed(key)) return undefined
    const pluginVersion = requests.pluginEpoch.get(pluginId)
    return requests.runControlled<unknown>({
      key,
      exec: async ({ signal, isStale }) => {
        const doc = await coreRpc.call('plugins.doc', { pluginId, name }, { signal })
        const pluginCurrent = !isStale() && pluginVersion === requests.pluginEpoch.get(pluginId)
        if (pluginCurrent && store.getLiveState().plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p))) {
          requests.clearDocFailure(key)
          store.runInBatch(() => {
            if (force || !Object.hasOwn(store.getLiveState().pluginDocs, docKey)) {
              store.updateLive((s) =>
                (!force && Object.hasOwn(s.pluginDocs, docKey)) || !s.plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p))
                  ? s
                  : { ...s, pluginDocs: { ...s.pluginDocs, [docKey]: doc.value } },
              )
            }
            store.reportLoad(key)
          })
        }
        return doc.value
      },
      onError: (err) => {
        if (pluginVersion !== requests.pluginEpoch.get(pluginId)) return
        requests.markDocFailed(key)
        store.reportLoad(key, err)
        store.pushNotice({
          type: 'notification', level: 'error', title: store.ttInternal('shell.assets.pluginStateLoadFailed'),
          body: store.ttInternal('shell.assets.pluginStateLoadFailedBody', { pluginId, name, error: errorText(err) }),
        })
      },
    })
  }

  return {
    refreshAssets,
    syncPlugins,
    refreshNodes,
    loadConversationDetail,
    loadConversationAroundEntry,
    loadEarlierEntries,
    loadNewerEntries,
    backfillConversationEntry: (conversationId, entry) => store.updateLive((s) => applyConversationEntry(s, conversationId, entry)),
    loadConversationArtifacts,
    ensurePluginDoc,
    retryPluginDoc: (pluginId, name) => ensurePluginDoc(pluginId, name, { force: true }),
    getPluginSessionDoc: async (pluginId, docName, conversationId) => (await coreRpc.call('plugins.doc', { pluginId, name: docName, conversationId })).value,
    invokePluginAction: (pluginId, actionId, input, conversationId, opts) => pluginsApi.invokeAction(pluginId, actionId, input, conversationId, opts),
  }
}
