import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import React, { Fragment, useCallback } from 'react'
import { Badge, Button, EmptyState, HelmxIcon, IconButton, LoadingState, StatusLight, formatShortcutDisplay } from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { OmniboxRowProps } from './OmniboxRow.js'
import { conversationsApi } from '../lib/api.js'
import { formatMessageTime } from '../lib/format.js'
import { useResourceRead } from '../ui/use-resource-read.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { canSplitOmniboxItem, resolveOmniboxItemDismissAction } from './item-helpers.js'
import { resolveSnippetHighlightSegments } from './matcher.js'
import { extractOmniboxPreviewTurns, fetchWorkspaceFilePreviewHead, formatPreviewByteSize, type OmniboxPreviewTurn } from './preview-model.js'
import type { OmniboxItem } from './types.js'

export interface OmniboxItemPreviewProps extends Pick<OmniboxRowProps,
  'item' | 'searchText' | 't' | 'onExecute' | 'onStartRename' | 'onToggleArchive' | 'onCloseTab' | 'onCopyText' | 'onDismissIndicator'
> {
  onClose: () => void
  dismissPending?: boolean
  alwaysShowBack?: boolean
  className?: string
}

function resolvePreviewConvId(item: OmniboxItem): number | undefined {
  if (item.activity?.previewConversationId !== undefined) return item.activity.previewConversationId
  if (item.activity?.targetConversationId !== undefined) return item.activity.targetConversationId
  if (item.conv !== undefined) return item.conv.id
  if (item.intent.type === 'navigate' && item.intent.target.kind === 'conversation') return item.intent.target.conversationId
  if (item.intent.type === 'activate-tab' && item.intent.splitTarget?.kind === 'conversation') return item.intent.splitTarget.conversationId
  return undefined
}

const previewSources = {
  assistant: { icon: 'bot', label: 'conv.origin.assistant' },
  human: { icon: 'user', label: 'conv.origin.human' },
  agent: { icon: 'bot', label: 'conv.origin.agentMessage' },
  trigger: { icon: 'webhook', label: 'conv.origin.trigger' },
  input: { icon: 'message-circle', label: 'conv.origin.input' },
} as const satisfies Record<OmniboxPreviewTurn['role'], { icon: string; label: string }>

function PreviewTurn({ turn, latest, t }: { turn: OmniboxPreviewTurn; latest: boolean; t: OmniboxItemPreviewProps['t'] }) {
  const source = previewSources[turn.role]
  const channel = turn.channel
  const channelLabel = channel?.senderName && channel.senderName !== channel.pluginId
    ? `${channel.pluginId} · ${channel.senderName}` : channel?.pluginId
  const label = channelLabel ? t('conv.origin.channel', { channel: channelLabel }) : turn.sourceLabel ?? t(source.label)
  return <div className={`omnibox-preview-turn${latest ? ' is-latest' : ''}`}>
    <span className="omnibox-preview-turn-role" role="img" aria-label={label} title={label}>
      <HelmxIcon name={turn.channel ? 'message-circle' : source.icon} size={12} />
    </span>
    <span className="omnibox-preview-turn-text">{turn.text}</span>
  </div>
}

export function OmniboxItemPreview({
  item, searchText, t, onClose, onExecute, onStartRename, onToggleArchive, onCloseTab,
  onCopyText, onDismissIndicator, dismissPending = false, alwaysShowBack = false, className,
}: OmniboxItemPreviewProps): React.JSX.Element {
  const fileIntent = item.intent.type === 'workspace-file' ? item.intent : null
  const previewConvId = fileIntent ? undefined : resolvePreviewConvId(item)
  const revision = previewConvId === undefined ? ''
    : `${previewConvId}:${item.conv?.lastEntryId ?? ''}:${item.conv?.completionSeq ?? ''}:${item.conv?.stateChangeSeq ?? ''}`

  const load = useCallback(async (signal: AbortSignal) => {
    if (fileIntent) return fetchWorkspaceFilePreviewHead(fileIntent.conversationId, fileIntent.path, signal, undefined, fileIntent.binding)
    const detail = await conversationsApi.getDetail(previewConvId!, { view: 'dialogue', turns: 4, signal })
    return {
      status: 'conversation' as const,
      turns: signal.aborted ? [] : extractOmniboxPreviewTurns(Array.isArray(detail?.entries) ? detail.entries : []),
    }
  }, [fileIntent?.conversationId, fileIntent?.path, fileIntent?.binding, previewConvId, revision])
  // Keep the previous turns visible while refreshing the same conversation.
  const key = fileIntent ? JSON.stringify([item.id, fileIntent.conversationId, fileIntent.path, fileIntent.binding])
    : previewConvId === undefined ? null : JSON.stringify([item.id, previewConvId])
  const { data: result, loading, error } = useResourceRead(key, load, { ignoreAbort: true, initialLoading: false })
  const pending = loading && !result ? <LoadingState label={t('common.loadingPreview')} iconSize={13} />
    : error !== null ? <EmptyState compact title={t('modals.omnibox.previewLoadFailed', { error })} /> : null
  const canSplit = canSplitOmniboxItem(item)
  const canRename = item.conv !== undefined && onStartRename !== undefined
  const canArchive = item.conv !== undefined && isConversationArchivable(item.conv) && onToggleArchive !== undefined
  const archived = item.conv !== undefined && isConversationArchived(item.conv)
  const canCloseTab = item.workspaceTabClosable === true && item.workspaceTabKey !== undefined && onCloseTab !== undefined
  const primaryLabel = t(item.intent.type === 'reopen-closed-tab' ? 'modals.omnibox.previewRestore' : item.intent.type === 'run' || item.intent.type === 'plugin-action' ? 'modals.omnibox.previewRun' : 'modals.omnibox.previewOpen')
  const activityMeta = item.activity
  const focusedConvId = activityMeta?.previewConversationId ?? activityMeta?.targetConversationId
  const focusedChildConvId = activityMeta?.rootConversationId !== undefined && focusedConvId !== undefined && activityMeta.rootConversationId !== focusedConvId ? focusedConvId : undefined
  const dismissAction = resolveOmniboxItemDismissAction(item)
  const activityUpdated = activityMeta?.updatedAt !== undefined ? formatMessageTime(activityMeta.updatedAt) : ''
  const snippetSegments = item.kind === 'message' && item.subtitle ? resolveSnippetHighlightSegments(item.subtitle, item.snippetHighlights, searchText) : []

  return (
    <aside
      className={`omnibox-item-preview${alwaysShowBack ? ' is-inline-preview' : ''}${className ? ` ${className}` : ''}`}
      aria-label={t('modals.omnibox.previewToggle')} data-testid="omnibox-item-preview"
    >
      <div className="omnibox-item-preview-header">
        <div className="omnibox-item-preview-title-wrap">
          {item.icon !== undefined && <HelmxIcon name={item.icon} size={14} />}
          <span className="omnibox-item-preview-title" title={item.title}>{item.title}</span>
          {item.metaText !== undefined && <span className="mono tabular-nums omnibox-item-preview-meta">{item.metaText}</span>}
          {item.statusBadge !== undefined && <Badge tone={item.statusBadge.tone ?? 'neutral'}>{item.statusBadge.label}</Badge>}
        </div>
        <div className="omnibox-item-preview-close-wrap">
          <Button type="button" variant="ghost" size="xs" className={alwaysShowBack ? 'omnibox-preview-back-inline' : 'omnibox-preview-back-mobile'} onClick={onClose}>
            {t('modals.omnibox.previewBack')}
          </Button>
          {!alwaysShowBack && (
            <IconButton icon="x" size="xs" variant="ghost" className="omnibox-preview-close-desktop" label={t('modals.omnibox.previewClose')} title={t('modals.omnibox.previewClose')} onClick={onClose} />
          )}
        </div>
      </div>

      <div className="omnibox-item-preview-body" tabIndex={0} role="region" aria-label={item.title}>
        {item.breadcrumb && item.breadcrumb.length > 0 && <div className="omnibox-item-preview-crumb">{item.breadcrumb.join(' / ')}</div>}

        {fileIntent !== null && (
          <div className="omnibox-preview-file-wrap">
            <div className="omnibox-preview-path-row">
              <span className="mono omnibox-preview-path" title={fileIntent.path}>{fileIntent.path}</span>
              {onCopyText && <IconButton icon="copy" size="xs" variant="ghost" label={t('modals.omnibox.action.copyPath')} title={t('modals.omnibox.action.copyPath')} onClick={() => onCopyText(fileIntent.path)} />}
            </div>
            {pending}
            {result?.status === 'binary' && <EmptyState compact title={t('modals.omnibox.previewBinaryOrLarge', { size: formatPreviewByteSize(result.size) })} />}
            {result?.status === 'ready' && (
              <>
                <pre className="omnibox-preview-code mono">{result.text}</pre>
                {result.truncated && <div className="omnibox-preview-note">{t('modals.omnibox.previewTruncated', { lines: result.shownLines })}</div>}
              </>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId !== undefined && (
          <div className="omnibox-preview-conv-wrap">
            {activityMeta && (
              <div className="omnibox-preview-activity-banner" data-testid="omnibox-preview-activity-banner">
                <div className="omnibox-preview-activity-status-line">
                  <StatusLight tone={activityMeta.statusTone} size="sm" decorative />
                  <span className="omnibox-preview-activity-status-text">{activityMeta.statusLabel}</span>
                  {focusedChildConvId !== undefined && <Badge tone="neutral" className="mono tabular-nums">{t('modals.omnibox.previewActivityFocusChild', { id: focusedChildConvId })}</Badge>}
                  {activityUpdated && <span className="omnibox-preview-activity-time tabular-nums">{activityUpdated}</span>}
                </div>
                {activityMeta.statusTone === 'working' && item.conv?.status === 'working' && !item.conv.quiet ? (
                  <ConversationActivityLine conversationId={item.conv.id} status="working" className="omnibox-preview-activity-detail" />
                ) : activityMeta.detail ? <p className="omnibox-preview-activity-detail">{activityMeta.detail}</p> : null}
              </div>
            )}
            {item.conv && (
              <div className="omnibox-preview-kv">
                <span className="mono">@{item.conv.profileId}</span>
                {item.conv.cwd && <span className="mono omnibox-preview-path" title={item.conv.cwd}>{item.conv.cwd}</span>}
                {item.conv.nodeId && <Badge tone="neutral">{item.conv.nodeId}</Badge>}
                {archived && <Badge tone="neutral">{t('modals.omnibox.page.overviewArchived')}</Badge>}
              </div>
            )}
            {snippetSegments.length > 0 && (
              <div className="omnibox-preview-snippet">
                {snippetSegments.map((seg, i) => seg.highlighted ? <mark key={i} className="palette-highlight">{seg.text}</mark> : <Fragment key={i}>{seg.text}</Fragment>)}
              </div>
            )}
            {pending}
            {result?.status === 'conversation' && result.turns.length > 0 && (
              <div className="omnibox-preview-turns">
                {result.turns.map((turn, idx) => <PreviewTurn key={turn.id} turn={turn} latest={idx === result.turns.length - 1} t={t} />)}
              </div>
            )}
            {result?.status === 'conversation' && result.turns.length === 0 && snippetSegments.length === 0 && (
              <div className="omnibox-preview-note">{t('modals.omnibox.previewNoMessages')}</div>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId === undefined && activityMeta !== undefined && (
          <div className="omnibox-preview-activity-card" data-testid="omnibox-preview-activity-card">
            <dl className="omnibox-preview-activity-kv">
              <div className="omnibox-preview-activity-kv-row">
                <dt>{t('modals.omnibox.previewActivityStatus')}</dt>
                <dd className="omnibox-preview-activity-status-cell"><StatusLight tone={activityMeta.statusTone} size="sm" decorative /><span>{activityMeta.statusLabel}</span></dd>
              </div>
              <div className="omnibox-preview-activity-kv-row"><dt>{t('modals.omnibox.previewActivitySource')}</dt><dd>{activityMeta.sourceLabel}</dd></div>
              <div className="omnibox-preview-activity-kv-row"><dt>{t('modals.omnibox.previewActivityTab')}</dt><dd>{t(activityMeta.openTabKey !== null ? 'shell.activity.openCue' : 'modals.omnibox.previewActivityNotOpen')}</dd></div>
              {activityUpdated && <div className="omnibox-preview-activity-kv-row"><dt>{t('modals.omnibox.previewActivityUpdated')}</dt><dd className="tabular-nums">{activityUpdated}</dd></div>}
            </dl>
            {activityMeta.detail && <div className="omnibox-preview-activity-detail-box"><p className="omnibox-preview-activity-detail">{activityMeta.detail}</p></div>}
          </div>
        )}

        {fileIntent === null && previewConvId === undefined && activityMeta === undefined && (
          <div className="omnibox-preview-generic">
            {item.subtitle && <p className="omnibox-preview-subtitle">{item.subtitle}</p>}
            {item.providerModels && item.providerModels.length > 0 && (
              <div className="omnibox-preview-models">
                {item.providerModels.slice(0, 10).map((m) => <Badge key={m.id} tone="neutral">{m.name || m.id}</Badge>)}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="omnibox-item-preview-actions">
        <Button type="button" variant="primary" size="sm" onClick={() => onExecute(item)}>{primaryLabel}</Button>
        {canSplit && <Button type="button" variant="secondary" size="sm" onClick={() => onExecute(item, { forceSplit: true })}>{t('common.openInWorkbench')}</Button>}
        {dismissAction && onDismissIndicator && (
          <Button type="button" variant="secondary" size="sm" pending={dismissPending} data-testid="omnibox-preview-dismiss-btn" title={`${t(dismissAction.labelKey)} (${formatShortcutDisplay('Alt+M')})`} onClick={() => onDismissIndicator(item)}>
            {t(dismissAction.labelKey)}
          </Button>
        )}
        {item.secondaryAction && <Button type="button" variant="secondary" size="sm" onClick={() => onExecute(item, { secondary: true })}>{item.secondaryAction.label}</Button>}
        {canRename && <Button type="button" variant="ghost" size="sm" onClick={() => onStartRename(item)}>{t('common.rename')}</Button>}
        {canArchive && <Button type="button" variant="ghost" size="sm" onClick={() => onToggleArchive(item)}>{t(archived ? 'common.restore' : 'common.archive')}</Button>}
        {canCloseTab && <Button type="button" variant="ghost" size="sm" onClick={() => onCloseTab(item.workspaceTabKey!)}>{t('common.close')}</Button>}
      </div>
    </aside>
  )
}
