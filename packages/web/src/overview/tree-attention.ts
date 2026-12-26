import type { AskSpec, ConversationSummary } from '@helmx/protocol/browser'
import type { AttentionTreeAggregate } from '../shell/attention-model.js'
import { overviewTreeBucket } from './overview-model.js'

export type PendingRequests = ReadonlyMap<number, readonly AskSpec[]>
export const attentionPriority = { question: 0, blocked: 1, error: 2 }
export interface AttentionItem {
  kind: keyof typeof attentionPriority
  source: ConversationSummary
  ask?: AskSpec
  at: number
}

export function compareAttention(a: AttentionItem, b: AttentionItem) {
  return attentionPriority[a.kind] - attentionPriority[b.kind] || b.at - a.at || b.source.id - a.source.id
    || (a.ask?.id ?? '').localeCompare(b.ask?.id ?? '')
}

const empty: readonly AttentionItem[] = []

export function needsAttention(tree: AttentionTreeAggregate, asks: PendingRequests, attention: ReadonlySet<number>) {
  return overviewTreeBucket(tree, attention) === 'needs_attention' || (asks.size > 0 && tree.members.some(c =>
    asks.get(c.id)?.some(ask => ask.status === 'pending' && ask.conversationId === c.id)))
}

/** A request can precede its summary over SSE. A waiting summary alone never identifies an approval. */
export function treeAttention(tree: AttentionTreeAggregate, asks: PendingRequests, attention: ReadonlySet<number>, members = tree.members): readonly AttentionItem[] {
  if (!needsAttention(tree, asks, attention)) return empty
  const items: AttentionItem[] = []
  const seen = new Set<string>()
  for (const source of members) {
    const start = items.length
    for (const ask of asks.get(source.id) ?? []) {
      if (ask.status !== 'pending' || ask.conversationId !== source.id || seen.has(ask.id)) continue
      seen.add(ask.id)
      items.push({ kind: 'question', source, ask, at: ask.createdAt })
    }
    if (items.length > start) continue
    if (source.status === 'blocked' || source.pendingAskCount) items.push({ kind: 'blocked', source, at: source.updatedAt })
    else if (source.status === 'error') items.push({ kind: 'error', source, at: source.updatedAt })
  }
  if (!items.length && members === tree.members && attention.has(tree.root.id) && overviewTreeBucket(tree, attention) === 'needs_attention') {
    items.push({ kind: 'blocked', source: tree.root, at: tree.root.updatedAt })
  }
  return items.sort(compareAttention)
}
