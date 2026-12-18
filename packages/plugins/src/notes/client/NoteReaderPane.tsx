/**
 * Unified Note Reader & Editor pane (`NoteReaderPane`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { HelmxIcon, usePersistedState, type MarkdownEditorHandle, type MarkdownEditorLoader } from '@helmx/ui'
import { usePluginTranslator, type MarkdownViewProps } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_DEFAULT_VAULT_ID, type NoteLinkTarget, formatModifiedTimestamp, formatNoteShortTimestamp, getParentFolder,
  splitFolderSegments, type NoteReadResult,
} from './models.ts'
import type { UploadedVaultAsset } from './asset-cache.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { type NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import { NOTES_COPY } from './copy.ts'
import { captureNoteViewportSnapshot, computeEditorFocusTarget, parseStoredNoteViewport, recordNoteReadingCaret, resolveNoteEditorSelection, restoreNoteViewportSnapshot, type NoteViewportSnapshot } from './viewport-anchor.ts'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface NoteReaderPaneProps {
  locale: HelmxLocale
  vaultId?: string
  vaultLabels?: Readonly<Record<string, string>>
  notePath: string
  anchor?: string
  revision?: string
  anchorRequest?: number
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
  completing?: boolean
  saveConflict: boolean
  previousDiskContent?: string
  showExternalChanges?: boolean
  onCloseExternalChanges?: () => void
  saveError: string | undefined
  reloadSeq?: number
  initialFocus?: 'title' | 'body' | null
  portalContainer?: HTMLElement | null
  onReaderBodyRef?: (el: HTMLDivElement | null) => void
  onEditorHandleChange?: (editor: MarkdownEditorHandle | null) => void
  consumePendingViewportSnapshot?: () => NoteViewportSnapshot | null
  onSelectFolder: (dirPath: string) => void
  onAskSelection?: (selectionText: string) => void
  onOpenNoteTarget?: (vaultId: string, relPath: string, anchor?: string, revision?: string) => void
  readNotePreview?: (target: NoteLinkTarget) => Promise<NoteReadResult>
  onCopySection?: (anchor: string) => void
  onSearchNotes?: (query: string) => Promise<NoteLinkCompleterItem[]>
  onTitleDraftChange?: (nextTitle: string) => void
  onCommitTitleRename?: (options?: { nextFocus?: 'title' | 'body' | null }) => Promise<string | null> | void
  onDraftChange: (value: string) => void
  onComposingChange?: (composing: boolean) => void
  onSaveEdit: () => void
  onOverwriteSave?: (comparedSha256: string) => void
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

export function NoteReaderPane(props: NoteReaderPaneProps): ReactNode {
  const {
    locale, vaultId = NOTES_DEFAULT_VAULT_ID, notePath, sessionKey, activeNote, editing,
    initialFocus = null, onReaderBodyRef, consumePendingViewportSnapshot, onSelectFolder,
    noteLoading, noteError, onSaveEdit, anchor, isActiveTab = true, ...restBodyProps
  } = props
  const t = usePluginTranslator()
  const readerBodyRef = useRef<HTMLDivElement | null>(null)
  const paperRef = useRef<HTMLDivElement | null>(null)
  const [readingPosition, setReadingPosition] = usePersistedState<NoteViewportSnapshot | null>('reading-position', null, {
    tier: 'local', scopeKey: `note:${vaultId}:${notePath}`, parse: parseStoredNoteViewport,
  })
  const readingPositionRef = useRef(readingPosition)
  readingPositionRef.current = readingPosition
  useEffect(() => {
    const scroller = readerBodyRef.current
    if (editing || !isActiveTab || !scroller || activeNote === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let pendingPosition: NoteViewportSnapshot | null = null
    const persist = (): void => {
      if (!pendingPosition) return
      const position = scroller.isConnected && scroller.clientHeight > 0
        ? captureNoteViewportSnapshot(scroller, 'read', { viewportOnly: true })
        : pendingPosition
      pendingPosition = null
      if (position) setReadingPosition(position)
    }
    const handleScroll = (): void => {
      const scrollTop = scroller.scrollTop
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      pendingPosition = { sourceMode: 'read', scrollTop, scrollRatio: maxScrollTop > 0 ? scrollTop / maxScrollTop : 0, contentHeight: scroller.scrollHeight, block: null }
      clearTimeout(timer)
      timer = setTimeout(persist, 200)
    }
    scroller.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', handleScroll)
      clearTimeout(timer)
      persist()
    }
  }, [editing, isActiveTab, activeNote?.path, setReadingPosition])
  const onReaderBodyRefRef = useRef(onReaderBodyRef)
  onReaderBodyRefRef.current = onReaderBodyRef
  const consumeSnapshotRef = useRef(consumePendingViewportSnapshot)
  consumeSnapshotRef.current = consumePendingViewportSnapshot
  const assignReaderBodyRef = useCallback((el: HTMLDivElement | null): void => {
    readerBodyRef.current = el
    onReaderBodyRefRef.current?.(el)
  }, [])

  useIsomorphicLayoutEffect(() => {
    const callback = onReaderBodyRefRef.current
    if (callback === undefined) return
    if (readerBodyRef.current !== null) callback(readerBodyRef.current)
    return () => { callback(null) }
  }, [sessionKey])

  const activeEnterSnapshotRef = useRef<NoteViewportSnapshot | null>(null)
  const bodyReadyHandledForCycleRef = useRef(false)
  const pendingReadRestoreRafRef = useRef<number | null>(null)
  const prevEditingRef = useRef(editing)
  const prevTabIdentityRef = useRef(sessionKey ?? notePath)
  const restoredInitialReadRef = useRef(false)
  const lastEditSnapshot = useRef<NoteViewportSnapshot | null>(null)

  const restoreReadViewport = useCallback(
    (exitSnapshot: NoteViewportSnapshot): void => {
      if (readerBodyRef.current === null) return
      const firstResult = restoreNoteViewportSnapshot(readerBodyRef.current, 'read', exitSnapshot)
      if (typeof requestAnimationFrame === 'function') {
        const expectedTop = firstResult.appliedScrollTop
        pendingReadRestoreRafRef.current = requestAnimationFrame(() => {
          pendingReadRestoreRafRef.current = null
          const scroller = readerBodyRef.current
          if (scroller !== null && !prevEditingRef.current && Math.abs(scroller.scrollTop - expectedTop) <= 2) {
            restoreNoteViewportSnapshot(scroller, 'read', exitSnapshot)
          }
        })
      }
    },
    [],
  )

  const releaseHeightLock = useCallback((): void => {
    if (paperRef.current !== null && paperRef.current.style.minHeight !== '') paperRef.current.style.minHeight = ''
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
    return consumeSnapshotRef.current?.() ?? null
  }, [])

  useIsomorphicLayoutEffect(() => {
    const tabIdentity = sessionKey ?? notePath
    if (prevTabIdentityRef.current !== tabIdentity) {
      prevTabIdentityRef.current = tabIdentity
      prevEditingRef.current = editing
      restoredInitialReadRef.current = false
      lastEditSnapshot.current = null
      activeEnterSnapshotRef.current = null
      bodyReadyHandledForCycleRef.current = false
      cancelPendingReadRestoreRaf()
      releaseHeightLock()
      return
    }
    const wasEditing = prevEditingRef.current
    if (wasEditing === editing) {
      if (!editing && isActiveTab && !restoredInitialReadRef.current && activeNote !== undefined) {
        restoredInitialReadRef.current = true
        const initialSnap = consumeSnapshotRef.current?.() ?? null
        if (initialSnap !== null && initialSnap.sourceMode === 'edit') restoreReadViewport(initialSnap)
        else if (!anchor && readingPositionRef.current) restoreReadViewport(readingPositionRef.current)
      }
      return
    }
    prevEditingRef.current = editing
    cancelPendingReadRestoreRaf()

    if (!wasEditing && editing) {
      if (bodyReadyHandledForCycleRef.current) { bodyReadyHandledForCycleRef.current = false; releaseHeightLock(); return }
      const snapshot = consumeSnapshotRef.current?.() ?? null
      if (initialFocus === 'title') { activeEnterSnapshotRef.current = null; releaseHeightLock(); return }
      activeEnterSnapshotRef.current = snapshot
      // Hold pre-switch paper height while Milkdown hydrates asynchronously to avoid scroll flash.
      if (snapshot !== null && snapshot.scrollTop > 4 && snapshot.contentHeight > 0 && paperRef.current !== null && readerBodyRef.current !== null) {
        paperRef.current.style.minHeight = `${Math.ceil(snapshot.contentHeight)}px`
        readerBodyRef.current.scrollTop = Math.round(snapshot.scrollTop)
      }
      return
    }

    activeEnterSnapshotRef.current = null
    bodyReadyHandledForCycleRef.current = false
    releaseHeightLock()
    const exitSnapshot = consumeSnapshotRef.current?.() ?? null
    if (exitSnapshot !== null) { lastEditSnapshot.current = exitSnapshot; restoreReadViewport(exitSnapshot) }
  }, [activeNote, anchor, editing, initialFocus, isActiveTab, notePath, sessionKey, cancelPendingReadRestoreRaf, releaseHeightLock, restoreReadViewport])

  useEffect(() => () => { cancelPendingReadRestoreRaf(); releaseHeightLock() }, [cancelPendingReadRestoreRaf, releaseHeightLock])

  const handleBodyEditorReady = useCallback(
    (editor: MarkdownEditorHandle): void => {
      bodyReadyHandledForCycleRef.current = true
      const snapshot = takePendingEnterSnapshot()
      releaseHeightLock()
      if (snapshot === null) { editor.focus('start'); return }
      const restored = restoreNoteViewportSnapshot(readerBodyRef.current, 'edit', snapshot)
      const scroller = readerBodyRef.current
      const previous = lastEditSnapshot.current
      // Reuse an earlier caret only when the reader is still in the same place.
      const selection = snapshot.selection ?? (previous && Math.abs(previous.scrollTop - snapshot.scrollTop) < 24 ? previous.selection : undefined)
      if (selection && scroller) {
        const range = resolveNoteEditorSelection(scroller, selection)
        if (range && (editor as MarkdownEditorHandle & { selectDomRange?: (value: Range) => boolean }).selectDomRange?.(range)) return
      }
      const focusTarget = computeEditorFocusTarget(restored, snapshot)
      if (focusTarget !== null && editor.focusAtPoint(focusTarget.point, { avoidCodeBlockPreview: focusTarget.avoidCodeBlockPreview })) {
        return
      }
      editor.focus('start')
    },
    [releaseHeightLock, takePendingEnterSnapshot],
  )

  const parentSegments = splitFolderSegments(getParentFolder(notePath))
  const fullModifiedTs = activeNote !== undefined ? formatModifiedTimestamp(activeNote.modifiedAt, locale) : ''
  const shortModifiedTs = activeNote !== undefined ? formatNoteShortTimestamp(activeNote.modifiedAt) : ''
  const timeTitle = fullModifiedTs !== '' ? `${t(NOTES_COPY.updatedAtLabel)} ${fullModifiedTs}` : ''

  return (
    <div className="notes-reader-surface flex-col flex-1">
      <div ref={assignReaderBodyRef} className="notes-reader-body flex-1"
        onPointerUp={(event) => { if (!editing) recordNoteReadingCaret(event.currentTarget, event.nativeEvent) }}>
        <div ref={paperRef} className="notes-reader-paper flex-col w-full min-w-0">
          {!editing ? (
            <header className="notes-doc-header flex-col gap-2 min-w-0">
              <h1 className="notes-doc-title w-full min-w-0 break-word" title={activeNote?.title ?? notePath}>
                {activeNote?.title ?? notePath}
              </h1>
            </header>
          ) : null}

          <NoteBodySurface
            {...restBodyProps}
            locale={locale}
            vaultId={vaultId}
            notePath={notePath}
            sessionKey={sessionKey}
            note={activeNote}
            loading={noteLoading}
            error={noteError}
            editing={editing}
            isActiveTab={isActiveTab}
            anchor={anchor}
            initialFocus={initialFocus}
            onSave={onSaveEdit}
            onBodyEditorReady={handleBodyEditorReady}
          />
          {!editing && (parentSegments.length > 0 || shortModifiedTs !== '') ? (
            <div className="notes-reader-meta flex-row flex-wrap min-w-0 text-muted">
              {parentSegments.length > 0 ? (
                <nav className="notes-reader-folder-crumb min-w-0" aria-label={t(NOTES_COPY.noteParentFolderLabel)}>
                  <HelmxIcon name="folder" size={12} />
                  {parentSegments.map((seg, idx) => (
                    <span key={seg.path} className="notes-reader-folder-seg">
                      {idx > 0 ? <span className="notes-breadcrumb-sep" aria-hidden="true">/</span> : null}
                      <button type="button" className="notes-breadcrumb-btn" onClick={() => onSelectFolder(seg.path)}>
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
    </div>
  )
}
