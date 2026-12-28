/**
 * Reactive hooks for conversations, host catalogs, plugin registry, and shared elapsed-time tickers.
 * No component exports (Fast Refresh friendly).
 */
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type {
  AskSpec, ConversationDetail, ConversationLive, ConversationSummary,
  HostModelsSlice, HostNodesSlice, HostProfilesSlice, UsePluginsResult,
} from '@helmx/protocol/browser'
import { isPosInt } from './client-utils.js'
import { PluginClientHostContext, usePluginClientHost, type ConversationSummaryState, type PluginClientClockPort } from './host-port.js'
import { UNDEFINED_SNAPSHOT, useHostSubscription, useKeyedHostSubscription } from './internal/hooks.js'
import { useRequiredPluginContextBase } from './plugin-context.js'

const EMPTY_PLUGIN_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({})
const EMPTY_PENDING_ASKS: AskSpec[] = Object.freeze([]) as unknown as AskSpec[]

export function useConversations(): ConversationSummary[] {
  const port = usePluginClientHost()
  return useSyncExternalStore(port.subscribeConversations, port.getConversations, port.getConversations)
}

export interface ConversationSummariesResult {
  /** IDs without a resolved result have no entry. */
  byId: ReadonlyMap<number, ConversationSummaryState>
  reload: () => void
}

/** Read and subscribe to a set of explicitly identified conversations. */
export function useConversationSummaries(conversationIds: readonly number[]): ConversationSummariesResult {
  const port = usePluginClientHost()
  if (!conversationIds.every(isPosInt)) throw new TypeError('Conversation IDs must be positive safe integers')
  const idsKey = [...new Set(conversationIds)].sort((a, b) => a - b).join(',')
  const { subscribe, getSnapshot, reload } = useMemo(() => {
    const ids = idsKey ? idsKey.split(',').map(Number) : []
    let snapshot = new Map<number, ConversationSummaryState>()
    return {
      subscribe(listener: () => void) {
        const stops = ids.map(id => port.subscribeConversationSummaryState(id, listener))
        return () => { for (const stop of stops) stop() }
      },
      getSnapshot() {
        let next: Map<number, ConversationSummaryState> | undefined
        for (const id of ids) {
          const state = port.getConversationSummaryState(id)
          if (state === snapshot.get(id)) continue
          next ??= new Map(snapshot)
          if (state) next.set(id, state)
          else next.delete(id)
        }
        return (snapshot = next ?? snapshot)
      },
      reload() { for (const id of ids) port.reloadConversationSummary(id) },
    }
  }, [port, idsKey])
  return { byId: useSyncExternalStore(subscribe, getSnapshot, getSnapshot), reload }
}

export function useHostModels(): HostModelsSlice | undefined {
  const port = usePluginClientHost()
  return useHostSubscription(port, port.subscribeModels, port.getModels, undefined, UNDEFINED_SNAPSHOT)
}

export function useHostNodes(): HostNodesSlice | undefined {
  const port = usePluginClientHost()
  return useHostSubscription(port, port.subscribeNodes, port.getNodes, undefined, UNDEFINED_SNAPSHOT)
}

export function useHostProfiles(): HostProfilesSlice | undefined {
  const port = usePluginClientHost()
  return useHostSubscription(port, port.subscribeProfiles, port.getProfiles, undefined, UNDEFINED_SNAPSHOT)
}

export function usePlugins(): UsePluginsResult {
  const port = usePluginClientHost()
  return useSyncExternalStore(port.subscribePlugins, port.getPluginsSnapshot, port.getPluginsSnapshot)
}

export function usePluginConfig<T extends Record<string, unknown> = Record<string, unknown>>(): T {
  const { pluginId } = useRequiredPluginContextBase()
  const port = usePluginClientHost()
  const getConfig = useCallback(
    (): T => (port.getPluginsSnapshot().plugins.find((p) => p.id === pluginId)?.publicConfig ?? EMPTY_PLUGIN_CONFIG) as T,
    [port, pluginId],
  )
  return useSyncExternalStore(port.subscribePlugins, getConfig, getConfig)
}

export interface ConversationHookResult {
  summary: ConversationSummary | undefined
  detail: ConversationDetail | undefined
  live: ConversationLive | undefined
  pendingAsks: AskSpec[]
  loadError: string | undefined
  reload: () => void
}

export interface ConversationHookOptions {
  includeDetail?: boolean
  includeLive?: boolean
}

export function useConversation(conversationId: number | undefined, options?: ConversationHookOptions): ConversationHookResult {
  const port = usePluginClientHost()
  const includeDetail = options?.includeDetail !== false
  const includeLive = options?.includeLive !== false
  const errorKey = conversationId !== undefined ? `conversation:${conversationId}` : undefined

  const liveSummary = useKeyedHostSubscription(port, includeDetail ? conversationId : undefined, port.subscribeConversationSummary, port.getConversationSummary, undefined)
  const summaryState = useKeyedHostSubscription(port, includeDetail ? undefined : conversationId, port.subscribeConversationSummaryState, port.getConversationSummaryState, undefined)
  const detail = useKeyedHostSubscription(port, conversationId, port.subscribeConversationDetail, port.getConversationDetail, undefined)
  const live = useKeyedHostSubscription(port, includeLive ? conversationId : undefined, port.subscribeConversationLive, port.getConversationLive, undefined)
  const pendingAsks = useKeyedHostSubscription(port, conversationId, port.subscribeConversationPendingAsks, port.getConversationPendingAsks, EMPTY_PENDING_ASKS)
  const detailError = useKeyedHostSubscription(port, includeDetail ? errorKey : undefined, port.subscribeLoadError, port.getLoadError, undefined)

  const load = port.loadConversationDetail
  useEffect(() => {
    if (includeDetail && conversationId !== undefined && detail === undefined && detailError === undefined) void load(conversationId)
  }, [includeDetail, conversationId, detail, detailError, load])

  const reload = useCallback(() => {
    if (conversationId === undefined) return
    if (includeDetail) void load(conversationId, true)
    else port.reloadConversationSummary(conversationId)
  }, [conversationId, includeDetail, load, port])
  return {
    summary: includeDetail ? liveSummary : summaryState?.summary, detail, live, pendingAsks,
    loadError: includeDetail ? detailError : summaryState?.loadError, reload,
  }
}

interface SharedTickerEntry {
  source: PluginClientClockPort | null
  getServerNow: (() => number) | undefined
  notify: (now: number) => void
}

const sharedTickers = new Map<number, { entries: Set<SharedTickerEntry>; timer: ReturnType<typeof setInterval> | undefined }>()

function sampleSharedNow(source: PluginClientClockPort | null, getServerNow: (() => number) | undefined): number {
  if (getServerNow === undefined) return Date.now()
  try {
    const value = getServerNow.call(source)
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

function subscribeSharedNow(
  intervalMs: number,
  source: PluginClientClockPort | null,
  getServerNow: (() => number) | undefined,
  notify: (now: number) => void,
): () => void {
  let bucket = sharedTickers.get(intervalMs)
  if (!bucket) {
    const entries = new Set<SharedTickerEntry>()
    const timer = globalThis.setInterval?.(() => {
      const samples = new Map<PluginClientClockPort | null, number>()
      for (const entry of [...entries]) {
        const key = entry.getServerNow !== undefined ? entry.source : null
        let now = samples.get(key)
        if (now === undefined) samples.set(key, (now = sampleSharedNow(entry.source, entry.getServerNow)))
        entry.notify(now)
      }
    }, intervalMs)
    sharedTickers.set(intervalMs, (bucket = { entries, timer }))
  }
  const entry: SharedTickerEntry = { source, getServerNow, notify }
  bucket.entries.add(entry)
  return () => {
    if (bucket.entries.delete(entry) && bucket.entries.size === 0) {
      if (bucket.timer !== undefined) globalThis.clearInterval?.(bucket.timer)
      sharedTickers.delete(intervalMs)
    }
  }
}

export function useSharedNowMs(active: boolean, intervalMs = 1000): number | undefined {
  const port = useContext(PluginClientHostContext)
  const getServerNow = port?.getServerNow
  const [nowMs, setNowMs] = useState<number | undefined>(undefined)
  const effectiveIntervalMs = !Number.isFinite(intervalMs) || intervalMs <= 0 ? 1000 : Math.max(1, Math.trunc(intervalMs))

  useEffect(() => {
    if (!active) { setNowMs(undefined); return }
    const source = getServerNow !== undefined ? port : null
    setNowMs(sampleSharedNow(source, getServerNow))
    return subscribeSharedNow(effectiveIntervalMs, source, getServerNow, setNowMs)
  }, [active, effectiveIntervalMs, port, getServerNow])

  return active ? nowMs : undefined
}
