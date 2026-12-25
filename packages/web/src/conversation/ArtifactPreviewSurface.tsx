import { useCallback, useContext, useMemo, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, usePrimaryTarget } from '../lib/store-context.js'
import { usePreviewComposer } from './use-preview-composer.js'
import { PreviewShell, type PreviewModalChromeOptions, type PreviewPresentation } from './PreviewShell.js'
import { useArtifactPreview } from './preview-blob-hooks.js'
import {
  buildArtifactTextReference,
  isArtifactLineageAuthorized,
  writeArtifactDragData,
} from './preview-selection-model.js'

export interface ArtifactPreviewSurfaceProps { artifactId: string; conversationId?: number; active?: boolean }
export interface ArtifactPreviewProps extends ArtifactPreviewSurfaceProps { modal?: PreviewModalChromeOptions }

export function ArtifactPreview({ artifactId, conversationId, active, modal }: ArtifactPreviewProps): ReactNode {
  const { t } = useWebLocale()
  const conversations = useConversations()
  const primaryTarget = usePrimaryTarget()
  const preview = useArtifactPreview({ artifactId, conversationId })

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({ kind: 'artifact', artifactId, ...(conversationId !== undefined ? { conversationId } : {}) }),
    [artifactId, conversationId],
  )
  const presentation: PreviewPresentation = modal !== undefined
    ? { kind: 'modal', ariaLabel: t('conv.artifact.previewAria', { name: preview.name }), ...modal, preferToolbar: preview.markdown }
    : { kind: 'surface', surfaceKind: 'artifact' }

  const paneId = useContext(PaneShortcutContext)
  const targetConvId = !paneId && primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : (conversationId ?? preview.meta?.conversationId)
  const reference = useCallback(() => {
    const m = preview.meta
    if (m && targetConvId !== undefined && isArtifactLineageAuthorized(conversations, targetConvId, m.conversationId)) {
      return { attachments: [{ artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, sourceConversationId: m.conversationId }] }
    }
    return { fallback: buildArtifactTextReference(artifactId, preview.name) }
  }, [preview.meta, preview.name, targetConvId, conversations, artifactId])
  const composer = usePreviewComposer({
    conversationId: targetConvId !== undefined && targetConvId > 0 ? targetConvId : undefined,
    onClose: modal?.onClose, reference, title: preview.name, language: preview.language,
    isCode: preview.isTextLike && (!preview.markdown || preview.view === 'source'),
  })

  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const m = preview.meta
    if (m !== undefined) writeArtifactDragData(event.dataTransfer, { artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, conversationId: m.conversationId })
  }, [preview.meta])

  return (
    <PreviewShell
      document={{ kind: 'artifact-preview', artifactId, conversationId }}
      presentation={presentation}
      preview={preview}
      title={preview.name}
      name={preview.name}
      source={source}
      conversationId={conversationId}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={preview.state.phase === 'error' ? t('conv.artifact.loadFailed', { message: preview.state.message }) : ''}
      copyText={preview.text}
      onRetry={preview.retry}
      active={active}
      {...composer}
      onDragStartSource={preview.meta !== undefined ? handleDragStart : undefined}
    />
  )
}

export function ArtifactPreviewSurface(props: ArtifactPreviewSurfaceProps): ReactNode {
  return <ArtifactPreview {...props} />
}
