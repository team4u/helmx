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
  KeepAliveBoundary, LoadingState, Popover, PopoverContent, PopoverPortal, PopoverTrigger, Screen,
  PopoverAnchor, Stack, TabStrip, formatShortcutDisplay, useScreenSidebarHosted, useScreenTabHost,
  type MarkdownEditorHandle, type TabStripItem, type TabStripLabels,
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
import { VaultManagerDrawer, type VaultDrawerMode } from './VaultManagerDrawer.tsx'
import { isNoteSessionDirty } from './note-session.ts'
import { useNotesLibraryModel, type NotesLibraryScreenProps } from './useNotesLibraryModel.ts'
import {
  buildClientNoteDeepLinkTarget, getNoteBasenameTitle, parseFolderNotEmptyError, parseNoteTabKey,
} from './models.ts'
import { extractMarkdownHeadings } from './toc.ts'
import { isNotesShortcutScopeActive, readActiveProseSelection } from './shortcuts.ts'
import { captureNoteViewportSnapshot, type NoteViewportSnapshot } from './viewport-anchor.ts'
import {
  NOTES_COPY, notesActionFailed, notesConfirmDeleteBody, notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice, notesDiscardCloseTabsBody, notesDoneShortcutTitle,
  notesEditShortcutTitle, notesNewNoteShortcutTitle, notesOpenTabsCountLabel, notesRemoteNodeOfflineHint,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { hosted: sidebarHosted } = useScreenSidebarHosted()
  // Compact right-stage overlays merge host navigation (back + `[N]`) into this topbar and keep
  // the document title there (the host states this explicitly); wider split hosts hand the title
  // area over to the screen instead.
  const { hosted: screenHosted, mergedNavigation: mergedHostNavigation } = useScreenTabHost()
  const [externalChangesTab, setExternalChangesTab] = useState<string | null>(null)
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false)
  const [vaultDrawerMode, setVaultDrawerMode] = useState<VaultDrawerMode>(null)
  const [folderDialogMode, setFolderDialogMode] = useState<FolderDialogMode | null>(null)
  const [renameNoteTarget, setRenameNoteTarget] = useState<{ path: string; title: string } | null>(null)
  const [moveNoteTarget, setMoveNoteTarget] = useState<{ path: string; title: string } | null>(null)
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<PendingDeleteFolder | null>(null)
  const [deletingFolder, setDeletingFolder] = useState(false)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const assignWorkspaceRef = useCallback((el: HTMLDivElement | null): void => {
    workspaceRef.current = el
    setPortalContainer(el)
  }, [])

  const tabStripLabels = useMemo<TabStripLabels>(
    () => ({
      close: t(NOTES_COPY.tabClose),
      closeOthers: t(NOTES_COPY.tabCloseOthers),
      closeToRight: t(NOTES_COPY.tabCloseToRight),
      closeAll: t(NOTES_COPY.tabCloseAll),
      pin: t(NOTES_COPY.tabKeepOpen),
      allTabs: t(NOTES_COPY.tabAllTabs),
      openTabsCount: (count) => notesOpenTabsCountLabel(count, model.locale),
      tabActions: t(NOTES_COPY.tabActions),
    }),
    [t, model.locale],
  )

  const handleRequestDeleteFolder = useCallback(
    async (folderPath: string, noteCount: number): Promise<void> => {
      if (noteCount > 0) {
        setPendingDeleteFolder({ path: folderPath, noteCount, otherFileCount: 0 })
        return
      }
      setDeletingFolder(true)
      try {
        await model.deleteFolder(folderPath, { recursive: false })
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
    [ctx, model.deleteFolder, model.locale],
  )

  const handleConfirmDeleteFolder = useCallback(
    async (folderPath: string, options: { recursive: boolean; deleteOrphanAssets: boolean }): Promise<void> => {
      setDeletingFolder(true)
      try {
        await model.deleteFolder(folderPath, options)
        setPendingDeleteFolder(null)
      } catch (err) {
        ctx.notify(notesActionFailed(err, model.locale), 'error')
      } finally {
        setDeletingFolder(false)
      }
    },
    [ctx, model.deleteFolder, model.locale],
  )

  const isMultiDocNoteTab = model.multiDocHosted && model.selectedPath !== ''
  const isMultiDocListTab = model.multiDocHosted && model.selectedPath === ''
  const showTabStrip = !model.multiDocHosted && !model.isSplit && model.tabItems.length > 0
  const activeNoteTabKey = model.activeTabKey
  const activeSession = model.activeSession
  const activeNote = activeSession?.note
  const completingActive = activeSession?.completing === true
  const docEditing = activeSession?.editing === true

  // Header chrome follows "a note is open" rather than workspace-tab hosting: the split pane is
  // hosted too (title slot + actions portal) but is never `multiDocHosted`, so keying on
  // `isMultiDocNoteTab` there leaves list toolbar over a reader.
  const isReading = activeNoteTabKey !== ''
  const isSplitHostedDoc = model.isSplit && isReading
  const isHostDocTab = isReading && (model.multiDocHosted || model.isSplit)
  const readingPath = activeSession?.path ?? (isReading ? parseNoteTabKey(activeNoteTabKey).relPath : model.selectedPath)
  const activeSummaryTitle = useMemo(
    () => (isReading ? model.index?.notes.find((n) => n.path === readingPath)?.title : undefined),
    [isReading, model.index, readingPath],
  )
  const readerTitle = isReading
    ? activeNote?.title || activeSummaryTitle || getNoteBasenameTitle(readingPath)
    : undefined

  const activeNoteTabKeyRef = useRef(activeNoteTabKey)
  activeNoteTabKeyRef.current = activeNoteTabKey
  const readerBodyElementsRef = useRef<Map<string, HTMLElement | null>>(new Map())
  const editorHandlesByTabRef = useRef<Map<string, MarkdownEditorHandle>>(new Map())
  const skipDocMenuCloseAutoFocusRef = useRef(false)
  const pendingViewportSnapshotsRef = useRef<Map<string, NoteViewportSnapshot>>(new Map())
  const activeReaderContainerRef = useRef<HTMLElement | null>(null)
  activeReaderContainerRef.current =
    activeNoteTabKey !== '' ? (readerBodyElementsRef.current.get(activeNoteTabKey) ?? null) : null

  const setEditorHandleForTab = useCallback((tabKey: string, handle: MarkdownEditorHandle | null): void => {
    if (handle === null) editorHandlesByTabRef.current.delete(tabKey)
    else editorHandlesByTabRef.current.set(tabKey, handle)
  }, [])

  const openFindForTab = useCallback((tabKey: string): void => {
    skipDocMenuCloseAutoFocusRef.current = true
    const run = (): void => { editorHandlesByTabRef.current.get(tabKey)?.openFind({ replace: true }) }
    run()
    // Ensure focus lands inside the find input even after TabStrip's dropdown closes.
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  }, [])

  const setReaderBodyElement = useCallback((tabKey: string, el: HTMLDivElement | null): void => {
    if (el === null) {
      readerBodyElementsRef.current.delete(tabKey)
      pendingViewportSnapshotsRef.current.delete(tabKey)
    } else {
      readerBodyElementsRef.current.set(tabKey, el)
    }
    if (tabKey === activeNoteTabKeyRef.current) activeReaderContainerRef.current = el
  }, [])

  const startBodyEditWithViewport = useCallback(
    (tabKey: string): void => {
      if (tabKey === '') return
      const snap = captureNoteViewportSnapshot(readerBodyElementsRef.current.get(tabKey) ?? null, 'read')
      if (snap !== null) pendingViewportSnapshotsRef.current.set(tabKey, snap)
      else pendingViewportSnapshotsRef.current.delete(tabKey)
      model.startEdit(tabKey, 'body')
    },
    [model.startEdit],
  )

  const captureExitViewportForTab = useCallback(
    (sourceTabKey: string, finalTabKey: string): NoteViewportSnapshot | null => {
      const scroller = readerBodyElementsRef.current.get(finalTabKey) ?? readerBodyElementsRef.current.get(sourceTabKey) ?? null
      const snap = captureNoteViewportSnapshot(scroller, 'edit')
      if (snap !== null) pendingViewportSnapshotsRef.current.set(finalTabKey, snap)
      else pendingViewportSnapshotsRef.current.delete(finalTabKey)
      return snap
    },
    [],
  )

  const completeEditWithViewport = useCallback(
    (tabKey: string): void => {
      if (tabKey === '') return
      void model.completeEdit(tabKey, {
        onBeforeExitEdit: (finalTabKey) => captureExitViewportForTab(tabKey, finalTabKey),
      })
    },
    [captureExitViewportForTab, model.completeEdit],
  )

  const askAiForSelectionWithViewport = useCallback(
    (tabKey: string, selectedText: string): void => {
      if (tabKey === '') return
      void model.askAiForSelection(tabKey, selectedText, {
        onBeforeExitEdit: (finalTabKey) => captureExitViewportForTab(tabKey, finalTabKey),
      })
    },
    [captureExitViewportForTab, model.askAiForSelection],
  )

  const consumePendingViewportSnapshot = useCallback(
    (tabKey: string): NoteViewportSnapshot | null => {
      const snap = pendingViewportSnapshotsRef.current.get(tabKey) ?? null
      if (snap !== null) {
        pendingViewportSnapshotsRef.current.delete(tabKey)
        return snap
      }
      return model.consumeInitialReadViewportSnapshot(tabKey)
    },
    [model.consumeInitialReadViewportSnapshot],
  )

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
    () => { if (!docEditing && isNotesShortcutScopeActive(workspaceRef.current)) void model.createNote() },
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
        void model.askAiForSelection(activeNoteTabKey, selectedProse)
      } else {
        model.askAiForNote(activeNoteTabKey)
      }
    },
    { containerRef: workspaceRef, enabled: !docEditing && hasActiveNote },
  )
  usePluginCommand(
    'note-history',
    () => { if (!docEditing && hasActiveNote && isNotesShortcutScopeActive(workspaceRef.current)) model.historyDrawer.openForTab(activeNoteTabKey) },
    { containerRef: workspaceRef, enabled: !docEditing && hasActiveNote },
  )

  const sidebarProps = {
    locale: model.locale, vaults: model.vaults, activeVaultId: model.activeVaultId,
    tree: model.filteredTree, totalNoteCount: model.totalNoteCount, folder: model.folder,
    selectedPath: model.selectedPath, query: model.query, expandedDirs: model.expandedDirs,
    portalContainer,
    onSelectVault: model.selectVault,
    onOpenLinkFolder: () => setVaultDrawerMode('link'),
    onOpenManageVaults: () => setVaultDrawerMode('manage'),
    onQueryChange: model.setQuery, onSelectAllNotes: model.selectAllNotes,
    onToggleDir: model.toggleDir, onSelectFolder: model.selectFolder,
    onSelectNote: model.selectNote, onOpenNotePinned: model.openNotePinned,
    onOpenNoteSplit: (notePath: string) => ctx.openSplitScreen(buildClientNoteDeepLinkTarget(notePath, model.activeVaultId)),
    onResetFilters: model.resetFilters,
    onCreateNoteInFolder: (dirPath: string) => void model.createNote(dirPath),
    onRequestCreateFolder: (parentFolder: string) => setFolderDialogMode({ kind: 'create', parentFolder }),
    onRequestRenameFolder: (dirPath: string) => setFolderDialogMode({ kind: 'rename', folderPath: dirPath }),
    onRequestDeleteFolder: (dirPath: string, noteCount: number) => void handleRequestDeleteFolder(dirPath, noteCount),
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: (notePath: string, title: string) => setMoveNoteTarget({ path: notePath, title }),
    onRequestDeleteNote: (notePath: string, title: string) => model.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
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

  const renderNoteMenuItems = useCallback(
    (opts: {
      tabKey: string
      notePath: string
      noteTitle: string
      vaultId: string
      isEditing: boolean
      hasNote: boolean
      docExtras?: boolean
      /** Compact merged host topbar: the folder tree lives here (anchored to `...`) instead of the title area. */
      mergedNav?: { openFolders: () => void }
      closeMenu?: () => void
    }): ReactNode => {
      const { tabKey, notePath, noteTitle, vaultId, isEditing, hasNote, docExtras = false, mergedNav, closeMenu } = opts
      const run = (fn: () => void) => () => { closeMenu?.(); fn() }
      return (
        <>
          {mergedNav ? (
            <>
              <DropdownMenuItem icon="folder" onSelect={run(mergedNav.openFolders)}>{t(NOTES_COPY.sectionFolders)}</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          {isEditing ? (
            <DropdownMenuItem
              icon="search"
              shortcut={<Kbd size="sm" desktopOnly>{formatShortcutDisplay('Mod+F')}</Kbd>}
              disabled={!hasNote}
              onSelect={run(() => openFindForTab(tabKey))}
            >
              {t(NOTES_COPY.findAndReplace)}
            </DropdownMenuItem>
          ) : null}
          {!docExtras || !isEditing ? (
            <DropdownMenuItem
              icon="sparkles"
              shortcut={<Kbd size="sm" desktopOnly>A</Kbd>}
              disabled={docExtras ? !hasNote : isEditing}
              onSelect={run(() => model.askAiForNote(tabKey))}
            >
              {t(NOTES_COPY.askAi)}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            icon="history"
            shortcut={!isEditing ? <Kbd size="sm" desktopOnly>H</Kbd> : undefined}
            disabled={!hasNote}
            onSelect={run(() => model.historyDrawer.openForTab(tabKey))}
          >
            {t(NOTES_COPY.versionHistory)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="copy" disabled={!hasNote} onSelect={run(() => void model.copyNoteContent(tabKey))}>
            {t(NOTES_COPY.copyContent)}
          </DropdownMenuItem>
          <DropdownMenuItem icon="link" onSelect={run(() => void model.copyNotePath(notePath))}>
            {t(NOTES_COPY.copyPath)}
          </DropdownMenuItem>
          <DropdownMenuItem icon="folder" disabled={!hasNote} onSelect={run(() => setMoveNoteTarget({ path: notePath, title: noteTitle }))}>
            {t(NOTES_COPY.moveNote)}
          </DropdownMenuItem>
          {model.sessionsByPath[tabKey]?.previousDiskContent !== undefined && !isEditing ? (
            <DropdownMenuItem icon="git-compare" onSelect={run(() => setExternalChangesTab(tabKey))}>{t(NOTES_COPY.externalChanges)}</DropdownMenuItem>
          ) : null}
          <DropdownMenuItem icon="refresh-cw" onSelect={run(() => model.requestReloadNote(tabKey))}>
            {t(NOTES_COPY.reloadNote)}
          </DropdownMenuItem>
          {docExtras && !isEditing ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon="plus" shortcut={<Kbd size="sm" desktopOnly>N</Kbd>} disabled={model.creating} onSelect={run(() => void model.createNote())}>
                {t(NOTES_COPY.newNote)}
              </DropdownMenuItem>
              <DropdownMenuItem icon="notebook-pen" onSelect={run(model.openAssistant)}>
                {t(NOTES_COPY.openAssistantTitle)}
              </DropdownMenuItem>
              <DropdownMenuItem icon="book-open" onSelect={run(model.selectAllNotes)}>
                {t(NOTES_COPY.allNotes)}
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="trash-2"
            danger
            disabled={(docExtras && !hasNote) || model.deleting}
            onSelect={run(() => model.requestDelete({ path: notePath, title: noteTitle, vaultId }))}
          >
            {t(NOTES_COPY.delete)}
          </DropdownMenuItem>
        </>
      )
    },
    [model.creating, model.deleting, model.askAiForNote, model.historyDrawer, model.copyNoteContent, model.copyNotePath, model.requestReloadNote, model.createNote, model.openAssistant, model.selectAllNotes, model.requestDelete, model.sessionsByPath, openFindForTab, t],
  )

  const renderTabMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      if (item.key === '' || item.key !== model.activeTabKey) return null
      const session = model.sessionsByPath[item.key]
      const note = session?.note
      if (note === undefined) return null
      return renderNoteMenuItems({
        tabKey: item.key,
        notePath: note.path,
        noteTitle: note.title,
        vaultId: session?.vaultId ?? parseNoteTabKey(item.key).vaultId,
        isEditing: session?.editing === true,
        hasNote: true,
        closeMenu,
      })
    },
    [model.activeTabKey, model.sessionsByPath, renderNoteMenuItems],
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
            model.openNoteTarget(vaultId, relPath, heading.id)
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
            disabled={completingActive} pending={completingActive}
            onClick={() => completeEditWithViewport(activeNoteTabKey)}
          >
            <span className="pane-action-label">{t(NOTES_COPY.done)}</span>
          </Button>
        </>
      ) : (
        <Button
          variant="secondary" size="sm" icon="edit"
          title={notesEditShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.edit)}
          disabled={activeNote === undefined}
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
      void copyToClipboard(url.href).then((ok) => ctx.notify(t(ok ? NOTES_COPY.copySectionLinkDone : NOTES_COPY.copyContentFailed), ok ? 'info' : 'error'))
    }
  }

  const renderNoteReaderPane = (tabKey: string, isActiveTab: boolean): ReactNode => {
    const session = model.sessionsByPath[tabKey]
    const parsedTab = parseNoteTabKey(tabKey)
    const tabVaultId = session?.vaultId ?? parsedTab.vaultId
    return (
      <NoteReaderPane
        locale={model.locale} vaultId={tabVaultId} vaultLabels={model.vaultLabels}
        notePath={session?.path ?? parsedTab.relPath} sessionKey={tabKey} mountId={session?.mountId ?? tabKey}
        activeNote={session?.note} noteLoading={session?.loading ?? false} noteError={session?.error}
        editing={session?.editing ?? false} isActiveTab={isActiveTab}
        anchor={tabKey === activeNoteTabKey ? model.anchor : undefined}
        revision={tabKey === activeNoteTabKey ? model.revision : undefined}
        anchorRequest={tabKey === activeNoteTabKey ? model.anchorRequest : undefined}
        draftContent={session?.draftContent ?? ''} draftTitle={session?.draftTitle}
        titleError={session?.titleError} renamingTitle={session?.renamingTitle === true}
        isDirty={isNoteSessionDirty(session)} saving={session?.saving === true} completing={session?.completing === true}
        saveConflict={session?.saveConflict ?? false} saveError={session?.saveError}
        previousDiskContent={session?.previousDiskContent} showExternalChanges={tabKey === externalChangesTab && isActiveTab}
        onCloseExternalChanges={() => setExternalChangesTab(null)}
        reloadSeq={session?.reloadSeq ?? 0} initialFocus={session?.initialEditFocus ?? null}
        portalContainer={portalContainer}
        onReaderBodyRef={(el) => setReaderBodyElement(tabKey, el)}
        onEditorHandleChange={(handle) => setEditorHandleForTab(tabKey, handle)}
        consumePendingViewportSnapshot={() => consumePendingViewportSnapshot(tabKey)}
        onSelectFolder={model.selectFolder}
        onAskSelection={(selectedText) => askAiForSelectionWithViewport(tabKey, selectedText)}
        onOpenNoteTarget={model.openNoteTarget}
        readNotePreview={model.readNotePreview}
        previewResources={{ resolveImage: model.getResolveImageForNote, onLinkClick: model.handleMarkdownLinkClick, open: model.openVerifiedNoteLink, verify: model.verifyNoteLink }}
        onCopySection={(anchor) => copySectionLink(tabVaultId, parsedTab.relPath, anchor)}
        onSearchNotes={model.searchNotesForLink}
        onTitleDraftChange={(nextTitle) => model.setDraftTitle(tabKey, nextTitle)}
        onCommitTitleRename={(opts) => model.commitTitleRename(tabKey, opts)}
        onDraftChange={(value) => model.setDraftContent(tabKey, value)}
        onComposingChange={(composing) => model.setEditorComposing(tabKey, composing)}
        onSaveEdit={() => void model.saveEdit(tabKey)}
        onOverwriteSave={(sha) => void model.overwriteSave(tabKey, sha)}
        onCompleteEdit={() => completeEditWithViewport(tabKey)}
        onRetryRead={() => model.reloadNote(tabKey)}
        onCloseTab={() => model.requestCloseTab(tabKey)}
        onReloadFromDisk={() => model.requestReloadNote(tabKey)}
        onLinkClick={(href, event) => model.handleMarkdownLinkClick(tabKey, href, event)}
        resolveImage={model.getResolveImageForNote(tabKey)}
        onDownloadAsset={(assetPath, filename) => model.downloadAsset(assetPath, filename, tabVaultId)}
        onUploadAsset={(file) => model.uploadAssetForNote(tabKey, file)}
        onStageRemoveAsset={(assetPath) => model.stageRemoveAssetForNote(tabKey, assetPath)}
        editorLoader={props.editorLoader}
      />
    )
  }

  const streamProps = {
    locale: model.locale, folder: model.folder, totalNoteCount: model.totalNoteCount,
    notes: model.filteredNotes, query: model.query, searchSnippetsByPath: model.searchSnippetsByPath,
    globalSearchMatchCount: model.globalSearchMatchCount, creating: model.creating, portalContainer,
    onQueryChange: model.setQuery, onSelectFolder: model.selectFolder, onSelectAllNotes: model.selectAllNotes,
    onOpenNotePinned: model.openSearchResult, onResetFilters: model.resetFilters,
    onRescueSearchInAllNotes: model.rescueSearchInAllNotes, onCreateNote: () => void model.createNote(),
    onOpenAssistant: model.openAssistant,
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: (notePath: string, title: string) => setMoveNoteTarget({ path: notePath, title }),
    onRequestDeleteNote: (notePath: string, title: string) => model.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
  }

  const listTopbarActions = (
    <>
      <IconButton variant="ghost" size="sm" icon="refresh-cw" label={t(NOTES_COPY.refresh)} pending={model.refreshing} onClick={model.refresh} />
      <Button variant="secondary" size="sm" icon="notebook-pen" title={t(NOTES_COPY.openAssistantTitle)} aria-label={t(NOTES_COPY.openAssistantTitle)} onClick={model.openAssistant}>
        <span className="pane-action-label">{t(NOTES_COPY.openAssistant)}</span>
      </Button>
      <Button variant="primary" size="sm" icon="plus" title={notesNewNoteShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.newNote)} pending={model.creating} disabled={model.creating} onClick={() => void model.createNote()}>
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
        onClick={model.showListView}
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
            {renderNoteMenuItems({
              tabKey: activeNoteTabKey,
              notePath: activeNote?.path ?? readingPath,
              noteTitle: activeNote?.title ?? readerTitle ?? readingPath,
              vaultId: activeSession?.vaultId ?? model.activeVaultId,
              isEditing: docEditing,
              hasNote: activeNote !== undefined,
              docExtras: true,
              ...(isSplitHostedDoc && mergedHostNavigation ? { mergedNav: { openFolders: () => setFoldersPopoverOpen(true) } } : {}),
            })}
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </>
  ) : null

  const stageBody = isMultiDocNoteTab ? (
    <div className="notes-stage-body flex-col flex-1">{renderNoteReaderPane(activeNoteTabKey, model.hostTabActive)}</div>
  ) : model.initialLoading ? (
    <div className="notes-stage-state"><LoadingState label={t(NOTES_COPY.loadingIndex)} /></div>
  ) : model.activeVaultOffline && model.index === undefined ? (
    <div className="notes-stage-state">
      <EmptyState
        icon="server"
        title={t(NOTES_COPY.remoteNodeOfflineTitle)}
        hint={notesRemoteNodeOfflineHint(model.activeVaultNodeId, model.locale)}
        action={<Button variant="secondary" size="sm" icon="refresh-cw" onClick={model.refresh}>{t(NOTES_COPY.retry)}</Button>}
      />
    </div>
  ) : model.indexError !== undefined && model.index === undefined ? (
    <div className="notes-stage-state">
      <Callout tone="err">
        <Stack gap="xs" align="start">
          <div className="break-word">{model.indexError}</div>
          <Button variant="secondary" size="xs" icon="rotate-cw" onClick={model.refresh}>{t(NOTES_COPY.retry)}</Button>
        </Stack>
      </Callout>
    </div>
  ) : isMultiDocListTab ? (
    <div className="notes-stage-body flex-col flex-1">
      <NoteStreamView {...streamProps} active={model.hostTabActive} foldersTrigger={foldersPopover ?? undefined} />
    </div>
  ) : (
    <div className="notes-stage-body flex-col flex-1">
      <KeepAliveBoundary active={activeNoteTabKey === ''}>
        <NoteStreamView {...streamProps} active={activeNoteTabKey === ''} foldersTrigger={!showTabStrip && !isReading ? foldersPopover : undefined} />
      </KeepAliveBoundary>
      {model.keptAliveNotePaths.map((tabKey) => (
        <KeepAliveBoundary key={model.sessionsByPath[tabKey]?.mountId ?? tabKey} active={tabKey === activeNoteTabKey}>
          {renderNoteReaderPane(tabKey, model.hostTabActive && tabKey === activeNoteTabKey)}
        </KeepAliveBoundary>
      ))}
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
      tabIcon={isReading ? 'file-text' : isMultiDocListTab ? 'book-open' : undefined}
      tabTooltip={isReading ? readingPath : undefined}
      tabDirty={isHostDocTab ? model.activeIsDirty : model.hasAnyDirtyTab}
      onBeforeTabClose={isHostDocTab ? model.handleBeforeHostTabClose : undefined}
      actions={isReading ? docTopbarActions : listTopbarActions}
    >
      <div ref={assignWorkspaceRef} className="notes-workspace flex-col flex-1">
        {showTabStrip ? (
          <TabStrip
            variant="panel" className="notes-tabstrip" ariaLabel={t(NOTES_COPY.tabStripLabel)}
            items={model.tabItems} activeKey={model.activeTabKey}
            onActivate={model.activateTabByKey} onReorder={model.reorderTabByKey} onPin={model.pinTabByKey}
            onClose={model.requestCloseTab} onCloseOthers={model.requestCloseOtherTabs}
            onCloseToRight={model.requestCloseTabsToRight} onCloseAll={model.requestCloseAllTabs}
            renderMenuItems={renderTabMenuItems} labels={tabStripLabels}
            leading={
              <div className="notes-tabstrip-leading shrink-0">
                <IconButton
                  variant="ghost" size="sm" icon="book-open" className="notes-list-tab-btn shrink-0"
                  active={activeNoteTabKey === ''} aria-pressed={activeNoteTabKey === ''}
                  label={model.folder ? `${t(NOTES_COPY.showNotesList)} · ${model.folder}` : t(NOTES_COPY.showNotesList)}
                  onClick={model.showListView}
                />
                {foldersPopover}
              </div>
            }
          />
        ) : null}

        {!isMultiDocNoteTab && model.indexError !== undefined && model.index !== undefined ? (
          <div className="notes-inline-banner shrink-0">
            <Callout tone="warn"><span className="break-word">{model.indexError}</span></Callout>
          </div>
        ) : null}

        {stageBody}

        <ConfirmDialog
          open={model.pendingDelete !== null}
          onOpenChange={(open) => !open && model.requestDelete(null)}
          title={t(NOTES_COPY.confirmDeleteTitle)}
          description={model.pendingDelete !== null ? notesConfirmDeleteBody(model.pendingDelete.title, model.pendingDelete.path, model.locale) : ''}
          confirmText={t(NOTES_COPY.delete)} cancelText={t(NOTES_COPY.cancel)} danger
          pending={model.deleting || pendingDeleteAssets.status === 'loading'}
          inline={props.inlineDrawer} onConfirm={model.confirmDelete} onCancel={() => model.requestDelete(null)}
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
                    checked={model.deleteOrphanAssetsChecked} onChange={model.setDeleteOrphanAssetsChecked}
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
          open={model.pendingClose !== null}
          onOpenChange={(open) => !open && model.cancelPendingClose()}
          title={t(NOTES_COPY.discardChangesTitle)}
          description={model.pendingClose !== null ? notesDiscardCloseTabsBody(model.pendingClose.dirtyCount, model.locale) : ''}
          confirmText={t(NOTES_COPY.discardChangesConfirm)} cancelText={t(NOTES_COPY.keepEditing)} danger
          inline={props.inlineDrawer} onConfirm={model.confirmPendingClose} onCancel={model.cancelPendingClose}
        />

        <ConfirmDialog
          open={model.pendingReloadTabKey !== null}
          onOpenChange={(open) => !open && model.cancelPendingReload()}
          title={t(NOTES_COPY.discardChangesTitle)} description={t(NOTES_COPY.discardReloadBody)}
          confirmText={t(NOTES_COPY.reloadFromDisk)} cancelText={t(NOTES_COPY.keepEditing)} danger
          inline={props.inlineDrawer} onConfirm={model.confirmPendingReload} onCancel={model.cancelPendingReload}
        />

        <FolderNameDialog
          mode={folderDialogMode} locale={model.locale} inline={props.inlineDrawer}
          onClose={() => setFolderDialogMode(null)} onCreateFolder={model.createFolder} onRenameFolder={model.renameFolder}
        />
        <RenameNoteDialog
          target={renameNoteTarget} locale={model.locale} inline={props.inlineDrawer}
          onClose={() => setRenameNoteTarget(null)}
          onRenameNote={(notePath, title) => model.moveOrRenameNoteByPath(notePath, { title })}
        />
        <MoveNoteDialog
          target={moveNoteTarget} folders={model.allFolders} locale={model.locale} inline={props.inlineDrawer}
          onClose={() => setMoveNoteTarget(null)} onCreateFolder={model.createFolder}
          onMoveNote={(notePath, destFolder) => model.moveOrRenameNoteByPath(notePath, { newFolder: destFolder })}
        />
        <DeleteFolderDialog
          target={pendingDeleteFolder} locale={model.locale} inline={props.inlineDrawer} pending={deletingFolder}
          onClose={() => setPendingDeleteFolder(null)}
          onConfirm={(folderPath, opts) => void handleConfirmDeleteFolder(folderPath, opts)}
        />
        <VaultManagerDrawer
          mode={vaultDrawerMode} locale={model.locale} vaults={model.vaults} activeVaultId={model.activeVaultId}
          inline={props.inlineDrawer} onClose={() => setVaultDrawerMode(null)} onSwitchMode={setVaultDrawerMode}
          onSelectVault={model.selectVault} onAddVault={model.addVault} onRenameVault={model.renameVault}
          onToggleAutoCommit={model.setVaultAutoCommit} onRemoveVault={model.removeVault}
        />
        <NoteHistoryDrawer
          open={historyDrawer.open} onClose={historyDrawer.close} locale={model.locale}
          noteTitle={historyDrawer.noteTitle} notePath={historyDrawer.notePath}
          gitAvailable={historyDrawer.gitAvailable} canInitGit={historyDrawer.canInitGit}
          initializingGit={historyDrawer.initializingGit} entries={historyDrawer.entries}
          selectedRev={historyDrawer.selectedRev} selectedContent={historyDrawer.selectedContent}
          currentContent={historyDrawer.currentContent} loadingHistory={historyDrawer.loadingHistory}
          loadingRevision={historyDrawer.loadingRevision} restoring={historyDrawer.restoring}
          error={historyDrawer.error} inline={props.inlineDrawer}
          onSelectRev={historyDrawer.selectRev} onInitGit={historyDrawer.initGit} onRestore={historyDrawer.restore}
        />
      </div>
    </Screen>
  )
}
