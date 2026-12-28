import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { PaneShortcutContext, PluginClientContext, type ConversationDraftInput, type ConversationDraftProps } from '@helmx/plugin-client'
import { Callout, LoadingState, ScreenTopbarNavigationContext, ScreenTopbarTrailingContext, UiScopeContext, UiStateScopeContext, useKeepAliveCleanup, useUiStateStore } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import { contextReferenceKey } from './context-references.js'
import { useHelmxExternalStore, useProfilesSlice } from '../lib/store-context.js'
import { AgentStandbyPane } from './AgentStandbyPane.js'
import {
  clearStandbyDraft, getStandbyDraft, standbyDraftKey, updateStandbyDraft, useStandbyDraft,
} from './agent-standby/standby-drafts.js'
import { standbyDraftScopeKey } from './composer-persistence.js'
import { ConversationPane } from './ConversationPane.js'
import { ConversationDirtySinkContext } from './conversation-window-model.js'

/** A pane inside a plugin owns its composer, shortcuts and header independently of the enclosing pane. */
export function EmbeddedConversation({ conversationId, entryId, askId, onAskSelect, staged }: {
  conversationId: number; entryId?: number; askId?: string; onAskSelect?: ComponentProps<typeof ConversationPane>['onAskSelect']; staged: boolean
}) {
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
                <ConversationPane conversationId={conversationId} initialEntryId={entryId} initialAskId={askId} onAskSelect={onAskSelect} isSplit staged={staged} />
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
  const host = useHelmxExternalStore()
  const { profilesLoaded } = useProfilesSlice()
  const { t, locale } = useWebLocale()
  const [address, select] = useState<ConversationDraftInput & { profileId: string }>()
  const key = address && standbyDraftKey({ panel: 'primary', ...address, purpose })
  const draft = useStandbyDraft(key ?? '')
  const initialized = useRef(false)
  const changing = !!initial && (!address || initial.destinationKey !== address.destinationKey)
  const locked = draft.sending || draft.conversationId !== undefined
  useLayoutEffect(() => {
    if (!changing || locked) return
    const profileId = initial.profileId ?? (profilesLoaded && host && defaultTopicProfile(host))
    if (!profileId) return
    const next = { ...initial, profileId }
    const to = standbyDraftKey({ panel: 'primary', ...next, purpose })
    const previous = key && getStandbyDraft(key)
    if (previous && (previous.sending || previous.conversationId !== undefined)) return
    // Only the supplied references change with the destination. Keep user additions and removals.
    const references = previous && address ? previous.references.flatMap(ref => {
      const i = address.references.findIndex(item => contextReferenceKey(item) === contextReferenceKey(ref))
      return i < 0 ? [ref] : next.references.slice(i, i + 1)
    }) : next.references
    if (key) {
      clearStandbyDraft(key)
      store?.evictScope(standbyDraftScopeKey(key))
    }
    updateStandbyDraft(to, previous ? {
      text: previous.text, templateSession: previous.templateSession, references, localFiles: previous.localFiles,
      inputMeta: previous.inputMeta, uneditedPrefill: previous.uneditedPrefill,
      model: previous.model, thinkingLevel: previous.thinkingLevel, nextTurnModel: previous.nextTurnModel,
      nextTurnThinkingLevel: previous.nextTurnThinkingLevel, templateModelRollback: previous.templateModelRollback,
    } : { text: next.text, references, uneditedPrefill: true })
    initialized.current = true
    select(next)
  }, [changing, locked, key, address, initial, profilesLoaded, host, store])
  useKeepAliveCleanup(() => {
    initialized.current = false
    if (!key || getStandbyDraft(key).sending) return
    clearStandbyDraft(key)
    store?.evictScope(standbyDraftScopeKey(key))
  })
  const editor = changing ? (profilesLoaded ? <Callout tone="warn">{locale === 'zh-CN' ? '没有可用于新建会话的角色。' : 'No agent is available for a new conversation.'}</Callout>
    : <LoadingState label={t('composer.standby.loadingProfile')} />) : address && <AgentStandbyPane embedded profileId={address.profileId} nodeId={address.nodeId} cwd={address.cwd}
    draftScope={address.draftScope} purpose={{ key: purpose, action, isDialogOpen: () => initialized.current, onAccepted,
      select: ({ profileId, nodeId, cwd }) => select({ ...address, profileId, nodeId, cwd }),
    }} />
  return children(editor, draft.sending, {
    anchored: draft.conversationId !== undefined, text: draft.text, references: draft.references,
    hasFiles: draft.localFiles.length + draft.uploaded.length > 0, hasTemplate: !!draft.templateSession, hasInputMeta: !!draft.inputMeta,
  })
}
