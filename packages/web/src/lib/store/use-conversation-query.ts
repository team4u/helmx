import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useScreenTabHost } from '@helmx/ui'
import { CoreRpcError } from '@helmx/protocol/browser'
import { isAbortError } from '../request-manager.js'
import { errorText } from '../error-text.js'
import { useHelmxExternalStore, useHelmxSelector, useStoreActions } from '../store-context.js'
import { useStableCallback } from '../use-stable-callback.js'
import { obsoleteRow, querySummaries, readCatalog, ROWS_CHANGED, rowsChanged } from './conversation-query.js'
import {
  nextRead, receive, restart, scope, segmentAt, type ConversationQuery,
  type QueryOptions, type QueryPosition, type QueryState, type ReadingWindow,
} from './conversation-query-pages.js'

export type { ConversationQuery, GroupPage, QueryPosition } from './conversation-query-pages.js'

const EMPTY_WINDOW: ReadingWindow = { visible: [], pinned: [] }
const EXPANDED = new Set<string>()
const visible = () => !document.hidden
const inactive = () => () => {}
const samePositions = (a: readonly QueryPosition[], b: readonly QueryPosition[]) => a.length === b.length &&
  a.every(({ groupKey, index }, i) => b[i]?.groupKey === groupKey && b[i]?.index === index)

function synchronize(state: QueryState, version: number): QueryState {
  // A picker can revalidate its current cursor. Multi-page views must validate the whole catalog first.
  return { ...state, pending: { ...state.current, version }, failed: undefined, restarted: false, attempts: 0 }
}

// The store owns the target version. Each view owns its last validated catalog and reading position.
export function useConversationQuery(query: ConversationQuery | undefined, { day, active = true, collapsed = EXPANDED, delay, window, singlePage }: QueryOptions) {
  const store = useHelmxExternalStore()!
  const { queryConversationTrees: read, subscribeConversationVisibility } = useStoreActions()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const session = useHelmxSelector(() => store.requests.sessionEpoch)
  const shown = useSyncExternalStore(query && active ? subscribeConversationVisibility : inactive, visible, () => true)
  const enabled = !!query && active && shown
  const version = useHelmxSelector(s => enabled ? s.conversationQueryVersion : undefined)
  const scopeKey = scope(query)
  const reading = useMemo(() => ({ current: EMPTY_WINDOW }), [scopeKey, bootId])
  const [requestedWindow, setRequestedWindow] = useState(EMPTY_WINDOW)
  const initialState = (restore?: ReadingWindow['anchor']): QueryState => ({
    query, day, bootId, session, pages: new Map(), clock: 0, restore, attempts: 0,
    pending: version === undefined ? undefined : { version },
  })
  const [state, setState] = useState(() => initialState())
  const { pending, failed, result, pages } = state
  if (state.query !== query || state.day !== day || state.bootId !== bootId || state.session !== session) {
    setState(initialState(query && state.bootId === bootId && scope(state.query) === scopeKey ? reading.current.anchor : undefined))
    setRequestedWindow(EMPTY_WINDOW)
  }
  const onWindowChange = useStableCallback((next: ReadingWindow) => {
    const anchor = next.anchor
    if (anchor && (anchor.index > 0 || anchor.offset > 0 || anchor.groupKey !== result?.groups[0]?.key)) {
      const neighbors = next.visible.flatMap(p => p.id !== undefined && p.id !== anchor.id ? [{ ...p, id: p.id }] : []).slice(0, 4)
      reading.current = { ...next, anchor: { ...anchor, neighbors } }
    } else reading.current = { ...next, anchor: anchor ? undefined : reading.current.anchor }
    const missing = [...next.visible, ...next.pinned].some(({ groupKey, index }) => {
      const group = pages.get(groupKey)
      const segment = segmentAt(group, index)
      return group && index < group.end && (!segment?.rows || segment.stale)
    })
    setRequestedWindow(prev => !missing ? EMPTY_WINDOW : samePositions(prev.visible, next.visible) && samePositions(prev.pinned, next.pinned) ? prev : next)
  })
  const hotRows = useMemo(() => [...pages.values()].flatMap(group => group.segments.flatMap(segment => segment.rows ?? [])), [pages])
  const evidence = useHelmxSelector(() => store.getConversationQueryEvidenceVersion())
  const obsolete = useMemo(() => !!result && hotRows.some(row => obsoleteRow(store, row, result.bootId)), [store, evidence, result, hotRows])
  const revision = result?.rowsRevision
  useEffect(() => {
    if (!enabled || !pending) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, before, anchorRowId, limit, metadataOffset } = pending
    const commit = (apply: (prev: QueryState) => QueryState) => {
      if (signal.aborted) return
      const target = store.getState().conversationQueryVersion
      setState(prev => {
        if (prev.pending !== pending) return prev
        // A late response cannot acknowledge events that arrived after this request began.
        if (pending.version !== target) return synchronize(prev, target)
        return apply(prev)
      })
    }
    const run = async () => {
      if (pending.version !== store.getState().conversationQueryVersion) return commit(prev => prev)
      try {
        const reply = metadataOffset ? await read({ ...query, groupsOnly: true, rowsRevision: revision, metadataOffset, metadataRevision: result?.metadataRevision }, signal)
          : groupKey || anchorRowId ? await read({ ...query, groupKey, after, before, anchorRowId, rowsRevision: revision, limit: limit ?? query.limit }, signal)
          : window ? await readCatalog(read, query, signal) : await read(query, signal)
        if (signal.aborted) return
        if (query.recentQuiet && reply.page && (reply.page.groupKey !== 'bucket:quiet' || reply.page.startIndex || reply.page.previousCursor || reply.page.nextCursor ||
          reply.page.rows.some(({ root, bucket, tracking }) => bucket !== 'quiet' || root.pinned || tracking === 'open'))) throw rowsChanged()
        const current = reading.current
        commit(prev => {
          const next = receive(prev, pending, reply, current, window, singlePage)
          return next.failed || next.pending ? next : { ...next, attempts: 0 }
        })
      } catch (error) {
        if (signal.aborted) return
        const changed = error instanceof CoreRpcError && [ROWS_CHANGED, 'conversation_query_catalog_changed', 'conversation_query_metadata_changed'].includes(error.code)
        const missingAnchor = pending.restore && error instanceof CoreRpcError && error.status === 404
        const anchor = reading.current.anchor
        const [neighbor, ...neighbors] = pending.restore?.neighbors ?? []
        if (missingAnchor && !neighbor) reading.current = EMPTY_WINDOW
        commit(prev => {
          if (missingAnchor) {
            const restore = neighbor && { ...neighbor, offset: 0, neighbors }
            return { ...prev, restore, pending: restore && { ...pending, restore, anchorRowId: restore.id } }
          }
          if (changed || isAbortError(error)) return restart(prev, pending.version, anchor, errorText(error) || ROWS_CHANGED)
          const permanent = error instanceof CoreRpcError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)
          const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'conversation_query_failed')
          return { ...prev, pending: undefined, failed: { request: pending, message, permanent } }
        })
      }
    }
    const timer = delay && !groupKey && !state.restarted && !result ? setTimeout(run, delay) : undefined
    if (!timer) void run()
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, enabled, pending, state.restarted, read, revision, delay, window, singlePage, result])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const first = state.current ? expanded?.findIndex(g => g.key === state.current?.groupKey) ?? 0 : 0
  const next = expanded?.find(({ key }, index) => index >= first && (!pages.has(key) || pages.get(key)?.nextCursor))
  const moreGroups = singlePage && !next && result?.nextMetadataOffset && result.groups.reduce((sum, g) => sum + g.count, 0) < result.counts[query?.bucket ?? 'all']
  const initial = query?.bucket === 'archived' ? (!expanded?.some(({ key }) => pages.has(key)) ? expanded?.[0] : undefined)
    : expanded?.slice(0, 8).find(({ key }) => !pages.has(key))
  const error = failed && (!failed.request.groupKey || !collapsed.has(failed.request.groupKey)) ? failed : undefined
  const stale = version !== undefined && state.syncedVersion !== version
  const dirty = failed ? version !== undefined && failed.request.version !== version : stale
  const load = useStableCallback((groupKey?: string, manual = false) => {
    if (version === undefined) return
    setState(prev => {
      if (prev.pending) return prev
      if (dirty) return synchronize(prev, version)
      if (error && (!groupKey || error.request.groupKey === groupKey)) return { ...prev, failed: undefined, pending: error.request, restarted: false, attempts: 0 }
      const key = groupKey ?? next?.key
      if (!key && moreGroups) return { ...prev, pending: { metadataOffset: prev.result?.nextMetadataOffset, previous: prev.current, version } }
      if (!key || !prev.result?.groups.some(group => group.key === key)) return prev
      const page = prev.pages.get(key)
      if (page && !page.nextCursor) return prev
      return { ...prev, failed: undefined, restarted: manual ? false : prev.restarted, opening: undefined,
        pending: { groupKey: key, start: page?.end ?? 0, after: page?.nextCursor, version, previous: prev.current } }
    })
  })
  useEffect(() => {
    if (version === undefined || pending) return
    const schedule = (next: QueryState) => setState(prev => prev === state ? next : prev)
    if (obsolete) return schedule(restart(state, version, reading.current.anchor))
    if (dirty) return schedule(synchronize(state, version))
    if (error) {
      if (error.permanent) return
      const attempts = state.attempts + 1
      const timer = setTimeout(() => schedule({ ...state, attempts, restarted: false, failed: undefined, pending: error.request }),
        Math.min(30_000, 1000 * 2 ** state.attempts))
      return () => clearTimeout(timer)
    }
    if (singlePage) {
      if (state.restarted) schedule({ ...state, restarted: false })
      return
    }
    const request = nextRead(state, reading.current, collapsed, initial?.key)
    if (request) schedule({ ...state, failed: undefined, opening: undefined, pending: request })
  }, [version, pending, state, dirty, error, initial?.key, obsolete, requestedWindow, collapsed, singlePage])

  const loadedCount = useMemo(() => [...pages.values()].reduce((sum, group) => sum + group.segments.reduce((count, s) => count + s.slots.length, 0), 0), [pages])
  const live = store.getState().summaryById
  const seq = store.getLiveState().seq
  const latest = useMemo(() => querySummaries(live, seq), [live, seq])
  const previous = state.current?.previous
  return { result: obsolete ? undefined : result, latest, pages, hotRows, load, onWindowChange, restored: state.restored, loadedCount, stale,
    openGroup: (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key, restarted: false }),
    refresh: () => setState(initialState(reading.current.anchor)), loading: !!pending || obsolete || dirty,
    initialLoading: (!result || !!initial || !!state.restore || obsolete) && !error,
    previous: !pending && previous && version !== undefined ? () => setState(prev => prev === state ? { ...prev, pending: { ...previous, version }, failed: undefined } : prev) : undefined,
    error: error?.message, hasMore: !!next || !!error || !!moreGroups, nextKey: next?.key }
}

// Pickers keep only their current page and the cursors needed to go back.
export function useConversationPage(query: ConversationQuery | undefined) {
  const page = useConversationQuery(query, { singlePage: true, active: useScreenTabHost().active })
  const ready = !!query && !page.loading && !page.error
  const rows = useMemo(() => ready ? page.hotRows.map(item => item.row) : undefined, [ready, page.hotRows])
  return { rows, pending: !!query && page.loading, error: page.error, retry: () => page.load(undefined, true),
    previous: page.previous, next: ready && page.hasMore ? () => page.load(undefined, true) : undefined }
}
