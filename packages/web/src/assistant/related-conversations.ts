import { projectAttentionTree } from '../shell/attention-model.js'
import { aggregateAttentionTree } from '../shell/attention-tree-index.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { useCallback, useMemo, useState } from 'react'
import type { ConversationRelation, ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationCardState, groupByStatus, type OverviewCardBucket } from '../overview/overview-model.js'
import { childActivity, type ActivityItem } from './activity-model.js'

export function useRelationOutlets() {
  const [sources, setSources] = useState<readonly (readonly ConversationRelation[])[]>([])
  const registerChanges = useCallback((items: readonly ConversationRelation[]) => {
    setSources(list => [...list, items])
    return () => setSources(list => list.filter(rows => rows !== items))
  }, [])
  const relations = useMemo(() => sources.flat(), [sources])
  const [outlets, setOutlets] = useState<ReadonlyMap<number, HTMLElement>>(new Map())
  const attach = useCallback((id: number, node: HTMLElement | null) => {
    setOutlets(previous => {
      const next = new Map(previous)
      if (node) next.set(id, node)
      else next.delete(id)
      return next
    })
  }, [])
  return { relations, registerChanges, outlets, attach }
}

interface Details {
  root: ConversationSummary
  items: ActivityItem[]
  result?: ActivityItem
  hasWork?: boolean
  resultShown?: boolean
  related: boolean
  visible: boolean
  at: number
}
export type ChangeCard = Details & ReturnType<typeof conversationCardState>

export function changeGroups(items: ActivityItem[], relations: readonly ConversationRelation[],
  t: WebMessageTranslator, previous: ReadonlyMap<number, number>, sources: ConversationActivity, include?: readonly ConversationSummary[], currentId?: number) {
  const { tracking, viewed, asks } = sources
  const roots = sources.byRoot
  const cards = new Map<number, Details>()
  const work = new Map<string, Details>()
  const sourceIds = new Set<number>()
  const attention = new Set<number>()
  const failures = new Set<number>()
  const requests = new Set<number>()
  function add(root: ConversationSummary, at: number, visible: boolean) {
    let card = cards.get(root.id)
    if (!card) {
      card = { root, items: [], related: false, visible, at }
      cards.set(root.id, card)
    }
    card.at = Math.max(at, card.at)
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
    const card = add(root, row.updatedAt, !row.restricted)
    card.related = true
    if (row.completionSeq && row.completionSeq === root.completionSeq) card.resultShown = true
    if (row.source && root.id !== currentId) sourceIds.add(root.id)
    if (row.work) {
      card.hasWork = true
      const { pluginId, trackingDoc, workId } = row.work
      work.set(JSON.stringify([`${pluginId}/${trackingDoc}`, workId]), card)
      if (row.restricted && !row.source) workFacts(root.id, row.work)
    }
  }
  for (const item of items) {
    const childRequest = currentId !== undefined && item.ask && item.work?.target.id === currentId && item.source.id !== currentId
    const match = item.kind !== 'done' && !childRequest && item.work ? work.get(item.work.key) : undefined
    const target = childRequest ? item.source : item.root
    // A receipt grants no additional access to the worker’s tree.
    const card = match ?? cards.get(target.id) ?? add(target, item.at, !item.work?.crossScope)
    if (!card.visible && item.work && item.work.target.id === card.root.id) workFacts(card.root.id, item.work)
    if (item.kind === 'done') {
      // A plugin may show the result, but the completion belongs to its original conversation.
      card.result = item
      if (!item.work || card.hasWork) continue
    }
    if (card.related && item.source.id === card.root.id && (item.kind === 'running' || card.hasWork && item.kind === 'following')) continue
    if (!match || item.ask) card.items.push(item)
  }
  for (const root of include ?? []) add(root, root.updatedAt, true)
  // Keep local work outlets mounted without presenting the current chat as a peer.
  const local = currentId === undefined ? undefined : cards.get(currentId)
  if (local) cards.delete(local.root.id)
  const rank = (id: number) => previous.get(id) ?? Infinity
  const ordered = [...cards.values()].map(details => {
    const { root, visible, result } = details
    // Downstream executions are selected individually. A restricted link carries no ambient session state.
    const tree = visible ? roots.get(root.id) ?? childActivity(root, sources)
      : projectAttentionTree(restrictedTree(root, !!result, requests.has(root.id)), { attention, failures })
    return { ...details, ...conversationCardState(tree, viewed) }
  }).sort((a, b) => Number(!!b.items[0]?.ask) - Number(!!a.items[0]?.ask)
    || rank(a.root.id) - rank(b.root.id) || b.at - a.at || b.root.id - a.root.id)
  const visibleTracking = { get: (id: number) => cards.get(id)?.visible ? tracking.get(id) : undefined }
  const groups: { key: string; bucket?: OverviewCardBucket; label: string; cards: ChangeCard[] }[] = groupByStatus(ordered.filter(card => !sourceIds.has(card.root.id)), t, visibleTracking)
  if (sourceIds.size) groups.unshift({ key: 'source', label: t('shell.related.sources'), cards: ordered.filter(card => sourceIds.has(card.root.id)) })
  return { groups, local }
}

const emptyBackground = new Map()
function restrictedTree(root: ConversationSummary, resultShown: boolean, requested: boolean) {
  const peer: ConversationSummary = { ...root, status: resultShown ? 'done' : 'idle', unread: resultShown && root.unread,
    pendingAskCount: Number(requested), contextUsage: undefined, lastError: undefined, doing: undefined }
  return aggregateAttentionTree(peer, [peer], emptyBackground)
}
