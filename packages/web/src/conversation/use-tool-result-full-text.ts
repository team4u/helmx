import type { ConversationEntry } from '@helmx/protocol/browser'
import { useCallback, useRef, useState } from 'react'
import { conversationsApi } from '../lib/api.js'
import { useStoreActions } from '../lib/store-context.js'
import type { ToolTrace } from './timeline-model.js'

export type ToolResultFullTextPhase = 'preview' | 'loading' | 'failed' | 'complete'
export interface ToolResultFullTextState { phase: ToolResultFullTextPhase; error?: string; load: () => void }

export type BackfillEntry = (conversationId: number, entry: ConversationEntry) => void

export function useToolResultFullText(tool: ToolTrace, conversationId: number, backfill?: BackfillEntry): ToolResultFullTextState {
  const actions = useStoreActions()
  const backfillConversationEntry = backfill ?? actions.backfillConversationEntry
  const [phase, setPhase] = useState<ToolResultFullTextPhase>('preview')
  const [error, setError] = useState<string | undefined>(undefined)
  const inFlight = useRef(false)

  const load = useCallback(() => {
    if (inFlight.current || !tool.resultTruncation) return
    if (!tool.resultEntryId) { setPhase('failed'); setError('Truncation marker missing entry location (resultEntryId); cannot fetch full text'); return }
    if (!backfillConversationEntry) { setPhase('failed'); setError('Current host does not support entry backfill'); return }
    const requestedEntryId = tool.resultEntryId
    inFlight.current = true
    setPhase('loading')
    setError(undefined)
    void conversationsApi.getEntry(conversationId, requestedEntryId)
      .then((entry) => {
        if (entry?.id !== requestedEntryId || entry.kind !== 'pi.tool-result') {
          setPhase('failed'); setError('Server returned an entry shape or id mismatching the request; backfill refused'); return
        }
        backfillConversationEntry(conversationId, entry)
        setPhase('complete')
      })
      .catch((err: unknown) => { setPhase('failed'); setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { inFlight.current = false })
  }, [backfillConversationEntry, conversationId, tool.resultTruncation, tool.resultEntryId])

  return { phase, ...(error !== undefined ? { error } : {}), load }
}
