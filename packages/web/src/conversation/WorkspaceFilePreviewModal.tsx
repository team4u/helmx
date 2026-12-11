import type { ReactNode } from 'react'
import type { PreviewModalChromeOptions } from './PreviewShell.js'
import { WorkspaceFilePreview } from './WorkspaceFileSurface.js'

export interface WorkspaceFilePreviewModalProps extends PreviewModalChromeOptions {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
}

/**
 * Workspace file preview modal: loads `/api/conversations/:id/files/content`
 * and renders media, rich Markdown (with recursive `workspaceBaseDir`), or
 * syntax-highlighted source with optional `#L<start>(-L<end>)` line highlight.
 * Supports silent stale-while-revalidate refresh on focus, restore from
 * minimize, conversation turn settlement, and explicit manual refresh.
 */
export function WorkspaceFilePreviewModal({
  conversationId,
  path,
  startLine,
  endLine,
  windowId,
  onWindowModeChange,
  onClose,
  inline,
}: WorkspaceFilePreviewModalProps): ReactNode {
  return (
    <WorkspaceFilePreview
      conversationId={conversationId}
      path={path}
      startLine={startLine}
      endLine={endLine}
      modal={{ windowId, onWindowModeChange, onClose, inline }}
    />
  )
}
