import { useMemo, type ReactNode } from 'react'
import { useSharedNowMs, type ConversationActivityLineProps } from '@helmx/plugin-client'
import { HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversationSummary, useHelmxSelector, useLoadError, useSseConnected } from '../lib/store-context.js'
import { TurnLiveIndicator } from './TurnLiveIndicator.js'
import { useConversationPaneTimeline } from './conversation-pane/pane-hooks.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { activityExcerpt, activityTarget, hasToolTiming, selectConversationActivity, type ActivityRow, type ConversationActivity } from './conversation-activity-model.js'
import { toolLinePresentation } from './tool-execution-model.js'
import { formatStopwatchMs } from '../lib/format.js'
import { ToolElapsed } from './ToolElapsed.js'

export function ConversationActivityLine({ conversationId, status, className, maxLines }: ConversationActivityLineProps) {
  const summary = useConversationSummary(conversationId)
  const ask = useHelmxSelector((state) => state.pendingAsksByConv.get(conversationId)?.[0])
  const awaitingApproval = summary?.status === 'blocked' || ask !== undefined || (summary?.pendingAskCount ?? 0) > 0 || status === 'blocked'
  const { locale } = useWebLocale()
  if (awaitingApproval) {
    return <ConversationActivityLineView activity={{ kind: 'blocked', text: ask ? resolveLocalizedText(ask.title, locale) : undefined }} className={className} />
  }
  return <WorkingConversationActivityLine key={conversationId} conversationId={conversationId} className={className} maxLines={maxLines} />
}

function WorkingConversationActivityLine({ conversationId, className, maxLines = 1 }: Omit<ConversationActivityLineProps, 'status'>) {
  // The line projects live activity and can reuse entries cached by the full conversation view.
  const detail = useHelmxSelector((state) => state.live.conversationDetails[conversationId])
  const loadError = useLoadError(`conversation:${conversationId}`)
  const { timelineItems, live } = useConversationPaneTimeline(conversationId, isConversationTailTrimmed(detail) ? undefined : detail, true, true, false)
  const turn = timelineItems.findLast((item) => item.kind === 'assistant' && item.live)
  const { t } = useWebLocale()
  const diagnostic = loadError ? t('conv.pane.loadFailed', { id: conversationId, error: loadError }) : undefined
  const connected = useSseConnected()
  const now = useSharedNowMs(connected && maxLines > 1 && !!live?.tools.some(tool => tool.status === 'running'))
  const activity = useMemo(() => selectConversationActivity(turn?.kind === 'assistant' ? turn : undefined, live, maxLines, now), [turn, live, maxLines, now])
  if (maxLines === 1) return <ConversationActivityLineView activity={activity.current} className={className} diagnostic={diagnostic} />
  return <ConversationActivityFeed rows={activity.rows} className={className} diagnostic={diagnostic} />
}

// When a focused row leaves the window, return focus to its stable disclosure before React removes it.
function keepFeedFocus(row: HTMLElement | null) {
  if (!row) return
  return () => {
    if (row.contains(row.ownerDocument.activeElement)) {
      row.closest('.msg-ai-process')?.querySelector<HTMLButtonElement>('[data-process-toggle]')?.focus({ preventScroll: true })
    }
  }
}

export function ActivityItem({ row, index, children, interactive = false }: {
  row: ActivityRow; index?: number; children: ReactNode; interactive?: boolean
}) {
  const Box = interactive ? 'div' : 'span'
  const running = row.kind === 'tool' ? row.tool.status === 'running' : row.kind === 'thinking' && row.active
  return <Box ref={interactive ? keepFeedFocus : undefined} className="conv-activity-item" data-activity={row.kind}
    data-running={running ? '' : undefined} style={index !== undefined ? { transform: `translateY(${index * 100}%)` } : undefined}>
    {children}
  </Box>
}

export function ConversationActivityFeed({ rows, reserved = 0, className, diagnostic, renderRow }: {
  rows: readonly ActivityRow[]; reserved?: number; className?: string; diagnostic?: string
  renderRow?: (row: ActivityRow) => ReactNode
}) {
  const Box = renderRow ? 'div' : 'span'
  // Move keyed rows inside the local viewport. Never scroll the parent timeline or steal focus.
  return (
    <Box className={className ? `conv-activity-feed ${className}` : 'conv-activity-feed'} style={{ blockSize: `${Math.max(reserved, rows.length)}lh` }} title={diagnostic}>
      {rows.map((row, i) => (
        <ActivityItem key={row.key} index={i} row={row} interactive={!!renderRow}>
          {renderRow ? renderRow(row) : <ConversationActivityLineView activity={row} detailed />}
        </ActivityItem>
      ))}
    </Box>
  )
}

export function ConversationActivityLineView({ activity, className, diagnostic, detailed }: {
  activity: ConversationActivity; className?: string; diagnostic?: string; detailed?: boolean
}) {
  const { t, locale } = useWebLocale()
  let label: ReactNode
  let text: string | undefined
  let title: string
  let elapsed: ReactNode
  if (activity.kind === 'tool') {
    const { tool } = activity
    const line = toolLinePresentation(tool, locale, activityTarget(tool, !!detailed))
    title = line.title
    label = <>
      <span className={line.error ? 'helmx-timeline-row-icon conv-activity-error' : 'helmx-timeline-row-icon'} aria-hidden="true">
        <HelmxIcon name={line.icon} size={12} className={line.spinning ? 'spin-slow' : undefined} />
      </span>
      {line.error ? <span className="helmx-sr-only">{t('status.failed')}</span> : null}
      <span className="conv-activity-label helmx-timeline-row-title">{title}</span>
    </>
    text = activity.fileCount ? t('conv.exec.files', { count: activity.fileCount }) : line.summary
    if (detailed && !activity.fileCount && hasToolTiming(tool)) {
      elapsed = <span className="conv-activity-elapsed mono tabular-nums"><ToolElapsed tool={tool} /></span>
    }
  } else if (activity.kind === 'note' || activity.kind === 'output') {
    title = activity.kind === 'output' ? t('conv.tool.output') : ''
    label = <HelmxIcon name={activity.kind === 'output' ? 'corner-down-right' : 'message-square'} size={12} aria-hidden="true" />
    text = activity.kind === 'output' && activity.quietMs ? t('conv.exec.quiet', { duration: formatStopwatchMs(activity.quietMs) }) : activity.text
  } else {
    title = t(activity.kind === 'thinking' ? 'status.thinking' : activity.kind === 'blocked' ? 'status.awaitingApproval' : 'status.generating')
    label = activity.kind === 'thinking'
      ? <><span className="helmx-timeline-row-icon" aria-hidden="true"><HelmxIcon name="loader" size={12} className="spin-slow" /></span><span className="conv-activity-label helmx-timeline-row-title">{title}</span></>
      : <TurnLiveIndicator status={activity.kind === 'blocked' ? 'awaitingApproval' : 'generating'} />
    text = activityExcerpt(activity.text)
  }
  return (
    <span className={className ? `conv-activity-line ${className}` : 'conv-activity-line'} data-activity={activity.kind}
      data-running={activity.kind === 'tool' && activity.tool.status === 'running' ? '' : undefined}
      title={diagnostic ?? [title, text].filter(Boolean).join(' · ')}>
      {label}
      {text ? <span className={activity.kind === 'tool' ? 'conv-activity-text helmx-timeline-row-summary' : 'conv-activity-text'}>{text}</span> : null}
      {elapsed}
    </span>
  )
}
