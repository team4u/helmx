import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_LIMIT, CoreRpcError, isConversationArchived,
  type ConversationSummary, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { visibleRootFilter, type AttentionTreeInput } from '../shell/attention-tree-index.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ConversationDirectory } from './conversation-groups.js'
import {
  archivedOverviewCard, buildArchivedOverviewCards, groupOverviewCards, overviewRowId, overviewSearch,
  type ConversationListSection, type OverviewCardFilter, type OverviewGroupBy, type SectionRow,
} from './overview-model.js'

type ArchiveQuery = Pick<ConversationTreeQuery, 'bucket' | 'q' | 'profileId' | 'nodeId' | 'project' | 'scope' | 'groupBy' | 'locale' | 'timeZone' | 'limit'>
export type ArchivePageRow = { row: ConversationTreeRow; seq: number }
type GroupPage = { rows: readonly ArchivePageRow[]; nextCursor?: string }
type Catalog = ReadonlyMap<string, string>
type ArchiveMetadata = Pick<ConversationTreeQueryResult, 'bootId' | 'seq' | 'counts' | 'groups' | 'rowsRevision'>
type MetadataContinuation = { offset: number; revision: string; loaded: ArchiveMetadata }
type PageRequest = {
  groupKey?: string
  after?: string
  catalog: Catalog
  metadata?: MetadataContinuation
  rowsRevision?: string
}
type PageState = {
  query: ArchiveQuery | undefined
  day?: number
  bootId: string | null
  result?: ArchiveMetadata
  catalog: Catalog
  pages: ReadonlyMap<string, GroupPage>
  pending?: PageRequest
  restarted?: boolean
  opening?: string
  failed?: { request: PageRequest; message: string }
}

const EMPTY_CATALOG: Catalog = new Map()

function sameCatalog(a: Catalog, b: Catalog): boolean {
  return a === b || (a.size === b.size && [...a].every(([key, ids]) => b.get(key) === ids))
}

function failedRequest(state: PageState, request: PageRequest, message: string): PageState {
  return { ...state, pending: undefined, failed: { request, message } }
}

const ROWS_CHANGED = 'conversation_query_rows_changed'

function rowsChanged(): CoreRpcError {
  return new CoreRpcError(ROWS_CHANGED, ROWS_CHANGED, 409)
}

function restartPages(state: PageState, catalog: Catalog, message = ROWS_CHANGED): PageState {
  const first = { catalog }
  const cleared = { ...state, result: undefined, pages: new Map(), failed: undefined }
  return state.restarted ? failedRequest(cleared, first, message)
    : { ...cleared, restarted: true, pending: first }
}

function pageMatches(reply: ConversationTreeQueryResult, expected: ArchiveMetadata, key: string, startIndex: number): boolean {
  const count = expected.groups.find(group => group.key === key)?.count
  const { page } = reply
  if (!page || count === undefined) return false
  const end = startIndex + page.rows.length
  return reply.bootId === expected.bootId && reply.rowsRevision === expected.rowsRevision &&
    reply.counts.archived === expected.counts.archived && reply.groups.length === 1 &&
    reply.groups[0]?.key === key && reply.groups[0].count === count &&
    page.groupKey === key && page.startIndex === startIndex && page.rows.length > 0 &&
    end <= count && !!page.nextCursor === (end < count)
}

function countGroupRows(groups: ArchiveMetadata['groups']): number {
  return groups.reduce((count, group) => count + group.count, 0)
}

function receiveMetadata(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult): PageState {
  const { bootId, seq, counts, nextMetadataOffset, metadataRevision, rowsRevision } = reply
  const metadata = request.metadata
  const loaded = metadata?.loaded
  const revision = metadata?.revision ?? metadataRevision
  const groups = [...(loaded?.groups ?? []), ...reply.groups]
  if (loaded && (loaded.bootId !== bootId || loaded.rowsRevision !== rowsRevision || loaded.counts.archived !== counts.archived || metadataRevision !== revision)) {
    return restartPages(state, request.catalog)
  }
  const result = { bootId, seq, counts, groups, rowsRevision }
  if (nextMetadataOffset !== undefined) {
    if (!revision || nextMetadataOffset <= (metadata?.offset ?? 0)) return restartPages(state, request.catalog)
    return { ...state, pending: { ...request, metadata: { offset: nextMetadataOffset, revision, loaded: result } } }
  }
  if (countGroupRows(groups) !== counts.archived || new Set(groups.map(group => group.key)).size !== groups.length) {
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
  const { groupKey, after } = request
  if (groupKey === undefined) return receiveMetadata(state, request, reply)
  const loaded = after ? state.pages.get(groupKey)?.rows ?? [] : []
  if (!state.result || !pageMatches(reply, state.result, groupKey, loaded.length)) return restartPages(state, request.catalog)
  const { rows, nextCursor } = reply.page!
  const pages = new Map(state.pages)
  pages.set(groupKey, { rows: [...loaded, ...rows.map(row => ({ row, seq }))], nextCursor })
  return { ...state, pages, result: { ...state.result, seq }, pending: undefined }
}

function useArchivePages(query: ArchiveQuery | undefined, day: number | undefined, catalog: Catalog, collapsed: ReadonlySet<string>) {
  const store = useHelmxExternalStore()
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const obsoleteRow = useCallback(({ row, seq }: ArchivePageRow, bootId: string) =>
    store?.isConversationQueryRowObsolete(row.root.id, { bootId, seq }) === true ||
    !!row.childMatch && store?.isConversationQueryRowObsolete(row.childMatch.id, { bootId, seq }) === true, [store])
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
        const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'archive_load_failed')
        const changed = error instanceof CoreRpcError && (error.code === ROWS_CHANGED || error.code === 'conversation_query_metadata_changed')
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

  const readRemaining = async (keys: readonly string[], signal: AbortSignal) => {
    if (!query || !result || obsolete) throw rowsChanged()
    const additions = new Map<string, ArchivePageRow[]>()
    let seq = result.seq
    for (const groupKey of keys) {
      const loaded = pages.get(groupKey)
      let index = loaded?.rows.length ?? 0
      let after = loaded?.nextCursor
      const roots: ArchivePageRow[] = []
      // Reuse the browsing cursor and version so the range follows the exact order the user sees.
      while (!index || after) {
        const reply = await coreRpc.call('conversations.query', {
          ...query, groupKey, after, rowsRevision: result.rowsRevision, limit: CONVERSATION_TREE_MAX_LIMIT,
        }, { signal })
        signal.throwIfAborted()
        if (reply.seq < seq || !pageMatches(reply, result, groupKey, index)) throw rowsChanged()
        const page = reply.page!
        for (const row of page.rows) {
          const entry = { row, seq: reply.seq }
          if (obsoleteRow(entry, result.bootId)) throw rowsChanged()
          if (!row.childMatch) roots.push(entry)
        }
        index += page.rows.length
        after = page.nextCursor
        seq = reply.seq
      }
      additions.set(groupKey, roots)
    }
    if ([...additions.values()].some(rows => rows.some(row => obsoleteRow(row, result.bootId)))) throw rowsChanged()
    return additions
  }

  const verifySelection = async (signal: AbortSignal) => {
    if (!query || !result || obsolete) throw rowsChanged()
    const reply = await coreRpc.call('conversations.query', {
      ...query, groupsOnly: true, includeOptions: false, rowsRevision: result.rowsRevision,
    }, { signal })
    signal.throwIfAborted()
    if (reply.bootId !== result.bootId || reply.rowsRevision !== result.rowsRevision || reply.seq < result.seq) throw rowsChanged()
  }
  const refresh = () => setState(prev => ({ ...prev, pages: new Map(), result: undefined, failed: undefined, restarted: false, pending: { catalog } }))
  return { result: obsolete ? undefined : result, pages, load, openGroup, loading: !!pending || obsolete,
    error: error?.message, hasMore: !!next || !!error, nextKey: next?.key, readRemaining, verifySelection, refresh }
}

function useStableItems<T>(items: T[]): T[] {
  const previous = useRef(items)
  const prior = previous.current
  if (prior !== items && (prior.length !== items.length || items.some((item, index) => item !== prior[index]))) previous.current = items
  return previous.current
}

type ArchiveInput = AttentionTreeInput & {
  enabled: boolean
  filters: Omit<OverviewCardFilter, 'bucket'>
  scope?: string
  groupBy: OverviewGroupBy
  groupingDirectory?: ConversationDirectory
  day?: number
  flat: boolean
  collapsed: ReadonlySet<string>
  locale: NonNullable<ConversationTreeQuery['locale']>
  t: WebMessageTranslator
}

const byCreation = (a: ConversationSummary, b: ConversationSummary) => b.createdAt - a.createdAt || b.id - a.id

export function useArchivedOverview({
  conversations, background, profiles, plugins, filters, enabled, includeRoot, scope, groupBy, groupingDirectory, day, flat, collapsed, locale, t,
}: ArchiveInput) {
  const store = useHelmxExternalStore()
  const byId = useHelmxSelector(state => state.summaryById)
  const search = useMemo(() => overviewSearch(filters), [filters])
  const candidates = useStableItems(useMemo(() => conversations.filter(c =>
    c.parentConversationId === undefined && c.ownedBy !== 'helmx' && isConversationArchived(c)), [conversations]))
  const profileLabels = useMemo(() => new Map(profiles.map(p => [p.id, p.name])), [profiles])
  const roots = useMemo(() => {
    const accept = visibleRootFilter({ profiles, plugins, includeRoot }, true)
    return candidates.filter(accept).sort(byCreation)
      .map((root): SectionRow => ({ root, profileLabel: profileLabels.get(root.profileId) ?? root.profileId, bucket: 'archived' }))
  }, [candidates, profiles, plugins, includeRoot, profileLabels])

  const matching = useMemo(() => {
    if (!search.needle && !filters.profileId && !filters.project && !filters.nodeId) return roots
    const scoped = roots.filter(row => search.inScope(row.root))
    if (!search.needle || !scoped.length) return scoped
    const children = new Map<number, SectionRow[]>()
    const byRoot = new Map(scoped.map(row => [row.root.id, row]))
    for (const conv of conversations) {
      if (conv.parentConversationId === undefined || !search.matches(conv)) continue
      const row = byRoot.get(resolveNotificationRootId(byId, conv.id))
      if (!row) continue
      const hits = children.get(row.root.id) ?? []
      hits.push({ ...row, childMatch: { conv, backgroundActive: false } })
      children.set(row.root.id, hits)
    }
    const matches: SectionRow[] = []
    for (const row of scoped) {
      if (search.matchesRoot(row)) matches.push(row)
      for (const hit of children.get(row.root.id) ?? []) matches.push(hit)
    }
    return matches
  }, [roots, conversations, byId, search, filters.profileId, filters.project, filters.nodeId])

  const { profileId, nodeId, project } = filters
  const text = filters.query?.trim()
  const timeZone = useMemo(() => groupBy === 'date' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined, [groupBy])
  const query = useMemo<ArchiveQuery | undefined>(() => enabled ? {
    bucket: 'archived', q: text || undefined, profileId: profileId || undefined, nodeId: nodeId || undefined,
    project: project || undefined, scope, groupBy, locale, timeZone, limit: CONVERSATION_TREE_DEFAULT_LIMIT,
  } : undefined, [enabled, text, profileId, nodeId, project, scope, groupBy, locale, timeZone])

  // Local matches trigger a refresh when SSE catches up. Page membership always comes from HTTP.
  const localGroups = useMemo(() => {
    if (!enabled) return []
    return flat ? [{ key: 'flat', cards: matching }] : groupOverviewCards(matching, groupBy, t, { directory: groupingDirectory, nowMs: day })
  }, [enabled, flat, groupingDirectory, groupBy, matching, day, t])
  const catalog = useMemo(() => !enabled ? EMPTY_CATALOG : new Map(localGroups.map(({ key, cards }) =>
    [key, cards.map(overviewRowId).sort((a, b) => a - b).join(',')])), [enabled, localGroups])
  const { result, pages, readRemaining, verifySelection, refresh, ...paging } = useArchivePages(query, day, catalog, collapsed)
  const revision = result?.rowsRevision
  const selectionVersion = useMemo(() => ({}), [query, day, revision, result?.bootId])
  const currentSeq = store?.getLiveState().seq ?? 0
  const currentBoot = store?.getAuthSlice().kernelBootId
  const canUseLive = currentBoot === null || currentBoot === result?.bootId
  const latest = useMemo(() => (wire: ConversationSummary, seq: number) => {
    const live = canUseLive ? byId.get(wire.id) : undefined
    return live && (live.stateChangeSeq > wire.stateChangeSeq || currentSeq >= seq && live.stateChangeSeq === wire.stateChangeSeq) ? live : wire
  }, [canUseLive, byId, currentSeq])

  const sections = useMemo<ConversationListSection[]>(() => {
    if (!result?.groups.length) return []
    const loadedRoots = new Set<number>()
    for (const { rows } of pages.values()) for (const { row } of rows) if (!row.childMatch) loadedRoots.add(row.root.id)
    const fullCards = new Map(loadedRoots.size ? buildArchivedOverviewCards({ conversations, profiles, plugins, background }, loadedRoots)
      .map(card => [card.root.id, card]) : [])
    return result.groups.map(({ key, kind, label, count }) => {
      const items = (pages.get(key)?.rows ?? []).flatMap(({ row, seq }) => {
        const root = latest(row.root, seq)
        if (!isConversationArchived(root)) return []
        const profileLabel = canUseLive && currentSeq >= seq ? profileLabels.get(root.profileId) ?? row.profileLabel : row.profileLabel
        const card = { ...archivedOverviewCard(root, profileLabel, fullCards.get(root.id)?.tree ?? { members: [root], descendantCount: row.descendantCount }),
          serverDescendantCount: row.descendantCount }
        if (!search.needle) return [card]
        return [{
          ...card, searchMatch: true as const, directOpen: true as const, targetConversationId: row.targetConversationId,
          childMatch: row.childMatch && {
            conv: latest(row.childMatch, seq), backgroundActive: background.get(row.rowId)?.active === true, ancestorPath: row.ancestorPath,
          },
        }]
      })
      const rows = items.filter(item => !item.childMatch)
      const nodeId = kind === 'node' ? key.slice('node:'.length) : undefined
      const projectKey = kind === 'project' ? key.slice('project:'.length) : undefined
      const liveLabels = canUseLive && currentSeq >= result.seq
      const directoryLabel = liveLabels && groupingDirectory && kind === 'linked'
        ? groupingDirectory.groups.get(key.slice(groupingDirectory.key.length + 1))?.label : undefined
      const profileLabel = liveLabels && kind === 'profile' ? profileLabels.get(key.slice('profile:'.length)) : undefined
      let title = profileLabel ?? label ?? key
      if (kind === 'project') title = label ?? (projectKey || t('shell.overview.noProject'))
      else if (kind === 'linked') title = directoryLabel ?? label ?? t('shell.scope.unlinked')
      else if (kind === 'node') title = nodeId === 'local' ? t('common.localMachine') : nodeId ?? key
      else if (key === 'date:today') title = t('shell.overview.dateToday')
      else if (key === 'date:yesterday') title = t('shell.overview.dateYesterday')
      else if (key === 'date:earlier') title = t('shell.overview.dateEarlier')
      return {
        key, items, rows, count, collapsed: key !== 'flat' && collapsed.has(key),
        group: kind === 'flat' ? undefined : { key, kind, nodeId, projectKey, label: title },
      }
    })
  }, [result, pages, conversations, profiles, plugins, background, latest, canUseLive, currentSeq, profileLabels, groupingDirectory, search.needle, collapsed, t])
  const cards = useMemo(() => sections.flatMap(section => section.items), [sections])
  const selection = {
    version: selectionVersion, sections, collapsed, readRemaining, verifySelection, refresh,
    groupComplete: (key: string) => pages.has(key) && !pages.get(key)?.nextCursor,
    rootOf: ({ row, seq }: ArchivePageRow) => {
      if (!result || store?.isConversationQueryRowObsolete(row.root.id, { bootId: result.bootId, seq })) return
      const root = latest(row.root, seq)
      if (isConversationArchived(root)) return root
    },
  }
  return { ...paging, sections, cards, roots, selection,
    count: result?.counts.archived ?? matching.length, ready: result !== undefined }
}
