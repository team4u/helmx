import { useEffect, useMemo, useState } from 'react'
import {
  CONVERSATION_TREE_MAX_ANCESTORS, CONVERSATION_TREE_MAX_LIMIT, CoreRpcError,
  type ConversationSummary, type ConversationTreeQuery, type Profile,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useAuthConnection, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { getOverviewSearchDebounceMs } from '../overview/overview-timing.js'
import type { SidebarSearchResult, SidebarSearchRow } from './sidebar-search-model.js'

const ROWS_CHANGED = 'conversation_query_rows_changed'
const rowsChanged = () => new CoreRpcError(ROWS_CHANGED, 'The conversation results changed while loading', 409)

async function readRootMatches(input: ConversationTreeQuery, bootId: string | null, signal: AbortSignal): Promise<SidebarSearchResult> {
  const first = await coreRpc.call('conversations.query', input, { signal })
  const { groups, counts, rowsRevision } = first
  if ((bootId !== null && first.bootId !== bootId) || groups.reduce((sum, group) => sum + group.count, 0) !== counts.all) throw rowsChanged()

  const rows: SidebarSearchRow[] = []
  const ids = new Set<number>()
  let seq = first.seq
  // The sidebar's status and recency order spans all native groups. Commit only a complete cursor walk.
  for (const group of groups) {
    let reply = first
    let index = 0
    let after: string | undefined
    do {
      if (index > 0 || group !== groups[0]) {
        reply = await coreRpc.call('conversations.query', { ...input, groupKey: group.key, after, rowsRevision }, { signal })
      }
      signal.throwIfAborted()
      const { page } = reply
      if (!page || reply.bootId !== first.bootId || reply.rowsRevision !== rowsRevision || reply.seq < seq ||
          page.groupKey !== group.key || page.startIndex !== index || !page.rows.length) throw rowsChanged()
      seq = reply.seq
      index += page.rows.length
      after = page.nextCursor
      if (index > group.count || !!after !== (index < group.count)) throw rowsChanged()
      for (const row of page.rows) {
        if (row.childMatch || row.rowId !== row.root.id || row.root.parentConversationId !== undefined || ids.has(row.rowId)) throw rowsChanged()
        ids.add(row.rowId)
        rows.push({ row, seq })
      }
    } while (after)
  }
  return { seq, rows }
}

export function useSidebarConversationSearch(input: Pick<ConversationTreeQuery, 'q' | 'scope' | 'profileId' | 'locale'> & {
  blocked: boolean
  includeRoot?: (root: ConversationSummary) => boolean
  profiles: readonly Profile[]
}) {
  const { q, scope, profileId, locale, blocked, includeRoot, profiles } = input
  const store = useHelmxExternalStore()
  const { authenticated, kernelBootId, sseConnected } = useAuthConnection()
  const evidence = useHelmxSelector(() => store?.getConversationQueryEvidenceVersion())
  const [attempt, setAttempt] = useState(0)
  const query = useMemo(() => authenticated && !blocked && (q || profileId) ? {
    q, scope, profileId, locale, rootsOnly: true, includeDirectoryMatches: false,
    bucket: 'all', source: 'human', includeOptions: false, limit: CONVERSATION_TREE_MAX_LIMIT,
  } satisfies ConversationTreeQuery : undefined, [authenticated, blocked, q, scope, profileId, locale])
  // Snapshot and deletion evidence invalidates the view. An ID missing from SSE can still be a valid hit.
  const request = useMemo(() => query && { query, kernelBootId, sseConnected, evidence, includeRoot, profiles, attempt },
    [query, kernelBootId, sseConnected, evidence, includeRoot, profiles, attempt])
  const [state, setState] = useState<{ request: typeof request; result?: SidebarSearchResult; error?: string }>()
  const current = state?.request === request ? state : undefined
  useEffect(() => {
    setState(undefined)
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    const run = async () => {
      try {
        let result: SidebarSearchResult
        try { result = await readRootMatches(request.query, request.kernelBootId, signal) }
        catch (error) {
          if (signal.aborted || !(error instanceof CoreRpcError) ||
              (error.code !== ROWS_CHANGED && error.code !== 'conversation_query_catalog_changed')) throw error
          result = await readRootMatches(request.query, request.kernelBootId, signal)
        }
        if (!signal.aborted) setState({ request, result })
      } catch (error) {
        if (!signal.aborted) setState({ request, error: errorText(error).trim() || 'conversation_query_failed' })
      }
    }
    const delay = q ? getOverviewSearchDebounceMs() : 0
    const timer = delay ? setTimeout(() => void run(), delay) : undefined
    if (!delay) void run()
    return () => { clearTimeout(timer); controller.abort() }
  }, [request, q])
  return { result: current?.result, error: current?.error, loading: !!request && !current, retry: () => setAttempt(n => n + 1) }
}

const EMPTY_RETAINED: { summaries: ConversationSummary[]; pending: ReadonlySet<number> } = { summaries: [], pending: new Set() }

/** Retain only the open panes, inline edit and requested location (including their ancestry). */
export function useSidebarRetainedConversations(ids: ReadonlySet<number>) {
  const cache = useHelmxExternalStore()?.requestActions.conversationSummaries
  const key = [...ids].sort((a, b) => a - b).join(',')
  const [state, setState] = useState<{ key: string; data: typeof EMPTY_RETAINED }>()
  useEffect(() => {
    if (!cache || !key) { setState(undefined); return }
    const targets = key.split(',').map(Number)
    const subscriptions = new Map<number, () => void>()
    const update = () => {
      const summaries = new Map<number, ConversationSummary>()
      const pending = new Set<number>()
      const needed = new Set<number>()
      for (const target of targets) {
        let id: number | undefined = target
        const seen = new Set<number>()
        for (let depth = 0; id !== undefined && depth <= CONVERSATION_TREE_MAX_ANCESTORS && !seen.has(id); depth++) {
          seen.add(id)
          needed.add(id)
          const state = cache.getConversationSummaryState(id)
          if (!state) pending.add(target)
          if (!state?.summary) break
          summaries.set(id, state.summary)
          id = state.summary.parentConversationId
        }
      }
      for (const id of needed) if (!subscriptions.has(id)) subscriptions.set(id, cache.subscribeConversationSummaryState(id, update))
      for (const [id, stop] of subscriptions) if (!needed.has(id)) { stop(); subscriptions.delete(id) }
      setState({ key, data: { summaries: [...summaries.values()], pending } })
    }
    update()
    return () => { for (const stop of subscriptions.values()) stop() }
  }, [cache, key])
  return state?.key === key ? state.data : { ...EMPTY_RETAINED, pending: ids }
}
