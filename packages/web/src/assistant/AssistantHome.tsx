import { useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Button, Callout, Dialog, DialogTitle, EmptyState, HelmxIcon, IconButton, List, ListRow, LoadingState, MobileSheet,
  ModalDialog, SearchBox, Stack, useScreenTopbarNavigation, useScreenTopbarTrailing, useWindowHeader,
} from '@helmx/ui'
import { PERSONAL_DRAFT_PURPOSE } from '../conversation/conversation-stores.js'
import { EmbeddedDraft } from '../conversation/GroupComposerHost.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, useHelmxExternalStore, useHelmxSelector, useProfilesSlice, useSseConnected, useStoreActions, useUiPreferences } from '../lib/store-context.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { isIndependent } from '../overview/conversation-groups.js'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import { AssistantActivity, ChangesButton } from './AssistantActivity.js'
import { canLinkAssistant, canUseAssistant } from './personal.js'

function AssistantPicker({ close }: { close: () => void }) {
  const { t } = useWebLocale()
  const mobile = useIsMobileViewport()
  const { assistantConversationId } = useUiPreferences()
  const store = useHelmxExternalStore()
  const { setAssistantConversation, pushNotice } = useStoreActions()
  const { directoryIssue, directories } = useConversationGrouping('status')
  const connected = useSseConnected()
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(40)
  const term = query.trim().toLocaleLowerCase()
  const choices = useConversations().filter(c => canLinkAssistant(c) && isIndependent(directories, c.id) &&
    (!term || `${c.title} #${c.id} ${c.profileId}`.toLocaleLowerCase().includes(term))).sort((a, b) => b.updatedAt - a.updatedAt)
  const choose = (id?: number) => {
    if (id !== undefined && (!store || !canUseAssistant(store.zustand.getState(), id))) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.unavailable') })
      return
    }
    setAssistantConversation(id)
    close()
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
  return mobile ? <Dialog open onOpenChange={open => { if (!open) close() }}><MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>{body}</MobileSheet></Dialog>
    : <ModalDialog open title={title} onClose={close} size="sm" allowDock={false} allowMinimize={false}>{body}</ModalDialog>
}

export function AssistantHeader({ conversation, isSplit }: { conversation?: ConversationSummary; isSplit?: boolean }) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const { assistantConversationId } = useUiPreferences()
  const [picker, setPicker] = useState(false)
  const navigation = useScreenTopbarNavigation()
  const trailing = useScreenTopbarTrailing()
  const ref = useWindowHeader<HTMLElement>()
  return <header ref={ref} className="pane-topbar assistant-topbar">
    <div className="pane-title-group">
      {navigation.leading}<HelmxIcon name="orbit" size={17} /><span className="pane-title">{t('shell.assistant.title')}</span>
    </div>
    <div className="pane-actions">
      {conversation && <Button variant="ghost" size="sm" icon="message-square" title={t('shell.assistant.bound', { title: conversation.title || `#${conversation.id}` })}
        aria-label={t('shell.assistant.open')} onClick={() => openTarget({ kind: 'conversation', conversationId: conversation.id })}>
        <span className="pane-action-label">{t('shell.assistant.open')}</span>
      </Button>}
      <ChangesButton />
      <IconButton icon="more" size="sm" label={t(assistantConversationId ? 'shell.assistant.change' : 'shell.assistant.select')}
        aria-haspopup="dialog" aria-expanded={picker} onClick={() => setPicker(true)} />
      {navigation.trailing}{!isSplit && trailing}
    </div>
    {picker && <AssistantPicker close={() => setPicker(false)} />}
  </header>
}

function AssistantDraft({ isSplit }: { isSplit?: boolean }) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const { profilesLoaded } = useProfilesSlice()
  const { openTarget, setAssistantConversation, pushNotice } = useStoreActions()
  if (!profilesLoaded) return <LoadingState label={t('composer.standby.loadingProfile')} />
  const profile = store && defaultTopicProfile(store)
  if (!profile) return <Button size="sm" onClick={() => openTarget({ kind: 'profiles' })}>{t('composer.standby.goToProfiles')}</Button>
  const onAccepted = (id: number) => {
    if (!store?.getAuthenticated()) return
    if (store.getConversationSummary(id) && !canUseAssistant(store.zustand.getState(), id)) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.unavailable') })
    } else if (store.getPrefsSlice().uiPreferences.assistantConversationId !== undefined) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.unbound', { id }) })
    } else setAssistantConversation(id)
  }
  return <><div className="assistant-first-hint">{t('shell.assistant.new')}</div>
    <EmbeddedDraft profileId={profile} isSplit={!!isSplit} purpose={{ key: PERSONAL_DRAFT_PURPOSE, onAccepted }} />
  </>
}

/** A linked conversation normally renders this view in its retained conversation window. */
export function AssistantHome({ isSplit }: { isSplit?: boolean }) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const { assistantConversationId: id } = useUiPreferences()
  const { directoryIssue } = useConversationGrouping('status')
  const available = useHelmxSelector(s => !!id && canUseAssistant(s, id))
  return <div className="helmx-pane assistant-home">
    <AssistantHeader isSplit={isSplit} />
    <AssistantActivity />
    <div className="assistant-draft">
      {!id ? <AssistantDraft isSplit={isSplit} /> : directoryIssue ? <ConversationScopeStatus issue={directoryIssue} onClear={() => openTarget({ kind: 'overview' })} />
        : available ? <Button size="sm" icon="message-square" onClick={() => openTarget({ kind: 'conversation', conversationId: id }, { split: isSplit })}>{t('shell.assistant.open')}</Button>
          : <Callout tone="warn">{t('shell.assistant.unavailable')}</Callout>}
    </div>
  </div>
}
