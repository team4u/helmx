import type { TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { asRecord, PluginQueryState, usePluginDoc, usePluginQuery } from '@helmx/plugin-client'
import { EmptyState, Stack, TimelineDetailRow } from '@helmx/ui'
import type { MessagePage } from '../message-contracts.ts'
import { MessageDetails } from './history.tsx'
import { decodeActionResult, useText } from './model.ts'

function MessageLookup({ id, conversationId, close, inputId, selected }: { id: unknown; conversationId: number; close: () => void; inputId?: string; selected?: boolean }) {
  const t = useText()
  const revision = usePluginDoc<{ revision: number }>('revision')?.revision
  const valid = typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
  const query = usePluginQuery<MessagePage>('messages', { conversationId, messageId: id }, { enabled: valid, revision })
  if (valid && !query.ready) return <PluginQueryState query={query} />
  const item = query.data?.items.find(m => m.messageId === id && (inputId === undefined
    ? m.sourceConversationId === conversationId || m.sentByConversationId === conversationId
    : m.targetConversationId === conversationId && m.inputId === inputId))
  return item ? <MessageDetails key={item.messageId} item={item} selected={selected} actor={conversationId} close={close} refresh={query.retry} />
    : <EmptyState compact title={t('Message unavailable', '消息不可用')} />
}

export function CollaborationMessage({ entry, conversationId }: TimelineRendererProps) {
  const t = useText()
  const data = asRecord(entry.data), meta = asRecord(data?.meta)
  const ids = Array.isArray(meta?.messageIds) ? meta.messageIds : [meta?.messageId]
  const title = meta?.intent === 'result' || meta?.renderer === 'collaboration:batch' ? t('Reply', '回复') : t('Message', '消息')
  return <TimelineDetailRow title={title} icon="message-square" summary={typeof data?.text === 'string' ? data.text : undefined}>
    {close => <Stack gap="sm">{ids.map((id, index) => <MessageLookup key={index} selected={ids.length === 1} id={id} inputId={typeof data?.id === 'string' ? data.id : ''} conversationId={conversationId} close={close} />)}</Stack>}
  </TimelineDetailRow>
}

export function CollaborationToolDetail(props: ToolDetailProps) {
  if (props.status !== 'done' || props.isError) return null
  const receipt = asRecord(decodeActionResult(props.result))
  return <MessageLookup id={props.presentationMeta?.messageId ?? receipt?.messageId} conversationId={props.conversationId} close={props.onClose} />
}
