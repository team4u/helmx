import { useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Badge } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { usePreviewComposer } from './use-preview-composer.js'
import { PreviewShell, type PreviewModalChromeOptions, type PreviewPresentation } from './PreviewShell.js'
import { useWorkspaceFilePreview } from './preview-blob-hooks.js'
import {
  buildAuthorizedWorkspaceReference,
  buildOutsideWorkspacePathReference,
  computeClickedLineRange,
  writeContextRefDragData,
  type PreviewLineRange,
} from './preview-selection-model.js'

export interface WorkspaceFileSurfaceProps {
  conversationId: number; path: string; startLine?: number; endLine?: number; active?: boolean
}
export interface WorkspaceFilePreviewProps extends WorkspaceFileSurfaceProps { modal?: PreviewModalChromeOptions }

export function WorkspaceFilePreview({ conversationId, path, startLine, endLine, active, modal }: WorkspaceFilePreviewProps): ReactNode {
  const { t } = useWebLocale()
  const preview = useWorkspaceFilePreview({ conversationId, path, startLine, endLine, active, onWindowModeChange: modal?.onWindowModeChange })
  const [manualLineRange, setManualLineRange] = useState<PreviewLineRange | null>(null)
  useEffect(() => { setManualLineRange(null) }, [conversationId, path, startLine, endLine])

  const effectiveHighlightLines = manualLineRange ?? preview.highlightLines
  const effectiveLineBadge = useMemo(() => {
    if (effectiveHighlightLines === undefined) return null
    return effectiveHighlightLines.end !== undefined && effectiveHighlightLines.end > effectiveHighlightLines.start
      ? t('conv.workspaceFile.lineRange', { start: effectiveHighlightLines.start, end: effectiveHighlightLines.end })
      : t('conv.workspaceFile.lineSingle', { line: effectiveHighlightLines.start })
  }, [effectiveHighlightLines, t])

  const handleLineClick = useCallback((line: number, shiftKey: boolean) => {
    setManualLineRange((cur) => computeClickedLineRange(cur ?? preview.highlightLines, line, shiftKey))
  }, [preview.highlightLines])

  const reference = useCallback((startLine?: number, endLine?: number) => {
    const ref = buildAuthorizedWorkspaceReference({ path, insideCwd: preview.insideCwd, startLine, endLine })
    return ref ? { references: [ref] } : { outsideCwd: true, fallback: buildOutsideWorkspacePathReference(path, startLine, endLine) }
  }, [path, preview.insideCwd])
  const composer = usePreviewComposer({
    conversationId, onClose: modal?.onClose, reference, title: path, language: preview.language,
    isCode: !preview.markdown || preview.view === 'source', range: effectiveHighlightLines,
  })
  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const { start, end } = effectiveHighlightLines ?? {}
    const ref = reference(start, end).references?.[0]
    if (ref) writeContextRefDragData(event.dataTransfer, ref, buildOutsideWorkspacePathReference(path, start, end).trim())
  }, [path, reference, effectiveHighlightLines])

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({
      kind: 'workspace-file', conversationId, path,
      ...(preview.resolvedPath !== undefined ? { resolvedPath: preview.resolvedPath } : {}),
      ...(preview.nodeId !== undefined ? { nodeId: preview.nodeId } : {}),
    }),
    [conversationId, path, preview.resolvedPath, preview.nodeId],
  )
  const presentation: PreviewPresentation = modal !== undefined
    ? { ...modal, kind: 'modal', ariaLabel: t('conv.workspaceFile.previewAria', { path }), onWindowModeChange: preview.handleWindowModeChange, preferToolbar: preview.isTextLike }
    : { kind: 'surface', surfaceKind: 'file' }

  const showRemoteNode = preview.nodeId !== undefined && preview.nodeId !== 'local'
  const headerBadges = !preview.insideCwd || showRemoteNode || effectiveLineBadge !== null || preview.staleVisible || preview.watchError ? (
    <>
      {!preview.insideCwd ? <Badge tone="warn" title={preview.resolvedPath ?? path}>{t('conv.workspaceFile.outsideCwdBadge')}</Badge> : null}
      {showRemoteNode ? <Badge tone="neutral" mono>{preview.nodeId}</Badge> : null}
      {effectiveLineBadge !== null ? <Badge tone="neutral" mono className="tabular-nums">{effectiveLineBadge}</Badge> : null}
      {preview.watchError ? <Badge tone="warn" title={preview.watchError}>{t('conv.workspaceFile.watchFailed')}</Badge> : null}
      {preview.staleVisible ? <Badge tone="warn" title={preview.refreshError ?? undefined}>{t('conv.workspaceFile.staleBadge')}</Badge> : null}
    </>
  ) : undefined

  return (
    <PreviewShell
      document={{ kind: 'workspace-file', conversationId, path, startLine, endLine }}
      onRestoreRange={setManualLineRange}
      presentation={presentation}
      preview={preview}
      title={path}
      name={preview.fileName}
      source={source}
      conversationId={conversationId}
      workspaceBaseDir={preview.workspaceBaseDir}
      highlightLines={effectiveHighlightLines}
      loadingLabel={t('conv.workspaceFile.loading')}
      errorLabel={preview.state.phase === 'error' ? t('conv.workspaceFile.loadFailed', { message: preview.state.message }) : ''}
      copyText={preview.text}
      onRetry={preview.handleManualRefresh}
      headerBadges={headerBadges}
      active={active}
      onLineClick={preview.isTextLike ? handleLineClick : undefined}
      {...composer}
      onDragStartSource={preview.insideCwd ? handleDragStart : undefined}
      secondaryActions={[{ id: 'refresh', icon: 'rotate-cw', label: t('conv.workspaceFile.refresh'), disabled: preview.refreshing, onSelect: preview.handleManualRefresh }]}
    />
  )
}

export function WorkspaceFileSurface(props: WorkspaceFileSurfaceProps): ReactNode {
  return <WorkspaceFilePreview {...props} />
}
