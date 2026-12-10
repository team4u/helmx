import { useMemo, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { PreviewSurfaceShell } from './PreviewSurfaceShell.js'
import { useArtifactPreview } from './preview-modal/use-artifact-preview.js'

export interface ArtifactPreviewSurfaceProps {
  artifactId: string
  conversationId?: number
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

  const toolbarSlotProps = useMemo<PreviewToolbarSlotProps>(
    () => ({
      source: {
        kind: 'artifact',
        artifactId,
        ...(conversationId !== undefined ? { conversationId } : {}),
      },
      name: preview.name,
      mime: preview.mime,
      markdown: preview.markdown,
      loaded: preview.state.phase === 'loaded',
      textExceeded: preview.textState === 'exceeded',
      surface: 'surface',
    }),
    [artifactId, conversationId, preview.name, preview.mime, preview.markdown, preview.state.phase, preview.textState],
  )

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
      toolbarSlotProps={toolbarSlotProps}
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
