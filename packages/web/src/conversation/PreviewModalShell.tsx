import type { ReactNode, RefObject } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  HelmxIcon,
  LoadingState,
  ModalDialog,
  type ModalWindowMode,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import type { FilePreviewLoadState } from './use-file-preview.js'

export interface PreviewModalShellProps {
  title: string
  ariaLabel: string
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  inline?: boolean
  onClose: () => void
  onDownload: () => void
  onRetry?: () => void
  retrying?: boolean
  state: FilePreviewLoadState
  fallbackSize?: number
  loadingLabel: string
  errorLabel: string
  copyText?: string | null
  headerBadges?: ReactNode
  toolbarStart?: ReactNode
  toolbarActions?: ReactNode
  toolbarSlotProps?: PreviewToolbarSlotProps
  preferToolbar?: boolean
  modalBodyRef: RefObject<HTMLDivElement | null>
  children?: ReactNode
}

function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean'
}

/**
 * Shared modal/dockable shell for ArtifactPreviewModal and WorkspaceFilePreviewModal:
 * `<ModalDialog dockable>` (minimize to shelf, side-by-side desktop dock, fullscreen toggle),
 * dedicated secondary reader toolbar for document/text previews, copy/download/close controls,
 * and standard loading/error states with explicit retry support.
 */
export function PreviewModalShell({
  title,
  ariaLabel,
  windowId,
  onWindowModeChange,
  inline,
  onClose,
  onDownload,
  onRetry,
  retrying = false,
  state,
  fallbackSize,
  loadingLabel,
  errorLabel,
  copyText,
  headerBadges,
  toolbarStart,
  toolbarActions,
  toolbarSlotProps,
  preferToolbar = false,
  modalBodyRef,
  children,
}: PreviewModalShellProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()

  const hasCopy = copyText !== undefined && copyText !== null
  const hasToolbarStart = hasRenderable(toolbarStart)
  const showToolbar = preferToolbar || hasToolbarStart || hasCopy

  const sizeBadge =
    state.phase === 'loaded' ? (
      <Badge tone="neutral" mono className="tabular-nums">{formatBytes(state.blob.size)}</Badge>
    ) : fallbackSize !== undefined ? (
      <Badge tone="neutral" mono className="tabular-nums">{formatBytes(fallbackSize)}</Badge>
    ) : null

  const downloadButton = (
    <Button
      variant="secondary"
      size="sm"
      icon={<HelmxIcon name="download" size={12} />}
      className={showToolbar ? 'preview-toolbar-action-btn' : 'preview-header-download-btn'}
      onClick={onDownload}
      title={t('common.download')}
      aria-label={t('common.download')}
    >
      <span className={showToolbar ? 'preview-toolbar-btn-label' : 'pane-action-label'}>
        {t('common.download')}
      </span>
    </Button>
  )

  const previewSlotNode =
    toolbarSlotProps !== undefined ? (
      <PluginSlot
        ownerPluginId="builtin:preview"
        name={PREVIEW_TOOLBAR_SLOT}
        conversationId={toolbarSlotProps.source.conversationId}
        inline
        slotProps={{ ...toolbarSlotProps }}
      />
    ) : null

  const toolbarNode = showToolbar ? (
    <div className="preview-modal-toolbar-inner" role="toolbar" aria-label={t('conv.artifact.toolbarAria')}>
      <div className="preview-modal-toolbar-start">{toolbarStart}</div>
      <div className="preview-modal-toolbar-end">
        {headerBadges}
        {toolbarActions}
        {previewSlotNode}
        {hasCopy ? (
          <CopyButton
            text={copyText}
            label={t('conv.artifact.copy')}
            className="btn btn-secondary btn-sm preview-toolbar-action-btn"
          />
        ) : null}
        {downloadButton}
      </div>
    </div>
  ) : undefined

  // Escape dismissal in modal/fullscreen mode is delegated strictly to Radix Dialog's
  // DismissableLayer so nested popovers/menus (e.g. MarkdownOutlinePopover, Select)
  // close first without tearing down the preview; docked mode stays non-modal.
  return (
    <ModalDialog
      open
      dockable
      windowId={windowId}
      windowTitle={title}
      onWindowModeChange={onWindowModeChange}
      inline={inline}
      onClose={onClose}
      size={isMobile ? 'fullscreen' : 'lg'}
      flushBody
      icon="file-text"
      title={<span className="preview-modal-title" title={title}>{title}</span>}
      titleExtra={
        showToolbar ? (
          sizeBadge
        ) : (
          <>
            {sizeBadge}
            {headerBadges}
          </>
        )
      }
      headerActions={
        showToolbar ? undefined : (
          <>
            {toolbarActions}
            {previewSlotNode}
            {downloadButton}
          </>
        )
      }
      toolbar={toolbarNode}
      closeLabel={t('conv.artifact.closeAria')}
      className="preview-modal"
      aria-label={ariaLabel}
    >
      <div
        className="preview-modal-body"
        ref={modalBodyRef}
        tabIndex={0}
        role="region"
        aria-label={title}
      >
        {state.phase === 'loading' ? (
          <LoadingState label={loadingLabel} iconSize={14} className="preview-modal-loading" />
        ) : null}
        {state.phase === 'error' ? (
          <Callout tone="err">
            <div className="preview-modal-error-row">
              <span className="callout-text">{errorLabel}</span>
              {onRetry !== undefined ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="rotate-cw"
                  pending={retrying}
                  onClick={onRetry}
                >
                  {t('common.retry')}
                </Button>
              ) : null}
            </div>
          </Callout>
        ) : null}
        {children}
      </div>
    </ModalDialog>
  )
}
