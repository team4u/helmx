/**
 * Timeline detail card for `btw:join-report` (`helmx.input` delivered via `builtin:btw.join`).
 * Renders strictly over `@helmx/ui` `<TimelineDetailRow>` (Fast Refresh compliant, zero Emoji).
 */
import { useMemo, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, KvGrid, StatusLight, TimelineDetailRow } from '@helmx/ui'
import { MarkdownView, useConversations, usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { BTW_COPY, btwJoinSelectedCountLabel } from './copy.ts'
import { parseBtwJoinReportEntry } from './models.ts'

export function BtwJoinReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const conversations = useConversations()
  const view = useMemo(() => parseBtwJoinReportEntry(props.entry), [props.entry])

  const canOpenSource = view.btwConversationId !== undefined && conversations.some((c) => c.id === view.btwConversationId)
  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(view.fromProfileId !== undefined ? [{ key: t(BTW_COPY.joinCardKvFrom), value: <span className="mono">{`@${view.fromProfileId}`}</span> }] : []),
    ...(view.btwConversationId !== undefined ? [{ key: t(BTW_COPY.joinCardKvSource), value: <span className="mono tabular-nums">{`#${view.btwConversationId}`}</span> }] : []),
  ]

  return (
    <div className="btw-join-card">
      <TimelineDetailRow
        title={t(BTW_COPY.joinCardTitle)}
        icon="corner-down-left"
        stacked
        badges={view.fromProfileId !== undefined ? <Badge tone="accent" mono>{`@${view.fromProfileId}`}</Badge> : undefined}
        secondary={view.turns[0]?.question}
        summary={view.summary}
        status={view.turns.length > 0 ? <Badge tone="neutral">{btwJoinSelectedCountLabel(view.turns.length, locale)}</Badge> : undefined}
        statusLight={<StatusLight status="done" label={t(BTW_COPY.joinCardDelivered)} />}
        navigation={canOpenSource ? { label: t(BTW_COPY.joinCardOpenSource), onClick: () => ctx.openConversationInSplit(view.btwConversationId!) } : undefined}
      >
        <div className="trace-expanded-body btw-join-expanded flex-col gap-2 selectable">
          {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
          {view.note !== undefined ? (
            <div className="btw-join-note flex-col gap-1">
              <div className="trace-section-label">{t(BTW_COPY.joinCardNoteLabel)}</div>
              <div className="text-sm break-word">{view.note}</div>
            </div>
          ) : null}
          {view.turns.map(turn => (
            <div key={turn.id} className="btw-turn flex-col gap-1">
              <strong className="text-sm break-word">{turn.question || t(BTW_COPY.joinNoText)}</strong>
              <MarkdownView text={turn.answer} conversationId={props.conversationId ?? ctx.conversationId} className="btw-join-markdown min-w-0 break-word" />
            </div>
          ))}
        </div>
      </TimelineDetailRow>
    </div>
  )
}
