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
  PaneToolbar,
  SegmentedControl,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { MarkdownOutlinePopover } from './MarkdownOutlinePopover.js'
import type { FilePreviewLoadState } from './use-file-preview.js'

export interface PreviewMarkdownControlsProps {
  markdown: boolean
  view: 'rich' | 'source'
  onViewChange: (view: 'rich' | 'source') => void
  text: string | null
  outlineCount: number
  activeHeadingIndex: number | undefined
  onSelectHeading: (headingIndex: number) => void
}

/**
 * Shared Markdown view-mode segmented switch (`Rich` / `Source`) + outline popover
 * reused across both embedded preview surfaces and preview modals.
 */
export function PreviewMarkdownControls({
  markdown,
  view,
  onViewChange,
  text,
  outlineCount,
  activeHeadingIndex,
  onSelectHeading,
}: PreviewMarkdownControlsProps): ReactNode {
  const { t } = useWebLocale()
  if (!markdown) return null
  return (
    <>
      <SegmentedControl<'rich' | 'source'>
        size="sm"
        value={view}
        onValueChange={(v) => onViewChange(v)}
        aria-label={t('conv.artifact.viewModeAria')}
        items={[
          { value: 'rich', label: t('conv.artifact.viewRich') },
          { value: 'source', label: t('conv.artifact.viewSource') },
        ]}
      />
      {outlineCount > 0 ? (
        <MarkdownOutlinePopover
          text={text ?? ''}
          activeHeadingIndex={activeHeadingIndex}
          onSelectHeading={onSelectHeading}
        />
      ) : null}
    </>
  )
}

export interface PreviewSurfaceShellProps {
  surfaceKind: 'file' | 'artifact'
  title: string
  state: FilePreviewLoadState
  fallbackSize?: number
  loadingLabel: string
  errorLabel: string
  copyText?: string | null
  onDownload: () => void
  onRetry?: () => void
  retrying?: boolean
  markdownControls: PreviewMarkdownControlsProps
  toolbarSlotProps?: PreviewToolbarSlotProps
  headerBadges?: ReactNode
  headerActions?: ReactNode
  modalBodyRef: RefObject<HTMLDivElement | null>
  children?: ReactNode
}

/**
 * Shared modal-free right-stage preview shell for `WorkspaceFileSurface` and
 * `ArtifactPreviewSurface`: compact `34px` `.preview-surface-toolbar`, path/size/status
 * badges, `size="sm"` toolbar controls, and scrollable `.preview-modal-body` stage.
 */
export function PreviewSurfaceShell({
  surfaceKind,
  title,
  state,
  fallbackSize,
  loadingLabel,
  errorLabel,
  copyText,
  onDownload,
  onRetry,
  retrying = false,
  markdownControls,
  toolbarSlotProps,
  headerBadges,
  headerActions,
  modalBodyRef,
  children,
}: PreviewSurfaceShellProps): ReactNode {
  const { t } = useWebLocale()
  const displaySize = state.phase === 'loaded' ? state.blob.size : fallbackSize
  const hasHeaderBadges =
    headerBadges !== undefined && headerBadges !== null && typeof headerBadges !== 'boolean'
  const metaNode =
    surfaceKind === 'file' || displaySize !== undefined || hasHeaderBadges ? (
      <>
        {surfaceKind === 'file' ? (
          <span className="preview-surface-path mono" title={title}>
            {title}
          </span>
        ) : null}
        {displaySize !== undefined ? (
          <Badge tone="neutral" mono className="tabular-nums">
            {formatBytes(displaySize)}
          </Badge>
        ) : null}
        {hasHeaderBadges ? headerBadges : null}
      </>
    ) : undefined

  return (
    <div className="helmx-pane preview-surface-pane" data-preview-surface={surfaceKind}>
      <PaneToolbar
        density="compact"
        className="preview-surface-toolbar"
        aria-label={title}
        start={markdownControls.markdown ? <PreviewMarkdownControls {...markdownControls} /> : undefined}
        meta={metaNode}
        actions={
          <>
            {headerActions}
            {toolbarSlotProps !== undefined ? (
              <PluginSlot
                ownerPluginId="builtin:preview"
                name={PREVIEW_TOOLBAR_SLOT}
                conversationId={toolbarSlotProps.source.conversationId}
                inline
                slotProps={{ ...toolbarSlotProps }}
              />
            ) : null}
            {copyText !== undefined && copyText !== null ? (
              <CopyButton
                text={copyText}
                label={t('conv.artifact.copy')}
                responsiveLabel
                className="btn btn-secondary btn-sm"
              />
            ) : null}
            <Button
              size="sm"
              icon={<HelmxIcon name="download" size={12} />}
              onClick={onDownload}
              title={t('common.download')}
              aria-label={t('common.download')}
            >
              <span className="pane-action-label">{t('common.download')}</span>
            </Button>
          </>
        }
      />
      <div
        className="preview-modal-body preview-surface-body"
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
    </div>
  )
}
