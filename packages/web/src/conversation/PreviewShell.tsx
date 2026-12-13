import { useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode, type RefObject } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  HelmxIcon,
  IconButton,
  LoadingState,
  ModalDialog,
  PaneToolbar,
  SegmentedControl,
  type ModalWindowMode,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { MarkdownOutlinePopover } from './MarkdownOutlinePopover.js'
import type { OutlineHeadingNode } from './outline-model.js'
import {
  extractPreviewSelection,
  formatPreviewDisplayRange,
  type PreviewSelectionSnapshot,
} from './preview-selection-model.js'
import type { CodeLineRange } from './syntax-code-model.js'
import type { FilePreviewLoadState, FilePreviewTextState } from './use-file-preview.js'

export interface PreviewModalChromeOptions {
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  /** Force inline rendering (skips body portal in node test environments). */
  inline?: boolean
}

export type PreviewPresentation =
  | ({
      kind: 'modal'
      ariaLabel: string
      preferToolbar?: boolean
    } & PreviewModalChromeOptions)
  | {
      kind: 'surface'
      surfaceKind: 'file' | 'artifact'
    }

/** Shared preview controller slice produced by `useWorkspaceFilePreview` and `useArtifactPreview`. */
export interface PreviewControllerState {
  readonly state: FilePreviewLoadState
  readonly refreshing: boolean
  readonly mime: string
  readonly view: 'rich' | 'source'
  readonly setView: (view: 'rich' | 'source') => void
  readonly text: string | null
  readonly textState: FilePreviewTextState
  readonly isTextLike: boolean
  readonly markdown: boolean
  readonly language: string
  readonly markdownOutline: OutlineHeadingNode[]
  readonly activeMarkdownHeading: number | undefined
  readonly jumpToMarkdownHeading: (headingIndex: number) => void
  readonly modalBodyRef: RefObject<HTMLDivElement | null>
  readonly markdownPreviewRef: RefObject<HTMLDivElement | null>
  readonly download: () => void
}

export interface PreviewShellProps {
  presentation: PreviewPresentation
  preview: PreviewControllerState
  title: string
  name: string
  source: PreviewToolbarSlotProps['source']
  conversationId?: number
  workspaceBaseDir?: string
  highlightLines?: CodeLineRange
  fallbackSize?: number
  loadingLabel: string
  errorLabel: string
  copyText?: string | null
  onRetry?: () => void
  headerBadges?: ReactNode
  extraActions?: ReactNode
  active?: boolean
  onLineClick?: (line: number, shiftKey: boolean) => void
  onReferenceToComposer?: () => void
  referenceTitle?: string
  onAskSelection?: (selection: PreviewSelectionSnapshot) => void
  onDragStartSource?: (event: DragEvent<HTMLElement>) => void
}

function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean'
}

function PreviewMarkdownControls({ preview }: { preview: PreviewControllerState }): ReactNode {
  const { t } = useWebLocale()
  return (
    <>
      <SegmentedControl<'rich' | 'source'>
        size="sm"
        value={preview.view}
        onValueChange={preview.setView}
        aria-label={t('conv.artifact.viewModeAria')}
        items={[
          { value: 'rich', label: t('conv.artifact.viewRich') },
          { value: 'source', label: t('conv.artifact.viewSource') },
        ]}
      />
      {preview.markdownOutline.length > 0 ? (
        <MarkdownOutlinePopover
          text={preview.text ?? ''}
          activeHeadingIndex={preview.activeMarkdownHeading}
          onSelectHeading={preview.jumpToMarkdownHeading}
        />
      ) : null}
    </>
  )
}

interface PreviewModalChromeProps {
  presentation: Extract<PreviewPresentation, { kind: 'modal' }>
  title: string
  sizeBadge: ReactNode
  headerBadges?: ReactNode
  markdownNode?: ReactNode
  actionsNode: ReactNode
  hasCopy: boolean
  children: ReactNode
}

function PreviewModalChrome({
  presentation,
  title,
  sizeBadge,
  headerBadges,
  markdownNode,
  actionsNode,
  hasCopy,
  children,
}: PreviewModalChromeProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const showToolbar = presentation.preferToolbar === true || markdownNode !== undefined || hasCopy

  // Escape dismissal in modal/fullscreen mode is delegated strictly to Radix Dialog's
  // DismissableLayer so nested popovers/menus (e.g. MarkdownOutlinePopover, Select)
  // close first without tearing down the preview; docked mode stays non-modal.
  return (
    <ModalDialog
      open
      dockable
      windowId={presentation.windowId}
      windowTitle={title}
      onWindowModeChange={presentation.onWindowModeChange}
      inline={presentation.inline}
      onClose={presentation.onClose}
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
      headerActions={showToolbar ? undefined : actionsNode}
      toolbar={
        showToolbar ? (
          <PaneToolbar
            surface="transparent"
            border="none"
            aria-label={t('conv.artifact.toolbarAria')}
            start={markdownNode}
            meta={headerBadges}
            actions={actionsNode}
          />
        ) : undefined
      }
      closeLabel={t('conv.artifact.closeAria')}
      className="preview-modal"
      aria-label={presentation.ariaLabel}
    >
      {children}
    </ModalDialog>
  )
}

/**
 * Unified preview container for dockable `<ModalDialog>` previews and modal-free
 * embedded right-stage surfaces: owns size/status badges, Markdown mode/outline
 * controls, `PREVIEW_TOOLBAR_SLOT`, copy/download actions, loading/error/retry
 * states, and `FilePreviewBody`.
 */
export function PreviewShell({
  presentation,
  preview,
  title,
  name,
  source,
  conversationId,
  workspaceBaseDir,
  highlightLines,
  fallbackSize,
  loadingLabel,
  errorLabel,
  copyText,
  onRetry,
  headerBadges,
  extraActions,
  active = true,
  onLineClick,
  onReferenceToComposer,
  referenceTitle,
  onAskSelection,
  onDragStartSource,
}: PreviewShellProps): ReactNode {
  const { t } = useWebLocale()
  const loaded = preview.state.phase === 'loaded'
  const textExceeded = preview.textState === 'exceeded'
  const surface = presentation.kind
  const [selectionSnapshot, setSelectionSnapshot] = useState<PreviewSelectionSnapshot | null>(null)

  const syncSelection = useCallback(() => {
    if (!active || !loaded || onAskSelection === undefined) {
      setSelectionSnapshot(null)
      return
    }
    setSelectionSnapshot(extractPreviewSelection(preview.modalBodyRef.current))
  }, [active, loaded, onAskSelection, preview.modalBodyRef])

  const clearSelection = useCallback(() => {
    setSelectionSnapshot(null)
    const bodyEl = preview.modalBodyRef.current
    const doc = bodyEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
    doc?.getSelection?.()?.removeAllRanges?.()
  }, [preview.modalBodyRef])

  useEffect(() => {
    setSelectionSnapshot(null)
  }, [title, loaded, preview.view])

  useEffect(() => {
    if (!active || !loaded || onAskSelection === undefined) return
    const bodyEl = preview.modalBodyRef.current
    const doc = bodyEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
    if (doc === undefined) return
    const onSelectionChange = (): void => {
      setSelectionSnapshot(extractPreviewSelection(preview.modalBodyRef.current))
    }
    doc.addEventListener('selectionchange', onSelectionChange)
    return () => {
      doc.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [active, loaded, onAskSelection, preview.modalBodyRef])

  const toolbarSlotProps = useMemo<PreviewToolbarSlotProps>(
    () => ({
      source,
      name,
      mime: preview.mime,
      markdown: preview.markdown,
      loaded,
      textExceeded,
      surface,
    }),
    [source, name, preview.mime, preview.markdown, loaded, textExceeded, surface],
  )

  const displaySize = preview.state.phase === 'loaded' ? preview.state.blob.size : fallbackSize
  const sizeBadge =
    displaySize !== undefined ? (
      <Badge tone="neutral" mono className="tabular-nums">
        {formatBytes(displaySize)}
      </Badge>
    ) : null

  const hasCopy = copyText !== undefined && copyText !== null
  const markdownNode = preview.markdown ? <PreviewMarkdownControls preview={preview} /> : undefined
  const actionsNode = (
    <>
      {extraActions}
      <PluginSlot
        ownerPluginId="builtin:preview"
        name={PREVIEW_TOOLBAR_SLOT}
        conversationId={toolbarSlotProps.source.conversationId}
        inline
        slotProps={{ ...toolbarSlotProps }}
      />
      {hasCopy ? (
        <CopyButton
          text={copyText}
          label={t('conv.artifact.copy')}
          responsiveLabel
          className="btn btn-secondary btn-sm"
        />
      ) : null}
      {onReferenceToComposer !== undefined ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="corner-down-left" size={12} />}
          data-preview-reference="true"
          onClick={onReferenceToComposer}
          title={referenceTitle ?? t('conv.preview.referenceInComposerTitle')}
          aria-label={referenceTitle ?? t('conv.preview.referenceInComposer')}
        >
          <span className="pane-action-label">{t('conv.preview.referenceInComposer')}</span>
        </Button>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        icon={<HelmxIcon name="download" size={12} />}
        onClick={preview.download}
        title={t('common.download')}
        aria-label={t('common.download')}
      >
        <span className="pane-action-label">{t('common.download')}</span>
      </Button>
    </>
  )

  const selectionRangeText =
    selectionSnapshot?.startLine !== undefined
      ? formatPreviewDisplayRange(selectionSnapshot.startLine, selectionSnapshot.endLine).slice(1)
      : ''

  const selectionBarNode =
    selectionSnapshot !== null && onAskSelection !== undefined ? (
      <div className="preview-selection-bar" role="region" aria-label={t('conv.preview.selectionBarAria')}>
        <div className="preview-selection-meta">
          {selectionRangeText !== '' ? (
            <Badge tone="accent" mono className="tabular-nums">
              {`L${selectionRangeText}`}
            </Badge>
          ) : null}
          <span className="preview-selection-count tabular-nums">
            {t('conv.preview.selectionChars', { count: selectionSnapshot.text.length })}
          </span>
        </div>
        <div className="preview-selection-actions">
          <Button
            variant="primary"
            size="xs"
            icon={<HelmxIcon name="message-square" size={11} />}
            onClick={() => {
              const snap = selectionSnapshot
              clearSelection()
              onAskSelection(snap)
            }}
          >
            {t('conv.preview.askSelection')}
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            icon="x"
            label={t('conv.preview.clearSelection')}
            onClick={clearSelection}
          />
        </div>
      </div>
    ) : null

  const bodyNode = (
    <>
      {selectionBarNode}
      <div
        className={presentation.kind === 'surface' ? 'preview-modal-body preview-surface-body' : 'preview-modal-body'}
        ref={preview.modalBodyRef}
        tabIndex={0}
        role="region"
        aria-label={title}
        onMouseUp={syncSelection}
        onKeyUp={syncSelection}
      >
        {preview.state.phase === 'loading' ? (
          <LoadingState label={loadingLabel} iconSize={14} className="preview-modal-loading" />
        ) : null}
        {preview.state.phase === 'error' ? (
          <Callout tone="err">
            <div className="preview-modal-error-row">
              <span className="callout-text">{errorLabel}</span>
              {onRetry !== undefined ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="rotate-cw"
                  pending={preview.refreshing}
                  onClick={onRetry}
                >
                  {t('common.retry')}
                </Button>
              ) : null}
            </div>
          </Callout>
        ) : null}
        {preview.state.phase === 'loaded' ? (
          <FilePreviewBody
            name={name}
            mime={preview.mime}
            blobUrl={preview.state.blobUrl}
            text={preview.text}
            textState={preview.textState}
            isTextLike={preview.isTextLike}
            markdown={preview.markdown}
            view={preview.view}
            language={preview.language}
            conversationId={conversationId}
            workspaceBaseDir={workspaceBaseDir}
            markdownPreviewRef={preview.markdownPreviewRef}
            showLineNumbers={preview.text !== null}
            highlightLines={highlightLines}
            active={active}
            onLineClick={onLineClick}
          />
        ) : null}
      </div>
    </>
  )

  if (presentation.kind === 'modal') {
    return (
      <PreviewModalChrome
        presentation={presentation}
        title={title}
        sizeBadge={sizeBadge}
        headerBadges={headerBadges}
        markdownNode={markdownNode}
        actionsNode={actionsNode}
        hasCopy={hasCopy}
      >
        {bodyNode}
      </PreviewModalChrome>
    )
  }

  const hasHeaderBadges = hasRenderable(headerBadges)
  const metaNode =
    presentation.surfaceKind === 'file' || sizeBadge !== null || hasHeaderBadges ? (
      <>
        {presentation.surfaceKind === 'file' ? (
          <span
            className="preview-surface-path mono"
            title={title}
            draggable={onDragStartSource !== undefined}
            onDragStart={onDragStartSource}
          >
            {title}
          </span>
        ) : null}
        {presentation.surfaceKind !== 'file' && onDragStartSource !== undefined && sizeBadge !== null ? (
          <span
            className="preview-surface-drag-source"
            title={title}
            draggable
            onDragStart={onDragStartSource}
          >
            {sizeBadge}
          </span>
        ) : (
          sizeBadge
        )}
        {hasHeaderBadges ? headerBadges : null}
      </>
    ) : undefined

  return (
    <div className="helmx-pane preview-surface-pane" data-preview-surface={presentation.surfaceKind}>
      <PaneToolbar
        density="compact"
        className="preview-surface-toolbar"
        aria-label={title}
        start={markdownNode}
        meta={metaNode}
        actions={actionsNode}
      />
      {bodyNode}
    </div>
  )
}
