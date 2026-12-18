/** Human / queued / external-origin input pill row for ConversationTimeline. */
import { memo, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { parseLeadingSkillInvocations, resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { Button, CopyButton, DropdownMenuItem, DropdownMenuLabel, HelmxIcon, IconButton, useContextMenuTrigger } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { useOptionalGroupedUi, useOptionalPlugins, useOptionalSkills, usePluginCatalogReady, useStoreActions } from '../lib/store-context.js'
import { TimelineMessageActions } from './TimelineMessageActions.js'
import { ignoreNonMessageMenuSurfaceTarget } from './timeline-message-meta.js'
import { useMessageCopyNotice } from './use-message-copy.js'
import { useTouchContextMenu } from './use-touch-context-menu.js'
import { contextReferenceKey, contextReferenceTooltip, resolveContextReferenceAction } from './context-references.js'
import { MarkdownView } from './MarkdownView.js'
import { useOpenWorkspaceFile } from './preview-modal/workspace-file-opener.js'
import { AttachmentChips } from './TimelineAttachmentChips.js'
import { TimelineQueuedHead } from './TimelineAuxRows.js'
import { useQueuedInputFull } from './use-queued-input-full.js'
import { parseHelmxInputData, queuedAgentTextCollapse, shouldClampSettledHumanText, type EditRequestTarget, type HumanInputItem } from './timeline-model.js'

function SkillInvocationChip({ skillId, conversationId }: { skillId: string; conversationId: number }): ReactNode {
  const skills = useOptionalSkills()
  const { setActiveModal } = useStoreActions()
  const { t } = useWebLocale()
  const matched = skills?.find((s) => s.id === skillId)?.name?.trim()
  const label = matched && matched !== skillId ? `${matched} (${skillId})` : skillId
  return (
    <button type="button" className="msg-human-skill-chip" title={t('conv.human.viewSkill', { skillId })} onClick={() => setActiveModal({ kind: 'skill-preview', skillId, conversationId })}>
      <HelmxIcon name="sparkles" size={11} />
      <span className="msg-human-skill-chip-label">{label}</span>
    </button>
  )
}

const isQueuedItem = (item: HumanInputItem): boolean => item.queuedMode !== undefined && item.queuedSubmissionId !== undefined

export interface TimelineHumanMessageProps {
  item: HumanInputItem
  conversation: ConversationSummary
  isEditing?: boolean
  isHighlighted?: boolean
  onRequestEdit: (target: EditRequestTarget) => void
  onForkFromHere: (entryId: number) => Promise<void>
  onWithdrawQueuedEdit: (subId: number, target: EditRequestTarget) => Promise<void>
  onDiscardQueued?: (subId: number) => Promise<void>
  onPromoteQueued?: (subId: number) => Promise<void>
}

export const TimelineHumanMessage = memo(function TimelineHumanMessage({
  item: preview,
  conversation,
  isEditing = false,
  isHighlighted = false,
  onRequestEdit,
  onForkFromHere,
  onWithdrawQueuedEdit,
  onDiscardQueued,
  onPromoteQueued,
}: TimelineHumanMessageProps) {
  const { openArtifactPreview, openRightWorkbench, openTarget, pushNotice } = useStoreActions()
  const openFile = useOpenWorkspaceFile()
  const { locale, t } = useWebLocale()
  const plugins = useOptionalPlugins()
  const groupedUi = useOptionalGroupedUi()
  const pluginCatalogReady = usePluginCatalogReady()
  const [forking, setForking] = useState(false)
  const forkingRef = useRef(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [loadingFullMessage, setLoadingFullMessage] = useState(false)
  const [fullMessage, setFullMessage] = useState<{ entryId: number; data: NonNullable<ReturnType<typeof parseHelmxInputData>> }>()
  const copyWithNotice = useMessageCopyNotice()
  const settledFull = preview.truncated && fullMessage && fullMessage.entryId === preview.entryId
    ? { ...preview, ...fullMessage.data, truncated: false as const }
    : undefined
  const queuedFull = useQueuedInputFull(conversation.id, preview.queuedSubmissionId, isQueuedItem(preview), preview.queuedTruncated)
  const queuedResolved = queuedFull.full !== undefined ? { ...preview, text: queuedFull.full.text, truncated: false as const, queuedTruncated: undefined,
    ...(queuedFull.full.attachments !== undefined ? { attachments: queuedFull.full.attachments } : {}),
    ...(queuedFull.full.references !== undefined ? { references: queuedFull.full.references } : {}),
    ...(queuedFull.full.channel !== undefined ? { channel: queuedFull.full.channel } : {}),
    ...(queuedFull.full.meta !== undefined ? { meta: queuedFull.full.meta } : {}) } : undefined
  const item = settledFull ?? queuedResolved ?? preview
  // 超限排队项在完整内容就绪前只展示预览，复制/编辑/撤回一律禁用，避免把残缺文本当成全文。
  const queuedPreviewPending = isQueuedItem(preview) && preview.queuedTruncated === true && queuedResolved === undefined

  const channelMeta = item.origin === 'human' ? item.channel : undefined
  const channelPlugin = channelMeta ? plugins?.find((p) => p.id === channelMeta.pluginId) : undefined
  const channelLabel = channelMeta
    ? (channelPlugin?.humanChannel ? resolveLocalizedText(channelPlugin.humanChannel.label, locale) : '') || (channelPlugin ? resolveLocalizedText(channelPlugin.name, locale) : '') || channelMeta.pluginId
    : undefined
  const channelIcon = channelMeta ? (channelPlugin?.humanChannel?.icon ?? channelPlugin?.icon ?? 'message-circle') : undefined
  const channelDisplay = channelMeta && channelLabel ? (channelMeta.senderName && channelMeta.senderName !== channelLabel ? `${channelLabel} · ${channelMeta.senderName}` : channelLabel) : undefined

  const humanTime = formatMessageTime(item.createdAt)
  const leadingSkills = item.origin === 'human' ? parseLeadingSkillInvocations(item.text) : ({ kind: 'none' } as const)
  const leadingSkillIds = leadingSkills.kind === 'match' ? leadingSkills.skillIds : []
  const references = item.references ?? []
  const displayBodyText = leadingSkills.kind === 'match' ? leadingSkills.remainder : item.text
  const hasBodyText = displayBodyText.trim() !== ''
  const hasText = item.text.trim() !== ''
  const hasAttachments = Boolean(item.attachments?.length)
  const showPill = hasText || references.length > 0 || !hasAttachments || item.truncated === true

  const [longOpen, setLongOpen] = useState(false)
  const queuedCollapse = item.queuedMode !== undefined && item.origin !== 'human' ? queuedAgentTextCollapse(item.text) : undefined
  const collapseBodyId = useId()
  const canClampSettled = showPill && hasBodyText && item.queuedMode === undefined && shouldClampSettledHumanText(displayBodyText)
  const [clampExpanded, setClampExpanded] = useState(false)
  const clampBodyId = useId()
  useEffect(() => { if (isHighlighted || isEditing) setClampExpanded(true) }, [isHighlighted, isEditing])
  const isClamped = canClampSettled && !clampExpanded && !isHighlighted && !isEditing

  const loadFullMessage = async () => {
    if (item.entryId === undefined) return
    setLoadingFullMessage(true)
    try {
      const entry = await conversationsApi.getEntry(conversation.id, item.entryId)
      const data = entry.id === item.entryId && entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
      if (data === undefined) throw new Error(`Invalid input entry #${item.entryId}`)
      setFullMessage({ entryId: item.entryId, data })
      setClampExpanded(true)
    } catch (error) {
      pushNotice({ type: 'notification', level: 'error', title: t('conv.human.loadFullMessageFailed'), body: errorText(error) })
    } finally {
      setLoadingFullMessage(false)
    }
  }

  const isQueued = item.queuedMode !== undefined
  const canEdit = (item.origin === 'human' || isQueued) && !queuedPreviewPending
  const queuedSubmissionId = item.queuedSubmissionId
  const canDiscardQueued = isQueued && queuedSubmissionId !== undefined && onDiscardQueued !== undefined

  const editRequest = async () => {
    if (!canEdit) return
    const extra = { ...(hasAttachments ? { attachments: item.attachments } : {}), ...(references.length > 0 ? { references } : {}) }
    if (!isQueued) {
      const numericId = item.entryId
      if (numericId === undefined) {
        pushNotice({ type: 'notification', level: 'error', title: t('conv.human.cannotEditTitle'), body: t('conv.human.cannotEditBody', { entryId: item.entryId ?? '' }), target: { kind: 'conversation', conversationId: conversation.id } })
        return
      }
      onRequestEdit({ text: item.text, entryId: numericId, ...(item.truncated ? { truncated: true } : {}), ...extra })
      return
    }
    if (queuedSubmissionId === undefined) return
    setWithdrawing(true)
    try { await onWithdrawQueuedEdit(queuedSubmissionId, { text: item.text, ...extra }) } finally { setWithdrawing(false) }
  }

  const markdownBody = hasBodyText ? <MarkdownView text={displayBodyText} conversationId={conversation.id} breaks /> : null
  const bodyContent = !markdownBody ? null
    : queuedCollapse?.collapsed && !longOpen ? <span id={collapseBodyId} className="msg-human-collapsed-text">{queuedCollapse.preview}</span>
    : queuedCollapse ? <div id={collapseBodyId}>{markdownBody}</div>
    : canClampSettled ? <div id={clampBodyId} className={`msg-human-body-wrap${isClamped ? ' msg-human-body-clamped' : ''}`} onFocusCapture={() => { if (isClamped) setClampExpanded(true) }}>{markdownBody}</div>
    : markdownBody

  // Queued inputs are transient and keep discard / withdraw inline; every other input folds its actions into one
  // `...` menu so history stays quiet. Long-press and right-click open the same menu (context-menu alias).
  const contextMenu = useContextMenuTrigger({ disabled: isQueued, returnFocusSelector: '.msg-more-trigger', shouldIgnoreTarget: ignoreNonMessageMenuSurfaceTarget })
  const touchMenu = useTouchContextMenu({ enabled: !isQueued, isMenuOpen: contextMenu.open, onContextMenu: contextMenu.triggerProps.onContextMenu })

  const forkFromHere = async () => {
    if (item.entryId === undefined || forkingRef.current) return
    forkingRef.current = true
    setForking(true)
    try { await onForkFromHere(item.entryId) } finally { forkingRef.current = false; setForking(false) }
  }
  const sentAtFull = item.createdAt !== undefined ? formatFullTimestamp(item.createdAt) : ''
  const menuItems = isQueued ? null : (
    <>
      {sentAtFull !== '' ? <DropdownMenuLabel className="msg-more-menu-label">{t('conv.human.sentAt', { time: sentAtFull })}</DropdownMenuLabel> : null}
      {hasText ? <DropdownMenuItem icon="copy" onSelect={() => copyWithNotice(item.text)}>{t('conv.message.copyMessage')}</DropdownMenuItem> : null}
      {canEdit ? (
        <DropdownMenuItem icon="edit" disabled={withdrawing || discarding} onSelect={() => void editRequest()}>{t('conv.human.editAndResend')}</DropdownMenuItem>
      ) : null}
      <DropdownMenuItem icon="git-fork" disabled={forking} onSelect={() => void forkFromHere()}>{t('conv.human.forkFromMessage')}</DropdownMenuItem>
    </>
  )

  return (
    <div
      className={`msg-human-row${item.origin !== 'human' ? ' msg-human-row-external' : ''}${isEditing ? ' msg-human-row-editing' : ''}`}
      {...contextMenu.triggerProps}
      onContextMenu={touchMenu.onContextMenu}
      {...touchMenu.pointerProps}
    >
      {isEditing ? <span className="msg-origin-tag msg-editing-tag" role="status"><HelmxIcon name="edit" size={11} />{t('conv.human.editingBadge')}</span> : null}
      {channelDisplay && channelIcon && channelLabel && channelMeta ? (
        <span className="msg-origin-tag msg-channel-tag" data-msg-menu-surface="true" title={t('conv.origin.channelTitle', { label: channelLabel, pluginId: channelMeta.pluginId })}>
          <HelmxIcon name={channelIcon} size={11} />
          {t('conv.origin.channel', { channel: channelDisplay })}
        </span>
      ) : null}
      {item.queuedMode !== undefined && queuedSubmissionId !== undefined ? (
        <TimelineQueuedHead mode={item.queuedMode} submissionId={queuedSubmissionId} conversation={conversation} onPromoteQueued={onPromoteQueued} />
      ) : item.origin !== 'human' ? (
        <span className="msg-origin-tag" data-msg-menu-surface="true">
          <HelmxIcon name={item.origin === 'trigger' ? 'webhook' : 'bot'} size={11} />
          {item.origin === 'agent' ? t('conv.origin.agentReport') : item.origin === 'trigger' ? t('conv.origin.trigger') : item.origin}
        </span>
      ) : null}
      {showPill ? (
        <div className={`msg-human-pill selectable${isQueued ? ' msg-human-pill-queued' : ''}${queuedCollapse?.collapsed ? ' msg-human-pill-collapsible' : ''}${isEditing ? ' msg-human-pill-editing' : ''}`}>
          {leadingSkillIds.length > 0 || references.length > 0 ? (
            <div className="msg-human-leading-chips">
              {leadingSkillIds.map((id) => <SkillInvocationChip key={id} skillId={id} conversationId={conversation.id} />)}
              {references.map((ref, idx) => {
                const tooltip = contextReferenceTooltip(ref)
                const iconName = ref.icon ?? 'file-text'
                const key = `${contextReferenceKey(ref)}:${idx}`
                const action = resolveContextReferenceAction(ref, pluginCatalogReady ? plugins : undefined, groupedUi)
                if ((action.kind === 'target' || action.kind === 'workbench') && action.availability !== 'available') {
                  const pending = action.availability === 'pending'
                  return (
                    <span key={key} className="msg-human-file-chip msg-human-file-chip-static msg-human-file-chip-unavailable" role="link" aria-disabled="true" aria-busy={pending || undefined} title={t(pending ? 'conv.attachment.targetChecking' : 'conv.attachment.targetUnavailable', { target: action.target })}>
                      <HelmxIcon name={iconName} size={11} /><span className="msg-human-file-chip-label">{ref.label}</span>
                    </span>
                  )
                }
                if (action.kind === 'static') {
                  return <span key={key} className="msg-human-file-chip msg-human-file-chip-static" title={tooltip}><HelmxIcon name={iconName} size={11} /><span className="msg-human-file-chip-label">{ref.label}</span></span>
                }
                return (
                  <button
                    key={key}
                    type="button"
                    className="msg-human-file-chip"
                    title={tooltip}
                    onClick={(ev) => {
                      const pinned = ev.metaKey || ev.ctrlKey
                      if (action.kind === 'workspace') void openFile({ conversationId: conversation.id, path: action.file.path, ...(action.file.startLine !== undefined ? { startLine: action.file.startLine } : {}), ...(action.file.endLine !== undefined ? { endLine: action.file.endLine } : {}), ...(pinned ? { mode: 'pinned' as const } : {}) })
                      else if (action.kind === 'artifact') openArtifactPreview({ artifactId: action.artifactId, conversationId: conversation.id, ...(pinned ? { mode: 'pinned' as const } : {}) })
                      else if (action.kind === 'workbench') openRightWorkbench({ tab: action.target, conversationId: conversation.id })
                      else openTarget(action.target, pinned ? { tabMode: 'pinned', history: 'push' } : { split: true })
                    }}
                  >
                    <HelmxIcon name={iconName} size={11} /><span className="msg-human-file-chip-label">{ref.label}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
          {bodyContent}
          {item.truncated ? (
            <Button size="xs" variant="inline" pending={loadingFullMessage} onClick={() => void loadFullMessage()}>
              {t('conv.human.expandLongMessage')}
            </Button>
          ) : queuedCollapse?.collapsed ? (
            <button type="button" className="msg-human-collapse-btn" aria-expanded={longOpen} aria-controls={collapseBodyId} onClick={() => setLongOpen((c) => !c)}>
              <HelmxIcon name={longOpen ? 'chevron-up' : 'chevron-down'} size={11} />
              <span>{longOpen ? t('common.collapse') : t('conv.human.expandFullText', { count: item.text.length })}</span>
            </button>
          ) : canClampSettled ? (
            <button type="button" className="msg-human-clamp-btn" aria-expanded={!isClamped} aria-controls={clampBodyId} onClick={() => setClampExpanded((c) => !c)}>
              <HelmxIcon name={isClamped ? 'chevron-down' : 'chevron-up'} size={11} />
              <span>{isClamped ? t('conv.human.expandLongMessage') : t('common.collapse')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {hasAttachments ? <AttachmentChips attachments={item.attachments!} conversationId={conversation.id} /> : null}
      <div className="msg-human-footer" data-msg-menu-surface="true">
        {isQueued ? (
          <span className="msg-hover-bar">
            {queuedPreviewPending ? (
              <span className="msg-origin-tag" role="status" title={queuedFull.error ?? t('conv.human.loadingFullMessage')}>
                <HelmxIcon name={queuedFull.error ? 'x' : 'loader'} size={11} className={queuedFull.error ? undefined : 'spin-slow'} />
                {queuedFull.error ? t('conv.human.loadFullMessageFailed') : t('conv.queued.previewOnly')}
              </span>
            ) : null}
            {hasText && !queuedPreviewPending ? <CopyButton text={item.text} className="btn btn-ghost btn-icon-xs" /> : null}
            <IconButton icon={<HelmxIcon name="edit" size={12} />} variant="ghost" size="xs" pending={withdrawing} disabled={discarding || queuedPreviewPending} label={t('conv.human.withdrawQueueAndEdit')} onClick={() => void editRequest()} />
            {canDiscardQueued ? <IconButton icon={<HelmxIcon name="x" size={12} />} variant="ghost" size="xs" pending={discarding} disabled={withdrawing} label={t('conv.human.discardQueued')} onClick={() => { setDiscarding(true); void onDiscardQueued(queuedSubmissionId).finally(() => setDiscarding(false)) }} /> : null}
          </span>
        ) : (
          <span className="msg-hover-bar">
            <TimelineMessageActions label={t('conv.message.moreActions')} items={menuItems} contextMenu={contextMenu.menuProps} />
          </span>
        )}
        {item.createdAt !== undefined && humanTime ? <span className="msg-time-meta" title={t('conv.human.sentAt', { time: formatFullTimestamp(item.createdAt) })}>{humanTime}</span> : null}
      </div>
    </div>
  )
})
