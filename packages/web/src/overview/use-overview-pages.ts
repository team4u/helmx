import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_LIMIT, CoreRpcError,
  type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { OVERVIEW_HOT_ROW_BUDGET, overviewCardHeight, selectionRoot, type OverviewAnchor, type OverviewPosition, type OverviewSelectionRoot, type OverviewSlot } from './overview-window.js'

export type OverviewPageQuery = Pick<ConversationTreeQuery, 'bucket' | 'source' | 'q' | 'profileId' | 'nodeId' | 'project' |
  'scope' | 'groupBy' | 'locale' | 'timeZone' | 'viewedConversationIds' | 'limit'>
type OverviewPageRow = { row: ConversationTreeRow; seq: number }
type Cursor = Pick<ConversationTreeQuery, 'after' | 'before' | 'anchorRowId' | 'limit'>
type Segment = {
  start: number
  slots: readonly OverviewSlot[]
  cursor: Cursor
  previousCursor?: string
  nextCursor?: string
  rows?: readonly OverviewPageRow[]
  stale?: boolean
  used: number
}
type GroupPage = { segments: readonly Segment[]; end: number; nextCursor?: string }
type ReadingWindow = { visible: readonly OverviewPosition[]; pinned: readonly OverviewPosition[]; anchor?: OverviewAnchor }
const EMPTY_WINDOW: ReadingWindow = { visible: [], pinned: [] }
type OverviewOptions = NonNullable<ConversationTreeQueryResult['options']>
type OverviewMetadata = Pick<ConversationTreeQueryResult, 'bootId' | 'seq' | 'counts' | 'groups' | 'rowsRevision' | 'coverage' | 'options'>
type Bucket = keyof OverviewMetadata['counts']
type MetadataContinuation = { offset: number; revision: string; loaded: OverviewMetadata }
type PageRequest = Cursor & {
  groupKey?: string
  invalidation: object
  metadata?: MetadataContinuation
  rowsRevision?: string
  start?: number
  restore?: OverviewAnchor
}
type PageState = {
  query: OverviewPageQuery | undefined
  day?: number
  bootId: string | null
  result?: OverviewMetadata
  invalidation: object
  pages: ReadonlyMap<string, GroupPage>
  restore?: OverviewAnchor
  restored?: OverviewAnchor
  clock: number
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

function restartPages(state: PageState, invalidation: object, restore: OverviewAnchor | undefined, message = OVERVIEW_ROWS_CHANGED): PageState {
  const first = { invalidation }
  const cleared = { ...state, result: undefined, pages: new Map(), restore: state.restore ?? restore, restored: undefined, failed: undefined }
  return state.restarted ? failedRequest(cleared, first, message)
    : { ...cleared, restarted: true, pending: first }
}

function sameRows(reply: ConversationTreeQueryResult, expected: OverviewMetadata): boolean {
  return reply.bootId === expected.bootId && reply.rowsRevision === expected.rowsRevision &&
    (Object.keys(expected.counts) as Bucket[]).every(bucket => reply.counts[bucket] === expected.counts[bucket])
}

function pageMatches(reply: ConversationTreeQueryResult, expected: OverviewMetadata, key: string, startIndex: number, anchored = false): boolean {
  const group = expected.groups.find(group => group.key === key)
  const { page } = reply
  if (!page || !group) return false
  const { count } = group
  const end = startIndex + page.rows.length
  const returned = reply.groups.find(group => group.key === key)
  return sameRows(reply, expected) && (anchored || reply.groups.length === 1 && !!returned) &&
    (!returned || returned.kind === group.kind && returned.count === count &&
      returned.unreadRootCount === group.unreadRootCount && returned.projectionRevision === group.projectionRevision) &&
    page.groupKey === key && page.startIndex === startIndex && page.rows.length > 0 &&
    end <= count && !!page.nextCursor === (end < count) && !!page.previousCursor === (startIndex > 0)
}

function receiveMetadata(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, bucket: Bucket, anchor?: OverviewAnchor): PageState {
  const { bootId, seq, counts, nextMetadataOffset, metadataRevision, rowsRevision } = reply
  if (!reply.options || reply.page !== null) return failedRequest(state, request, 'conversation_query_invalid_catalog')
  const metadata = request.metadata
  const loaded = metadata?.loaded
  const revision = metadata?.revision ?? metadataRevision
  const groups = [...(loaded?.groups ?? []), ...reply.groups]
  if (loaded && (!sameRows(reply, loaded) || metadataRevision !== revision)) {
    return restartPages(state, request.invalidation, anchor)
  }
  const result: OverviewMetadata = {
    bootId, seq, counts, groups, rowsRevision, options: appendOptions(loaded?.options, reply.options),
    coverage: { ...reply.coverage, unavailableDirectories: [...(loaded?.coverage.unavailableDirectories ?? []), ...reply.coverage.unavailableDirectories] },
  }
  if (nextMetadataOffset !== undefined) {
    if (!revision || nextMetadataOffset <= (metadata?.offset ?? 0)) return restartPages(state, request.invalidation, anchor)
    return { ...state, pending: { ...request, metadata: { offset: nextMetadataOffset, revision, loaded: result } } }
  }
  if (groups.reduce((sum, group) => sum + group.count, 0) !== counts[bucket] || new Set(groups.map(group => group.key)).size !== groups.length) {
    return restartPages(state, request.invalidation, anchor)
  }
  const previous = state.result
  const keepPages = previous?.bootId === bootId && previous.rowsRevision === rowsRevision
  const previousGroups = new Map(previous?.groups.map(group => [group.key, group]))
  const pages = new Map<string, GroupPage>()
  if (previous?.bootId === bootId) for (const metadata of groups) {
    const { key, projectionRevision } = metadata
    const group = state.pages.get(key)
    const earlier = previousGroups.get(key)
    if (!group || !earlier) continue
    if (projectionRevision && earlier.projectionRevision === projectionRevision && earlier.count === metadata.count &&
        earlier.kind === metadata.kind && earlier.unreadRootCount === metadata.unreadRootCount) pages.set(key, group)
    else if (keepPages) pages.set(key, { ...group, segments: group.segments.map(segment => ({ ...segment, stale: true })) })
  }
  const restore = groups.length && (state.restore ?? (keepPages || !previous ? undefined : anchor)) || undefined
  // An unchanged group's positions remain valid even when another group changed the view revision.
  const retained = restore && segmentAt(pages.get(restore.groupKey), restore.index)
  const inPlace = restore && retained?.slots[restore.index - retained.start]?.id === restore.id
  return { ...state, invalidation: request.invalidation, pages, result, restore: inPlace ? undefined : restore,
    restored: inPlace ? restore : keepPages ? state.restored : undefined,
    pending: inPlace || restore?.id === undefined ? undefined : { anchorRowId: restore.id, restore, invalidation: request.invalidation, rowsRevision } }
}

const segmentEnd = (segment: Segment) => segment.start + segment.slots.length
const segmentAt = (group: GroupPage | undefined, index: number) => group?.segments.find(segment => segment.start <= index && index < segmentEnd(segment))

function trimHotRows(pages: Map<string, GroupPage>, keep: Segment, { visible, pinned }: ReadingWindow) {
  const protectedSegments = new Set([keep, ...[...visible, ...pinned].map(({ groupKey, index }) => segmentAt(pages.get(groupKey), index))])
  const hot = [...pages].flatMap(([key, group]) => group.segments.flatMap(segment => segment.rows ? [{ key, segment }] : []))
  let size = hot.reduce((total, { segment }) => total + segment.rows!.length, 0)
  for (const { key, segment } of hot.sort((a, b) => a.segment.used - b.segment.used)) {
    if (size <= OVERVIEW_HOT_ROW_BUDGET) break
    if (protectedSegments.has(segment)) continue
    const group = pages.get(key)!
    pages.set(key, { ...group, segments: group.segments.map(candidate => candidate === segment ? { ...segment, rows: undefined } : candidate) })
    size -= segment.rows!.length
  }
}

function receivePage(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult, obsolete: boolean, window: ReadingWindow): PageState {
  const { bootId, seq, page } = reply
  const { anchor } = window
  if (obsolete || state.bootId && state.bootId !== bootId) return restartPages(state, request.invalidation, anchor)
  const previous = request.metadata?.loaded ?? state.result
  if (previous?.bootId === bootId && previous.seq > seq) return failedRequest(state, request, 'conversation_query_stale_page')
  if (request.start === undefined && !request.restore) return receiveMetadata(state, request, reply, state.query?.bucket ?? 'all', anchor)
  const groupKey = request.groupKey ?? page?.groupKey
  const start = request.start ?? page?.startIndex
  if (!state.result || !page || groupKey === undefined || start === undefined) return restartPages(state, request.invalidation, anchor)
  if (!pageMatches(reply, state.result, groupKey, start, !!request.restore)) {
    const expected = state.result.groups.find(group => group.key === groupKey)
    const actual = reply.groups.find(group => group.key === groupKey)
    if (!request.restore && !state.restarted && sameRows(reply, state.result) && expected && actual &&
        expected.projectionRevision !== actual.projectionRevision) {
      // A projection refresh preserves the slots and the grid's pending keyboard destination.
      return { ...state, restarted: true, pending: { invalidation: request.invalidation } }
    }
    return restartPages(state, request.invalidation, anchor)
  }
  const { rows, previousCursor, nextCursor } = page
  const end = start + rows.length
  const group = state.pages.get(groupKey)
  const replaced = segmentAt(group, start)
  if (replaced && (replaced.start !== start || replaced.slots.length !== rows.length || rows.some((row, index) => row.rowId !== replaced.slots[index]?.id))) {
    return restartPages(state, request.invalidation, anchor)
  }
  const anchoredIndex = request.restore && rows.findIndex(row => row.rowId === request.restore?.id)
  if (anchoredIndex === -1) return restartPages(state, request.invalidation, anchor)
  const clock = state.clock + 1
  const projectionRevision = state.result.groups.find(group => group.key === groupKey)?.projectionRevision
  const segment: Segment = {
    start, previousCursor, nextCursor, used: clock,
    cursor: { after: request.after, before: request.before, anchorRowId: request.anchorRowId, limit: request.limit },
    rows: rows.map(row => ({ row, seq })),
    slots: rows.map(row => ({ id: row.rowId, estimate: overviewCardHeight(row.bucket, !!row.childMatch), selection: selectionRoot(row, seq, groupKey, projectionRevision) })),
  }
  const segments = [...(group?.segments ?? []).filter(candidate => candidate !== replaced), segment].sort((a, b) => a.start - b.start)
  const pages = new Map(state.pages)
  pages.set(groupKey, { segments, end: Math.max(group?.end ?? 0, end), nextCursor: end < (group?.end ?? 0) ? group?.nextCursor : nextCursor })
  trimHotRows(pages, segment, window)
  const restored = request.restore && anchoredIndex !== undefined ? { ...request.restore, groupKey, index: start + anchoredIndex } : state.restored
  return { ...state, pages, clock, restored, restore: undefined, result: { ...state.result, seq }, pending: undefined }
}

function reread(group: GroupPage, index: number, limit: number): Cursor & { start: number } | undefined {
  const segment = segmentAt(group, index)
  if (segment) return !segment.rows || segment.stale ? { ...segment.cursor, start: segment.start } : undefined
  const right = group.segments.find(candidate => candidate.start > index)
  const left = group.segments.findLast(candidate => segmentEnd(candidate) <= index)
  const start = left ? segmentEnd(left) : 0
  const end = right?.start ?? group.end
  const size = Math.min(end - start, limit)
  if (right && end - index < index - start) return { before: right.previousCursor, start: end - size, limit: size }
  return { after: left?.nextCursor, start, limit: size }
}

function selectionPrefix(group: GroupPage | undefined) {
  let end = 0
  let after: string | undefined
  const roots: OverviewSelectionRoot[] = []
  for (const segment of group?.segments ?? []) {
    if (segment.start !== end || segment.stale) break
    for (const slot of segment.slots) if (slot.selection) roots.push(slot.selection)
    end = segmentEnd(segment)
    after = segment.nextCursor
  }
  return { end, after, roots }
}

// A query owns the ordered positions. Only the segments near the reader keep wire rows.
export function useOverviewPages(query: OverviewPageQuery | undefined, day: number | undefined, invalidation: object, collapsed: ReadonlySet<string>) {
  const store = useHelmxExternalStore()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const obsoleteRoot = useCallback(({ root, seq }: OverviewSelectionRoot, bootId: string) =>
    store?.isConversationQueryRowObsolete(root.id, { bootId, seq }) === true, [store])
  const obsoleteRow = useCallback(({ row, seq }: OverviewPageRow, bootId: string) =>
    [row.root.id, row.targetConversationId, row.representative.id, row.activeSourceId, row.waitingConversationId, ...row.ancestorPath.map(parent => parent.id)]
      .some(id => id !== undefined && store?.isConversationQueryRowObsolete(id, { bootId, seq }) === true), [store])
  const reading = useRef(EMPTY_WINDOW)
  const [requestedWindow, setRequestedWindow] = useState(EMPTY_WINDOW)
  const onWindowChange = useStableCallback((next: ReadingWindow) => {
    if (next.anchor && (next.anchor.index > 0 || next.anchor.offset > 0 || next.anchor.groupKey !== result?.groups[0]?.key)) {
      const neighbors = next.visible.flatMap(position => position.id !== undefined && position.id !== next.anchor?.id
        ? [{ ...position, id: position.id }] : []).slice(0, 4)
      reading.current = { ...next, anchor: { ...next.anchor, neighbors } }
    } else {
      reading.current = { ...next, anchor: next.anchor ? undefined : reading.current.anchor }
    }
    // Scrolling inside hot pages only updates the eviction and reading anchors.
    const needsRead = [...next.visible, ...next.pinned].some(({ groupKey, index }) => {
      const group = pages.get(groupKey)
      if (!group || index >= group.end) return false
      const segment = segmentAt(group, index)
      return !segment?.rows || segment.stale
    })
    if (!needsRead) {
      if (requestedWindow !== EMPTY_WINDOW) setRequestedWindow(EMPTY_WINDOW)
      return
    }
    const samePositions = (a: readonly OverviewPosition[], b: readonly OverviewPosition[]) => a.length === b.length &&
      a.every(({ groupKey, index }, i) => b[i]?.groupKey === groupKey && b[i]?.index === index)
    setRequestedWindow(previous => samePositions(previous.visible, next.visible) && samePositions(previous.pinned, next.pinned) ? previous : next)
  })
  const initialState = (restore?: OverviewAnchor): PageState => ({
    query, day, bootId, invalidation, pages: new Map(), clock: 0, restore, pending: query && { invalidation },
  })
  const [state, setState] = useState(() => initialState())
  const { pending, failed, result, pages } = state
  // Grouping can change independently of the matched conversations.
  const scope = (input: OverviewPageQuery | undefined) => input && JSON.stringify([input.bucket, input.source, input.q, input.profileId, input.nodeId, input.project, input.scope])
  const scopeKey = scope(query)
  if (state.query !== query || state.day !== day || state.bootId !== bootId) {
    setState(initialState(query && state.bootId === bootId && scope(state.query) === scopeKey ? reading.current.anchor : undefined))
    setRequestedWindow(EMPTY_WINDOW)
  }
  useEffect(() => { if (!state.restore) reading.current = EMPTY_WINDOW }, [scopeKey, bootId])
  const hotRows = useMemo(() => [...pages.values()].flatMap(group => group.segments.flatMap(segment => segment.rows ?? [])), [pages])
  const evidenceVersion = useHelmxSelector(() => store?.getConversationQueryEvidenceVersion())
  const obsolete = useMemo(() => !!result && hotRows.some(row => obsoleteRow(row, result.bootId)), [evidenceVersion, result, hotRows, obsoleteRow])
  useEffect(() => {
    if (!query || !pending || state.query !== query) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, before, anchorRowId, metadata, rowsRevision, limit } = pending
    const input = groupKey !== undefined || anchorRowId !== undefined
      ? { ...query, groupKey, after, before, anchorRowId, rowsRevision, limit: limit ?? query.limit }
      : { ...query, groupsOnly: true, metadataOffset: metadata?.offset, metadataRevision: metadata?.revision, rowsRevision: metadata?.loaded.rowsRevision }
    void readPage(input, signal).then(reply => {
      if (signal.aborted) return
      const obsolete = reply.page?.rows.some(row => obsoleteRow({ row, seq: reply.seq }, reply.bootId)) ?? false
      const current = reading.current
      setState(prev => prev.pending === pending ? receivePage(prev, pending, reply, obsolete, current) : prev)
    }).catch((error: unknown) => {
      if (signal.aborted) return
      const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'conversation_query_failed')
      const changed = error instanceof CoreRpcError && (error.code === OVERVIEW_ROWS_CHANGED || error.code === 'conversation_query_metadata_changed')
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
        return changed ? restartPages(prev, pending.invalidation, anchor, error.code) : failedRequest(prev, pending, message)
      })
    })
    return () => controller.abort()
  }, [query, pending, obsoleteRow, state.query])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const next = expanded?.find(({ key }) => !pages.has(key) || pages.get(key)?.nextCursor)
  // Seed small status sections on entry. Slots survive eviction, so seeding never refetches an old group.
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
        pending: { groupKey: key, start: page?.end ?? 0, after: page?.nextCursor, invalidation, rowsRevision: prev.result.rowsRevision } }
    })
  })
  const openGroup = (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key, restarted: false })

  useEffect(() => {
    if (!query) return
    if (obsolete) {
      const anchor = reading.current.anchor
      setState(prev => prev.result === result ? restartPages(prev, invalidation, anchor) : prev)
      return
    }
    if (pending || !result) return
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
      setState(prev => prev.pending ? prev : { ...prev, pending: { ...request, groupKey, invalidation, rowsRevision: result.rowsRevision } })
      break
    }
  }, [query, pending, error, state.invalidation, state.opening, invalidation, expanded, initial, pages, load, obsolete, result, requestedWindow, collapsed])

  const staleView = () => {
    if (!result || obsolete || (store && store.getAuthSlice().kernelBootId !== bootId)) return true
    return store?.getConversationQueryEvidenceVersion() !== evidenceVersion && hotRows.some(row => obsoleteRow(row, result.bootId))
  }
  const readRemaining = async (keys: readonly string[], signal: AbortSignal) => {
    if (!query || !result || staleView()) throw rowsChanged()
    const additions = new Map<string, OverviewSelectionRoot[]>()
    let seq = result.seq
    for (const groupKey of keys) {
      const projectionRevision = result.groups.find(group => group.key === groupKey)?.projectionRevision
      let { end: index, after, roots } = selectionPrefix(pages.get(groupKey))
      // Selection reads finish in server order and never warm the card cache.
      while (!index || after) {
        const reply = await readPage({ ...query, groupKey, after, rowsRevision: result.rowsRevision, limit: CONVERSATION_TREE_MAX_LIMIT }, signal)
        signal.throwIfAborted()
        if (reply.seq < seq || !pageMatches(reply, result, groupKey, index)) throw rowsChanged()
        const page = reply.page!
        for (const row of page.rows) {
          if (obsoleteRow({ row, seq: reply.seq }, result.bootId)) throw rowsChanged()
          const root = selectionRoot(row, reply.seq, groupKey, projectionRevision)
          if (root) roots.push(root)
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
    const selectedGroups = new Map<string, string | undefined>()
    for (const { groupKey, projectionRevision } of selectedRoots) {
      if (selectedGroups.has(groupKey) && selectedGroups.get(groupKey) !== projectionRevision) throw rowsChanged()
      selectedGroups.set(groupKey, projectionRevision)
    }
    let metadataRevision: string | undefined
    let metadataOffset: number | undefined
    let seq = result.seq
    do {
      const reply = await readPage({ ...query, groupsOnly: true, includeOptions: false, rowsRevision: result.rowsRevision, metadataOffset, metadataRevision }, signal)
      signal.throwIfAborted()
      if (reply.seq < seq || !sameRows(reply, result) || metadataRevision !== undefined && reply.metadataRevision !== metadataRevision) throw rowsChanged()
      seq = reply.seq
      for (const { key, projectionRevision } of reply.groups) if (selectedGroups.has(key)) {
        if (selectedGroups.get(key) !== projectionRevision) throw rowsChanged()
        selectedGroups.delete(key)
      }
      if (reply.nextMetadataOffset !== undefined && (!reply.metadataRevision || reply.nextMetadataOffset <= (metadataOffset ?? 0))) throw rowsChanged()
      metadataRevision = reply.metadataRevision
      metadataOffset = reply.nextMetadataOffset
    } while (selectedGroups.size && metadataOffset !== undefined)
    if (selectedGroups.size || staleView() || selectedRoots.some(root => obsoleteRoot(root, result.bootId))) throw rowsChanged()
  }
  const refresh = () => {
    const anchor = reading.current.anchor
    setState(prev => ({ ...restartPages({ ...prev, restarted: false }, invalidation, anchor), restarted: false }))
  }
  const selectionGroups = useMemo(() => new Map([...pages].map(([key, group]) => {
    const prefix = selectionPrefix(group)
    return [key, {
      roots: group.segments.flatMap(segment => segment.slots.flatMap(slot => slot.selection ?? [])),
      complete: !group.nextCursor && prefix.end === group.end,
    }]
  })), [pages])
  const loadedCount = useMemo(() => [...pages.values()].reduce((sum, group) => sum + group.segments.reduce((count, segment) => count + segment.slots.length, 0), 0), [pages])
  return { result: obsolete ? undefined : result, pages, hotRows, selectionGroups, load, openGroup, onWindowChange,
    restored: state.restored, loadedCount, loading: !!pending || obsolete,
    initialLoading: (!result || !!initial || !!state.restore || obsolete) && !error,
    error: error?.message, hasMore: !!next || !!error, nextKey: next?.key, readRemaining, verifySelection, refresh }
}
