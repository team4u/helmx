import { useCallback, useRef, useState } from 'react'
import { conversationsApi } from '../lib/api.js'
import { useStoreActions } from '../lib/store-context.js'
import type { ToolTrace } from './timeline-model.js'

export type ToolResultFullTextPhase = 'preview' | 'loading' | 'failed' | 'complete'
export interface ToolResultFullTextState { phase: ToolResultFullTextPhase; error?: string; load: () => void }

const canonicalEntryId = (v: string): number | undefined => {
  if (!/^[0-9]+$/.test(v)) return undefined
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function useToolResultFullText(tool: ToolTrace, conversationId: number): ToolResultFullTextState {
  const { backfillConversationEntry } = useStoreActions()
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
        const req = canonicalEntryId(requestedEntryId)
        const ret = entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string' && typeof (entry as { kind?: unknown }).kind === 'string'
          ? canonicalEntryId((entry as { id: string }).id)
          : undefined
        if (req === undefined || ret === undefined || req !== ret) {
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
