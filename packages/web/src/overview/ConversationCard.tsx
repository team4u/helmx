import type { ComponentProps } from 'react'
import { Button, ScreenSection, StatusLight, TriageCard, type StatusLightTone } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import type { OverviewCardBucket } from './overview-model.js'

/** Shared identity, urgency and activation surface. Each view owns its actions and details. */
export function ConversationCard({ conversationId, bucket, ...props }: ComponentProps<typeof TriageCard> & {
  conversationId: number; bucket: OverviewCardBucket
}) {
  return <TriageCard className={`overview-card overview-card-${bucket}`}
    tone={bucket === 'needs_attention' ? 'attention' : bucket === 'running' ? 'running' : 'default'}
    quiet={bucket === 'quiet' || bucket === 'archived'} headClassName="overview-card-head"
    triggerClassName="overview-card-open" titleClassName="overview-card-title" statusSlotClassName="overview-card-status-slot"
    leading={<span className="overview-card-id mono tabular-nums">#{conversationId}</span>}
    actionsClassName="overview-card-actions" attentionClassName="overview-card-attention"
    subtitleClassName="overview-card-sub" contextClassName="overview-card-context" {...props} />
}

export function ConversationLiveSummary({ conversationId }: { conversationId: number }) {
  return <ConversationActivityLine conversationId={conversationId} status="working" className="overview-card-sub-summary" />
}

const sectionTone: Record<Exclude<OverviewCardBucket, 'archived'>, StatusLightTone> = {
  needs_attention: 'blocked', running: 'working', unread_done: 'done', quiet: 'idle',
}

export function ConversationSection({ bucket, leading, className, ...props }: ComponentProps<typeof ScreenSection> & {
  bucket?: OverviewCardBucket
}) {
  return <ScreenSection collapsible rule
    className={`overview-section${bucket ? ` overview-section-bucket overview-section-${bucket}` : ''}${className ? ` ${className}` : ''}`}
    leading={bucket && bucket !== 'archived' ? <StatusLight tone={sectionTone[bucket]} size="sm" decorative /> : leading}
    {...props} />
}

interface ReadAction {
  pending: boolean
  disabled?: boolean
  onMark: () => void
}

export function MarkAllReadButton({ count, pending, disabled, onMark }: ReadAction & { count: number }) {
  const { t } = useWebLocale()
  return <Button variant="secondary" size="xs" icon="check" pending={pending} disabled={disabled} className="overview-mark-all-read-btn" onClick={onMark}>
    {t('shell.overview.markAllRead', { count })}
  </Button>
}

export function ConversationReadActions({ onJump, hasResult, pending, disabled, onMark }: ReadAction & {
  onJump?: () => void
  hasResult?: boolean
}) {
  const { t } = useWebLocale()
  return <div className="overview-card-inline-actions overview-card-unread-actions" onClick={e => e.stopPropagation()}>
    {onJump && <Button variant="secondary" size="xs" icon="arrow-up-right" className="overview-unread-jump-btn" onClick={onJump}>
      {t(hasResult ? 'shell.overview.viewFinalResult' : 'shell.overview.openLatestUpdate')}
    </Button>}
    <Button variant="ghost" size="xs" icon="check" pending={pending} disabled={disabled} className="overview-unread-mark-btn" onClick={onMark}>
      {t('shell.overview.markRead')}
    </Button>
  </div>
}
