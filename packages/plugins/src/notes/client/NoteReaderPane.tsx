/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`):
 * - Paper-neutral centered reading/writing surface (`max-width: 740px`) with ZERO
 *   separate sticky header bar (Edit / Cancel / Save / Delete controls live in the
 *   enclosing `<TabStrip trailing>` slot);
 * - Document title (`H1 22px`), clickable parent folder breadcrumb, `<MonoId>`,
 *   separate `modifiedAt` and optional `capturedAt` timestamps, and tags scroll
 *   cleanly at the top of the reading/writing paper;
 * - Delegates reading & editing body (including authenticated image previews,
 *   Attachments strip, and attachment uploads) to `NoteBodySurface`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { MouseEvent, ReactNode } from 'react'
import { Badge, HelmxIcon, MonoId } from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  formatCapturedTimestamp,
  formatModifiedTimestamp,
  getParentFolder,
  splitFolderSegments,
  type NoteReadResult,
} from './models.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import type { NoteWysiwygLoader } from './editor-loader.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  notePath: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  onSelectFolder: (dirPath: string) => void
  onDraftChange: (value: string) => void
  onSaveEdit: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
  editorLoader?: NoteWysiwygLoader
}

export function NoteReaderPane({
  locale,
  notePath,
  activeNote,
  noteLoading,
  noteError,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  onSelectFolder,
  onDraftChange,
  onSaveEdit,
  onRetryRead,
  onReloadFromDisk,
  onLinkClick,
  resolveImage,
  onDownloadAsset,
  onUploadAsset,
  registerEditorCleanup,
  editorLoader,
}: NoteReaderPaneProps): ReactNode {
  const t = usePluginTranslator()
  const parentFolder = getParentFolder(notePath)
  const parentSegments = splitFolderSegments(parentFolder)
  const modifiedTs =
    activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const capturedTs =
    activeNote !== undefined ? formatCapturedTimestamp(activeNote.capturedAt, locale) : ''

  return (
    <div className="notes-reader-surface">
      <div className="notes-reader-body">
        <div className="notes-reader-paper">
          <header className="notes-doc-header">
            {parentSegments.length > 0 ? (
              <nav
                className="notes-reader-folder-crumb"
                aria-label={t(NOTES_COPY.noteParentFolderLabel)}
              >
                <HelmxIcon name="folder" size={12} />
                {parentSegments.map((seg, idx) => (
                  <span key={seg.path} className="notes-reader-folder-seg">
                    {idx > 0 ? (
                      <span className="notes-breadcrumb-sep" aria-hidden="true">
                        /
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="notes-breadcrumb-btn"
                      onClick={() => onSelectFolder(seg.path)}
                    >
                      {seg.label}
                    </button>
                  </span>
                ))}
              </nav>
            ) : null}

            <h1 className="notes-doc-title" title={activeNote?.title ?? notePath}>
              {activeNote?.title ?? notePath}
            </h1>

            <div className="notes-reader-meta">
              <MonoId value={notePath} />
              {modifiedTs !== '' ? (
                <span className="notes-reader-time tabular-nums">
                  {`${t(NOTES_COPY.updatedAtLabel)} ${modifiedTs}`}
                </span>
              ) : null}
              {capturedTs !== '' ? (
                <span className="notes-reader-time tabular-nums">
                  {`${t(NOTES_COPY.capturedAtLabel)} ${capturedTs}`}
                </span>
              ) : null}
            </div>

            {activeNote !== undefined && activeNote.tags.length > 0 && !editing ? (
              <div className="notes-reader-tags">
                {activeNote.tags.map((tag) => (
                  <Badge key={tag} tone="neutral">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : null}
          </header>

          <NoteBodySurface
            note={activeNote}
            loading={noteLoading}
            error={noteError}
            editing={editing}
            draftContent={draftContent}
            isDirty={isDirty}
            saving={saving}
            saveConflict={saveConflict}
            saveError={saveError}
            onDraftChange={onDraftChange}
            onSave={onSaveEdit}
            onRetryRead={onRetryRead}
            onReloadFromDisk={onReloadFromDisk}
            onLinkClick={onLinkClick}
            resolveImage={resolveImage}
            onDownloadAsset={onDownloadAsset}
            onUploadAsset={onUploadAsset}
            registerEditorCleanup={registerEditorCleanup}
            editorLoader={editorLoader}
          />
        </div>
      </div>
    </div>
  )
}
