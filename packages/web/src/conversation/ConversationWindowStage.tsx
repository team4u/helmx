import { memo, useLayoutEffect, useMemo, useState } from 'react'
import { workspaceContentKey } from '../lib/target-path-model.js'
import { EditorSlot } from '../shell/WorkspaceEditors.js'
import { useAuthenticated, useHelmxExternalStore } from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { useRetainedConversationWindows } from '../lib/store/use-retained-conversation-windows.js'
import { getComposerDirtySummary } from './composer-dirty.js'
import { ConversationEditor } from './ConversationEditor.js'
import {
  DEFAULT_CONVERSATION_WINDOW_LIMIT,
  busyConversationIds, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'

export interface ConversationWindowStageProps { activeConversationId: number | null; limit?: number }

const ConversationWindowFrame = memo(function ConversationWindowFrame({ conversationId, visible }: { conversationId: number; visible: boolean }) {
  return <EditorSlot name={workspaceContentKey({ kind: 'conversation', conversationId })} panel="primary" active visible={visible}>
    <ConversationEditor panel="primary" conversationId={conversationId} visible={visible} />
  </EditorSlot>
})

export function ConversationWindowStage({ activeConversationId, limit = DEFAULT_CONVERSATION_WINDOW_LIMIT }: ConversationWindowStageProps) {
  const authenticated = useAuthenticated()
  const cache = useHelmxExternalStore()?.requestActions.conversationSummaries
  const [windows, setWindows] = useState<ReadonlyArray<ConversationWindowEntry>>([])
  const retained = useMemo(() => new Set(windows.map(window => window.conversationId)), [windows])
  const { missing } = useRetainedConversationSummaries(retained)

  useLayoutEffect(() => {
    if (activeConversationId === null || !authenticated) return
    setWindows((cur) => {
      const busy = busyConversationIds(cur, id => cache?.getConversationSummaryState(id)?.summary)
      return touchConversationWindows(cur, activeConversationId, limit, busy, getComposerDirtySummary().conversationIds)
    })
  }, [activeConversationId, authenticated, cache, limit])

  useRetainedConversationWindows(windows, 'primary')

  useLayoutEffect(() => {
    if (!authenticated) {
      setWindows((cur) => cur.length ? [] : cur)
      return
    }
    if (missing.size) setWindows((cur) => pruneConversationWindows(cur,
      new Set(cur.map(window => window.conversationId).filter(id => !missing.has(id)))))
  }, [authenticated, missing])

  return (
    <div className={activeConversationId === null ? 'conversation-window-stage is-idle' : 'conversation-window-stage'} data-conversation-windows={windows.length}>
      {windows.map(({ conversationId }) => (
        <ConversationWindowFrame key={conversationId} conversationId={conversationId}
          visible={conversationId === activeConversationId} />
      ))}
    </div>
  )
}
