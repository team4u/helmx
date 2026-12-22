/** Title group of the conversation top bar: parent/fork links, rename input or metadata popover, env subtitle. */
import { useRef, useState, type ReactNode } from 'react'
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import { Button, CopyButton, HelmxIcon, Input, Popover, PopoverContent, PopoverTrigger } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatStopwatchMs, resolveConversationTiming } from '../../lib/format.js'
import { isImeComposing } from '../../lib/ime.js'
import { formatEnvSubtitle } from '../composer-model.js'
import { ConversationPreviewCard, ConversationPreviewRow } from '../ConversationPreviewCard.js'
import { conversationDurationNeedsLiveClock } from '../conversation-duration-model.js'

function ConversationTitleFacts({ conversation, profileLabel, nodeId }: { conversation: ConversationSummary; profileLabel: string; nodeId: string }) {
  const { t } = useWebLocale()
  const nowMs = useSharedNowMs(conversationDurationNeedsLiveClock(conversation))
  const timing = resolveConversationTiming(conversation, nowMs)
  const facts = [profileLabel, `@${nodeId}`]
  if (conversation.completionSeq > 0) facts.push(t('conv.preview.turns', { count: conversation.completionSeq }))
  if (timing.totalRunMs !== undefined && timing.totalRunMs > 0) {
    const duration = timing.currentRunMs !== undefined ? formatStopwatchMs(timing.totalRunMs) : formatDurationMs(timing.totalRunMs)
    facts.push(t('conv.pane.metaTotalRun', { duration }))
  }
  if (timing.currentRunMs !== undefined) facts.push(t('conv.pane.metaCurrentRun', { duration: formatStopwatchMs(timing.currentRunMs) }))
  return (
    <>
      {facts.join(' · ')}
      {timing.waitingMs !== undefined && <> · <span className="pane-title-meta-warn">{t('status.awaitingApproval')} {formatStopwatchMs(timing.waitingMs)}</span></>}
    </>
  )
}

export interface ConversationTitleGroupProps {
  leading?: ReactNode
  conversation: ConversationSummary; profileLabel: string; currentNodeId: string; renaming: boolean; titleDraft: string
  onTitleDraftChange: (next: string) => void; onRenameCommit: () => void; onRenameCancel: () => void
  parentConversationId?: number; hideParentLink?: boolean; parentTitle: string; onOpenParent: () => void
  forkedFrom?: ConversationForkSource; hideForkLink?: boolean; forkSourceTitle?: string; onOpenForkSource?: () => void
}

export function ConversationTitleGroup({
  leading, conversation, profileLabel, currentNodeId, renaming, titleDraft, onTitleDraftChange, onRenameCommit, onRenameCancel,
  parentConversationId, hideParentLink = false, parentTitle, onOpenParent, forkedFrom, hideForkLink = false, forkSourceTitle, onOpenForkSource,
}: ConversationTitleGroupProps) {
  const { t } = useWebLocale()
  const [metaOpen, setMetaOpen] = useState(false)
  const popoverRef = useRef<HTMLDivElement>(null)
  const titleText = conversation.title === '' ? t('conv.labelWithId', { id: conversation.id }) : conversation.title
  const env = { profileLabel, nodeId: currentNodeId, cwd: conversation.cwd }
  const envSubtitle = formatEnvSubtitle(env, t)
  const envSubtitleCompact = formatEnvSubtitle({ ...env, compact: true }, t)
  const createdText = formatFullTimestamp(conversation.createdAt)
  const copyDirectoryLabel = t('conv.pane.copyDirectory')
  const cwdLeafIndex = conversation.cwd.search(/[/\\][^/\\]+[/\\]*$/)
  const resolvedForkedFrom = forkedFrom ?? conversation.forkedFrom
  const forkSourceExists = forkSourceTitle !== undefined
  const parentFallback = parentConversationId !== undefined ? t('conv.labelWithId', { id: parentConversationId }) : ''
  const parentMetaText = parentConversationId === undefined ? null : parentTitle !== '' && parentTitle !== parentFallback ? `#${parentConversationId} · ${parentTitle}` : `#${parentConversationId}`
  const forkMetaText = resolvedForkedFrom === undefined ? null
    : resolvedForkedFrom.entryId !== undefined
      ? t(forkSourceExists ? 'conv.pane.metaForkedFromEntry' : 'conv.pane.metaForkedFromEntryDeleted', { id: resolvedForkedFrom.conversationId, entryId: resolvedForkedFrom.entryId })
      : forkSourceExists ? `#${resolvedForkedFrom.conversationId}` : t('conv.pane.metaForkedFromDeleted', { id: resolvedForkedFrom.conversationId })

  return (
    <div className="pane-title-group">
      {leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{leading}</span>}
      {parentConversationId !== undefined && !hideParentLink ? (
        <button type="button" className="pane-parent-link" title={t('conv.pane.openParent', { title: parentTitle })} aria-label={t('conv.pane.openParent', { title: parentTitle })} onClick={onOpenParent}>
          <HelmxIcon name="arrow-left" size={11} /><span>{parentTitle}</span>
        </button>
      ) : null}
      {parentConversationId === undefined && resolvedForkedFrom !== undefined && !hideForkLink ? (
        forkSourceTitle !== undefined ? (
          <button type="button" className="pane-fork-link" title={t('conv.pane.openForkSource', { title: forkSourceTitle })} aria-label={t('conv.pane.openForkSource', { title: forkSourceTitle })} onClick={onOpenForkSource}>
            <HelmxIcon name="git-fork" size={11} /><span>{t('conv.pane.forkedFromLabel', { title: forkSourceTitle })}</span>
          </button>
        ) : (
          <span className="pane-fork-deleted" title={t('conv.pane.forkedFromDeleted', { id: resolvedForkedFrom.conversationId })}>
            <HelmxIcon name="git-fork" size={11} /><span>{t('conv.pane.forkedFromDeleted', { id: resolvedForkedFrom.conversationId })}</span>
          </span>
        )
      ) : null}
      {renaming ? (
        <Input
          size="sm" className="pane-title-rename-input" aria-label={t('conv.pane.renameConversation')} value={titleDraft} autoFocus
          onChange={(e) => onTitleDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'Enter') { e.preventDefault(); onRenameCommit() }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onRenameCancel() }
          }}
          onBlur={onRenameCommit}
        />
      ) : (
        <Popover open={!renaming && metaOpen} onOpenChange={setMetaOpen}>
          <PopoverTrigger asChild>
            <button type="button" className="pane-title pane-title-btn" title={titleText}>{titleText}</button>
          </PopoverTrigger>
          <PopoverContent
            ref={popoverRef}
            align="start" sideOffset={6} collisionPadding={8} portalled className="pane-title-popover conversation-title-popover"
            aria-label={titleText}
            onOpenAutoFocus={(event) => { event.preventDefault(); popoverRef.current?.focus({ preventScroll: true }) }}
            onCloseAutoFocus={(event) => {
              const active = document.activeElement
              if (active !== null && active !== document.body && active !== document.documentElement) event.preventDefault()
            }}
          >
            <ConversationPreviewCard
              title={titleText}
              idText={`#${conversation.id}`}
              facts={<ConversationTitleFacts conversation={conversation} profileLabel={profileLabel} nodeId={currentNodeId} />}
            >
              {conversation.model !== '' && (
                <ConversationPreviewRow label={t('common.model')}>
                  <div className="mono truncate" title={conversation.model}>{conversation.model}</div>
                </ConversationPreviewRow>
              )}
              <ConversationPreviewRow
                label={t('conv.preview.directory')}
                action={conversation.cwd !== '' && <CopyButton text={conversation.cwd} ariaLabel={copyDirectoryLabel} title={copyDirectoryLabel} className="btn btn-ghost btn-icon-xs" />}
              >
                {conversation.cwd !== '' ? (
                  <div className="conversation-title-directory mono" title={conversation.cwd}>
                    {cwdLeafIndex > 0 ? (
                      <><span className="truncate">{conversation.cwd.slice(0, cwdLeafIndex)}</span><span className="conversation-title-directory-leaf truncate">{conversation.cwd.slice(cwdLeafIndex)}</span></>
                    ) : <span className="truncate">{conversation.cwd}</span>}
                  </div>
                ) : t('conv.pane.cwdNotSet')}
              </ConversationPreviewRow>
              {parentMetaText !== null && (
                <ConversationPreviewRow label={t('conv.pane.metaParentConversation')}>
                  <Button variant="inline" size="xs" className="pane-title-meta-link" title={t('conv.pane.openParent', { title: parentTitle })} aria-label={t('conv.pane.openParent', { title: parentTitle })} onClick={() => { setMetaOpen(false); onOpenParent() }}>
                    <span className="truncate">{parentMetaText}</span>
                  </Button>
                </ConversationPreviewRow>
              )}
              {forkMetaText !== null && (
                <ConversationPreviewRow label={t('conv.pane.metaForkedFrom')}>
                  {forkSourceExists && onOpenForkSource !== undefined ? (
                    <Button variant="inline" size="xs" className="pane-title-meta-link mono" title={t('conv.pane.openForkSource', { title: forkSourceTitle })} aria-label={t('conv.pane.openForkSource', { title: forkSourceTitle })} onClick={() => { setMetaOpen(false); onOpenForkSource() }}>
                      <span className="truncate">{forkMetaText}</span>
                    </Button>
                  ) : <span className="mono">{forkMetaText}</span>}
                </ConversationPreviewRow>
              )}
              {(createdText !== '' || conversation.ownedBy !== undefined) && (
                <div className="conversation-title-footer">
                  {createdText !== '' && <span>{t('conv.pane.metaCreatedAt')} <time className="mono tabular-nums" dateTime={new Date(conversation.createdAt).toISOString()}>{createdText}</time></span>}
                  {conversation.ownedBy !== undefined && <span>{t('conv.pane.metaOwnership')} {t(conversation.ownedBy === 'human' ? 'conv.pane.ownerHuman' : 'conv.pane.ownerHelmx')}</span>}
                </div>
              )}
            </ConversationPreviewCard>
          </PopoverContent>
        </Popover>
      )}
      <span className="pane-cwd-subtitle" title={envSubtitle.tooltip}>
        <span className="env-subtitle-full">{envSubtitle.text}</span>
        {envSubtitleCompact.text !== '' ? <span className="env-subtitle-compact">{envSubtitleCompact.text}</span> : null}
      </span>
    </div>
  )
}
