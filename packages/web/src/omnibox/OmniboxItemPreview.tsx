import React, { Fragment, useEffect, useState } from 'react'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  LoadingState,
  StatusLight,
  formatShortcutDisplay,
} from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import { formatMessageTime } from '../lib/format.js'
import { isAbortError } from '../lib/request-manager.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { canSplitOmniboxItem, resolveOmniboxItemDismissAction } from './item-helpers.js'
import { resolveSnippetHighlightSegments } from './matcher.js'
import {
  extractOmniboxPreviewTurns,
  fetchWorkspaceFilePreviewHead,
  formatPreviewByteSize,
  type OmniboxPreviewTurn,
} from './preview-model.js'
import type { OmniboxItem } from './types.js'

export interface OmniboxItemPreviewProps {
  item: OmniboxItem
  searchText: string
  t: WebMessageTranslator
  onClose: () => void
  onExecute: (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) => void
  onStartRename?: (item: OmniboxItem) => void
  onToggleArchive?: (item: OmniboxItem) => void
  onCloseTab?: (tabKey: string) => void
  onCopyText?: (text: string) => void
  onDismissIndicator?: (item: OmniboxItem) => void
  dismissPending?: boolean
  /** Allow right-split button in preview footer (default `true`; set `false` on mobile inline preview). */
  allowSplit?: boolean
  /** Always render the Back button instead of the desktop close `×` icon (used inside mobile inline hosts). */
  alwaysShowBack?: boolean
  className?: string
}

type FilePreviewState =
  | { status: 'idle'; targetKey: string }
  | { status: 'loading'; targetKey: string }
  | { status: 'ready'; targetKey: string; text: string; truncated: boolean; shownLines: number; resolvedPath?: string }
  | { status: 'binary'; targetKey: string; size: number }
  | { status: 'error'; targetKey: string; message: string }

type ConvPreviewState =
  | { status: 'idle'; targetKey: string }
  | { status: 'loading'; targetKey: string }
  | { status: 'ready'; targetKey: string; turns: OmniboxPreviewTurn[] }
  | { status: 'error'; targetKey: string; message: string }

function resolvePreviewConvId(item: OmniboxItem): number | undefined {
  if (item.activity?.previewConversationId !== undefined) return item.activity.previewConversationId
  if (item.activity?.targetConversationId !== undefined) return item.activity.targetConversationId
  if (item.conv !== undefined) return item.conv.id
  if (item.intent.type === 'navigate' && item.intent.target.kind === 'conversation') {
    return item.intent.target.conversationId
  }
  if (item.intent.type === 'activate-tab' && item.intent.splitTarget?.kind === 'conversation') {
    return item.intent.splitTarget.conversationId
  }
  return undefined
}

export function OmniboxItemPreview({
  item,
  searchText,
  t,
  onClose,
  onExecute,
  onStartRename,
  onToggleArchive,
  onCloseTab,
  onCopyText,
  onDismissIndicator,
  dismissPending = false,
  allowSplit = true,
  alwaysShowBack = false,
  className,
}: OmniboxItemPreviewProps): React.JSX.Element {
  const [fileState, setFileState] = useState<FilePreviewState>({ status: 'idle', targetKey: item.id })
  const [convState, setConvState] = useState<ConvPreviewState>({ status: 'idle', targetKey: item.id })

  const fileIntent = item.intent.type === 'workspace-file' ? item.intent : null
  const previewConvId = fileIntent === null ? resolvePreviewConvId(item) : undefined
  // Exclude high-frequency `updatedAt` ticks so streaming turns do not spam `getDetail`.
  const previewConvRevision =
    previewConvId !== undefined
      ? `${previewConvId}:${item.conv?.lastEntryId ?? ''}:${item.conv?.completionSeq ?? ''}:${item.conv?.stateChangeSeq ?? ''}`
      : ''

  useEffect(() => {
    if (fileIntent === null) {
      setFileState({ status: 'idle', targetKey: item.id })
      return
    }
    const targetKey = item.id
    const controller = new AbortController()
    setFileState({ status: 'loading', targetKey })
    fetchWorkspaceFilePreviewHead(fileIntent.conversationId, fileIntent.path, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return
        setFileState({ ...res, targetKey })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return
        setFileState({
          status: 'error',
          targetKey,
          message: err instanceof Error ? err.message : String(err),
        })
      })
    return () => {
      controller.abort()
    }
  }, [item.id, fileIntent?.conversationId, fileIntent?.path])

  useEffect(() => {
    if (previewConvId === undefined) {
      setConvState({ status: 'idle', targetKey: item.id })
      return
    }
    const targetKey = item.id
    const controller = new AbortController()
    setConvState((prev) =>
      prev.targetKey === targetKey && prev.status === 'ready'
        ? prev
        : { status: 'loading', targetKey },
    )
    conversationsApi
      .getDetail(previewConvId, { limit: 8, signal: controller.signal })
      .then((detail) => {
        if (controller.signal.aborted) return
        const entries = Array.isArray(detail?.entries) ? detail.entries : []
        setConvState({ status: 'ready', targetKey, turns: extractOmniboxPreviewTurns(entries) })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return
        setConvState({
          status: 'error',
          targetKey,
          message: err instanceof Error ? err.message : String(err),
        })
      })
    return () => {
      controller.abort()
    }
  }, [item.id, previewConvId, previewConvRevision])

  const effectiveFileState: FilePreviewState =
    fileState.targetKey === item.id
      ? fileState
      : fileIntent !== null
        ? { status: 'loading', targetKey: item.id }
        : { status: 'idle', targetKey: item.id }
  const effectiveConvState: ConvPreviewState =
    convState.targetKey === item.id
      ? convState
      : previewConvId !== undefined
        ? { status: 'loading', targetKey: item.id }
        : { status: 'idle', targetKey: item.id }

  const canSplit = allowSplit && canSplitOmniboxItem(item)
  const canRename = item.conv !== undefined && onStartRename !== undefined
  const canArchive =
    item.conv !== undefined &&
    isConversationArchivable(item.conv) &&
    onToggleArchive !== undefined
  const archived = item.conv !== undefined && isConversationArchived(item.conv)
  const canCloseTab = item.workspaceTabClosable === true && item.workspaceTabKey !== undefined && onCloseTab !== undefined
  const primaryLabel =
    item.intent.type === 'reopen-closed-tab'
      ? t('modals.omnibox.previewRestore')
      : item.intent.type === 'run' || item.intent.type === 'plugin-action'
        ? t('modals.omnibox.previewRun')
        : t('modals.omnibox.previewOpen')

  const activityMeta = item.activity
  const focusedConvId = activityMeta?.previewConversationId ?? activityMeta?.targetConversationId
  const focusedChildConvId =
    activityMeta?.rootConversationId !== undefined &&
    focusedConvId !== undefined &&
    activityMeta.rootConversationId !== focusedConvId
      ? focusedConvId
      : undefined
  const dismissAction = resolveOmniboxItemDismissAction(item)
  const activityUpdatedText =
    activityMeta?.updatedAt !== undefined ? formatMessageTime(activityMeta.updatedAt) : ''

  const snippetSegments =
    item.kind === 'message' && item.subtitle !== undefined && item.subtitle !== ''
      ? resolveSnippetHighlightSegments(item.subtitle, item.snippetHighlights, searchText)
      : []

  return (
    <aside
      className={
        className
          ? `omnibox-item-preview${alwaysShowBack ? ' is-inline-preview' : ''} ${className}`
          : `omnibox-item-preview${alwaysShowBack ? ' is-inline-preview' : ''}`
      }
      aria-label={t('modals.omnibox.previewToggle')}
      data-testid="omnibox-item-preview"
    >
      <div className="omnibox-item-preview-header">
        <div className="omnibox-item-preview-title-wrap">
          {item.icon !== undefined && <HelmxIcon name={item.icon} size={14} />}
          <span className="omnibox-item-preview-title" title={item.title}>
            {item.title}
          </span>
          {item.metaText !== undefined && (
            <span className="mono tabular-nums omnibox-item-preview-meta">{item.metaText}</span>
          )}
          {item.statusBadge !== undefined && (
            <Badge tone={item.statusBadge.tone ?? 'neutral'}>{item.statusBadge.label}</Badge>
          )}
        </div>
        <div className="omnibox-item-preview-close-wrap">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={alwaysShowBack ? 'omnibox-preview-back-inline' : 'omnibox-preview-back-mobile'}
            onClick={onClose}
          >
            {t('modals.omnibox.previewBack')}
          </Button>
          {!alwaysShowBack && (
            <IconButton
              icon="x"
              size="xs"
              variant="ghost"
              className="omnibox-preview-close-desktop"
              label={t('modals.omnibox.previewClose')}
              title={t('modals.omnibox.previewClose')}
              onClick={onClose}
            />
          )}
        </div>
      </div>

      <div className="omnibox-item-preview-body" tabIndex={0} role="region" aria-label={item.title}>
        {item.breadcrumb !== undefined && item.breadcrumb.length > 0 && (
          <div className="omnibox-item-preview-crumb">{item.breadcrumb.join(' / ')}</div>
        )}

        {fileIntent !== null && (
          <div className="omnibox-preview-file-wrap">
            <div className="omnibox-preview-path-row">
              <span className="mono omnibox-preview-path" title={fileIntent.path}>
                {fileIntent.path}
              </span>
              {onCopyText !== undefined && (
                <IconButton
                  icon="copy"
                  size="xs"
                  variant="ghost"
                  label={t('modals.omnibox.action.copyPath')}
                  title={t('modals.omnibox.action.copyPath')}
                  onClick={() => onCopyText(fileIntent.path)}
                />
              )}
            </div>
            {effectiveFileState.status === 'loading' && (
              <LoadingState label={t('modals.omnibox.previewLoading')} iconSize={13} />
            )}
            {effectiveFileState.status === 'error' && (
              <EmptyState
                compact
                title={t('modals.omnibox.previewLoadFailed', { error: effectiveFileState.message })}
              />
            )}
            {effectiveFileState.status === 'binary' && (
              <EmptyState
                compact
                title={t('modals.omnibox.previewBinaryOrLarge', {
                  size: formatPreviewByteSize(effectiveFileState.size),
                })}
              />
            )}
            {effectiveFileState.status === 'ready' && (
              <>
                <pre className="omnibox-preview-code mono">{effectiveFileState.text}</pre>
                {effectiveFileState.truncated && (
                  <div className="omnibox-preview-note">
                    {t('modals.omnibox.previewTruncated', { lines: effectiveFileState.shownLines })}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId !== undefined && (
          <div className="omnibox-preview-conv-wrap">
            {activityMeta !== undefined && (
              <div className="omnibox-preview-activity-banner" data-testid="omnibox-preview-activity-banner">
                <div className="omnibox-preview-activity-status-line">
                  <StatusLight tone={activityMeta.statusTone} size="sm" decorative />
                  <span className="omnibox-preview-activity-status-text">{activityMeta.statusLabel}</span>
                  {focusedChildConvId !== undefined && (
                    <Badge tone="neutral" className="mono tabular-nums">
                      {t('modals.omnibox.previewActivityFocusChild', { id: focusedChildConvId })}
                    </Badge>
                  )}
                  {activityUpdatedText !== '' && (
                    <span className="omnibox-preview-activity-time tabular-nums">{activityUpdatedText}</span>
                  )}
                </div>
                {activityMeta.detail !== undefined && activityMeta.detail !== '' && (
                  <p className="omnibox-preview-activity-detail">{activityMeta.detail}</p>
                )}
              </div>
            )}

            {item.conv !== undefined && (
              <div className="omnibox-preview-kv">
                <span className="mono">@{item.conv.profileId}</span>
                {item.conv.cwd !== '' && (
                  <span className="mono omnibox-preview-path" title={item.conv.cwd}>
                    {item.conv.cwd}
                  </span>
                )}
                {item.conv.nodeId !== undefined && item.conv.nodeId !== '' && (
                  <Badge tone="neutral">{item.conv.nodeId}</Badge>
                )}
                {archived && <Badge tone="neutral">{t('modals.omnibox.page.overviewArchived')}</Badge>}
              </div>
            )}

            {snippetSegments.length > 0 && (
              <div className="omnibox-preview-snippet">
                {snippetSegments.map((seg, i) =>
                  seg.highlighted ? (
                    <mark key={i} className="palette-highlight">
                      {seg.text}
                    </mark>
                  ) : (
                    <Fragment key={i}>{seg.text}</Fragment>
                  ),
                )}
              </div>
            )}

            {effectiveConvState.status === 'loading' && (
              <LoadingState label={t('modals.omnibox.previewLoading')} iconSize={13} />
            )}
            {effectiveConvState.status === 'error' && (
              <EmptyState
                compact
                title={t('modals.omnibox.previewLoadFailed', { error: effectiveConvState.message })}
              />
            )}
            {effectiveConvState.status === 'ready' && effectiveConvState.turns.length > 0 && (
              <div className="omnibox-preview-turns">
                {effectiveConvState.turns.map((turn, idx) => (
                  <div
                    key={turn.id}
                    className={`omnibox-preview-turn is-${turn.role}${idx === effectiveConvState.turns.length - 1 ? ' is-latest' : ''}`}
                  >
                    <span className="omnibox-preview-turn-role" aria-hidden="true">
                      <HelmxIcon name={turn.role === 'user' ? 'user' : 'bot'} size={12} />
                    </span>
                    <span className="omnibox-preview-turn-text">{turn.text}</span>
                  </div>
                ))}
              </div>
            )}
            {effectiveConvState.status === 'ready' && effectiveConvState.turns.length === 0 && snippetSegments.length === 0 && (
              <div className="omnibox-preview-note">{t('modals.omnibox.previewNoMessages')}</div>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId === undefined && activityMeta !== undefined && (
          <div className="omnibox-preview-activity-card" data-testid="omnibox-preview-activity-card">
            <dl className="omnibox-preview-activity-kv">
              <div className="omnibox-preview-activity-kv-row">
                <dt>{t('modals.omnibox.previewActivityStatus')}</dt>
                <dd className="omnibox-preview-activity-status-cell">
                  <StatusLight tone={activityMeta.statusTone} size="sm" decorative />
                  <span>{activityMeta.statusLabel}</span>
                </dd>
              </div>
              <div className="omnibox-preview-activity-kv-row">
                <dt>{t('modals.omnibox.previewActivitySource')}</dt>
                <dd>{activityMeta.sourceLabel}</dd>
              </div>
              <div className="omnibox-preview-activity-kv-row">
                <dt>{t('modals.omnibox.previewActivityTab')}</dt>
                <dd>
                  {activityMeta.openTabKey !== null
                    ? t('shell.activity.openCue')
                    : t('modals.omnibox.previewActivityNotOpen')}
                </dd>
              </div>
              {activityUpdatedText !== '' && (
                <div className="omnibox-preview-activity-kv-row">
                  <dt>{t('modals.omnibox.previewActivityUpdated')}</dt>
                  <dd className="tabular-nums">{activityUpdatedText}</dd>
                </div>
              )}
            </dl>
            {activityMeta.detail !== undefined && activityMeta.detail !== '' && (
              <div className="omnibox-preview-activity-detail-box">
                <p className="omnibox-preview-activity-detail">{activityMeta.detail}</p>
              </div>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId === undefined && activityMeta === undefined && (
          <div className="omnibox-preview-generic">
            {item.subtitle !== undefined && item.subtitle !== '' && (
              <p className="omnibox-preview-subtitle">{item.subtitle}</p>
            )}
            {item.providerModels !== undefined && item.providerModels.length > 0 && (
              <div className="omnibox-preview-models">
                {item.providerModels.slice(0, 10).map((m) => (
                  <Badge key={m.id} tone="neutral">
                    {m.name || m.id}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="omnibox-item-preview-actions">
        <Button type="button" variant="primary" size="sm" onClick={() => onExecute(item)}>
          {primaryLabel}
        </Button>
        {canSplit && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onExecute(item, { forceSplit: true })}
          >
            {t('modals.omnibox.previewOpenSplit')}
          </Button>
        )}
        {dismissAction !== null && onDismissIndicator !== undefined && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            pending={dismissPending}
            data-testid="omnibox-preview-dismiss-btn"
            title={`${t(dismissAction.labelKey)} (${formatShortcutDisplay('Alt+M')})`}
            onClick={() => onDismissIndicator(item)}
          >
            {t(dismissAction.labelKey)}
          </Button>
        )}
        {item.secondaryAction !== undefined && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onExecute(item, { secondary: true })}
          >
            {item.secondaryAction.label}
          </Button>
        )}
        {canRename && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onStartRename(item)}>
            {t('modals.omnibox.action.rename')}
          </Button>
        )}
        {canArchive && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onToggleArchive(item)}>
            {archived ? t('modals.omnibox.action.restore') : t('modals.omnibox.action.archive')}
          </Button>
        )}
        {canCloseTab && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onCloseTab(item.workspaceTabKey!)}
          >
            {t('shell.tabs.close')}
          </Button>
        )}
      </div>
    </aside>
  )
}
