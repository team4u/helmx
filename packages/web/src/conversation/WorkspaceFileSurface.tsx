import { useMemo, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Badge, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  PreviewShell,
  type PreviewModalChromeOptions,
  type PreviewPresentation,
} from './PreviewShell.js'
import { useWorkspaceFilePreview } from './preview-modal/use-workspace-file-preview.js'

export interface WorkspaceFileSurfaceProps {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
  active?: boolean
}

export interface WorkspaceFilePreviewProps extends WorkspaceFileSurfaceProps {
  modal?: PreviewModalChromeOptions
}

/**
 * Shared workspace file preview tree rendered either as a dockable modal
 * (`WorkspaceFilePreviewModal`) or an embedded right-stage surface (`WorkspaceFileSurface`).
 */
export function WorkspaceFilePreview({
  conversationId,
  path,
  startLine,
  endLine,
  active,
  modal,
}: WorkspaceFilePreviewProps): ReactNode {
  const { t } = useWebLocale()
  const preview = useWorkspaceFilePreview({
    conversationId,
    path,
    startLine,
    endLine,
    active,
    onWindowModeChange: modal?.onWindowModeChange,
  })

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({
      kind: 'workspace-file',
      conversationId,
      path,
      ...(preview.resolvedPath !== undefined ? { resolvedPath: preview.resolvedPath } : {}),
      ...(preview.nodeId !== undefined ? { nodeId: preview.nodeId } : {}),
    }),
    [conversationId, path, preview.resolvedPath, preview.nodeId],
  )

  const presentation: PreviewPresentation =
    modal !== undefined
      ? {
          kind: 'modal',
          ariaLabel: t('conv.workspaceFile.previewAria', { path }),
          windowId: modal.windowId,
          onWindowModeChange: preview.handleWindowModeChange,
          inline: modal.inline,
          onClose: modal.onClose,
          preferToolbar: preview.isTextLike,
        }
      : { kind: 'surface', surfaceKind: 'file' }

  const showRemoteNode = preview.nodeId !== undefined && preview.nodeId !== 'local'
  const headerBadges =
    !preview.insideCwd || showRemoteNode || preview.lineBadge !== null || preview.staleVisible ? (
      <>
        {!preview.insideCwd ? (
          <Badge tone="warn" title={preview.resolvedPath ?? path}>
            {t('conv.workspaceFile.outsideCwdBadge')}
          </Badge>
        ) : null}
        {showRemoteNode ? (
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

  return (
    <PreviewShell
      presentation={presentation}
      preview={preview}
      title={path}
      name={preview.fileName}
      source={source}
      conversationId={conversationId}
      workspaceBaseDir={preview.workspaceBaseDir}
      highlightLines={preview.highlightLines}
      loadingLabel={t('conv.workspaceFile.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.workspaceFile.loadFailed', { message: preview.state.message })
          : ''
      }
      copyText={preview.text}
      onRetry={preview.handleManualRefresh}
      headerBadges={headerBadges}
      extraActions={
        <IconButton
          variant="secondary"
          size="sm"
          icon="rotate-cw"
          pending={preview.refreshing}
          label={t('conv.workspaceFile.refresh')}
          onClick={preview.handleManualRefresh}
        />
      }
    />
  )
}

/** Modal-free embedded right-stage preview surface for workspace files. */
export function WorkspaceFileSurface(props: WorkspaceFileSurfaceProps): ReactNode {
  return <WorkspaceFilePreview {...props} />
}
