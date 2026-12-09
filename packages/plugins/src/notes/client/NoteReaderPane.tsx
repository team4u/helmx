/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`):
 * - Paper-neutral centered reading/writing surface (aligned with `--conversation-max-width`) with ZERO
 *   separate sticky header bar (Outline / Edit / Done controls and unified `...`
 *   note actions live in the enclosing `<TabStrip>`);
 * - In reading mode (`!editing`), renders a clean full-width two-line document header
 *   without competing buttons, bottom rule, or `<MonoId>`: `24px` title followed by a
 *   single quiet metadata line (clickable folder breadcrumb, compact date with hover
 *   details, and clickable borderless `#tag` filters);
 * - In editing mode (`editing`), omits the read-only header so `NoteWysiwygEditor`
 *   owns the seamless frameless writing surface without duplicate titles;
 * - Delegates reading & editing body (including authenticated image previews,
 *   Attachments strip, and attachment uploads) to `NoteBodySurface`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { HelmxIcon, type MarkdownEditorLoader } from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_DEFAULT_VAULT_ID,
  formatCapturedTimestamp,
  formatModifiedTimestamp,
  formatNoteShortTimestamp,
  getParentFolder,
  isDifferentCalendarDay,
  splitFolderSegments,
  type NoteReadResult,
} from './models.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { type NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import { NOTES_COPY, notesSourceConversationLabel } from './copy.ts'

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  vaultId?: string
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  sessionKey?: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  isActiveTab?: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onReaderBodyRef?: (el: HTMLDivElement | null) => void
  onSelectFolder: (dirPath: string) => void
  onSelectTag: (tag: string) => void
  onAskSelection?: (selectionText: string) => void
  onOpenSourceConversation?: (conversationId: number) => void
  onOpenNoteTarget?: (vaultId: string, relPath: string) => void
  onDoubleClickToEdit?: () => void
  onDoubleClickTitleToEdit?: () => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onRewriteSelection?: (request: NoteRewriteRequest) => Promise<string>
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
  editorLoader?: MarkdownEditorLoader
}

export function NoteReaderPane({
  locale,
  vaultId = NOTES_DEFAULT_VAULT_ID,
  vaultLabels,
  notePath,
  sessionKey,
  activeNote,
  noteLoading,
  noteError,
  editing,
  isActiveTab = true,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  reloadSeq = 0,
  initialFocus = null,
  portalContainer,
  onReaderBodyRef,
  onSelectFolder,
  onSelectTag,
  onAskSelection,
  onOpenSourceConversation,
  onOpenNoteTarget,
  onDoubleClickToEdit,
  onDoubleClickTitleToEdit,
  onSearchNotes,
  onRewriteSelection,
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
  editorLoader,
}: NoteReaderPaneProps): ReactNode {
  const t = usePluginTranslator()
  const readerBodyRef = useRef<HTMLDivElement | null>(null)
  const onReaderBodyRefRef = useRef(onReaderBodyRef)
  onReaderBodyRefRef.current = onReaderBodyRef
  const assignReaderBodyRef = useCallback((el: HTMLDivElement | null): void => {
    readerBodyRef.current = el
    onReaderBodyRefRef.current?.(el)
  }, [])
  const pendingScrollTopRef = useRef<number | null>(null)
  const lastTitlePointerTypeRef = useRef<'mouse' | 'touch' | 'pen'>('mouse')

  const handleTitlePointerDown = useCallback((event: PointerEvent<HTMLHeadingElement>): void => {
    lastTitlePointerTypeRef.current =
      event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
  }, [])

  const handleTitleDoubleClick = useCallback((): void => {
    if (onDoubleClickTitleToEdit === undefined || lastTitlePointerTypeRef.current !== 'mouse') return
    if (readerBodyRef.current !== null) {
      pendingScrollTopRef.current = readerBodyRef.current.scrollTop
    }
    onDoubleClickTitleToEdit()
  }, [onDoubleClickTitleToEdit])

  useEffect(() => {
    if (!editing || pendingScrollTopRef.current === null) return
    const savedScrollTop = pendingScrollTopRef.current
    pendingScrollTopRef.current = null
    const container = readerBodyRef.current
    if (container === null) return
    const restore = (): void => {
      if (readerBodyRef.current !== null) {
        readerBodyRef.current.scrollTop = savedScrollTop
      }
    }
    restore()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(restore)
    }
  }, [editing])

  const handleDoubleClickParagraph = useCallback((): void => {
    if (onDoubleClickToEdit === undefined) return
    if (readerBodyRef.current !== null) {
      pendingScrollTopRef.current = readerBodyRef.current.scrollTop
    }
    onDoubleClickToEdit()
  }, [onDoubleClickToEdit])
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

  const sourceConvId = activeNote?.sourceConversation?.conversationId
  const hasMetaRow =
    parentSegments.length > 0 ||
    shortModifiedTs !== '' ||
    sourceConvId !== undefined ||
    (activeNote !== undefined && activeNote.tags.length > 0)

  return (
    <div className="notes-reader-surface flex-col flex-1">
      <div ref={assignReaderBodyRef} className="notes-reader-body flex-1">
        <div className="notes-reader-paper flex-col w-full min-w-0">
          {!editing ? (
            <header className="notes-doc-header flex-col gap-2 min-w-0">
              <h1
                className="notes-doc-title w-full min-w-0 break-word"
                title={activeNote?.title ?? notePath}
                onPointerDown={handleTitlePointerDown}
                onDoubleClick={handleTitleDoubleClick}
              >
                {activeNote?.title ?? notePath}
              </h1>

              {hasMetaRow ? (
                <div className="notes-reader-meta flex-row flex-wrap min-w-0 text-muted">
                  {parentSegments.length > 0 ? (
                    <nav
                      className="notes-reader-folder-crumb min-w-0"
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
                    <span className="notes-reader-time nowrap shrink-0 tabular-nums" title={timeTitle || undefined}>
                      {shortModifiedTs}
                    </span>
                  ) : null}

                  {shortCapturedTs !== '' ? (
                    <span
                      className="notes-reader-time notes-reader-time--captured nowrap shrink-0 tabular-nums"
                      title={fullCapturedTs || undefined}
                    >
                      {`${t(NOTES_COPY.capturedAtLabel)} ${shortCapturedTs}`}
                    </span>
                  ) : null}

                  {sourceConvId !== undefined ? (
                    <button
                      type="button"
                      className="notes-source-conv-chip tabular-nums"
                      onClick={() => onOpenSourceConversation?.(sourceConvId)}
                    >
                      <HelmxIcon name="message-square" size={11} />
                      <span>{notesSourceConversationLabel(sourceConvId, locale)}</span>
                    </button>
                  ) : null}

                  {activeNote !== undefined && activeNote.tags.length > 0 ? (
                    <div className="notes-reader-tags flex-wrap">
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
            vaultId={vaultId}
            vaultLabels={vaultLabels}
            notePath={notePath}
            sessionKey={sessionKey}
            note={activeNote}
            loading={noteLoading}
            error={noteError}
            editing={editing}
            isActiveTab={isActiveTab}
            scrollContainerRef={readerBodyRef}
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
            onOpenNoteTarget={onOpenNoteTarget}
            onAskSelection={onAskSelection}
            onDoubleClickParagraph={handleDoubleClickParagraph}
            onSearchNotes={onSearchNotes}
            onRewriteSelection={onRewriteSelection}
            resolveImage={resolveImage}
            onDownloadAsset={onDownloadAsset}
            onUploadAsset={onUploadAsset}
            onStageRemoveAsset={onStageRemoveAsset}
            editorLoader={editorLoader}
          />
        </div>
      </div>
    </div>
  )
}
