import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Button, CopyButton, KvGrid, Stack, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { MarkdownView, useConversationPreview, usePluginClientHost, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { BTW_COPY, btwJoinSelectedCountLabel } from './copy.ts'
import { parseBtwJoinReportEntry, type BtwJoinReportView } from './models.ts'

export function BtwJoinReportCard({ entry, conversationId }: TimelineRendererProps) {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const view = useMemo(() => parseBtwJoinReportEntry(entry), [entry])
  return <TimelineDetailRow title={t(BTW_COPY.joinCardTitle)} icon="corner-down-left" summary={view.summary}
    trailing={view.turns.length > 1 ? btwJoinSelectedCountLabel(view.turns.length, locale) : undefined}>
    {close => <JoinDetail view={view} conversationId={conversationId} close={close} />}
  </TimelineDetailRow>
}

function JoinDetail({ view, conversationId, close }: { view: BtwJoinReportView; conversationId: number; close: () => void }) {
  const t = usePluginTranslator()
  const { btwConversationId, fromProfileId, note, turns } = view
  const items: Array<{ key: ReactNode; value: ReactNode }> = []
  if (fromProfileId) items.push({ key: t(BTW_COPY.joinCardKvFrom), value: <span className="mono">@{fromProfileId}</span> })
  if (btwConversationId) items.push({ key: t(BTW_COPY.joinCardKvSource), value: <span className="mono tabular-nums">#{btwConversationId}</span> })
  const text = [note, ...turns.flatMap(turn => [turn.question, turn.answer])].filter(Boolean).join('\n\n')
  return <Stack gap="md" className="selectable">
    <ToolDetailSection actions={<>
      {btwConversationId && <OpenSource id={btwConversationId} entryId={turns[0]?.id} close={close} />}
      {text && <CopyButton text={text} />}
    </>}>
      {items.length > 0 && <KvGrid items={items} />}
    </ToolDetailSection>
    {note && <ToolDetailSection title={t(BTW_COPY.joinCardNoteLabel)}><ToolDetailText text={note} /></ToolDetailSection>}
    {turns.map(turn => <ToolDetailSection key={turn.id} title={<span className="btw-question">{turn.question || t(BTW_COPY.joinNoText)}</span>}>
      <MarkdownView text={turn.answer} conversationId={conversationId} className="min-w-0 break-word" />
    </ToolDetailSection>)}
  </Stack>
}

function OpenSource({ id, entryId, close }: { id: number; entryId?: number; close: () => void }) {
  const host = usePluginClientHost()
  const preview = useConversationPreview()
  const t = usePluginTranslator()
  const subscribe = useCallback((notify: () => void) => host.subscribeConversationSummary(id, notify), [host, id])
  const exists = () => host.getConversationSummary(id)?.id === id
  if (!useSyncExternalStore(subscribe, exists, exists)) return null
  return <Button size="sm" onClick={() => { close(); preview(id, entryId) }}>{t(BTW_COPY.joinCardOpenSource)}</Button>
}
