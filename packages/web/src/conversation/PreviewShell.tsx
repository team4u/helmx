import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type DragEvent, type ReactNode, type RefObject } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type PreviewToolbarSlotProps, type UiNoticeLevel } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Button,
  Callout,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  isImeComposingEvent,
  LoadingState,
  ModalDialog,
  PaneToolbar,
  SegmentedControl,
  SelectionAskBar,
  useScreenTopbarNavigation,
  useSelectionAsk,
  type HelmxIconName,
  type ModalWindowMode,
  useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { StatusCallout } from '../centers/CenterPrimitives.js'
import { notify } from '../centers/center-hooks.js'
import { errorText } from '../lib/error-text.js'
import { MarkdownNoticeContext } from './markdown-notice-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { previewKey, PreviewHistoryContext, type DocumentModal } from '../lib/preview-model.js'
import { isEditableShortcutTarget, isModModifier } from '../shell/shortcuts-model.js'
import { usePreviewReader } from './use-preview-reader.js'
import { formatBytes } from '../lib/format.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { MarkdownOutlinePopover } from './ConversationOutlinePopover.js'
import { FilePreviewBody, isCodePreviewActive } from './FilePreviewBody.js'
import type { OutlineHeadingNode } from './outline-model.js'
import type { FilePreviewLoadState, FilePreviewTextState } from './preview-blob-hooks.js'
import { extractPreviewSelection, type PreviewSelectionSnapshot } from './preview-selection-model.js'
import type { CodeLineRange } from './syntax-code-model.js'

export interface PreviewModalChromeOptions {
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  inline?: boolean
}

export type PreviewPresentation =
  | ({ kind: 'modal'; ariaLabel: string; preferToolbar?: boolean } & PreviewModalChromeOptions)
  | { kind: 'surface'; surfaceKind: 'file' | 'artifact' }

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
  readonly refreshMarkdownReadingPosition: () => void
  readonly jumpToMarkdownHeading: (headingIndex: number) => void
  readonly modalBodyRef: RefObject<HTMLDivElement | null>
  readonly markdownPreviewRef: RefObject<HTMLDivElement | null>
  readonly download: () => void | Promise<void>
}

/** Secondary preview action folded into the toolbar `...` menu (P1 stays to copy / reference / download). */
export interface PreviewSecondaryAction {
  id: string
  icon: HelmxIconName
  label: string
  disabled?: boolean
  onSelect: () => void | Promise<true | string | undefined>
}

export interface PreviewShellProps {
  document: DocumentModal
  onRestoreRange?: (range: CodeLineRange | null) => void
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
  onRetry?: () => void | Promise<true | string | undefined>
  headerBadges?: ReactNode
  secondaryActions?: ReadonlyArray<PreviewSecondaryAction>
  active?: boolean
  onLineClick?: (line: number, shiftKey: boolean) => void
  onReferenceToComposer?: () => void
  referenceTitle?: string
  onAskSelection?: (selection: PreviewSelectionSnapshot) => void
  onDragStartSource?: (event: DragEvent<HTMLElement>) => void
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
          { value: 'rich', label: t('common.richText') },
          { value: 'source', label: t('common.sourceCode') },
        ]}
      />
      {preview.markdownOutline.length > 0 ? (
        <MarkdownOutlinePopover nodes={preview.markdownOutline} activeHeadingIndex={preview.activeMarkdownHeading} refreshReadingPosition={preview.refreshMarkdownReadingPosition} onSelectHeading={preview.jumpToMarkdownHeading} />
      ) : null}
    </>
  )
}

export function PreviewShell({
  document: doc, onRestoreRange, presentation, preview, title, name, source, conversationId, workspaceBaseDir, highlightLines, fallbackSize,
  loadingLabel, errorLabel, copyText, onRetry, headerBadges, secondaryActions, active = true, onLineClick,
  onReferenceToComposer, referenceTitle, onAskSelection, onDragStartSource,
}: PreviewShellProps): ReactNode {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const hostNavigation = useScreenTopbarNavigation()
  const isMobile = useIsMobileViewport()
  const history = useContext(PreviewHistoryContext)
  const reader = usePreviewReader(doc, presentation.kind === 'modal', active, preview, highlightLines, onRestoreRange)
  const { wrapped: codeWrapped, setWrapped: setCodeWrapped } = reader
  const loaded = preview.state.phase === 'loaded'
  const textExceeded = preview.textState === 'exceeded'
  const surface = presentation.kind
  const showCodeWrapToggle = loaded && isCodePreviewActive({
    mime: preview.mime,
    isTextLike: preview.isTextLike,
    textState: preview.textState,
    markdown: preview.markdown,
    view: preview.view,
    text: preview.text,
  })
  const wrapToggleLabel = codeWrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')

  const extractSelection = useCallback((container: HTMLElement) => {
    const snap = extractPreviewSelection(container)
    return snap !== null ? { text: snap.text, data: snap } : null
  }, [])

  const selectionAsk = useSelectionAsk<PreviewSelectionSnapshot>({
    containerRef: preview.modalBodyRef,
    enabled: active && loaded && onAskSelection !== undefined,
    extract: extractSelection,
  })

  useEffect(() => { selectionAsk.clear(false) }, [title, loaded, preview.view, selectionAsk.clear])

  const feedbackKey = previewKey(doc)
  const [windowMode, setWindowMode] = useState<ModalWindowMode>('modal')
  const showInlineFeedback = active && windowMode !== 'minimized'
  const feedbackScope = useMemo(() => showInlineFeedback ? { key: feedbackKey } : null, [feedbackKey, showInlineFeedback])
  const currentFeedbackScope = useRef<typeof feedbackScope>(null)
  useIsomorphicLayoutEffect(() => {
    currentFeedbackScope.current = feedbackScope
    return () => { currentFeedbackScope.current = null }
  }, [feedbackScope])
  const [feedback, setFeedback] = useState<{ key: string; message: string; tone: UiNoticeLevel; body?: string; refresh?: boolean } | null>(null)
  const showFeedback = useCallback((message: string, tone: UiNoticeLevel, body?: string, refresh = false) => {
    if (feedbackScope !== null && currentFeedbackScope.current === feedbackScope) {
      setFeedback({ key: feedbackScope.key, message, tone, body, refresh })
    } else {
      notify(pushNotice, tone, message, body)
    }
  }, [feedbackScope, pushNotice])
  const showMarkdownNotice = useCallback<NonNullable<React.ContextType<typeof MarkdownNoticeContext>>>(
    (notice) => showFeedback(notice.title, notice.level, notice.body), [showFeedback],
  )
  const visibleFeedback = showInlineFeedback && feedback?.key === feedbackKey && (!feedback.refresh || preview.state.phase !== 'error') ? feedback : null
  const handleDownload = async () => {
    setFeedback(null)
    try {
      await preview.download()
      showFeedback(t('conv.preview.downloadStarted'), 'info')
    } catch (err) {
      const message = t('conv.artifact.downloadFailed')
      if (surface === 'modal') showFeedback(message, 'error', errorText(err))
      else notify(pushNotice, 'error', message, errorText(err))
    }
  }
  const handleRefresh = async (refresh: () => void | Promise<true | string | undefined>) => {
    setFeedback(null)
    const result = await refresh()
    if (result === true) showFeedback(t('conv.workspaceFile.refreshed'), 'success')
    else if (typeof result === 'string') {
      const message = t('conv.workspaceFile.refreshFailed')
      if (surface === 'modal') showFeedback(message, 'error', result, true)
      else notify(pushNotice, 'error', message, result)
    }
  }

  const toolbarSlotProps = useMemo<PreviewToolbarSlotProps>(
    () => ({ source, name, mime: preview.mime, markdown: preview.markdown, loaded, textExceeded, surface, onFeedback: surface === 'modal' ? showFeedback : undefined }),
    [source, name, preview.mime, preview.markdown, loaded, textExceeded, surface, showFeedback],
  )

  const displaySize = preview.state.phase === 'loaded' ? preview.state.blob.size : fallbackSize
  // Size is a secondary stat: it rides on the title/path and download tooltips instead of a toolbar badge.
  const sizeText = displaySize !== undefined ? formatBytes(displaySize) : ''
  const titleWithSize = sizeText !== '' ? `${title} · ${sizeText}` : title
  const downloadTitle = sizeText !== '' ? t('conv.preview.downloadWithSize', { size: sizeText }) : t('common.download')
  const hasCopy = copyText !== undefined && copyText !== null
  const markdownNode = preview.markdown ? <PreviewMarkdownControls preview={preview} /> : undefined
  const hasSecondaryActions = secondaryActions !== undefined && secondaryActions.length > 0
  const sequence = reader.index < 0 || reader.count < 2 ? null : (
    <span className="preview-sequence tabular-nums">
      <IconButton size="sm" icon="chevron-left" label={t('conv.preview.previous')} disabled={reader.index === 0} onClick={() => reader.move(-1)} />
      {reader.index + 1}/{reader.count}
      <IconButton size="sm" icon="chevron-right" label={t('conv.preview.next')} disabled={reader.index + 1 === reader.count} onClick={() => reader.move(1)} />
    </span>
  )
  const handleKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.shiftKey) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const dialog = target.closest('.preview-modal')
    if (presentation.kind === 'modal' && dialog === target.closest('[role="dialog"]') && dialog && isModModifier(event) && event.key.toLowerCase() === 'g') {
      const trigger = dialog.querySelector<HTMLButtonElement>('.conversation-outline-trigger')
      if (trigger) { event.preventDefault(); trigger.click() }
      return
    }
    if (!sequence || event.metaKey || event.ctrlKey || isEditableShortcutTarget(target) || target.closest('pre, audio, video, [role="menu"], [role="listbox"], [role="tablist"], [data-helmx-outline-popover]')) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (target.ownerDocument.getSelection()?.toString()) return
    event.preventDefault()
    reader.move(event.key === 'ArrowLeft' ? -1 : 1)
  }
  const actionsNode = (
    <>
      {presentation.kind === 'surface' ? sequence : null}
      {hasSecondaryActions ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton className="preview-more-trigger" variant="secondary" size="sm" icon={<HelmxIcon name="more" size={14} />} label={t('conv.preview.moreActions')} />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent className="pane-more-popover" align="end" aria-label={t('conv.preview.moreActions')}>
              {secondaryActions.map((action) => (
                <DropdownMenuItem key={action.id} icon={action.icon} disabled={action.disabled} onSelect={() => void handleRefresh(action.onSelect)}>{action.label}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenu>
      ) : null}
      <PluginSlot ownerPluginId="builtin:preview" name={PREVIEW_TOOLBAR_SLOT} conversationId={toolbarSlotProps.source.conversationId} inline slotProps={{ ...toolbarSlotProps }} />
      {showCodeWrapToggle ? (
        <IconButton
          variant="secondary"
          size="sm"
          icon="wrap-text"
          className="preview-wrap-toggle"
          aria-pressed={codeWrapped}
          label={wrapToggleLabel}
          title={wrapToggleLabel}
          onClick={() => setCodeWrapped((v) => !v)}
        />
      ) : null}
      {hasCopy ? <CopyButton text={copyText} label={t('common.copy')} responsiveLabel className="btn btn-secondary btn-sm" /> : null}
      {onReferenceToComposer !== undefined ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="corner-down-left" size={12} />}
          data-preview-reference="true"
          draggable={onDragStartSource !== undefined}
          onDragStart={onDragStartSource}
          onClick={onReferenceToComposer}
          title={referenceTitle ?? t('conv.preview.referenceInComposerTitle')}
          aria-label={referenceTitle ?? t('conv.preview.referenceInComposer')}
        >
          <span className="pane-action-label">{t('conv.preview.referenceInComposer')}</span>
        </Button>
      ) : null}
      <Button variant="secondary" size="sm" icon={<HelmxIcon name="download" size={12} />} onClick={() => void handleDownload()} title={downloadTitle} aria-label={t('common.download')}>
        <span className="pane-action-label">{t('common.download')}</span>
      </Button>
      {hostNavigation.trailing}
    </>
  )

  const bodyNode = (
    <>
      {visibleFeedback ? (
        <StatusCallout tone={visibleFeedback.tone === 'error' ? 'err' : visibleFeedback.tone === 'warning' ? 'warn' : visibleFeedback.tone === 'success' ? 'ok' : 'info'}
          role={visibleFeedback.tone === 'error' ? 'alert' : 'status'} breakWord>
          {visibleFeedback.message}{visibleFeedback.body ? ` ${visibleFeedback.body}` : ''}
        </StatusCallout>
      ) : null}
      <div
        className={presentation.kind === 'surface' ? 'preview-modal-body preview-surface-body' : 'preview-modal-body'}
        ref={preview.modalBodyRef}
        tabIndex={0}
        role="region"
        aria-label={title}
        {...selectionAsk.containerProps}
      >
        {preview.state.phase === 'loading' ? <LoadingState label={loadingLabel} iconSize={14} className="preview-modal-loading" /> : null}
        {preview.state.phase === 'error' ? (
          <Callout tone="err">
            <div className="preview-modal-error-row">
              <span className="callout-text" role="alert">{errorLabel}</span>
              {onRetry !== undefined ? (
                <Button variant="secondary" size="sm" icon="rotate-cw" pending={preview.refreshing} onClick={() => void handleRefresh(onRetry)}>{t('common.retry')}</Button>
              ) : null}
            </div>
          </Callout>
        ) : null}
        {preview.state.phase === 'loaded' ? (
          <MarkdownNoticeContext.Provider value={surface === 'modal' ? showMarkdownNotice : null}>
            <FilePreviewBody
              name={name}
              mime={preview.mime}
              blobUrl={preview.state.blobUrl}
              imageControls={{ ...reader.zoom, onScaleChange: (scale) => reader.setZoom((current) => ({ ...current, scale })), onOffsetChange: (offset) => reader.setZoom((current) => ({ ...current, offset })) }}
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
              hideCodeHeader
              wrapCode={codeWrapped}
              onLineClick={onLineClick}
            />
          </MarkdownNoticeContext.Provider>
        ) : null}
      </div>
      {onAskSelection !== undefined ? (
        <SelectionAskBar
          open={selectionAsk.open}
          selectionText={selectionAsk.text}
          placement={selectionAsk.placement}
          anchorRect={selectionAsk.anchorRect}
          active={active}
          onAskSelection={() => { const snap = selectionAsk.data; selectionAsk.clear(true); if (snap !== null) onAskSelection(snap) }}
          onDismiss={() => selectionAsk.clear(true)}
        />
      ) : null}
    </>
  )

  if (presentation.kind === 'modal') {
    const showToolbar = presentation.preferToolbar === true || markdownNode !== undefined || hasCopy
    return (
      <div className="preview-key-scope" onKeyDown={handleKeys}>
        <ModalDialog
          open
          dockable
          allowDock={false}
          closeWatcher={false}
          windowId={presentation.windowId}
          windowTitle={title}
          onWindowModeChange={(mode) => { setWindowMode(mode); presentation.onWindowModeChange?.(mode) }}
          inline={presentation.inline}
          onClose={presentation.onClose}
          onCloseAutoFocus={presentation.onCloseAutoFocus}
          size={isMobile ? 'fullscreen' : 'lg'}
          flushBody
          icon="file-text"
          title={<span className="preview-modal-title" title={titleWithSize}>{title}</span>}
          titleExtra={showToolbar ? undefined : headerBadges}
          headerActions={(
            <>
              {history.back || history.forward ? (
                <span className="preview-sequence">
                  <IconButton size="sm" icon="arrow-left" label={t('conv.preview.back')} disabled={!history.back} onClick={history.back} />
                  <IconButton size="sm" icon="arrow-right" label={t('conv.preview.forward')} disabled={!history.forward} onClick={history.forward} />
                </span>
              ) : null}
              {sequence}
              {showToolbar ? null : actionsNode}
              <IconButton size="sm" icon="panel-right" label={t('conv.preview.pin')} title={t('conv.preview.pin')} onClick={reader.pin} />
            </>
          )}
          toolbar={showToolbar ? <PaneToolbar surface="transparent" border="none" aria-label={t('conv.artifact.toolbarAria')} start={markdownNode} meta={headerBadges} actions={actionsNode} /> : undefined}
          closeLabel={t('conv.artifact.closeAria')}
          className="preview-modal"
          aria-label={presentation.ariaLabel}
        >
          {bodyNode}
        </ModalDialog>
      </div>
    )
  }

  const hasHeaderBadges = headerBadges !== undefined && headerBadges !== null && typeof headerBadges !== 'boolean'
  const metaNode =
    presentation.surfaceKind === 'file' || hasHeaderBadges ? (
      <>
        {presentation.surfaceKind === 'file' ? (
          <span className="preview-surface-path mono" title={titleWithSize} draggable={onDragStartSource !== undefined} onDragStart={onDragStartSource}>{title}</span>
        ) : null}
        {hasHeaderBadges ? headerBadges : null}
      </>
    ) : undefined

  return (
    <div onKeyDown={handleKeys} className="helmx-pane preview-surface-pane" data-preview-surface={presentation.surfaceKind}>
      <PaneToolbar
        density="compact" className="preview-surface-toolbar" aria-label={title}
        start={hostNavigation.leading !== undefined ? <>{hostNavigation.leading}{markdownNode}</> : markdownNode}
        meta={metaNode}
        actions={actionsNode}
      />
      {bodyNode}
    </div>
  )
}
