import { useCallback, useContext, useMemo, useRef, useState, type KeyboardEvent, type DragEvent, type ReactNode } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type PreviewToolbarSlotProps, type UiNoticeLevel } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Button,
  Callout,
  CopyButton,
  copyToClipboard,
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
  useModalWindowSnapshot,
  useSelectionAsk,
  type ModalWindowMode,
  useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { StatusCallout } from '../centers/CenterPrimitives.js'
import { notify } from '../centers/center-hooks.js'
import { errorText } from '../lib/error-text.js'
import { MarkdownNoticeContext } from './markdown-notice-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { previewKey, PreviewHistoryContext } from '../lib/preview-model.js'
import { isEditableShortcutTarget, isModModifier } from '../shell/shortcuts-model.js'
import { usePreviewReader } from './use-preview-reader.js'
import { formatBytes } from '../lib/format.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { ConversationSelectionBar } from './ConversationSelection.js'
import { isProseSelection } from './selection-source.js'
import { MarkdownOutlinePopover } from './ConversationOutlinePopover.js'
import { HtmlPreviewControls, HtmlPreviewStage } from './HtmlPreview.js'
import { useHtmlPreview, type HtmlPreviewState } from './use-html-preview.js'
import { FilePreviewBody, isCodePreviewActive } from './FilePreviewBody.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'
import { extractPreviewSelection, type PreviewSelectionSnapshot } from './preview-selection-model.js'
import type { CodeLineRange } from './syntax-code-model.js'

export interface PreviewModalChromeOptions {
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  inline?: boolean
}

export interface PreviewShellProps {
  preview: PreviewControllerState
  modal?: PreviewModalChromeOptions
  onRestoreRange?: (range: CodeLineRange | null) => void
  highlightLines?: CodeLineRange
  headerBadges?: ReactNode
  active?: boolean
  onLineClick?: (line: number, shiftKey: boolean) => void
  onReferenceToComposer?: () => void
  onAskSelection?: (selection: PreviewSelectionSnapshot) => void
  onDragStartSource?: (event: DragEvent<HTMLElement>) => void
}

function PreviewModeControls({ preview, html }: { preview: PreviewControllerState; html?: HtmlPreviewState }): ReactNode {
  const { t } = useWebLocale()
  return (
    <>
      <SegmentedControl<'rich' | 'source'>
        size="sm"
        value={preview.view}
        onValueChange={preview.setView}
        aria-label={t('conv.artifact.viewModeAria')}
        items={[
          { value: 'rich', label: t(html ? 'conv.html.preview' : 'common.richText') },
          { value: 'source', label: t('common.sourceCode') },
        ]}
      />
      {html && <HtmlPreviewControls html={html} source={preview.view === 'source'} />}
      {preview.markdownOutline.length > 0 ? (
        <MarkdownOutlinePopover nodes={preview.markdownOutline} activeHeadingIndex={preview.activeMarkdownHeading} refreshReadingPosition={preview.refreshMarkdownReadingPosition} onSelectHeading={preview.jumpToMarkdownHeading} />
      ) : null}
    </>
  )
}

export function PreviewShell({
  preview, modal, onRestoreRange, highlightLines, headerBadges, active = true, onLineClick,
  onReferenceToComposer, onAskSelection, onDragStartSource,
}: PreviewShellProps): ReactNode {
  const { t } = useWebLocale()
  const { document: doc, name } = preview
  const { conversationId } = doc
  const file = doc.kind === 'workspace-file'
  const title = file ? doc.path : name
  const fallbackSize = 'meta' in preview ? preview.meta?.size : undefined
  const loadingLabel = t(file ? 'conv.workspaceFile.loading' : 'conv.artifact.loading')
  const errorLabel = preview.state.phase === 'error'
    ? t(file ? 'conv.workspaceFile.loadFailed' : 'conv.artifact.loadFailed', { message: preview.state.message }) : ''
  const { pushNotice } = useStoreActions()
  const hostNavigation = useScreenTopbarNavigation()
  const isMobile = useIsMobileViewport()
  const history = useContext(PreviewHistoryContext)
  const reader = usePreviewReader(!!modal, active, preview, highlightLines, onRestoreRange)
  const { wrapped: codeWrapped, setWrapped: setCodeWrapped } = reader
  const loaded = preview.state.phase === 'loaded'
  const textExceeded = preview.textState === 'exceeded'
  const surface = modal ? 'modal' : 'surface'
  const [windowMode, setWindowMode] = useState<ModalWindowMode>('modal')
  const [hideToolbar, setHideToolbar] = useState(false)
  const { floatingWindowsHidden } = useModalWindowSnapshot()
  const hidden = windowMode === 'minimized' || (windowMode === 'floating' && floatingWindowsHidden)
  const html = useHtmlPreview(preview, active && !hidden)
  const htmlStage = html && (preview.view === 'rich' || html.source === null) ? <HtmlPreviewStage html={html} /> : null
  const compactHtml = isMobile && !!modal && !!html
  const copyText = html ? html.source : preview.text
  const showCodeWrapToggle = loaded && (html ? !htmlStage : isCodePreviewActive(preview))
  const wrapToggleLabel = codeWrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')

  const extractSelection = useCallback((container: HTMLElement, _selection: Selection, range: Range) => {
    if (!isProseSelection(range)) return null
    const snap = extractPreviewSelection(container)
    return snap !== null ? { text: snap.text, data: snap } : null
  }, [])

  const feedbackKey = previewKey(doc)
  const showInlineFeedback = active && !hidden
  const selectionAsk = useSelectionAsk<PreviewSelectionSnapshot>({
    containerRef: preview.modalBodyRef,
    enabled: showInlineFeedback && loaded && !htmlStage && !html?.nested && (conversationId !== undefined || onAskSelection !== undefined),
    extract: extractSelection,
  })
  useIsomorphicLayoutEffect(() => selectionAsk.clear(false), [feedbackKey, loaded, preview.view, selectionAsk.clear])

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
  const handleRefresh = async () => {
    setFeedback(null)
    const result = await preview.retry()
    if (result === true) { html?.reload(); showFeedback(t('conv.workspaceFile.refreshed'), 'success') }
    else if (typeof result === 'string') {
      const message = t('conv.workspaceFile.refreshFailed')
      if (surface === 'modal') showFeedback(message, 'error', result, true)
      else notify(pushNotice, 'error', message, result)
    }
  }

  const resolvedPath = 'resolvedPath' in preview ? preview.resolvedPath : undefined
  const nodeId = 'nodeId' in preview ? preview.nodeId : undefined
  const source = useMemo<PreviewToolbarSlotProps['source']>(() => file ? {
    kind: 'workspace-file', conversationId: doc.conversationId, path: doc.path,
    ...(resolvedPath !== undefined ? { resolvedPath } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
  } : {
    kind: 'artifact', artifactId: doc.artifactId,
    ...(conversationId !== undefined ? { conversationId } : {}),
  }, [file, conversationId, file ? doc.path : doc.artifactId, resolvedPath, nodeId])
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
  const modeNode = preview.markdown || (html && !html.invalidArchive) ? <PreviewModeControls preview={preview} html={html} /> : undefined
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
    if (modal && dialog === target.closest('[role="dialog"]') && dialog && isModModifier(event) && event.key.toLowerCase() === 'g') {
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
      {!modal ? sequence : null}
      {file || html ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton className="preview-more-trigger" variant="secondary" size="sm" icon={<HelmxIcon name="more" size={14} />} label={t('conv.preview.moreActions')} />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent className="pane-more-popover" align="end" aria-label={t('conv.preview.moreActions')}>
              {file && <DropdownMenuItem icon="rotate-cw" disabled={preview.refreshing} onSelect={() => void handleRefresh()}>
                {t('conv.workspaceFile.refresh')}
              </DropdownMenuItem>}
              {html && <>
                {compactHtml && <>
                  <DropdownMenuItem icon="panel-right" onSelect={reader.pin}>{t('conv.preview.pin')}</DropdownMenuItem>
                  {history.back && <DropdownMenuItem icon="arrow-left" onSelect={history.back}>{t('conv.preview.back')}</DropdownMenuItem>}
                  {history.forward && <DropdownMenuItem icon="arrow-right" onSelect={history.forward}>{t('conv.preview.forward')}</DropdownMenuItem>}
                </>}
                {!file && <DropdownMenuItem icon="rotate-cw" onSelect={() => html.reload()}>{t('conv.html.reload')}</DropdownMenuItem>}
                {hasCopy && <DropdownMenuItem icon="copy" onSelect={() => {
                  void copyToClipboard(copyText).then(ok => showFeedback(t(ok ? 'common.copied' : 'conv.message.copyFailed'), ok ? 'success' : 'error'))
                }}>{t('common.copy')}</DropdownMenuItem>}
                <DropdownMenuItem icon="download" onSelect={() => void handleDownload()}>{downloadTitle}</DropdownMenuItem>
              </>}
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
      {!html && hasCopy ? <CopyButton text={copyText} label={t('common.copy')} responsiveLabel className="btn btn-secondary btn-sm" /> : null}
      {onReferenceToComposer !== undefined ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="corner-down-left" size={12} />}
          data-preview-reference="true"
          draggable={onDragStartSource !== undefined}
          onDragStart={onDragStartSource}
          onClick={onReferenceToComposer}
          title={t('conv.preview.referenceInComposerTitle')}
          aria-label={t('conv.preview.referenceInComposer')}
        >
          <span className="pane-action-label">{t('conv.preview.referenceInComposer')}</span>
        </Button>
      ) : null}
      {!html && <Button variant="secondary" size="sm" icon={<HelmxIcon name="download" size={12} />} onClick={() => void handleDownload()} title={downloadTitle} aria-label={t('common.download')}>
        <span className="pane-action-label">{t('common.download')}</span>
      </Button>}
      {hostNavigation.trailing}
    </>
  )

  const askSelected = onAskSelection && (() => {
    const snap = selectionAsk.data
    selectionAsk.clear(true)
    if (snap !== null) onAskSelection(snap)
  })
  const bodyNode = (
    <>
      {visibleFeedback ? (
        <StatusCallout tone={visibleFeedback.tone === 'error' ? 'err' : visibleFeedback.tone === 'warning' ? 'warn' : visibleFeedback.tone === 'success' ? 'ok' : 'info'}
          role={visibleFeedback.tone === 'error' ? 'alert' : 'status'} breakWord>
          {visibleFeedback.message}{visibleFeedback.body ? ` ${visibleFeedback.body}` : ''}
        </StatusCallout>
      ) : null}
      <div
        className={!modal ? 'preview-modal-body preview-surface-body' : 'preview-modal-body'}
        data-html-preview={htmlStage ? true : undefined}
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
              <Button variant="secondary" size="sm" icon="rotate-cw" pending={preview.refreshing} onClick={() => void handleRefresh()}>{t('common.retry')}</Button>
            </div>
          </Callout>
        ) : null}
        {preview.state.phase === 'loaded' ? (
          <MarkdownNoticeContext.Provider value={surface === 'modal' ? showMarkdownNotice : null}>
            {htmlStage ?? <FilePreviewBody
              {...preview}
              {...(html ? { text: copyText, textState: 'idle', isTextLike: true } as const : {})}
              blobUrl={preview.state.blobUrl}
              imageControls={{ ...reader.zoom, onScaleChange: (scale) => reader.setZoom((current) => ({ ...current, scale })), onOffsetChange: (offset) => reader.setZoom((current) => ({ ...current, offset })) }}
              conversationId={conversationId}
              showLineNumbers={copyText !== null}
              highlightLines={html?.nested ? undefined : highlightLines}
              active={active}
              hideCodeHeader
              wrapCode={codeWrapped}
              onLineClick={html?.nested ? undefined : onLineClick}
            />}
          </MarkdownNoticeContext.Provider>
        ) : null}
      </div>
      {conversationId !== undefined ? showInlineFeedback && loaded && (
        <ConversationSelectionBar key={`${feedbackKey}/${preview.view}`} conversationId={conversationId} isSplit={!modal}
          text={selectionAsk.text} placement={selectionAsk.placement} anchorRect={selectionAsk.anchorRect}
          clear={selectionAsk.clear} onAskSelection={askSelected} onNavigate={modal?.onClose} />
      ) : onAskSelection !== undefined ? (
        <SelectionAskBar
          open={selectionAsk.open}
          selectionText={selectionAsk.text}
          placement={selectionAsk.placement}
          anchorRect={selectionAsk.anchorRect}
          active={active}
          onAskSelection={askSelected}
          onDismiss={() => selectionAsk.clear(true)}
        />
      ) : null}
    </>
  )

  if (modal) {
    const showToolbar = (file && preview.isTextLike) || !!html || modeNode !== undefined || hasCopy
    const toggleToolbar = htmlStage && <IconButton size="sm" icon={hideToolbar ? 'eye' : 'eye-off'} label={t(hideToolbar ? 'conv.html.show' : 'conv.html.hide')} onClick={() => setHideToolbar(hidden => !hidden)} />
    return (
      <div className="preview-key-scope" onKeyDown={handleKeys}>
        <ModalDialog
          open
          dockable
          allowDock={false}
          closeWatcher={false}
          {...modal}
          windowTitle={title}
          onWindowModeChange={(mode) => {
            setWindowMode(mode)
            if ('handleWindowModeChange' in preview) preview.handleWindowModeChange(mode)
            else modal.onWindowModeChange?.(mode)
          }}
          size={isMobile ? 'fullscreen' : 'lg'}
          flushBody
          icon="file-text"
          title={<span className="preview-modal-title" title={titleWithSize}>{title}</span>}
          titleExtra={compactHtml ? <span className="html-preview-navigation">{sequence}{toggleToolbar}</span> : showToolbar ? undefined : headerBadges}
          headerActions={compactHtml ? undefined : (
            <>
              {history.back || history.forward ? (
                <span className="preview-sequence">
                  <IconButton size="sm" icon="arrow-left" label={t('conv.preview.back')} disabled={!history.back} onClick={history.back} />
                  <IconButton size="sm" icon="arrow-right" label={t('conv.preview.forward')} disabled={!history.forward} onClick={history.forward} />
                </span>
              ) : null}
              {sequence}
              {toggleToolbar}
              {showToolbar ? null : actionsNode}
              <IconButton size="sm" icon="panel-right" label={t('conv.preview.pin')} title={t('conv.preview.pin')} onClick={reader.pin} />
            </>
          )}
          toolbar={showToolbar && !(htmlStage && hideToolbar) ? <PaneToolbar surface="transparent" border="none" aria-label={t('conv.artifact.toolbarAria')} start={modeNode} meta={headerBadges} actions={actionsNode} /> : undefined}
          closeLabel={t('conv.artifact.closeAria')}
          className="preview-modal"
          aria-label={file ? t('conv.workspaceFile.previewAria', { path: title }) : t('conv.artifact.previewAria', { name })}
        >
          {bodyNode}
        </ModalDialog>
      </div>
    )
  }

  const hasHeaderBadges = headerBadges !== undefined && headerBadges !== null && typeof headerBadges !== 'boolean'
  const metaNode =
    file || hasHeaderBadges ? (
      <>
        {file ? (
          <span className="preview-surface-path mono" title={titleWithSize} draggable={onDragStartSource !== undefined} onDragStart={onDragStartSource}>{title}</span>
        ) : null}
        {hasHeaderBadges ? headerBadges : null}
      </>
    ) : undefined

  return (
    <div onKeyDown={handleKeys} className="helmx-pane preview-surface-pane" data-preview-surface={file ? 'file' : 'artifact'}>
      <PaneToolbar
        density="compact" className="preview-surface-toolbar" aria-label={title}
        start={hostNavigation.leading !== undefined ? <>{hostNavigation.leading}{modeNode}</> : modeNode}
        meta={metaNode}
        actions={actionsNode}
      />
      {bodyNode}
    </div>
  )
}
