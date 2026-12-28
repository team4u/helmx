import { useEffect, useState } from 'react'
import { CONVERSATION_TREE_MAX_ANCESTORS, type ConversationSummary } from '@helmx/protocol/browser'
import { useHelmxExternalStore } from '../store-context.js'

interface RetainedSummaries {
  summaries: ConversationSummary[]
  pending: ReadonlySet<number>
  missing: ReadonlySet<number>
}

const EMPTY: RetainedSummaries = { summaries: [], pending: new Set(), missing: new Set() }

/** Subscribe to explicit IDs and keep any ancestors needed by the caller in the same summary cache. */
export function useRetainedConversationSummaries(ids: ReadonlySet<number>, includeAncestors = false): RetainedSummaries {
  const cache = useHelmxExternalStore()?.requestActions.conversationSummaries
  const key = [...ids].sort((a, b) => a - b).join(',')
  const [state, setState] = useState<{ key: string; cache: typeof cache; includeAncestors: boolean; data: RetainedSummaries }>()
  useEffect(() => {
    if (!cache || !key) { setState(undefined); return }
    const targets = key.split(',').map(Number)
    const subscriptions = new Map<number, () => void>()
    const maxDepth = includeAncestors ? CONVERSATION_TREE_MAX_ANCESTORS : 0
    const update = () => {
      const summaries = new Map<number, ConversationSummary>()
      const pending = new Set<number>()
      const missing = new Set<number>()
      const needed = new Set<number>()
      for (const target of targets) {
        let id: number | undefined = target
        const seen = new Set<number>()
        for (let depth = 0; id !== undefined && depth <= maxDepth && !seen.has(id); depth++) {
          seen.add(id)
          needed.add(id)
          if (!subscriptions.has(id)) subscriptions.set(id, cache.subscribeConversationSummaryState(id, update))
          const summaryState = cache.getConversationSummaryState(id)
          if (!summaryState) pending.add(target)
          if (summaryState?.missing && id === target) missing.add(target)
          if (!summaryState?.summary) break
          summaries.set(id, summaryState.summary)
          id = summaryState.summary.parentConversationId
        }
      }
      for (const [id, stop] of subscriptions) if (!needed.has(id)) { stop(); subscriptions.delete(id) }
      setState({ key, cache, includeAncestors, data: { summaries: [...summaries.values()], pending, missing } })
    }
    update()
    return () => { for (const stop of subscriptions.values()) stop() }
  }, [cache, key, includeAncestors])
  if (!ids.size) return EMPTY
  return state?.key === key && state.cache === cache && state.includeAncestors === includeAncestors ? state.data : { ...EMPTY, pending: ids }
}
