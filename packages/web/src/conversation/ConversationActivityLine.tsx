import type { ReactNode } from 'react'
import type { ConversationActivityLineProps } from '@helmx/plugin-client'
import { HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversationSummary, useHelmxSelector, useLoadError } from '../lib/store-context.js'
import { TurnLiveIndicator } from './TimelineRows.js'
import { useConversationPaneTimeline } from './conversation-pane/pane-hooks.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { selectConversationActivity, toolLinePresentation, type ConversationActivity } from './tool-execution-model.js'

export function ConversationActivityLine({ conversationId, status, className }: ConversationActivityLineProps) {
  const summary = useConversationSummary(conversationId)
  const ask = useHelmxSelector((state) => state.pendingAsksByConv.get(conversationId)?.[0])
  const awaitingApproval = summary?.status === 'blocked' || ask !== undefined || (summary?.pendingAskCount ?? 0) > 0 || status === 'blocked'
  const { locale } = useWebLocale()
  if (awaitingApproval) {
    return <ConversationActivityLineView activity={{ kind: 'blocked', text: ask ? resolveLocalizedText(ask.title, locale) : undefined }} className={className} />
  }
  return <WorkingConversationActivityLine conversationId={conversationId} className={className} />
}

function WorkingConversationActivityLine({ conversationId, className }: Omit<ConversationActivityLineProps, 'status'>) {
  // The line projects live activity and can reuse entries cached by the full conversation view.
  const detail = useHelmxSelector((state) => state.live.conversationDetails[conversationId])
  const loadError = useLoadError(`conversation:${conversationId}`)
  // A conversation open on an earlier page can still have live activity in a tray.
  const { timelineItems, live } = useConversationPaneTimeline(conversationId, isConversationTailTrimmed(detail) ? undefined : detail, true, true, false)
  const turn = timelineItems.findLast((item) => item.kind === 'assistant' && item.live)
  const { t } = useWebLocale()
  return <ConversationActivityLineView activity={selectConversationActivity(turn?.kind === 'assistant' ? turn : undefined, live)} className={className} diagnostic={loadError ? t('conv.pane.loadFailed', { id: conversationId, error: loadError }) : undefined} />
}

function trailingLine(text: string | undefined): string | undefined {
  return text?.trim().split(/\r?\n/).at(-1)?.trim().replace(/^(?:#{1,6}|[-*])\s+/, '').replace(/\s+/g, ' ')
}

export function ConversationActivityLineView({ activity, className, diagnostic }: { activity: ConversationActivity; className?: string; diagnostic?: string }) {
  const { t } = useWebLocale()
  let label: ReactNode
  let text: string | undefined
  let title: string | undefined
  if (activity.kind === 'tool') {
    const line = toolLinePresentation(activity.tool)
    title = line.title
    label = <>
      <span className={line.error ? 'helmx-timeline-row-icon conv-activity-error' : 'helmx-timeline-row-icon'} aria-hidden="true"><HelmxIcon name={line.icon} size={12} className={line.spinning ? 'spin-slow' : undefined} /></span>
      {line.error ? <span className="helmx-sr-only">{t('conv.tool.statusFailed')}</span> : null}
      <span className="conv-activity-label helmx-timeline-row-title">{title}</span>
    </>
    text = line.summary
  } else if (activity.kind === 'thinking') {
    title = t('conv.thinking.activeLabel')
    label = <><span className="helmx-timeline-row-icon" aria-hidden="true"><HelmxIcon name="loader" size={12} className="spin-slow" /></span><span className="conv-activity-label helmx-timeline-row-title">{title}</span></>
    text = trailingLine(activity.text)
  } else {
    label = <TurnLiveIndicator progress={{ awaitingApproval: activity.kind === 'blocked' }} />
    title = t(activity.kind === 'blocked' ? 'conv.turn.awaitingApproval' : 'conv.turn.generatingShort')
    text = trailingLine(activity.text)
  }
  return (
    <span className={className ? `conv-activity-line ${className}` : 'conv-activity-line'} title={diagnostic ?? (text ? `${title} · ${text}` : title)}>
      {label}
      {text ? <span className={activity.kind === 'tool' ? 'conv-activity-text helmx-timeline-row-summary' : 'conv-activity-text'}>{text}</span> : null}
    </span>
  )
}
