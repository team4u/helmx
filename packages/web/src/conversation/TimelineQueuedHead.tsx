/**
 * Shared queued-status header (`steer` / `followUp` / paused + agent report promotion button)
 * reused by both `TimelineHumanMessage` and queued `PluginCard`.
 */
import { useState } from 'react'
import type { ConversationSummary, InputOrigin } from '@helmx/protocol/browser'
import { Button, HelmxIcon } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'

const QUEUED_MODE_ICON: Record<'steer' | 'followUp', string> = {
  steer: 'corner-down-right',
  followUp: 'clock',
}

function queuedModeText(mode: 'steer' | 'followUp', t: WebMessageTranslator): string {
  return mode === 'steer' ? t('conv.queued.steer') : t('conv.queued.followUp')
}

export interface TimelineQueuedHeadProps {
  mode: 'steer' | 'followUp'
  origin: InputOrigin
  submissionId: string
  conversation: ConversationSummary
  onPromoteQueued?: (subId: string) => Promise<void>
}

export function TimelineQueuedHead({
  mode,
  origin,
  submissionId,
  conversation,
  onPromoteQueued,
}: TimelineQueuedHeadProps) {
  const { t } = useWebLocale()
  const [promoting, setPromoting] = useState(false)

  const isPausedQueue =
    conversation.status !== 'working' &&
    conversation.status !== 'blocked' &&
    conversation.contextUsage?.compacting !== true
  const canPromoteQueued =
    mode === 'followUp' &&
    origin === 'agent' &&
    !isPausedQueue &&
    onPromoteQueued !== undefined

  const promoteRequest = async (): Promise<void> => {
    if (!canPromoteQueued || onPromoteQueued === undefined) return
    setPromoting(true)
    try {
      await onPromoteQueued(submissionId)
    } finally {
      setPromoting(false)
    }
  }

  return (
    <div className="msg-queued-head">
      <span className="msg-origin-tag" role="status">
        <HelmxIcon name={isPausedQueue ? 'clock' : QUEUED_MODE_ICON[mode]} size={11} />
        {isPausedQueue ? t('conv.queued.paused') : queuedModeText(mode, t)}
      </span>
      {canPromoteQueued ? (
        <Button
          variant="ghost"
          size="xs"
          icon="corner-down-right"
          className="msg-queued-promote-btn"
          pending={promoting}
          title={t('conv.queued.flushNowHint')}
          onClick={() => void promoteRequest()}
        >
          {t('conv.queued.flushNow')}
        </Button>
      ) : null}
    </div>
  )
}
