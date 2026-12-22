import type { ReactNode } from 'react'
import { ArtifactPreview } from './ArtifactPreviewSurface.js'
import type { PreviewModalChromeOptions } from './PreviewShell.js'

export interface ArtifactPreviewModalProps extends PreviewModalChromeOptions {
  artifactId: string
  conversationId?: number
}

export function ArtifactPreviewModal({
  artifactId, conversationId, windowId, onWindowModeChange, onClose, onCloseAutoFocus, inline,
}: ArtifactPreviewModalProps): ReactNode {
  return <ArtifactPreview artifactId={artifactId} conversationId={conversationId} modal={{ windowId, onWindowModeChange, onClose, onCloseAutoFocus, inline }} />
}
