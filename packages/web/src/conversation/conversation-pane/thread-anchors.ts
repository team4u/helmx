import { useCallback, useMemo, useState } from 'react'
import { CONVERSATION_THREADS_SLOT, type ConversationSummary, type ConversationThreadAnchors } from '@helmx/protocol/browser'
import { useRelations } from '../../assistant/related-conversations.js'
import { useHelmxSelector } from '../../lib/store-context.js'
import { matchesUiScope } from '../../lib/types.js'
import { turnTools } from '../timeline-tools.js'
import type { TimelineItem } from '../timeline-model.js'

const noAnchors: readonly ConversationThreadAnchors[] = []

export function useThreadAnchors(conversation: ConversationSummary | undefined, staged: boolean) {
  const enabled = useHelmxSelector(s => !!conversation && staged && s.groupedUi.pluginSlots.some(({ spec }) =>
    spec.target === CONVERSATION_THREADS_SLOT && matchesUiScope(conversation, spec.scope)))
  const { relations: related, registerChanges } = useRelations()
  const [sources, setSources] = useState(noAnchors)
  const registerAnchors = useCallback((anchors: ConversationThreadAnchors) => {
    setSources(list => [...list, anchors])
    return () => setSources(list => list.filter(item => item !== anchors))
  }, [])
  // Only linked messages need a plugin mount, even in a very long history.
  const match = useMemo(() => {
    if (!sources.length) return
    const entries = new Set(sources.flatMap(s => s.entryIds))
    const calls = new Set(sources.flatMap(s => s.callIds))
    return (item: TimelineItem) => {
      if (item.kind === 'human') return item.entryId && entries.has(item.entryId) ? { entryIds: [item.entryId] } : undefined
      if (item.kind !== 'assistant') return
      const callIds: string[] = []
      if (calls.size) for (const tool of turnTools(item.segments)) {
        if (tool.callId && calls.has(tool.callId)) callIds.push(tool.callId)
      }
      if (callIds.length || item.entryIds.some(entry => entries.has(entry))) return { entryIds: item.entryIds, callIds }
    }
  }, [sources])
  return { enabled, registerAnchors, match, registerChanges, related }
}
