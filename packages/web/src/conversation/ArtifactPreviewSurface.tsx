import { useCallback, useContext, useMemo, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, usePrimaryTarget, useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert } from './conversation-stores.js'
import { PreviewShell, type PreviewModalChromeOptions, type PreviewPresentation } from './PreviewShell.js'
import { useArtifactPreview } from './preview-blob-hooks.js'
import {
  buildArtifactTextReference,
  formatPreviewSelectionPrompt,
  isArtifactLineageAuthorized,
  writeArtifactDragData,
  type PreviewSelectionSnapshot,
} from './preview-selection-model.js'

export interface ArtifactPreviewSurfaceProps { artifactId: string; conversationId?: number; active?: boolean }
export interface ArtifactPreviewProps extends ArtifactPreviewSurfaceProps { modal?: PreviewModalChromeOptions }

export function ArtifactPreview({ artifactId, conversationId, active, modal }: ArtifactPreviewProps): ReactNode {
  const { t } = useWebLocale()
  const conversations = useConversations()
  const primaryTarget = usePrimaryTarget()
  const { openTarget, pushNotice } = useStoreActions()
  const preview = useArtifactPreview({ artifactId, conversationId })

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({ kind: 'artifact', artifactId, ...(conversationId !== undefined ? { conversationId } : {}) }),
    [artifactId, conversationId],
  )
  const presentation: PreviewPresentation = modal !== undefined
    ? { kind: 'modal', ariaLabel: t('conv.artifact.previewAria', { name: preview.name }), ...modal, preferToolbar: preview.markdown }
    : { kind: 'surface', surfaceKind: 'artifact' }

  const paneId = useContext(PaneShortcutContext)
  const targetConvId = !paneId && primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : (conversationId ?? preview.meta?.conversationId)
  const canDeliver = targetConvId !== undefined && targetConvId > 0

  const buildDirectAttachment = () => {
    const m = preview.meta
    return m !== undefined && targetConvId !== undefined && isArtifactLineageAuthorized(conversations, targetConvId, m.conversationId)
      ? [{ artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, sourceConversationId: m.conversationId }]
      : undefined
  }

  const handleReferenceToComposer = useCallback(() => {
    if (!canDeliver || targetConvId === undefined) return
    const attachments = buildDirectAttachment()
    const delivered = dispatchComposerInsert(
      attachments
        ? { conversationId: targetConvId, attachments, focus: true }
        : { conversationId: targetConvId, insertText: buildArtifactTextReference(artifactId, preview.name), focus: true },
    )
    if (!delivered) openTarget({ kind: 'conversation', conversationId: targetConvId })
    pushNotice({ type: 'notification', level: 'success', title: t('conv.preview.referencedNotice') })
    modal?.onClose()
  }, [canDeliver, targetConvId, preview.meta, preview.name, conversations, artifactId, openTarget, pushNotice, t, modal])

  const handleAskSelection = useCallback((sel: PreviewSelectionSnapshot) => {
    if (!canDeliver || targetConvId === undefined) return
    const prompt = formatPreviewSelectionPrompt({
      title: preview.name, text: sel.text, startLine: sel.startLine, endLine: sel.endLine,
      language: preview.language, isCode: preview.isTextLike && (!preview.markdown || preview.view === 'source'),
    })
    const attachments = buildDirectAttachment()
    const delivered = dispatchComposerInsert({ conversationId: targetConvId, ...(attachments ? { attachments } : {}), insertText: prompt, focus: true })
    if (!delivered) openTarget({ kind: 'conversation', conversationId: targetConvId })
    modal?.onClose()
  }, [canDeliver, targetConvId, preview.name, preview.language, preview.isTextLike, preview.markdown, preview.view, preview.meta, conversations, openTarget, modal])

  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const m = preview.meta
    if (m !== undefined) writeArtifactDragData(event.dataTransfer, { artifactId: m.id, name: m.name, mimeType: m.mimeType, size: m.size, conversationId: m.conversationId })
  }, [preview.meta])

  return (
    <PreviewShell
      document={{ kind: 'artifact-preview', artifactId, conversationId }}
      presentation={presentation}
      preview={preview}
      title={preview.name}
      name={preview.name}
      source={source}
      conversationId={conversationId}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={preview.state.phase === 'error' ? t('conv.artifact.loadFailed', { message: preview.state.message }) : ''}
      copyText={preview.text}
      onRetry={preview.retry}
      active={active}
      onReferenceToComposer={canDeliver ? handleReferenceToComposer : undefined}
      onAskSelection={canDeliver ? handleAskSelection : undefined}
      onDragStartSource={preview.meta !== undefined ? handleDragStart : undefined}
    />
  )
}

export function ArtifactPreviewSurface(props: ArtifactPreviewSurfaceProps): ReactNode {
  return <ArtifactPreview {...props} />
}
