import { aggregateAttentionTree } from '../shell/attention-tree-index.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { useCallback, useMemo, useState } from 'react'
import type { ConversationRelation, ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { cardFromTree, compareOverviewCards, projectViewedOverviewCards } from '../overview/overview-model.js'
import { childActivity, type ActivityItem } from './activity-model.js'

export function useRelationOutlets() {
  const [sources, setSources] = useState<readonly (readonly ConversationRelation[])[]>([])
  const registerChanges = useCallback((items: readonly ConversationRelation[]) => {
    setSources(list => [...list, items])
    return () => setSources(list => list.filter(rows => rows !== items))
  }, [])
  const relations = useMemo(() => sources.flat(), [sources])
  const [bodies, setBody] = useOutlets<{ node: HTMLElement; resolved: boolean }>()
  const [cardActions, attachActions] = useOutlets<HTMLElement>()
  const attach = useCallback((id: number, node: HTMLElement | null, resolved: boolean) => {
    setBody(id, node && { node, resolved })
  }, [setBody])
  const { outlets, resolvedCards } = useMemo(() => {
    const outlets = new Map<number, HTMLElement>()
    const resolvedCards = new Set<number>()
    for (const [id, { node, resolved }] of bodies) {
      outlets.set(id, node)
      if (resolved) resolvedCards.add(id)
    }
    return { outlets, resolvedCards }
  }, [bodies])
  return { relations, registerChanges, outlets, resolvedCards, attach, cardActions, attachActions }
}

function useOutlets<T>() {
  const [outlets, setOutlets] = useState<ReadonlyMap<number, T>>(new Map())
  const attach = useCallback((id: number, node: T | null) => {
    setOutlets(previous => {
      const next = new Map(previous)
      if (node) next.set(id, node)
      else next.delete(id)
      return next
    })
  }, [])
  return [outlets, attach] as const
}

export interface RelatedDetails {
  root: ConversationSummary
  items: ActivityItem[]
  requests: (ActivityItem & { ask: NonNullable<ActivityItem['ask']> })[]
  result?: ActivityItem
  resultShown?: boolean
  related: boolean
  visible: boolean
}

export function relatedConversations(items: ActivityItem[], relations: readonly ConversationRelation[],
  t: WebMessageTranslator, sources: ConversationActivity, profiles: ReadonlyMap<string, string>, include?: readonly ConversationSummary[], currentId?: number) {
  const { tracking, viewed } = sources
  const roots = sources.byRoot
  const cards = new Map<number, RelatedDetails>()
  const sourceIds = new Set<number>()
  function add(root: ConversationSummary, visible: boolean) {
    let card = cards.get(root.id)
    if (!card) {
      card = { root, items: [], requests: [], related: false, visible }
      cards.set(root.id, card)
    }
    card.visible ||= visible
    return card
  }
  for (const row of relations) {
    const root = roots.get(row.conversationId)?.root
    if (!root || root.id === currentId) continue
    const card = add(root, !row.restricted)
    card.related = true
    if (row.completionSeq && row.completionSeq === root.completionSeq) card.resultShown = true
    if (row.source) sourceIds.add(root.id)
  }
  for (const item of items) {
    const card = cards.get(item.root.id) ?? add(item.root, true)
    if (item.ask) {
      card.requests.push({ ...item, ask: item.ask })
      continue
    }
    if (item.kind === 'done') card.result = item
    if (item.kind === 'blocked' || item.kind === 'following' && !card.related) card.items.push(item)
  }
  for (const root of include ?? []) add(root, true)
  if (currentId !== undefined) cards.delete(currentId)
  const selected = [...cards.values()].map(({ root, visible, result }) => {
    const tree = visible ? roots.get(root.id) ?? childActivity(root, sources)
      : restrictedTree(root, !!result)
    return cardFromTree(tree, sources.background, visible ? profiles.get(root.profileId) ?? root.profileId : '', t)
  })
  const visibleTracking = { get: (id: number) => cards.get(id)?.visible ? tracking.get(id) : undefined }
  return { details: cards, cards: projectViewedOverviewCards(selected.sort(compareOverviewCards), viewed), sources: sourceIds, tracking: visibleTracking }
}

const emptyBackground = new Map()
function restrictedTree(root: ConversationSummary, resultShown: boolean) {
  const peer: ConversationSummary = { ...root, status: resultShown ? 'done' : 'idle', unread: resultShown && root.unread,
    pendingAskCount: 0, contextUsage: undefined, lastError: undefined, doing: undefined,
    pinned: false, runStartedAt: undefined, pendingAskSince: undefined, runDurationMs: undefined }
  return aggregateAttentionTree(peer, [peer], emptyBackground)
}
