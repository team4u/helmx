import { HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'
import { conversationDurationNeedsLiveClock } from './conversation-duration-model.js'

// Only clock readouts subscribe. A tick must not rerender the entire turn and its Markdown.
function useTurnTiming(conversation?: ConversationSummary) {
  const now = useSharedNowMs(!!conversation && conversationDurationNeedsLiveClock(conversation))
  return conversation ? resolveConversationTiming(conversation, now) : undefined
}

export function TurnElapsed({ conversation }: { conversation: ConversationSummary }) {
  const timing = useTurnTiming(conversation)
  return formatStopwatchMs(timing?.currentRunMs)
}

export function TimedTurnIndicator({ status, conversation }: {
  status: 'generating' | 'awaitingApproval' | 'running'
  conversation?: ConversationSummary
}) {
  const timing = useTurnTiming(conversation)
  return <TurnLiveIndicator status={status} elapsedMs={status === 'awaitingApproval' ? timing?.waitingMs : timing?.currentRunMs} />
}

export function TurnLiveIndicator({ status, elapsedMs }: {
  status: 'generating' | 'awaitingApproval' | 'running'
  elapsedMs?: number
}) {
  const { t } = useWebLocale()
  const awaitingApproval = status === 'awaitingApproval'
  const label = t(`status.${status}`)
  return (
    <span className={`msg-origin-tag msg-live-indicator${awaitingApproval ? ' msg-live-indicator-warn' : ''}`} data-msg-menu-surface="true">
      {awaitingApproval ? <HelmxIcon name="clock" size={11} aria-hidden="true" /> : <span className="msg-live-dots" aria-hidden="true"><span /><span /><span /></span>}
      <span className="msg-live-meta">
        <span className="msg-live-label truncate" role="status" title={label}>{label}</span>
        {elapsedMs !== undefined ? (
          <>
            <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
            <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(elapsedMs)}</span>
          </>
        ) : null}
      </span>
    </span>
  )
}
