import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { asRecord, isPosInt, useConversationLink } from '@helmx/plugin-client'
import { Button, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { useText } from './model.ts'

export function ProjectBrief({ entry }: TimelineRendererProps) {
  const t = useText()
  const open = useConversationLink()
  const data = asRecord(entry.data)
  const meta = asRecord(data?.meta)
  const text = typeof data?.text === 'string' ? data.text : ''
  const source = meta?.sourceConversationId
  const target = meta?.sourceEntryId
  const valid = data?.origin === 'agent' && typeof data.id === 'string' && /^collaboration:brief:[a-f0-9]{32}$/.test(data.id)
    && isPosInt(source) && isPosInt(target)
  const title = valid ? t('Project update', '项目汇报') : t('Message', '消息')
  return <TimelineDetailRow title={title} icon="message-square" summary={valid ? `#${source}` : undefined}>
    {close => <ToolDetailSection title={title} actions={valid && <Button variant="inline" size="xs" onClick={() => {
      close()
      open(`conversation:${source}?entry=${target}`)
    }}>{t('View source', '查看原文')}</Button>}><ToolDetailText text={text} /></ToolDetailSection>}
  </TimelineDetailRow>
}
