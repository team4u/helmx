import { KeepAliveBoundary } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import type { FocusedPanel } from '../lib/types.js'
import { ConversationPane } from './ConversationPane.js'
import { ConversationDirtySinkContext } from './conversation-window-model.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'

export function ConversationEditor({ conversationId, visible, panel, assistantHome }: {
  conversationId: number; visible: boolean; panel: FocusedPanel; assistantHome?: boolean
}) {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({ panel, conversationId, visible, loadConversationDetail })
  return <ConversationDirtySinkContext.Provider value={dirtySink}>
    <KeepAliveBoundary active={visible}>
      <ConversationPane conversationId={conversationId} isSplit={panel === 'split'} staged={visible} assistantHome={assistantHome} />
    </KeepAliveBoundary>
  </ConversationDirtySinkContext.Provider>
}
