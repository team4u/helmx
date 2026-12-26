import { useState, type ReactNode } from 'react'
import { ArtifactPreview } from './ArtifactPreviewSurface.js'
import type { PreviewModalChromeOptions } from './PreviewShell.js'

export interface ArtifactPreviewModalProps extends PreviewModalChromeOptions {
  artifactId: string
  conversationId?: number
}

export function ArtifactPreviewModal({
  artifactId, conversationId, ...modal
}: ArtifactPreviewModalProps): ReactNode {
  const [suspended, setSuspended] = useState(false)
  const chrome = { suspended, onSuspendedChange: setSuspended, ...modal }
  return <ArtifactPreview artifactId={artifactId} conversationId={conversationId}
    active={!chrome.suspended} modal={chrome} />
}
