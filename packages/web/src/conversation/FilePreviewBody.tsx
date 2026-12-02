import type { ReactNode, RefObject } from 'react'
import { Callout, ZoomPanStage } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { MAX_PREVIEW_TEXT_BYTES } from './artifact-preview-text.js'
import { extractMarkdownFrontmatter } from './markdown-frontmatter-model.js'
import { MarkdownFrontmatterCard } from './MarkdownFrontmatterCard.js'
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
}: FilePreviewBodyProps): ReactNode {
  const { t } = useWebLocale()
  const isImage = mime.startsWith('image/')
  const isAudio = mime.startsWith('audio/')
  const isVideo = mime.startsWith('video/')
  const isPdf = mime === 'application/pdf'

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
    const frontmatter = extractMarkdownFrontmatter(text)
    const bodyText = frontmatter !== null ? frontmatter.body : text
    return (
      <div ref={markdownPreviewRef} className="artifact-markdown-preview">
        {frontmatter !== null && frontmatter.fields.length > 0 ? (
          <MarkdownFrontmatterCard
            fields={frontmatter.fields}
            title={t('conv.preview.metadataHeading')}
          />
        ) : null}
        {bodyText !== '' || frontmatter === null ? (
          <MarkdownView
            text={bodyText}
            conversationId={conversationId}
            workspaceBaseDir={workspaceBaseDir}
          />
        ) : null}
      </div>
    )
  }
  return (
    <div className="preview-modal-code">
      <CodeBlockView
        code={text ?? t('conv.artifact.readingText')}
        language={language}
        showLineNumbers={showLineNumbers}
        highlightLines={highlightLines}
      />
    </div>
  )
}
