import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { Callout, ZoomPanStage } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { MAX_PREVIEW_TEXT_BYTES } from './artifact-preview-text.js'
import { CodeBlockView, MarkdownView } from './MarkdownView.js'
import type { CodeLineRange } from './syntax-code-model.js'
import type { FilePreviewTextState } from './use-file-preview.js'
import { useImageNaturalSize } from './use-image-natural-size.js'

export interface FilePreviewBodyProps {
  name: string
  mime: string
  blobUrl: string
  text: string | null
  textState: FilePreviewTextState
  isTextLike: boolean
  markdown: boolean
  view: 'rich' | 'source'
  language: string
  conversationId?: number
  workspaceBaseDir?: string
  markdownPreviewRef: RefObject<HTMLDivElement | null>
  showLineNumbers?: boolean
  highlightLines?: CodeLineRange
  active?: boolean
  onLineClick?: (line: number, shiftKey: boolean) => void
}

function ImagePreviewStage({
  blobUrl,
  name,
  mime,
}: {
  blobUrl: string
  name: string
  mime: string
}): ReactNode {
  const { t } = useWebLocale()
  const { imgRef, naturalSize, onImageLoad } = useImageNaturalSize(blobUrl)

  return (
    <ZoomPanStage
      className="preview-modal-image-stage"
      intrinsicSize={naturalSize}
      allowUpscale={mime === 'image/svg+xml'}
      doubleTapToggleZoom
      showControls
      enableKeyboardShortcuts
      resetKey={blobUrl}
      controlsLabels={{
        zoomIn: t('conv.preview.zoomIn'),
        zoomOut: t('conv.preview.zoomOut'),
        reset: t('conv.preview.zoomReset'),
      }}
    >
      <img
        ref={imgRef}
        src={blobUrl}
        alt={name}
        className="preview-modal-image"
        draggable={false}
        onLoad={onImageLoad}
      />
    </ZoomPanStage>
  )
}

/**
 * Shared default preview body for images, audio, video, PDF, rich Markdown,
 * and syntax-highlighted source code.
 */
export function FilePreviewBody({
  name,
  mime,
  blobUrl,
  text,
  textState,
  isTextLike,
  markdown,
  view,
  language,
  conversationId,
  workspaceBaseDir,
  markdownPreviewRef,
  showLineNumbers,
  highlightLines,
  active = true,
  onLineClick,
}: FilePreviewBodyProps): ReactNode {
  const { t } = useWebLocale()
  const codeWrapRef = useRef<HTMLDivElement | null>(null)
  const isImage = mime.startsWith('image/')
  const isAudio = mime.startsWith('audio/')
  const isVideo = mime.startsWith('video/')
  const isPdf = mime === 'application/pdf'
  const showCodeView =
    !isImage &&
    !isAudio &&
    !isVideo &&
    !isPdf &&
    isTextLike &&
    textState !== 'binary' &&
    textState !== 'exceeded' &&
    !(markdown && view === 'rich' && text !== null)

  useEffect(() => {
    if (!active || !showCodeView || highlightLines === undefined) return
    const container = codeWrapRef.current
    if (container === null) return
    const target =
      container.querySelector<HTMLElement>(`[data-line="${highlightLines.start}"]`) ??
      container.querySelector<HTMLElement>('[data-highlighted="true"]')
    if (target !== null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center' })
    }
  }, [active, showCodeView, highlightLines?.start, highlightLines?.end, text, view])

  if (isImage) {
    return <ImagePreviewStage blobUrl={blobUrl} name={name} mime={mime} />
  }
  if (isAudio) {
    // eslint-disable-next-line jsx-a11y/media-has-caption
    return <audio controls src={blobUrl} className="preview-modal-audio" />
  }
  if (isVideo) {
    return <video controls src={blobUrl} className="preview-modal-video" />
  }
  if (isPdf) {
    return <iframe src={blobUrl} title={name} className="preview-modal-pdf" />
  }
  if (!isTextLike || textState === 'binary') {
    return <Callout tone="info">{t('conv.artifact.noInlinePreview')}</Callout>
  }
  if (textState === 'exceeded') {
    return (
      <Callout tone="info">
        {t('conv.artifact.textExceededDefault', { limit: formatBytes(MAX_PREVIEW_TEXT_BYTES) })}
      </Callout>
    )
  }
  if (markdown && view === 'rich' && text !== null) {
    return (
      <div ref={markdownPreviewRef} className="artifact-markdown-preview">
        <MarkdownView
          text={text}
          conversationId={conversationId}
          workspaceBaseDir={workspaceBaseDir}
        />
      </div>
    )
  }

  const handleCodeClick =
    onLineClick !== undefined
      ? (event: MouseEvent<HTMLDivElement>) => {
          const selText =
            (event.currentTarget.ownerDocument.getSelection?.() ?? window.getSelection?.())?.toString().trim() ?? ''
          if (selText !== '') return
          const target = event.target instanceof Element ? event.target : null
          if (target === null) return
          const lineNumEl = target.closest('.code-line-num')
          if (lineNumEl === null) return
          const lineRow = lineNumEl.closest('[data-line]')
          const rawLine = lineRow?.getAttribute('data-line')
          if (rawLine === null || rawLine === undefined || !/^\d+$/.test(rawLine)) return
          onLineClick(Number(rawLine), event.shiftKey)
        }
      : undefined

  return (
    <div
      ref={codeWrapRef}
      className="preview-modal-code"
      data-line-clickable={onLineClick !== undefined ? 'true' : undefined}
      onClick={handleCodeClick}
    >
      <CodeBlockView
        code={text ?? t('conv.artifact.readingText')}
        language={language}
        showLineNumbers={showLineNumbers}
        highlightLines={highlightLines}
      />
    </div>
  )
}
