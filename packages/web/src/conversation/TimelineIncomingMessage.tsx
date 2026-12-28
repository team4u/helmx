import { useEffect, useState } from 'react'
import type { ConversationSummary, InputOrigin } from '@helmx/protocol/browser'
import { Button, Callout, CopyButton, LoadingState, Stack, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { formatFullTimestamp, summarizeSingleLine } from '../lib/format.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { MarkdownView } from './MarkdownView.js'
import { AttachmentChips, ReferenceChips } from './TimelineAttachmentChips.js'
import { TimelineQueueActions, TimelineQueuedHead } from './TimelineQueue.js'
import type { TimelineEntryActions } from './timeline-actions.js'
import { parseHelmxInputData, triggerInputContent, type HelmxInputData } from './timeline-input.js'
import type { HumanInputItem, PluginCardItem } from './timeline-model.js'
import { useQueuedInputFull } from './use-queued-input-full.js'

type IncomingOrigin = Exclude<InputOrigin, 'human'>
type IncomingActions = Pick<TimelineEntryActions, 'forkFromHere' | 'promoteQueued' | 'discardQueued' | 'withdrawQueuedForEdit'>

export function TimelineIncomingMessage({ item, origin, conversation, actions }: {
  item: HumanInputItem | PluginCardItem
  origin: IncomingOrigin
  conversation: ConversationSummary
  actions: IncomingActions
}) {
  const { t } = useWebLocale()
  const submissionId = item.queuedSubmissionId
  const mode = item.queuedMode
  const queued = submissionId !== undefined && mode !== undefined
  const queuedFull = useQueuedInputFull(conversation.id, submissionId, queued, item.queuedTruncated)
  const preview = item.kind === 'human' ? item : parseHelmxInputData(item.entry.data)
  if (!preview) return null
  const full = queued ? queuedFull.full : undefined
  const input = full ?? preview
  const previewOnly = queued && item.queuedTruncated === true && full === undefined
  const truncated = item.kind === 'human' && item.truncated === true
  const fallback = (
    <IncomingRow id={item.key} entryId={item.entryId} input={input} origin={origin} conversation={conversation}
      truncated={truncated} queuedPreview={previewOnly ? queuedFull.error ?? true : undefined} onFork={actions.forkFromHere} />
  )
  let content = fallback
  if (item.kind === 'plugin-card' && !previewOnly) {
    const entry = full ? { ...item.entry, data: { ...full, whenBusy: mode } } : item.entry
    content = <PluginUiView pluginId={item.renderer.pluginId} spec={item.renderer.spec} conversationId={conversation.id}
      label={t('conv.timeline.cardsLabel')} slotProps={{ entry, ...(item.entries ? { entries: item.entries } : {}), conversationId: conversation.id }}
      errorContent={item.entries ? item.entries.map(member => {
        const data = parseHelmxInputData(member.data)
        return data && <IncomingRow key={member.id} id={`input:${member.id}`} entryId={member.id} input={data}
          origin={origin} conversation={conversation} onFork={actions.forkFromHere} />
      }) : fallback} />
  }
  return (
    <div className="timeline-incoming-row">
      <div className="timeline-incoming-content">{content}</div>
      {queued && <TimelineQueuedHead compact mode={mode} submissionId={submissionId} conversation={conversation} onPromoteQueued={actions.promoteQueued}>
        <TimelineQueueActions submissionId={submissionId} input={input} previewOnly={previewOnly}
          onWithdrawQueuedEdit={actions.withdrawQueuedForEdit} onDiscardQueued={actions.discardQueued} />
      </TimelineQueuedHead>}
    </div>
  )
}

function IncomingRow({ id, entryId, input, origin, conversation, onFork, truncated, queuedPreview }: {
  id: string
  entryId?: number
  input: Pick<HelmxInputData, 'text' | 'createdAt' | 'attachments' | 'references'>
  origin: IncomingOrigin
  conversation: ConversationSummary
  onFork: IncomingActions['forkFromHere']
  truncated?: boolean
  queuedPreview?: true | string
}) {
  const { t } = useWebLocale()
  const trigger = origin === 'trigger'
  const title = t(trigger ? 'conv.origin.trigger' : 'conv.origin.agentMessage')
  const event = trigger ? triggerInputContent(input.text) : undefined
  const firstParagraph = (event?.text ?? input.text).trimStart().split(/\r?\n\s*\r?\n/, 1)[0]
  const summary = summarizeSingleLine([event?.source, firstParagraph].filter(Boolean).join(' · '))
  return (
    <TimelineDetailRow detailId={id} title={title} icon={trigger ? 'webhook' : 'bot'} summary={summary}>
      {close => {
        if (queuedPreview === true) return <LoadingState label={t('conv.human.loadingFullMessage')} />
        if (typeof queuedPreview === 'string') return <Callout tone="err" title={t('conv.human.loadFullMessageFailed')}>{queuedPreview}</Callout>
        const fork = entryId === undefined ? undefined : () => { close(); void onFork(entryId) }
        return truncated && entryId !== undefined
          ? <FullIncomingBody key={entryId} conversation={conversation} entryId={entryId} origin={origin} fork={fork} />
          : <IncomingBody input={input} origin={origin} conversation={conversation} fork={fork} />
      }}
    </TimelineDetailRow>
  )
}

function FullIncomingBody({ conversation, entryId, origin, fork }: {
  conversation: ConversationSummary; entryId: number; origin: IncomingOrigin; fork?: () => void
}) {
  const { t } = useWebLocale()
  const [result, setResult] = useState<HelmxInputData | { error: string }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void conversationsApi.getEntry(conversation.id, entryId, { signal: controller.signal }).then(entry => {
      if (controller.signal.aborted) return
      const data = entry.id === entryId && entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
      if (!data || data.origin !== origin) throw new Error(`Invalid input entry #${entryId}`)
      setResult(data)
    }).catch((error: unknown) => { if (!controller.signal.aborted) setResult({ error: errorText(error) }) })
    return () => controller.abort()
  }, [conversation.id, entryId, origin, attempt])
  if (!result) return <LoadingState label={t('conv.human.loadingFullMessage')} />
  if ('error' in result) return <Callout tone="err" title={t('conv.human.loadFullMessageFailed')}>
    <ToolDetailText text={result.error} />
    <Button size="xs" variant="inline" onClick={() => { setResult(undefined); setAttempt(attempt + 1) }}>{t('common.retry')}</Button>
  </Callout>
  return <IncomingBody input={result} origin={origin} conversation={conversation} fork={fork} />
}

function IncomingBody({ input, origin, conversation, fork }: {
  input: Pick<HelmxInputData, 'text' | 'createdAt' | 'attachments' | 'references'>
  origin: IncomingOrigin
  conversation: ConversationSummary
  fork?: () => void
}) {
  const { t } = useWebLocale()
  const event = origin === 'trigger' ? triggerInputContent(input.text) : undefined
  const source = event?.source
  const time = input.createdAt ? t('conv.human.sentAt', { time: formatFullTimestamp(input.createdAt) }) : undefined
  return <ToolDetailSection title={[source, time].filter(Boolean).join(' · ') || undefined} actions={<>
    {input.text.trim() && <CopyButton text={input.text} />}
    {fork && <Button size="xs" variant="ghost" icon="git-fork" onClick={fork}>{t('conv.human.forkFromMessage')}</Button>}
  </>}>
    <Stack gap="sm" className="timeline-incoming-detail">
      {!!input.references?.length && <div className="msg-human-leading-chips"><ReferenceChips references={input.references} conversation={conversation} /></div>}
      {input.text.trim() && (origin === 'trigger' ? <ToolDetailText text={event?.text ?? input.text} /> : <MarkdownView text={input.text} conversationId={conversation.id} breaks />)}
      {!!input.attachments?.length && <AttachmentChips attachments={input.attachments} conversationId={conversation.id} />}
    </Stack>
  </ToolDetailSection>
}
