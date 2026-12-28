/**
 * Async asset, plugin-sync, conversation detail/artifact, and plugin-doc
 * request actions for HelmxExternalStore.
 */
import { CoreRpcError, type ConversationGroupMembershipRequest, type ConversationTreeQuery, type PublicArtifactMetadata, type ConversationDetail, type ConversationEntry, type NodeInfo, type PluginSummary } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import { assetsApi, conversationsApi, coreRpc, pluginsApi } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import {
  applyConversationEntry,
  clearPendingEntries,
  isPluginSummaryActive,
  mergeConversationDetail,
  omitPluginDocLoadErrors,
  reconcilePluginsState,
  sortNodes,
} from '../live-state.js'
import { reconcilePluginClientCache } from '../plugin-client.js'
import { hasDialogueEntry, isConversationTailTrimmed, readEntryWindow } from '../../conversation/entry-window-model.js'
import { isAbortError } from '../request-manager.js'
import { reconcileSessionDocs } from '../session-docs.js'
import { artifactWatermark, isConversationStatusActive } from '../sync-watermarks.js'
import { defaultConversationDetailTurns } from '../types.js'
import { createConversationSummaryCache } from './conversation-summary-cache.js'
import type { CatalogSlice } from './types.js'
import { reconcileArtifactList } from './zustand-state.js'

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

export type StoreRequestActions = ReturnType<typeof createStoreRequestActions>

export function createStoreRequestActions(store: HelmxExternalStore) {
  const { requests } = store
  const conversationSummaries = createConversationSummaryCache(store)

  const refreshAssets = async (): Promise<void> => {
    const controller = requests.beginAssetRefresh()
    if (!controller || controller.signal.aborted) return
    const { signal } = controller

    const profilesTask = coreRpc.call('profiles.list', undefined, { signal }).then(
      (list) => {
        if (signal.aborted) return
        store.runInBatch(() => { store.patchCatalog({ profiles: list, profilesLoaded: true }); store.reportLoad('assets:profiles') })
      },
      (reason: unknown) => {
        if (isAbortError(reason) || signal.aborted) return
        store.runInBatch(() => {
          store.patchCatalog({ profilesLoaded: true })
          store.reportLoad('assets:profiles', reason)
          store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal('shell.assets.profilesLoadFailed'), body: errorText(reason) })
        })
      },
    )

    const otherTasks = Promise.allSettled(CATALOG_READS.map((r) => r.run(signal))).then((results) => {
      if (signal.aborted) return
      store.runInBatch(() => {
        const patch: Partial<CatalogSlice> = {}
        results.forEach((result, i) => {
          const { title, loadErrorKey } = CATALOG_READS[i]!
          if (result.status === 'fulfilled') {
            result.value(patch)
            if (loadErrorKey) store.reportLoad(loadErrorKey)
          } else if (!isAbortError(result.reason)) {
            const body = errorText(result.reason)
            if (loadErrorKey) store.reportLoad(loadErrorKey, body)
            store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal(title), body })
          }
        })
        store.patchCatalog(patch)
      })
    })

    await Promise.all([profilesTask, otherTasks])
    if (signal.aborted) return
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
      reconcileSessionDocs(reconciled)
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
    opts?: { silent?: boolean; turns?: number; latest?: boolean },
  ): Promise<ConversationDetail | undefined> => {
    const key = `conversation:${id}`
    if (opts?.latest) requests.abortRequestKey(`history:${id}`)
    const existing = requests.inFlight(key)
    const cached = store.getLiveState().conversationDetails[id]
    if (existing) {
      if (!isConversationTailTrimmed(cached) || opts?.latest !== true) return existing as Promise<ConversationDetail | undefined>
      requests.abortRequestKey(key)
    }
    const rebase = readEntryWindow(cached).overflow
    if (cached && (!force || (isConversationTailTrimmed(cached) && !rebase && opts?.latest !== true))) return cached
    const silent = opts?.silent === true
    const query = { turns: opts?.turns ?? defaultConversationDetailTurns() }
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
          store.updateLive(s => {
            const window = readEntryWindow(s.conversationDetails[id])
            if (opts?.latest !== true && window.newerTrimmed && (!window.overflow || store.isReadingTimeline(id))) return clearPendingEntries(s, id)
            return mergeConversationDetail(s, detail, {
              replaceWindow: opts?.latest === true || window.overflow,
              requestTailId: cached?.entries.at(-1)?.id,
              reading: opts?.latest !== true && store.isReadingTimeline(id),
            })
          })
        })
        return detail
      },
    })
  }

  const loadConversationAroundEntry = async (
    id: number, entryId: number, opts?: { signal?: AbortSignal; savedAtEntryId?: number; isCurrent?: () => boolean },
  ): Promise<'ready' | 'missing' | 'unavailable'> => {
    const current = () => !opts?.signal?.aborted && opts?.isCurrent?.() !== false
      && (store.getConversationSummary(id) !== undefined || store.getConversationDetail(id) !== undefined)
    const key = `history:${id}`
    for (let attempt = 0; attempt < 2 && current(); attempt++) {
      const epoch = requests.sessionEpoch
      requests.abortRequestKey(key)
      let missing = false
      const result = await requests.runControlled<'ready' | 'missing'>({
        key,
        onError: error => { missing = error instanceof CoreRpcError && error.status === 404 },
        exec: async ({ signal, isStale }) => {
          const requestTailId = store.getConversationDetail(id)?.entries.at(-1)?.id
          const page = await conversationsApi.getDetail(id, {
            turns: defaultConversationDetailTurns(), aroundEntryId: entryId, signal: opts?.signal ?? signal,
          })
          if (isStale() || !current()) return
          if ((opts?.savedAtEntryId !== undefined && (page.latestResetEntryId ?? 0) > opts.savedAtEntryId) ||
              !hasDialogueEntry(page.entries, entryId)) return 'missing'
          requests.abortRequestKey(`conversation:${id}`)
          store.updateLive(s => mergeConversationDetail(s, page, { replaceWindow: true, requestTailId }))
          return 'ready'
        },
        onSettled: () => store.updateLive(s => clearPendingEntries(s, id)),
      })
      // The initial SSE snapshot can replace the catalog while history is loading.
      if (epoch === requests.sessionEpoch) return result ?? (missing ? 'missing' : 'unavailable')
    }
    return 'unavailable'
  }

  const pageEntries = async (id: number, older: boolean): Promise<void> => {
    const detail = store.getConversationDetail(id)
    if (!detail || (older ? !detail.nextCursor : !isConversationTailTrimmed(detail))) return
    const cursor = older ? detail.nextCursor : detail.newerCursor
    const tail = detail.entries.at(-1)?.id
    const key = `history:${id}`
    await requests.runControlled<void>({
      key,
      onStart: () => store.reportLoad(key),
      onError: (error) => store.reportLoad(key, error),
      exec: async ({ signal, isStale }) => {
        const edge = cursor ? { cursor } : { aroundEntryId: tail }
        const page = await conversationsApi.getDetail(id, { turns: defaultConversationDetailTurns(), ...edge, signal })
        const current = store.getConversationDetail(id)
        if (isStale() || !current || (older ? current.nextCursor !== cursor : current.entries.at(-1)?.id !== tail)) return
        store.updateLive(s => mergeConversationDetail(s, page, older ? { olderPage: true, cursor } : { newerPage: true }))
      },
    })
  }

  const loadEarlierEntries = (id: number) => pageEntries(id, true)
  const loadNewerEntries = (id: number) => pageEntries(id, false)

  const loadConversationArtifacts = async (id: number, opts?: { silent?: boolean }): Promise<PublicArtifactMetadata[] | undefined> => {
    const key = `artifacts:${id}`
    const silent = opts?.silent === true
    const hasCached = store.getConversationArtifactsMap()[id] !== undefined
    const sampled = store.getConversationSummary(id)
    const sampledActive = sampled !== undefined && isConversationStatusActive(sampled.status)
    const watermark = !sampledActive && sampled ? artifactWatermark(sampled) : undefined
    const latestSummary = () => store.getConversationSummary(id) ?? store.getConversationDetail(id)
    let dirty = false
    let refresh: Promise<PublicArtifactMetadata[] | undefined> | undefined
    const result = await requests.runControlled({
      key,
      onJoin: () => {
        const latest = latestSummary()
        if (latest && !isConversationStatusActive(latest.status) &&
            (watermark?.stateChangeSeq !== latest.stateChangeSeq || watermark?.lastEntryId !== latest.lastEntryId)) dirty = true
      },
      onSettled: () => { if (dirty) refresh = loadConversationArtifacts(id, { silent: true }) },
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
        if (isStale()) return undefined
        const latest = latestSummary()
        const wm = !sampledActive && !dirty && (!latest || !isConversationStatusActive(latest.status))
          ? watermark ?? (latest && artifactWatermark(latest)) : undefined
        if (wm) requests.artifactsWatermarks.set(id, wm)
        else requests.artifactsWatermarks.delete(id)
        return reconciled
      },
    })
    return refresh ?? result
  }

  const ensurePluginDoc = async (pluginId: string, name: string, options?: { force?: boolean }): Promise<unknown> => {
    const docKey = `${pluginId}/${name}`
    const key = `doc:${docKey}`
    const force = options?.force === true
    if (!force && store.hasPluginDoc(docKey)) return store.getPluginDoc(docKey)
    if (force) { requests.clearDocFailure(key); store.reportLoad(key) }
    else if (requests.isDocFailureSuppressed(key)) return undefined
    return requests.runControlled<unknown>({
      key,
      exec: async ({ signal, isStale }) => {
        const doc = await coreRpc.call('plugins.doc', { pluginId, name }, { signal })
        if (!isStale() && store.getLiveState().plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p))) {
          requests.clearDocFailure(key)
          store.runInBatch(() => {
            if (force || !store.hasPluginDoc(docKey)) {
              store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, [docKey]: doc.value } }))
            }
            store.reportLoad(key)
          })
        }
        return doc.value
      },
      onError: (err) => {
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
    conversationSummaries,
    refreshAssets,
    syncPlugins,
    refreshNodes,
    loadConversationDetail,
    loadConversationAroundEntry,
    loadEarlierEntries,
    loadNewerEntries,
    backfillConversationEntry: (conversationId: number, entry: ConversationEntry) => store.updateLive((s) => applyConversationEntry(s, conversationId, entry)),
    loadConversationArtifacts,
    ensurePluginDoc,
    retryPluginDoc: (pluginId: string, name: string) => ensurePluginDoc(pluginId, name, { force: true }),
    readGroupMemberships: (input: ConversationGroupMembershipRequest, signal?: AbortSignal) => coreRpc.call('plugins.group_memberships', input, { signal }),
    queryConversationTrees: (input: ConversationTreeQuery, signal?: AbortSignal) => coreRpc.call('conversations.query', input, { signal }),
    getPluginSessionDoc: async (pluginId: string, docName: string, conversationId: number) => (await coreRpc.call('plugins.doc', { pluginId, name: docName, conversationId })).value,
    invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query'; files?: readonly File[]; signal?: AbortSignal }) => pluginsApi.invokeAction(pluginId, actionId, input, conversationId, opts),
  }
}
