import { useCallback, useContext, type DragEvent, type ReactNode } from 'react'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { usePrimaryTarget } from '../lib/store-context.js'
import { useConversationLineage } from '../lib/store/use-retained-conversation-summaries.js'
import { usePreviewComposer } from './use-preview-composer.js'
import { PreviewShell, type PreviewModalChromeOptions } from './PreviewShell.js'
import { useArtifactPreview } from './preview-blob-hooks.js'
import {
  buildArtifactTextReference,
  isArtifactLineageAuthorized,
  writeArtifactDragData,
} from './preview-selection-model.js'

export interface ArtifactPreviewSurfaceProps { artifactId: string; conversationId?: number; active?: boolean }
export interface ArtifactPreviewProps extends ArtifactPreviewSurfaceProps { modal?: PreviewModalChromeOptions }

export function ArtifactPreview({ artifactId, conversationId, active, modal }: ArtifactPreviewProps): ReactNode {
  const primaryTarget = usePrimaryTarget()
  const preview = useArtifactPreview({ artifactId, conversationId })

  const paneId = useContext(PaneShortcutContext)
  const targetConvId = !paneId && primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : (conversationId ?? preview.meta?.conversationId)
  const conversations = useConversationLineage(targetConvId)
  const reference = useCallback(() => {
    const m = preview.meta
    if (m && targetConvId !== undefined && isArtifactLineageAuthorized(conversations, targetConvId, m.conversationId)) {
      return { attachments: [{ artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, sourceConversationId: m.conversationId }] }
    }
    return { fallback: buildArtifactTextReference(artifactId, preview.name) }
  }, [preview.meta, preview.name, targetConvId, conversations, artifactId])
  const composer = usePreviewComposer({
    conversationId: targetConvId !== undefined && targetConvId > 0 ? targetConvId : undefined,
    onClose: modal?.onClose, reference, title: preview.name, artifactId, sourceConversationId: preview.meta?.conversationId ?? conversationId,
  })

  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const m = preview.meta
    if (m !== undefined) writeArtifactDragData(event.dataTransfer, { artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, conversationId: m.conversationId })
  }, [preview.meta])

  return (
    <PreviewShell
      preview={preview}
      modal={modal}
      active={active}
      {...composer}
      onDragStartSource={preview.meta !== undefined ? handleDragStart : undefined}
    />
  )
}

export const ArtifactPreviewSurface = ArtifactPreview
