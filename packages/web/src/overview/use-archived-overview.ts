import { useMemo, useRef } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, isConversationArchived,
  type ConversationSummary, type ConversationTreeQuery,
} from '@helmx/protocol/browser'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useOverviewPages, type OverviewPageQuery, type OverviewSelectionRoot } from './use-overview-pages.js'
import { visibleRootFilter, type AttentionTreeInput } from '../shell/attention-tree-index.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ConversationDirectory } from './conversation-groups.js'
import {
  archivedOverviewCard, buildArchivedOverviewCards, groupOverviewCards, overviewRowId, overviewSearch,
  type ConversationListSection, type OverviewCardFilter, type OverviewGroupBy, type SectionRow,
} from './overview-model.js'

const EMPTY_CATALOG: ReadonlyMap<string, string> = new Map()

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
  const query = useMemo<OverviewPageQuery | undefined>(() => enabled ? {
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
  const { result, pages, readRemaining, verifySelection, refresh, ...paging } = useOverviewPages(query, day, catalog, collapsed)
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
    rootOf: ({ root: wire, seq }: OverviewSelectionRoot) => {
      if (!result || store?.isConversationQueryRowObsolete(wire.id, { bootId: result.bootId, seq })) return
      const root = latest(wire, seq)
      if (isConversationArchived(root)) return root
    },
  }
  return { ...paging, sections, cards, roots, selection,
    count: result?.counts.archived ?? matching.length, ready: result !== undefined }
}
