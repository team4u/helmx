/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import './hub-widgets.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  Callout,
  Checkbox,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Kbd,
  KeepAliveBoundary,
  LoadingState,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  Screen,
  Stack,
  TabStrip,
  useScreenSidebarHosted,
  type TabStripItem,
  type TabStripLabels,
} from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { NotesSidebar } from './NotesSidebar.tsx'
import { NoteStreamView } from './NoteStreamView.tsx'
import { NoteReaderPane } from './NoteReaderPane.tsx'
import { NoteOutlinePopover } from './NoteOutlinePopover.tsx'
import { NoteHistoryDrawer } from './NoteHistoryDrawer.tsx'
import {
  DeleteFolderDialog,
  FolderNameDialog,
  MoveNoteDialog,
  RenameNoteDialog,
  type FolderDialogMode,
  type PendingDeleteFolder,
} from './NoteOrganizeDialogs.tsx'
import { VaultManagerDrawer, type VaultDrawerMode } from './VaultManagerDrawer.tsx'
import { isNoteSessionDirty } from './note-session.ts'
import { useNotesLibraryModel, type NotesLibraryScreenProps } from './useNotesLibraryModel.ts'
import { getNoteBasenameTitle, parseFolderNotEmptyError, parseNoteTabKey } from './models.ts'
import { extractMarkdownHeadings } from './toc.ts'
import { splitNoteSegments } from './note-segments.ts'
import {
  isNotesShortcutScopeActive,
  readActiveProseSelection,
  resolveNotesSingleKeyAction,
} from './shortcuts.ts'
import {
  NOTES_COPY,
  notesActionFailed,
  notesConfirmDeleteBody,
  notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice,
  notesDiscardCloseTabsBody,
  notesDoneShortcutTitle,
  notesNewNoteShortcutTitle,
  notesOpenTabsCountLabel,
  notesRemoteNodeOfflineHint,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const { hosted: sidebarHosted } = useScreenSidebarHosted()
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false)
  const [vaultDrawerMode, setVaultDrawerMode] = useState<VaultDrawerMode>(null)
  const [folderDialogMode, setFolderDialogMode] = useState<FolderDialogMode | null>(null)
  const [renameNoteTarget, setRenameNoteTarget] = useState<{ path: string; title: string } | null>(null)
  const [moveNoteTarget, setMoveNoteTarget] = useState<{ path: string; title: string } | null>(null)
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<PendingDeleteFolder | null>(null)
  const [deletingFolder, setDeletingFolder] = useState(false)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
  const [copiedContentKey, setCopiedContentKey] = useState<string | null>(null)
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const assignWorkspaceRef = useCallback((el: HTMLDivElement | null): void => {
    workspaceRef.current = el
    setPortalContainer(el)
  }, [])

  useEffect(
    () => () => {
      if (copyFeedbackTimerRef.current !== null) {
        clearTimeout(copyFeedbackTimerRef.current)
        copyFeedbackTimerRef.current = null
      }
    },
    [],
  )

  const handleCopyFullNote = useCallback(
    async (tabKey: string): Promise<void> => {
      const ok = await model.copyNoteContent(tabKey, 'clean')
      if (!ok) return
      setCopiedContentKey(tabKey)
      if (copyFeedbackTimerRef.current !== null) clearTimeout(copyFeedbackTimerRef.current)
      copyFeedbackTimerRef.current = setTimeout(() => {
        copyFeedbackTimerRef.current = null
        setCopiedContentKey((prev) => (prev === tabKey ? null : prev))
      }, 1500)
    },
    [model.copyNoteContent],
  )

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

  const sidebarProps = {
    locale: model.locale,
    vaults: model.vaults,
    activeVaultId: model.activeVaultId,
    tree: model.filteredTree,
    totalNoteCount: model.totalNoteCount,
    folder: model.folder,
    selectedPath: model.selectedPath,
    query: model.query,
    expandedDirs: model.expandedDirs,
    portalContainer,
    onSelectVault: model.selectVault,
    onOpenLinkFolder: () => setVaultDrawerMode('link'),
    onOpenManageVaults: () => setVaultDrawerMode('manage'),
    onQueryChange: model.setQuery,
    onSelectAllNotes: model.selectAllNotes,
    onToggleDir: model.toggleDir,
    onSelectFolder: model.selectFolder,
    onSelectNote: model.selectNote,
    onOpenNotePinned: model.openNotePinned,
    onResetFilters: model.resetFilters,
    onCreateNoteInFolder: (dirPath: string) => void model.createNote(dirPath),
    onRequestCreateFolder: (parentFolder: string) => setFolderDialogMode({ kind: 'create', parentFolder }),
    onRequestRenameFolder: (dirPath: string) => setFolderDialogMode({ kind: 'rename', folderPath: dirPath }),
    onRequestDeleteFolder: (dirPath: string, noteCount: number) => void handleRequestDeleteFolder(dirPath, noteCount),
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: (notePath: string, title: string) => setMoveNoteTarget({ path: notePath, title }),
    onRequestDeleteNote: (notePath: string, title: string) =>
      model.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
  }

  const isMultiDocNoteTab = model.multiDocHosted && model.selectedPath !== ''
  const isMultiDocListTab = model.multiDocHosted && model.selectedPath === ''
  const showTabStrip = !model.multiDocHosted && model.tabItems.length > 0
  const activeNoteTabKey = model.activeTabKey
  const activeSession = model.activeSession
  const activeNote = activeSession?.note
  const completingActive = activeSession?.completing === true
  const docEditing = activeSession?.editing === true

  const activeSummaryTitle = useMemo(
    () => (isMultiDocNoteTab ? model.index?.notes.find((n) => n.path === model.selectedPath)?.title : undefined),
    [isMultiDocNoteTab, model.index, model.selectedPath],
  )
  const hostDocTabTitle = isMultiDocNoteTab
    ? activeNote?.title || activeSummaryTitle || getNoteBasenameTitle(model.selectedPath)
    : undefined

  const activeNoteTabKeyRef = useRef(activeNoteTabKey)
  activeNoteTabKeyRef.current = activeNoteTabKey
  const readerBodyElementsRef = useRef<Map<string, HTMLElement | null>>(new Map())
  const activeReaderContainerRef = useRef<HTMLElement | null>(null)
  activeReaderContainerRef.current =
    activeNoteTabKey !== '' ? (readerBodyElementsRef.current.get(activeNoteTabKey) ?? null) : null

  const setReaderBodyElement = useCallback((tabKey: string, el: HTMLDivElement | null): void => {
    if (el === null) readerBodyElementsRef.current.delete(tabKey)
    else readerBodyElementsRef.current.set(tabKey, el)
    if (tabKey === activeNoteTabKeyRef.current) activeReaderContainerRef.current = el
  }, [])

  const activeContentForDerived =
    activeNoteTabKey === ''
      ? undefined
      : docEditing
        ? activeSession?.draftContent
        : activeNote?.content

  const activeHeadings = useMemo(() => {
    if (activeContentForDerived === undefined) return []
    const segs = splitNoteSegments(activeContentForDerived)
    if (segs.hasUnclosedFrontmatter) return []
    return extractMarkdownHeadings(segs.body)
  }, [activeContentForDerived])

  const activeHasFrontmatter = useMemo(
    () => activeContentForDerived !== undefined && splitNoteSegments(activeContentForDerived).frontmatterPrefix !== '',
    [activeContentForDerived],
  )

  const shortcutStateRef = useRef({
    hostTabActive: model.hostTabActive,
    activeNoteTabKey,
    hasActiveNote: activeNoteTabKey !== '' && activeNote !== undefined,
    editing: docEditing,
    createNote: model.createNote,
    startEdit: model.startEdit,
    askAiForNote: model.askAiForNote,
    askAiForSelection: model.askAiForSelection,
  })
  shortcutStateRef.current = {
    hostTabActive: model.hostTabActive,
    activeNoteTabKey,
    hasActiveNote: activeNoteTabKey !== '' && activeNote !== undefined,
    editing: docEditing,
    createNote: model.createNote,
    startEdit: model.startEdit,
    askAiForNote: model.askAiForNote,
    askAiForSelection: model.askAiForSelection,
  }

  useEffect(() => {
    if (!model.hostTabActive || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      const cur = shortcutStateRef.current
      if (!cur.hostTabActive || !isNotesShortcutScopeActive(workspaceRef.current)) return
      const action = resolveNotesSingleKeyAction(event, { hasActiveNote: cur.hasActiveNote, editing: cur.editing })
      if (action === null) return
      event.preventDefault()
      if (action === 'new-note') {
        void cur.createNote()
      } else if (action === 'edit-note' && cur.activeNoteTabKey !== '') {
        cur.startEdit(cur.activeNoteTabKey, 'body')
      } else if (action === 'ask-ai' && cur.activeNoteTabKey !== '') {
        const selectedProse = readActiveProseSelection(activeReaderContainerRef.current)
        if (selectedProse !== '') {
          window.getSelection?.()?.removeAllRanges()
          if (typeof document !== 'undefined') document.dispatchEvent(new Event('selectionchange'))
          cur.askAiForSelection(cur.activeNoteTabKey, selectedProse)
        } else {
          cur.askAiForNote(cur.activeNoteTabKey)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [model.hostTabActive])

  const foldersPopover = !sidebarHosted ? (
    <Popover open={foldersPopoverOpen} onOpenChange={setFoldersPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          icon="list-tree"
          className="notes-folders-popover-trigger shrink-0"
          aria-label={t(NOTES_COPY.toggleSidebar)}
        >
          <span className="pane-action-label">{t(NOTES_COPY.sectionFolders)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverPortal container={portalContainer}>
        <PopoverContent portalled={false} align="start" sideOffset={6} className="notes-folders-popover flex-col">
          <NotesSidebar {...sidebarProps} onNavigate={() => setFoldersPopoverOpen(false)} />
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  ) : null

  const renderTabMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      if (item.key === '' || item.key !== model.activeTabKey) return null
      const session = model.sessionsByPath[item.key]
      const note = session?.note
      if (note === undefined) return null
      const isEditing = session?.editing === true
      const rawContent = isEditing ? session?.draftContent : note.content
      const hasFrontmatter = rawContent !== undefined && splitNoteSegments(rawContent).frontmatterPrefix !== ''
      const tabVaultId = session?.vaultId ?? parseNoteTabKey(item.key).vaultId
      const run = (fn: () => void) => () => {
        closeMenu()
        fn()
      }
      return (
        <>
          <DropdownMenuItem icon="sparkles" shortcut={<Kbd size="sm" desktopOnly>A</Kbd>} disabled={isEditing} onSelect={run(() => model.askAiForNote(item.key))}>
            {t(NOTES_COPY.askAi)}
          </DropdownMenuItem>
          {!isEditing ? (
            <DropdownMenuItem
              icon="edit"
              shortcut={<Kbd size="sm" desktopOnly>E</Kbd>}
              onSelect={run(() => model.startEdit(item.key, 'body'))}
            >
              {t(NOTES_COPY.edit)}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem icon="history" onSelect={run(() => model.historyDrawer.openForTab(item.key))}>
            {t(NOTES_COPY.versionHistory)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="copy" onSelect={run(() => void handleCopyFullNote(item.key))}>
            {t(NOTES_COPY.copyContent)}
          </DropdownMenuItem>
          {hasFrontmatter ? (
            <DropdownMenuItem icon="file-code" onSelect={run(() => void model.copyNoteContent(item.key, 'raw'))}>
              {t(NOTES_COPY.copyRawMarkdown)}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem icon="link" onSelect={run(() => void model.copyNotePath(note.path))}>
            {t(NOTES_COPY.copyPath)}
          </DropdownMenuItem>
          <DropdownMenuItem icon="folder" onSelect={run(() => setMoveNoteTarget({ path: note.path, title: note.title }))}>
            {t(NOTES_COPY.moveNote)}
          </DropdownMenuItem>
          <DropdownMenuItem icon="refresh-cw" disabled={isEditing} onSelect={run(() => model.reloadNote(item.key))}>
            {t(NOTES_COPY.reloadNote)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="trash-2"
            danger
            disabled={model.deleting}
            onSelect={run(() => model.requestDelete({ path: note.path, title: note.title, vaultId: tabVaultId }))}
          >
            {t(NOTES_COPY.delete)}
          </DropdownMenuItem>
        </>
      )
    },
    [model.activeTabKey, model.sessionsByPath, model.deleting, model.askAiForNote, model.startEdit, model.historyDrawer, model.copyNoteContent, model.copyNotePath, model.reloadNote, model.requestDelete, handleCopyFullNote, t],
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
  const autoSaveToneClass = activeSession?.saveConflict
    ? ' is-warn'
    : activeSession?.saveError !== undefined
      ? ' is-err'
      : ''

  const renderActiveNoteControls = (disableWhenLoading: boolean): ReactNode =>
    docEditing ? (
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
          />
        ) : null}
        {autoSaveStatusLabel !== null ? (
          <span className={`notes-autosave-status nowrap${autoSaveToneClass}`} role="status" aria-live="polite">
            {autoSaveStatusLabel}
          </span>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          icon="check"
          title={notesDoneShortcutTitle(model.locale)}
          aria-label={t(NOTES_COPY.done)}
          disabled={completingActive}
          pending={completingActive}
          onClick={() => void model.completeEdit(activeNoteTabKey)}
        >
          <span className="pane-action-label">{t(NOTES_COPY.done)}</span>
        </Button>
      </>
    ) : (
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
          />
        ) : null}
        <IconButton
          variant="ghost"
          size="sm"
          icon={copiedContentKey === activeNoteTabKey ? 'check' : 'copy'}
          label={copiedContentKey === activeNoteTabKey ? t(NOTES_COPY.contentCopied) : t(NOTES_COPY.copyContent)}
          disabled={disableWhenLoading && activeNote === undefined}
          onClick={() => void handleCopyFullNote(activeNoteTabKey)}
        />
      </>
    )

  const renderNoteReaderPane = (tabKey: string, isActiveTab: boolean): ReactNode => {
    const session = model.sessionsByPath[tabKey]
    const parsedTab = parseNoteTabKey(tabKey)
    const tabVaultId = session?.vaultId ?? parsedTab.vaultId
    return (
      <NoteReaderPane
        locale={model.locale}
        vaultId={tabVaultId}
        vaultLabels={model.vaultLabels}
        notePath={session?.path ?? parsedTab.relPath}
        sessionKey={tabKey}
        mountId={session?.mountId ?? tabKey}
        activeNote={session?.note}
        noteLoading={session?.loading ?? false}
        noteError={session?.error}
        editing={session?.editing ?? false}
        isActiveTab={isActiveTab}
        draftContent={session?.draftContent ?? ''}
        draftTitle={session?.draftTitle}
        titleError={session?.titleError}
        renamingTitle={session?.renamingTitle === true}
        isDirty={isNoteSessionDirty(session)}
        saving={session?.saving === true}
        saveConflict={session?.saveConflict ?? false}
        saveError={session?.saveError}
        reloadSeq={session?.reloadSeq ?? 0}
        initialFocus={session?.initialEditFocus ?? null}
        portalContainer={portalContainer}
        onReaderBodyRef={(el) => setReaderBodyElement(tabKey, el)}
        onSelectFolder={model.selectFolder}
        onSelectTag={model.selectTagFromNote}
        onAskSelection={(selectedText) => model.askAiForSelection(tabKey, selectedText)}
        onOpenSourceConversation={model.openSourceConversation}
        onOpenNoteTarget={model.openNoteTarget}
        onDoubleClickToEdit={() => model.startEdit(tabKey, 'body')}
        onDoubleClickTitleToEdit={() => model.startEdit(tabKey, 'title')}
        onSearchNotes={model.searchNotesForLink}
        onRewriteSelection={(request) => model.rewriteSelectionForNote(tabKey, request)}
        onTitleDraftChange={(nextTitle) => model.setDraftTitle(tabKey, nextTitle)}
        onCommitTitleRename={(opts) => model.commitTitleRename(tabKey, opts)}
        onDraftChange={(value) => model.setDraftContent(tabKey, value)}
        onSaveEdit={() => void model.saveEdit(tabKey)}
        onCompleteEdit={() => void model.completeEdit(tabKey)}
        onRetryRead={() => model.reloadNote(tabKey)}
        onCloseTab={() => model.requestCloseTab(tabKey)}
        onReloadFromDisk={() => model.reloadNote(tabKey)}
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
    locale: model.locale,
    folder: model.folder,
    totalNoteCount: model.totalNoteCount,
    scopedNoteCount: model.scopedNoteCount,
    notes: model.filteredNotes,
    tags: model.scopedTags,
    tagFilter: model.tagFilter,
    query: model.query,
    searchSnippetsByPath: model.searchSnippetsByPath,
    globalSearchMatchCount: model.globalSearchMatchCount,
    creating: model.creating,
    portalContainer,
    onQueryChange: model.setQuery,
    onSelectTag: model.setTagFilter,
    onSelectFolder: model.selectFolder,
    onSelectAllNotes: model.selectAllNotes,
    onOpenNotePinned: model.openNotePinned,
    onResetFilters: model.resetFilters,
    onRescueSearchInAllNotes: model.rescueSearchInAllNotes,
    onCreateNote: () => void model.createNote(),
    onOpenAssistant: model.openAssistant,
    onRequestRenameNote: (notePath: string, title: string) => setRenameNoteTarget({ path: notePath, title }),
    onRequestMoveNote: (notePath: string, title: string) => setMoveNoteTarget({ path: notePath, title }),
    onRequestDeleteNote: (notePath: string, title: string) =>
      model.requestDelete({ path: notePath, title, vaultId: model.activeVaultId }),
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

  const docNotePath = activeNote?.path ?? model.selectedPath
  const docNoteTitle = activeNote?.title ?? hostDocTabTitle ?? model.selectedPath
  const docVaultId = activeSession?.vaultId ?? model.activeVaultId

  const docTopbarActions = isMultiDocNoteTab ? (
    <>
      {renderActiveNoteControls(true)}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton variant="ghost" size="sm" icon="more-horizontal" label={t(NOTES_COPY.noteActions)} />
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent align="end" sideOffset={4}>
            {!docEditing ? (
              <>
                <DropdownMenuItem icon="sparkles" shortcut={<Kbd size="sm" desktopOnly>A</Kbd>} disabled={activeNote === undefined} onSelect={() => model.askAiForNote(activeNoteTabKey)}>
                  {t(NOTES_COPY.askAi)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  icon="edit"
                  shortcut={<Kbd size="sm" desktopOnly>E</Kbd>}
                  disabled={activeNote === undefined}
                  onSelect={() => model.startEdit(activeNoteTabKey, 'body')}
                >
                  {t(NOTES_COPY.edit)}
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuItem icon="history" disabled={activeNote === undefined} onSelect={() => model.historyDrawer.openForTab(activeNoteTabKey)}>
              {t(NOTES_COPY.versionHistory)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon="copy" disabled={activeNote === undefined} onSelect={() => void handleCopyFullNote(activeNoteTabKey)}>
              {t(NOTES_COPY.copyContent)}
            </DropdownMenuItem>
            {activeHasFrontmatter ? (
              <DropdownMenuItem icon="file-code" disabled={activeNote === undefined} onSelect={() => void model.copyNoteContent(activeNoteTabKey, 'raw')}>
                {t(NOTES_COPY.copyRawMarkdown)}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem icon="link" onSelect={() => void model.copyNotePath(docNotePath)}>
              {t(NOTES_COPY.copyPath)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="folder"
              disabled={activeNote === undefined}
              onSelect={() => setMoveNoteTarget({ path: docNotePath, title: docNoteTitle })}
            >
              {t(NOTES_COPY.moveNote)}
            </DropdownMenuItem>
            <DropdownMenuItem icon="refresh-cw" onSelect={() => model.reloadNote(activeNoteTabKey)}>
              {t(NOTES_COPY.reloadNote)}
            </DropdownMenuItem>
            {!docEditing ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem icon="plus" shortcut={<Kbd size="sm" desktopOnly>N</Kbd>} disabled={model.creating} onSelect={() => void model.createNote()}>
                  {t(NOTES_COPY.newNote)}
                </DropdownMenuItem>
                <DropdownMenuItem icon="notebook-pen" onSelect={model.openAssistant}>
                  {t(NOTES_COPY.openAssistantTitle)}
                </DropdownMenuItem>
                <DropdownMenuItem icon="book-open" onSelect={model.selectAllNotes}>
                  {t(NOTES_COPY.allNotes)}
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="trash-2"
              danger
              disabled={activeNote === undefined || model.deleting}
              onSelect={() => model.requestDelete({ path: docNotePath, title: docNoteTitle, vaultId: docVaultId })}
            >
              {t(NOTES_COPY.delete)}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </>
  ) : null

  const stageBody = isMultiDocNoteTab ? (
    <div className="notes-stage-body flex-col flex-1">{renderNoteReaderPane(activeNoteTabKey, model.hostTabActive)}</div>
  ) : model.initialLoading ? (
    <div className="notes-stage-state">
      <LoadingState label={t(NOTES_COPY.loadingIndex)} />
    </div>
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
        <NoteStreamView {...streamProps} active={activeNoteTabKey === ''} foldersTrigger={!showTabStrip ? foldersPopover : undefined} />
      </KeepAliveBoundary>
      {model.keptAliveNotePaths.map((tabKey) => {
        const keptSession = model.sessionsByPath[tabKey]
        return (
          <KeepAliveBoundary key={keptSession?.mountId ?? tabKey} active={tabKey === activeNoteTabKey}>
            {renderNoteReaderPane(tabKey, tabKey === activeNoteTabKey)}
          </KeepAliveBoundary>
        )
      })}
    </div>
  )

  const { pendingDeleteAssets } = model

  return (
    <Screen
      layout="full-bleed"
      className="notes-screen flex-col flex-1"
      title={t(NOTES_COPY.screenTitle)}
      sidebar={<NotesSidebar {...sidebarProps} />}
      sidebarTitle={t(NOTES_COPY.screenTitle)}
      tabTitle={isMultiDocNoteTab ? hostDocTabTitle : undefined}
      tabIcon={isMultiDocNoteTab ? 'file-text' : isMultiDocListTab ? 'book-open' : undefined}
      tabTooltip={isMultiDocNoteTab ? model.selectedPath : undefined}
      tabDirty={isMultiDocNoteTab ? model.activeIsDirty : model.hasAnyDirtyTab}
      onBeforeTabClose={isMultiDocNoteTab ? model.handleBeforeHostTabClose : undefined}
      actions={isMultiDocNoteTab ? docTopbarActions : listTopbarActions}
    >
      <div ref={assignWorkspaceRef} className="notes-workspace flex-col flex-1">
        {showTabStrip ? (
          <TabStrip
            variant="panel"
            className="notes-tabstrip"
            ariaLabel={t(NOTES_COPY.tabStripLabel)}
            items={model.tabItems}
            activeKey={model.activeTabKey}
            onActivate={model.activateTabByKey}
            onReorder={model.reorderTabByKey}
            onPin={model.pinTabByKey}
            onClose={model.requestCloseTab}
            onCloseOthers={model.requestCloseOtherTabs}
            onCloseToRight={model.requestCloseTabsToRight}
            onCloseAll={model.requestCloseAllTabs}
            renderMenuItems={renderTabMenuItems}
            labels={tabStripLabels}
            leading={
              <div className="notes-tabstrip-leading shrink-0">
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="book-open"
                  className="notes-list-tab-btn shrink-0"
                  active={activeNoteTabKey === ''}
                  aria-pressed={activeNoteTabKey === ''}
                  label={model.folder ? `${t(NOTES_COPY.showNotesList)} · ${model.folder}` : t(NOTES_COPY.showNotesList)}
                  onClick={model.showListView}
                />
                {foldersPopover}
              </div>
            }
            trailing={
              activeNoteTabKey !== '' && activeNote !== undefined ? (
                <div className="notes-tabstrip-actions shrink-0">{renderActiveNoteControls(false)}</div>
              ) : null
            }
          />
        ) : null}

        {!isMultiDocNoteTab && model.indexError !== undefined && model.index !== undefined ? (
          <div className="notes-inline-banner shrink-0">
            <Callout tone="warn">
              <span className="break-word">{model.indexError}</span>
            </Callout>
          </div>
        ) : null}

        {stageBody}

        <ConfirmDialog
          open={model.pendingDelete !== null}
          onOpenChange={(open) => !open && model.requestDelete(null)}
          title={t(NOTES_COPY.confirmDeleteTitle)}
          description={
            model.pendingDelete !== null
              ? notesConfirmDeleteBody(model.pendingDelete.title, model.pendingDelete.path, model.locale)
              : ''
          }
          confirmText={t(NOTES_COPY.delete)}
          cancelText={t(NOTES_COPY.cancel)}
          danger
          pending={model.deleting || pendingDeleteAssets.status === 'loading'}
          inline={props.inlineDrawer}
          onConfirm={model.confirmDelete}
          onCancel={() => model.requestDelete(null)}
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
                    checked={model.deleteOrphanAssetsChecked}
                    onChange={model.setDeleteOrphanAssetsChecked}
                    disabled={model.deleting}
                    label={notesDeleteOrphanCheckboxLabel(pendingDeleteAssets.orphanAssets.length, model.locale)}
                  />
                  <div className="notes-delete-assets-list flex-col gap-1">
                    {pendingDeleteAssets.orphanAssets.slice(0, 5).map((item) => (
                      <span key={item.path} className="notes-delete-assets-item mono truncate" title={item.path}>
                        {item.name}
                      </span>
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
          confirmText={t(NOTES_COPY.discardChangesConfirm)}
          cancelText={t(NOTES_COPY.keepEditing)}
          danger
          inline={props.inlineDrawer}
          onConfirm={model.confirmPendingClose}
          onCancel={model.cancelPendingClose}
        />

        <FolderNameDialog
          mode={folderDialogMode}
          locale={model.locale}
          inline={props.inlineDrawer}
          onClose={() => setFolderDialogMode(null)}
          onCreateFolder={model.createFolder}
          onRenameFolder={model.renameFolder}
        />

        <RenameNoteDialog
          target={renameNoteTarget}
          locale={model.locale}
          inline={props.inlineDrawer}
          onClose={() => setRenameNoteTarget(null)}
          onRenameNote={(notePath, title) => model.moveOrRenameNoteByPath(notePath, { title })}
        />

        <MoveNoteDialog
          target={moveNoteTarget}
          folders={model.allFolders}
          locale={model.locale}
          inline={props.inlineDrawer}
          onClose={() => setMoveNoteTarget(null)}
          onCreateFolder={model.createFolder}
          onMoveNote={(notePath, destFolder) => model.moveOrRenameNoteByPath(notePath, { newFolder: destFolder })}
        />

        <DeleteFolderDialog
          target={pendingDeleteFolder}
          locale={model.locale}
          inline={props.inlineDrawer}
          pending={deletingFolder}
          onClose={() => setPendingDeleteFolder(null)}
          onConfirm={(folderPath, opts) => void handleConfirmDeleteFolder(folderPath, opts)}
        />

        <VaultManagerDrawer
          mode={vaultDrawerMode}
          locale={model.locale}
          vaults={model.vaults}
          activeVaultId={model.activeVaultId}
          inline={props.inlineDrawer}
          onClose={() => setVaultDrawerMode(null)}
          onSwitchMode={setVaultDrawerMode}
          onSelectVault={model.selectVault}
          onAddVault={model.addVault}
          onRenameVault={model.renameVault}
          onToggleAutoCommit={model.setVaultAutoCommit}
          onRemoveVault={model.removeVault}
        />

        <NoteHistoryDrawer
          open={model.historyDrawer.open}
          onClose={model.historyDrawer.close}
          locale={model.locale}
          noteTitle={model.historyDrawer.noteTitle}
          notePath={model.historyDrawer.notePath}
          isDefaultVault={model.historyDrawer.isDefaultVault}
          gitAvailable={model.historyDrawer.gitAvailable}
          canInitGit={model.historyDrawer.canInitGit}
          autoCommit={model.historyDrawer.autoCommit}
          isOwnRepo={model.historyDrawer.isOwnRepo}
          initializingGit={model.historyDrawer.initializingGit}
          enablingAutoCommit={model.historyDrawer.enablingAutoCommit}
          entries={model.historyDrawer.entries}
          selectedRev={model.historyDrawer.selectedRev}
          selectedContent={model.historyDrawer.selectedContent}
          currentContent={model.historyDrawer.currentContent}
          loadingHistory={model.historyDrawer.loadingHistory}
          loadingRevision={model.historyDrawer.loadingRevision}
          restoring={model.historyDrawer.restoring}
          error={model.historyDrawer.error}
          inline={props.inlineDrawer}
          onSelectRev={model.historyDrawer.selectRev}
          onInitGit={model.historyDrawer.initGit}
          onEnableAutoCommit={model.historyDrawer.enableAutoCommit}
          onRestore={model.historyDrawer.restore}
        />
      </div>
    </Screen>
  )
}
