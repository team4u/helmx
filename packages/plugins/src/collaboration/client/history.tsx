import { useEffect, useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { ExecutionRows, MarkdownView, PluginQueryState, PluginSlot, truncateText, useConversationPreview, usePluginAction, usePluginContext, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, EmptyState, List, ListRow, MonoId, SearchBox, SegmentedControl, Stack, CopyButton, ToolDetailSection, formatTime } from '@helmx/ui'
import type { Message, MessagePage } from '../message-contracts.ts'
import type { CollaborationRevision } from '../../collaboration.ts'
import { MessageHandoff } from './handoff.tsx'
import { useConversationLink, useText } from './model.ts'
import { Pager } from './pager.tsx'

export function MessageDetails({ item, close, refresh, actor, selected }: {
  item: Message; close: () => void; refresh: () => void; actor?: number; selected?: boolean
}) {
  const t = useText(), preview = useConversationPreview(), jump = useConversationLink(), ctx = usePluginContext()
  const [confirm, setConfirm] = useState<'stop_waiting' | 'withdraw' | 'handoff'>()
  const action = usePluginAction({ onSuccess: () => { setConfirm(undefined); refresh() } })
  const { messageId, sourceConversationId: from, targetConversationId: to, sourceEntryId, replyConversationId = from } = item
  const command = { messageId, conversationId: actor }
  // A timeline batch can render multiple details. Only a deliberate single selection acknowledges a result.
  const { run } = usePluginAction({ notifyError: true })
  useEffect(() => {
    if (selected && item.unread && actor === to && item.intent === 'result') void run('mark_result_read', { conversationId: actor, messageId })
  }, [actor, to, messageId, selected, item.unread, item.intent, run])
  const canManage = actor === replyConversationId && item.waiting
  const withdraw = confirm === 'withdraw'
  const title = withdraw ? t('Withdraw queued message', '撤回排队消息') : t('Stop waiting for a reply', '停止等待回复')
  return <Stack gap="sm">
    <ToolDetailSection actions={<CopyButton text={item.text} />}>
      <MarkdownView text={item.text} conversationId={from} breaks className="min-w-0 break-word selectable" />
    </ToolDetailSection>
    {item.error && <Callout tone="warn">{item.error}</Callout>}
    <Stack direction="horizontal" wrap gap="sm">
      <Button size="sm" variant="inline" onClick={() => { close(); preview(from, sourceEntryId) }}>{t(`Source #${from}`, `来源 #${from}`)}</Button>
      <Button size="sm" variant="inline" onClick={() => { close(); preview(to, item.targetEntryId) }}>{t(`Recipient #${to}`, `收件会话 #${to}`)}</Button>
      {item.worktreeId && item.worktreeBoundAt && <PluginSlot name="builtin:collaboration/result-changes" conversationId={to} inline slotProps={{
        worktreeId: item.worktreeId, targetConversationId: to, reportedAt: item.worktreeBoundAt, jump: (target: string) => { close(); jump(target) },
      }} />}
      {item.attachments?.map(id => <Button key={id} size="sm" variant="inline" icon="file" onClick={() => { close(); ctx.openArtifact(id, { conversationId: to, mode: 'modal' }) }}>{id}</Button>)}
    </Stack>
    {item.evidence?.map(({ conversationId, entryId, artifactId, runId }, i) => <Stack key={i} direction="horizontal" wrap gap="xs">
      {entryId && <Button size="sm" variant="inline" onClick={() => { close(); preview(conversationId, entryId) }}>{t('Evidence', '证据')} #{conversationId} · {entryId}</Button>}
      {artifactId && <Button size="sm" variant="inline" icon="file" onClick={() => { close(); ctx.openArtifact(artifactId, { conversationId, mode: 'modal' }) }}>{artifactId}</Button>}
      {runId && <><Button size="sm" variant="inline" onClick={() => { close(); preview(conversationId) }}>{t('Execution', '执行')} #{conversationId}</Button><MonoId value={runId} /></>}
    </Stack>)}
    {!!item.executions?.length && <ExecutionRows executions={item.executions} close={close} jump={target => { close(); jump(target) }} />}
    <Stack direction="horizontal" wrap gap="xs">
      {actor === from && item.delivery === 'failed' && <Button size="sm" pending={action.pending} onClick={() => void action.run('retry', command)}>{t('Retry delivery', '重试投递')}</Button>}
      {actor === replyConversationId && item.delivery === 'queued' && <Button size="sm" onClick={() => setConfirm('withdraw')}>{t('Withdraw', '撤回')}</Button>}
      {canManage && <><Button size="sm" onClick={() => setConfirm('stop_waiting')}>{t('Stop waiting', '停止等待')}</Button>
        <Button size="sm" onClick={() => setConfirm('handoff')}>{t('Hand off', '交接')}</Button></>}
    </Stack>
    {confirm === 'handoff' ? <MessageHandoff task={item} pending={action.pending} error={action.error} clearError={action.clearError}
      close={() => setConfirm(undefined)} submit={(targetConversationId, targetScope) => void action.run('handoff', { ...command, targetConversationId, targetScope,
        expectedReplyConversationId: replyConversationId, expectedHandoffVersion: item.handoffVersion ?? 0 })} /> : <>
      {action.error && <Callout tone="err">{action.error}</Callout>}
      {confirm && <ConfirmDialog open onOpenChange={open => { if (!open) setConfirm(undefined) }} title={title} confirmText={title} cancelText={t('Cancel', '取消')}
        description={withdraw ? t('Only queued messages can be withdrawn.', '仅能撤回尚未开始执行的消息。') : t('Active executions continue. History is kept.', '正在执行的内容会继续，历史记录会保留。')}
        onConfirm={() => void action.run(confirm, command)} />}
    </>}
  </Stack>
}

export function MessageHistory({ targetConversationId, scope, close = () => {}, revision, initialId }: {
  targetConversationId?: number; scope?: DraftScope; close?: () => void; revision?: string; initialId?: string
}) {
  const t = useText()
  const [q, search] = useState(''), [page, setPage] = useState(0), [global, setGlobal] = useState(false)
  const [selected, select] = useState(initialId)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const limit = 10
  const query = usePluginQuery<MessagePage>('messages', {
    conversationId: targetConversationId, ...(scope && targetConversationId && { targetConversationId }), scope, range: scope ? 'project' : global ? 'global' : 'related',
    ...(selected ? { messageId: selected } : { q: q.trim() || undefined, offset: page * limit, limit }),
  }, { revision: `${revision}/${changes.data?.generation}/${changes.data?.revision}`, enabled: changes.status === 'ready', delay: q && !selected ? 180 : 0 })
  const data = query.ready ? query.data : undefined
  const title = t('Message history', '消息记录')
  const item = data?.items.find(m => m.messageId === selected)
  return <Stack gap="sm">
    {selected ? <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => select(undefined)}>{t('Back to history', '返回历史记录')}</Button> : <Stack direction="horizontal" align="center" wrap gap="sm">
      {!scope && <SegmentedControl size="sm" aria-label={t('Scope', '查询范围')} value={global ? 'global' : 'related'} items={[
        { value: 'related', label: t('This conversation', '本会话') }, { value: 'global', label: t('Global', '全局') },
      ]} onValueChange={value => { setGlobal(value === 'global'); setPage(0) }} />}
      <SearchBox size="sm" className="flex-1" ariaLabel={title} placeholder={t('Messages, conversations or #ID', '消息、会话或 #编号')} value={q} onChange={v => { search(v.slice(0, 500)); setPage(0) }} />
    </Stack>}
    <PluginQueryState query={changes.status === 'ready' ? query : changes} />
    {!!data?.unavailable.length && <Callout tone="warn">{data.unavailable.join(' · ')}</Callout>}
    {item && <MessageDetails key={item.messageId} selected item={item} actor={targetConversationId} close={close} refresh={query.retry} />}
    {!selected && data && <><List label={title} density="compact">{data.items.map(m => <ListRow key={m.messageId} title={m.title || truncateText(m.text, 100)}
      description={`#${m.sourceConversationId} → #${m.targetConversationId} · ${formatTime(m.createdAt)}`} onSelect={() => select(m.messageId)} />)}</List>
      <Pager page={page} more={(page + 1) * limit < data.total} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} /></>}
    {data && (selected ? !item : !data.items.length) && <EmptyState compact title={t('No messages found', '未找到消息')} />}
  </Stack>
}
