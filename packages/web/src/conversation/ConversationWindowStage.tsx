import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import { useConversations, useStoreActions } from '../lib/store-context.js'
import { useRetainedConversationWindows } from '../lib/store/use-retained-conversation-windows.js'
import { ConversationPane } from './ConversationPane.js'
import {
  ConversationDirtySinkContext, DEFAULT_CONVERSATION_WINDOW_LIMIT,
  busyConversationIds, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'
import { usePaneHost, type PanePlacement } from '../shell/pane-host.js'
import { FloatedPageNotice, PageFrame } from '../shell/PageFrame.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'

export interface ConversationWindowStageProps { activeConversationId: number | null; limit?: number; assistantHome?: boolean }

const ConversationWindowFrame = memo(function ConversationWindowFrame({ conversationId, visible, placement, assistantHome }: { conversationId: number; visible: boolean; assistantHome?: boolean; placement?: PanePlacement }) {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({ panel: 'primary', conversationId, visible, loadConversationDetail })
  return (
    <PageFrame placement={placement}>
      <ConversationDirtySinkContext.Provider value={dirtySink}>
        <KeepAliveBoundary active={visible}>
          <ConversationPane assistantHome={assistantHome} conversationId={conversationId} staged={visible} onOpenPaneWorkbench={placement?.workbench} />
        </KeepAliveBoundary>
      </ConversationDirtySinkContext.Provider>
    </PageFrame>
  )
})

export function ConversationWindowStage({ activeConversationId, assistantHome, limit = DEFAULT_CONVERSATION_WINDOW_LIMIT }: ConversationWindowStageProps) {
  const conversations = useConversations()
  const { placements, retained, returnToPage } = usePaneHost()
  const activeKey = `c/${activeConversationId}`
  const [windows, setWindows] = useState<ReadonlyArray<ConversationWindowEntry>>([])
  const catalogLoadedRef = useRef(false)
  const busyIds = useMemo(() => busyConversationIds(conversations), [conversations])
  const busyIdsRef = useRef(busyIds)
  busyIdsRef.current = busyIds

  useLayoutEffect(() => {
    const active = new Set<number>()
    for (const { target } of placements.values()) if (target.kind === 'conversation') active.add(target.conversationId)
    if (activeConversationId !== null) active.add(activeConversationId)
    if (active.size === 0) return
    setWindows((cur) => {
      let next = cur
      for (const id of active) {
        if (id !== activeConversationId && next.some((w) => w.conversationId === id)) continue
        next = touchConversationWindows(next, id, limit, busyIdsRef.current, retained)
      }
      return next
    })
  }, [activeConversationId, limit, placements, retained])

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
      {placements.has(activeKey) && <FloatedPageNotice onReturn={() => returnToPage(activeKey)} />}
      {windows.map(({ conversationId }) => {
        const placement = placements.get(`c/${conversationId}`)
        return <ConversationWindowFrame key={conversationId} conversationId={conversationId} assistantHome={assistantHome && conversationId === activeConversationId} visible={!!placement || conversationId === activeConversationId} placement={placement} />
      })}
    </div>
  )
}
