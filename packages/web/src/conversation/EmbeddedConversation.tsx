import { useId } from 'react'
import { PaneShortcutContext, PluginClientContext } from '@helmx/plugin-client'
import { ScreenTopbarNavigationContext, ScreenTopbarTrailingContext, UiScopeContext, UiStateScopeContext } from '@helmx/ui'
import { ConversationPane } from './ConversationPane.js'
import { ConversationDirtySinkContext } from './conversation-window-model.js'

/** A pane inside a plugin owns its composer, shortcuts and header independently of the enclosing pane. */
export function EmbeddedConversation({ conversationId, entryId, staged }: { conversationId: number; entryId?: number; staged: boolean }) {
  const id = useId()
  return <PluginClientContext.Provider value={null}>
    <UiScopeContext.Provider value={undefined}>
      <UiStateScopeContext.Provider value={null}>
        <PaneShortcutContext.Provider value={id}>
          <ScreenTopbarNavigationContext.Provider value={{}}>
            <ScreenTopbarTrailingContext.Provider value={null}>
              <ConversationDirtySinkContext.Provider value={null}>
                <ConversationPane conversationId={conversationId} initialEntryId={entryId} isSplit staged={staged} />
              </ConversationDirtySinkContext.Provider>
            </ScreenTopbarTrailingContext.Provider>
          </ScreenTopbarNavigationContext.Provider>
        </PaneShortcutContext.Provider>
      </UiStateScopeContext.Provider>
    </UiScopeContext.Provider>
  </PluginClientContext.Provider>
}
