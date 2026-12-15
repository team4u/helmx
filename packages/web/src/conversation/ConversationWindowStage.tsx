import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import { HelmxExternalStoreContext, useConversations, useStoreActions } from '../lib/store-context.js'
import { ConversationPane } from './ConversationPane.js'
import {
  ConversationDirtySinkContext, DEFAULT_CONVERSATION_WINDOW_LIMIT,
  pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'

export interface ConversationWindowStageProps { activeConversationId: number | null; limit?: number }

function ConversationWindowFrame({ conversationId, visible }: { conversationId: number; visible: boolean }) {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({ frameDirtyKey: `conversation-window:${conversationId}`, conversationId, visible, loadConversationDetail })
  return (
    <ConversationDirtySinkContext.Provider value={dirtySink}>
      <KeepAliveBoundary active={visible}>
        <ConversationPane conversationId={conversationId} staged={visible} />
      </KeepAliveBoundary>
    </ConversationDirtySinkContext.Provider>
  )
}

export function ConversationWindowStage({ activeConversationId, limit = DEFAULT_CONVERSATION_WINDOW_LIMIT }: ConversationWindowStageProps) {
  const externalStore = useContext(HelmxExternalStoreContext)
  const conversations = useConversations()
  const [windows, setWindows] = useState<ReadonlyArray<ConversationWindowEntry>>([])
  const catalogLoadedRef = useRef(false)
  const stageTokenRef = useRef<symbol | null>(null)
  const busyIdsRef = useRef<ReadonlySet<number>>(new Set())
  busyIdsRef.current = new Set(conversations.filter((c) => c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0).map((c) => c.id))

  useLayoutEffect(() => {
    if (!externalStore) return
    const token = Symbol('conversation-window-stage')
    stageTokenRef.current = token
    externalStore.attachWindowStage(token)
    return () => { if (stageTokenRef.current === token) stageTokenRef.current = null; externalStore.detachWindowStage(token) }
  }, [externalStore])

  useLayoutEffect(() => {
    if (activeConversationId !== null) setWindows((cur) => touchConversationWindows(cur, activeConversationId, limit, busyIdsRef.current))
  }, [activeConversationId, limit])

  useLayoutEffect(() => {
    if (externalStore && stageTokenRef.current !== null) externalStore.syncRetainedConversationWindows(stageTokenRef.current, windows.map((w) => w.conversationId))
  }, [externalStore, windows])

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
      {windows.map((w) => <ConversationWindowFrame key={w.conversationId} conversationId={w.conversationId} visible={w.conversationId === activeConversationId} />)}
    </div>
  )
}
