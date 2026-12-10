/**
 * Collapsible timeline card for `btw:join-report` (`helmx.input` delivered via `builtin:btw.join`).
 * Renders strictly over `@helmx/ui` `<TimelineRow>` (Fast Refresh compliant, zero Emoji).
 */
import { useId, useMemo, useState, type ReactNode } from 'react'
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import { Badge, KvGrid, StatusLight, TimelineRow } from '@helmx/ui'
import {
  MarkdownView,
  useConversations,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import { BTW_COPY, btwJoinSelectedCountLabel, btwJoinToggleAria } from './copy.ts'
import { parseBtwJoinReportEntry } from './models.ts'

export function BtwJoinReportCard(props: TimelineRendererProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const conversations = useConversations()
  const view = useMemo(() => parseBtwJoinReportEntry(props.entry), [props.entry])
  const [open, setOpen] = useState(false)
  const bodyId = useId()

  const viewerConversationId = props.conversationId ?? ctx.conversationId
  const canOpenSource =
    view.btwConversationId !== undefined &&
    !view.dismissed &&
    conversations.some((c) => c.id === view.btwConversationId)

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(view.fromProfileId !== undefined
      ? [{ key: t(BTW_COPY.joinCardKvFrom), value: <span className="mono">{`@${view.fromProfileId}`}</span> }]
      : []),
    ...(view.btwConversationId !== undefined
      ? [{ key: t(BTW_COPY.joinCardKvSource), value: <span className="mono tabular-nums">{`#${view.btwConversationId}`}</span> }]
      : []),
    ...(view.question !== undefined ? [{ key: t(BTW_COPY.joinCardKvQuestion), value: view.question }] : []),
  ]

  const markdownBody =
    view.selected.length > 0 ? view.selected.map((item) => `- ${item}`).join('\n') : view.excerpt

  return (
    <div className="btw-join-card">
      <TimelineRow
        title={t(BTW_COPY.joinCardTitle)}
        icon="corner-down-left"
        stacked
        badges={view.fromProfileId !== undefined ? <Badge tone="accent" mono>{`@${view.fromProfileId}`}</Badge> : undefined}
        secondary={view.question}
        summary={view.summary}
        status={
          view.selected.length > 0 ? (
            <Badge tone="neutral">{btwJoinSelectedCountLabel(view.selected.length, locale)}</Badge>
          ) : undefined
        }
        statusLight={<StatusLight status="done" label={t(BTW_COPY.joinCardDelivered)} />}
        disclosure={{
          open,
          controls: bodyId,
          label: btwJoinToggleAria(view.fromProfileId, open, locale),
          onToggle: () => setOpen((v) => !v),
        }}
        navigation={
          canOpenSource
            ? {
                label: t(BTW_COPY.joinCardOpenSource),
                onClick: () => ctx.openConversationDrawer(view.btwConversationId!),
              }
            : undefined
        }
      />
      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="trace-expanded-body btw-join-expanded flex-col gap-2 selectable">
            {kvItems.length > 0 ? <KvGrid items={kvItems} /> : null}
            {view.note !== undefined ? (
              <div className="btw-join-note flex-col gap-1">
                <div className="trace-section-label">{t(BTW_COPY.joinCardNoteLabel)}</div>
                <div className="text-sm break-word">{view.note}</div>
              </div>
            ) : null}
            {markdownBody !== '' ? (
              <div className="btw-join-content flex-col gap-1">
                {view.selected.length > 0 ? (
                  <div className="trace-section-label">{t(BTW_COPY.joinCardSelectedLabel)}</div>
                ) : null}
                <MarkdownView
                  text={markdownBody}
                  conversationId={viewerConversationId}
                  className="btw-join-markdown min-w-0 break-word"
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
