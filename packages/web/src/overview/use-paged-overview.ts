import { useMemo, useState } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, collectBackgroundBadgeDocs, isConversationArchived, resolveConversationTreeRootId,
  type ConversationSummary, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol/browser'
import { useHelmxExternalStore, useHelmxSelector, usePluginDocsSubset } from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { composeHonestTreeSummary } from '../shell/attention-model.js'
import { conversationSubtreeIds, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ConversationDirectory } from './conversation-groups.js'
import {
  archivedOverviewCard, byRecency, overviewGroupFromQuery,
  type ConversationListSection, type OverviewCard, type OverviewFilterState,
} from './overview-model.js'
import { useOverviewPages, type OverviewPageQuery, type OverviewSelectionRoot } from './use-overview-pages.js'

const EMPTY_COUNTS: ConversationTreeQueryResult['counts'] = { all: 0, running: 0, needs_attention: 0, unread_done: 0, quiet: 0, archived: 0 }
const EMPTY_OPTIONS: NonNullable<ConversationTreeQueryResult['options']> = {
  profiles: [], nodes: [], projects: [], directories: [], hasUnspecifiedProject: false,
  sources: { human: 0, automated: 0, archived: 0 }, automatedNeedsAttention: 0,
}

interface OverviewInput {
  filters: OverviewFilterState
  enabled: boolean
  scope?: string
  directories: readonly ConversationDirectory[]
  day?: number
  collapsed: ReadonlySet<string>
  locale: NonNullable<ConversationTreeQuery['locale']>
  t: WebMessageTranslator
  profiles: readonly Profile[]
  background: ConversationBackgroundIndex
  trackingDocs: Readonly<Record<string, unknown>>
  viewed: ReadonlySet<number>
}

type ReadLatest = (wire: ConversationSummary, seq: number) => ConversationSummary

function projectCard(row: ConversationTreeRow, seq: number, read: ReadLatest, localMembers: readonly ConversationSummary[],
  background: ConversationBackgroundIndex, profileNames: ReadonlyMap<string, string>, searching: boolean, profileFiltered: boolean, t: WebMessageTranslator): OverviewCard {
  const root = read(row.root, seq)
  const representative = read(row.representative, seq)
  const child = row.childMatch && read(row.childMatch, seq)
  const wireActive = row.activeSource ?? (row.activeSourceId === root.id ? row.root : row.activeSourceId === representative.id ? row.representative : undefined)
  const activeSource = wireActive && read(wireActive, seq)
  const members = new Map(localMembers.map(member => [member.id, member]))
  for (const member of [root, representative, child, activeSource]) if (member) members.set(member.id, member)
  const tree = { members: [...members.values()], descendantCount: row.descendantCount }
  const direct = searching || profileFiltered && (row.hasWaiting || row.hasError)
  const common = {
    serverDescendantCount: row.descendantCount,
    subtreeRevision: row.subtreeRevision,
    targetConversationId: row.targetConversationId,
    searchMatch: searching ? true as const : undefined,
    directOpen: direct ? true as const : undefined,
    childMatch: child && { conv: child, backgroundActive: row.childBackgroundActive === true, ancestorPath: row.ancestorPath },
  }
  const profileLabel = profileNames.get(root.profileId) || row.profileLabel
  if (row.bucket === 'archived') return { ...archivedOverviewCard(root, profileLabel, tree), ...common }
  const displayedMembers = searching ? [child ?? root] : tree.members
  const backgroundSummary = (activeSource && background.get(activeSource.id)?.summary) || background.get(root.id)?.summary || ''
  const facts = { root, representative, backgroundActive: row.backgroundActive === true,
    backgroundSummary, activeDescendantCount: row.activeDescendantCount }
  return {
    ...common, ...facts, tree, activeSource, profileLabel,
    bucket: row.bucket, hasWaiting: row.hasWaiting, hasError: row.hasError,
    trackedAttention: row.trackedAttention, trackedFailure: row.trackedFailure,
    waitingConversationId: row.waitingConversationId, waitingSince: row.waitingSince, runningSince: row.runningSince,
    automated: root.ownedBy === 'helmx', summaryText: composeHonestTreeSummary({ ...facts, t }),
    errorMembers: row.hasError ? displayedMembers.filter(member => member.status === 'error').sort(byRecency) : [],
    waitingMembers: row.hasWaiting ? displayedMembers.filter(member => member.status === 'blocked' || member.pendingAskCount > 0).sort(byRecency) : [],
  }
}

export function usePagedOverview({ filters, enabled, scope, directories, day, collapsed, locale, t, profiles, background, trackingDocs, viewed }: OverviewInput) {
  const store = useHelmxExternalStore()
  const conversations = useHelmxSelector(state => state.live.conversations)
  const byId = useHelmxSelector(state => state.summaryById)
  const plugins = useHelmxSelector(state => state.live.plugins)
  const pendingAsks = useHelmxSelector(state => state.pendingAsksByConv)
  const sseConnected = useHelmxSelector(state => state.auth.sseConnected)
  const { bucket, profileId, nodeId, project, groupBy, source } = filters
  const text = filters.query.trim()
  const timeZone = groupBy === 'date' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined
  const coldViewed = useMemo(() => new Set(enabled ? [...viewed].filter(id => !byId.has(id)) : []), [enabled, viewed, byId])
  const retained = useRetainedConversationSummaries(coldViewed)
  const profileNames = useMemo(() => new Map(profiles.map(profile => [profile.id, profile.name || profile.id])), [profiles])
  const viewedKey = [...retained.summaries, ...[...viewed].flatMap(id => byId.get(id) ?? [])]
    .filter(root => root.parentConversationId === undefined && root.status === 'done' && root.unread && root.ownedBy !== 'helmx')
    .map(root => root.id).sort((a, b) => a - b).slice(0, 100).join(',')
  const badgePanels = useHelmxSelector(state => state.groupedUi.workbenchPanels)
  const badgeKeys = useMemo(() => collectBackgroundBadgeDocs(badgePanels).map(({ pluginId, doc }) => `${pluginId}/${doc}`), [badgePanels])
  const badgeValues = usePluginDocsSubset(badgeKeys)
  const query = useMemo<OverviewPageQuery | undefined>(() => enabled ? {
    bucket, source, q: text || undefined, profileId: profileId || undefined, nodeId: nodeId || undefined,
    project: project || undefined, scope, groupBy, locale, timeZone, limit: CONVERSATION_TREE_DEFAULT_LIMIT,
    viewedConversationIds: viewedKey ? viewedKey.split(',').map(Number) : undefined,
  } : undefined, [enabled, bucket, source, text, profileId, nodeId, project, scope, groupBy, locale, timeZone, viewedKey])

  // SSE invalidates the catalog. The query alone establishes group membership and order.
  const invalidation = useMemo(() => ({}), [conversations, profiles, plugins, directories, badgeValues, background, trackingDocs, pendingAsks, sseConnected])
  const { result, pages, readRemaining, verifySelection, refresh, ...paging } = useOverviewPages(query, day, invalidation, collapsed)
  const selectionVersion = useMemo(() => ({}), [query, day, result?.rowsRevision, result?.bootId])
  // Options are scoped to the directory, independent of search, bucket and the other filters.
  const [lastOptions, setLastOptions] = useState<{ scope?: string; locale: string; options: typeof EMPTY_OPTIONS }>()
  if (result?.options && result.options !== lastOptions?.options) setLastOptions({ scope, locale, options: result.options })
  const options = result?.options ?? (lastOptions?.scope === scope && lastOptions?.locale === locale ? lastOptions.options : EMPTY_OPTIONS)

  const attentionIds = useMemo(() => {
    const ids = new Set<number>()
    for (const page of pages.values()) for (const { row } of page.rows) {
      for (const id of row.attentionIds ?? []) {
        if (id !== row.representative.id && id !== row.activeSource?.id && !byId.has(id)) ids.add(id)
      }
    }
    return ids
  }, [pages, byId])
  const coldAttention = useRetainedConversationSummaries(attentionIds)
  const attentionById = useMemo(() => new Map(coldAttention.summaries.map(summary => [summary.id, summary])), [coldAttention.summaries])

  const boot = result?.bootId
  const currentSeq = store?.getLiveState().seq ?? 0
  const currentBoot = store?.getAuthSlice().kernelBootId
  const canUseLive = currentBoot == null || currentBoot === boot
  const latest = useMemo<ReadLatest>(() => (wire, seq) => {
    const live = canUseLive ? byId.get(wire.id) : undefined
    return live && (live.stateChangeSeq > wire.stateChangeSeq || currentSeq >= seq && live.stateChangeSeq === wire.stateChangeSeq) ? live : wire
  }, [canUseLive, byId, currentSeq])

  const sections = useMemo<ConversationListSection[]>(() => {
    if (!result) return []
    const loadedRoots = new Map<number, ConversationSummary>()
    if (canUseLive && !text) for (const page of pages.values()) for (const { row, seq } of page.rows) {
      loadedRoots.set(row.root.id, latest(row.root, seq))
    }
    const membersByRoot = new Map<number, ConversationSummary[]>()
    if (loadedRoots.size) {
      const localTree = new Map(loadedRoots)
      for (const id of conversationSubtreeIds(conversations, loadedRoots.keys(), true)) {
        const member = byId.get(id)
        if (member && !localTree.has(id)) localTree.set(id, member)
      }
      for (const member of localTree.values()) {
        const rootId = resolveConversationTreeRootId(localTree, member.id)
        if (!loadedRoots.has(rootId)) continue
        const members = membersByRoot.get(rootId)
        if (members) members.push(member)
        else membersByRoot.set(rootId, [member])
      }
    }
    return result.groups.map(group => {
      const items = (pages.get(group.key)?.rows ?? []).map(({ row, seq }) => {
        const localMembers = membersByRoot.get(row.root.id) ?? []
        const sources = row.attentionIds?.flatMap(id => byId.get(id) ?? attentionById.get(id) ?? []) ?? []
        return projectCard(row, seq, latest, [...localMembers, ...sources], background, profileNames, !!text, !!profileId, t)
      })
      return {
        key: group.key, items, count: group.count, unreadRootCount: group.unreadRootCount, rows: items.filter(item => !item.childMatch),
        collapsed: group.key !== 'flat' && collapsed.has(group.key), group: overviewGroupFromQuery(group, t),
      }
    })
  }, [result, pages, conversations, byId, attentionById, latest, canUseLive, background, profileNames, text, profileId, collapsed, t])
  const cards = useMemo(() => sections.flatMap(section => section.items), [sections])
  const rootOf = ({ root: wire, seq }: OverviewSelectionRoot) => {
    if (!boot || store?.isConversationQueryRowObsolete(wire.id, { bootId: boot, seq })) return
    const root = latest(wire, seq)
    if (isConversationArchived(root) === (bucket === 'archived')) return root
  }
  return {
    ...paging, sections, cards, options, counts: result?.counts ?? EMPTY_COUNTS, ready: result !== undefined,
    coverage: result?.coverage,
    selection: { version: selectionVersion, sections, collapsed, readRemaining, verifySelection, refresh, rootOf, settling: paging.initialLoading,
      groupComplete: (key: string) => pages.has(key) && !pages.get(key)?.nextCursor },
  }
}
