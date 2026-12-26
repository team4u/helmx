import { useState } from 'react'
import {
  Button, Callout, EmptyState, List, ListRow, LoadingState,
  ModalDialog, SearchBox, Stack, useScreenTopbarNavigation, useScreenTopbarTrailing, useWindowHeader,
} from '@helmx/ui'
import { PERSONAL_DRAFT_PURPOSE } from '../conversation/conversation-stores.js'
import { StandbyDraftPane } from '../conversation/GroupComposerHost.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useConversations, useHelmxExternalStore, useProfilesSlice, useSseConnected, useStoreActions, useUiPreferences } from '../lib/store-context.js'
import { isIndependent } from '../overview/conversation-groups.js'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import { ChangesButton } from './AssistantActivity.js'
import { canLinkAssistant, canUseAssistant } from './personal.js'

export function AssistantPicker({ close, isSplit }: { close: () => void; isSplit?: boolean }) {
  const { t } = useWebLocale()
  const { assistantConversationId } = useUiPreferences()
  const store = useHelmxExternalStore()
  const { setAssistantConversation, pushNotice, openTarget } = useStoreActions()
  const { directoryIssue, directories } = useConversationGrouping('status')
  const connected = useSseConnected()
  const [{ original, revision }] = useState(() => ({ original: assistantConversationId, revision: store?.getAssistantRevision() }))
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(40)
  const term = query.trim().toLocaleLowerCase()
  const choices = useConversations().filter(c => canLinkAssistant(c) && isIndependent(directories, c.id) &&
    (!term || `${c.title} #${c.id} ${c.profileId}`.toLocaleLowerCase().includes(term))).sort((a, b) => b.updatedAt - a.updatedAt)
  const choose = (id?: number) => {
    if (!store?.getAuthSlice().sseConnected || store.getAssistantRevision() !== revision) {
      close()
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.selectionChanged') })
      return
    }
    if (id !== undefined && !canUseAssistant(store.getState(), id)) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.unavailable') })
      return
    }
    close()
    if (id === original) return
    store.runInBatch(() => {
      setAssistantConversation(id)
      const current = isSplit ? store.getRightTarget() : store.getPrimaryTarget()
      // An unresolved shortcut is already replaced by the catalog reconciliation.
      if (current?.kind === 'conversation' && current.conversationId === original) {
        openTarget({ kind: 'assistant' }, { split: isSplit, tabMode: 'pinned' })
      }
    })
  }
  const title = t('shell.assistant.select')
  const body = <Stack gap="md" className="assistant-picker">
    <div className="text-muted">{t('shell.assistant.selectHint')}</div>
    {!connected ? <Callout tone="warn">{t('shell.connection.cannotConnect')}</Callout> : directoryIssue
      ? <ConversationScopeStatus issue={directoryIssue} onClear={close} /> : <>
        <SearchBox size="sm" value={query} onChange={setQuery} ariaLabel={t('shell.assistant.search')} placeholder={t('shell.assistant.search')} />
        {choices.length === 0 ? <EmptyState compact title={t('shell.overview.emptyFiltered')} /> : <List label={title} density="compact">
          {choices.slice(0, limit).map(c => <ListRow key={c.id} title={c.title || `#${c.id}`} meta={`#${c.id} · ${c.profileId}`}
            selected={c.id === assistantConversationId} onSelect={() => choose(c.id)} />)}
        </List>}
        {choices.length > limit && <Button size="sm" onClick={() => setLimit(limit + 40)}>{t('shell.assistant.more')}</Button>}
      </>}
    {assistantConversationId && <Button size="sm" disabled={!connected} onClick={() => choose()}>{t('shell.assistant.unset')}</Button>}
  </Stack>
  return <ModalDialog open title={title} onClose={close} size="sm">{body}</ModalDialog>
}

export function AssistantStandby({ isSplit = false }: { isSplit?: boolean }) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const { profilesLoaded } = useProfilesSlice()
  const { openTarget, reconnectLive } = useStoreActions()
  const { assistantConversationId: id } = useUiPreferences()
  const { directoryIssue } = useConversationGrouping('status')
  const { sseConnected: connected, ssePhase } = useAuthConnection()
  const [picker, setPicker] = useState(false)
  const navigation = useScreenTopbarNavigation()
  const trailing = useScreenTopbarTrailing()
  const ref = useWindowHeader<HTMLElement>()
  const label = t(id ? 'shell.assistant.change' : 'shell.assistant.select')
  const header = <header ref={ref} className="pane-topbar conversation-topbar">
    <div className="pane-title-group">
      {navigation.leading}<span className="pane-title">{t('shell.assistant.title')}</span>
    </div>
    <div className="pane-actions">
      <ChangesButton />
      <Button size="sm" icon="message-square" title={label} aria-label={label} disabled={!connected}
        aria-haspopup="dialog" aria-expanded={picker} onClick={() => setPicker(true)}>
        <span className="pane-action-label">{label}</span>
      </Button>
      {navigation.trailing}{!isSplit && trailing}
    </div>
    {picker && <AssistantPicker isSplit={isSplit} close={() => setPicker(false)} />}
  </header>
  const profile = profilesLoaded && store && defaultTopicProfile(store)
  if (connected && !id && !directoryIssue && profile && store) {
    const revision = store.getAssistantRevision()
    return <StandbyDraftPane profileId={profile} isSplit={isSplit} header={header}
      purpose={{ key: PERSONAL_DRAFT_PURPOSE, onAccepted: id => { void store.linkNewAssistant(id, revision) } }} />
  }
  return <div className="helmx-pane agent-standby-pane">
    {header}
    <div className="agent-standby-body">
      {!connected && ssePhase === 'connecting' ? <LoadingState label={t('conv.shell.loadingWorkspace')} />
        : !connected ? <EmptyState compact title={t('shell.connection.cannotConnect')} action={<Button size="sm" onClick={reconnectLive}>{t('shell.connection.reconnect')}</Button>} />
        : directoryIssue ? <ConversationScopeStatus issue={directoryIssue} onClear={() => openTarget({ kind: 'overview' }, { split: isSplit })} />
        : id ? <Callout tone="warn">{t('shell.assistant.unavailable')}</Callout>
        : !profilesLoaded ? <LoadingState label={t('composer.standby.loadingProfile')} />
        : <Button size="sm" onClick={() => openTarget({ kind: 'profiles' }, { split: isSplit })}>{t('composer.standby.goToProfiles')}</Button>}
    </div>
  </div>
}
