import {
  CoreRpcError, type ConversationListPage, type ConversationListQuery, type ConversationSummary,
  type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import { coreRpc } from '../api.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { sseClientTimings } from '../live-state.js'

export const ROWS_CHANGED = 'conversation_query_rows_changed'
export const rowsChanged = () => new CoreRpcError(ROWS_CHANGED, ROWS_CHANGED, 409)
export type QueryRow = { row: ConversationTreeRow; seq: number; stale?: boolean }
export type Catalog = Omit<ConversationTreeQueryResult, 'page'>

export function obsoleteRow(store: HelmxExternalStore, { row, seq }: QueryRow, bootId: string) {
  return [row.rowId, row.root.id, row.targetConversationId, row.representative.id, row.activeSourceId, row.waitingConversationId,
    ...row.ancestorPath.map(parent => parent.id)].some(id => id !== undefined && store.isConversationQueryRowObsolete(id, { bootId, seq }))
}

export function querySummaries(live: ReadonlyMap<number, ConversationSummary>, liveSeq: number) {
  return (wire: ConversationSummary, seq: number, retained?: ReadonlyMap<number, ConversationSummary>) => {
    const current = live.get(wire.id) ?? retained?.get(wire.id)
    return current && (current.stateChangeSeq > wire.stateChangeSeq || current.stateChangeSeq === wire.stateChangeSeq && liveSeq >= seq) ? current : wire
  }
}

export function conversationReads(store: HelmxExternalStore) {
  const listeners = new Set<() => void>()
  let wakeVersion = 0
  const wake = () => {
    if (!document.hidden) {
      wakeVersion = store.getState().conversationQueryVersion + 1
      store.commit({ conversationQueryVersion: wakeVersion })
    }
    for (const notify of listeners) notify()
  }
  const restore = (event: PageTransitionEvent) => { if (event.persisted) wake() }
  let verification = 0
  const key = (operation: string, query: unknown) => JSON.stringify([operation, store.getLiveState().seq, query])
  async function list(input: ConversationListQuery, signal: AbortSignal) {
    const reply = await store.requests.read(key('list', input), signal, shared => coreRpc.call('conversations.list', input, { signal: shared }))
    if (!Array.isArray(reply?.conversations)) throw new CoreRpcError('invalid_response', 'Expected a conversation list page', 502)
    return reply
  }
  return {
    getConversationWakeVersion: () => document.hidden ? -1 : wakeVersion,
    subscribeConversationVisibility(notify: () => void) {
      if (!listeners.size) {
        document.addEventListener('visibilitychange', wake)
        window.addEventListener('online', wake)
        window.addEventListener('pageshow', restore)
      }
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
        if (listeners.size) return
        document.removeEventListener('visibilitychange', wake)
        window.removeEventListener('online', wake)
        window.removeEventListener('pageshow', restore)
      }
    },
    queryConversationList: async (input: ConversationListQuery, signal: AbortSignal, previous?: ConversationListPage) => {
      if (previous && input.limit) {
        const limit = input.limit - previous.conversations.length
        if (!previous.nextCursor || limit <= 0) return previous
        if (previous.revision) {
          const next = await list({ ...input, cursor: previous.nextCursor, limit }, signal)
          if (next.revision === previous.revision) return { ...next, conversations: [...previous.conversations, ...next.conversations] }
        }
      }
      return list(input, signal)
    },
    queryConversationTrees: async (input: ConversationTreeQuery, signal: AbortSignal, fresh = false) => {
      // Each write must observe a request started after its own confirmation, even across split views.
      const request = fresh ? `verify:${++verification}` : key('tree', [store.getState().conversationQueryVersion, input])
      // A half-open connection must not hold the shared read across every subsequent invalidation.
      const reply = await store.requests.read(request, signal, shared => coreRpc.call('conversations.query', input, {
        signal: AbortSignal.any([shared, AbortSignal.timeout(sseClientTimings.idleTimeoutMs)]),
      }))
      if (!reply?.bootId || !Number.isSafeInteger(reply.seq) || !reply.rowsRevision || !reply.counts || !reply.coverage ||
          !Array.isArray(reply.groups) || reply.page !== null && !Array.isArray(reply.page?.rows)) {
        throw new CoreRpcError('invalid_response', 'Invalid conversation query response', 502)
      }
      const { page, bootId, seq } = reply
      const current = store.getAuthSlice().kernelBootId
      if (current && current !== bootId || input.rowsRevision && input.rowsRevision !== reply.rowsRevision) throw rowsChanged()
      if (page) {
        const rows = input.selectionOnly ? page.selection : page.rows
        if (!rows || input.groupKey && page.groupKey !== input.groupKey || new Set(rows.map(row => row.rowId)).size !== rows.length ||
            page.rows.some(row => obsoleteRow(store, { row, seq }, bootId) || input.rootsOnly &&
              (row.childMatch || row.rowId !== row.root.id || row.root.parentConversationId !== undefined)) ||
            page.selection?.some(item => store.isConversationQueryRowObsolete(item.rowId, reply) || item.root &&
              (item.root.id !== item.rowId || item.root.parentConversationId !== undefined))) throw rowsChanged()
      }
      return reply
    },
  }
}

type Read = ReturnType<typeof conversationReads>['queryConversationTrees']
function sameRows(reply: ConversationTreeQueryResult, expected: Catalog) {
  return reply.bootId === expected.bootId && reply.rowsRevision === expected.rowsRevision &&
    (Object.keys(expected.counts) as (keyof Catalog['counts'])[]).every(key => reply.counts[key] === expected.counts[key])
}

// Keep partial catalogs private until all chunks agree. Preflight can stop after its last selected group.
export async function readCatalog(read: Read, query: ConversationTreeQuery, signal: AbortSignal, expected?: Catalog, selected?: Map<string, string | undefined>) {
  const input = { ...query, groupsOnly: true, includeOptions: selected ? false : query.includeOptions, rowsRevision: expected?.rowsRevision }
  const initial = await read(input, signal, !!selected)
  const first = initial.nextMetadataOffset && !selected ? structuredClone(initial) : initial
  const { groups, options, metadataRevision, coverage } = first
  if (first.page || !selected && !options) throw new Error('conversation_query_invalid_catalog')
  const directories = new Map(options?.directories.map(d => [d.key, d]))
  let result = first
  let seq = expected?.seq ?? first.seq
  let offset = 0
  for (;;) {
    if (result.seq < seq || result.metadataRevision !== metadataRevision || !sameRows(result, expected ?? first)) throw rowsChanged()
    seq = result.seq
    if (selected) for (const group of result.groups) if (selected.has(group.key)) {
      if (selected.get(group.key) !== group.projectionRevision) throw rowsChanged()
      selected.delete(group.key)
    }
    if (result !== first && options) {
      const more = result.options
      if (!more || result.page) throw rowsChanged()
      groups.push(...result.groups)
      coverage.unavailableDirectories.push(...result.coverage.unavailableDirectories)
      options.profiles.push(...more.profiles)
      options.nodes.push(...more.nodes)
      options.projects.push(...more.projects)
      for (const directory of more.directories) {
        const earlier = directories.get(directory.key)
        if (earlier) earlier.groups.push(...directory.groups)
        else directories.set(directory.key, { ...directory, groups: [...directory.groups] })
      }
    }
    const next = result.nextMetadataOffset
    if (next === undefined || selected?.size === 0) break
    if (!metadataRevision || next <= offset) throw rowsChanged()
    offset = next
    result = await read({ ...input, metadataOffset: offset, metadataRevision, rowsRevision: first.rowsRevision }, signal, !!selected)
  }
  if (selected?.size || !selected && (groups.reduce((n, group) => n + group.count, 0) !== first.counts[query.bucket ?? 'all'] ||
    new Set(groups.map(group => group.key)).size !== groups.length)) throw rowsChanged()
  return { ...first, seq, options: options && { ...options, directories: [...directories.values()] } }
}

export function pageMatches(reply: ConversationTreeQueryResult, expected: Catalog, key: string, start: number, mode: 'append' | 'anchor' | 'replace' = 'append') {
  const group = expected.groups.find(g => g.key === key)
  const { page } = reply
  if (!page || !group || !sameRows(reply, expected)) return false
  const length = (page.selection ?? page.rows).length
  const end = start + length
  const actual = reply.groups.find(g => g.key === key)
  // Replacing an entire page can adopt newer card data without mixing projections.
  return (mode === 'anchor' || !!actual) && (!actual || actual.kind === group.kind && actual.count === group.count &&
    (mode === 'replace' || actual.unreadRootCount === group.unreadRootCount && actual.projectionRevision === group.projectionRevision)) &&
    page.groupKey === key && page.startIndex === start && length > 0 && end <= group.count &&
    !!page.nextCursor === (end < group.count) && !!page.previousCursor === (start > 0)
}
