import { useCallback, useMemo, useState } from 'react'
import { isConversationArchived, type ConversationRelation, type ConversationSummary, type ConversationTracking } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { groupByStatus, type OverviewCardBucket } from '../overview/overview-model.js'
import type { ActivityItem } from './activity-model.js'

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

export interface ChangeCard {
  root: ConversationSummary
  bucket: OverviewCardBucket
  signal?: ConversationRelation['signal']
  items: ActivityItem[]
  receipts: ActivityItem[]
  live?: ConversationSummary
  resultShown?: boolean
  related: boolean
  at: number
}

const priority = { failed: 4, blocked: 3, working: 2, done: 1 }
export function changeGroups(items: ActivityItem[], relations: readonly ConversationRelation[], summaries: ReadonlyMap<number, ConversationSummary>,
  t: WebMessageTranslator, previous: ReadonlyMap<number, number>, include?: readonly ConversationSummary[], followUp?: ReadonlyMap<number, ConversationTracking>, currentId?: number) {
  const cards = new Map<number, ChangeCard>()
  const tracking = new Map<number, ConversationTracking>()
  const work = new Map<string, ChangeCard>()
  const sourceIds = new Set<number>()
  function add(root: ConversationSummary, signal: ConversationRelation['signal'], state: ConversationTracking | undefined, at: number) {
    let card = cards.get(root.id)
    if (!card) {
      card = { root, items: [], receipts: [], related: false, bucket: 'quiet', at }
      cards.set(root.id, card)
    }
    card.at = Math.max(at, card.at)
    if (signal && (!card.signal || priority[signal] > priority[card.signal])) {
      card.signal = signal
      card.bucket = signal === 'working' ? 'running' : signal === 'done' ? 'unread_done' : 'needs_attention'
    }
    if (state && tracking.get(root.id) !== 'open') tracking.set(root.id, state)
    return card
  }
  for (const row of relations) {
    const root = summaries.get(row.conversationId)
    if (!root || isConversationArchived(root) || root.id === currentId && !row.work) continue
    const card = add(root, row.signal, row.tracking, row.updatedAt)
    card.related = true
    if (row.completionSeq && row.completionSeq === root.completionSeq) card.resultShown = true
    if (row.source && root.id !== currentId) sourceIds.add(root.id)
    if (row.work) {
      const { pluginId, trackingDoc, workId } = row.work
      work.set(JSON.stringify([`${pluginId}/${trackingDoc}`, workId]), card)
    }
  }
  for (const item of items) {
    const childRequest = currentId !== undefined && item.ask && item.work?.target.id === currentId && item.source.id !== currentId
    const match = !childRequest && item.work ? work.get(item.work.key) : undefined
    const signal = item.kind === 'error' || item.work?.executionFailed || item.source.status === 'error' && !item.work ? 'failed'
      : item.ask || item.kind === 'blocked' || item.kind === 'question' ? 'blocked'
      : item.kind === 'running' ? 'working' : item.kind === 'done' ? 'done' : undefined
    const card = add(childRequest ? item.source : match?.root ?? item.root, signal, item.kind === 'following' ? 'open' : undefined, item.at)
    if (item.kind === 'running' && (!match || match.root.id === item.root.id)) card.live = item.source
    // A plugin can own the visible result while the host still owns its read receipt.
    if (!item.seen && (item.kind === 'done' || item.progressKey)) card.receipts.push(item)
    // Relation details already expose their own phase, summary and actions. Preserve native receipts and exact requests.
    if (item.kind === 'done' && !item.work) continue
    if (item.kind === 'running' && card.related && item.source.id === card.root.id && !item.work && item.source.status === 'working') continue
    if (!match || item.ask) card.items.push(item)
  }
  for (const root of include ?? []) if (!cards.has(root.id)) add(root, undefined, followUp?.get(root.id), root.updatedAt)
  // Keep local work outlets mounted without presenting the current chat as a peer.
  const local = currentId === undefined ? undefined : cards.get(currentId)
  if (local) cards.delete(local.root.id)
  const rank = (id: number) => previous.get(id) ?? Infinity
  const ordered = [...cards.values()].sort((a, b) => Number(!!b.items[0]?.ask) - Number(!!a.items[0]?.ask)
    || rank(a.root.id) - rank(b.root.id) || b.at - a.at || b.root.id - a.root.id)
  const groups: { key: string; bucket?: OverviewCardBucket; label: string; cards: ChangeCard[] }[] = groupByStatus(ordered.filter(card => !sourceIds.has(card.root.id)), t, tracking).map(({ key, bucket, label, cards }) => ({
    key, bucket, label: key === 'bucket:quiet' ? t('shell.sidebar.recent') : label, cards,
  }))
  if (sourceIds.size) groups.unshift({ key: 'source', label: t('shell.related.sources'), cards: ordered.filter(card => sourceIds.has(card.root.id)) })
  return { groups, local }
}
