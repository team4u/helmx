import type { MouseEvent, ReactNode, RefObject } from 'react'
import { Callout, type ZoomPanStageProps } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { MAX_PREVIEW_TEXT_BYTES } from './artifact-preview-text.js'
import { CodeBlockView, MarkdownView } from './MarkdownView.js'
import { ImagePreviewStage } from './ImageLightboxModal.js'
import type { FilePreviewTextState } from './preview-blob-hooks.js'
import type { CodeLineRange } from './syntax-code-model.js'

type ImageControls = Pick<ZoomPanStageProps, 'scale' | 'offset' | 'onScaleChange' | 'onOffsetChange'>

export interface FilePreviewBodyProps {
  imageControls?: ImageControls
  onPlaybackChange?: (media: HTMLMediaElement) => void
  name: string; mime: string; blobUrl: string; text: string | null; textState: FilePreviewTextState
  isTextLike: boolean; markdown: boolean; view: 'rich' | 'source'; language: string
  conversationId?: number; workspaceBaseDir?: string; markdownPreviewRef: RefObject<HTMLDivElement | null>
  showLineNumbers?: boolean; highlightLines?: CodeLineRange
  hideCodeHeader?: boolean; wrapCode?: boolean
  onLineClick?: (line: number, shiftKey: boolean) => void
}

export function isCodePreviewActive(opts: {
  mime: string; isTextLike: boolean; textState: FilePreviewTextState; markdown: boolean; view: 'rich' | 'source'; text: string | null
}): boolean {
  if (opts.mime.startsWith('image/') || opts.mime.startsWith('audio/') || opts.mime.startsWith('video/') || opts.mime === 'application/pdf') return false
  return opts.isTextLike && opts.textState !== 'binary' && opts.textState !== 'exceeded' && !(opts.markdown && opts.view === 'rich' && opts.text !== null)
}

export function FilePreviewBody({
  name, mime, blobUrl, imageControls, onPlaybackChange, text, textState, isTextLike, markdown, view, language,
  conversationId, workspaceBaseDir, markdownPreviewRef, showLineNumbers, highlightLines,
  hideCodeHeader = true, wrapCode, onLineClick,
}: FilePreviewBodyProps): ReactNode {
  const { t } = useWebLocale()
  const isImage = mime.startsWith('image/')
  const isAudio = mime.startsWith('audio/')
  const isVideo = mime.startsWith('video/')
  const isPdf = mime === 'application/pdf'
  if (isImage) return <ImagePreviewStage controls={imageControls} src={blobUrl} alt={name} allowUpscale={mime === 'image/svg+xml'} />
  // eslint-disable-next-line jsx-a11y/media-has-caption
  if (isAudio) return <audio controls src={blobUrl} className="preview-modal-audio" onTimeUpdate={(event) => onPlaybackChange?.(event.currentTarget)} />
  if (isVideo) return <video controls src={blobUrl} className="preview-modal-video" onTimeUpdate={(event) => onPlaybackChange?.(event.currentTarget)} />
  if (isPdf) return <iframe src={blobUrl} title={name} className="preview-modal-pdf" />
  if (!isTextLike || textState === 'binary') return <Callout tone="info">{t('conv.artifact.noInlinePreview')}</Callout>
  if (textState === 'exceeded') return <Callout tone="info">{t('conv.artifact.textExceededDefault', { limit: formatBytes(MAX_PREVIEW_TEXT_BYTES) })}</Callout>
  if (markdown && view === 'rich' && text !== null) {
    return (
      <div ref={markdownPreviewRef} className="artifact-markdown-preview">
        <MarkdownView sourcePositions text={text} conversationId={conversationId} workspaceBaseDir={workspaceBaseDir} />
      </div>
    )
  }

  const handleCodeClick = onLineClick !== undefined
    ? (event: MouseEvent<HTMLDivElement>) => {
        if (((event.currentTarget.ownerDocument.getSelection?.() ?? window.getSelection?.())?.toString().trim() ?? '') !== '') return
        const lineNumEl = event.target instanceof Element ? event.target.closest('.code-line-num') : null
        const rawLine = lineNumEl?.closest('[data-line]')?.getAttribute('data-line')
        if (rawLine && /^\d+$/.test(rawLine)) onLineClick(Number(rawLine), event.shiftKey)
      }
    : undefined

  return (
    <div className="preview-modal-code" data-line-clickable={onLineClick !== undefined ? 'true' : undefined} onClick={handleCodeClick}>
      <CodeBlockView code={text ?? t('conv.artifact.readingText')} language={language} showLineNumbers={showLineNumbers} highlightLines={highlightLines} hideHeader={hideCodeHeader} wrap={wrapCode} />
    </div>
  )
}
