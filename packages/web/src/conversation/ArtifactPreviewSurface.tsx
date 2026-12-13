import { useCallback, useMemo, type DragEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, usePrimaryTarget, useStoreActions } from '../lib/store-context.js'
import { dispatchComposerInsert } from './composer-insert-bridge.js'
import {
  PreviewShell,
  type PreviewModalChromeOptions,
  type PreviewPresentation,
} from './PreviewShell.js'
import {
  buildArtifactTextReference,
  formatPreviewSelectionPrompt,
  isArtifactLineageAuthorized,
  writeArtifactDragData,
  type PreviewSelectionSnapshot,
} from './preview-selection-model.js'
import { useArtifactPreview } from './preview-modal/use-artifact-preview.js'

export interface ArtifactPreviewSurfaceProps {
  artifactId: string
  conversationId?: number
  active?: boolean
}

export interface ArtifactPreviewProps extends ArtifactPreviewSurfaceProps {
  modal?: PreviewModalChromeOptions
}

/**
 * Shared artifact preview tree rendered either as a dockable modal
 * (`ArtifactPreviewModal`) or an embedded right-stage surface (`ArtifactPreviewSurface`).
 */
export function ArtifactPreview({
  artifactId,
  conversationId,
  active,
  modal,
}: ArtifactPreviewProps): ReactNode {
  const { t } = useWebLocale()
  const conversations = useConversations()
  const primaryTarget = usePrimaryTarget()
  const { openTarget, pushNotice } = useStoreActions()
  const preview = useArtifactPreview({ artifactId, conversationId })

  const source = useMemo<PreviewToolbarSlotProps['source']>(
    () => ({
      kind: 'artifact',
      artifactId,
      ...(conversationId !== undefined ? { conversationId } : {}),
    }),
    [artifactId, conversationId],
  )

  const presentation: PreviewPresentation =
    modal !== undefined
      ? {
          kind: 'modal',
          ariaLabel: t('conv.artifact.previewAria', { name: preview.name }),
          windowId: modal.windowId,
          onWindowModeChange: modal.onWindowModeChange,
          inline: modal.inline,
          onClose: modal.onClose,
          preferToolbar: preview.markdown,
        }
      : { kind: 'surface', surfaceKind: 'artifact' }

  const targetConvId =
    primaryTarget.kind === 'conversation'
      ? primaryTarget.conversationId
      : (conversationId ?? preview.meta?.conversationId)
  const canDeliver = targetConvId !== undefined && targetConvId > 0

  const handleReferenceToComposer = useCallback(() => {
    if (!canDeliver || targetConvId === undefined) return
    const meta = preview.meta
    const canAttachDirectly =
      meta !== undefined &&
      isArtifactLineageAuthorized(conversations, targetConvId, meta.conversationId)
    const delivered = dispatchComposerInsert(
      canAttachDirectly
        ? {
            conversationId: targetConvId,
            attachments: [
              {
                artifactId: meta.id,
                name: meta.name,
                mimeType: meta.mimeType,
                size: meta.size,
                sourceConversationId: meta.conversationId,
              },
            ],
            focus: true,
          }
        : {
            conversationId: targetConvId,
            insertText: buildArtifactTextReference(artifactId, preview.name),
            focus: true,
          },
    )
    if (!delivered) {
      openTarget({ kind: 'conversation', conversationId: targetConvId })
    }
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('conv.preview.referencedNotice'),
    })
    if (modal !== undefined) modal.onClose()
  }, [canDeliver, targetConvId, preview.meta, preview.name, conversations, artifactId, openTarget, pushNotice, t, modal])

  const handleAskSelection = useCallback(
    (sel: PreviewSelectionSnapshot) => {
      if (!canDeliver || targetConvId === undefined) return
      const prompt = formatPreviewSelectionPrompt({
        title: preview.name,
        text: sel.text,
        startLine: sel.startLine,
        endLine: sel.endLine,
        language: preview.language,
        isCode: preview.isTextLike && (!preview.markdown || preview.view === 'source'),
      })
      const meta = preview.meta
      const canAttachDirectly =
        meta !== undefined &&
        isArtifactLineageAuthorized(conversations, targetConvId, meta.conversationId)
      const delivered = dispatchComposerInsert({
        conversationId: targetConvId,
        ...(canAttachDirectly
          ? {
              attachments: [
                {
                  artifactId: meta.id,
                  name: meta.name,
                  mimeType: meta.mimeType,
                  size: meta.size,
                  sourceConversationId: meta.conversationId,
                },
              ],
            }
          : {}),
        insertText: prompt,
        focus: true,
      })
      if (!delivered) {
        openTarget({ kind: 'conversation', conversationId: targetConvId })
      }
      if (modal !== undefined) modal.onClose()
    },
    [canDeliver, targetConvId, preview.name, preview.language, preview.isTextLike, preview.markdown, preview.view, preview.meta, conversations, openTarget, modal],
  )

  const handleDragStart = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const meta = preview.meta
      if (meta === undefined) return
      writeArtifactDragData(event.dataTransfer, {
        artifactId: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        size: meta.size,
        conversationId: meta.conversationId,
      })
    },
    [preview.meta],
  )

  return (
    <PreviewShell
      presentation={presentation}
      preview={preview}
      title={preview.name}
      name={preview.name}
      source={source}
      conversationId={conversationId}
      fallbackSize={preview.meta?.size}
      loadingLabel={t('conv.artifact.loading')}
      errorLabel={
        preview.state.phase === 'error'
          ? t('conv.artifact.loadFailed', { message: preview.state.message })
          : ''
      }
      // Non-Markdown artifacts keep modal chrome toolbar-free without a copy button,
      // while embedded surfaces always offer copy for decoded text artifacts.
      copyText={modal !== undefined ? (preview.markdown ? preview.text : undefined) : preview.text}
      onRetry={preview.retry}
      active={active}
      onReferenceToComposer={canDeliver ? handleReferenceToComposer : undefined}
      onAskSelection={canDeliver ? handleAskSelection : undefined}
      onDragStartSource={preview.meta !== undefined ? handleDragStart : undefined}
    />
  )
}

/** Modal-free embedded right-stage preview surface for conversation artifacts. */
export function ArtifactPreviewSurface(props: ArtifactPreviewSurfaceProps): ReactNode {
  return <ArtifactPreview {...props} />
}
