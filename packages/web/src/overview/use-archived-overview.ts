import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, CoreRpcError, isConversationArchived,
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
type PageRow = { row: ConversationTreeRow; seq: number }
type GroupPage = { rows: readonly PageRow[]; nextCursor?: string }
type Catalog = ReadonlyMap<string, string>
type ArchiveMetadata = Pick<ConversationTreeQueryResult, 'bootId' | 'seq' | 'counts' | 'groups'>
type MetadataContinuation = { offset: number; revision: string; loaded: ArchiveMetadata }
type PageRequest = {
  groupKey?: string
  after?: string
  catalog: Catalog
  metadata?: MetadataContinuation
  restarted?: boolean
}
type PageState = {
  query: ArchiveQuery | undefined
  day?: number
  bootId: string | null
  result?: ArchiveMetadata
  catalog: Catalog
  pages: ReadonlyMap<string, GroupPage>
  pending?: PageRequest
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

function restartMetadata(state: PageState, request: PageRequest): PageState {
  const first = { catalog: request.catalog }
  return request.restarted ? failedRequest(state, first, 'conversation_query_groups_changed')
    : { ...state, pending: { ...first, restarted: true } }
}

function countGroupRows(groups: ArchiveMetadata['groups']): number {
  return groups.reduce((count, group) => count + group.count, 0)
}

function receiveMetadata(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult): PageState {
  const { bootId, seq, counts, nextMetadataOffset, metadataRevision } = reply
  const metadata = request.metadata
  const loaded = metadata?.loaded
  const revision = metadata?.revision ?? metadataRevision
  const groups = [...(loaded?.groups ?? []), ...reply.groups]
  if (loaded && (loaded.bootId !== bootId || loaded.counts.archived !== counts.archived || metadataRevision && metadataRevision !== revision)) {
    return restartMetadata(state, request)
  }
  const result = { bootId, seq, counts, groups }
  if (nextMetadataOffset !== undefined) {
    if (!revision || nextMetadataOffset <= (metadata?.offset ?? 0)) return restartMetadata(state, request)
    return { ...state, pending: { ...request, metadata: { offset: nextMetadataOffset, revision, loaded: result } } }
  }
  if (countGroupRows(groups) !== counts.archived || new Set(groups.map(group => group.key)).size !== groups.length) {
    return restartMetadata(state, request)
  }
  const pages = new Map<string, GroupPage>()
  const previous = state.result
  if (previous?.bootId === bootId) {
    const previousGroups = new Map(previous.groups.map(group => [group.key, group.count]))
    for (const { key, count } of groups) {
      const page = state.pages.get(key)
      if (page && previousGroups.get(key) === count && state.catalog.get(key) === request.catalog.get(key)) pages.set(key, page)
    }
  }
  return { ...state, catalog: request.catalog, pages, result, pending: undefined }
}

function receivePage(state: PageState, request: PageRequest, reply: ConversationTreeQueryResult): PageState {
  const { bootId, seq, counts } = reply
  const previous = request.metadata?.loaded ?? state.result
  if (previous?.bootId === bootId && previous.seq > seq) return failedRequest(state, request, 'conversation_query_stale_page')
  const { groupKey, after } = request
  if (groupKey === undefined) return receiveMetadata(state, request, reply)
  if (state.result?.bootId !== bootId) {
    return { ...state, result: undefined, pages: new Map(), pending: { catalog: request.catalog } }
  }
  if (reply.page && reply.page.groupKey !== groupKey) return failedRequest(state, request, 'conversation_query_unexpected_group')
  const group = reply.groups.find(group => group.key === groupKey)
  const groups = state.result.groups.flatMap(item => item.key === groupKey ? group ?? [] : item)
  const pages = new Map(state.pages)
  if (!group) pages.delete(groupKey)
  else {
    const rows = reply.page?.rows ?? []
    const rowIds = new Set(rows.map(row => row.rowId))
    // A live row can move to another group or across the boundary of a cursor.
    for (const [key, loaded] of pages) {
      if (loaded.rows.some(({ row }) => rowIds.has(row.rowId))) {
        pages.set(key, { ...loaded, rows: loaded.rows.filter(({ row }) => !rowIds.has(row.rowId)) })
      }
    }
    const loaded = after ? pages.get(groupKey)?.rows ?? [] : []
    pages.set(groupKey, { rows: [...loaded, ...rows.map(row => ({ row, seq }))], nextCursor: reply.page?.nextCursor })
  }
  const pending = countGroupRows(groups) === counts.archived ? undefined : { catalog: request.catalog }
  return { ...state, pages, result: { bootId, seq, counts, groups }, pending }
}

function useArchivePages(query: ArchiveQuery | undefined, day: number | undefined, catalog: Catalog, collapsed: ReadonlySet<string>) {
  const bootId = useHelmxSelector(s => s.auth.kernelBootId)
  const initialState = (): PageState => ({
    query, day, bootId, catalog, pages: new Map(), pending: query && { catalog },
  })
  const [state, setState] = useState(initialState)
  // The query, local day and Hub identify the page session. Its event watermark orders replies.
  if (state.query !== query || state.day !== day || state.bootId !== bootId) setState(initialState())
  const { pending, failed, result, pages } = state
  useEffect(() => {
    if (!query || !pending) return
    const controller = new AbortController()
    const { signal } = controller
    const { groupKey, after, metadata } = pending
    const input = groupKey ? { ...query, groupKey, after }
      : { ...query, groupsOnly: true, includeOptions: false, metadataOffset: metadata?.offset, metadataRevision: metadata?.revision }
    void coreRpc.call('conversations.query', input, { signal })
      .then(reply => {
        if (signal.aborted) return
        setState(prev => prev.pending === pending ? receivePage(prev, pending, reply) : prev)
      }).catch((error: unknown) => {
        if (signal.aborted) return
        const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'archive_load_failed')
        const changed = metadata && error instanceof CoreRpcError && error.code === 'conversation_query_metadata_changed'
        setState(prev => {
          if (prev.pending !== pending) return prev
          return changed ? restartMetadata(prev, pending) : failedRequest(prev, pending, message)
        })
      })
    return () => controller.abort()
  }, [query, pending])

  const expanded = result?.groups.filter(group => group.key === 'flat' || !collapsed.has(group.key))
  const next = expanded?.find(({ key }) => !pages.has(key) || pages.get(key)?.nextCursor)
  const error = failed && (!failed.request.groupKey || !collapsed.has(failed.request.groupKey)) ? failed : undefined
  const load = useStableCallback((groupKey?: string) => {
    setState(prev => {
      if (prev.pending) return prev
      if (error && (!groupKey || error.request.groupKey === groupKey)) return { ...prev, failed: undefined, pending: error.request }
      const key = groupKey ?? next?.key
      if (!key || !prev.result?.groups.some(group => group.key === key)) return prev
      const page = prev.pages.get(key)
      if (page && !page.nextCursor) return prev
      return { ...prev, failed: undefined, opening: prev.opening === key ? undefined : prev.opening, pending: { groupKey: key, after: page?.nextCursor, catalog } }
    })
  })
  const openGroup = (key: string) => setState(prev => prev.pages.has(key) ? prev : { ...prev, opening: key })

  useEffect(() => {
    if (!query || pending) return
    const opening = state.opening
    if (opening && expanded?.some(group => group.key === opening) && !pages.has(opening) && error?.request.groupKey !== opening) {
      load(opening)
    } else if (!error && !sameCatalog(state.catalog, catalog)) {
      setState(prev => prev.pending ? prev : { ...prev, failed: undefined, pending: { catalog } })
    } else if (!error && next && !expanded?.some(({ key }) => pages.has(key))) {
      load()
    }
  }, [query, pending, error, state.catalog, state.opening, catalog, expanded, next, pages, load])

  return { result, pages, load, openGroup, loading: !!pending, error: error?.message, hasMore: !!next || !!error, nextKey: next?.key }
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
  const timeZone = useMemo(() => groupBy === 'date' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined, [groupBy])
  const query = useMemo<ArchiveQuery | undefined>(() => enabled ? {
    bucket: 'archived', q: search.needle || undefined, profileId: profileId || undefined, nodeId: nodeId || undefined,
    project: project || undefined, scope, groupBy, locale, timeZone, limit: CONVERSATION_TREE_DEFAULT_LIMIT,
  } : undefined, [enabled, search.needle, profileId, nodeId, project, scope, groupBy, locale, timeZone])

  // The live catalog preserves action targets before their pages arrive.
  const localGroups = useMemo(() => {
    if (!enabled) return []
    return flat ? [{ key: 'flat', cards: matching }] : groupOverviewCards(matching, groupBy, t, { directory: groupingDirectory, nowMs: day })
  }, [enabled, flat, groupingDirectory, groupBy, matching, day, t])
  const catalog = useMemo(() => !enabled ? EMPTY_CATALOG : new Map(localGroups.map(({ key, cards }) =>
    [key, cards.map(overviewRowId).sort((a, b) => a - b).join(',')])), [enabled, localGroups])
  const { result, pages, ...paging } = useArchivePages(query, day, catalog, collapsed)

  const sections = useMemo<ConversationListSection[]>(() => {
    if (!result?.groups.length) return []
    const local = new Map(localGroups.map(group => [group.key, group.cards]))
    const loadedRoots = new Set<number>()
    for (const { rows } of pages.values()) for (const { row } of rows) if (!row.childMatch) loadedRoots.add(row.root.id)
    const fullCards = new Map(loadedRoots.size ? buildArchivedOverviewCards({ conversations, profiles, plugins, background }, loadedRoots)
      .map(card => [card.root.id, card]) : [])
    const currentSeq = store?.getLiveState().seq ?? 0
    const currentBoot = store?.getAuthSlice().kernelBootId
    const canUseLive = currentBoot === null || currentBoot === result.bootId
    const latest = (wire: ConversationSummary, seq: number) => {
      const live = canUseLive ? byId.get(wire.id) : undefined
      return live && (live.stateChangeSeq > wire.stateChangeSeq || currentSeq >= seq && live.stateChangeSeq === wire.stateChangeSeq) ? live : wire
    }
    return result.groups.map(({ key, kind, label, count }) => {
      const items = (pages.get(key)?.rows ?? []).flatMap(({ row, seq }) => {
        const root = latest(row.root, seq)
        if (!isConversationArchived(root)) return []
        const profileLabel = canUseLive && currentSeq >= seq ? profileLabels.get(root.profileId) ?? row.profileLabel : row.profileLabel
        const card = archivedOverviewCard(root, profileLabel, fullCards.get(root.id)?.tree ?? { members: [root], descendantCount: row.descendantCount })
        if (!search.needle) return [card]
        return [{
          ...card, searchMatch: true as const, directOpen: true as const, targetConversationId: row.targetConversationId,
          childMatch: row.childMatch && {
            conv: latest(row.childMatch, seq), backgroundActive: background.get(row.rowId)?.active === true, ancestorPath: row.ancestorPath,
          },
        }]
      })
      const actionRows = new Map((local.get(key) ?? []).filter(row => !row.childMatch && !loadedRoots.has(row.root.id))
        .map(row => [row.root.id, row]))
      for (const item of items) if (!item.childMatch) actionRows.set(item.root.id, item)
      const rows = [...actionRows.values()].sort((a, b) => byCreation(a.root, b.root))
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
  }, [result, localGroups, pages, conversations, profiles, plugins, background, store, byId, profileLabels, groupingDirectory, search.needle, collapsed, t])
  const cards = useMemo(() => sections.flatMap(section => section.items), [sections])
  return {
    ...paging, sections, cards, roots,
    count: result?.counts.archived ?? matching.length,
    ready: result !== undefined,
  }
}
