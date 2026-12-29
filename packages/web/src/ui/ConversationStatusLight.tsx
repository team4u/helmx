import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { StatusLight, type StatusLightSize } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { resolveConversationStatusLight, type StatusAggregateCounts } from '../shell/background-activity-model.js'
import type { ConversationBackgroundActivity } from '../shell/conversation-status-model.js'

export interface ConversationStatusLightProps {
  conv: Pick<ConversationSummary, 'status' | 'unread' | 'pendingAskCount' | 'doing' | 'lastError' | 'contextUsage'>
  background?: ConversationBackgroundActivity
  aggregate?: StatusAggregateCounts
  showDone?: boolean
  slotClassName?: string
  className?: string
  size?: StatusLightSize
  decorative?: boolean
}

export function ConversationStatusLight({
  conv, background, aggregate, showDone = true, slotClassName, className, size = 'sm', decorative = false,
}: ConversationStatusLightProps): ReactNode {
  const { t } = useWebLocale()
  const resolved = resolveConversationStatusLight({ conv, background, aggregate, showDone, t })
  if (resolved.tone === null) return null
  const light = decorative ? (
    <StatusLight tone={resolved.tone} size={size} decorative title={resolved.tooltip} className={className} />
  ) : (
    <StatusLight tone={resolved.tone} size={size} role="status" title={resolved.tooltip} aria-label={resolved.tooltip} className={className} />
  )
  return slotClassName === undefined ? light : <span className={slotClassName}>{light}</span>
}
