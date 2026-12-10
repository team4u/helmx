import { useMemo, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import type { ModalWindowMode } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { PreviewModalShell } from './PreviewModalShell.js'
import { PreviewMarkdownControls } from './PreviewSurfaceShell.js'
import { useArtifactPreview } from './preview-modal/use-artifact-preview.js'

export interface ArtifactPreviewModalProps {
  artifactId: string
  conversationId?: number
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  /** 强制内联渲染（跳过 body portal；node 测试环境 Radix portal 不可用时用）。 */
  inline?: boolean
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
      surface: 'modal',
    }),
    [artifactId, conversationId, preview.name, preview.mime, preview.markdown, preview.state.phase, preview.textState],
  )

  return (
    <PreviewModalShell
      title={preview.name}
      ariaLabel={t('conv.artifact.previewAria', { name: preview.name })}
      windowId={windowId}
      onWindowModeChange={onWindowModeChange}
      inline={inline}
      onClose={onClose}
      onDownload={preview.download}
      onRetry={preview.retry}
      retrying={preview.refreshing}
      state={preview.state}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.artifact.loadFailed', { message: preview.state.message })
          : ''
      }
      copyText={preview.markdown ? preview.text : undefined}
      preferToolbar={preview.markdown}
      modalBodyRef={preview.modalBodyRef}
      toolbarSlotProps={toolbarSlotProps}
      toolbarStart={
        preview.markdown ? (
          <PreviewMarkdownControls
            markdown={preview.markdown}
            view={preview.view}
            onViewChange={preview.setView}
            text={preview.text}
            outlineCount={preview.markdownOutline.length}
            activeHeadingIndex={preview.activeMarkdownHeading}
            onSelectHeading={preview.jumpToMarkdownHeading}
          />
        ) : undefined
      }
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
    </PreviewModalShell>
  )
}
