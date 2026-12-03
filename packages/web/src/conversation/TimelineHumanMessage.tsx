/**
 * Human / queued / external-origin input pill row for ConversationTimeline.
 */
import { memo, useEffect, useId, useState } from 'react'
import { parseLeadingSkillInvocation, resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { CopyButton, HelmxIcon, IconButton, Button } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { useOptionalPlugins, useOptionalSkills, useStoreActions } from '../lib/store-context.js'
import { MarkdownView } from './MarkdownView.js'
import { AttachmentChips } from './TimelineAttachmentChips.js'
import {
  queuedAgentTextCollapse,
  shouldClampSettledHumanText,
  type EditRequestTarget,
  type HumanInputItem,
} from './timeline-model.js'

const QUEUED_MODE_ICON: Record<'steer' | 'followUp', string> = {
  steer: 'corner-down-right',
  followUp: 'clock',
}

function originLabel(origin: string, t: WebMessageTranslator): string {
  if (origin === 'agent') return t('conv.origin.agentReport')
  if (origin === 'trigger') return t('conv.origin.trigger')
  return origin
}

function queuedModeText(mode: 'steer' | 'followUp', t: WebMessageTranslator): string {
  return mode === 'steer' ? t('conv.queued.steer') : t('conv.queued.followUp')
}

function queuedSubmissionId(entryId: string): string {
  return entryId.startsWith('queued:') ? entryId.slice('queued:'.length) : entryId
}

export interface TimelineHumanMessageProps {
  item: HumanInputItem
  conversation: ConversationSummary
  isEditing?: boolean
  isHighlighted?: boolean
  onRequestEdit: (target: EditRequestTarget) => void
  onForkFromHere: (entryId: string) => Promise<void>
  onWithdrawQueuedEdit: (subId: string, target: EditRequestTarget) => Promise<void>
  onDiscardQueued?: (subId: string) => Promise<void>
  onPromoteQueued?: (subId: string) => Promise<void>
}

export const TimelineHumanMessage = memo(function TimelineHumanMessage({
  item,
  conversation,
  isEditing = false,
  isHighlighted = false,
  onRequestEdit,
  onForkFromHere,
  onWithdrawQueuedEdit,
  onDiscardQueued,
  onPromoteQueued,
}: TimelineHumanMessageProps) {
  const { openTarget, pushNotice } = useStoreActions()
  const { locale, t } = useWebLocale()
  const plugins = useOptionalPlugins()
  const skills = useOptionalSkills()
  const [forking, setForking] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [promoting, setPromoting] = useState(false)

  const channelMeta = item.origin === 'human' ? item.channel : undefined
  const channelPlugin = channelMeta !== undefined ? plugins?.find((p) => p.id === channelMeta.pluginId) : undefined
  const channelLabel =
    channelMeta === undefined
      ? undefined
      : (channelPlugin?.humanChannel ? resolveLocalizedText(channelPlugin.humanChannel.label, locale) : '') ||
        (channelPlugin ? resolveLocalizedText(channelPlugin.name, locale) : '') ||
        channelMeta.pluginId
  const channelIcon =
    channelMeta === undefined ? undefined : channelPlugin?.humanChannel?.icon ?? channelPlugin?.icon ?? 'message-circle'
  const channelDisplay =
    channelMeta !== undefined && channelLabel !== undefined
      ? channelMeta.senderName !== undefined && channelMeta.senderName !== channelLabel
        ? `${channelLabel} · ${channelMeta.senderName}`
        : channelLabel
      : undefined
  const channelTitle =
    channelMeta !== undefined && channelLabel !== undefined
      ? t('conv.origin.channelTitle', { label: channelLabel, pluginId: channelMeta.pluginId })
      : undefined

  const humanTime = formatMessageTime(item.createdAt)
  const humanFullTime = formatFullTimestamp(item.createdAt)
  const hasHumanTime = item.createdAt !== undefined && humanTime !== ''
  const leadingSkill = item.origin === 'human' ? parseLeadingSkillInvocation(item.text) : ({ kind: 'none' } as const)
  const matchedSkill = leadingSkill.kind === 'match' ? skills?.find((s) => s.id === leadingSkill.skillId) : undefined
  const matchedSkillName = matchedSkill?.name?.trim()
  const leadingSkillLabel =
    leadingSkill.kind === 'match'
      ? matchedSkillName && matchedSkillName !== leadingSkill.skillId
        ? `${matchedSkillName} (${leadingSkill.skillId})`
        : leadingSkill.skillId
      : undefined
  const displayBodyText = leadingSkill.kind === 'match' ? leadingSkill.remainder : item.text
  const hasBodyText = displayBodyText.trim() !== ''
  const hasText = item.text.trim() !== ''
  const hasAttachments = item.attachments !== undefined && item.attachments.length > 0
  const showPill = hasText || !hasAttachments

  const [longOpen, setLongOpen] = useState(false)
  const queuedCollapse =
    item.queuedMode !== undefined && item.origin !== 'human'
      ? queuedAgentTextCollapse(item.text)
      : undefined
  const collapseBodyId = useId()

  const canClampSettled =
    showPill &&
    hasBodyText &&
    item.queuedMode === undefined &&
    shouldClampSettledHumanText(displayBodyText)
  const [clampExpanded, setClampExpanded] = useState(false)
  const clampBodyId = useId()
  useEffect(() => {
    if (isHighlighted || isEditing) {
      setClampExpanded(true)
    }
  }, [isHighlighted, isEditing])
  const isClamped = canClampSettled && !clampExpanded && !isHighlighted && !isEditing

  const editRequest = async (): Promise<void> => {
    if (item.origin !== 'human') return
    const attachments =
      item.attachments !== undefined && item.attachments.length > 0 ? { attachments: item.attachments } : {}
    if (item.queuedMode === undefined) {
      const numericId = Number(item.entryId)
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.human.cannotEditTitle'),
          body: t('conv.human.cannotEditBody', { entryId: item.entryId }),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
        return
      }
      onRequestEdit({ text: item.text, entryId: numericId, ...attachments })
      return
    }
    const subId = queuedSubmissionId(item.entryId)
    setWithdrawing(true)
    try {
      await onWithdrawQueuedEdit(subId, { text: item.text, ...attachments })
    } finally {
      setWithdrawing(false)
    }
  }

  const discardRequest = async (): Promise<void> => {
    if (item.origin !== 'human' || item.queuedMode === undefined || onDiscardQueued === undefined) return
    const subId = queuedSubmissionId(item.entryId)
    setDiscarding(true)
    try {
      await onDiscardQueued(subId)
    } finally {
      setDiscarding(false)
    }
  }

  const promoteRequest = async (): Promise<void> => {
    if (item.origin !== 'agent' || item.queuedMode !== 'followUp' || onPromoteQueued === undefined) return
    const subId = queuedSubmissionId(item.entryId)
    setPromoting(true)
    try {
      await onPromoteQueued(subId)
    } finally {
      setPromoting(false)
    }
  }

  const isPausedQueue =
    item.queuedMode !== undefined &&
    conversation.status !== 'working' &&
    conversation.status !== 'blocked' &&
    conversation.contextUsage?.compacting !== true
  const canPromoteQueued =
    item.queuedMode === 'followUp' &&
    item.origin === 'agent' &&
    !isPausedQueue &&
    onPromoteQueued !== undefined

  const forkFromHere = async (): Promise<void> => {
    setForking(true)
    try {
      await onForkFromHere(item.entryId)
    } finally {
      setForking(false)
    }
  }

  const markdownBody = hasBodyText ? <MarkdownView text={displayBodyText} conversationId={conversation.id} breaks /> : null
  const bodyContent =
    markdownBody === null ? null : queuedCollapse?.collapsed === true && !longOpen ? (
      <span id={collapseBodyId} className="msg-human-collapsed-text">
        {queuedCollapse.preview}
      </span>
    ) : queuedCollapse !== undefined ? (
      <div id={collapseBodyId}>{markdownBody}</div>
    ) : canClampSettled ? (
      <div
        id={clampBodyId}
        className={`msg-human-body-wrap${isClamped ? ' msg-human-body-clamped' : ''}`}
        onFocusCapture={() => {
          if (isClamped) setClampExpanded(true)
        }}
      >
        {markdownBody}
      </div>
    ) : (
      markdownBody
    )

  return (
    <div className={`msg-human-row${item.origin !== 'human' ? ' msg-human-row-external' : ''}${isEditing ? ' msg-human-row-editing' : ''}`}>
      {isEditing ? (
        <span className="msg-origin-tag msg-editing-tag" role="status">
          <HelmxIcon name="edit" size={11} />
          {t('conv.human.editingBadge')}
        </span>
      ) : null}
      {channelDisplay !== undefined && channelIcon !== undefined ? (
        <span className="msg-origin-tag msg-channel-tag" title={channelTitle}>
          <HelmxIcon name={channelIcon} size={11} />
          {t('conv.origin.channel', { channel: channelDisplay })}
        </span>
      ) : null}
      {item.queuedMode !== undefined ? (
        <div className="msg-queued-head">
          <span className="msg-origin-tag" role="status">
            <HelmxIcon name={isPausedQueue ? 'clock' : QUEUED_MODE_ICON[item.queuedMode]} size={11} />
            {isPausedQueue ? t('conv.queued.paused') : queuedModeText(item.queuedMode, t)}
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
      ) : item.origin !== 'human' ? (
        <span className="msg-origin-tag">
          <HelmxIcon name={item.origin === 'trigger' ? 'webhook' : 'bot'} size={11} />
          {originLabel(item.origin, t)}
        </span>
      ) : null}
      {showPill ? (
        <div className={`msg-human-pill selectable${item.queuedMode !== undefined ? ' msg-human-pill-queued' : ''}${queuedCollapse?.collapsed === true ? ' msg-human-pill-collapsible' : ''}${isEditing ? ' msg-human-pill-editing' : ''}`}>
          {leadingSkill.kind === 'match' && leadingSkillLabel !== undefined ? (
            <button
              type="button"
              className="msg-human-skill-chip"
              title={t('conv.human.viewSkill', { skillId: leadingSkill.skillId })}
              onClick={(e) => {
                const isSplitPanel =
                  e.currentTarget.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel') === 'split'
                openTarget(
                  { kind: 'skills', skillId: leadingSkill.skillId },
                  isSplitPanel ? { split: true } : undefined,
                )
              }}
            >
              <HelmxIcon name="sparkles" size={11} />
              <span className="msg-human-skill-chip-label">{leadingSkillLabel}</span>
            </button>
          ) : null}
          {bodyContent}
          {queuedCollapse?.collapsed === true ? (
            <button
              type="button"
              className="msg-human-collapse-btn"
              aria-expanded={longOpen}
              aria-controls={collapseBodyId}
              onClick={() => setLongOpen((current) => !current)}
            >
              <HelmxIcon name={longOpen ? 'chevron-up' : 'chevron-down'} size={11} />
              <span>{longOpen ? t('common.collapse') : t('conv.human.expandFullText', { count: item.text.length })}</span>
            </button>
          ) : canClampSettled ? (
            <button
              type="button"
              className="msg-human-clamp-btn"
              aria-expanded={!isClamped}
              aria-controls={clampBodyId}
              onClick={() => setClampExpanded((current) => !current)}
            >
              <HelmxIcon name={isClamped ? 'chevron-down' : 'chevron-up'} size={11} />
              <span>{isClamped ? t('conv.human.expandLongMessage') : t('common.collapse')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {hasAttachments ? (
        <AttachmentChips attachments={item.attachments!} conversationId={conversation.id} />
      ) : null}
      <div className="msg-human-footer">
        <span className="msg-hover-bar">
          {hasText ? <CopyButton text={item.text} className="btn btn-ghost btn-icon-xs" /> : null}
          {item.origin === 'human' ? (
            <IconButton
              icon={<HelmxIcon name="edit" size={12} />}
              variant="ghost"
              size="xs"
              pending={withdrawing}
              disabled={discarding}
              label={item.queuedMode !== undefined ? t('conv.human.withdrawQueueAndEdit') : t('conv.human.editAndResend')}
              onClick={() => void editRequest()}
            />
          ) : null}
          {item.origin === 'human' && item.queuedMode !== undefined && onDiscardQueued !== undefined ? (
            <IconButton
              icon={<HelmxIcon name="x" size={12} />}
              variant="ghost"
              size="xs"
              pending={discarding}
              disabled={withdrawing}
              label={t('conv.human.discardQueued')}
              onClick={() => void discardRequest()}
            />
          ) : null}
          {item.queuedMode === undefined ? (
            <IconButton
              icon={<HelmxIcon name="git-fork" size={12} />}
              variant="ghost"
              size="xs"
              pending={forking}
              label={t('conv.human.forkFromMessage')}
              onClick={() => void forkFromHere()}
            />
          ) : null}
        </span>
        {hasHumanTime ? (
          <span className="msg-time-meta" title={t('conv.human.sentAt', { time: humanFullTime })}>{humanTime}</span>
        ) : null}
      </div>
    </div>
  )
})
