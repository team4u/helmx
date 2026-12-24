import { useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Badge } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert } from './conversation-stores.js'
import { PreviewShell, type PreviewModalChromeOptions, type PreviewPresentation } from './PreviewShell.js'
import { useWorkspaceFilePreview } from './preview-blob-hooks.js'
import {
  buildAuthorizedWorkspaceReference,
  buildOutsideWorkspacePathReference,
  computeClickedLineRange,
  formatPreviewSelectionPrompt,
  writeContextRefDragData,
  type PreviewLineRange,
  type PreviewSelectionSnapshot,
} from './preview-selection-model.js'

export interface WorkspaceFileSurfaceProps {
  conversationId: number; path: string; startLine?: number; endLine?: number; active?: boolean
}
export interface WorkspaceFilePreviewProps extends WorkspaceFileSurfaceProps { modal?: PreviewModalChromeOptions }

export function WorkspaceFilePreview({ conversationId, path, startLine, endLine, active, modal }: WorkspaceFilePreviewProps): ReactNode {
  const { t } = useWebLocale()
  const { openTarget, pushNotice } = useStoreActions()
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

  const handleReferenceToComposer = useCallback(() => {
    const start = effectiveHighlightLines?.start, end = effectiveHighlightLines?.end
    const ref = buildAuthorizedWorkspaceReference({ path, insideCwd: preview.insideCwd, startLine: start, endLine: end })
    const delivered = dispatchComposerInsert(
      ref !== null
        ? { conversationId, references: [ref], focus: true }
        : { conversationId, insertText: buildOutsideWorkspacePathReference(path, start, end), focus: true },
    )
    if (!delivered) openTarget({ kind: 'conversation', conversationId })
    pushNotice({ type: 'notification', level: 'success', title: ref !== null ? t('conv.preview.referencedNotice') : t('conv.preview.outsideCwdTextRefNotice') })
    modal?.onClose()
  }, [conversationId, path, preview.insideCwd, effectiveHighlightLines, openTarget, pushNotice, t, modal])

  const handleAskSelection = useCallback((sel: PreviewSelectionSnapshot) => {
    const lineStart = sel.startLine !== undefined ? sel.startLine : effectiveHighlightLines?.start
    const lineEnd = sel.startLine !== undefined ? sel.endLine : effectiveHighlightLines?.end
    const prompt = formatPreviewSelectionPrompt({
      title: path, text: sel.text, startLine: lineStart, endLine: lineEnd,
      language: preview.language, isCode: !preview.markdown || preview.view === 'source',
    })
    const ref = buildAuthorizedWorkspaceReference({ path, insideCwd: preview.insideCwd, startLine: lineStart, endLine: lineEnd })
    const delivered = dispatchComposerInsert({ conversationId, ...(ref !== null ? { references: [ref] } : {}), insertText: prompt, focus: true })
    if (!delivered) openTarget({ kind: 'conversation', conversationId })
    modal?.onClose()
  }, [conversationId, path, preview.insideCwd, preview.language, preview.markdown, preview.view, effectiveHighlightLines, openTarget, modal])

  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const start = effectiveHighlightLines?.start, end = effectiveHighlightLines?.end
    const ref = buildAuthorizedWorkspaceReference({ path, insideCwd: preview.insideCwd, startLine: start, endLine: end })
    if (ref !== null) writeContextRefDragData(event.dataTransfer, ref, buildOutsideWorkspacePathReference(path, start, end).trim())
  }, [path, preview.insideCwd, effectiveHighlightLines])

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
      onReferenceToComposer={handleReferenceToComposer}
      onAskSelection={handleAskSelection}
      onDragStartSource={preview.insideCwd ? handleDragStart : undefined}
      secondaryActions={[{ id: 'refresh', icon: 'rotate-cw', label: t('conv.workspaceFile.refresh'), disabled: preview.refreshing, onSelect: preview.handleManualRefresh }]}
    />
  )
}

export function WorkspaceFileSurface(props: WorkspaceFileSurfaceProps): ReactNode {
  return <WorkspaceFilePreview {...props} />
}
