/**
 * Human / queued / external-origin input pill row for ConversationTimeline.
 */
import { memo, useEffect, useId, useState } from 'react'
import { parseLeadingSkillInvocation, resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { CopyButton, HelmxIcon, IconButton } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import {
  useConversationTreeWorkspaces,
  useOptionalPlugins,
  useOptionalSkills,
  useStoreActions,
} from '../lib/store-context.js'
import { MarkdownView } from './MarkdownView.js'
import { AttachmentChips } from './TimelineAttachmentChips.js'
import { TimelineQueuedHead } from './TimelineQueuedHead.js'
import {
  queuedAgentTextCollapse,
  shouldClampSettledHumanText,
  type EditRequestTarget,
  type HumanInputItem,
} from './timeline-model.js'
import {
  parseLeadingWorkspaceFileRefs,
  workspaceFileRefDisplayLabel,
} from './workspace-file-refs.js'

function originLabel(origin: string, t: WebMessageTranslator): string {
  if (origin === 'agent') return t('conv.origin.agentReport')
  if (origin === 'trigger') return t('conv.origin.trigger')
  return origin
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
  const { openFilePreview, setActiveModal, pushNotice } = useStoreActions()
  const { locale, t } = useWebLocale()
  const plugins = useOptionalPlugins()
  const skills = useOptionalSkills()
  const treeWorkspaces = useConversationTreeWorkspaces(conversation.id)
  const [forking, setForking] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [discarding, setDiscarding] = useState(false)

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
  const textAfterSkill = leadingSkill.kind === 'match' ? leadingSkill.remainder : item.text
  const leadingFiles =
    item.origin === 'human'
      ? parseLeadingWorkspaceFileRefs(textAfterSkill, {
          conversationId: conversation.id,
          conversationCwd: conversation.cwd,
          treeWorkspaces,
        })
      : ({ fileRefs: [], remainder: textAfterSkill } as const)
  const displayBodyText = leadingFiles.remainder
  const hasLeadingChips =
    (leadingSkill.kind === 'match' && leadingSkillLabel !== undefined) ||
    leadingFiles.fileRefs.length > 0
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

  const isQueued = item.queuedMode !== undefined
  const canEdit = item.origin === 'human' || isQueued
  const canDiscardQueued = isQueued && onDiscardQueued !== undefined

  const editRequest = async (): Promise<void> => {
    if (!canEdit) return
    const attachments =
      item.attachments !== undefined && item.attachments.length > 0 ? { attachments: item.attachments } : {}
    if (!isQueued) {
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
    if (!canDiscardQueued) return
    const subId = queuedSubmissionId(item.entryId)
    setDiscarding(true)
    try {
      await onDiscardQueued(subId)
    } finally {
      setDiscarding(false)
    }
  }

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
        <TimelineQueuedHead
          mode={item.queuedMode}
          origin={item.origin}
          submissionId={queuedSubmissionId(item.entryId)}
          conversation={conversation}
          onPromoteQueued={onPromoteQueued}
        />
      ) : item.origin !== 'human' ? (
        <span className="msg-origin-tag">
          <HelmxIcon name={item.origin === 'trigger' ? 'webhook' : 'bot'} size={11} />
          {originLabel(item.origin, t)}
        </span>
      ) : null}
      {showPill ? (
        <div className={`msg-human-pill selectable${item.queuedMode !== undefined ? ' msg-human-pill-queued' : ''}${queuedCollapse?.collapsed === true ? ' msg-human-pill-collapsible' : ''}${isEditing ? ' msg-human-pill-editing' : ''}`}>
          {hasLeadingChips ? (
            <div className="msg-human-leading-chips">
              {leadingSkill.kind === 'match' && leadingSkillLabel !== undefined ? (
                <button
                  type="button"
                  className="msg-human-skill-chip"
                  title={t('conv.human.viewSkill', { skillId: leadingSkill.skillId })}
                  onClick={() => {
                    setActiveModal({
                      kind: 'skill-preview',
                      skillId: leadingSkill.skillId,
                      conversationId: conversation.id,
                    })
                  }}
                >
                  <HelmxIcon name="sparkles" size={11} />
                  <span className="msg-human-skill-chip-label">{leadingSkillLabel}</span>
                </button>
              ) : null}
              {leadingFiles.fileRefs.map((ref, idx) => (
                <button
                  key={`${ref.conversationId}:${ref.path}:${ref.startLine ?? ''}:${ref.endLine ?? ''}:${idx}`}
                  type="button"
                  className="msg-human-file-chip"
                  title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: ref.path })}
                  onClick={() => {
                    openFilePreview({
                      conversationId: ref.conversationId,
                      path: ref.path,
                      ...(ref.startLine !== undefined ? { startLine: ref.startLine } : {}),
                      ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {}),
                    })
                  }}
                >
                  <HelmxIcon name="file-text" size={11} />
                  <span className="msg-human-file-chip-label">{workspaceFileRefDisplayLabel(ref)}</span>
                </button>
              ))}
            </div>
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
          {canEdit ? (
            <IconButton
              icon={<HelmxIcon name="edit" size={12} />}
              variant="ghost"
              size="xs"
              pending={withdrawing}
              disabled={discarding}
              label={isQueued ? t('conv.human.withdrawQueueAndEdit') : t('conv.human.editAndResend')}
              onClick={() => void editRequest()}
            />
          ) : null}
          {canDiscardQueued ? (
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
          {!isQueued ? (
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
