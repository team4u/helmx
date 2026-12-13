import { useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Badge, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert } from './composer-insert-bridge.js'
import {
  PreviewShell,
  type PreviewModalChromeOptions,
  type PreviewPresentation,
} from './PreviewShell.js'
import {
  buildAuthorizedWorkspaceReference,
  buildOutsideWorkspacePathReference,
  computeClickedLineRange,
  formatPreviewSelectionPrompt,
  writeContextRefDragData,
  type PreviewLineRange,
  type PreviewSelectionSnapshot,
} from './preview-selection-model.js'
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
  const { openTarget, pushNotice } = useStoreActions()
  const preview = useWorkspaceFilePreview({
    conversationId,
    path,
    startLine,
    endLine,
    active,
    onWindowModeChange: modal?.onWindowModeChange,
  })
  const [manualLineRange, setManualLineRange] = useState<PreviewLineRange | null>(null)

  useEffect(() => {
    setManualLineRange(null)
  }, [conversationId, path, startLine, endLine])

  const effectiveHighlightLines = manualLineRange ?? preview.highlightLines
  const effectiveLineBadge = useMemo(() => {
    if (effectiveHighlightLines === undefined) return null
    return effectiveHighlightLines.end !== undefined && effectiveHighlightLines.end > effectiveHighlightLines.start
      ? t('conv.workspaceFile.lineRange', { start: effectiveHighlightLines.start, end: effectiveHighlightLines.end })
      : t('conv.workspaceFile.lineSingle', { line: effectiveHighlightLines.start })
  }, [effectiveHighlightLines, t])

  const handleLineClick = useCallback(
    (line: number, shiftKey: boolean) => {
      setManualLineRange((current) => computeClickedLineRange(current ?? preview.highlightLines, line, shiftKey))
    },
    [preview.highlightLines],
  )

  const handleReferenceToComposer = useCallback(() => {
    const lineStart = effectiveHighlightLines?.start
    const lineEnd = effectiveHighlightLines?.end
    const ref = buildAuthorizedWorkspaceReference({
      path,
      insideCwd: preview.insideCwd,
      startLine: lineStart,
      endLine: lineEnd,
    })
    const delivered = dispatchComposerInsert(
      ref !== null
        ? { conversationId, references: [ref], focus: true }
        : {
            conversationId,
            insertText: buildOutsideWorkspacePathReference(path, lineStart, lineEnd),
            focus: true,
          },
    )
    if (!delivered) {
      openTarget({ kind: 'conversation', conversationId })
    }
    pushNotice({
      type: 'notification',
      level: 'info',
      title: ref !== null ? t('conv.preview.referencedNotice') : t('conv.preview.outsideCwdTextRefNotice'),
    })
    if (modal !== undefined) modal.onClose()
  }, [conversationId, path, preview.insideCwd, effectiveHighlightLines, openTarget, pushNotice, t, modal])

  const handleAskSelection = useCallback(
    (sel: PreviewSelectionSnapshot) => {
      const lineStart = sel.startLine !== undefined ? sel.startLine : effectiveHighlightLines?.start
      const lineEnd = sel.startLine !== undefined ? sel.endLine : effectiveHighlightLines?.end
      const prompt = formatPreviewSelectionPrompt({
        title: path,
        text: sel.text,
        startLine: lineStart,
        endLine: lineEnd,
        language: preview.language,
        isCode: !preview.markdown || preview.view === 'source',
      })
      const ref = buildAuthorizedWorkspaceReference({
        path,
        insideCwd: preview.insideCwd,
        startLine: lineStart,
        endLine: lineEnd,
      })
      const delivered = dispatchComposerInsert({
        conversationId,
        ...(ref !== null ? { references: [ref] } : {}),
        insertText: prompt,
        focus: true,
      })
      if (!delivered) {
        openTarget({ kind: 'conversation', conversationId })
      }
      if (modal !== undefined) modal.onClose()
    },
    [conversationId, path, preview.insideCwd, preview.language, preview.markdown, preview.view, effectiveHighlightLines, openTarget, modal],
  )

  const handleDragStart = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const lineStart = effectiveHighlightLines?.start
      const lineEnd = effectiveHighlightLines?.end
      const ref = buildAuthorizedWorkspaceReference({
        path,
        insideCwd: preview.insideCwd,
        startLine: lineStart,
        endLine: lineEnd,
      })
      if (ref === null) return
      writeContextRefDragData(event.dataTransfer, ref, buildOutsideWorkspacePathReference(path, lineStart, lineEnd).trim())
    },
    [path, preview.insideCwd, effectiveHighlightLines],
  )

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
    !preview.insideCwd || showRemoteNode || effectiveLineBadge !== null || preview.staleVisible ? (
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
        {effectiveLineBadge !== null ? (
          <Badge tone="neutral" mono className="tabular-nums">
            {effectiveLineBadge}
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
      highlightLines={effectiveHighlightLines}
      loadingLabel={t('conv.workspaceFile.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.workspaceFile.loadFailed', { message: preview.state.message })
          : ''
      }
      copyText={preview.text}
      onRetry={preview.handleManualRefresh}
      headerBadges={headerBadges}
      active={active}
      onLineClick={preview.isTextLike ? handleLineClick : undefined}
      onReferenceToComposer={handleReferenceToComposer}
      onAskSelection={handleAskSelection}
      onDragStartSource={preview.insideCwd ? handleDragStart : undefined}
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
