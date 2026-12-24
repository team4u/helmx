/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import './hub-widgets.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button, Callout, Checkbox, ConfirmDialog, copyToClipboard, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, IconButton, Kbd,
  LoadingState, Popover, PopoverContent, PopoverPortal, PopoverTrigger, Screen,
  PopoverAnchor, Stack, formatShortcutDisplay, useScreenSidebarHosted, useScreenTabHost,
  type MarkdownEditorHandle,
} from '@helmx/ui'
import { formatNavigationTargetHash, usePluginCommand, usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { NotesSidebar } from './NotesSidebar.tsx'
import { NoteStreamView } from './NoteStreamView.tsx'
import { NoteReaderPane } from './NoteReaderPane.tsx'
import { NoteOutlinePopover } from './NoteOutlinePopover.tsx'
import { NoteHistoryDrawer } from './NoteHistoryDrawer.tsx'
import {
  DeleteFolderDialog, FolderNameDialog, MoveNoteDialog, RenameNoteDialog,
  type FolderDialogMode, type PendingDeleteFolder,
} from './NoteOrganizeDialogs.tsx'
import { VaultManagerDialog, type VaultDialogMode } from './VaultManagerDialog.tsx'
import { isNoteSessionDirty } from './models.ts'
import { useNotesLibraryModel, type NotesLibraryScreenProps } from './useNotesLibraryModel.ts'
import {
  buildClientNoteDeepLinkTarget, getNoteBasenameTitle, parseFolderNotEmptyError, parseNoteTabKey,
} from './models.ts'
import { extractMarkdownHeadings } from './toc.ts'
import { isNotesShortcutScopeActive, readActiveProseSelection } from './shortcuts.ts'
import { captureNoteViewportSnapshot, type NoteViewportSnapshot } from './viewport-anchor.ts'
import {
  NOTES_COPY, notesActionFailed, notesConfirmDeleteBody, notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice, notesDoneShortcutTitle,
  notesEditShortcutTitle, notesFolderKeptAfterMoveFailed, notesNewNoteShortcutTitle, notesRemoteNodeOfflineHint,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const { store } = model
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { hosted: sidebarHosted } = useScreenSidebarHosted()
  // Compact right-stage overlays merge host navigation (back + `[N]`) into this topbar and keep
  // the document title there (the host states this explicitly); wider split hosts hand the title
  // area over to the screen instead.
  const { hosted: screenHosted, mergedNavigation: mergedHostNavigation } = useScreenTabHost()
  const [externalChangesTab, setExternalChangesTab] = useState<string | null>(null)
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false)
  const [vaultDrawerMode, setVaultDialogMode] = useState<VaultDialogMode>(null)
  const [folderDialogMode, setFolderDialogMode] = useState<FolderDialogMode | null>(null)
  const [renameNoteTarget, setRenameNoteTarget] = useState<{ path: string; title: string } | null>(null)
  const [moveNoteTarget, setMoveNoteTarget] = useState<{ path: string; title: string; vaultId: string } | null>(null)
  const activeMoveNote = moveNoteTarget?.vaultId === model.activeVaultId ? moveNoteTarget : null
  useEffect(() => {
    if (moveNoteTarget !== null && activeMoveNote === null) setMoveNoteTarget(null)
  }, [moveNoteTarget, activeMoveNote])
  const requestMoveNote = (path: string, title: string) => setMoveNoteTarget({ path, title, vaultId: model.activeVaultId })
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<PendingDeleteFolder | null>(null)
  const [deletingFolder, setDeletingFolder] = useState(false)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const assignWorkspaceRef = useCallback((el: HTMLDivElement | null): void => {
    workspaceRef.current = el
    setPortalContainer(el)
  }, [])

  const handleRequestDeleteFolder = useCallback(
    async (folderPath: string, noteCount: number): Promise<void> => {
      if (noteCount > 0) {
        setPendingDeleteFolder({ path: folderPath, noteCount, otherFileCount: 0 })
        return
      }
      setDeletingFolder(true)
      try {
        await store.deleteFolder(folderPath, { recursive: false })
      } catch (err) {
        const notEmpty = parseFolderNotEmptyError(err)
        if (notEmpty !== null) {
          setPendingDeleteFolder({
            path: notEmpty.path || folderPath,
            noteCount: notEmpty.noteCount,
            otherFileCount: notEmpty.otherFileCount,
          })
        } else {
          ctx.notify(notesActionFailed(err, model.locale), 'error')
        }
      } finally {
        setDeletingFolder(false)
      }
    },
    [ctx, store.deleteFolder, model.locale],
  )

  const handleConfirmDeleteFolder = useCallback(
    async (folderPath: string, options: { recursive: boolean; deleteOrphanAssets: boolean }): Promise<void> => {
      setDeletingFolder(true)
      try {
        await store.deleteFolder(folderPath, options)
        setPendingDeleteFolder(null)
      } catch (err) {
        ctx.notify(notesActionFailed(err, model.locale), 'error')
      } finally {
        setDeletingFolder(false)
      }
    },
    [ctx, store.deleteFolder, model.locale],
  )

  const activeSession = model.activeSession
  const activeNoteTabKey = activeSession?.key ?? ''
  const activeNote = activeSession?.note
  const completingActive = activeSession?.completing === true
  const docEditing = activeSession?.editing === true
  const readingPath = model.selectedPath
  const isReading = readingPath !== ''
  const isSplitHostedDoc = model.isSplit && isReading
  const activeSummaryTitle = useMemo(
    () => (isReading ? model.index?.notes.find((n) => n.path === readingPath)?.title : undefined),
    [isReading, model.index, readingPath],
  )
  const readerTitle = isReading
    ? activeNote?.title || activeSummaryTitle || getNoteBasenameTitle(readingPath)
    : undefined

  const activeReaderContainerRef = useRef<HTMLDivElement | null>(null)
  const editorHandleRef = useRef<MarkdownEditorHandle | null>(null)
  const skipDocMenuCloseAutoFocusRef = useRef(false)
  const historyMenuAnchor = useRef<HTMLButtonElement | null>(null)
  const pendingViewportRef = useRef<NoteViewportSnapshot | null>(null)

  useEffect(() => {
    store.captureReadViewport = () => {
      const scroller = activeReaderContainerRef.current
      return scroller && scroller.scrollTop > 4 ? captureNoteViewportSnapshot(scroller, 'read', { viewportOnly: true }) : null
    }
    return () => { store.captureReadViewport = undefined }
  }, [store])

  const openFind = (): void => {
    skipDocMenuCloseAutoFocusRef.current = true
    const run = (): void => { editorHandleRef.current?.openFind({ replace: true }) }
    run()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  }

  const startBodyEditWithViewport = (key: string): void => {
    pendingViewportRef.current = captureNoteViewportSnapshot(activeReaderContainerRef.current, 'read')
    store.startEdit(key, 'body')
  }

  const captureExitViewport = useCallback((): NoteViewportSnapshot | null => {
    pendingViewportRef.current = captureNoteViewportSnapshot(activeReaderContainerRef.current, 'edit')
    return pendingViewportRef.current
  }, [])

  const completeEditWithViewport = useCallback(
    (tabKey: string): void => {
      if (tabKey === '') return
      void store.completeEdit(tabKey, {
        onBeforeExitEdit: captureExitViewport,
      })
    },
    [captureExitViewport, store.completeEdit],
  )

  const askAiForSelectionWithViewport = useCallback(
    (tabKey: string, selectedText: string): void => {
      if (tabKey === '') return
      void store.askAiForSelection(tabKey, selectedText, {
        onBeforeExitEdit: captureExitViewport,
      })
    },
    [captureExitViewport, store.askAiForSelection],
  )

  const consumePendingViewportSnapshot = useCallback(
    (tabKey: string): NoteViewportSnapshot | null => {
      const snapshot = pendingViewportRef.current
      pendingViewportRef.current = null
      const initial = store.consumeInitialReadViewportSnapshot(tabKey)
      return snapshot ?? initial
  }, [store])

  const activeContentForDerived =
    activeNoteTabKey === '' ? undefined : docEditing ? activeSession?.draftContent : activeNote?.content
  const [editingOutline, setEditingOutline] = useState<{ key: string; text: string | undefined } | null>(null)
  useEffect(() => {
    if (!docEditing) return
    const timer = setTimeout(() => setEditingOutline({ key: activeNoteTabKey, text: activeContentForDerived }), 180)
    return () => clearTimeout(timer)
  }, [docEditing, activeNoteTabKey, activeContentForDerived])
  const outlineContent = docEditing
    ? (editingOutline?.key === activeNoteTabKey ? editingOutline.text : activeNote?.content)
    : activeContentForDerived
  const activeHeadings = useMemo(() => outlineContent === undefined ? [] : extractMarkdownHeadings(outlineContent), [outlineContent])
  const hasActiveNote = activeNoteTabKey !== '' && activeNote !== undefined

  usePluginCommand(
    'new-note',
    () => { if (!docEditing && isNotesShortcutScopeActive(workspaceRef.current)) void store.createNote() },
    { containerRef: workspaceRef, enabled: !docEditing },
  )
  usePluginCommand(
    'edit-note',
    () => { if (!docEditing && hasActiveNote && isNotesShortcutScopeActive(workspaceRef.current)) startBodyEditWithViewport(activeNoteTabKey) },
    { containerRef: workspaceRef, enabled: !docEditing && hasActiveNote },
  )
  usePluginCommand(
    'ask-ai-note',
    () => {
      if (docEditing || !hasActiveNote || !isNotesShortcutScopeActive(workspaceRef.current)) return
      const selectedProse = readActiveProseSelection(activeReaderContainerRef.current)
      if (selectedProse !== '') {
        window.getSelection?.()?.removeAllRanges()
        if (typeof document !== 'undefined') document.dispatchEvent(new Event('selectionchange'))
        void store.askAiForSelection(activeNoteTabKey, selectedProse)
      } else {
        store.askAiForNote(activeNoteTabKey)
      }
    },
    { containerRef: workspaceRef, enabled: !docEditing && hasActiveNote },
  )
  usePluginCommand(
    'note-history',
    () => {
      if (docEditing || !hasActiveNote || !isNotesShortcutScopeActive(workspaceRef.current)) return
      historyMenuAnchor.current = null
      void store.openHistoryForTab(activeNoteTabKey)
    },
    { containerRef: workspaceRef, enabled: !docEditing && hasActiveNote },
  )

  const sidebarProps = {
    locale: model.locale, vaults: model.vaults, activeVaultId: model.activeVaultId,
    tree: model.filteredTree, totalNoteCount: model.totalNoteCount, folder: model.folder,
    selectedPath: model.selectedPath, query: model.query, expandedDirs: model.expandedDirs,
    portalContainer,
    onRefresh: store.refresh, refreshing: model.refreshing,
    onSelectVault: store.selectVault,
    onOpenLinkFolder: () => setVaultDialogMode('link'),
    onOpenManageVaults: () => setVaultDialogMode('manage'),
    onQueryChange: store.setQuery, onSelectAllNotes: store.selectAllNotes,
    onToggleDir: store.toggleDir, onSelectFolder: store.selectFolder,
    onSelectNote: store.selectNote,
    onOpenNoteSplit: (notePath: string) => ctx.openSplitScreen(buildClientNoteDeepLinkTarget(notePath, model.activeVaultId)),
    onResetFilters: store.resetFilters,
    onCreateNoteInFolder: (dirPath: string) => void store.createNote(dirPath),
    onRequestCreateFolder: (parentFolder: string) => setFolderDialogMode({ kind: 'create', parentFolder }),
    onRequestRenameFolder: (dirPath: string) => setFolderDialogMode({ kind: 'rename', folderPath: dirPath }),
    onRequestDeleteFolder: (dirPath: string, noteCount: number) => void handleRequestDeleteFolder(dirPath, noteCount),
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: requestMoveNote,
    onRequestDeleteNote: (notePath: string, title: string) => store.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
  }

  // The same selectable folder tree, either behind its own trigger button or anchored to another
  // control (`virtualRef`) when the compact merged topbar has no room for the button.
  const foldersPopoverFor = (anchor?: RefObject<HTMLElement>): ReactNode => !sidebarHosted ? (
    <Popover open={foldersPopoverOpen} onOpenChange={setFoldersPopoverOpen}>
      {anchor !== undefined ? (
        <PopoverAnchor virtualRef={anchor} />
      ) : (
        <PopoverTrigger asChild>
          <Button variant="ghost" size="sm" icon="folder" className="notes-folders-popover-trigger shrink-0" aria-label={t(NOTES_COPY.toggleSidebar)}>
            <span className="pane-action-label">{t(NOTES_COPY.sectionFolders)}</span>
          </Button>
        </PopoverTrigger>
      )}
      <PopoverPortal container={portalContainer}>
        <PopoverContent portalled={false} align="start" sideOffset={6} className="notes-folders-popover flex-col">
          <NotesSidebar {...sidebarProps} onNavigate={() => setFoldersPopoverOpen(false)} />
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  ) : null
  const foldersPopover = foldersPopoverFor()
  const noteActionsButtonRef = useRef<HTMLButtonElement | null>(null)
  const openHistoryFromMenu = (): void => {
    historyMenuAnchor.current = noteActionsButtonRef.current
    void store.openHistoryForTab(activeNoteTabKey)
  }
  const returnHistoryFocus = (event: Event): void => {
    const anchor = historyMenuAnchor.current
    historyMenuAnchor.current = null
    if (!model.hostTabActive || !anchor?.isConnected) return
    event.preventDefault()
    // The menu item unmounts on selection. If focus has already moved to a live
    // element since the drawer closed, leave it there.
    const { activeElement, body, documentElement } = anchor.ownerDocument
    if (!activeElement?.isConnected || activeElement === body || activeElement === documentElement) {
      anchor.focus({ preventScroll: true })
    }
  }


  const hasNote = activeNote !== undefined
  const noteTitle = readerTitle ?? readingPath
  const noteVault = activeSession?.vaultId ?? model.activeVaultId
  const compactSplit = isSplitHostedDoc && mergedHostNavigation
  const noteMenuItems = (
    <>
      {compactSplit ? (
        <>
          <DropdownMenuItem icon="folder" onSelect={() => setFoldersPopoverOpen(true)}>{t(NOTES_COPY.sectionFolders)}</DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      {docEditing ? (
        <DropdownMenuItem icon="search" shortcut={<Kbd size="sm" desktopOnly>{formatShortcutDisplay('Mod+F')}</Kbd>} onSelect={openFind}>
          {t(NOTES_COPY.findAndReplace)}
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem icon="sparkles" shortcut={<Kbd size="sm" desktopOnly>A</Kbd>} disabled={!hasNote} onSelect={() => store.askAiForNote(activeNoteTabKey)}>
          {t(NOTES_COPY.askAi)}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem icon="history" shortcut={!docEditing ? <Kbd size="sm" desktopOnly>H</Kbd> : undefined} disabled={!hasNote} onSelect={openHistoryFromMenu}>
        {t(NOTES_COPY.versionHistory)}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem icon="copy" disabled={!hasNote} onSelect={() => void store.copyNoteContent(activeNoteTabKey)}>{t(NOTES_COPY.copyContent)}</DropdownMenuItem>
      <DropdownMenuItem icon="link" onSelect={() => void store.copyNotePath(readingPath)}>{t(NOTES_COPY.copyPath)}</DropdownMenuItem>
      <DropdownMenuItem icon="folder" disabled={!hasNote} onSelect={() => requestMoveNote(readingPath, noteTitle)}>{t(NOTES_COPY.moveNote)}</DropdownMenuItem>
      {activeSession?.previousDiskContent !== undefined && !docEditing ? (
        <DropdownMenuItem icon="git-compare" onSelect={() => setExternalChangesTab(activeNoteTabKey)}>{t(NOTES_COPY.externalChanges)}</DropdownMenuItem>
      ) : null}
      <DropdownMenuItem icon="refresh-cw" onSelect={() => store.requestReloadNote(activeNoteTabKey)}>{t(NOTES_COPY.reloadNote)}</DropdownMenuItem>
      {!docEditing ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="plus" shortcut={<Kbd size="sm" desktopOnly>N</Kbd>} disabled={model.creating} onSelect={() => void store.createNote()}>{t(NOTES_COPY.newNote)}</DropdownMenuItem>
          <DropdownMenuItem icon="notebook-pen" onSelect={store.openAssistant}>{t(NOTES_COPY.openAssistantTitle)}</DropdownMenuItem>
          <DropdownMenuItem icon="book-open" onSelect={store.selectAllNotes}>{t(NOTES_COPY.allNotes)}</DropdownMenuItem>
        </>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuItem icon="trash-2" danger disabled={!hasNote || model.deleting} onSelect={() => store.requestDelete({ path: readingPath, title: noteTitle, vaultId: noteVault })}>
        {t(NOTES_COPY.delete)}
      </DropdownMenuItem>
    </>
  )

  const autoSaveStatusLabel = docEditing
    ? activeSession?.saveConflict
      ? t(NOTES_COPY.autoSaveConflict)
      : activeSession?.saveError !== undefined
        ? t(NOTES_COPY.autoSaveFailed)
        : activeSession?.saving
          ? t(NOTES_COPY.autoSaveSaving)
          : model.activeIsDirty
            ? t(NOTES_COPY.autoSavePending)
            : activeSession?.lastSavedAt !== undefined
              ? t(NOTES_COPY.autoSaveSaved)
              : null
    : null
  const autoSaveToneClass = activeSession?.saveConflict ? ' is-warn' : activeSession?.saveError !== undefined ? ' is-err' : ''

  const renderActiveNoteControls = (): ReactNode => (
    <>
      {activeNote !== undefined ? (
        <NoteOutlinePopover
          key={activeNoteTabKey}
          headings={activeHeadings}
          documentTitle={activeNote.title}
          locale={model.locale}
          containerRef={activeReaderContainerRef}
          portalContainer={portalContainer}
          align="end"
          onSelectHeading={!docEditing ? (heading) => {
            const { vaultId, relPath } = parseNoteTabKey(activeNoteTabKey)
            store.openNoteTarget(vaultId, relPath, heading.id)
            return true
          } : undefined}
        />
      ) : null}
      {docEditing ? (
        <>
          {autoSaveStatusLabel !== null ? (
            <span className={`notes-autosave-status nowrap${autoSaveToneClass}`} role="status" aria-live="polite">
              {autoSaveStatusLabel}
            </span>
          ) : null}
          <Button
            variant="primary" size="sm" icon="check"
            title={notesDoneShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.done)}
            disabled={completingActive || !!activeSession?.error} pending={completingActive}
            onClick={() => completeEditWithViewport(activeNoteTabKey)}
          >
            <span className="pane-action-label">{t(NOTES_COPY.done)}</span>
          </Button>
        </>
      ) : (
        <Button
          variant="secondary" size="sm" icon="edit"
          title={notesEditShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.edit)}
          disabled={activeNote === undefined || !!activeSession?.error}
          onClick={() => startBodyEditWithViewport(activeNoteTabKey)}
        >
          <span className="pane-action-label">{t(NOTES_COPY.edit)}</span>
        </Button>
      )}
    </>
  )

  const copySectionLink = (vaultId: string, path: string, anchor: string): void => {
    const target = formatNavigationTargetHash(buildClientNoteDeepLinkTarget(path, vaultId, anchor))
    if (target) {
      const url = new URL(target, window.location.href)
      void copyToClipboard(url.href).then((ok) => ctx.notify(t(ok ? NOTES_COPY.copySectionLinkDone : NOTES_COPY.copyContentFailed), ok ? 'success' : 'error'))
    }
  }

  const renderNoteReaderPane = (): ReactNode => {
    const tabKey = activeNoteTabKey
    const session = activeSession
    const tabVaultId = session?.vaultId ?? model.activeVaultId
    return (
      <NoteReaderPane
        locale={model.locale} vaultId={tabVaultId} vaultLabels={model.vaultLabels}
        notePath={readingPath} sessionKey={tabKey} mountId={session?.mountId ?? tabKey}
        activeNote={session?.note} noteLoading={session?.loading ?? false} noteError={session?.error}
        editing={session?.editing ?? false} isActiveTab={model.hostTabActive}
        anchor={model.anchor}
        revision={model.revision}
        anchorRequest={model.anchorRequest}
        draftContent={session?.draftContent ?? ''} draftTitle={session?.draftTitle}
        titleError={session?.titleError} renamingTitle={session?.renamingTitle === true}
        isDirty={isNoteSessionDirty(session)} saving={session?.saving === true} completing={session?.completing === true}
        saveConflict={session?.saveConflict ?? false} saveError={session?.saveError}
        previousDiskContent={session?.previousDiskContent} showExternalChanges={tabKey === externalChangesTab && model.hostTabActive}
        onCloseExternalChanges={() => setExternalChangesTab(null)}
        reloadSeq={session?.reloadSeq ?? 0} initialFocus={session?.initialEditFocus ?? null}
        portalContainer={portalContainer}
        onReaderBodyRef={(el) => { activeReaderContainerRef.current = el }}
        onEditorHandleChange={(handle) => { editorHandleRef.current = handle }}
        consumePendingViewportSnapshot={() => consumePendingViewportSnapshot(tabKey)}
        onSelectFolder={store.selectFolder}
        onAskSelection={(selectedText) => askAiForSelectionWithViewport(tabKey, selectedText)}
        onOpenNoteTarget={store.openNoteTarget}
        readNotePreview={store.readNotePreview}
        previewResources={{ resolveImage: store.getResolveImageForNote, onLinkClick: store.handleMarkdownLinkClick, open: store.openVerifiedNoteLink, verify: store.verifyNoteLink }}
        onCopySection={(anchor) => copySectionLink(tabVaultId, readingPath, anchor)}
        onSearchNotes={store.searchNotesForLink}
        onTitleDraftChange={(nextTitle) => store.setDraftTitle(tabKey, nextTitle)}
        onCommitTitleRename={(opts) => store.commitTitleRename(tabKey, opts)}
        onDraftChange={(value) => store.setDraftContent(tabKey, value)}
        onComposingChange={(composing) => store.setEditorComposing(tabKey, composing)}
        onSaveEdit={() => void store.saveEdit(tabKey)}
        onOverwriteSave={(sha) => void store.overwriteSave(tabKey, sha)}
        onCompleteEdit={() => completeEditWithViewport(tabKey)}
        onRetryRead={() => store.reloadNote(tabKey)}
        onCloseTab={store.requestCloseTab}
        onReloadFromDisk={() => store.requestReloadNote(tabKey)}
        onLinkClick={(href, event) => store.handleMarkdownLinkClick(tabKey, href, event)}
        resolveImage={store.getResolveImageForNote(tabKey)}
        onDownloadAsset={(assetPath, filename) => store.downloadAsset(assetPath, filename, tabVaultId)}
        onUploadAsset={(file) => store.uploadAssetForNote(tabKey, file)}
        onStageRemoveAsset={(assetPath) => store.stageRemoveAssetForNote(tabKey, assetPath)}
        editorLoader={props.editorLoader}
      />
    )
  }

  const streamProps = {
    locale: model.locale, folder: model.folder, totalNoteCount: model.totalNoteCount,
    notes: model.filteredNotes, query: model.query, searchSnippetsByPath: model.searchSnippetsByPath,
    globalSearchMatchCount: model.globalSearchMatchCount, creating: model.creating, portalContainer,
    onQueryChange: store.setQuery, onSelectFolder: store.selectFolder, onSelectAllNotes: store.selectAllNotes,
    onOpenNotePinned: model.openSearchResult, onResetFilters: store.resetFilters,
    onRescueSearchInAllNotes: store.selectAllNotes, onCreateNote: () => void store.createNote(),
    onOpenAssistant: store.openAssistant,
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: requestMoveNote,
    onRequestDeleteNote: (notePath: string, title: string) => store.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
  }

  const listTopbarActions = (
    <>
      <Button variant="secondary" size="sm" icon="notebook-pen" title={t(NOTES_COPY.openAssistantTitle)} aria-label={t(NOTES_COPY.openAssistantTitle)} onClick={store.openAssistant}>
        <span className="pane-action-label">{t(NOTES_COPY.openAssistant)}</span>
      </Button>
      <Button variant="primary" size="sm" icon="plus" title={notesNewNoteShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.newNote)} pending={model.creating} disabled={model.creating} onClick={() => void store.createNote()}>
        <span className="pane-action-label">{t(NOTES_COPY.newNote)}</span>
      </Button>
    </>
  )

  // Split document frames (never the main stage): the tab label and the body H1 already name the
  // note, so the frame's topbar drops its duplicate title and spends the row on navigation instead
  // — library and folders on the left (host title area), outline / edit / more on the right. Under
  // a merged host topbar the title stays and the folder tree moves behind `...` → Folders.
  const docLeading = isSplitHostedDoc && !mergedHostNavigation ? (
    <>
      <Button
        variant="secondary" size="sm" icon="book-open" className="notes-list-tab-btn notes-doc-list-btn"
        title={t(NOTES_COPY.showNotesList)} aria-label={t(NOTES_COPY.showNotesList)}
        onClick={store.selectAllNotes}
      >
        <span className="pane-action-label">{t(NOTES_COPY.showNotesList)}</span>
      </Button>
      {foldersPopover}
    </>
  ) : null
  // Un-hosted (standalone) renders keep the leading controls inside the screen's own action row.
  const docHeaderLeading = screenHosted ? docLeading : undefined
  const docTopbarActions = isReading ? (
    <>
      {!screenHosted ? docLeading : null}
      {isSplitHostedDoc && mergedHostNavigation ? foldersPopoverFor(noteActionsButtonRef as RefObject<HTMLElement>) : null}
      {renderActiveNoteControls()}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton ref={noteActionsButtonRef} variant="ghost" size="sm" icon="more-horizontal" label={t(NOTES_COPY.noteActions)} />
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent
            align="end"
            sideOffset={4}
            onCloseAutoFocus={(event) => {
              if (skipDocMenuCloseAutoFocusRef.current) {
                skipDocMenuCloseAutoFocusRef.current = false
                event.preventDefault()
              }
            }}
          >
            {noteMenuItems}
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </>
  ) : null

  const stageBody = isReading ? (
    <div className="notes-stage-body flex-col flex-1">{renderNoteReaderPane()}</div>
  ) : model.initialLoading ? (
    <div className="notes-stage-state"><LoadingState label={t(NOTES_COPY.loadingIndex)} /></div>
  ) : model.activeVaultOffline && model.index === undefined ? (
    <div className="notes-stage-state">
      <EmptyState
        icon="server"
        title={t(NOTES_COPY.remoteNodeOfflineTitle)}
        hint={notesRemoteNodeOfflineHint(model.activeVaultNodeId, model.locale)}
        action={<Button variant="secondary" size="sm" icon="refresh-cw" onClick={store.refresh}>{t(NOTES_COPY.retry)}</Button>}
      />
    </div>
  ) : model.indexError !== undefined && model.index === undefined ? (
    <div className="notes-stage-state">
      <Callout tone="err">
        <Stack gap="xs" align="start">
          <div className="break-word">{model.indexError}</div>
          <Button variant="secondary" size="xs" icon="rotate-cw" onClick={store.refresh}>{t(NOTES_COPY.retry)}</Button>
        </Stack>
      </Callout>
    </div>
  ) : (
    <div className="notes-stage-body flex-col flex-1">
      <NoteStreamView {...streamProps} active={model.hostTabActive} foldersTrigger={foldersPopover ?? undefined} />
    </div>
  )

  const { pendingDeleteAssets, historyDrawer } = model

  return (
    <Screen
      layout="full-bleed"
      className="notes-screen flex-col flex-1"
      title={t(NOTES_COPY.screenTitle)}
      sidebar={<NotesSidebar {...sidebarProps} />}
      sidebarTitle={t(NOTES_COPY.screenTitle)}
      tabTitle={isReading ? readerTitle : undefined}
      headerLeading={docHeaderLeading}
      tabIcon={isReading ? 'file-text' : 'book-open'}
      tabTooltip={isReading ? readingPath : undefined}
      tabDirty={model.activeIsDirty}
      onBeforeTabClose={isReading ? store.handleBeforeHostTabClose : undefined}
      actions={isReading ? docTopbarActions : listTopbarActions}
    >
      <div ref={assignWorkspaceRef} className="notes-workspace flex-col flex-1">
        {model.watchError ? <Callout tone="warn">{model.watchError}</Callout> : null}
        {activeNote && activeSession?.error ? (
          <Callout tone="warn">
            <Stack gap="xs" align="start">
              <span className="break-word">{t(NOTES_COPY.diskUnavailable)} {activeSession.error}</span>
              <Stack direction="horizontal" gap="xs" wrap>
                <Button size="xs" icon="copy" onClick={() => void store.copyNoteContent(activeNoteTabKey)}>{t(NOTES_COPY.copyContent)}</Button>
                <Button size="xs" icon="plus" pending={model.creating} onClick={store.saveCopy}>{t(NOTES_COPY.saveCopy)}</Button>
                <Button size="xs" icon="refresh-cw" onClick={() => store.requestReloadNote(activeNoteTabKey)}>{t(NOTES_COPY.reloadNote)}</Button>
              </Stack>
            </Stack>
          </Callout>
        ) : null}
        {!isReading && model.indexError !== undefined && model.index !== undefined ? (
          <div className="notes-inline-banner shrink-0">
            <Callout tone="warn"><span className="break-word">{model.indexError}</span></Callout>
          </div>
        ) : null}

        {stageBody}

        <ConfirmDialog
          open={model.pendingDelete !== null}
          onOpenChange={(open) => !open && store.requestDelete(null)}
          title={t(NOTES_COPY.confirmDeleteTitle)}
          description={model.pendingDelete !== null ? notesConfirmDeleteBody(model.pendingDelete.title, model.pendingDelete.path, model.locale) : ''}
          confirmText={t(NOTES_COPY.delete)} cancelText={t(NOTES_COPY.cancel)} danger
          pending={model.deleting || pendingDeleteAssets.status === 'loading'}
          inline={props.inlineDialog} onConfirm={store.confirmDelete} onCancel={() => store.requestDelete(null)}
        >
          {pendingDeleteAssets.status === 'loading' ? (
            <div className="notes-delete-assets-box flex-col gap-2">
              <span className="notes-delete-assets-loading">{t(NOTES_COPY.checkingAttachments)}</span>
            </div>
          ) : pendingDeleteAssets.status === 'error' ? (
            <div className="notes-delete-assets-box flex-col gap-2">
              <span className="notes-delete-assets-note">{t(NOTES_COPY.checkingAttachmentsFailed)}</span>
            </div>
          ) : pendingDeleteAssets.status === 'ready' &&
            (pendingDeleteAssets.orphanAssets.length > 0 || pendingDeleteAssets.sharedAssets.length > 0) ? (
            <div className="notes-delete-assets-box flex-col gap-2">
              {!pendingDeleteAssets.scanComplete ? (
                <span className="notes-delete-assets-note">{t(NOTES_COPY.deleteOrphanScanIncomplete)}</span>
              ) : pendingDeleteAssets.orphanAssets.length > 0 ? (
                <>
                  <Checkbox
                    checked={model.deleteOrphanAssetsChecked} onChange={store.setDeleteOrphanAssetsChecked}
                    disabled={model.deleting}
                    label={notesDeleteOrphanCheckboxLabel(pendingDeleteAssets.orphanAssets.length, model.locale)}
                  />
                  <div className="notes-delete-assets-list flex-col gap-1">
                    {pendingDeleteAssets.orphanAssets.slice(0, 5).map((item) => (
                      <span key={item.path} className="notes-delete-assets-item mono truncate" title={item.path}>{item.name}</span>
                    ))}
                    {pendingDeleteAssets.orphanAssets.length > 5 ? (
                      <span className="notes-delete-assets-item">{`+${pendingDeleteAssets.orphanAssets.length - 5}`}</span>
                    ) : null}
                  </div>
                </>
              ) : null}
              {pendingDeleteAssets.sharedAssets.length > 0 ? (
                <span className="notes-delete-assets-note">
                  {notesDeleteSharedAssetsNotice(pendingDeleteAssets.sharedAssets.length, model.locale)}
                </span>
              ) : null}
            </div>
          ) : null}
        </ConfirmDialog>

        <ConfirmDialog
          open={model.pendingClose}
          onOpenChange={(open) => !open && store.cancelPendingClose()}
          title={t(NOTES_COPY.discardChangesTitle)}
          description={t(NOTES_COPY.discardCloseBody)}
          confirmText={t(NOTES_COPY.discardChangesConfirm)} cancelText={t(NOTES_COPY.keepEditing)} danger
          inline={props.inlineDialog} onConfirm={store.confirmPendingClose} onCancel={store.cancelPendingClose}
        />

        <ConfirmDialog
          open={model.pendingReload}
          onOpenChange={(open) => !open && store.cancelPendingReload()}
          title={t(NOTES_COPY.discardChangesTitle)} description={t(NOTES_COPY.discardReloadBody)}
          confirmText={t(NOTES_COPY.reloadFromDisk)} cancelText={t(NOTES_COPY.keepEditing)} danger
          inline={props.inlineDialog} onConfirm={store.confirmPendingReload} onCancel={store.cancelPendingReload}
        />

        <FolderNameDialog
          mode={folderDialogMode} locale={model.locale} inline={props.inlineDialog}
          onClose={() => setFolderDialogMode(null)} onCreateFolder={store.createFolder} onRenameFolder={store.renameFolder}
        />
        <RenameNoteDialog
          target={renameNoteTarget} locale={model.locale} inline={props.inlineDialog}
          onClose={() => setRenameNoteTarget(null)}
          onRenameNote={(notePath, title) => store.moveOrRenameNoteByPath(notePath, { title })}
        />
        <MoveNoteDialog
          target={activeMoveNote} folders={model.allFolders} locale={model.locale} inline={props.inlineDialog}
          onClose={() => setMoveNoteTarget((target) => target === activeMoveNote ? null : target)}
          onCreateFolder={(path) => store.createFolder(path, { announce: false, vaultId: activeMoveNote?.vaultId })}
          onMoveNote={(notePath, destFolder) => store.moveOrRenameNoteByPath(notePath, { newFolder: destFolder, vaultId: activeMoveNote?.vaultId })}
          onDetachedFailure={(message, folder) => ctx.notify(message, 'error', folder ? { body: notesFolderKeptAfterMoveFailed(folder, model.locale) } : undefined)}
        />
        <DeleteFolderDialog
          target={pendingDeleteFolder} locale={model.locale} inline={props.inlineDialog} pending={deletingFolder}
          onClose={() => setPendingDeleteFolder(null)}
          onConfirm={(folderPath, opts) => void handleConfirmDeleteFolder(folderPath, opts)}
        />
        <VaultManagerDialog
          mode={vaultDrawerMode} locale={model.locale} vaults={model.vaults} activeVaultId={model.activeVaultId}
          inline={props.inlineDialog} onClose={() => setVaultDialogMode(null)} onSwitchMode={setVaultDialogMode}
          onSelectVault={store.selectVault} onAddVault={store.addVault} onRenameVault={store.renameVault}
          onRemoveVault={store.removeVault}
        />
        <NoteHistoryDrawer
          open={historyDrawer.open} onClose={store.closeHistory} onCloseAutoFocus={returnHistoryFocus} locale={model.locale}
          noteTitle={historyDrawer.noteTitle} notePath={historyDrawer.notePath}
          gitAvailable={historyDrawer.gitAvailable} canInitGit={historyDrawer.canInitGit}
          initializingGit={historyDrawer.initializingGit} entries={historyDrawer.entries}
          selectedRev={historyDrawer.selectedRev} selectedContent={historyDrawer.selectedContent}
          currentContent={historyDrawer.currentContent} loadingHistory={historyDrawer.loadingHistory}
          loadingRevision={historyDrawer.loadingRevision} restoring={historyDrawer.restoring}
          error={historyDrawer.error} notice={historyDrawer.notice} inline={props.inlineDialog}
          onSelectRev={store.selectHistoryRev} onInitGit={store.initHistoryGit} onRestore={store.restoreHistoryRev}
        />
      </div>
    </Screen>
  )
}
