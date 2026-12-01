import type { ReactNode, RefObject } from 'react'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  HelmxIcon,
  IconButton,
  LoadingState,
  ModalDialog,
  type ModalWindowMode,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { useIsMobile } from './composer-model.js'
import type { FilePreviewLoadState } from './use-file-preview.js'

export interface PreviewModalShellProps {
  title: string
  ariaLabel: string
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  inline?: boolean
  onClose: () => void
  onDownload: () => void
  state: FilePreviewLoadState
  fallbackSize?: number
  loadingLabel: string
  errorLabel: string
  copyText?: string | null
  headerBadges?: ReactNode
  headerActions?: ReactNode
  modalBodyRef: RefObject<HTMLDivElement | null>
  children?: ReactNode
}

/**
 * Shared modal/dockable shell for ArtifactPreviewModal and WorkspaceFilePreviewModal:
 * `<ModalDialog dockable>` (minimize to shelf, side-by-side desktop dock, fullscreen toggle),
 * copy/download/close controls, and standard loading/error states.
 */
export function PreviewModalShell({
  title,
  ariaLabel,
  windowId,
  onWindowModeChange,
  inline,
  onClose,
  onDownload,
  state,
  fallbackSize,
  loadingLabel,
  errorLabel,
  copyText,
  headerBadges,
  headerActions,
  modalBodyRef,
  children,
}: PreviewModalShellProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobile(680)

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
        <>
          {state.phase === 'loaded' ? (
            <Badge tone="neutral" mono className="tabular-nums">{formatBytes(state.blob.size)}</Badge>
          ) : fallbackSize !== undefined ? (
            <Badge tone="neutral" mono className="tabular-nums">{formatBytes(fallbackSize)}</Badge>
          ) : null}
          {headerBadges}
        </>
      }
      headerActions={
        <>
          {headerActions}
          {copyText !== undefined && copyText !== null ? (
            <CopyButton
              text={copyText}
              label={isMobile ? undefined : t('conv.artifact.copy')}
              className={isMobile ? 'btn btn-secondary btn-icon-sm' : 'btn btn-secondary btn-sm'}
            />
          ) : null}
          {isMobile ? (
            <IconButton
              variant="secondary"
              size="sm"
              icon={<HelmxIcon name="download" size={12} />}
              label={t('common.download')}
              onClick={onDownload}
            />
          ) : (
            <Button
              size="sm"
              icon={<HelmxIcon name="download" size={12} />}
              onClick={onDownload}
              title={t('common.download')}
            >
              <span className="pane-action-label">{t('common.download')}</span>
            </Button>
          )}
        </>
      }
      closeLabel={t('conv.artifact.closeAria')}
      className="preview-modal"
      aria-label={ariaLabel}
    >
      <div className="preview-modal-body" ref={modalBodyRef}>
        {state.phase === 'loading' ? (
          <LoadingState label={loadingLabel} iconSize={14} className="preview-modal-loading" />
        ) : null}
        {state.phase === 'error' ? (
          <Callout tone="err">
            <span className="callout-text">{errorLabel}</span>
          </Callout>
        ) : null}
        {children}
      </div>
    </ModalDialog>
  )
}
