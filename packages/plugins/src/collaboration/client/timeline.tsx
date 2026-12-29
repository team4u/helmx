import type { TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { asRecord, PluginQueryState, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { EmptyState, ModelBadge, Stack, TimelineDetailRow, formatDurationMs } from '@helmx/ui'
import type { MessagePage } from '../message-contracts.ts'
import { MessageDetails } from './history.tsx'
import { decodeActionResult, useText } from './model.ts'

function MessageLookup({ id, conversationId, close, inputId, published }: { id: unknown; conversationId: number; close: () => void; inputId?: string; published?: boolean }) {
  const t = useText()
  const revision = usePluginDoc<{ revision: number }>('revision')?.revision
  const valid = typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
  const query = usePluginQuery<MessagePage>('messages', { conversationId, messageId: id }, { enabled: valid, revision })
  if (valid && !query.ready) return <PluginQueryState query={query} />
  const item = query.data?.items.find(m => {
    if (m.messageId !== id) return false
    if (published) return m.targetConversationId === conversationId && m.delivery === 'delivered' && (m.intent === 'result' || m.intent === 'blocked')
    if (inputId !== undefined) return m.targetConversationId === conversationId && m.inputId === inputId
    return m.sourceConversationId === conversationId || m.sentByConversationId === conversationId
  })
  return item ? <MessageDetails key={item.messageId} item={item} actor={conversationId} close={close} refresh={query.retry} />
    : <EmptyState compact title={t('Message unavailable', '消息不可用')} />
}

export function CollaborationMessage({ entry, conversationId }: TimelineRendererProps) {
  const t = useText()
  const data = asRecord(entry.data), meta = asRecord(data?.meta)
  const detail = entry.replySource?.detail
  const ids = detail?.ids ?? (Array.isArray(meta?.messageIds) ? meta.messageIds : [meta?.messageId])
  const blocked = detail?.renderer === 'collaboration:blocked' || meta?.intent === 'blocked'
  const reply = detail || meta?.intent === 'result' || meta?.renderer === 'collaboration:batch'
  const title = blocked ? t('Collaboration blocked', '协作受阻') : reply ? t('Collaboration reply', '协作回复')
    : meta?.intent === 'append' ? t('Follow-up', '追加要求') : meta?.requireReply ? t('Assignment', '收到派工') : t('Message', '消息')
  const summary = detail ? detail.summary ?? (ids.length > 1 ? t(`${ids.length} messages`, `${ids.length} 条`) : undefined)
    : typeof meta?.summary === 'string' ? meta.summary : undefined
  return <TimelineDetailRow title={title} icon={blocked ? 'alert-circle' : reply ? 'check' : 'message-square'}
    summary={summary} badges={detail?.model && <ModelBadge model={detail.model} thinkingLevel={detail.thinkingLevel} />}
    trailing={detail?.durationMs !== undefined ? formatDurationMs(detail.durationMs) : typeof meta?.sourceConversationId === 'number' ? `#${meta.sourceConversationId}` : undefined}>
    {close => <Stack gap="md">{ids.map((id, index) => <MessageLookup key={index} id={id} published={!!detail}
      inputId={typeof data?.id === 'string' ? data.id : ''} conversationId={conversationId} close={close} />)}</Stack>}
  </TimelineDetailRow>
}

export function CollaborationToolDetail(props: ToolDetailProps) {
  if (props.status !== 'done' || props.isError) return null
  const receipt = asRecord(decodeActionResult(props.result))
  return <MessageLookup id={props.presentationMeta?.messageId ?? receipt?.messageId} conversationId={props.conversationId} close={props.onClose} />
}
