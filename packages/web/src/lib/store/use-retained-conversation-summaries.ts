import { useCallback } from 'react'
import { useConversationSummarySelection, type ConversationSummaryState } from '@helmx/plugin-client'
import { CONVERSATION_TREE_MAX_ANCESTORS, type ConversationSummary } from '@helmx/protocol/browser'
import { useHelmxExternalStore } from '../store-context.js'

export function useRetainedConversationSummaries(ids: ReadonlySet<number>, lineage: 'none' | 'parents' | 'parents-and-forks' = 'none', view: 'full' | 'list' = 'full') {
  const cache = useHelmxExternalStore()?.requestActions.conversationSummaries
  const select = useCallback((targets: number[], read: (id: number) => ConversationSummaryState | undefined) => {
    const summaries = new Map<number, ConversationSummary>()
    const pending = new Set<number>()
    const missing = new Set<number>()
    for (const target of targets) {
      const queue = new Map([[target, 0]])
      for (const [id, depth] of queue) {
        const state = read(id)
        if (!state) pending.add(target)
        if (state?.missing && id === target) missing.add(target)
        const summary = state?.summary
        if (!summary) continue
        summaries.set(id, summary)
        if (lineage === 'none' || depth >= CONVERSATION_TREE_MAX_ANCESTORS) continue
        const enqueue = (parent?: number) => {
          if (parent !== undefined && !queue.has(parent)) queue.set(parent, depth + 1)
        }
        enqueue(summary.parentConversationId)
        if (lineage === 'parents-and-forks') enqueue(summary.forkedFrom?.conversationId)
      }
    }
    return { summaries: [...summaries.values()], pending, missing }
  }, [lineage])
  return useConversationSummarySelection(view === 'list' ? cache?.list : cache, ids, select).value
}

export function useConversationLineage(conversationId: number | undefined) {
  return useRetainedConversationSummaries(new Set(conversationId === undefined ? [] : [conversationId]), 'parents-and-forks').summaries
}
