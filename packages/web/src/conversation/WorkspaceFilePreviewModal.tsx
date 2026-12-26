import { useState, type ReactNode } from 'react'
import type { PreviewModalChromeOptions } from './PreviewShell.js'
import { WorkspaceFilePreview } from './WorkspaceFileSurface.js'

export interface WorkspaceFilePreviewModalProps extends PreviewModalChromeOptions {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
}

export function WorkspaceFilePreviewModal({
  conversationId, path, startLine, endLine, ...modal
}: WorkspaceFilePreviewModalProps): ReactNode {
  const [suspended, setSuspended] = useState(false)
  const chrome = { suspended, onSuspendedChange: setSuspended, ...modal }
  return <WorkspaceFilePreview conversationId={conversationId} path={path} startLine={startLine} endLine={endLine}
    active={!chrome.suspended} modal={chrome} />
}
