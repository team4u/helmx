import { useLayoutEffect, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem, ConversationTrackingDoc, OverviewCardMetaSlotProps } from '@helmx/protocol/browser'
import { usePluginAction, usePluginContext, usePluginDocState, usePluginSessionDocState } from '@helmx/plugin-client'
import { Badge, Button, Callout } from '@helmx/ui'
import { DiscussionDialog } from './project-discussion.tsx'
import type { Tracking } from '../contracts.ts'
import { useText } from './model.ts'

export function TrackingHeader({ conversation, menuOpen, registerMenuItems, retainMenu, onNavigate }: ConversationHeaderSlotProps) {
  const t = useText()
  const conversationId = conversation.id
  const [discuss, setDiscuss] = useState(false)
  const discussLabel = t('Discuss separately', '单独讨论')
  const { run, pending } = usePluginAction({ notifyError: true })
  const { data, status, retry } = usePluginSessionDocState<Tracking | null>(menuOpen ? 'tracking' : '', conversationId)
  const initialLoading = status === 'loading' && data === undefined
  const label = status === 'error' ? t('Retry loading follow-up', '重试加载跟进状态')
    : initialLoading ? t('Loading follow-up…', '正在加载跟进状态…')
    : data === 'open' ? t('Mark resolved', '标记已解决') : data === 'resolved' ? t('Reopen', '重新打开') : t('Follow up', '加入跟进')
  const clear = t('Stop following', '取消跟进')
  const active = menuOpen || pending || discuss
  useLayoutEffect(() => active ? retainMenu?.() : undefined, [active, retainMenu])
  useLayoutEffect(() => {
    if (!menuOpen) return
    const track = (tracking: Tracking | null) => {
      if (status === 'ready' && !pending) void run('track', { conversationId, tracking })
    }
    const items: ConversationMenuItem[] = [{
      id: 'track', label, icon: status === 'error' ? 'rotate-ccw' : initialLoading ? 'loader' : 'check-square',
      disabled: pending || status === 'loading', onSelect: status === 'error' ? retry : () => track(data === 'open' ? 'resolved' : 'open'),
    }]
    if (data) items.push({ id: 'untrack', label: clear, icon: 'x', disabled: pending || status !== 'ready', onSelect: () => track(null) })
    items.push({ id: 'discuss', label: discussLabel, icon: 'git-branch', onSelect: () => setDiscuss(true) })
    return registerMenuItems(items)
  }, [menuOpen, registerMenuItems, conversationId, run, pending, status, retry, data, initialLoading, label, clear, discussLabel])
  return discuss ? <DiscussionDialog key={conversationId} conversationId={conversationId}
    close={navigate => { setDiscuss(false); if (navigate) onNavigate?.() }} /> : null
}
TrackingHeader.supportsMenuOnly = true

export function TrackingBadge({ rootConversation, trackingGroup, resolvedTrackingDocs }: OverviewCardMetaSlotProps) {
  const t = useText()
  const { pluginId } = usePluginContext()
  const live = usePluginDocState<ConversationTrackingDoc>('tracking-index').data?.byConversation[rootConversation.id]
  const tracking = live ?? (resolvedTrackingDocs?.has(`${pluginId}/tracking-index`) ? 'resolved' : undefined)
  if (!tracking || tracking === trackingGroup) return null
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
