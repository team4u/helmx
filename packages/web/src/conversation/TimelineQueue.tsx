import { useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Badge, Button, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isQuiet } from '../lib/quiet-turn.js'
import type { EditRequestTarget } from './timeline-input.js'

export function TimelineQueuedHead({ mode, submissionId, conversation, onPromoteQueued, compact, children }: {
  mode: 'steer' | 'followUp'
  submissionId: number
  conversation: ConversationSummary
  onPromoteQueued?: (subId: number) => Promise<void>
  compact?: boolean
  children?: ReactNode
}) {
  const { t } = useWebLocale()
  const [promoting, setPromoting] = useState(false)
  const paused = conversation.status !== 'working' && conversation.status !== 'blocked' && conversation.contextUsage?.compacting !== true
  const canPromote = mode === 'followUp' && !paused && !isQuiet(conversation) && onPromoteQueued !== undefined
  const label = t(paused ? 'conv.queued.paused' : mode === 'steer' ? 'conv.queued.steer' : 'conv.queued.followUp')
  const promote = () => {
    if (!onPromoteQueued) return
    setPromoting(true)
    void onPromoteQueued(submissionId).finally(() => setPromoting(false))
  }
  return (
    <div className={compact ? 'timeline-queue-inline' : 'msg-queued-head'}>
      {compact ? <span role="status" title={label} aria-label={label}>
        <Badge tone="neutral">{t(paused ? 'conv.queued.pausedShort' : mode === 'steer' ? 'conv.queued.steerShort' : 'conv.queued.followUpShort')}</Badge>
      </span> : <span className="msg-origin-tag" role="status">
        <HelmxIcon name={!paused && mode === 'steer' ? 'corner-down-right' : 'clock'} size={11} />
        {label}
      </span>}
      {canPromote && (compact ? (
        <IconButton size="xs" icon="corner-down-right" className="msg-queued-promote-btn" pending={promoting}
          label={t('conv.queued.flushNow')} title={t('conv.queued.flushNowHint')} onClick={promote} />
      ) : (
        <Button variant="ghost" size="xs" icon="corner-down-right" className="msg-queued-promote-btn" pending={promoting}
          title={t('conv.queued.flushNowHint')} onClick={promote}>{t('conv.queued.flushNow')}</Button>
      ))}
      {children}
    </div>
  )
}

export function TimelineQueueActions({ submissionId, input, previewOnly, onWithdrawQueuedEdit, onDiscardQueued }: {
  submissionId: number
  input?: Pick<EditRequestTarget, 'text' | 'attachments' | 'references'>
  previewOnly: boolean
  onWithdrawQueuedEdit: (subId: number, target: EditRequestTarget) => Promise<void>
  onDiscardQueued?: (subId: number) => Promise<void>
}) {
  const { t } = useWebLocale()
  const [pending, setPending] = useState<'edit' | 'discard'>()
  const run = (mode: 'edit' | 'discard', request: () => Promise<void>) => {
    setPending(mode)
    void request().finally(() => setPending(undefined))
  }
  return <>
    <IconButton icon="edit" size="xs" pending={pending === 'edit'} disabled={pending === 'discard' || previewOnly || input === undefined}
      label={t('conv.human.withdrawQueueAndEdit')} onClick={() => {
        if (input) {
          const { text, attachments, references } = input
          run('edit', () => onWithdrawQueuedEdit(submissionId, { text, ...(attachments?.length ? { attachments } : {}), ...(references?.length ? { references } : {}) }))
        }
      }} />
    {onDiscardQueued && <IconButton icon="x" size="xs" pending={pending === 'discard'} disabled={pending === 'edit'}
      label={t('conv.human.discardQueued')} onClick={() => run('discard', () => onDiscardQueued(submissionId))} />}
  </>
}
