import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import { useConversations, useStoreActions } from '../lib/store-context.js'
import { useRetainedConversationWindows } from '../lib/store/use-retained-conversation-windows.js'
import { ConversationPane } from './ConversationPane.js'
import {
  ConversationDirtySinkContext, DEFAULT_CONVERSATION_WINDOW_LIMIT,
  busyConversationIds, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'

export interface ConversationWindowStageProps { activeConversationId: number | null; limit?: number; assistantHome?: boolean }

const ConversationWindowFrame = memo(function ConversationWindowFrame({ conversationId, visible, assistantHome }: { conversationId: number; visible: boolean; assistantHome?: boolean }) {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({ panel: 'primary', conversationId, visible, loadConversationDetail })
  return (
    <ConversationDirtySinkContext.Provider value={dirtySink}>
      <KeepAliveBoundary active={visible}>
        <ConversationPane assistantHome={assistantHome} conversationId={conversationId} staged={visible} />
      </KeepAliveBoundary>
    </ConversationDirtySinkContext.Provider>
  )
})

export function ConversationWindowStage({ activeConversationId, assistantHome, limit = DEFAULT_CONVERSATION_WINDOW_LIMIT }: ConversationWindowStageProps) {
  const conversations = useConversations()
  const [windows, setWindows] = useState<ReadonlyArray<ConversationWindowEntry>>([])
  const catalogLoadedRef = useRef(false)
  const busyIds = useMemo(() => busyConversationIds(conversations), [conversations])
  const busyIdsRef = useRef(busyIds)
  busyIdsRef.current = busyIds

  useLayoutEffect(() => {
    if (activeConversationId === null) return
    setWindows((cur) => touchConversationWindows(cur, activeConversationId, limit, busyIdsRef.current))
  }, [activeConversationId, limit])

  useRetainedConversationWindows(windows, 'primary')

  useLayoutEffect(() => {
    if (conversations.length > 0) {
      catalogLoadedRef.current = true
      setWindows((cur) => pruneConversationWindows(cur, new Set(conversations.map((c) => c.id))))
    } else if (catalogLoadedRef.current) {
      catalogLoadedRef.current = false
      setWindows((cur) => (cur.length === 0 ? cur : []))
    }
  }, [conversations])

  return (
    <div className={activeConversationId === null ? 'conversation-window-stage is-idle' : 'conversation-window-stage'} data-conversation-windows={windows.length}>
      {windows.map(({ conversationId }) => (
        <ConversationWindowFrame key={conversationId} conversationId={conversationId}
          assistantHome={assistantHome && conversationId === activeConversationId} visible={conversationId === activeConversationId} />
      ))}
    </div>
  )
}
