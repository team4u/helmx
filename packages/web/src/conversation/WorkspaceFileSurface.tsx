import { useMemo, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Badge, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { PreviewSurfaceShell } from './PreviewSurfaceShell.js'
import { useWorkspaceFilePreview } from './preview-modal/use-workspace-file-preview.js'

export interface WorkspaceFileSurfaceProps {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
  active?: boolean
}

/**
 * Modal-free embedded right-stage preview surface for workspace files.
 * Shares state, revalidation, decoding, outline tracking, and download logic
 * with `WorkspaceFilePreviewModal` via `useWorkspaceFilePreview`.
 */
export function WorkspaceFileSurface({
  conversationId,
  path,
  startLine,
  endLine,
  active,
}: WorkspaceFileSurfaceProps): ReactNode {
  const { t } = useWebLocale()
  const preview = useWorkspaceFilePreview({
    conversationId,
    path,
    startLine,
    endLine,
    active,
  })

  const toolbarSlotProps = useMemo<PreviewToolbarSlotProps>(
    () => ({
      source: {
        kind: 'workspace-file',
        conversationId,
        path,
        ...(preview.resolvedPath !== undefined ? { resolvedPath: preview.resolvedPath } : {}),
        ...(preview.nodeId !== undefined ? { nodeId: preview.nodeId } : {}),
      },
      name: preview.fileName,
      mime: preview.mime,
      markdown: preview.markdown,
      loaded: preview.state.phase === 'loaded',
      textExceeded: preview.textState === 'exceeded',
      surface: 'surface',
    }),
    [
      conversationId,
      path,
      preview.resolvedPath,
      preview.nodeId,
      preview.fileName,
      preview.mime,
      preview.markdown,
      preview.state.phase,
      preview.textState,
    ],
  )

  return (
    <PreviewSurfaceShell
      surfaceKind="file"
      title={path}
      state={preview.state}
      loadingLabel={t('conv.workspaceFile.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.workspaceFile.loadFailed', { message: preview.state.message })
          : ''
      }
      copyText={preview.text}
      onDownload={preview.download}
      onRetry={preview.handleManualRefresh}
      retrying={preview.refreshing}
      modalBodyRef={preview.modalBodyRef}
      toolbarSlotProps={toolbarSlotProps}
      markdownControls={{
        markdown: preview.markdown,
        view: preview.view,
        onViewChange: preview.setView,
        text: preview.text,
        outlineCount: preview.markdownOutline.length,
        activeHeadingIndex: preview.activeMarkdownHeading,
        onSelectHeading: preview.jumpToMarkdownHeading,
      }}
      headerBadges={
        !preview.insideCwd ||
        (preview.nodeId !== undefined && preview.nodeId !== 'local') ||
        preview.lineBadge !== null ||
        preview.staleVisible ? (
          <>
            {!preview.insideCwd ? (
              <Badge tone="warn" title={preview.resolvedPath ?? path}>
                {t('conv.workspaceFile.outsideCwdBadge')}
              </Badge>
            ) : null}
            {preview.nodeId !== undefined && preview.nodeId !== 'local' ? (
              <Badge tone="neutral" mono>
                {preview.nodeId}
              </Badge>
            ) : null}
            {preview.lineBadge !== null ? (
              <Badge tone="neutral" mono className="tabular-nums">
                {preview.lineBadge}
              </Badge>
            ) : null}
            {preview.staleVisible ? (
              <Badge tone="warn" title={preview.refreshError ?? undefined}>
                {t('conv.workspaceFile.staleBadge')}
              </Badge>
            ) : null}
          </>
        ) : undefined
      }
      headerActions={
        <IconButton
          variant="secondary"
          size="sm"
          icon="rotate-cw"
          pending={preview.refreshing}
          label={t('conv.workspaceFile.refresh')}
          onClick={preview.handleManualRefresh}
        />
      }
    >
      {preview.state.phase === 'loaded' ? (
        <FilePreviewBody
          name={preview.fileName}
          mime={preview.mime}
          blobUrl={preview.state.blobUrl}
          text={preview.text}
          textState={preview.textState}
          isTextLike={preview.isTextLike}
          markdown={preview.markdown}
          view={preview.view}
          language={preview.language}
          conversationId={conversationId}
          workspaceBaseDir={preview.workspaceBaseDir}
          markdownPreviewRef={preview.markdownPreviewRef}
          showLineNumbers={preview.text !== null}
          highlightLines={preview.highlightLines}
        />
      ) : null}
    </PreviewSurfaceShell>
  )
}
