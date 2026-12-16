/** Title group of the conversation top bar: parent/fork links, rename input or metadata popover, env subtitle. */
import { useState } from 'react'
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import { Button, HelmxIcon, Input, Popover, PopoverContent, PopoverTrigger } from '@helmx/ui'
import { useSharedNowMs } from '@helmx/plugin-client'
import type { ReactNode } from 'react'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatStopwatchMs, resolveConversationTiming } from '../../lib/format.js'
import { isImeComposing } from '../../lib/ime.js'
import { formatEnvSubtitle } from '../composer-model.js'
import { conversationDurationNeedsLiveClock } from '../conversation-duration-model.js'

function ConversationTitleTimingMeta({ conversation }: { conversation: ConversationSummary }) {
  const { t } = useWebLocale()
  const nowMs = useSharedNowMs(conversationDurationNeedsLiveClock(conversation))
  const timing = resolveConversationTiming(conversation, nowMs)
  const createdText = formatFullTimestamp(conversation.createdAt)
  return (
    <>
      {createdText !== '' ? <><span className="kv-key">{t('conv.pane.metaCreatedAt')}</span><span className="kv-val mono tabular-nums">{createdText}</span></> : null}
      {timing.totalRunMs !== undefined && timing.totalRunMs > 0 ? (
        <><span className="kv-key">{t('conv.pane.metaTotalRun')}</span><span className="kv-val mono tabular-nums">{timing.currentRunMs !== undefined ? formatStopwatchMs(timing.totalRunMs) : formatDurationMs(timing.totalRunMs)}</span></>
      ) : null}
      {timing.currentRunMs !== undefined ? <><span className="kv-key">{t('conv.pane.metaCurrentRun')}</span><span className="kv-val mono tabular-nums">{formatStopwatchMs(timing.currentRunMs)}</span></> : null}
      {timing.waitingMs !== undefined ? <><span className="kv-key">{t('conv.pane.metaWaitingApproval')}</span><span className="kv-val mono tabular-nums pane-title-meta-warn">{formatStopwatchMs(timing.waitingMs)}</span></> : null}
      {conversation.completionSeq > 0 ? <><span className="kv-key">{t('conv.pane.metaSettledTurns')}</span><span className="kv-val mono tabular-nums">{conversation.completionSeq}</span></> : null}
    </>
  )
}

export interface ConversationTitleGroupProps {
  leading?: ReactNode
  conversation: ConversationSummary; currentNodeId: string; renaming: boolean; titleDraft: string
  onTitleDraftChange: (next: string) => void; onRenameCommit: () => void; onRenameCancel: () => void
  parentConversationId?: number; hideParentLink?: boolean; parentTitle: string; onOpenParent: () => void
  forkedFrom?: ConversationForkSource; hideForkLink?: boolean; forkSourceTitle?: string; onOpenForkSource?: () => void
}

export function ConversationTitleGroup({
  leading, conversation, currentNodeId, renaming, titleDraft, onTitleDraftChange, onRenameCommit, onRenameCancel,
  parentConversationId, hideParentLink = false, parentTitle, onOpenParent, forkedFrom, hideForkLink = false, forkSourceTitle, onOpenForkSource,
}: ConversationTitleGroupProps) {
  const { t } = useWebLocale()
  const [metaOpen, setMetaOpen] = useState(false)
  const titleText = conversation.title === '' ? t('conv.pane.titleFallback', { id: conversation.id }) : conversation.title
  const envSubtitle = formatEnvSubtitle({ profileId: conversation.profileId, nodeId: currentNodeId, cwd: conversation.cwd }, t)
  const envSubtitleCompact = formatEnvSubtitle({ profileId: conversation.profileId, nodeId: currentNodeId, cwd: conversation.cwd, compact: true }, t)
  const resolvedForkedFrom = forkedFrom ?? conversation.forkedFrom
  const forkSourceExists = forkSourceTitle !== undefined
  const parentFallback = parentConversationId !== undefined ? t('conv.pane.titleFallback', { id: parentConversationId }) : ''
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
            align="start" sideOffset={6} portalled className="pane-title-popover"
            onCloseAutoFocus={(event) => {
              const active = document.activeElement
              if (active !== null && active !== document.body && active !== document.documentElement) event.preventDefault()
            }}
          >
            <div className="pane-title-popover-heading">{titleText}</div>
            <div className="kv-grid pane-title-popover-meta">
              <span className="kv-key">{t('conv.pane.metaConversationId')}</span><span className="kv-val mono">#{conversation.id}</span>
              {parentMetaText !== null ? (
                <>
                  <span className="kv-key">{t('conv.pane.metaParentConversation')}</span>
                  <span className="kv-val">
                    <Button variant="inline" size="xs" className="pane-title-meta-link" title={t('conv.pane.openParent', { title: parentTitle })} aria-label={t('conv.pane.openParent', { title: parentTitle })} onClick={() => { setMetaOpen(false); onOpenParent() }}>{parentMetaText}</Button>
                  </span>
                </>
              ) : null}
              {forkMetaText !== null ? (
                <>
                  <span className="kv-key">{t('conv.pane.metaForkedFrom')}</span>
                  <span className="kv-val mono">
                    {forkSourceExists && onOpenForkSource !== undefined ? (
                      <Button variant="inline" size="xs" className="pane-title-meta-link mono" title={t('conv.pane.openForkSource', { title: forkSourceTitle })} aria-label={t('conv.pane.openForkSource', { title: forkSourceTitle })} onClick={() => { setMetaOpen(false); onOpenForkSource() }}>{forkMetaText}</Button>
                    ) : forkMetaText}
                  </span>
                </>
              ) : null}
              <span className="kv-key">{t('conv.pane.metaAgents')}</span><span className="kv-val">{conversation.profileId}</span>
              <span className="kv-key">{t('conv.pane.metaNode')}</span><span className="kv-val mono">{currentNodeId}</span>
              <span className="kv-key">{t('conv.pane.metaCwd')}</span><span className="kv-val mono">{conversation.cwd || t('conv.pane.cwdNotSet')}</span>
              {conversation.ownedBy !== undefined ? <><span className="kv-key">{t('conv.pane.metaOwnership')}</span><span className="kv-val mono">{conversation.ownedBy}</span></> : null}
              {conversation.model !== '' ? <><span className="kv-key">{t('conv.pane.metaModel')}</span><span className="kv-val mono">{conversation.model}</span></> : null}
              <ConversationTitleTimingMeta conversation={conversation} />
            </div>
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
