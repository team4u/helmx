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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { HelmxIcon, type MarkdownEditorHandle, type MarkdownEditorLoader } from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_DEFAULT_VAULT_ID,
  formatModifiedTimestamp,
  formatNoteShortTimestamp,
  getParentFolder,
  splitFolderSegments,
  type NoteReadResult,
} from './models.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { type NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import { NOTES_COPY } from './copy.ts'
import {
  captureNoteViewportSnapshot,
  computeEditorFocusTarget,
  restoreNoteViewportSnapshot,
  type NoteViewportSnapshot,
} from './viewport-anchor.ts'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  vaultId?: string
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  sessionKey?: string
  mountId?: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  isActiveTab?: boolean
  draftContent: string
  draftTitle?: string
  titleError?: string
  renamingTitle?: boolean
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onReaderBodyRef?: (el: HTMLDivElement | null) => void
  consumePendingViewportSnapshot?: () => NoteViewportSnapshot | null
  onSelectFolder: (dirPath: string) => void
  onAskSelection?: (selectionText: string) => void
  onOpenNoteTarget?: (vaultId: string, relPath: string) => void
  onDoubleClickToEdit?: () => void
  onDoubleClickTitleToEdit?: () => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onRewriteSelection?: (request: NoteRewriteRequest) => Promise<string>
  onTitleDraftChange?: (nextTitle: string) => void
  onCommitTitleRename?: (options?: { nextFocus?: 'title' | 'body' | null }) => Promise<string | null> | void
  onDraftChange: (value: string) => void
  onComposingChange?: (composing: boolean) => void
  onSaveEdit: () => void
  onOverwriteSave?: () => void
  onCompleteEdit?: () => void
  onRetryRead: () => void
  onCloseTab?: () => void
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
  mountId,
  activeNote,
  noteLoading,
  noteError,
  editing,
  isActiveTab = true,
  draftContent,
  draftTitle,
  titleError,
  renamingTitle = false,
  isDirty,
  saving,
  saveConflict,
  saveError,
  reloadSeq = 0,
  initialFocus = null,
  portalContainer,
  onReaderBodyRef,
  consumePendingViewportSnapshot,
  onSelectFolder,
  onAskSelection,
  onOpenNoteTarget,
  onDoubleClickToEdit,
  onDoubleClickTitleToEdit,
  onSearchNotes,
  onRewriteSelection,
  onTitleDraftChange,
  onCommitTitleRename,
  onDraftChange,
  onComposingChange,
  onSaveEdit,
  onOverwriteSave,
  onCompleteEdit,
  onRetryRead,
  onCloseTab,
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
  const paperRef = useRef<HTMLDivElement | null>(null)
  const onReaderBodyRefRef = useRef(onReaderBodyRef)
  onReaderBodyRefRef.current = onReaderBodyRef
  const consumePendingViewportSnapshotRef = useRef(consumePendingViewportSnapshot)
  consumePendingViewportSnapshotRef.current = consumePendingViewportSnapshot
  const assignReaderBodyRef = useCallback((el: HTMLDivElement | null): void => {
    readerBodyRef.current = el
    onReaderBodyRefRef.current?.(el)
  }, [])
  const localPendingSnapshotRef = useRef<NoteViewportSnapshot | null>(null)
  const activeEnterSnapshotRef = useRef<NoteViewportSnapshot | null>(null)
  const bodyReadyHandledForCycleRef = useRef(false)
  const pendingReadRestoreRafRef = useRef<number | null>(null)
  const prevEditingRef = useRef(editing)
  const prevTabIdentityRef = useRef(sessionKey ?? notePath)
  const lastTitlePointerTypeRef = useRef<'mouse' | 'touch' | 'pen'>('mouse')

  const releaseHeightLock = useCallback((): void => {
    if (paperRef.current !== null && paperRef.current.style.minHeight !== '') {
      paperRef.current.style.minHeight = ''
    }
  }, [])

  const cancelPendingReadRestoreRaf = useCallback((): void => {
    if (pendingReadRestoreRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingReadRestoreRafRef.current)
      pendingReadRestoreRafRef.current = null
    }
  }, [])

  const takePendingEnterSnapshot = useCallback((): NoteViewportSnapshot | null => {
    if (activeEnterSnapshotRef.current !== null) {
      const snap = activeEnterSnapshotRef.current
      activeEnterSnapshotRef.current = null
      return snap
    }
    const fresh =
      localPendingSnapshotRef.current ?? consumePendingViewportSnapshotRef.current?.() ?? null
    localPendingSnapshotRef.current = null
    return fresh
  }, [])

  const handleTitlePointerDown = useCallback((event: PointerEvent<HTMLHeadingElement>): void => {
    lastTitlePointerTypeRef.current =
      event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
  }, [])

  const handleTitleDoubleClick = useCallback((): void => {
    if (onDoubleClickTitleToEdit === undefined || lastTitlePointerTypeRef.current !== 'mouse') return
    localPendingSnapshotRef.current = null
    onDoubleClickTitleToEdit()
  }, [onDoubleClickTitleToEdit])

  useIsomorphicLayoutEffect(() => {
    const tabIdentity = sessionKey ?? notePath
    if (prevTabIdentityRef.current !== tabIdentity) {
      prevTabIdentityRef.current = tabIdentity
      prevEditingRef.current = editing
      localPendingSnapshotRef.current = null
      activeEnterSnapshotRef.current = null
      bodyReadyHandledForCycleRef.current = false
      cancelPendingReadRestoreRaf()
      releaseHeightLock()
      return
    }

    const wasEditing = prevEditingRef.current
    if (wasEditing === editing) return
    prevEditingRef.current = editing
    cancelPendingReadRestoreRaf()

    if (!wasEditing && editing) {
      if (bodyReadyHandledForCycleRef.current) {
        bodyReadyHandledForCycleRef.current = false
        releaseHeightLock()
        return
      }
      const snapshot =
        localPendingSnapshotRef.current ?? consumePendingViewportSnapshotRef.current?.() ?? null
      localPendingSnapshotRef.current = null
      if (initialFocus === 'title') {
        activeEnterSnapshotRef.current = null
        releaseHeightLock()
        return
      }
      activeEnterSnapshotRef.current = snapshot
      // Hold pre-switch paper height while Milkdown hydrates asynchronously so
      // `.notes-reader-body` does not collapse to a single-line loading state and flash back to top.
      if (
        snapshot !== null &&
        snapshot.scrollTop > 4 &&
        snapshot.contentHeight > 0 &&
        paperRef.current !== null &&
        readerBodyRef.current !== null
      ) {
        paperRef.current.style.minHeight = `${Math.ceil(snapshot.contentHeight)}px`
        readerBodyRef.current.scrollTop = Math.round(snapshot.scrollTop)
      }
      return
    }

    // Exiting edit mode back to reading mode: restore anchor synchronously before paint.
    activeEnterSnapshotRef.current = null
    bodyReadyHandledForCycleRef.current = false
    releaseHeightLock()
    const exitSnapshot = consumePendingViewportSnapshotRef.current?.() ?? null
    if (exitSnapshot !== null && readerBodyRef.current !== null) {
      const firstResult = restoreNoteViewportSnapshot(readerBodyRef.current, 'read', exitSnapshot)
      if (typeof requestAnimationFrame === 'function') {
        const expectedTop = firstResult.appliedScrollTop
        pendingReadRestoreRafRef.current = requestAnimationFrame(() => {
          pendingReadRestoreRafRef.current = null
          const scroller = readerBodyRef.current
          if (scroller === null || prevEditingRef.current) return
          if (Math.abs(scroller.scrollTop - expectedTop) <= 2) {
            restoreNoteViewportSnapshot(scroller, 'read', exitSnapshot)
          }
        })
      }
    }
  }, [editing, initialFocus, notePath, sessionKey, cancelPendingReadRestoreRaf, releaseHeightLock])

  useEffect(
    () => () => {
      cancelPendingReadRestoreRaf()
      releaseHeightLock()
    },
    [cancelPendingReadRestoreRaf, releaseHeightLock],
  )

  const handleBodyEditorReady = useCallback(
    (editor: MarkdownEditorHandle): void => {
      bodyReadyHandledForCycleRef.current = true
      const snapshot = takePendingEnterSnapshot()
      // Release the temporary loading-phase height hold now that ProseMirror DOM is visible
      // so `scrollHeight` and block geometry reflect the true editing layout.
      releaseHeightLock()
      if (snapshot === null) {
        editor.focus('start')
        return
      }
      const restored = restoreNoteViewportSnapshot(readerBodyRef.current, 'edit', snapshot)
      const focusTarget = computeEditorFocusTarget(restored, snapshot)
      if (focusTarget !== null) {
        const focused = editor.focusAtPoint(focusTarget.point, {
          avoidCodeBlockPreview: focusTarget.avoidCodeBlockPreview,
        })
        if (!focused) {
          editor.focus('start')
        }
        return
      }
      editor.focus('start')
    },
    [releaseHeightLock, takePendingEnterSnapshot],
  )

  const handleDoubleClickParagraph = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      if (onDoubleClickToEdit === undefined) return
      localPendingSnapshotRef.current = captureNoteViewportSnapshot(readerBodyRef.current, 'read', {
        clickedElement: event.target instanceof Element ? event.target : null,
        clientX: event.clientX,
        clientY: event.clientY,
      })
      onDoubleClickToEdit()
    },
    [onDoubleClickToEdit],
  )
  const parentFolder = getParentFolder(notePath)
  const parentSegments = splitFolderSegments(parentFolder)
  const fullModifiedTs =
    activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const shortModifiedTs =
    activeNote !== undefined ? formatNoteShortTimestamp(activeNote.modifiedAt) : ''
  const timeTitle =
    fullModifiedTs !== '' ? `${t(NOTES_COPY.updatedAtLabel)} ${fullModifiedTs}` : ''

  const hasMetaRow = parentSegments.length > 0 || shortModifiedTs !== ''

  return (
    <div className="notes-reader-surface flex-col flex-1">
      <div ref={assignReaderBodyRef} className="notes-reader-body flex-1">
        <div ref={paperRef} className="notes-reader-paper flex-col w-full min-w-0">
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
            mountId={mountId}
            note={activeNote}
            loading={noteLoading}
            error={noteError}
            editing={editing}
            isActiveTab={isActiveTab}
            scrollContainerRef={readerBodyRef}
            draftContent={draftContent}
            draftTitle={draftTitle}
            titleError={titleError}
            renamingTitle={renamingTitle}
            isDirty={isDirty}
            saving={saving}
            saveConflict={saveConflict}
            saveError={saveError}
            reloadSeq={reloadSeq}
            initialFocus={initialFocus}
            portalContainer={portalContainer}
            onTitleDraftChange={onTitleDraftChange}
            onCommitTitleRename={onCommitTitleRename}
            onDraftChange={onDraftChange}
            onComposingChange={onComposingChange}
            onSave={onSaveEdit}
            onOverwriteSave={onOverwriteSave}
            onCompleteEdit={onCompleteEdit}
            onRetryRead={onRetryRead}
            onCloseTab={onCloseTab}
            onReloadFromDisk={onReloadFromDisk}
            onLinkClick={onLinkClick}
            onOpenNoteTarget={onOpenNoteTarget}
            onAskSelection={onAskSelection}
            onDoubleClickParagraph={handleDoubleClickParagraph}
            onBodyEditorReady={handleBodyEditorReady}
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
