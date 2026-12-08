/**
 * Shared attachments strip for `builtin:notes` reading and editing views.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useState, type ReactNode } from 'react'
import { Button, HelmxIcon } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { NoteAssetLink } from './asset-cache.ts'
import { NOTES_COPY, notesRemoveAttachmentAria } from './copy.ts'

export interface NoteAttachmentsStripProps {
  mode: 'read' | 'edit'
  locale: HelmxLocale
  items: readonly NoteAssetLink[]
  disabled?: boolean
  className?: string
  onDownload?: (assetPath: string, filename?: string) => Promise<void>
  onRemove?: (assetPath: string) => void
}

export function NoteAttachmentsStrip({
  mode,
  locale,
  items,
  disabled = false,
  className,
  onDownload,
  onRemove,
}: NoteAttachmentsStripProps): ReactNode {
  const t = usePluginTranslator()
  const [downloadingAssetPath, setDownloadingAssetPath] = useState<string | null>(null)

  if (items.length === 0) return null
  if (mode === 'read' && onDownload === undefined) return null
  if (mode === 'edit' && onRemove === undefined) return null

  const handleDownloadClick = async (assetPath: string, filename: string): Promise<void> => {
    if (onDownload === undefined) return
    setDownloadingAssetPath(assetPath)
    try {
      await onDownload(assetPath, filename)
    } finally {
      setDownloadingAssetPath((prev) => (prev === assetPath ? null : prev))
    }
  }

  return (
    <section
      className={
        className !== undefined && className !== ''
          ? `notes-attachments-strip flex-col gap-2 divider-t ${className}`
          : 'notes-attachments-strip flex-col gap-2 divider-t'
      }
      aria-label={t(NOTES_COPY.attachmentsHeading)}
    >
      <div className="notes-attachments-head text-muted">
        <HelmxIcon name="paperclip" size={12} />
        <span>{t(NOTES_COPY.attachmentsHeading)}</span>
        <span className="notes-attachments-count tabular-nums">{items.length}</span>
      </div>
      <div className="notes-attachments-list flex-col" role="list">
        {items.map((item) => (
          <div key={item.assetPath} className="notes-attachment-item flex-between min-w-0" role="listitem">
            <span className="notes-attachment-name mono truncate min-w-0" title={item.assetPath}>
              {item.name}
            </span>
            <div className="notes-attachment-actions shrink-0">
              {mode === 'read' ? (
                <Button
                  variant="secondary"
                  size="xs"
                  icon="download"
                  pending={downloadingAssetPath === item.assetPath}
                  disabled={downloadingAssetPath === item.assetPath}
                  onClick={() => void handleDownloadClick(item.assetPath, item.name)}
                >
                  {t(NOTES_COPY.downloadAttachment)}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="trash-2"
                  disabled={disabled}
                  aria-label={notesRemoveAttachmentAria(item.name, locale)}
                  onClick={() => onRemove?.(item.assetPath)}
                >
                  {t(NOTES_COPY.removeAttachment)}
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
