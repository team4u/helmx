import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { asRecord, isPosInt, MarkdownView, truncateText, useConversationPreview } from '@helmx/plugin-client'
import { Button, CopyButton, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { useText } from './model.ts'

// Only strip the assistant's delivery instructions when the header matches the recorded source.
function reportBody(text: string, source: number, entryId: number) {
  const prefix = /^\[Project event from [^\r\n]+, conversation:(\d+)\?entry=(\d+)\]\r?\nVerify the source before summarizing\.[^\n]*\n/.exec(text)
  return prefix && Number(prefix[1]) === source && Number(prefix[2]) === entryId ? text.slice(prefix[0].length) : text
}

export function ProjectBrief({ entry }: TimelineRendererProps) {
  const t = useText()
  const preview = useConversationPreview()
  const data = asRecord(entry.data)
  const meta = asRecord(data?.meta)
  const text = typeof data?.text === 'string' ? data.text : ''
  const source = meta?.sourceConversationId
  const entryId = meta?.sourceEntryId
  const valid = data?.origin === 'agent' && typeof data.id === 'string' && /^collaboration:brief:[a-f0-9]{32}$/.test(data.id)
    && isPosInt(source) && isPosInt(entryId)
  const title = valid ? t('Project update', '项目汇报') : t('Message', '消息')
  const body = valid ? reportBody(text, source, entryId) : text
  const firstParagraph = body.trim().split(/\r?\n\s*\r?\n/, 1)[0] ?? ''
  const summary = truncateText(firstParagraph.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' '), 120)
  return <TimelineDetailRow title={title} icon="message-square" summary={summary || (valid ? `#${source}` : undefined)}>
    {close => <ToolDetailSection actions={<>
      {valid && <Button size="sm" onClick={() => { close(); preview(source, entryId) }}>
        {t('Preview source', '预览原文')} #{source}
      </Button>}
      {body && <CopyButton text={body} label={t('Copy', '复制')} responsiveLabel />}
    </>}>
      {valid ? <MarkdownView text={body} conversationId={source} className="min-w-0 break-word selectable" /> : <ToolDetailText text={body} />}
    </ToolDetailSection>}
  </TimelineDetailRow>
}
