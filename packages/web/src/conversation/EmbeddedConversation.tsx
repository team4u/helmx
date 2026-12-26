import { useId, useLayoutEffect, useRef, useState } from 'react'
import { PaneShortcutContext, PluginClientContext, type ConversationDraftProps } from '@helmx/plugin-client'
import { ScreenTopbarNavigationContext, ScreenTopbarTrailingContext, UiScopeContext, UiStateScopeContext, useKeepAliveCleanup, useUiStateStore } from '@helmx/ui'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { AgentStandbyPane } from './AgentStandbyPane.js'
import {
  clearStandbyDraft, getStandbyDraft, standbyDraftKey, updateStandbyDraft, useStandbyDraft,
} from './agent-standby/standby-drafts.js'
import { standbyDraftScopeKey } from './composer-persistence.js'
import { ConversationPane } from './ConversationPane.js'
import { ConversationDirtySinkContext } from './conversation-window-model.js'

/** A pane inside a plugin owns its composer, shortcuts and header independently of the enclosing pane. */
export function EmbeddedConversation({ conversationId, entryId, staged }: { conversationId: number; entryId?: number; staged: boolean }) {
  const id = useId()
  const store = useHelmxExternalStore()
  // Activity disconnects subscriptions on suspension, but the reader still needs its loaded history.
  const retained = useRef<{ id: number; release: () => void } | null>(null)
  useLayoutEffect(() => {
    if (!store || retained.current?.id === conversationId) return
    retained.current?.release()
    retained.current = { id: conversationId, release: store.retainConversationDetail(conversationId) }
  }, [store, conversationId])
  useKeepAliveCleanup(() => { retained.current?.release(); retained.current = null })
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

/** Keep the draft outside the responsive dialog so switching shells never replaces the user's edits. */
export function ConversationDraft({ initial, action, onAccepted, children }: ConversationDraftProps) {
  const purpose = useId()
  const store = useUiStateStore()
  const [selection, select] = useState<{ profileId: string; nodeId?: string; cwd?: string }>()
  const address = selection ?? initial
  const draftScope = initial?.draftScope
  const key = address && standbyDraftKey({ panel: 'primary', ...address, draftScope, purpose })
  const { sending } = useStandbyDraft(key ?? '')
  const initialized = useRef(false)
  useLayoutEffect(() => {
    if (initialized.current || !initial || !key) return
    initialized.current = true
    updateStandbyDraft(key, { text: initial.text, references: initial.references, uneditedPrefill: true })
  }, [key, initial])
  useKeepAliveCleanup(() => {
    initialized.current = false
    if (!key || getStandbyDraft(key).sending) return
    clearStandbyDraft(key)
    store?.evictScope(standbyDraftScopeKey(key))
  })
  const editor = address && <AgentStandbyPane embedded profileId={address.profileId} nodeId={address.nodeId} cwd={address.cwd}
    draftScope={draftScope} purpose={{ key: purpose, action, isDialogOpen: () => initialized.current, onAccepted,
      select: ({ profileId, nodeId, cwd }) => select({ profileId, nodeId, cwd }),
    }} />
  return children(editor, sending)
}
