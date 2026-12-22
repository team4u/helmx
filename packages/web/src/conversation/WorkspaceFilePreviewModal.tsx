import type { ReactNode } from 'react'
import type { PreviewModalChromeOptions } from './PreviewShell.js'
import { WorkspaceFilePreview } from './WorkspaceFileSurface.js'

export interface WorkspaceFilePreviewModalProps extends PreviewModalChromeOptions {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
}

export function WorkspaceFilePreviewModal({
  conversationId, path, startLine, endLine, windowId, onWindowModeChange, onClose, onCloseAutoFocus, inline,
}: WorkspaceFilePreviewModalProps): ReactNode {
  return <WorkspaceFilePreview conversationId={conversationId} path={path} startLine={startLine} endLine={endLine} modal={{ windowId, onWindowModeChange, onClose, onCloseAutoFocus, inline }} />
}
