import { useContext } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationRelation } from '@helmx/protocol/browser'
import { ConversationPreviewContext, PluginQueryState, PluginScope } from '@helmx/plugin-client'
import { Button, List, ListRow, StatusLight } from '@helmx/ui'
import type { RelationPage, RelationRequest } from '../message-contracts.ts'
import { useText } from './model.ts'
import { Pager } from './pager.tsx'
import { useSharedQuery, type QueryRevision } from './shared-query.ts'

const limit = 8

type Props = {
  actor: number; peer: ConversationRelation; revision: QueryRevision; outlet: HTMLElement
  onNavigate?: () => void; page?: number; setPage: (page?: number) => void; select: (id: string) => void
}

export function RequestList({ actor, peer, revision, outlet, page, setPage, select, onNavigate }: Props) {
  const t = useText(), { open, visibleWorkspace } = useContext(ConversationPreviewContext)
  const preview = (id: number, entryId?: number) => {
    if (id === actor || visibleWorkspace?.includes(id)) onNavigate?.()
    open(id, entryId)
  }
  const expanded = page !== undefined
  const count = peer.requestCount ?? 0
  const index = Math.min(page ?? 0, Math.max(0, Math.ceil(count / limit) - 1))
  const query = useSharedQuery<RelationPage>('relations', expanded ? {
    conversationId: actor, peerConversationId: peer.conversationId, offset: index * limit, limit,
  } : null, revision)
  const title = t(`Requests · ${count}`, `请求 · ${count}`)
  const rows = query.ready ? query.data?.requests : undefined
  const unread = peer.unreadCount
  function row(item: RelationRequest) {
    const { activity, resultMessageId, attentionConversationId, rootMessageId, latestMessageId } = item
    const light = activity === 'needs_attention' ? item.failed ? 'failed' : 'blocked' : activity === 'running' ? 'working' : activity === 'unread_done' ? 'done' : undefined
    const label = light === 'failed' ? t('Error', '出错') : light === 'blocked' ? t('Needs attention', '需处理')
      : light === 'working' ? t('Running', '进行中') : t('Completed', '已完成')
    const original = () => {
      if (item.sourceEntryId) preview(item.sourceConversationId, item.sourceEntryId)
      else if (item.targetEntryId) preview(item.targetConversationId, item.targetEntryId)
      else select(rootMessageId)
    }
    return <ListRow key={rootMessageId} title={item.title} onSelect={() => select(latestMessageId)}
      description={item.waiting && !light ? t('Awaiting reply', '尚未收到回复') : undefined}
      trailing={<>
        <Button size="xs" variant="inline" onClick={original}>{t('Original', '原问题')}</Button>
        {attentionConversationId && <Button size="xs" variant="inline" onClick={() => preview(attentionConversationId)}>{t('Review', '去处理')}</Button>}
        {resultMessageId && <Button size="xs" variant="inline" onClick={() => select(resultMessageId)}>{item.unread ? t('Unread result', '未读结果') : t('Result', '查看结果')}</Button>}
      </>} status={light && <StatusLight tone={light} label={label} title={label} />} />
  }
  return createPortal(<PluginScope>
    <div className="collab-requests">
      <Button size="xs" variant="ghost" aria-expanded={expanded} icon={expanded ? 'chevron-up' : 'chevron-down'} onClick={() => setPage(expanded ? undefined : 0)}>
        {title}{!!unread && t(` · ${unread} unread`, ` · ${unread} 未读`)}
      </Button>
      {expanded && <>
        <PluginQueryState query={query} />
        {rows && <List density="compact" label={title}>{rows.map(row)}</List>}
        <Pager page={index} more={(index + 1) * limit < count} previous={() => setPage(index - 1)} next={() => setPage(index + 1)} />
      </>}
    </div>
  </PluginScope>, outlet)
}
