import { useEffect, useState } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { useConversationSummary } from '../lib/store-context.js'
import { useTaskPreviewTail } from '../shell/task-preview-tail.js'

const EMPTY: ConversationEntry[] = []

export function useOverviewResultTail(result: ConversationSummary | undefined) {
  const summary = useConversationSummary(result?.id)
  const liveTail = useTaskPreviewTail(summary?.id)
  const id = !summary && result?.lastEntryId ? result.id : undefined
  const version = `${id}:${result?.lastEntryId}:${result?.completionSeq}`
  const [cold, setCold] = useState<{ version: string; entries: ConversationEntry[] }>()
  useEffect(() => {
    if (id === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    void coreRpc.call('conversations.get', { conversationId: id, limit: 8, view: 'compact' }, { signal }).then(detail => {
      if (!signal.aborted && 'entries' in detail) setCold({ version, entries: detail.entries })
    }, () => {
      if (!signal.aborted) setCold({ version, entries: EMPTY })
    })
    return () => controller.abort()
  }, [id, version])
  return id === undefined ? liveTail : cold?.version === version ? cold.entries : EMPTY
}
