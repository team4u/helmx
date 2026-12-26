import { useCallback, useEffect, useMemo, useState } from 'react'
import { CONVERSATION_THREADS_SLOT, type ConversationSummary, type ConversationThreadAnchors } from '@helmx/protocol/browser'
import { useHelmxSelector, usePluginCatalogReady, useStoreActions } from '../../lib/store-context.js'
import { matchesUiScope } from '../../lib/types.js'
import type { TimelineItem } from '../timeline-model.js'

const noAnchors: readonly ConversationThreadAnchors[] = []

export function useThreadView(conversation: ConversationSummary | undefined, staged: boolean, isSplit: boolean) {
  const { openTarget } = useStoreActions()
  const catalogReady = usePluginCatalogReady()
  const enabled = useHelmxSelector(s => !!conversation && staged && s.groupedUi.pluginSlots.some(({ spec }) =>
    spec.target === CONVERSATION_THREADS_SLOT && matchesUiScope(conversation, spec.scope)))
  const requested = useHelmxSelector(({ nav: { primaryTarget } }) => staged && !isSplit && primaryTarget.kind === 'conversation' &&
    primaryTarget.conversationId === conversation?.id ? primaryTarget.view ?? 'chat' : undefined)
  const view = enabled ? requested : undefined
  const id = conversation?.id
  const select = useCallback((map: boolean) => {
    if (id !== undefined) openTarget({ kind: 'conversation', conversationId: id, ...(map && { view: 'map' as const }) }, { history: 'replace' })
  }, [id, openTarget])
  const onBack = useCallback(() => select(false), [select])
  // Retiring the contribution must also restore the timeline’s read receipts and canonical URL.
  useEffect(() => { if (catalogReady && !enabled && requested === 'map') onBack() }, [catalogReady, enabled, requested, onBack])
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
      if (calls.size) for (const segment of item.segments) {
        for (const step of segment.kind === 'step-group' ? segment.steps : [segment]) {
          if (step.kind === 'tool' && step.tool.callId && calls.has(step.tool.callId)) callIds.push(step.tool.callId)
        }
      }
      if (callIds.length || item.entryIds.some(entry => entries.has(entry))) return { entryIds: item.entryIds, callIds }
    }
  }, [sources])
  return { enabled, view, select, onBack, registerAnchors, match }
}
