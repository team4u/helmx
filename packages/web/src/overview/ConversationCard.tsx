import type { ComponentProps } from 'react'
import { TriageCard } from '@helmx/ui'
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
