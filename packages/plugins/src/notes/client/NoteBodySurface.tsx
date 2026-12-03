/**
 * Shared reading & editing surface for a single Vault Markdown note (`NoteBodySurface`),
 * mounted inside `NoteReaderPane` with dual-mode Headless Milkdown WYSIWYG + Source editing.
 * Preserves native text double-click selection in reading mode (zero double-click-to-edit).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  HelmxIcon,
  KvGrid,
  LoadingState,
  Stack,
} from '@helmx/ui'
import { MarkdownView, usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { NoteWysiwygLoader } from './editor-loader.ts'
import type { NoteReadResult } from './models.ts'
import { extractNoteAssetLinks, type UploadedVaultAsset } from './asset-cache.ts'
import { NoteWysiwygEditor } from './NoteWysiwygEditor.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NoteBodySurfaceProps {
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  onDraftChange: (value: string) => void
  onSave: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
  editorLoader?: NoteWysiwygLoader
}

export function NoteBodySurface({
  note,
  loading,
  error,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  onDraftChange,
  onSave,
  onRetryRead,
  onReloadFromDisk,
  onLinkClick,
  resolveImage,
  onDownloadAsset,
  onUploadAsset,
  registerEditorCleanup,
  editorLoader,
}: NoteBodySurfaceProps): ReactNode {
  const t = usePluginTranslator()
  const [rawOpen, setRawOpen] = useState(false)
  const [downloadingAssetPath, setDownloadingAssetPath] = useState<string | null>(null)

  useEffect(() => {
    setRawOpen(false)
  }, [note?.path])

  const attachmentLinks = useMemo(
    () => (note !== undefined ? extractNoteAssetLinks(note.path, note.body) : []),
    [note],
  )

  const handleDownloadClick = async (assetPath: string, filename: string): Promise<void> => {
    if (onDownloadAsset === undefined) return
    setDownloadingAssetPath(assetPath)
    try {
      await onDownloadAsset(assetPath, filename)
    } finally {
      setDownloadingAssetPath((prev) => (prev === assetPath ? null : prev))
    }
  }

  if (loading && note === undefined) {
    return (
      <div className="notes-surface-state">
        <LoadingState label={t(NOTES_COPY.loadingNote)} />
      </div>
    )
  }

  if (error !== undefined && note === undefined) {
    return (
      <div className="notes-surface-state">
        <Callout tone="err">
          <Stack gap="xs" align="start">
            <div className="break-word">{error}</div>
            <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRetryRead}>
              {t(NOTES_COPY.retry)}
            </Button>
          </Stack>
        </Callout>
      </div>
    )
  }

  if (note === undefined) {
    return null
  }

  if (editing) {
    return (
      <div className="notes-editor-wrap">
        {saveConflict ? (
          <Callout tone="warn" title={t(NOTES_COPY.saveConflictTitle)}>
            <Stack gap="xs" align="start">
              <div>{t(NOTES_COPY.saveConflictBody)}</div>
              <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onReloadFromDisk}>
                {t(NOTES_COPY.reloadFromDisk)}
              </Button>
            </Stack>
          </Callout>
        ) : null}
        {saveError !== undefined ? (
          <Callout tone="err">
            <span className="break-word">{saveError}</span>
          </Callout>
        ) : null}
        <NoteWysiwygEditor
          key={note.path}
          originalContent={note.content}
          draftContent={draftContent}
          saving={saving}
          isDirty={isDirty}
          onDraftChange={onDraftChange}
          onSave={onSave}
          onLinkClick={onLinkClick}
          resolveImageSrc={resolveImage}
          onUploadAsset={onUploadAsset}
          registerEditorCleanup={registerEditorCleanup}
          loader={editorLoader}
        />
      </div>
    )
  }

  return (
    <div className="notes-reader-wrap">
      {note.extraFields !== undefined && note.extraFields.length > 0 ? (
        <Card variant="subtle" className="notes-extra-meta-card">
          <KvGrid
            className="notes-extra-meta-grid"
            items={note.extraFields.map((field) => ({
              key: <span className="notes-extra-meta-key mono">{field.key}</span>,
              value:
                field.items !== undefined ? (
                  field.items.length > 0 ? (
                    <div className="notes-extra-meta-tags">
                      {field.items.map((item, idx) => (
                        <Badge key={`${field.key}:${idx}:${item}`} tone="neutral">
                          {item}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span className="notes-extra-meta-empty">--</span>
                  )
                ) : field.value !== undefined && field.value.includes('\n') ? (
                  <pre className="notes-extra-meta-block mono selectable">{field.value}</pre>
                ) : field.value !== undefined && field.value !== '' ? (
                  <span className="notes-extra-meta-scalar selectable">{field.value}</span>
                ) : (
                  <span className="notes-extra-meta-empty">--</span>
                ),
            }))}
          />
        </Card>
      ) : null}

      {note.body !== '' ? (
        <MarkdownView
          text={note.body}
          className="notes-markdown-body"
          onLinkClick={onLinkClick}
          resolveImage={resolveImage}
        />
      ) : (
        <EmptyState compact title={t(NOTES_COPY.emptyBody)} />
      )}

      {note.rawRecord !== undefined && note.rawRecord !== '' ? (
        <div className="notes-raw-record">
          <button
            type="button"
            className="notes-raw-record-toggle"
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((open) => !open)}
          >
            <HelmxIcon name={rawOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>{t(NOTES_COPY.rawRecordHeading)}</span>
          </button>
          {rawOpen ? (
            <div className="notes-raw-record-body">
              <MarkdownView
                text={note.rawRecord}
                className="notes-markdown-body"
                onLinkClick={onLinkClick}
                resolveImage={resolveImage}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {attachmentLinks.length > 0 && onDownloadAsset !== undefined ? (
        <section
          className="notes-attachments-strip"
          aria-label={t(NOTES_COPY.attachmentsHeading)}
        >
          <div className="notes-attachments-head">
            <HelmxIcon name="paperclip" size={12} />
            <span>{t(NOTES_COPY.attachmentsHeading)}</span>
            <span className="notes-attachments-count tabular-nums">{attachmentLinks.length}</span>
          </div>
          <div className="notes-attachments-list" role="list">
            {attachmentLinks.map((item) => (
              <div key={item.assetPath} className="notes-attachment-item" role="listitem">
                <span className="notes-attachment-name mono" title={item.assetPath}>
                  {item.name}
                </span>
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
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}
