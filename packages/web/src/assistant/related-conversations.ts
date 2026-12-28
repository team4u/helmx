import { projectAttentionTree } from '../shell/attention-model.js'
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
  resultInWork?: boolean
  resultShown?: boolean
  related: boolean
  visible: boolean
}

export function relatedConversations(items: ActivityItem[], relations: readonly ConversationRelation[],
  t: WebMessageTranslator, sources: ConversationActivity, profiles: ReadonlyMap<string, string>, include?: readonly ConversationSummary[], currentId?: number) {
  const { tracking, viewed, asks } = sources
  const roots = sources.byRoot
  const cards = new Map<number, RelatedDetails>()
  const work = new Map<string, RelatedDetails>()
  const sourceIds = new Set<number>()
  const attention = new Set<number>()
  const failures = new Set<number>()
  const requests = new Set<number>()
  function add(root: ConversationSummary, visible: boolean) {
    let card = cards.get(root.id)
    if (!card) {
      card = { root, items: [], requests: [], related: false, visible }
      cards.set(root.id, card)
    }
    card.visible ||= visible
    return card
  }
  function workFacts(id: number, facts: NonNullable<ConversationRelation['work']> | NonNullable<ActivityItem['work']>) {
    if (facts.executionFailed) failures.add(id)
    if (facts.requiresUser) attention.add(id)
    const ref = facts.ask
    if (!ref) return
    const ask = 'askId' in ref ? asks.get(ref.conversationId)?.find(a => a.id === ref.askId && a.status === 'pending') : ref
    if (ask) requests.add(id)
  }
  for (const row of relations) {
    const root = roots.get(row.conversationId)?.root
    if (!root || root.id === currentId && !row.work) continue
    const card = add(root, !row.restricted)
    card.related = true
    if (row.completionSeq && row.completionSeq === root.completionSeq) card.resultShown = true
    if (row.source && root.id !== currentId) sourceIds.add(root.id)
    if (row.work) {
      const { pluginId, trackingDoc, workId } = row.work
      work.set(JSON.stringify([`${pluginId}/${trackingDoc}`, workId]), card)
      if (row.restricted && !row.source) workFacts(root.id, row.work)
    }
  }
  for (const item of items) {
    const childRequest = currentId !== undefined && item.ask && item.work?.target.id === currentId && item.source.id !== currentId
    const assignment = item.work && work.get(item.work.key)
    // The work owner may differ from the worker who actually needs a decision.
    const match = item.kind === 'done' || childRequest || (item.ask && currentId === undefined) ? undefined : assignment
    const target = childRequest ? item.source : item.root
    // A receipt grants no additional access to the worker’s tree.
    const card = match ?? cards.get(target.id) ?? add(target, !item.work?.crossScope)
    if (!card.visible && item.work && item.work.target.id === card.root.id) workFacts(card.root.id, item.work)
    if (item.ask) {
      card.requests.push({ ...item, ask: item.ask })
      continue
    }
    if (item.kind === 'done') {
      // A plugin may show the result, but the completion belongs to its original conversation.
      card.result = item
      card.resultInWork = assignment === card
      if (!item.work || card.resultInWork) continue
    }
    if (card.related && !item.work && item.source.id === card.root.id && item.kind === 'following') continue
    // The list already renders native execution, failures and requests. Only work and actionable blockers add context.
    if (!match && (item.work || item.kind === 'blocked' || item.kind === 'following')) card.items.push(item)
  }
  for (const root of include ?? []) add(root, true)
  // Keep local work outlets mounted without presenting the current chat as a peer.
  const local = currentId === undefined ? undefined : cards.get(currentId)
  if (local) cards.delete(local.root.id)
  const selected = [...cards.values()].map(({ root, visible, result }) => {
    const tree = visible ? roots.get(root.id) ?? childActivity(root, sources)
      : projectAttentionTree(restrictedTree(root, !!result, requests.has(root.id)), { attention, failures })
    return cardFromTree(tree, sources.background, visible ? profiles.get(root.profileId) ?? root.profileId : '', t)
  })
  const visibleTracking = { get: (id: number) => cards.get(id)?.visible ? tracking.get(id) : undefined }
  return { details: cards, cards: projectViewedOverviewCards(selected.sort(compareOverviewCards), viewed), sources: sourceIds, tracking: visibleTracking, local }
}

const emptyBackground = new Map()
function restrictedTree(root: ConversationSummary, resultShown: boolean, requested: boolean) {
  const peer: ConversationSummary = { ...root, status: resultShown ? 'done' : 'idle', unread: resultShown && root.unread,
    pendingAskCount: Number(requested), contextUsage: undefined, lastError: undefined, doing: undefined,
    pinned: false, runStartedAt: undefined, pendingAskSince: undefined, runDurationMs: undefined }
  return aggregateAttentionTree(peer, [peer], emptyBackground)
}
