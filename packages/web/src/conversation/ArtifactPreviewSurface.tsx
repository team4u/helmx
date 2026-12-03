import type { ReactNode } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { PreviewSurfaceShell } from './PreviewSurfaceShell.js'
import { useArtifactPreview } from './preview-modal/use-artifact-preview.js'

export interface ArtifactPreviewSurfaceProps {
  artifactId: string
  conversationId?: number
  active?: boolean
}

/**
 * Modal-free embedded right-stage preview surface for conversation artifacts.
 * Shares blob loading, metadata lookup, MIME fallback, text decoding, outline sync,
 * and browser download logic with `ArtifactPreviewModal` via `useArtifactPreview`.
 */
export function ArtifactPreviewSurface({
  artifactId,
  conversationId,
}: ArtifactPreviewSurfaceProps): ReactNode {
  const { t } = useWebLocale()
  const preview = useArtifactPreview({ artifactId, conversationId })

  return (
    <PreviewSurfaceShell
      surfaceKind="artifact"
      title={preview.name}
      state={preview.state}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.artifact.loadFailed', { message: preview.state.message })
          : ''
      }
      copyText={preview.text}
      onDownload={preview.download}
      onRetry={preview.retry}
      retrying={preview.refreshing}
      modalBodyRef={preview.modalBodyRef}
      markdownControls={{
        markdown: preview.markdown,
        view: preview.view,
        onViewChange: preview.setView,
        text: preview.text,
        outlineCount: preview.markdownOutline.length,
        activeHeadingIndex: preview.activeMarkdownHeading,
        onSelectHeading: preview.jumpToMarkdownHeading,
      }}
    >
      {preview.state.phase === 'loaded' ? (
        <FilePreviewBody
          name={preview.name}
          mime={preview.mime}
          blobUrl={preview.state.blobUrl}
          text={preview.text}
          textState={preview.textState}
          isTextLike={preview.isTextLike}
          markdown={preview.markdown}
          view={preview.view}
          language={preview.language}
          conversationId={conversationId}
          markdownPreviewRef={preview.markdownPreviewRef}
          showLineNumbers={preview.text !== null}
        />
      ) : null}
    </PreviewSurfaceShell>
  )
}
