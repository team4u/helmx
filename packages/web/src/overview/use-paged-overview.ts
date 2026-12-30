import { useMemo, useState } from 'react'
import {
  CONVERSATION_TREE_DEFAULT_LIMIT, hasUnreadConversationResult, resolveConversationTreeRootId,
  type ConversationSummary, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol/browser'
import { conversationIndex } from '../lib/conversation-index.js'
import { useConversationList, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { canMarkResultRead, conversationSubtreeStatus } from '../shell/background-activity-model.js'
import { conversationSubtreeIds, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import {
  projectQueryCard, overviewGroupFromQuery,
  type ConversationListSection, type OverviewCard, type OverviewFilterState,
} from './overview-model.js'
import { useConversationQuery, type ConversationQuery } from '../lib/store/use-conversation-query.js'
import { useConversationSelection } from '../lib/store/conversation-selection.js'
import { overviewWindow, overviewCardHeight, type OverviewPosition } from './overview-window.js'

export interface OverviewGridSlot extends OverviewPosition {
  key: string | number
  estimate: number
  card?: OverviewCard
  pending?: ConversationSummary
  disabled?: boolean
}

const EMPTY_COUNTS: ConversationTreeQueryResult['counts'] = { all: 0, running: 0, needs_attention: 0, unread_done: 0, idle: 0, archived: 0 }
const EMPTY_OPTIONS: NonNullable<ConversationTreeQueryResult['options']> = {
  profiles: [], nodes: [], projects: [], directories: [], hasUnspecifiedProject: false,
  sources: { human: 0, automated: 0, archived: 0 }, automatedNeedsAttention: 0,
}

interface OverviewInput {
  filters: OverviewFilterState
  enabled: boolean
  scope?: string
  active: boolean
  day?: number
  collapsed: ReadonlySet<string>
  locale: NonNullable<ConversationTreeQuery['locale']>
  t: WebMessageTranslator
  profiles: readonly Profile[]
  background: ConversationBackgroundIndex
  viewed: ReadonlySet<number>
}

type ReadLatest = (wire: ConversationSummary, seq: number) => ConversationSummary

// A new summary cannot establish tree membership. Keep its grid slot until the server reclassifies it.
function activityChanged(row: ConversationTreeRow, seq: number, read: ReadLatest) {
  return [row.root, row.representative, row.activeSource, row.childMatch].some(wire => {
    if (!wire) return false
    const live = read(wire, seq)
    return live.status !== wire.status || live.quiet !== wire.quiet || live.unread !== wire.unread || live.runStartedAt !== wire.runStartedAt ||
      live.pendingAskCount !== wire.pendingAskCount || live.completionSeq !== wire.completionSeq || live.failureTaskId !== wire.failureTaskId
  })
}

export function usePagedOverview({ filters, enabled, scope, active, day, collapsed, locale, t, profiles, background, viewed }: OverviewInput) {
  const store = useHelmxExternalStore()
  const conversations = useConversationList()
  const byId = conversationIndex(conversations)
  const asks = useHelmxSelector(state => state.pendingAsksByConv)
  const { bucket, profileId, nodeId, project, groupBy, source } = filters
  const text = filters.query.trim()
  const timeZone = groupBy === 'date' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined
  const coldViewed = useMemo(() => new Set(enabled ? [...viewed].filter(id => !byId.has(id)) : []), [enabled, viewed, byId])
  const retained = useRetainedConversationSummaries(coldViewed)
  const profileNames = useMemo(() => new Map(profiles.map(profile => [profile.id, profile.name || profile.id])), [profiles])
  const viewedKey = [...retained.summaries, ...[...viewed].flatMap(id => byId.get(id) ?? [])]
    .filter(root => root.parentConversationId === undefined && hasUnreadConversationResult(root) && root.ownedBy !== 'helmx')
    .map(root => root.id).sort((a, b) => a - b).slice(0, 100).join(',')
  const query = useMemo<ConversationQuery | undefined>(() => enabled ? {
    bucket, source, q: text || undefined, profileId: profileId || undefined, nodeId: nodeId || undefined,
    project: project || undefined, scope, groupBy, locale, timeZone, limit: CONVERSATION_TREE_DEFAULT_LIMIT,
    viewedConversationIds: viewedKey ? viewedKey.split(',').map(Number) : undefined,
  } : undefined, [enabled, bucket, source, text, profileId, nodeId, project, scope, groupBy, locale, timeZone, viewedKey])

  const { result, pages, hotRows, latest, refresh, ...paging } = useConversationQuery(query, { day, active, collapsed, window: overviewWindow })
  const selection = useConversationSelection(store!, query, day, result, pages)
  // Options are scoped to the directory, independent of search, bucket and the other filters.
  const [lastOptions, setLastOptions] = useState<{ scope?: string; locale: string; options: typeof EMPTY_OPTIONS }>()
  if (result?.options && result.options !== lastOptions?.options) setLastOptions({ scope, locale, options: result.options })
  const options = result?.options ?? (lastOptions?.scope === scope && lastOptions?.locale === locale ? lastOptions.options : EMPTY_OPTIONS)

  const attentionIds = useMemo(() => {
    const ids = new Set<number>()
    for (const { row } of hotRows) {
      for (const id of row.attentionIds ?? []) {
        if (id !== row.representative.id && id !== row.activeSource?.id && !byId.has(id)) ids.add(id)
      }
    }
    return ids
  }, [hotRows, byId])
  const coldAttention = useRetainedConversationSummaries(attentionIds)
  const attentionById = useMemo(() => new Map(coldAttention.summaries.map(summary => [summary.id, summary])), [coldAttention.summaries])

  const sections = useMemo<(ConversationListSection & { slots: readonly OverviewGridSlot[] })[]>(() => {
    if (!result) return []
    const loadedRoots = new Map<number, ConversationSummary>()
    if (!text) for (const { row, seq } of hotRows) {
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
      const page = pages.get(group.key)
      const slots: OverviewGridSlot[] = []
      const items: OverviewCard[] = []
      for (const segment of page?.segments ?? []) {
        while (slots.length < segment.start) {
          const index = slots.length
          slots.push({ key: `slot:${group.key}:${index}`, groupKey: group.key, index, estimate: overviewCardHeight('idle', false) })
        }
        for (const [offset, slot] of segment.slots.entries()) {
          const hot = segment.rows?.[offset]
          let card: OverviewCard | undefined
          const validating = segment.stale || paging.stale
          // A new child can start without any change to the root or previous representative.
          const interrupted = hot && validating && hot.row.bucket === 'unread_done' &&
            !canMarkResultRead(conversationSubtreeStatus(hot.row.root, conversations, background, asks))
          const pending = hot && validating && (interrupted || activityChanged(hot.row, hot.seq, latest) || paging.error && (segment.stale || hot.row.bucket === 'running'))
            ? hot.row.childMatch ?? hot.row.root : undefined
          if (hot && !pending) {
            const { row, seq } = hot
            const localMembers = membersByRoot.get(row.root.id) ?? []
            const sources = row.attentionIds?.flatMap(id => byId.get(id) ?? attentionById.get(id) ?? []) ?? []
            card = projectQueryCard(row, { bootId: result.bootId, seq }, latest, [...localMembers, ...sources], background, t, profileNames.get(row.root.profileId), !!text, !!profileId)
            items.push(card)
          }
          const index = segment.start + offset
          slots.push({ ...slot, key: `slot:${group.key}:${index}`, groupKey: group.key, index, card, pending })
        }
      }
      return {
        key: group.key, items, slots, count: group.count, rows: items.filter(item => !item.childMatch),
        unreadRootCount: group.unreadRootCount && !slots.some(s => s.pending) ? group.unreadRootCount : 0,
        collapsed: group.key !== 'flat' && collapsed.has(group.key), group: overviewGroupFromQuery(group, t),
      }
    })
  }, [result, pages, hotRows, conversations, byId, asks, attentionById, latest, background, profileNames, text, profileId, collapsed, t, paging.stale, paging.error])
  const cards = useMemo(() => sections.flatMap(section => section.items), [sections])
  return {
    ...paging, sections, cards, options, counts: result?.counts ?? EMPTY_COUNTS, ready: result !== undefined,
    coverage: result?.coverage,
    refreshFailed: !!paging.error && !!result && (paging.stale || sections.some(group => !group.collapsed && group.slots.some(slot => slot.pending))),
    selection: { ...selection, sections, collapsed, refresh, stale: paging.stale, settling: paging.initialLoading },
  }
}
