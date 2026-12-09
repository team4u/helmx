/**
 * Human / queued / external-origin input pill row for ConversationTimeline.
 */
import { memo, useCallback, useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import type { MarkdownInlineToken, MarkdownInlineTokenPlugin } from '@helmx/plugin-client'
import { CORE_WORKSPACE_REF_PROVIDER, resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { CopyButton, HelmxIcon, IconButton } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import {
  useOptionalPlugins,
  useOptionalSkills,
  useStoreActions,
} from '../lib/store-context.js'
import {
  contextReferenceKey,
  contextReferenceTooltip,
  parseWorkspaceReferenceTarget,
} from './context-references.js'
import { SKILL_INVOCATION_TOKEN_KIND, remarkLeadingSkillInvocations } from './markdown-model.js'
import { MarkdownView } from './MarkdownView.js'
import { useOpenWorkspaceFile } from './preview-modal/workspace-file-opener.js'
import { AttachmentChips } from './TimelineAttachmentChips.js'
import { TimelineQueuedHead } from './TimelineQueuedHead.js'
import {
  queuedAgentTextCollapse,
  shouldClampSettledHumanText,
  type EditRequestTarget,
  type HumanInputItem,
} from './timeline-model.js'

function originLabel(origin: string, t: WebMessageTranslator): string {
  if (origin === 'agent') return t('conv.origin.agentReport')
  if (origin === 'trigger') return t('conv.origin.trigger')
  return origin
}

function queuedSubmissionId(entryId: string): string {
  return entryId.startsWith('queued:') ? entryId.slice('queued:'.length) : entryId
}

/**
 * `/skill:<id>` 适配器：标记插件只识别正文开头连续段（与内核首轮内联的解析规则同一份协议解析语义），
 * 胶囊渲染在 Markdown 原位。模块级常量保证插件数组引用稳定，不触发 MarkdownView 重解析。
 */
const SKILL_INVOCATION_TOKEN_PLUGINS: readonly MarkdownInlineTokenPlugin[] = [remarkLeadingSkillInvocations]

/** 就地技能胶囊：自行订阅 skills 切片，MarkdownView 通用层不认识技能。 */
function SkillInvocationChip({ skillId, conversationId }: { skillId: string; conversationId: number }): ReactNode {
  const skills = useOptionalSkills()
  const { setActiveModal } = useStoreActions()
  const { t } = useWebLocale()
  const matchedSkillName = skills?.find((s) => s.id === skillId)?.name?.trim()
  const label =
    matchedSkillName !== undefined && matchedSkillName !== '' && matchedSkillName !== skillId
      ? `${matchedSkillName} (${skillId})`
      : skillId
  return (
    <button
      type="button"
      className="msg-human-skill-chip msg-human-skill-chip-inline"
      title={t('conv.human.viewSkill', { skillId })}
      onClick={() => setActiveModal({ kind: 'skill-preview', skillId, conversationId })}
    >
      <HelmxIcon name="sparkles" size={11} />
      <span className="msg-human-skill-chip-label">{label}</span>
    </button>
  )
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
  const openFile = useOpenWorkspaceFile()
  const { locale, t } = useWebLocale()
  const plugins = useOptionalPlugins()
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
  const isHumanOrigin = item.origin === 'human'
  // 技能适配器 renderer：只认自家 kind；其余 token 退化为普通链接。conversationId 随会话稳定。
  const renderInlineToken = useCallback(
    (token: MarkdownInlineToken): ReactNode =>
      token.kind === SKILL_INVOCATION_TOKEN_KIND ? (
        <SkillInvocationChip skillId={token.id} conversationId={conversation.id} />
      ) : (
        <a href={token.raw}>{token.raw}</a>
      ),
    [conversation.id],
  )
  const references = item.references ?? []
  // 正文原样含 /skill: token，胶囊由 MarkdownView 经适配器在原位渲染。
  const displayBodyText = item.text
  const hasReferenceChips = references.length > 0
  const hasBodyText = displayBodyText.trim() !== ''
  const hasText = item.text.trim() !== ''
  const hasReferences = references.length > 0
  const hasAttachments = item.attachments !== undefined && item.attachments.length > 0
  const showPill = hasText || hasReferences || !hasAttachments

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
    const refs = references.length > 0 ? { references } : {}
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
      onRequestEdit({ text: item.text, entryId: numericId, ...attachments, ...refs })
      return
    }
    const subId = queuedSubmissionId(item.entryId)
    setWithdrawing(true)
    try {
      await onWithdrawQueuedEdit(subId, { text: item.text, ...attachments, ...refs })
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

  const markdownBody = hasBodyText ? (
    <MarkdownView
      text={displayBodyText}
      conversationId={conversation.id}
      breaks
      inlineTokenPlugins={isHumanOrigin ? SKILL_INVOCATION_TOKEN_PLUGINS : undefined}
      renderInlineToken={isHumanOrigin ? renderInlineToken : undefined}
    />
  ) : null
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
          {hasReferenceChips ? (
            <div className="msg-human-leading-chips">
              {references.map((ref, idx) => {
                const tooltip = contextReferenceTooltip(ref)
                const iconName = ref.icon ?? 'file-text'
                const key = `${contextReferenceKey(ref)}:${idx}`
                const workspaceTarget =
                  ref.provider === CORE_WORKSPACE_REF_PROVIDER
                    ? parseWorkspaceReferenceTarget(ref.id)
                    : null
                const targetUrl =
                  ref.provider !== CORE_WORKSPACE_REF_PROVIDER &&
                  ref.target !== undefined &&
                  ref.target !== ''
                    ? ref.target
                    : undefined
                const onClick =
                  workspaceTarget !== null
                    ? () => {
                        void openFile({
                          conversationId: conversation.id,
                          path: workspaceTarget.path,
                          ...(workspaceTarget.startLine !== undefined ? { startLine: workspaceTarget.startLine } : {}),
                          ...(workspaceTarget.endLine !== undefined ? { endLine: workspaceTarget.endLine } : {}),
                        })
                      }
                    : targetUrl !== undefined
                      ? () => {
                          openTarget(targetUrl, { split: true })
                        }
                      : undefined
                if (onClick === undefined) {
                  return (
                    <span
                      key={key}
                      className="msg-human-file-chip msg-human-file-chip-static"
                      title={tooltip}
                    >
                      <HelmxIcon name={iconName} size={11} />
                      <span className="msg-human-file-chip-label">{ref.label}</span>
                    </span>
                  )
                }
                return (
                  <button
                    key={key}
                    type="button"
                    className="msg-human-file-chip"
                    title={tooltip}
                    onClick={onClick}
                  >
                    <HelmxIcon name={iconName} size={11} />
                    <span className="msg-human-file-chip-label">{ref.label}</span>
                  </button>
                )
              })}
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
