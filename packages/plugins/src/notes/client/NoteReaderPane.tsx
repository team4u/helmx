/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`):
 * - Always-visible back button on both desktop and narrow viewports (`<- All Notes` / `<- <folder>`);
 * - Clickable parent folder breadcrumb + `<MonoId value={selectedPath} />` + separate `modifiedAt`
 *   and optional `capturedAt` timestamps;
 * - Edit / Save / Cancel / Delete (`ConfirmDialog danger` gated) actions;
 * - Delegates reading & editing body to `NoteBodySurface` (Stage 2 WYSIWYG drop-in ready;
 *   zero double-click-to-edit on reading text).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { MouseEvent, ReactNode } from 'react'
import { Badge, Button, HelmxIcon, MonoId } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  formatCapturedTimestamp,
  formatModifiedTimestamp,
  getParentFolder,
  splitFolderSegments,
  type NoteReadResult,
} from './models.ts'
import type { NoteWysiwygLoader } from './editor-loader.ts'
import type { PendingDeleteTarget } from './useNotesLibraryModel.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  activeFolder: string
  selectedPath: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  deleting: boolean
  onBackToStream: () => void
  onSelectFolder: (dirPath: string) => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSaveEdit: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onRequestDelete: (target: PendingDeleteTarget) => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  editorLoader?: NoteWysiwygLoader
}

export function NoteReaderPane({
  locale,
  activeFolder,
  selectedPath,
  activeNote,
  noteLoading,
  noteError,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  deleting,
  onBackToStream,
  onSelectFolder,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSaveEdit,
  onRetryRead,
  onReloadFromDisk,
  onRequestDelete,
  onLinkClick,
  editorLoader,
}: NoteReaderPaneProps): ReactNode {
  const t = usePluginTranslator()
  const backLabel = activeFolder !== '' ? activeFolder : t(NOTES_COPY.allNotes)
  const parentFolder = getParentFolder(selectedPath)
  const parentSegments = splitFolderSegments(parentFolder)
  const modifiedTs =
    activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const capturedTs =
    activeNote !== undefined ? formatCapturedTimestamp(activeNote.capturedAt, locale) : ''

  return (
    <div className="notes-reader-surface">
      <div className="notes-reader-head">
        <div className="notes-reader-head-top">
          <div className="notes-reader-head-left">
            <Button
              variant="ghost"
              size="sm"
              icon="arrow-left"
              className="notes-reader-back"
              onClick={onBackToStream}
            >
              {backLabel}
            </Button>
            <div className="notes-reader-title" title={activeNote?.title ?? selectedPath}>
              {activeNote?.title ?? selectedPath}
            </div>
          </div>

          {activeNote !== undefined ? (
            <div className="notes-reader-actions">
              {editing ? (
                <>
                  <Button variant="ghost" size="sm" disabled={saving} onClick={onCancelEdit}>
                    {t(NOTES_COPY.cancel)}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    icon="save"
                    disabled={!isDirty || saving}
                    pending={saving}
                    onClick={onSaveEdit}
                  >
                    {t(NOTES_COPY.save)}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="secondary" size="sm" icon="edit" onClick={onStartEdit}>
                    {t(NOTES_COPY.edit)}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    icon="trash-2"
                    disabled={deleting}
                    pending={deleting}
                    onClick={() => onRequestDelete({ path: activeNote.path, title: activeNote.title })}
                  >
                    {t(NOTES_COPY.delete)}
                  </Button>
                </>
              )}
            </div>
          ) : null}
        </div>

        <div className="notes-reader-meta">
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
          <MonoId value={selectedPath} />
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

      <div className="notes-reader-body">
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
          editorLoader={editorLoader}
        />
      </div>
    </div>
  )
}
