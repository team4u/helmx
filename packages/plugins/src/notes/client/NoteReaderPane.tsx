/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`):
 * - Paper-neutral centered reading/writing surface (`max-width: 740px`) with ZERO
 *   separate sticky header bar (Edit / Cancel / Save controls live in the
 *   enclosing `<TabStrip trailing>` slot);
 * - In reading mode (`!editing`), renders a minimal two-line document header
 *   without bottom rule or `<MonoId>`: `24px` title + top-right `...` document
 *   menu (`Ask AI`, `Copy path`, `Reload from disk`, `Delete`), followed by a single quiet
 *   metadata line (clickable folder breadcrumb, compact date with hover details,
 *   and clickable borderless `#tag` filters);
 * - In editing mode (`editing`), omits the read-only header so `NoteWysiwygEditor`
 *   owns the seamless frameless writing surface without duplicate titles;
 * - Delegates reading & editing body (including authenticated image previews,
 *   Attachments strip, and attachment uploads) to `NoteBodySurface`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useRef, type MouseEvent, type ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Kbd,
  type MarkdownEditorLoader,
} from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  formatCapturedTimestamp,
  formatModifiedTimestamp,
  formatNoteShortTimestamp,
  getParentFolder,
  isDifferentCalendarDay,
  splitFolderSegments,
  type NoteReadResult,
} from './models.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import type { PendingDeleteTarget } from './useNotesLibraryModel.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NOTES_COPY } from './copy.ts'

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  notePath: string
  sessionKey?: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  deleting: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onSelectFolder: (dirPath: string) => void
  onSelectTag: (tag: string) => void
  onAskAi: (notePath: string) => void
  onCopyPath: (notePath: string) => void
  onRequestDelete: (target: PendingDeleteTarget) => void
  onDraftChange: (value: string) => void
  onSaveEdit: () => void
  onCompleteEdit?: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
  resolveImage?: MarkdownViewProps['resolveImage']
  onDownloadAsset?: (assetPath: string, filename?: string) => Promise<void>
  onUploadAsset?: (file: File) => Promise<UploadedVaultAsset>
  onStageRemoveAsset?: (assetPath: string) => void
  registerEditorCleanup?: (cleanup: (() => void) | null) => void
  editorLoader?: MarkdownEditorLoader
}

export function NoteReaderPane({
  locale,
  notePath,
  sessionKey,
  activeNote,
  noteLoading,
  noteError,
  editing,
  deleting,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  reloadSeq = 0,
  initialFocus = null,
  portalContainer,
  onSelectFolder,
  onSelectTag,
  onAskAi,
  onCopyPath,
  onRequestDelete,
  onDraftChange,
  onSaveEdit,
  onCompleteEdit,
  onRetryRead,
  onReloadFromDisk,
  onLinkClick,
  resolveImage,
  onDownloadAsset,
  onUploadAsset,
  onStageRemoveAsset,
  registerEditorCleanup,
  editorLoader,
}: NoteReaderPaneProps): ReactNode {
  const t = usePluginTranslator()
  const focusTransferredRef = useRef(false)
  const parentFolder = getParentFolder(notePath)
  const parentSegments = splitFolderSegments(parentFolder)
  const fullModifiedTs =
    activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const shortModifiedTs =
    activeNote !== undefined ? formatNoteShortTimestamp(activeNote.modifiedAt) : ''
  const fullCapturedTs =
    activeNote !== undefined ? formatCapturedTimestamp(activeNote.capturedAt, locale) : ''
  const capturedMs =
    activeNote?.capturedAt !== undefined ? Date.parse(activeNote.capturedAt) : Number.NaN
  const showSeparateCaptured =
    activeNote !== undefined &&
    isDifferentCalendarDay(capturedMs, activeNote.modifiedAt)
  const shortCapturedTs = showSeparateCaptured ? formatNoteShortTimestamp(capturedMs) : ''

  const timeTitleParts: string[] = []
  if (fullModifiedTs !== '') {
    timeTitleParts.push(`${t(NOTES_COPY.updatedAtLabel)} ${fullModifiedTs}`)
  }
  if (fullCapturedTs !== '') {
    timeTitleParts.push(`${t(NOTES_COPY.capturedAtLabel)} ${fullCapturedTs}`)
  }
  const timeTitle = timeTitleParts.join(' · ')

  const hasMetaRow =
    parentSegments.length > 0 ||
    shortModifiedTs !== '' ||
    (activeNote !== undefined && activeNote.tags.length > 0)

  return (
    <div className="notes-reader-surface">
      <div className="notes-reader-body">
        <div className="notes-reader-paper">
          {!editing ? (
            <header className="notes-doc-header">
              <div className="notes-doc-title-row">
                <h1 className="notes-doc-title" title={activeNote?.title ?? notePath}>
                  {activeNote?.title ?? notePath}
                </h1>

                {activeNote !== undefined ? (
                  <DropdownMenu
                    onOpenChange={(open) => {
                      if (open) focusTransferredRef.current = false
                    }}
                  >
                    <DropdownMenuTrigger asChild>
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="more-horizontal"
                        className="notes-doc-menu-trigger"
                        label={t(NOTES_COPY.noteActions)}
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuPortal container={portalContainer ?? undefined}>
                      <DropdownMenuContent
                        portalled={false}
                        align="end"
                        sideOffset={4}
                        onCloseAutoFocus={(event) => {
                          if (focusTransferredRef.current) {
                            focusTransferredRef.current = false
                            event.preventDefault()
                          }
                        }}
                      >
                        <DropdownMenuItem
                          icon="sparkles"
                          shortcut={<Kbd size="sm" desktopOnly>A</Kbd>}
                          onSelect={() => {
                            focusTransferredRef.current = true
                            onAskAi(activeNote.path)
                          }}
                        >
                          {t(NOTES_COPY.askAi)}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          icon="copy"
                          onSelect={() => onCopyPath(activeNote.path)}
                        >
                          {t(NOTES_COPY.copyPath)}
                        </DropdownMenuItem>
                        <DropdownMenuItem icon="refresh-cw" onSelect={onReloadFromDisk}>
                          {t(NOTES_COPY.reloadNote)}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          icon="trash-2"
                          danger
                          disabled={deleting}
                          onSelect={() =>
                            onRequestDelete({ path: activeNote.path, title: activeNote.title })
                          }
                        >
                          {t(NOTES_COPY.delete)}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenuPortal>
                  </DropdownMenu>
                ) : null}
              </div>

              {hasMetaRow ? (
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

                  {shortModifiedTs !== '' ? (
                    <span className="notes-reader-time tabular-nums" title={timeTitle || undefined}>
                      {shortModifiedTs}
                    </span>
                  ) : null}

                  {shortCapturedTs !== '' ? (
                    <span
                      className="notes-reader-time notes-reader-time--captured tabular-nums"
                      title={fullCapturedTs || undefined}
                    >
                      {`${t(NOTES_COPY.capturedAtLabel)} ${shortCapturedTs}`}
                    </span>
                  ) : null}

                  {activeNote !== undefined && activeNote.tags.length > 0 ? (
                    <div className="notes-reader-tags">
                      {activeNote.tags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          className="notes-reader-tag"
                          onClick={() => onSelectTag(tag)}
                        >
                          {`#${tag}`}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </header>
          ) : null}

          <NoteBodySurface
            locale={locale}
            notePath={notePath}
            sessionKey={sessionKey}
            note={activeNote}
            loading={noteLoading}
            error={noteError}
            editing={editing}
            draftContent={draftContent}
            isDirty={isDirty}
            saving={saving}
            saveConflict={saveConflict}
            saveError={saveError}
            reloadSeq={reloadSeq}
            initialFocus={initialFocus}
            portalContainer={portalContainer}
            onDraftChange={onDraftChange}
            onSave={onSaveEdit}
            onCompleteEdit={onCompleteEdit}
            onRetryRead={onRetryRead}
            onReloadFromDisk={onReloadFromDisk}
            onLinkClick={onLinkClick}
            resolveImage={resolveImage}
            onDownloadAsset={onDownloadAsset}
            onUploadAsset={onUploadAsset}
            onStageRemoveAsset={onStageRemoveAsset}
            registerEditorCleanup={registerEditorCleanup}
            editorLoader={editorLoader}
          />
        </div>
      </div>
    </div>
  )
}
