/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useRef, type ReactNode } from 'react'
import { HelmxIcon, useIsomorphicLayoutEffect, useReadingPosition, type MarkdownEditorHandle } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  formatModifiedTimestamp, formatNoteShortTimestamp, getParentFolder,
  splitFolderSegments,
} from './models.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NoteCommentTray } from './NoteCommentTray.tsx'
import { useNoteComments } from './use-note-comments.ts'
import type { NotesLibraryModel } from './useNotesLibraryModel.ts'
import { NOTES_COPY } from './copy.ts'
import { captureNoteViewportSnapshot, computeEditorFocusTarget, parseStoredNoteViewport, recordNoteReadingCaret, resolveNoteEditorSelection, restoreNoteViewportSnapshot, type NoteViewportSnapshot } from './viewport-anchor.ts'

export interface NoteReaderPaneProps {
  model: NotesLibraryModel
  portalContainer: HTMLElement | null
  showExternalChanges: boolean
  onCloseExternalChanges: () => void
}

export function NoteReaderPane(props: NoteReaderPaneProps): ReactNode {
  const { locale, activeSession, selectedPath: notePath, anchor, anchorRequest, hostTabActive: isActiveTab, readerRef: readerBodyRef, store } = props.model
  const vaultId = activeSession?.vaultId ?? props.model.activeVaultId
  const sessionKey = activeSession?.key ?? ''
  const editing = activeSession?.editing ?? false
  const initialFocus = activeSession?.initialEditFocus
  const activeNote = activeSession?.note
  const t = usePluginTranslator()
  const comments = useNoteComments(props.model)
  const paperRef = useRef<HTMLDivElement | null>(null)
  const lastEditSnapshot = useRef<NoteViewportSnapshot | null>(null)
  const pendingFrame = useRef<number | undefined>(undefined)

  const cancelRestore = () => {
    if (pendingFrame.current !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingFrame.current)
    pendingFrame.current = undefined
  }

  const restoreReadViewport = (scroller: HTMLElement, snapshot: NoteViewportSnapshot) => {
    const { appliedScrollTop } = restoreNoteViewportSnapshot(scroller, 'read', snapshot)
    if (typeof requestAnimationFrame !== 'function') return
    cancelRestore()
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = undefined
      if (readerBodyRef.current === scroller && Math.abs(scroller.scrollTop - appliedScrollTop) <= 2) {
        restoreNoteViewportSnapshot(scroller, 'read', snapshot)
      }
    })
  }

  useIsomorphicLayoutEffect(() => { lastEditSnapshot.current = null }, [sessionKey])
  useIsomorphicLayoutEffect(() => {
    const paper = paperRef.current
    const scroller = readerBodyRef.current
    // Only the ready editor consumes the entry snapshot. It may hydrate before or after layout.
    const snapshot = editing && initialFocus === 'body' && store.peekViewport(sessionKey)
    if (snapshot && snapshot.scrollTop > 4 && snapshot.contentHeight > 0 && paper && scroller) {
      paper.style.minHeight = `${Math.ceil(snapshot.contentHeight)}px`
      scroller.scrollTop = Math.round(snapshot.scrollTop)
    }
    return () => {
      if (paper) paper.style.minHeight = ''
      cancelRestore()
    }
  }, [editing, initialFocus, readerBodyRef, sessionKey, store])

  useIsomorphicLayoutEffect(() => {
    const scroller = readerBodyRef.current
    if (editing || !activeNote || !scroller) return
    const pending = store.peekViewport(sessionKey)
    if (!pending || (!isActiveTab && pending.sourceMode !== 'edit')) return
    store.takeViewport(sessionKey)
    if (pending.sourceMode === 'edit') lastEditSnapshot.current = pending
    restoreReadViewport(scroller, pending)
  }, [activeNote, anchor, editing, isActiveTab, sessionKey, store, readerBodyRef])

  useReadingPosition<NoteViewportSnapshot>({
    scopeKey: `note:${vaultId}:${notePath}`,
    scroller: readerBodyRef,
    active: isActiveTab && !editing,
    ready: activeNote !== undefined,
    maintain: editing ? undefined : { content: paperRef, revision: activeNote },
    skipRestore: anchor ? `${anchor}:${anchorRequest}` : editing,
    parse: parseStoredNoteViewport,
    capture: (scroller) => scroller.scrollTop <= 4 ? null : captureNoteViewportSnapshot(scroller, 'read', { viewportOnly: true, revision: activeNote }),
    restore: (scroller, snapshot, reason) => {
      if (reason === 'layout') restoreNoteViewportSnapshot(scroller, 'read', snapshot)
      else restoreReadViewport(scroller, snapshot)
    },
  })

  const handleBodyEditorReady = (editor: MarkdownEditorHandle): void => {
    const snapshot = store.takeViewport(sessionKey)
    if (paperRef.current) paperRef.current.style.minHeight = ''
    if (snapshot === null) { editor.focus('start'); return }
    const restored = restoreNoteViewportSnapshot(readerBodyRef.current, 'edit', snapshot)
    const scroller = readerBodyRef.current
    const previous = lastEditSnapshot.current
    // Reuse an earlier caret only when the reader is still in the same place.
    const selection = snapshot.selection ?? (previous && Math.abs(previous.scrollTop - snapshot.scrollTop) < 24 ? previous.selection : undefined)
    if (selection && scroller) {
      const range = resolveNoteEditorSelection(scroller, selection)
      if (range && editor.selectDomRange?.(range)) return
    }
    const focusTarget = computeEditorFocusTarget(restored, snapshot)
    if (focusTarget !== null && editor.focusAtPoint(focusTarget.point, { avoidCodeBlockPreview: focusTarget.avoidCodeBlockPreview })) {
      return
    }
    editor.focus('start')
  }

  const parentSegments = splitFolderSegments(getParentFolder(notePath))
  const fullModifiedTs = activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const shortModifiedTs = activeNote !== undefined ? formatNoteShortTimestamp(activeNote.modifiedAt) : ''
  const timeTitle = fullModifiedTs !== '' ? `${t(NOTES_COPY.updatedAtLabel)} ${fullModifiedTs}` : ''

  return (
    <div className="notes-reader-surface flex-col flex-1">
      <div ref={readerBodyRef} className="notes-reader-body flex-1" data-activity-scroll={editing ? undefined : 'manual'}
        onPointerUp={(event) => { if (!editing) recordNoteReadingCaret(event.currentTarget, event.nativeEvent) }}>
        <div ref={paperRef} className="notes-reader-paper flex-col w-full min-w-0">
          {!editing ? (
            <header className="notes-doc-header flex-col gap-2 min-w-0">
              <h1 className="notes-doc-title w-full min-w-0 break-word" title={activeNote?.title ?? notePath}>
                {activeNote?.title ?? notePath}
              </h1>
            </header>
          ) : null}

          {activeSession && <NoteBodySurface {...props} textActions={comments.textActions} session={activeSession} onBodyEditorReady={handleBodyEditorReady} />}
          {!editing && (parentSegments.length > 0 || shortModifiedTs !== '') ? (
            <div className="notes-reader-meta flex-row flex-wrap min-w-0 text-muted">
              {parentSegments.length > 0 ? (
                <nav className="notes-reader-folder-crumb min-w-0" aria-label={t(NOTES_COPY.noteParentFolderLabel)}>
                  <HelmxIcon name="folder" size={12} />
                  {parentSegments.map((seg, idx) => (
                    <span key={seg.path} className="notes-reader-folder-seg">
                      {idx > 0 ? <span className="notes-breadcrumb-sep" aria-hidden="true">/</span> : null}
                      <button type="button" className="notes-breadcrumb-btn" onClick={() => store.selectFolder(seg.path)}>
                        {seg.label}
                      </button>
                    </span>
                  ))}
                </nav>
              ) : null}
              {shortModifiedTs !== '' ? (
                <span className="notes-reader-time nowrap shrink-0 tabular-nums" title={timeTitle || undefined}>{shortModifiedTs}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <NoteCommentTray key={`${activeSession?.mountId}:${comments.source}`} state={comments} />
    </div>
  )
}
