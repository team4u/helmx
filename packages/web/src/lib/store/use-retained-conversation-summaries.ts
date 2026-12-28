import { useEffect, useMemo, useState } from 'react'
import { CONVERSATION_TREE_MAX_ANCESTORS, type ConversationSummary } from '@helmx/protocol/browser'
import { useHelmxExternalStore } from '../store-context.js'

interface RetainedSummaries {
  summaries: ConversationSummary[]
  pending: ReadonlySet<number>
  missing: ReadonlySet<number>
}

const EMPTY: RetainedSummaries = { summaries: [], pending: new Set(), missing: new Set() }

/** Subscribe to explicit IDs and keep any ancestors needed by the caller in the same summary cache. */
export function useRetainedConversationSummaries(ids: ReadonlySet<number>, lineage: 'none' | 'parents' | 'parents-and-forks' = 'none'): RetainedSummaries {
  const cache = useHelmxExternalStore()?.requestActions.conversationSummaries
  const key = [...ids].sort((a, b) => a - b).join(',')
  const [state, setState] = useState<{ key: string; cache: typeof cache; lineage: typeof lineage; data: RetainedSummaries }>()
  useEffect(() => {
    if (!cache || !key) { setState(undefined); return }
    const targets = key.split(',').map(Number)
    const subscriptions = new Map<number, () => void>()
    const maxDepth = lineage === 'none' ? 0 : CONVERSATION_TREE_MAX_ANCESTORS
    const update = () => {
      const summaries = new Map<number, ConversationSummary>()
      const pending = new Set<number>()
      const missing = new Set<number>()
      const needed = new Set<number>()
      for (const target of targets) {
        const queue = [{ id: target, depth: 0 }]
        const seen = new Set([target])
        for (const { id, depth } of queue) {
          needed.add(id)
          if (!subscriptions.has(id)) subscriptions.set(id, cache.subscribeConversationSummaryState(id, update))
          const summaryState = cache.getConversationSummaryState(id)
          if (!summaryState) pending.add(target)
          if (summaryState?.missing && id === target) missing.add(target)
          const summary = summaryState?.summary
          if (!summary) continue
          summaries.set(id, summary)
          if (depth >= maxDepth) continue
          const enqueue = (parentId: number | undefined) => {
            if (parentId === undefined || seen.has(parentId)) return
            seen.add(parentId)
            queue.push({ id: parentId, depth: depth + 1 })
          }
          enqueue(summary.parentConversationId)
          if (lineage === 'parents-and-forks') enqueue(summary.forkedFrom?.conversationId)
        }
      }
      for (const [id, stop] of subscriptions) if (!needed.has(id)) { stop(); subscriptions.delete(id) }
      setState({ key, cache, lineage, data: { summaries: [...summaries.values()], pending, missing } })
    }
    update()
    return () => { for (const stop of subscriptions.values()) stop() }
  }, [cache, key, lineage])
  if (!ids.size) return EMPTY
  return state?.key === key && state.cache === cache && state.lineage === lineage ? state.data : { ...EMPTY, pending: ids }
}

export function useConversationLineage(conversationId: number | undefined) {
  const ids = useMemo(() => new Set(conversationId === undefined ? [] : [conversationId]), [conversationId])
  return useRetainedConversationSummaries(ids, 'parents-and-forks').summaries
}
