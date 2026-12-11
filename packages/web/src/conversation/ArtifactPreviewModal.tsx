import type { ReactNode } from 'react'
import { ArtifactPreview } from './ArtifactPreviewSurface.js'
import type { PreviewModalChromeOptions } from './PreviewShell.js'

export interface ArtifactPreviewModalProps extends PreviewModalChromeOptions {
  artifactId: string
  conversationId?: number
}

/**
 * 产物预览弹窗：宿主默认渲染（图片 / 音视频 / PDF / Markdown / 代码高亮 / 纯文本），
 * 文本仅解码 ≤1MiB（超限显式说明，不截断伪装），ObjectURL 及时回收。
 */
export function ArtifactPreviewModal({
  artifactId,
  conversationId,
  windowId,
  onWindowModeChange,
  onClose,
  inline,
}: ArtifactPreviewModalProps): ReactNode {
  return (
    <ArtifactPreview
      artifactId={artifactId}
      conversationId={conversationId}
      modal={{ windowId, onWindowModeChange, onClose, inline }}
    />
  )
}
