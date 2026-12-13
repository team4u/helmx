import React, { Fragment, useEffect, useState } from 'react'
import { Badge, Button, EmptyState, HelmxIcon, IconButton, LoadingState } from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import { isAbortError } from '../lib/request-manager.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { canSplitOmniboxItem } from './item-helpers.js'
import { resolveSnippetHighlightSegments } from './matcher.js'
import {
  extractOmniboxPreviewTurns,
  formatPreviewByteSize,
  isLikelyTextBlob,
  slicePreviewFileText,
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
}

type FilePreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean; shownLines: number; resolvedPath?: string }
  | { status: 'binary'; size: number }
  | { status: 'error'; message: string }

type ConvPreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; turns: OmniboxPreviewTurn[] }

function resolvePreviewConvId(item: OmniboxItem): number | undefined {
  if (item.conv !== undefined) return item.conv.id
  if (item.intent.type === 'navigate' && item.intent.target.kind === 'conversation') {
    return item.intent.target.conversationId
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
}: OmniboxItemPreviewProps): React.JSX.Element {
  const [fileState, setFileState] = useState<FilePreviewState>({ status: 'idle' })
  const [convState, setConvState] = useState<ConvPreviewState>({ status: 'idle' })

  const fileIntent = item.intent.type === 'workspace-file' ? item.intent : null
  const previewConvId = fileIntent === null ? resolvePreviewConvId(item) : undefined

  useEffect(() => {
    if (fileIntent === null) {
      setFileState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    setFileState({ status: 'loading' })
    conversationsApi
      .fetchWorkspaceFile(fileIntent.conversationId, fileIntent.path, {
        inline: true,
        scope: 'node',
        signal: controller.signal,
      })
      .then(async (res) => {
        if (controller.signal.aborted) return
        if (!isLikelyTextBlob(res.blob)) {
          setFileState({ status: 'binary', size: res.blob.size })
          return
        }
        const rawText = await res.blob.text()
        if (controller.signal.aborted) return
        if (rawText.includes('\u0000')) {
          setFileState({ status: 'binary', size: res.blob.size })
          return
        }
        const sliced = slicePreviewFileText(rawText)
        setFileState({
          status: 'ready',
          ...sliced,
          ...(res.resolvedPath !== undefined ? { resolvedPath: res.resolvedPath } : {}),
        })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return
        setFileState({
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
        })
      })
    return () => {
      controller.abort()
    }
  }, [fileIntent?.conversationId, fileIntent?.path])

  useEffect(() => {
    if (previewConvId === undefined) {
      setConvState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    setConvState({ status: 'loading' })
    conversationsApi
      .getDetail(previewConvId, { limit: 8, signal: controller.signal })
      .then((detail) => {
        if (controller.signal.aborted) return
        const entries = Array.isArray(detail?.entries) ? detail.entries : []
        setConvState({ status: 'ready', turns: extractOmniboxPreviewTurns(entries) })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return
        setConvState({ status: 'ready', turns: [] })
      })
    return () => {
      controller.abort()
    }
  }, [previewConvId])

  const canSplit = canSplitOmniboxItem(item)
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

  const snippetSegments =
    item.kind === 'message' && item.subtitle !== undefined && item.subtitle !== ''
      ? resolveSnippetHighlightSegments(item.subtitle, item.snippetHighlights, searchText)
      : []

  return (
    <aside
      className="omnibox-item-preview"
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
            className="omnibox-preview-back-mobile"
            onClick={onClose}
          >
            {t('modals.omnibox.previewBack')}
          </Button>
          <IconButton
            icon="x"
            size="xs"
            variant="ghost"
            className="omnibox-preview-close-desktop"
            label={t('modals.omnibox.previewClose')}
            title={t('modals.omnibox.previewClose')}
            onClick={onClose}
          />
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
            {fileState.status === 'loading' && (
              <LoadingState label={t('modals.omnibox.previewLoading')} iconSize={13} />
            )}
            {fileState.status === 'error' && (
              <EmptyState
                compact
                title={t('modals.omnibox.previewLoadFailed', { error: fileState.message })}
              />
            )}
            {fileState.status === 'binary' && (
              <EmptyState
                compact
                title={t('modals.omnibox.previewBinaryOrLarge', {
                  size: formatPreviewByteSize(fileState.size),
                })}
              />
            )}
            {fileState.status === 'ready' && (
              <>
                <pre className="omnibox-preview-code mono">{fileState.text}</pre>
                {fileState.truncated && (
                  <div className="omnibox-preview-note">
                    {t('modals.omnibox.previewTruncated', { lines: fileState.shownLines })}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId !== undefined && (
          <div className="omnibox-preview-conv-wrap">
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

            {convState.status === 'loading' && (
              <LoadingState label={t('modals.omnibox.previewLoading')} iconSize={13} />
            )}
            {convState.status === 'ready' && convState.turns.length > 0 && (
              <div className="omnibox-preview-turns">
                {convState.turns.map((turn) => (
                  <div key={turn.id} className={`omnibox-preview-turn is-${turn.role}`}>
                    <span className="omnibox-preview-turn-role" aria-hidden="true">
                      <HelmxIcon name={turn.role === 'user' ? 'user' : 'bot'} size={12} />
                    </span>
                    <span className="omnibox-preview-turn-text">{turn.text}</span>
                  </div>
                ))}
              </div>
            )}
            {convState.status === 'ready' && convState.turns.length === 0 && snippetSegments.length === 0 && (
              <div className="omnibox-preview-note">{t('modals.omnibox.previewNoMessages')}</div>
            )}
          </div>
        )}

        {fileIntent === null && previewConvId === undefined && (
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
