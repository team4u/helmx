/**
 * Live queue bar rendered directly above the composer when the conversation has
 * queued inputs (`followUp` / `steer` / paused). Lets the user inspect items,
 * promote `followUp` to `steer` immediately, withdraw into the composer draft for
 * editing, or cancel a queued entry.
 */
import { useRef, useState } from 'react'
import type { ConversationSummary, QueuedConversationInput } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { useConversationLive, useStoreActions } from '../lib/store-context.js'

const EMPTY_QUEUED: QueuedConversationInput[] = []

export interface ComposerQueueBarProps {
  conversation: ConversationSummary
  active?: boolean
  busyAction?: boolean
  onEditQueued: (queued: QueuedConversationInput) => Promise<void> | void
}

function previewQueuedText(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed
}

export function ComposerQueueBar({
  conversation,
  active = true,
  busyAction = false,
  onEditQueued,
}: ComposerQueueBarProps) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const live = useConversationLive(conversation.id, active)
  const queued = live?.queuedInputs ?? EMPTY_QUEUED
  const [expanded, setExpanded] = useState(true)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const actionInFlightRef = useRef(false)

  if (queued.length === 0) return null

  const isPausedQueue =
    conversation.status !== 'working' &&
    conversation.status !== 'blocked' &&
    conversation.contextUsage?.compacting !== true

  const handlePromote = async (item: QueuedConversationInput): Promise<void> => {
    if (busyAction || actionInFlightRef.current || pendingKey !== null) return
    actionInFlightRef.current = true
    setPendingKey(`promote:${item.submissionId}`)
    try {
      const res = await conversationsApi.promote(conversation.id, item.submissionId)
      if (res.status === 'promoted' || res.status === 'already_steer') {
        pushNotice({
          type: 'notification',
          level: 'info',
          title: t('composer.queue.promoteDone'),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
      } else {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('composer.send.cannotWithdrawTitle'),
          body: t('composer.send.cannotWithdrawBody', { status: res.status }),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
      }
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.queued.flushFailed'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } finally {
      actionInFlightRef.current = false
      setPendingKey(null)
    }
  }

  const handleEdit = async (item: QueuedConversationInput): Promise<void> => {
    if (busyAction || actionInFlightRef.current || pendingKey !== null) return
    actionInFlightRef.current = true
    setPendingKey(`edit:${item.submissionId}`)
    try {
      await onEditQueued(item)
    } finally {
      actionInFlightRef.current = false
      setPendingKey(null)
    }
  }

  const handleCancel = async (item: QueuedConversationInput): Promise<void> => {
    if (busyAction || actionInFlightRef.current || pendingKey !== null) return
    actionInFlightRef.current = true
    setPendingKey(`cancel:${item.submissionId}`)
    try {
      const res = await conversationsApi.withdraw(conversation.id, item.submissionId)
      if (res.status === 'withdrawn') {
        pushNotice({
          type: 'notification',
          level: 'info',
          title: t('composer.queue.cancelDone'),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
      } else {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('composer.send.cannotWithdrawTitle'),
          body: t('composer.send.cannotWithdrawBody', { status: res.status }),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
      }
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.send.withdrawFailed'),
        body: err instanceof Error ? err.message : String(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } finally {
      actionInFlightRef.current = false
      setPendingKey(null)
    }
  }

  return (
    <div className="composer-queue-bar" role="region" aria-label={t('composer.queue.header', { count: queued.length })}>
      <div className="composer-queue-header">
        <button
          type="button"
          className="composer-queue-toggle"
          aria-expanded={expanded}
          aria-label={t('composer.queue.toggleExpand')}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
          <span>{t('composer.queue.header', { count: queued.length })}</span>
        </button>
      </div>
      {expanded ? (
        <div className="composer-queue-list" role="list">
          {queued.map((item) => {
            const isSteer = item.mode === 'steer'
            const modeLabel = isPausedQueue
              ? t('composer.queue.modePaused')
              : isSteer
                ? t('composer.queue.modeSteer')
                : t('composer.queue.modeFollowUp')
            const attCount = item.attachments?.length ?? 0
            const refCount = item.references?.length ?? 0
            const rowLocked = busyAction || pendingKey !== null
            return (
              <div
                key={item.submissionId}
                className={`composer-queue-item${isSteer ? ' is-steer' : ''}`}
                role="listitem"
              >
                <Badge tone={isPausedQueue ? 'warn' : isSteer ? 'accent' : 'neutral'} className="composer-queue-badge">
                  {modeLabel}
                </Badge>
                <span className="composer-queue-text" title={item.text}>
                  {previewQueuedText(item.text)}
                </span>
                {attCount > 0 ? (
                  <span className="composer-queue-meta">{t('composer.queue.attachmentsCount', { count: attCount })}</span>
                ) : null}
                {refCount > 0 ? (
                  <span className="composer-queue-meta">{t('composer.queue.referencesCount', { count: refCount })}</span>
                ) : null}
                <div className="composer-queue-actions">
                  {item.mode === 'followUp' && !isPausedQueue ? (
                    <IconButton
                      size="xs"
                      variant="ghost"
                      icon="corner-down-right"
                      pending={pendingKey === `promote:${item.submissionId}`}
                      disabled={rowLocked}
                      label={t('composer.queue.promoteAction')}
                      title={t('composer.queue.promoteAction')}
                      className="composer-queue-promote-btn"
                      onClick={() => void handlePromote(item)}
                    />
                  ) : null}
                  <IconButton
                    size="xs"
                    variant="ghost"
                    icon="edit-3"
                    pending={pendingKey === `edit:${item.submissionId}`}
                    disabled={rowLocked}
                    label={t('composer.queue.editAction')}
                    title={t('composer.queue.editAction')}
                    className="composer-queue-edit-btn"
                    onClick={() => void handleEdit(item)}
                  />
                  <IconButton
                    size="xs"
                    variant="ghost"
                    icon="x"
                    pending={pendingKey === `cancel:${item.submissionId}`}
                    disabled={rowLocked}
                    label={t('composer.queue.cancelAction')}
                    title={t('composer.queue.cancelAction')}
                    className="composer-queue-cancel-btn"
                    onClick={() => void handleCancel(item)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
