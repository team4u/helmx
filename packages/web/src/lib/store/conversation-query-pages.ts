import { CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow } from '@helmx/protocol/browser'
import { pageMatches, ROWS_CHANGED, type Catalog, type QueryRow } from './conversation-query.js'

export type ConversationQuery = Omit<ConversationTreeQuery, 'groupKey' | 'groupsOnly' | 'rowsRevision' | 'selectionOnly' | 'metadataOffset' | 'metadataRevision' | 'after' | 'before' | 'anchorRowId'>
export type QueryPosition = { groupKey: string; index: number; id?: number }
type Location = QueryPosition & { id: number }
type Anchor = Location & { offset: number; neighbors?: readonly Location[] }
export type ReadingWindow = { visible: readonly QueryPosition[]; pinned: readonly QueryPosition[]; anchor?: Anchor }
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
export type PageRequest = Cursor & { groupKey?: string; start?: number; restore?: Anchor; version: number; previous?: PageRequest; metadataOffset?: number }
export type QueryState = {
  query?: ConversationQuery
  day?: number
  bootId: string | null
  session: number
  result?: Catalog
  syncedVersion?: number
  pages: ReadonlyMap<string, GroupPage>
  restore?: Anchor
  restored?: Anchor
  clock: number
  current?: PageRequest
  pending?: PageRequest
  attempts: number
  restarted?: boolean
  opening?: string
  failed?: { request: PageRequest; message: string; permanent?: boolean }
}

export type QueryOptions = {
  day?: number
  active?: boolean
  singlePage?: boolean
  collapsed?: ReadonlySet<string>
  delay?: number
  window?: { budget: number; slot(row: ConversationTreeRow): Segment['slots'][number] }
}
export const scope = (input?: ConversationQuery) => input && JSON.stringify([input.bucket, input.source, input.q, input.profileId, input.nodeId, input.project, input.scope])
const segmentEnd = (segment: Segment) => segment.start + segment.slots.length
export const segmentAt = (group: GroupPage | undefined, index: number) => group?.segments.find(s => s.start <= index && index < segmentEnd(s))

export function restart(state: QueryState, version: number, anchor?: Anchor, message = ROWS_CHANGED): QueryState {
  const request = { version }
  const cleared = { ...state, current: undefined, result: undefined, pages: new Map(), restore: state.restore ?? anchor, restored: undefined, failed: undefined }
  return state.restarted ? { ...cleared, pending: undefined, failed: { request, message } }
    : { ...cleared, restarted: true, pending: request }
}

function receiveCatalog(state: QueryState, result: Catalog, version: number, anchor?: Anchor): QueryState {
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
  return { ...state, syncedVersion: version, pages, result, restore, restored: same ? state.restored : undefined,
    pending: restore && { anchorRowId: restore.id, restore, version } }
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

export function receive(state: QueryState, request: PageRequest, reply: ConversationTreeQueryResult, reading: ReadingWindow, window: QueryOptions['window'], singlePage?: boolean): QueryState {
  const { page, seq, ...metadata } = reply
  const { anchor } = reading
  if (state.result && state.result.seq > seq) return { ...state, pending: undefined, failed: { request, message: 'conversation_query_stale_page' } }
  if (request.metadataOffset && state.result) {
    if (page || metadata.metadataRevision !== state.result.metadataRevision || !metadata.groups.length ||
        metadata.nextMetadataOffset !== undefined && metadata.nextMetadataOffset <= request.metadataOffset) return restart(state, request.version)
    return { ...state, result: { ...metadata, seq, groups: [...state.result.groups, ...metadata.groups] },
      pending: { ...request, metadataOffset: undefined, groupKey: metadata.groups[0]!.key, start: 0 } }
  }
  if (!request.groupKey && !request.restore) {
    state = receiveCatalog(state, { ...metadata, seq }, request.version, anchor)
    if (!page) return state
  }
  const groupKey = request.groupKey ?? page?.groupKey
  const start = request.start ?? page?.startIndex
  if (!state.result || !page || groupKey === undefined || start === undefined) return restart(state, request.version, anchor)
  if (!pageMatches(reply, state.result, groupKey, start, singlePage ? 'replace' : request.restore ? 'anchor' : 'append')) {
    const actual = reply.groups.find(g => g.key === groupKey)
    if (!state.restarted && !request.restore && actual && state.result.groups.find(g => g.key === groupKey)?.projectionRevision !== actual.projectionRevision) {
      return { ...state, restarted: true, pending: { version: request.version } }
    }
    return restart(state, request.version, anchor)
  }
  const { rows, previousCursor, nextCursor } = page
  const end = start + rows.length
  const group = singlePage ? undefined : state.pages.get(groupKey)
  const replaced = segmentAt(group, start)
  const anchoredIndex = request.restore && rows.findIndex(row => row.rowId === request.restore?.id)
  if (anchoredIndex === -1 || replaced && (replaced.start !== start || replaced.slots.length !== rows.length || rows.some((row, i) => row.rowId !== replaced.slots[i]?.id))) {
    return restart(state, request.version, anchor)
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
  return { ...state, pages, current, clock, restored, restore: undefined, result: { ...state.result, seq }, pending: undefined,
    syncedVersion: singlePage ? request.version : state.syncedVersion }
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

export function nextRead(state: QueryState, reading: ReadingWindow, collapsed: ReadonlySet<string>, initial?: string): PageRequest | undefined {
  const { pages, opening, syncedVersion } = state
  if (syncedVersion === undefined) return
  const key = opening && !collapsed.has(opening) && !pages.has(opening) && state.result?.groups.some(group => group.key === opening) ? opening : initial
  if (key) return { groupKey: key, start: 0, version: syncedVersion }
  const positions = [...reading.visible, ...reading.pinned]
  for (const [groupKey, group] of pages) for (const segment of group.segments) {
    if (segment.rows && segment.stale) positions.push({ groupKey, index: segment.start })
  }
  for (const { groupKey, index } of positions) {
    const group = pages.get(groupKey)
    if (!group || index >= group.end || collapsed.has(groupKey) && groupKey !== 'flat') continue
    const request = reread(group, index, state.query?.limit ?? CONVERSATION_TREE_DEFAULT_LIMIT)
    if (request) return { ...request, groupKey, version: syncedVersion }
  }
}
