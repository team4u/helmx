import { useLayoutEffect, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem, OverviewCardMetaSlotProps } from '@helmx/protocol/browser'
import { usePluginAction, usePluginDocState, usePluginSessionDoc, usePluginSessionDocState } from '@helmx/plugin-client'
import { Badge, Button, Callout } from '@helmx/ui'
import type { ScopeDirectory } from '../discussion.ts'
import { ProjectDiscussion } from './project-discussion.tsx'
import type { Tracking } from '../contracts.ts'
import { DispatchDialog } from './history.tsx'
import { useText } from './model.ts'

export function TrackingHeader({ conversation, menuOpen, registerMenuItems, retainMenu, onNavigate }: ConversationHeaderSlotProps) {
  const t = useText()
  const conversationId = conversation.id
  const [history, setHistory] = useState(false)
  const [discuss, setDiscuss] = useState(false)
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const project = binding.status === 'ready' && binding.data
  const continueLabel = t('Continue in a project', '到项目中继续讨论')
  const { run, pending } = usePluginAction({ notifyError: true })
  const { data, status, retry } = usePluginSessionDocState<Tracking | null>(menuOpen ? 'tracking' : '', conversationId)
  const label = status === 'error' ? t('Retry loading follow-up', '重试加载跟进状态')
    : status === 'loading' ? t('Loading follow-up…', '正在加载跟进状态…')
    : data === 'open' ? t('Mark resolved', '标记已解决') : data === 'resolved' ? t('Reopen', '重新打开') : t('Follow up', '加入跟进')
  const clear = t('Stop following', '取消跟进')
  const requests = t('Work history', '工作记录')
  const active = menuOpen || pending || history || discuss
  useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])
  useLayoutEffect(() => {
    if (!menuOpen) return
    const track = (tracking: Tracking | null) => void run('track', { conversationId, tracking })
    const items: ConversationMenuItem[] = [{
      id: 'track', label, icon: status === 'error' ? 'rotate-ccw' : status === 'loading' ? 'loader' : 'check-square',
      disabled: pending || status === 'loading', onSelect: status === 'ready' ? () => track(data === 'open' ? 'resolved' : 'open') : retry,
    }]
    if (data) items.push({ id: 'untrack', label: clear, icon: 'x', disabled: pending, onSelect: () => track(null) })
    if (project) items.push({ id: 'project-discussion', label: continueLabel, icon: 'message-square', onSelect: () => setDiscuss(true) })
    items.push({ id: 'dispatches', label: requests, icon: 'history', onSelect: () => setHistory(true) })
    return registerMenuItems(items)
  }, [menuOpen, registerMenuItems, conversationId, run, pending, status, retry, data, label, clear, requests, project, continueLabel])
  if (discuss && !project) setDiscuss(false)
  if (discuss && project) return <ProjectDiscussion key={conversationId} binding={project} conversationId={conversationId}
    close={navigate => { setDiscuss(false); if (navigate) onNavigate?.() }} />
  return history ? <DispatchDialog conversationId={conversationId} onNavigate={onNavigate} close={() => setHistory(false)} /> : null
}
TrackingHeader.supportsMenuOnly = true

export function TrackingBadge({ rootConversation }: OverviewCardMetaSlotProps) {
  const t = useText()
  const tracking = usePluginSessionDoc<Tracking | null>('tracking', { conversationId: rootConversation.id })
  if (!tracking) return null
  return tracking === 'open' ? <Badge tone="accent">{t('Following', '跟进中')}</Badge> : <Badge>{t('Resolved', '已解决')}</Badge>
}

export function TrackingActions({ conversationId, tracking, saved }: {
  conversationId: number; tracking?: Tracking; saved: () => void
}) {
  const t = useText()
  const { run, pending, error } = usePluginAction({ onSuccess: saved })
  const track = (next: Tracking | null) => void run('track', { conversationId, tracking: next })
  return <>
    {tracking !== 'open' && <Button size="sm" icon="bookmark-plus" disabled={pending} onClick={() => track('open')}>{tracking === 'resolved' ? t('Reopen', '重新打开') : t('Follow up', '跟进')}</Button>}
    {tracking !== 'resolved' && <Button size="sm" icon="check" disabled={pending} onClick={() => track('resolved')}>{t('Resolve', '标为已解决')}</Button>}
    {tracking && <Button size="sm" disabled={pending} onClick={() => track(null)}>
      {t('Stop following', '取消跟进')}
    </Button>}
    {error && <Callout tone="err">{error}</Callout>}
  </>
}
