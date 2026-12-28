import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
/** Attachment image thumbnail and non-image chip rendering for timeline rows. */
import { useState } from 'react'
import type { ContextReference, ConversationAttachmentRef, ConversationSummary } from '@helmx/protocol/browser'
import { Button, HelmxIcon, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { artifactsApi } from '../lib/api.js'
import { formatBytes } from '../lib/format.js'
import { useStoreActions } from '../lib/store-context.js'
import { LazyMount } from '../ui/LazyMount.js'
import { useKeepAliveBlobUrl } from './preview-blob-hooks.js'
import { SelectionQuote } from './SelectionQuote.js'
import { ContextReferenceChip } from './ContextReferenceChip.js'
import { contextReferenceKey } from './context-references.js'

function AttachmentImage({ att, onPreview }: { att: ConversationAttachmentRef; onPreview: (event: PreviewModifiers) => void }) {
  const [attempt, setAttempt] = useState(0)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const { t } = useWebLocale()
  const { url, loading, error } = useKeepAliveBlobUrl(`${att.id}:${attempt}`, async (signal) => {
    const blob = await artifactsApi.fetchBlob(att.id, true, signal)
    if (blob.size === 0) throw new Error(t('conv.attachment.imageEmpty'))
    return blob
  })
  if (loading) return <LoadingState label={att.name} className="timeline-attachment-image-status" />
  if (error !== null || url === null || url === failedUrl) {
    const label = error === null ? t('conv.attachment.imageUnavailable') : t('conv.attachment.imageFailed', { reason: error })
    return (
      <div className="timeline-attachment-image-status">
        <span className="timeline-attachment-image-error" role="status" title={label}>
          <HelmxIcon name="alert-triangle" size={12} /> {t('conv.attachment.imageUnavailable')}
        </span>
        <Button size="xs" variant="inline" onClick={() => setAttempt((current) => current + 1)}>
          {t('common.retry')}
        </Button>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="attachment-image-thumb"
      title={t('conv.attachment.clickToEnlarge', { name: att.name })}
      onClick={onPreview}
    >
      <img src={url} alt={att.name} onError={() => setFailedUrl(url)} />
    </button>
  )
}

export function AttachmentChips({ attachments, conversationId }: { attachments: ConversationAttachmentRef[]; conversationId: number }) {
  const { openArtifactPreview } = useStoreActions()
  const { t } = useWebLocale()
  const siblings = attachments.map((att) => att.id)
  const open = (artifactId: string) => (event: PreviewModifiers) => openArtifactPreview({ artifactId, conversationId, ...(siblings.length > 1 ? { siblings } : {}), ...previewIntent(event) })
  return (
    <div className="msg-attachments-wrap">
      {attachments.map((att) =>
        att.mimeType.startsWith('image/') ? (
          <div className="timeline-attachment-image" key={att.id}>
            <LazyMount
              inline
              className="timeline-attachment-image-placeholder"
              scrollRootSelector=".timeline-scroll"
              fallback={<HelmxIcon name="image" size={16} aria-label={att.name} />}
            >
              <AttachmentImage att={att} onPreview={open(att.id)} />
            </LazyMount>
          </div>
        ) : (
          <button
            key={att.id}
            type="button"
            className="attachment-chip"
            title={t('conv.attachment.previewName', { name: att.name })}
            onClick={open(att.id)}
          >
            <HelmxIcon name="file-text" size={11} />
            <span className="attachment-chip-name">{att.name}</span>
            <span className="attachment-chip-size mono tabular-nums">{formatBytes(att.size)}</span>
          </button>
        ),
      )}
    </div>
  )
}

export function ReferenceChips({ references, conversation }: { references: readonly ContextReference[]; conversation: ConversationSummary }) {
  return references.map((ref, index) => ref.quote ? (
    <SelectionQuote key={contextReferenceKey(ref)} reference={ref} surface="message" scope={conversation} />
  ) : (
    <ContextReferenceChip key={`${contextReferenceKey(ref)}:${index}`} surface="message" reference={ref} conversationId={conversation.id} scope={conversation}>
      <HelmxIcon name={ref.icon ?? 'file-text'} size={11} /><span className="msg-human-file-chip-label">{ref.label}</span>
    </ContextReferenceChip>
  ))
}
