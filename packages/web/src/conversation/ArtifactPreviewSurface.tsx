import { useMemo, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  PreviewShell,
  type PreviewModalChromeOptions,
  type PreviewPresentation,
} from './PreviewShell.js'
import { useArtifactPreview } from './preview-modal/use-artifact-preview.js'

export interface ArtifactPreviewSurfaceProps {
  artifactId: string
  conversationId?: number
}

export interface ArtifactPreviewProps extends ArtifactPreviewSurfaceProps {
  modal?: PreviewModalChromeOptions
}

/**
 * Shared artifact preview tree rendered either as a dockable modal
 * (`ArtifactPreviewModal`) or an embedded right-stage surface (`ArtifactPreviewSurface`).
 */
export function ArtifactPreview({
  artifactId,
  conversationId,
  modal,
}: ArtifactPreviewProps): ReactNode {
  const { t } = useWebLocale()
  const preview = useArtifactPreview({ artifactId, conversationId })

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({
      kind: 'artifact',
      artifactId,
      ...(conversationId !== undefined ? { conversationId } : {}),
    }),
    [artifactId, conversationId],
  )

  const presentation: PreviewPresentation =
    modal !== undefined
      ? {
          kind: 'modal',
          ariaLabel: t('conv.artifact.previewAria', { name: preview.name }),
          windowId: modal.windowId,
          onWindowModeChange: modal.onWindowModeChange,
          inline: modal.inline,
          onClose: modal.onClose,
          preferToolbar: preview.markdown,
        }
      : { kind: 'surface', surfaceKind: 'artifact' }

  return (
    <PreviewShell
      presentation={presentation}
      preview={preview}
      title={preview.name}
      name={preview.name}
      source={source}
      conversationId={conversationId}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.artifact.loadFailed', { message: preview.state.message })
          : ''
      }
      // Non-Markdown artifacts keep modal chrome toolbar-free without a copy button,
      // while embedded surfaces always offer copy for decoded text artifacts.
      copyText={modal !== undefined ? (preview.markdown ? preview.text : undefined) : preview.text}
      onRetry={preview.retry}
    />
  )
}

/** Modal-free embedded right-stage preview surface for conversation artifacts. */
export function ArtifactPreviewSurface(props: ArtifactPreviewSurfaceProps): ReactNode {
  return <ArtifactPreview {...props} />
}
