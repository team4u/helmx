import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorSlot } from '../shell/WorkspaceEditors.js'
import { useConversations } from '../lib/store-context.js'
import { useRetainedConversationWindows } from '../lib/store/use-retained-conversation-windows.js'
import { getComposerDirtySummary } from './conversation-stores.js'
import { ConversationEditor } from './ConversationEditor.js'
import {
  DEFAULT_CONVERSATION_WINDOW_LIMIT,
  busyConversationIds, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'

export interface ConversationWindowStageProps { activeConversationId: number | null; limit?: number; assistantHome?: boolean }

const ConversationWindowFrame = memo(function ConversationWindowFrame({ conversationId, visible, assistantHome }: { conversationId: number; visible: boolean; assistantHome?: boolean }) {
  return <EditorSlot name={`c:${conversationId}`} panel="primary" active visible={visible}>
    <ConversationEditor panel="primary" conversationId={conversationId} visible={visible} assistantHome={assistantHome} />
  </EditorSlot>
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
    setWindows((cur) => touchConversationWindows(cur, activeConversationId, limit, busyIdsRef.current, getComposerDirtySummary().conversationIds))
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
