import { useRef, useState } from 'react'
import {
  GroupComposer, PluginQueryState, formatErrorMessage, isConversationArchived, useConversations,
  usePluginContext, usePluginDocState,
} from '@helmx/plugin-client'
import {
  Button, Callout, Dialog, DialogTitle, EmptyState, HelmxIcon, List, ListRow, MobileSheet, ModalDialog, SearchBox, Stack,
} from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.js'
import { projectTarget, useText } from './project-model.ts'
import './main.css'

interface SetupProps {
  groupId: string
  mobile: boolean
  onNavigate?: () => void
}

export function MainSetup(props: SetupProps) {
  const t = useText()
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="ghost" size="sm" icon="star" className="project-main-setup" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="truncate">{t('Set main conversation', '设置主会话')}</span><HelmxIcon name="chevron-right" size={12} />
    </Button>
    {open && <MainPicker {...props} close={() => setOpen(false)} />}
  </>
}

const assignment = (projectId: string, conversationId: number) => ({ projectId, conversationId, expectedMainConversationId: null })

function MainPicker({ groupId, mobile, onNavigate, close }: SetupProps & { close: () => void }) {
  const t = useText()
  const ctx = usePluginContext()
  const doc = usePluginDocState<ProjectDirectory>('directory')
  const directory = doc.data
  const group = directory?.groups.find(g => g.id === groupId)
  const available = doc.status === 'ready' && group && !group.archived && !group.mainConversationId
  const conversations = useConversations()
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(50)
  const picker = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const choose = async (id: number) => {
    if (pending) return
    setPending(true)
    setError(undefined)
    try {
      await ctx.callAction('set_main', assignment(groupId, id))
      close()
    } catch (reason) {
      const message = formatErrorMessage(reason)
      // A concurrent choice removes this slot before our request returns.
      if (picker.current?.isConnected) setError(message)
      else ctx.notify(t(`Could not set #${id} as main.`, `未能将 #${id} 设为主会话。`), 'error', { body: message })
    } finally { setPending(false) }
  }
  const members = conversations.filter(c => directory?.byConversation[c.id] === groupId && c.parentConversationId === undefined
    && c.ownedBy !== 'helmx' && !isConversationArchived(c)).sort((a, b) => b.updatedAt - a.updatedAt)
  const term = query.trim().toLocaleLowerCase()
  const matches = members.filter(c => `#${c.id} ${c.title} ${c.profileId} ${c.cwd ?? ''}`.toLocaleLowerCase().includes(term))
  const title = t('Set main conversation', '设置主会话')
  const search = t('Search project conversations', '搜索项目会话')
  const create = () => {
    ctx.openScreen(`${projectTarget(groupId)}&tab=new-main`)
    close()
    onNavigate?.()
  }
  const body = <Stack gap="md" className="project-main-options">
    <div ref={picker} className="text-muted">{t('Use the main conversation to plan and coordinate the project. It stays at the top and receives reports for work it delegates within this project.',
      '主会话用于规划和协调项目，固定在项目会话列表顶部。它在项目内发起的委托，回报也会发到这里。')}</div>
    {error && <Callout tone="err">{error}</Callout>}
    {!available ? doc.status !== 'ready' ? <PluginQueryState query={doc} /> : <Callout tone="warn">{t('The project changed. Reopen it to continue.', '项目已变更，请重新打开。')}</Callout> : <>
      <Button size="sm" icon="plus" disabled={pending} onClick={create}>{t('New main conversation', '新建主会话')}</Button>
      {members.length > 0 && <Stack gap="sm">
        <SearchBox size="sm" value={query} onChange={value => { setQuery(value); setLimit(50) }} ariaLabel={search} placeholder={search} />
        {!matches.length ? <EmptyState compact title={t('No matching conversations', '没有匹配的会话')} /> :
          <List density="compact" label={search}>{matches.slice(0, limit).map(c => <ListRow key={c.id} title={c.title || `#${c.id}`} meta={`#${c.id} · ${c.profileId}`}
            disabled={pending} onSelect={() => void choose(c.id)} />)}</List>}
        {matches.length > limit && <Button size="sm" onClick={() => setLimit(limit + 50)}>{t('Show more', '显示更多')}</Button>}
      </Stack>}
    </>}
  </Stack>
  return mobile ? <Dialog open onOpenChange={next => { if (!next && !pending) close() }}>
    <MobileSheet heading={<DialogTitle>{title}</DialogTitle>}>{body}</MobileSheet>
  </Dialog> : <ModalDialog open size="sm" title={title} initialFocus="first-field" closeDisabled={pending} onClose={close}>{body}</ModalDialog>
}

export function NewMainConversation({ groupId, cancel }: { groupId: string; cancel: () => void }) {
  const t = useText()
  const ctx = usePluginContext()
  const [sending, setSending] = useState(false)
  // The originating screen may be hidden or gone by the time admission succeeds.
  const onAccepted = (id: number) => {
    void ctx.callAction('set_main', assignment(groupId, id)).catch(error => {
      ctx.notify(t(`Message sent to #${id}. Could not set it as main.`, `已发送到 #${id}，未能设为主会话。`), 'error', { body: formatErrorMessage(error) })
    })
  }
  return <Stack gap="md">
    <Stack direction="horizontal" align="center" gap="sm">
      <HelmxIcon name="star" size={14} />
      <strong className="flex-1">{t('New main conversation', '新建主会话')}</strong>
      <Button size="sm" variant="ghost" disabled={sending} onClick={cancel}>{t('Cancel', '取消')}</Button>
    </Stack>
    <span className="text-muted">{t('Your first message creates the conversation and sets it as main.', '首条消息发送成功后，此会话将设为项目主会话。')}</span>
    <GroupComposer groupId={groupId} purpose={{ key: 'main', onAccepted, onSendingChange: setSending }} />
  </Stack>
}
