import { useEffect, useMemo, useRef, useState } from 'react'
import { CONVERSATION_TREE_DEFAULT_LIMIT, CoreRpcError, type ConversationSummary, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow } from '@helmx/protocol/browser'
import { isAbortError } from '../request-manager.js'
import { errorText } from '../error-text.js'
import { useHelmxExternalStore, useHelmxSelector, useStoreActions } from '../store-context.js'
import { useStableCallback } from '../use-stable-callback.js'
import { obsoleteRow, pageMatches, querySummaries, readCatalog, ROWS_CHANGED, rowsChanged, type Catalog, type QueryRow } from './conversation-query.js'

export type ConversationQuery = Omit<ConversationTreeQuery, 'groupKey' | 'groupsOnly' | 'rowsRevision' | 'selectionOnly' | 'metadataOffset' | 'metadataRevision' | 'after' | 'before' | 'anchorRowId'>
export type QueryPosition = { groupKey: string; index: number; id?: number }
type Location = QueryPosition & { id: number }
type Anchor = Location & { offset: number; neighbors?: readonly Location[] }
type ReadingWindow = { visible: readonly QueryPosition[]; pinned: readonly QueryPosition[]; anchor?: Anchor }
const EMPTY_WINDOW: ReadingWindow = { visible: [], pinned: [] }
const EXPANDED = new Set<string>()
type Cursor = Pick<ConversationTreeQuery, 'after' | 'before' | 'anchorRowId' | 'limit'>
type Segment = {
  start: number
  slots: { id: number; estimate: number; disabled?: boolean }[]
  cursor: Cursor
  previousCursor?: string
  nextCursor?: string
  rows?: QueryRow[]
  stale?: boolean
  used: number
}
export type GroupPage = { segments: Segment[]; end: number; nextCursor?: string }
type Request = Cursor & { groupKey?: string; start?: number; restore?: Anchor; invalidation: object; previous?: Request; metadataOffset?: number }
type State = {
  query?: ConversationQuery
  day?: number
  bootId: string | null
  session: number
  result?: Catalog
  invalidation: object
  pages: ReadonlyMap<string, GroupPage>
  restore?: Anchor
  restored?: Anchor
  clock: number
  current?: Request
  pending?: Request
  restarted?: boolean
  opening?: string
  failed?: { request: Request; message: string }
}

type Options = {
  day?: number
  invalidation: object
  singlePage?: boolean
  collapsed?: ReadonlySet<string>
  delay?: number
  window?: { budget: number; slot(row: ConversationTreeRow): Segment['slots'][number] }
}
const scope = (input?: ConversationQuery) => input && JSON.stringify([input.bucket, input.source, input.q, input.profileId, input.nodeId, input.project, input.scope])
const segmentEnd = (segment: Segment) => segment.start + segment.slots.length
const segmentAt = (group: GroupPage | undefined, index: number) => group?.segments.find(s => s.start <= index && index < segmentEnd(s))

function restart(state: State, invalidation: object, anchor?: Anchor, message = ROWS_CHANGED): State {
  const request = { invalidation }
  const cleared = { ...state, current: undefined, result: undefined, pages: new Map(), restore: state.restore ?? anchor, restored: undefined, failed: undefined }
  return state.restarted ? { ...cleared, pending: undefined, failed: { request, message } }
    : { ...cleared, restarted: true, pending: request }
}

function receiveCatalog(state: State, result: Catalog, invalidation: object, anchor?: Anchor): State {
  const previous = state.result
  const same = previous?.bootId === result.bootId && previous.rowsRevision === result.rowsRevision
  const pages = new Map<string, GroupPage>()
  // Cursors are bound to the complete row order. Only a projection change can reuse positions.
  if (same) {
    const revisions = new Map(previous.groups.map(g => [g.key, g.projectionRevision]))
    for (const { key, projectionRevision } of result.groups) {
      const group = state.pages.get(key)
      if (group) pages.set(key, projectionRevision && revisions.get(key) === projectionRevision ? group
        : { ...group, segments: group.segments.map(segment => ({ ...segment, stale: true })) })
    }
  }
  const restore = result.groups.length ? state.restore ?? (previous && !same ? anchor : undefined) : undefined
  return { ...state, invalidation, pages, result, restore, restored: same ? state.restored : undefined,
    pending: restore && { anchorRowId: restore.id, restore, invalidation } }
}

function trim(pages: Map<string, GroupPage>, keep: Segment, { visible, pinned }: ReadingWindow, budget: number) {
  const protectedSegments = new Set([keep, ...[...visible, ...pinned].map(({ groupKey, index }) => segmentAt(pages.get(groupKey), index))])
  const hot = [...pages].flatMap(([key, group]) => group.segments.flatMap(segment => segment.rows ? [{ key, segment }] : []))
  let size = hot.reduce((total, { segment }) => total + segment.rows!.length, 0)
  for (const { key, segment } of hot.sort((a, b) => a.segment.used - b.segment.used)) {
    if (size <= budget) break
    if (protectedSegments.has(segment)) continue
    const group = pages.get(key)!
    pages.set(key, { ...group, segments: group.segments.map(s => s === segment ? { ...s, rows: undefined } : s) })
    size -= segment.rows!.length
  }
}

function receive(state: State, request: Request, reply: ConversationTreeQueryResult, reading: ReadingWindow, window: Options['window'], singlePage?: boolean): State {
  const { page, seq, ...metadata } = reply
  const { anchor } = reading
  if (state.result && state.result.seq > seq) return { ...state, pending: undefined, failed: { request, message: 'conversation_query_stale_page' } }
  if (request.metadataOffset && state.result) {
    if (page || metadata.metadataRevision !== state.result.metadataRevision || !metadata.groups.length ||
        metadata.nextMetadataOffset !== undefined && metadata.nextMetadataOffset <= request.metadataOffset) return restart(state, request.invalidation)
    return { ...state, result: { ...metadata, seq, groups: [...state.result.groups, ...metadata.groups] },
      pending: { ...request, metadataOffset: undefined, groupKey: metadata.groups[0]!.key, start: 0 } }
  }
  if (!request.groupKey && !request.restore) {
    state = receiveCatalog(state, { ...metadata, seq }, request.invalidation, anchor)
    if (!page) return state
  }
  const groupKey = request.groupKey ?? page?.groupKey
  const start = request.start ?? page?.startIndex
  if (!state.result || !page || groupKey === undefined || start === undefined) return restart(state, request.invalidation, anchor)
  if (!pageMatches(reply, state.result, groupKey, start, singlePage ? 'replace' : request.restore ? 'anchor' : 'append')) {
    const actual = reply.groups.find(g => g.key === groupKey)
    if (!state.restarted && !request.restore && actual && state.result.groups.find(g => g.key === groupKey)?.projectionRevision !== actual.projectionRevision) {
      return { ...state, restarted: true, pending: { invalidation: request.invalidation } }
    }
    return restart(state, request.invalidation, anchor)
  }
  const { rows, previousCursor, nextCursor } = page
  const end = start + rows.length
  const group = singlePage ? undefined : state.pages.get(groupKey)
  const replaced = segmentAt(group, start)
  const anchoredIndex = request.restore && rows.findIndex(row => row.rowId === request.restore?.id)
  if (anchoredIndex === -1 || replaced && (replaced.start !== start || replaced.slots.length !== rows.length || rows.some((row, i) => row.rowId !== replaced.slots[i]?.id))) {
    return restart(state, request.invalidation, anchor)
  }
  const clock = state.clock + 1
  const segment: Segment = {
    start, previousCursor, nextCursor, used: clock,
    cursor: { after: request.after, before: request.before, anchorRowId: request.anchorRowId, limit: request.limit },
    rows: rows.map(row => ({ row, seq })), slots: rows.map(row => window?.slot(row) ?? { id: row.rowId, estimate: 0 }),
  }
  const segments = [...(group?.segments ?? []).filter(s => s !== replaced), segment].sort((a, b) => a.start - b.start)
  const pages = new Map(singlePage ? undefined : state.pages)
  pages.set(groupKey, { segments, end: Math.max(group?.end ?? 0, end), nextCursor: end < (group?.end ?? 0) ? group?.nextCursor : nextCursor })
  if (window) trim(pages, segment, reading, window.budget)
  const restored = request.restore && anchoredIndex !== undefined ? { ...request.restore, groupKey, index: start + anchoredIndex } : state.restored
  const current = singlePage ? { ...request, groupKey, start } : undefined
  return { ...state, pages, current, clock, restored, restore: undefined, result: { ...state.result, seq }, pending: undefined }
}

function reread(group: GroupPage, index: number, limit: number) {
  const segment = segmentAt(group, index)
  if (segment) return !segment.rows || segment.stale ? { ...segment.cursor, start: segment.start } : undefined
  const right = group.segments.find(s => s.start > index)
  const left = group.segments.findLast(s => segmentEnd(s) <= index)
  const start = left ? segmentEnd(left) : 0
  const end = right?.start ?? group.end
  const size = Math.min(end - start, limit)
  if (right && end - index < index - start) return { before: right.previousCursor, start: end - size, limit: size }
  return { after: left?.nextCursor, start, limit: size }
}

function changedCandidate({ row: { root } }: QueryRow, live: ConversationSummary | undefined) {
  return live && live.stateChangeSeq >= root.stateChangeSeq && (live.title !== root.title || live.hasGroupMembership !== root.hasGroupMembership ||
    live.pinned !== root.pinned || live.parentConversationId !== root.parentConversationId || (live.ownedBy ?? 'human') !== root.ownedBy ||
    live.tags.length !== root.tags.length || live.tags.some((tag, index) => tag !== root.tags[index]))
}

// Each mounted view owns its positions. Only the transport shares concurrent reads.
export function useConversationQuery(query: ConversationQuery | undefined, { day, invalidation, collapsed = EXPANDED, delay, window, singlePage }: Options) {
  const store = useHelmxExternalStore()!
  const { queryConversationTrees: read } = useStoreActions()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const session = useHelmxSelector(() => store.requests.sessionEpoch)
  const reading = useRef(EMPTY_WINDOW)
  const [requestedWindow, setRequestedWindow] = useState(EMPTY_WINDOW)
  const initialState = (restore?: Anchor): State => ({ query, day, bootId, session, invalidation, pages: new Map(), clock: 0, restore, pending: query && { invalidation } })
  const [state, setState] = useState(() => initialState())
  const { pending, failed, result, pages } = state
  const scopeKey = scope(query)
  if (state.query !== query || state.day !== day || state.bootId !== bootId || state.session !== session) {
    setState(initialState(query && state.bootId === bootId && scope(state.query) === scopeKey ? reading.current.anchor : undefined))
    setRequestedWindow(EMPTY_WINDOW)
  }
  useEffect(() => { if (!state.restore) reading.current = EMPTY_WINDOW }, [scopeKey, bootId])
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
    const same = (a: readonly QueryPosition[], b: readonly QueryPosition[]) => a.length === b.length &&
      a.every(({ groupKey, index }, i) => b[i]?.groupKey === groupKey && b[i]?.index === index)
    setRequestedWindow(prev => !missing ? EMPTY_WINDOW : same(prev.visible, next.visible) && same(prev.pinned, next.pinned) ? prev : next)
  })
  const hotRows = useMemo(() => [...pages.values()].flatMap(group => group.segments.flatMap(segment => segment.rows ?? [])), [pages])
  const evidence = useHelmxSelector(() => store.getConversationQueryEvidenceVersion())
  // Observe only candidate fields. This also covers updates between the HTTP read and React commit.
  const changed = useHelmxSelector(s => singlePage && hotRows.some(item => changedCandidate(item, s.summaryById.get(item.row.root.id))))
  const obsolete = useMemo(() => changed || !!result && hotRows.some(row => obsoleteRow(store, row, result.bootId)), [store, evidence, result, hotRows, changed])
  const revision = result?.rowsRevision
  useEffect(() => {
    if (!query || !pending || state.query !== query) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, before, anchorRowId, limit, metadataOffset } = pending
    const run = async () => {
      try {
        const reply = metadataOffset ? await read({ ...query, groupsOnly: true, rowsRevision: revision, metadataOffset, metadataRevision: result?.metadataRevision }, signal)
          : groupKey || anchorRowId ? await read({ ...query, groupKey, after, before, anchorRowId, rowsRevision: revision, limit: limit ?? query.limit }, signal)
          : window ? await readCatalog(read, query, signal) : await read(query, signal)
        if (signal.aborted) return
        if (query.recentQuiet && reply.page && (reply.page.groupKey !== 'bucket:quiet' || reply.page.startIndex || reply.page.previousCursor || reply.page.nextCursor ||
          reply.page.rows.some(({ root, bucket, tracking }) => bucket !== 'quiet' || root.pinned || tracking === 'open'))) throw rowsChanged()
        const current = reading.current
        setState(prev => prev.pending === pending ? receive(prev, pending, reply, current, window, singlePage) : prev)
      } catch (error) {
        if (signal.aborted) return
        const changed = error instanceof CoreRpcError && [ROWS_CHANGED, 'conversation_query_catalog_changed', 'conversation_query_metadata_changed'].includes(error.code)
        const missingAnchor = pending.restore && error instanceof CoreRpcError && error.status === 404
        const anchor = reading.current.anchor
        const [neighbor, ...neighbors] = pending.restore?.neighbors ?? []
        if (missingAnchor && !neighbor) reading.current = EMPTY_WINDOW
        setState(prev => {
          if (prev.pending !== pending) return prev
          if (missingAnchor) {
            const restore = neighbor && { ...neighbor, offset: 0, neighbors }
            return { ...prev, restore, pending: restore && { ...pending, restore, anchorRowId: restore.id } }
          }
          if (changed || isAbortError(error)) return restart(prev, pending.invalidation, anchor, errorText(error) || ROWS_CHANGED)
          return { ...prev, pending: undefined, failed: { request: pending, message: errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'conversation_query_failed') } }
        })
      }
    }
    const timer = delay && !groupKey && !state.restarted ? setTimeout(run, delay) : undefined
    if (!timer) void run()
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, pending, state.query, state.restarted, read, revision, delay, window, singlePage, result?.metadataRevision])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const first = state.current ? expanded?.findIndex(g => g.key === state.current?.groupKey) ?? 0 : 0
  const next = expanded?.find(({ key }, index) => index >= first && (!pages.has(key) || pages.get(key)?.nextCursor))
  const moreGroups = singlePage && !next && result?.nextMetadataOffset && result.groups.reduce((sum, g) => sum + g.count, 0) < result.counts[query?.bucket ?? 'all']
  const initial = query?.bucket === 'archived' ? (!expanded?.some(({ key }) => pages.has(key)) ? expanded?.[0] : undefined)
    : expanded?.slice(0, 8).find(({ key }) => !pages.has(key))
  const error = failed && (!failed.request.groupKey || !collapsed.has(failed.request.groupKey)) ? failed : undefined
  const load = useStableCallback((groupKey?: string, manual = false) => {
    setState(prev => {
      if (prev.pending) return prev
      if (error && (!groupKey || error.request.groupKey === groupKey)) return { ...prev, failed: undefined, pending: error.request, restarted: false }
      const key = groupKey ?? next?.key
      if (!key && moreGroups) return { ...prev, pending: { metadataOffset: prev.result?.nextMetadataOffset, previous: prev.current, invalidation } }
      if (!key || !prev.result?.groups.some(group => group.key === key)) return prev
      const page = prev.pages.get(key)
      if (page && !page.nextCursor) return prev
      return { ...prev, failed: undefined, restarted: manual ? false : prev.restarted, opening: prev.opening === key ? undefined : prev.opening,
        pending: { groupKey: key, start: page?.end ?? 0, after: page?.nextCursor, invalidation, previous: prev.current } }
    })
  })
  useEffect(() => {
    if (!query) return
    if (obsolete) {
      const anchor = reading.current.anchor
      setState(prev => prev.result === result ? restart(prev, invalidation, anchor) : prev)
      return
    }
    if (pending || !result) return
    if (singlePage) {
      if (state.restarted) setState(prev => prev.result === result ? { ...prev, restarted: false } : prev)
      return
    }
    const opening = state.opening
    if (opening && error?.request.groupKey !== opening && expanded?.some(group => group.key === opening) && !pages.has(opening)) { load(opening); return }
    if (error) return
    if (state.invalidation !== invalidation) {
      setState(prev => prev.pending ? prev : { ...prev, restarted: false, failed: undefined, pending: { invalidation } })
      return
    }
    if (initial) { load(initial.key); return }
    const positions = [...reading.current.visible, ...reading.current.pinned]
    for (const [groupKey, group] of pages) for (const segment of group.segments) {
      if (segment.rows && segment.stale) positions.push({ groupKey, index: segment.start })
    }
    for (const { groupKey, index } of positions) {
      const group = pages.get(groupKey)
      if (!group || index >= group.end || collapsed.has(groupKey) && groupKey !== 'flat') continue
      const request = reread(group, index, query.limit ?? CONVERSATION_TREE_DEFAULT_LIMIT)
      if (!request) continue
      setState(prev => prev.pending ? prev : { ...prev, pending: { ...request, groupKey, invalidation } })
      break
    }
  }, [query, pending, error, state.invalidation, state.opening, invalidation, expanded, initial, pages, load, obsolete, result, requestedWindow, collapsed, singlePage, state.restarted])

  const loadedCount = useMemo(() => [...pages.values()].reduce((sum, group) => sum + group.segments.reduce((count, s) => count + s.slots.length, 0), 0), [pages])
  const live = store.getState().summaryById
  const seq = store.getLiveState().seq
  const latest = useMemo(() => querySummaries(live, seq), [live, seq])
  return { result: obsolete ? undefined : result, latest, pages, hotRows, load, onWindowChange, restored: state.restored, loadedCount,
    openGroup: (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key, restarted: false }),
    refresh: () => setState(initialState(reading.current.anchor)), loading: !!pending || obsolete,
    initialLoading: (!result || !!initial || !!state.restore || obsolete) && !error,
    previous: !pending && state.current?.previous ? () => setState(prev => prev === state ? { ...prev, pending: prev.current?.previous, failed: undefined } : prev) : undefined,
    error: error?.message, hasMore: !!next || !!error || !!moreGroups, nextKey: next?.key }
}

// Pickers keep only their current page and the cursors needed to go back.
export function useConversationPage(query: ConversationQuery | undefined) {
  const page = useConversationQuery(query, { invalidation: query ?? EMPTY_WINDOW, singlePage: true })
  const ready = !!query && !page.loading && !page.error
  const rows = useMemo(() => ready ? page.hotRows.map(item => item.row) : undefined, [ready, page.hotRows])
  return { rows, pending: !!query && page.loading, error: page.error, retry: () => page.load(undefined, true),
    previous: page.previous, next: ready && page.hasMore ? () => page.load(undefined, true) : undefined }
}
