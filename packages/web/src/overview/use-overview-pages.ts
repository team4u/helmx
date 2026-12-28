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
export type OverviewSelectionRoot = Pick<ConversationTreeRow, 'root' | 'bucket' | 'subtreeRevision' | 'descendantCount'> & { seq: number }
type GroupPage = { rows: readonly OverviewPageRow[]; nextCursor?: string }
type OverviewOptions = NonNullable<ConversationTreeQueryResult['options']>
type OverviewMetadata = Pick<ConversationTreeQueryResult, 'bootId' | 'seq' | 'counts' | 'groups' | 'rowsRevision' | 'coverage' | 'options'>
type Bucket = keyof OverviewMetadata['counts']
type MetadataContinuation = { offset: number; revision: string; loaded: OverviewMetadata }
type PageRequest = {
  groupKey?: string
  after?: string
  invalidation: object
  metadata?: MetadataContinuation
  rowsRevision?: string
  refreshAt?: number
  limit?: number
}
type PageState = {
  query: OverviewPageQuery | undefined
  day?: number
  bootId: string | null
  result?: OverviewMetadata
  invalidation: object
  pages: ReadonlyMap<string, GroupPage>
  refreshGroups?: readonly string[]
  pending?: PageRequest
  restarted?: boolean
  opening?: string
  failed?: { request: PageRequest; message: string }
}

function appendOptions(previous: OverviewOptions | undefined, next: OverviewOptions | undefined) {
  if (!previous || !next) return next
  const directories = new Map(previous.directories.map(directory => [directory.key, directory]))
  for (const directory of next.directories) {
    const earlier = directories.get(directory.key)
    directories.set(directory.key, earlier ? { ...directory, groups: [...earlier.groups, ...directory.groups] } : directory)
  }
  return { ...next, directories: [...directories.values()], profiles: [...previous.profiles, ...next.profiles],
    nodes: [...previous.nodes, ...next.nodes], projects: [...previous.projects, ...next.projects] }
}

function failedRequest(state: PageState, request: PageRequest, message: string): PageState {
  return { ...state, pending: undefined, failed: { request, message } }
}

export const OVERVIEW_ROWS_CHANGED = 'conversation_query_rows_changed'

async function readPage(query: ConversationTreeQuery, signal: AbortSignal) {
  const reply = await coreRpc.call('conversations.query', query, { signal })
  if (!reply?.bootId || !Number.isSafeInteger(reply.seq) || !reply.rowsRevision || !reply.counts || !reply.coverage ||
      !Array.isArray(reply.groups) || reply.page !== null && !Array.isArray(reply.page?.rows)) {
    throw new CoreRpcError('invalid_response', 'Invalid conversation query response', 502)
  }
  return reply
}

function rowsChanged(): CoreRpcError {
  return new CoreRpcError(OVERVIEW_ROWS_CHANGED, OVERVIEW_ROWS_CHANGED, 409)
}

function restartPages(state: PageState, invalidation: object, message = OVERVIEW_ROWS_CHANGED): PageState {
  const first = { invalidation }
  const cleared = { ...state, result: undefined, pages: new Map(), refreshGroups: undefined, failed: undefined }
  return state.restarted ? failedRequest(cleared, first, message)
    : { ...cleared, restarted: true, pending: first }
}

function sameRows(reply: ConversationTreeQueryResult, expected: OverviewMetadata): boolean {
  return reply.bootId === expected.bootId && reply.rowsRevision === expected.rowsRevision &&
    (Object.keys(expected.counts) as Bucket[]).every(bucket => reply.counts[bucket] === expected.counts[bucket])
}

function pageMatches(reply: ConversationTreeQueryResult, expected: OverviewMetadata, key: string, startIndex: number): boolean {
  const group = expected.groups.find(group => group.key === key)
  const { page } = reply
  if (!page || !group) return false
  const { count } = group
  const end = startIndex + page.rows.length
  return sameRows(reply, expected) && reply.groups.length === 1 &&
    reply.groups[0]?.key === key && reply.groups[0].kind === group.kind && reply.groups[0].count === count &&
    reply.groups[0].unreadRootCount === group.unreadRootCount &&
    page.groupKey === key && page.startIndex === startIndex && page.rows.length > 0 &&
    end <= count && !!page.nextCursor === (end < count)
}

function receiveMetadata(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, bucket: Bucket): PageState {
  const { bootId, seq, counts, nextMetadataOffset, metadataRevision, rowsRevision } = reply
  if (!reply.options || reply.page !== null) return failedRequest(state, request, 'conversation_query_invalid_catalog')
  const metadata = request.metadata
  const loaded = metadata?.loaded
  const revision = metadata?.revision ?? metadataRevision
  const groups = [...(loaded?.groups ?? []), ...reply.groups]
  if (loaded && (!sameRows(reply, loaded) || metadataRevision !== revision)) {
    return restartPages(state, request.invalidation)
  }
  const result: OverviewMetadata = {
    bootId, seq, counts, groups, rowsRevision, options: appendOptions(loaded?.options, reply.options),
    coverage: { ...reply.coverage, unavailableDirectories: [...(loaded?.coverage.unavailableDirectories ?? []), ...reply.coverage.unavailableDirectories] },
  }
  if (nextMetadataOffset !== undefined) {
    if (!revision || nextMetadataOffset <= (metadata?.offset ?? 0)) return restartPages(state, request.invalidation)
    return { ...state, pending: { ...request, metadata: { offset: nextMetadataOffset, revision, loaded: result } } }
  }
  if (groups.reduce((sum, group) => sum + group.count, 0) !== counts[bucket] || new Set(groups.map(group => group.key)).size !== groups.length) {
    return restartPages(state, request.invalidation)
  }
  const previous = state.result
  const keepPages = previous?.bootId === bootId && previous.rowsRevision === rowsRevision
  const previousGroups = new Map(previous?.groups.map(group => [group.key, group.projectionRevision]))
  const refreshGroups = keepPages ? [...new Set([
    ...(state.refreshGroups ?? []), ...groups.filter(group => state.pages.has(group.key) && previousGroups.get(group.key) !== group.projectionRevision).map(group => group.key),
  ])] : undefined
  return { ...state, invalidation: request.invalidation, pages: keepPages ? state.pages : new Map(), refreshGroups, result, pending: undefined }
}

function receivePage(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, obsolete: boolean): PageState {
  const { bootId, seq } = reply
  if (obsolete || state.bootId && state.bootId !== bootId) return restartPages(state, request.invalidation)
  const previous = request.metadata?.loaded ?? state.result
  if (previous?.bootId === bootId && previous.seq > seq) return failedRequest(state, request, 'conversation_query_stale_page')
  const bucket = state.query?.bucket ?? 'all'
  const { groupKey, after, refreshAt } = request
  if (groupKey === undefined) return receiveMetadata(state, request, reply, bucket)
  const group = state.pages.get(groupKey)
  const loaded = refreshAt !== undefined || after ? group?.rows ?? [] : []
  const start = refreshAt ?? loaded.length
  if (!state.result || !pageMatches(reply, state.result, groupKey, start)) return restartPages(state, request.invalidation)
  const { rows, nextCursor } = reply.page!
  const end = start + rows.length
  const replacement = [...loaded.slice(0, start), ...rows.map(row => ({ row, seq })), ...loaded.slice(end)]
  const pages = new Map(state.pages)
  pages.set(groupKey, { rows: replacement, nextCursor: end < loaded.length ? group?.nextCursor : nextCursor })
  const result = { ...state.result, seq, counts: reply.counts }
  if (refreshAt === undefined) return { ...state, pages, result, pending: undefined }
  if (end < loaded.length) {
    return { ...state, pages, result, pending: { ...request, after: nextCursor, refreshAt: end, limit: Math.min(loaded.length - end, CONVERSATION_TREE_MAX_LIMIT) } }
  }
  return { ...state, pages, result, pending: undefined, refreshGroups: state.refreshGroups?.filter(key => key !== groupKey) }
}

// The server projection must establish membership and order for the whole view.
export function useOverviewPages(query: OverviewPageQuery | undefined, day: number | undefined, invalidation: object, collapsed: ReadonlySet<string>) {
  const store = useHelmxExternalStore()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const obsoleteRoot = useCallback(({ root, seq }: Pick<OverviewSelectionRoot, 'root' | 'seq'>, bootId: string) =>
    store?.isConversationQueryRowObsolete(root.id, { bootId, seq }) === true, [store])
  const obsoleteRow = useCallback(({ row, seq }: OverviewPageRow, bootId: string) =>
    [row.root.id, row.targetConversationId, row.representative.id, row.activeSourceId, row.waitingConversationId, ...row.ancestorPath.map(parent => parent.id)]
      .some(id => id !== undefined && store?.isConversationQueryRowObsolete(id, { bootId, seq }) === true), [store])
  const initialState = (): PageState => ({
    query, day, bootId, invalidation, pages: new Map(), pending: query && { invalidation },
  })
  const [state, setState] = useState(initialState)
  // The query, local day and Hub identify the page session. Its event watermark orders replies.
  if (state.query !== query || state.day !== day || state.bootId !== bootId) setState(initialState())
  const { pending, failed, result, pages } = state
  const evidenceVersion = useHelmxSelector(() => store?.getConversationQueryEvidenceVersion())
  const obsolete = useMemo(() => !!result && [...pages.values()].some(page => page.rows.some(row => obsoleteRow(row, result.bootId))),
    [evidenceVersion, result, pages, obsoleteRow])
  useEffect(() => {
    if (!query || !pending || state.query !== query) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, metadata, rowsRevision, limit } = pending
    const input = groupKey ? { ...query, groupKey, after, rowsRevision, limit: limit ?? query.limit }
      : { ...query, groupsOnly: true, metadataOffset: metadata?.offset, metadataRevision: metadata?.revision, rowsRevision: metadata?.loaded.rowsRevision }
    void readPage(input, signal)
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
          return changed ? restartPages(prev, pending.invalidation, error.code) : failedRequest(prev, pending, message)
        })
      })
    return () => controller.abort()
  }, [query, pending, obsoleteRow, state.query])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const next = expanded?.find(({ key }) => !pages.has(key) || pages.get(key)?.nextCursor)
  // Seed a bounded number of groups so small status sections are readable on entry.
  const initial = query?.bucket === 'archived'
    ? (!expanded?.some(({ key }) => pages.has(key)) ? expanded?.[0] : undefined)
    : expanded?.slice(0, 8).find(({ key }) => !pages.has(key))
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
        pending: { groupKey: key, after: page?.nextCursor, invalidation, rowsRevision: prev.result.rowsRevision } }
    })
  })
  const openGroup = (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key, restarted: false })

  useEffect(() => {
    if (!query) return
    if (obsolete) {
      setState(prev => prev.result === result ? restartPages(prev, invalidation) : prev)
      return
    }
    if (pending) return
    const opening = state.opening
    if (opening && expanded?.some(group => group.key === opening) && !pages.has(opening) && error?.request.groupKey !== opening) {
      load(opening)
    } else if (!error && state.invalidation !== invalidation) {
      setState(prev => prev.pending ? prev : { ...prev, restarted: false, failed: undefined, pending: { invalidation } })
    } else if (!error && initial) {
      load(initial.key)
    } else if (!error && result && state.refreshGroups?.length) {
      const groupKey = state.refreshGroups[0]!
      const limit = Math.min(pages.get(groupKey)!.rows.length, CONVERSATION_TREE_MAX_LIMIT)
      setState(prev => prev.pending ? prev : { ...prev, pending: { groupKey, invalidation, rowsRevision: result.rowsRevision, refreshAt: 0, limit } })
    }
  }, [query, pending, error, state.invalidation, state.opening, state.refreshGroups, invalidation, expanded, initial, pages, load, obsolete, result])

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
        const reply = await readPage({ ...query, groupKey, after, rowsRevision: result.rowsRevision, limit: CONVERSATION_TREE_MAX_LIMIT }, signal)
        signal.throwIfAborted()
        if (reply.seq < seq || !pageMatches(reply, result, groupKey, index)) throw rowsChanged()
        const page = reply.page!
        for (const row of page.rows) {
          if (obsoleteRow({ row, seq: reply.seq }, result.bootId)) throw rowsChanged()
          if (!row.childMatch && row.rowId === row.root.id && row.root.parentConversationId === undefined) {
            roots.push({ root: row.root, bucket: row.bucket, subtreeRevision: row.subtreeRevision, descendantCount: row.descendantCount, seq: reply.seq })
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
    const reply = await readPage({ ...query, groupsOnly: true, includeOptions: false, rowsRevision: result.rowsRevision }, signal)
    signal.throwIfAborted()
    if (reply.seq < result.seq || !sameRows(reply, result) || staleView() ||
        selectedRoots.some(root => obsoleteRoot(root, result.bootId))) throw rowsChanged()
  }
  const refresh = () => setState(prev => ({ ...prev, pages: new Map(), refreshGroups: undefined, result: undefined, failed: undefined, restarted: false, pending: query && { invalidation } }))
  return { result: obsolete ? undefined : result, pages, load, openGroup, loading: !!pending || obsolete,
    initialLoading: (!result || !!initial || obsolete) && !error,
    error: error?.message, hasMore: !!next || !!error, nextKey: next?.key, readRemaining, verifySelection, refresh }
}
