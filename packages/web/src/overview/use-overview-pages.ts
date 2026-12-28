import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  CONVERSATION_TREE_MAX_LIMIT, CoreRpcError,
  type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'

export type OverviewPageQuery = Pick<ConversationTreeQuery, 'bucket' | 'source' | 'q' | 'profileId' | 'nodeId' | 'project' |
  'scope' | 'groupBy' | 'locale' | 'timeZone' | 'viewedConversationIds' | 'limit'>
type OverviewPageRow = { row: ConversationTreeRow; seq: number }
export type OverviewSelectionRoot = { root: ConversationTreeRow['root']; seq: number }
type GroupPage = { rows: readonly OverviewPageRow[]; nextCursor?: string }
type Catalog = ReadonlyMap<string, string>
type OverviewMetadata = Pick<ConversationTreeQueryResult, 'bootId' | 'seq' | 'counts' | 'groups' | 'rowsRevision'>
type Bucket = keyof OverviewMetadata['counts']
type MetadataContinuation = { offset: number; revision: string; loaded: OverviewMetadata }
type PageRequest = {
  groupKey?: string
  after?: string
  catalog: Catalog
  metadata?: MetadataContinuation
  rowsRevision?: string
}
type PageState = {
  query: OverviewPageQuery | undefined
  day?: number
  bootId: string | null
  result?: OverviewMetadata
  catalog: Catalog
  pages: ReadonlyMap<string, GroupPage>
  pending?: PageRequest
  restarted?: boolean
  opening?: string
  failed?: { request: PageRequest; message: string }
}

function sameCatalog(a: Catalog, b: Catalog): boolean {
  return a === b || (a.size === b.size && [...a].every(([key, ids]) => b.get(key) === ids))
}

function failedRequest(state: PageState, request: PageRequest, message: string): PageState {
  return { ...state, pending: undefined, failed: { request, message } }
}

export const OVERVIEW_ROWS_CHANGED = 'conversation_query_rows_changed'

function rowsChanged(): CoreRpcError {
  return new CoreRpcError(OVERVIEW_ROWS_CHANGED, OVERVIEW_ROWS_CHANGED, 409)
}

function restartPages(state: PageState, catalog: Catalog, message = OVERVIEW_ROWS_CHANGED): PageState {
  const first = { catalog }
  const cleared = { ...state, result: undefined, pages: new Map(), failed: undefined }
  return state.restarted ? failedRequest(cleared, first, message)
    : { ...cleared, restarted: true, pending: first }
}

function sameRows(reply: ConversationTreeQueryResult, expected: OverviewMetadata, bucket: Bucket): boolean {
  return reply.bootId === expected.bootId && reply.rowsRevision === expected.rowsRevision &&
    reply.counts[bucket] === expected.counts[bucket]
}

function pageMatches(reply: ConversationTreeQueryResult, expected: OverviewMetadata, bucket: Bucket, key: string, startIndex: number): boolean {
  const count = expected.groups.find(group => group.key === key)?.count
  const { page } = reply
  if (!page || count === undefined) return false
  const end = startIndex + page.rows.length
  return sameRows(reply, expected, bucket) && reply.groups.length === 1 &&
    reply.groups[0]?.key === key && reply.groups[0].count === count &&
    page.groupKey === key && page.startIndex === startIndex && page.rows.length > 0 &&
    end <= count && !!page.nextCursor === (end < count)
}

function receiveMetadata(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, bucket: Bucket): PageState {
  const { bootId, seq, counts, nextMetadataOffset, metadataRevision, rowsRevision } = reply
  const metadata = request.metadata
  const loaded = metadata?.loaded
  const revision = metadata?.revision ?? metadataRevision
  const groups = [...(loaded?.groups ?? []), ...reply.groups]
  if (loaded && (!sameRows(reply, loaded, bucket) || metadataRevision !== revision)) {
    return restartPages(state, request.catalog)
  }
  const result = { bootId, seq, counts, groups, rowsRevision }
  if (nextMetadataOffset !== undefined) {
    if (!revision || nextMetadataOffset <= (metadata?.offset ?? 0)) return restartPages(state, request.catalog)
    return { ...state, pending: { ...request, metadata: { offset: nextMetadataOffset, revision, loaded: result } } }
  }
  if (groups.reduce((sum, group) => sum + group.count, 0) !== counts[bucket] || new Set(groups.map(group => group.key)).size !== groups.length) {
    return restartPages(state, request.catalog)
  }
  const previous = state.result
  const keepPages = previous?.bootId === bootId && previous.rowsRevision === rowsRevision
  return { ...state, catalog: request.catalog, pages: keepPages ? state.pages : new Map(), result, pending: undefined }
}

function receivePage(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, obsolete: boolean): PageState {
  const { bootId, seq } = reply
  if (obsolete || state.bootId && state.bootId !== bootId) return restartPages(state, request.catalog)
  const previous = request.metadata?.loaded ?? state.result
  if (previous?.bootId === bootId && previous.seq > seq) return failedRequest(state, request, 'conversation_query_stale_page')
  const bucket = state.query?.bucket ?? 'all'
  const { groupKey, after } = request
  if (groupKey === undefined) return receiveMetadata(state, request, reply, bucket)
  const loaded = after ? state.pages.get(groupKey)?.rows ?? [] : []
  if (!state.result || !pageMatches(reply, state.result, bucket, groupKey, loaded.length)) return restartPages(state, request.catalog)
  const { rows, nextCursor } = reply.page!
  const pages = new Map(state.pages)
  pages.set(groupKey, { rows: [...loaded, ...rows.map(row => ({ row, seq }))], nextCursor })
  return { ...state, pages, result: { ...state.result, seq, counts: reply.counts }, pending: undefined }
}

// The server projection must establish membership and order for the whole view.
export function useOverviewPages(query: OverviewPageQuery | undefined, day: number | undefined, catalog: Catalog, collapsed: ReadonlySet<string>) {
  const store = useHelmxExternalStore()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const obsoleteRoot = useCallback(({ root, seq }: OverviewSelectionRoot, bootId: string) =>
    store?.isConversationQueryRowObsolete(root.id, { bootId, seq }) === true, [store])
  const obsoleteRow = useCallback(({ row, seq }: OverviewPageRow, bootId: string) =>
    obsoleteRoot({ root: row.root, seq }, bootId) ||
    !!row.childMatch && store?.isConversationQueryRowObsolete(row.childMatch.id, { bootId, seq }) === true, [store, obsoleteRoot])
  const initialState = (): PageState => ({
    query, day, bootId, catalog, pages: new Map(), pending: query && { catalog },
  })
  const [state, setState] = useState(initialState)
  // The query, local day and Hub identify the page session. Its event watermark orders replies.
  if (state.query !== query || state.day !== day || state.bootId !== bootId) setState(initialState())
  const { pending, failed, result, pages } = state
  const evidenceVersion = useHelmxSelector(() => store?.getConversationQueryEvidenceVersion())
  const obsolete = useMemo(() => !!result && [...pages.values()].some(page => page.rows.some(row => obsoleteRow(row, result.bootId))),
    [evidenceVersion, result, pages, obsoleteRow])
  useEffect(() => {
    if (!query || !pending) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, metadata, rowsRevision } = pending
    const input = groupKey ? { ...query, groupKey, after, rowsRevision }
      : { ...query, groupsOnly: true, includeOptions: false, metadataOffset: metadata?.offset, metadataRevision: metadata?.revision, rowsRevision: metadata?.loaded.rowsRevision }
    void coreRpc.call('conversations.query', input, { signal })
      .then(reply => {
        if (signal.aborted) return
        const obsolete = reply.page?.rows.some(row => obsoleteRow({ row, seq: reply.seq }, reply.bootId)) ?? false
        setState(prev => prev.pending === pending ? receivePage(prev, pending, reply, obsolete) : prev)
      }).catch((error: unknown) => {
        if (signal.aborted) return
        const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'conversation_query_failed')
        const changed = error instanceof CoreRpcError && (error.code === OVERVIEW_ROWS_CHANGED || error.code === 'conversation_query_metadata_changed')
        setState(prev => {
          if (prev.pending !== pending) return prev
          return changed ? restartPages(prev, pending.catalog, error.code) : failedRequest(prev, pending, message)
        })
      })
    return () => controller.abort()
  }, [query, pending, obsoleteRow])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const next = expanded?.find(({ key }) => !pages.has(key) || pages.get(key)?.nextCursor)
  const error = failed && (!failed.request.groupKey || !collapsed.has(failed.request.groupKey)) ? failed : undefined
  const load = useStableCallback((groupKey?: string, manual = false) => {
    setState(prev => {
      if (prev.pending) return prev
      if (error && (!groupKey || error.request.groupKey === groupKey)) return { ...prev, failed: undefined, pending: error.request, restarted: false }
      const key = groupKey ?? next?.key
      if (!key || !prev.result?.groups.some(group => group.key === key)) return prev
      const page = prev.pages.get(key)
      if (page && !page.nextCursor) return prev
      return { ...prev, failed: undefined, restarted: manual ? false : prev.restarted, opening: prev.opening === key ? undefined : prev.opening,
        pending: { groupKey: key, after: page?.nextCursor, catalog, rowsRevision: prev.result.rowsRevision } }
    })
  })
  const openGroup = (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key, restarted: false })

  useEffect(() => {
    if (!query) return
    if (obsolete) {
      setState(prev => prev.result === result ? restartPages(prev, catalog) : prev)
      return
    }
    if (pending) return
    const opening = state.opening
    if (opening && expanded?.some(group => group.key === opening) && !pages.has(opening) && error?.request.groupKey !== opening) {
      load(opening)
    } else if (!error && !sameCatalog(state.catalog, catalog)) {
      setState(prev => prev.pending ? prev : { ...prev, failed: undefined, pending: { catalog } })
    } else if (!error && next && !expanded?.some(({ key }) => pages.has(key))) {
      load()
    }
  }, [query, pending, error, state.catalog, state.opening, catalog, expanded, next, pages, load, obsolete, result])

  const bucket = query?.bucket ?? 'all'
  const staleView = () => {
    if (!result || obsolete || (store && store.getAuthSlice().kernelBootId !== bootId)) return true
    return store?.getConversationQueryEvidenceVersion() !== evidenceVersion &&
      [...pages.values()].some(page => page.rows.some(row => obsoleteRow(row, result.bootId)))
  }
  const readRemaining = async (keys: readonly string[], signal: AbortSignal) => {
    if (!query || !result || staleView()) throw rowsChanged()
    const additions = new Map<string, OverviewSelectionRoot[]>()
    let seq = result.seq
    for (const groupKey of keys) {
      const loaded = pages.get(groupKey)
      let index = loaded?.rows.length ?? 0
      let after = loaded?.nextCursor
      const roots: OverviewSelectionRoot[] = []
      // Use the browsing order for range selection and retain only direct roots for mutations.
      while (!index || after) {
        const reply = await coreRpc.call('conversations.query', {
          ...query, groupKey, after, rowsRevision: result.rowsRevision, limit: CONVERSATION_TREE_MAX_LIMIT,
        }, { signal })
        signal.throwIfAborted()
        if (reply.seq < seq || !pageMatches(reply, result, bucket, groupKey, index)) throw rowsChanged()
        const page = reply.page!
        for (const row of page.rows) {
          if (obsoleteRow({ row, seq: reply.seq }, result.bootId)) throw rowsChanged()
          if (!row.childMatch && row.rowId === row.root.id && row.root.parentConversationId === undefined) {
            roots.push({ root: row.root, seq: reply.seq })
          }
        }
        index += page.rows.length
        after = page.nextCursor
        seq = reply.seq
      }
      additions.set(groupKey, roots)
    }
    if (staleView() || [...additions.values()].some(roots => roots.some(root => obsoleteRoot(root, result.bootId)))) throw rowsChanged()
    return additions
  }

  const verifySelection = async (signal: AbortSignal, selectedRoots: readonly OverviewSelectionRoot[]) => {
    if (!query || !result || staleView()) throw rowsChanged()
    const reply = await coreRpc.call('conversations.query', {
      ...query, groupsOnly: true, includeOptions: false, rowsRevision: result.rowsRevision,
    }, { signal })
    signal.throwIfAborted()
    if (reply.seq < result.seq || !sameRows(reply, result, bucket) || staleView() ||
        selectedRoots.some(root => obsoleteRoot(root, result.bootId))) throw rowsChanged()
  }
  const refresh = () => setState(prev => ({ ...prev, pages: new Map(), result: undefined, failed: undefined, restarted: false, pending: { catalog } }))
  return { result: obsolete ? undefined : result, pages, load, openGroup, loading: !!pending || obsolete,
    error: error?.message, hasMore: !!next || !!error, nextKey: next?.key, readRemaining, verifySelection, refresh }
}
