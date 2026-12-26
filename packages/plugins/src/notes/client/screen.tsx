/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import './hub-widgets.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button, Callout, Checkbox, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, IconButton, Kbd,
  LoadingState, Popover, PopoverContent, PopoverPortal, PopoverTrigger, Screen,
  PopoverAnchor, Stack, formatShortcutDisplay, useScreenSidebarHosted, useScreenTabHost,
} from '@helmx/ui'
import { usePluginCommand, usePluginTranslator } from '@helmx/plugin-client'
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
import { useNotesLibraryModel, type NotesLibraryScreenProps } from './useNotesLibraryModel.ts'
import {
  buildClientNoteDeepLinkTarget, getNoteBasenameTitle, parseFolderNotEmptyError,
} from './models.ts'
import { extractMarkdownHeadings } from './toc.ts'
import { isNotesShortcutScopeActive, readActiveProseSelection } from './shortcuts.ts'
import {
  NOTES_COPY, notesActionFailed, notesConfirmDeleteBody, notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice, notesDoneShortcutTitle,
  notesEditShortcutTitle, notesFolderKeptAfterMoveFailed, notesNewNoteShortcutTitle, notesRemoteNodeOfflineHint,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const { store, ctx, readerRef, editorRef, activeSession } = model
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

  const deleteFolder = async (path: string, confirmation?: { recursive: boolean; deleteOrphanAssets: boolean }) => {
    setDeletingFolder(true)
    try {
      await store.deleteFolder(path, confirmation ?? { recursive: false })
      if (confirmation) setPendingDeleteFolder(null)
    } catch (err) {
      const notEmpty = !confirmation && parseFolderNotEmptyError(err)
      if (notEmpty) setPendingDeleteFolder({ ...notEmpty, path: notEmpty.path || path })
      else ctx.notify(notesActionFailed(err, model.locale), 'error')
    } finally {
      setDeletingFolder(false)
    }
  }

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

  const skipDocMenuCloseAutoFocusRef = useRef(false)
  const historyMenuAnchor = useRef<HTMLButtonElement | null>(null)
  const openFind = (): void => {
    skipDocMenuCloseAutoFocusRef.current = true
    const run = (): void => { editorRef.current?.openFind({ replace: true }) }
    run()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  }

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
  const hasNote = activeNote !== undefined

  const readCommand = (run: () => void, enabled = hasNote) => () => {
    if (!docEditing && enabled && isNotesShortcutScopeActive(workspaceRef.current)) run()
  }
  const commandOptions = { containerRef: workspaceRef, enabled: !docEditing && hasNote }
  usePluginCommand('new-note', readCommand(() => void store.createNote(), true), { containerRef: workspaceRef, enabled: !docEditing })
  usePluginCommand('edit-note', readCommand(() => store.startEdit(activeNoteTabKey)), commandOptions)
  usePluginCommand('ask-ai-note', readCommand(() => {
    const selected = readActiveProseSelection(readerRef.current)
    if (!selected) return store.askAiForNote(activeNoteTabKey)
    window.getSelection?.()?.removeAllRanges()
    if (typeof document !== 'undefined') document.dispatchEvent(new Event('selectionchange'))
    void store.askAiForSelection(activeNoteTabKey, selected)
  }), commandOptions)
  usePluginCommand('note-history', readCommand(() => {
    historyMenuAnchor.current = null
    store.openHistoryForTab(activeNoteTabKey)
  }), commandOptions)

  const listProps = {
    locale: model.locale, folder: model.folder, totalNoteCount: model.totalNoteCount, query: model.query, portalContainer,
    onQueryChange: store.setQuery, onSelectFolder: store.selectFolder, onSelectAllNotes: store.selectAllNotes,
    onResetFilters: store.resetFilters,
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: requestMoveNote,
    onRequestDeleteNote: (notePath: string, title: string) => store.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
  }
  const sidebarProps = {
    ...listProps, vaults: model.vaults, activeVaultId: model.activeVaultId,
    tree: model.filteredTree, selectedPath: model.selectedPath, expandedDirs: model.expandedDirs,
    onRefresh: store.refresh, refreshing: model.refreshing,
    onSelectVault: store.selectVault,
    onOpenLinkFolder: () => setVaultDialogMode('link'),
    onOpenManageVaults: () => setVaultDialogMode('manage'),
    onToggleDir: store.toggleDir,
    onSelectNote: store.selectNote,
    onOpenNoteSplit: (notePath: string) => ctx.openSplitScreen(buildClientNoteDeepLinkTarget(notePath, model.activeVaultId)),
    onCreateNoteInFolder: (dirPath: string) => void store.createNote(dirPath),
    onRequestCreateFolder: (parentFolder: string) => setFolderDialogMode({ kind: 'create', parentFolder }),
    onRequestRenameFolder: (dirPath: string) => setFolderDialogMode({ kind: 'rename', folderPath: dirPath }),
    onRequestDeleteFolder: (path: string, noteCount: number) => {
      if (noteCount > 0) setPendingDeleteFolder({ path, noteCount, otherFileCount: 0 })
      else void deleteFolder(path)
    },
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
    store.openHistoryForTab(activeNoteTabKey)
  }
  const returnHistoryFocus = useCallback((event: Event): void => {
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
  }, [model.hostTabActive])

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

  const saveStatus = activeSession?.saveConflict ? { text: NOTES_COPY.autoSaveConflict, tone: ' is-warn' }
    : activeSession?.saveError !== undefined ? { text: NOTES_COPY.autoSaveFailed, tone: ' is-err' }
    : activeSession?.saving ? { text: NOTES_COPY.autoSaveSaving }
    : model.activeIsDirty ? { text: NOTES_COPY.autoSavePending }
    : activeSession?.lastSavedAt !== undefined ? { text: NOTES_COPY.autoSaveSaved } : null

  const renderActiveNoteControls = (): ReactNode => (
    <>
      {activeSession && activeNote ? (
        <NoteOutlinePopover
          key={activeNoteTabKey}
          headings={activeHeadings}
          documentTitle={activeNote.title}
          locale={model.locale}
          containerRef={readerRef}
          portalContainer={portalContainer}
          align="end"
          onSelectHeading={!docEditing ? (heading) => {
            store.openNoteTarget(activeSession.vaultId, activeSession.path, heading.id)
            return true
          } : undefined}
        />
      ) : null}
      {docEditing ? (
        <>
          {saveStatus ? (
            <span className={`notes-autosave-status nowrap${saveStatus.tone ?? ''}`} role="status" aria-live="polite">
              {t(saveStatus.text)}
            </span>
          ) : null}
          <Button
            variant="primary" size="sm" icon="check"
            title={notesDoneShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.done)}
            disabled={completingActive || !!activeSession?.error} pending={completingActive}
            onClick={() => void store.completeEdit(activeNoteTabKey)}
          >
            <span className="pane-action-label">{t(NOTES_COPY.done)}</span>
          </Button>
        </>
      ) : (
        <Button
          variant="secondary" size="sm" icon="edit"
          title={notesEditShortcutTitle(model.locale)} aria-label={t(NOTES_COPY.edit)}
          disabled={activeNote === undefined || !!activeSession?.error}
          onClick={() => store.startEdit(activeNoteTabKey)}
        >
          <span className="pane-action-label">{t(NOTES_COPY.edit)}</span>
        </Button>
      )}
    </>
  )

  const streamProps = {
    ...listProps, notes: model.filteredNotes, searchSnippetsByPath: model.searchSnippetsByPath,
    globalSearchMatchCount: model.globalSearchMatchCount, creating: model.creating,
    onOpenNotePinned: model.openSearchResult,
    onRescueSearchInAllNotes: store.selectAllNotes, onCreateNote: () => void store.createNote(),
    onOpenAssistant: store.openAssistant,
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
    <div className="notes-stage-body flex-col flex-1">
      <NoteReaderPane model={model} portalContainer={portalContainer}
        showExternalChanges={activeNoteTabKey === externalChangesTab && model.hostTabActive}
        onCloseExternalChanges={() => setExternalChangesTab(null)} />
    </div>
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

  const { pendingDelete } = model
  const { orphans = [], shared = 0, status } = pendingDelete ?? {}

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
          open={!!pendingDelete}
          onOpenChange={(open) => !open && store.cancelDelete()}
          title={t(NOTES_COPY.confirmDeleteTitle)}
          description={pendingDelete ? notesConfirmDeleteBody(pendingDelete.title, pendingDelete.path, model.locale) : ''}
          confirmText={t(NOTES_COPY.delete)} cancelText={t(NOTES_COPY.cancel)} danger
          pending={model.deleting || status === 'loading'}
          inline={props.inlineDialog} onConfirm={store.confirmDelete} onCancel={store.cancelDelete}
        >
          {pendingDelete && (status !== 'ready' || orphans.length + shared > 0) && (
            <div className="notes-delete-assets-box flex-col gap-2">
              {status === 'loading' && <span className="notes-delete-assets-loading">{t(NOTES_COPY.checkingAttachments)}</span>}
              {status === 'error' && <span className="notes-delete-assets-note">{t(NOTES_COPY.checkingAttachmentsFailed)}</span>}
              {status === 'ready' && !pendingDelete.scanComplete && <span className="notes-delete-assets-note">{t(NOTES_COPY.deleteOrphanScanIncomplete)}</span>}
              {orphans.length > 0 && <>
                <Checkbox checked={pendingDelete.checked} onChange={store.setDeleteOrphanAssetsChecked}
                  disabled={model.deleting} label={notesDeleteOrphanCheckboxLabel(orphans.length, model.locale)} />
                <div className="notes-delete-assets-list flex-col gap-1">
                  {orphans.slice(0, 5).map(item => (
                    <span key={item.path} className="notes-delete-assets-item mono truncate" title={item.path}>{item.name}</span>
                  ))}
                  {orphans.length > 5 && <span className="notes-delete-assets-item">{`+${orphans.length - 5}`}</span>}
                </div>
              </>}
              {shared > 0 && <span className="notes-delete-assets-note">{notesDeleteSharedAssetsNotice(shared, model.locale)}</span>}
            </div>
          )}
        </ConfirmDialog>

        {(['pendingClose', 'pendingReload'] as const).map(action => (
          <ConfirmDialog key={action} open={!!model[action]} danger inline={props.inlineDialog}
            title={t(NOTES_COPY.discardChangesTitle)} cancelText={t(NOTES_COPY.keepEditing)}
            description={t(action === 'pendingReload' ? NOTES_COPY.discardReloadBody : NOTES_COPY.discardCloseBody)}
            confirmText={t(action === 'pendingReload' ? NOTES_COPY.reloadFromDisk : NOTES_COPY.discardChangesConfirm)}
            onOpenChange={open => !open && store.resolveDiscard(action, false)}
            onCancel={() => store.resolveDiscard(action, false)} onConfirm={() => store.resolveDiscard(action, true)} />
        ))}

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
          onConfirm={deleteFolder}
        />
        <VaultManagerDialog
          mode={vaultDrawerMode} locale={model.locale} vaults={model.vaults} activeVaultId={model.activeVaultId}
          inline={props.inlineDialog} onClose={() => setVaultDialogMode(null)} onSwitchMode={setVaultDialogMode}
          onSelectVault={store.selectVault} onAddVault={store.addVault} onRenameVault={store.renameVault}
          onRemoveVault={store.removeVault}
        />
        <NoteHistoryDrawer store={store} history={model.history} locale={model.locale} vaultId={noteVault}
          notePath={readingPath} note={activeNote} onCloseAutoFocus={returnHistoryFocus} inline={props.inlineDialog} />
      </div>
    </Screen>
  )
}
