import { useEffect, useMemo, useState } from 'react'
import {
  CONVERSATION_TREE_MAX_ANCESTORS, CONVERSATION_TREE_MAX_LIMIT, CoreRpcError,
  type ConversationSummary, type ConversationTreeQuery, type ConversationTreeQueryResult, type Profile,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useAuthConnection, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { getOverviewSearchDebounceMs } from '../overview/overview-timing.js'
import type { SidebarSearchResult, SidebarSearchRow } from './sidebar-search-model.js'

const ROWS_CHANGED = 'conversation_query_rows_changed'
const rowsChanged = () => new CoreRpcError(ROWS_CHANGED, 'The conversation results changed while loading', 409)

type SearchCatalog = Pick<ConversationTreeQueryResult, 'bootId' | 'counts' | 'groups' | 'rowsRevision'>
type GroupCursor = { group: SearchCatalog['groups'][number]; after?: string; startIndex: number }
type SearchPage = { catalog: SearchCatalog; result: SidebarSearchResult; remaining: readonly GroupCursor[] }

async function readRootMatches(input: ConversationTreeQuery, bootId: string | null, previous: SearchPage | undefined,
  signal: AbortSignal, store: ReturnType<typeof useHelmxExternalStore>): Promise<SearchPage> {
  const first = previous ? undefined : await coreRpc.call('conversations.query', input, { signal })
  const catalog = previous?.catalog ?? first!
  const minSeq = previous?.result.seq ?? first!.seq
  if ((bootId !== null && catalog.bootId !== bootId) || catalog.groups.reduce((sum, group) => sum + group.count, 0) !== catalog.counts.all) throw rowsChanged()

  const cursors: readonly GroupCursor[] = previous?.remaining ?? catalog.groups.map(group => ({ group, startIndex: 0 }))
  const rows: SidebarSearchRow[] = [...(previous?.result.rows ?? [])]
  const ids = new Set(rows.map(({ row }) => row.rowId))
  const remaining: GroupCursor[] = []
  let seq = minSeq
  // A first page per status group lets later groups render even when an earlier one is large.
  for (const [index, cursor] of cursors.entries()) {
    const { group, after, startIndex } = cursor
    const reply = first && index === 0 ? first : await coreRpc.call('conversations.query', {
      ...input, groupKey: group.key, after, rowsRevision: catalog.rowsRevision,
    }, { signal })
    signal.throwIfAborted()
    const { page } = reply
    if (reply.bootId !== catalog.bootId || reply.rowsRevision !== catalog.rowsRevision || reply.seq < seq ||
        reply.counts.all !== catalog.counts.all || !page || page.groupKey !== group.key || page.startIndex !== startIndex || !page.rows.length) throw rowsChanged()
    seq = reply.seq
    const endIndex = startIndex + page.rows.length
    if (endIndex > group.count || Boolean(page.nextCursor) !== (endIndex < group.count)) throw rowsChanged()
    if (page.nextCursor) remaining.push({ group, after: page.nextCursor, startIndex: endIndex })
    for (const row of page.rows) {
      if (row.childMatch || row.rowId !== row.root.id || row.root.parentConversationId !== undefined || ids.has(row.rowId) ||
          store?.isConversationQueryRowObsolete(row.root.id, reply)) throw rowsChanged()
      ids.add(row.rowId)
      rows.push({ row, seq })
    }
  }
  return { catalog, result: { seq, rows, total: catalog.counts.all }, remaining }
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
  type Continuation = { request: NonNullable<typeof request>; page: SearchPage }
  const [state, setState] = useState<{ request: typeof request; continuation?: Continuation; page?: SearchPage; error?: string }>()
  const [nextRead, setNextRead] = useState<Continuation>()
  const pending = nextRead?.request === request ? nextRead : undefined
  const current = state?.request === request ? state : undefined
  useEffect(() => {
    setState(previous => previous?.request === request ? previous : undefined)
    setNextRead(previous => previous?.request === request ? previous : undefined)
  }, [request])
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    const run = async () => {
      try {
        let page: SearchPage
        try { page = await readRootMatches(request.query, request.kernelBootId, pending?.page, signal, store) }
        catch (error) {
          if (signal.aborted || !(error instanceof CoreRpcError) ||
              (error.code !== ROWS_CHANGED && error.code !== 'conversation_query_catalog_changed')) throw error
          page = await readRootMatches(request.query, request.kernelBootId, undefined, signal, store)
        }
        if (!signal.aborted) setState({ request, continuation: pending, page })
      } catch (error) {
        if (!signal.aborted) setState({ request, continuation: pending, page: pending?.page, error: errorText(error).trim() || 'conversation_query_failed' })
      }
    }
    const delay = q && !pending ? getOverviewSearchDebounceMs() : 0
    const timer = delay ? setTimeout(() => void run(), delay) : undefined
    if (!delay) void run()
    return () => { clearTimeout(timer); controller.abort() }
  }, [request, q, pending, store])
  const loading = !!request && (!current || current.continuation !== pending)
  const hasMore = (current?.page?.remaining.length ?? 0) > 0
  const loadMore = () => {
    const page = current?.page
    if (!request || loading || !page || !hasMore) return
    setNextRead(previous => previous === pending ? { request, page } : previous)
  }
  return {
    result: current?.page?.result, error: loading ? undefined : current?.error, loading, hasMore, loadMore,
    retry: () => { if (hasMore) loadMore(); else setAttempt(n => n + 1) },
  }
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
