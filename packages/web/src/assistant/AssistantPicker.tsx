import { useMemo, useState } from 'react'
import { DEFAULT_PROFILE_ID, isPersonalAssistantConversation } from '@helmx/protocol/browser'
import { Button, Callout, EmptyState, IconButton, List, ListRow, ModalDialog, SearchBox, Stack } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatMessageTime } from '../lib/format.js'
import { useConversations, useHelmxExternalStore, useLocationTargets, useSseConnected, useStoreActions, useUiPreferences } from '../lib/store-context.js'
import { isIndependent } from '../overview/conversation-groups.js'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'
import { startNewTopic } from '../shell/contextual-new-topic.js'
import { assistantRecency, canUseAssistant } from './personal.js'

interface HistoryProps { isSplit?: boolean; onNavigate?: () => void }

export function AssistantHistoryButton(props: HistoryProps) {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  return <>
    <IconButton icon="message-square" size="sm" label={t('shell.assistant.history')} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} />
    {open && <AssistantPicker {...props} close={() => setOpen(false)} />}
  </>
}

export function AssistantPicker({ close, isSplit, onNavigate }: HistoryProps & { close: () => void }) {
  const { t } = useWebLocale()
  const { assistantHomeConversationId: home } = useUiPreferences()
  const store = useHelmxExternalStore()
  const { setAssistantHomeConversation, pushNotice, openTarget } = useStoreActions()
  const { directoryIssue, all } = useConversationGrouping('status')
  const connected = useSseConnected()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const current = isSplit ? rightTarget : primaryTarget
  const revision = store?.getAssistantRevision()
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(40)
  const term = query.trim().toLocaleLowerCase()
  const conversations = useConversations()
  const history = useMemo(() => conversations.filter(c => isPersonalAssistantConversation(c) && isIndependent(all, c.id))
    .sort(assistantRecency), [conversations, all])
  const choices = term ? history.filter(c => `${c.title} #${c.id}`.toLocaleLowerCase().includes(term)) : history
  const available = (id?: number) => {
    if (!store?.getAuthSlice().sseConnected || (id !== undefined && !canUseAssistant(store.getState(), id))) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.unavailable') })
      return false
    }
    return true
  }
  const changeHome = (id?: number) => {
    if (store?.getAssistantRevision() !== revision) {
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.assistant.selectionChanged') })
    } else if (available(id)) setAssistantHomeConversation(id)
  }
  const choose = (conversationId: number) => {
    if (!available(conversationId)) return
    close()
    openTarget({ kind: 'conversation', conversationId }, { split: isSplit, tabMode: 'pinned' })
    onNavigate?.()
  }
  const title = t('shell.assistant.history')
  const create = <Button size="sm" variant="primary" icon="plus" onClick={() => {
    close()
    void startNewTopic(store, { scope: null, profileId: DEFAULT_PROFILE_ID, panel: isSplit ? 'split' : 'primary', onNavigate })
  }}>{t('shell.assistant.new')}</Button>
  return <ModalDialog open title={title} onClose={close} size="sm" footer={create}>
    <Stack gap="md" className="assistant-picker">
      {!connected ? <Callout tone="warn">{t('shell.connection.cannotConnect')}</Callout> : directoryIssue
        ? <ConversationScopeStatus issue={directoryIssue} onClear={close} /> : <>
          <div className="text-muted">{t('shell.assistant.selectHint')}</div>
          {home && !history.some(c => c.id === home) && <Callout tone="warn">
            #{home} · {t('shell.assistant.unavailable')}
            <Button size="xs" onClick={() => changeHome()}>{t('shell.assistant.unset')}</Button>
          </Callout>}
          <SearchBox size="sm" value={query} onChange={value => { setLimit(40); setQuery(value) }} ariaLabel={t('shell.assistant.search')} placeholder={t('shell.assistant.search')} />
          {!choices.length ? <EmptyState compact title={t(term ? 'shell.overview.emptyFiltered' : 'shell.assistant.empty')} /> : <List label={title} density="compact">
            {choices.slice(0, limit).map(c => <ListRow key={c.id} title={c.title || t('shell.assistant.title')} meta={`#${c.id} · ${formatMessageTime(c.updatedAt)}`}
              selected={current?.kind === 'conversation' && current.conversationId === c.id} onSelect={() => choose(c.id)}
              trailing={<Button size="xs" tabIndex={-1} variant={home === c.id ? 'secondary' : 'ghost'} onClick={() => changeHome(home === c.id ? undefined : c.id)}>
                {t(home === c.id ? 'shell.assistant.unset' : 'shell.assistant.set')}
              </Button>} />)}
          </List>}
          {choices.length > limit && <Button size="sm" onClick={() => setLimit(limit + 40)}>{t('shell.assistant.more')}</Button>}
        </>}
    </Stack>
  </ModalDialog>
}
