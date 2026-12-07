/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`):
 * - `<Screen layout="full-bleed" sidebar={...} sidebarTitle={...}>` Portal takeover
 *   eliminating the triple sidebar (zero `<ScreenToolbar>`, zero `<MasterDetail>`);
 * - Split-pane / standalone fallback (`!useScreenSidebarHosted().hosted`): renders a
 *   compact "Folders" `<Popover>` trigger inside the top `36px` `<TabStrip>` row,
 *   reusing `NotesSidebar` without stealing the primary host sidebar;
 * - Top `36px` `<TabStrip variant="panel">` (shown whenever >= 1 note tab is open):
 *   compact `28px` list-canvas toggle button in `leading` + pure open-note document tabs,
 *   with compact `size="sm"` Outline/Edit/Done controls in `trailing`;
 * - Bounded `<KeepAliveBoundary>` keep-alive preserving open editor state, unsaved drafts,
 *   and Milkdown Undo/Redo history across tab switches without confirm-dialog friction;
 * - `<ConfirmDialog danger>` gating permanent deletion and closing dirty tabs.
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
import { usePluginTranslator } from '@helmx/plugin-client'
import { NotesSidebar } from './NotesSidebar.tsx'
import { NoteStreamView } from './NoteStreamView.tsx'
import { NoteReaderPane } from './NoteReaderPane.tsx'
import { NoteOutlinePopover } from './NoteOutlinePopover.tsx'
import { NoteHistoryDrawer } from './NoteHistoryDrawer.tsx'
import { VaultManagerDrawer, type VaultDrawerMode } from './VaultManagerDrawer.tsx'
import { isNoteSessionDirty } from './note-session.ts'
import {
  useNotesLibraryModel,
  type NotesLibraryScreenProps,
} from './useNotesLibraryModel.ts'
import {
  getNoteBasenameTitle,
  parseNoteTabKey,
} from './models.ts'
import { extractMarkdownHeadings } from './toc.ts'
import { splitNoteSegments } from './note-segments.ts'
import {
  isNotesShortcutScopeActive,
  readActiveProseSelection,
  resolveNotesSingleKeyAction,
} from './shortcuts.ts'
import {
  NOTES_COPY,
  notesConfirmDeleteBody,
  notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice,
  notesDiscardCloseTabsBody,
  notesDoneShortcutTitle,
  notesEditShortcutTitle,
  notesNewNoteShortcutTitle,
  notesOpenTabsCountLabel,
  notesRemoteNodeOfflineHint,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const t = usePluginTranslator()
  const { hosted: sidebarHosted } = useScreenSidebarHosted()
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false)
  const [vaultDrawerMode, setVaultDrawerMode] = useState<VaultDrawerMode>(null)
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
  }

  const sidebarContent = <NotesSidebar {...sidebarProps} />

  const isMultiDocNoteTab = model.multiDocHosted && model.selectedPath !== ''
  const isMultiDocListTab = model.multiDocHosted && model.selectedPath === ''
  const showTabStrip = !model.multiDocHosted && model.tabItems.length > 0
  const activeNoteTabKey = model.activeTabKey
  const activeSession = model.activeSession
  const activeNote = activeSession?.note
  const savingActive = activeSession?.saving === true
  const completingActive = activeSession?.completing === true
  const activeSummaryTitle = useMemo(() => {
    if (!isMultiDocNoteTab || model.index === undefined) return undefined
    return model.index.notes.find((n) => n.path === model.selectedPath)?.title
  }, [isMultiDocNoteTab, model.index, model.selectedPath])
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
    if (el === null) {
      readerBodyElementsRef.current.delete(tabKey)
    } else {
      readerBodyElementsRef.current.set(tabKey, el)
    }
    if (tabKey === activeNoteTabKeyRef.current) {
      activeReaderContainerRef.current = el
    }
  }, [])

  const activeHeadings = useMemo(() => {
    if (activeNoteTabKey === '' || activeSession?.editing === true || activeNote === undefined) {
      return []
    }
    return extractMarkdownHeadings(splitNoteSegments(activeNote.content).body)
  }, [activeNoteTabKey, activeSession?.editing, activeNote])

  const shortcutStateRef = useRef({
    hostTabActive: model.hostTabActive,
    activeNoteTabKey,
    hasActiveNote: activeNoteTabKey !== '' && activeNote !== undefined,
    editing: activeSession?.editing === true,
    createNote: model.createNote,
    startEdit: model.startEdit,
    askAiForNote: model.askAiForNote,
    askAiForSelection: model.askAiForSelection,
  })
  shortcutStateRef.current = {
    hostTabActive: model.hostTabActive,
    activeNoteTabKey,
    hasActiveNote: activeNoteTabKey !== '' && activeNote !== undefined,
    editing: activeSession?.editing === true,
    createNote: model.createNote,
    startEdit: model.startEdit,
    askAiForNote: model.askAiForNote,
    askAiForSelection: model.askAiForSelection,
  }

  useEffect(() => {
    if (!model.hostTabActive || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      const current = shortcutStateRef.current
      if (!current.hostTabActive) return
      if (!isNotesShortcutScopeActive(workspaceRef.current)) return
      const action = resolveNotesSingleKeyAction(event, {
        hasActiveNote: current.hasActiveNote,
        editing: current.editing,
      })
      if (action === null) return
      event.preventDefault()
      switch (action) {
        case 'new-note':
          void current.createNote()
          break
        case 'edit-note':
          if (current.activeNoteTabKey !== '') {
            current.startEdit(current.activeNoteTabKey, 'body')
          }
          break
        case 'ask-ai':
          if (current.activeNoteTabKey !== '') {
            const selectedProse = readActiveProseSelection(activeReaderContainerRef.current)
            if (selectedProse !== '') {
              window.getSelection?.()?.removeAllRanges()
              if (typeof document !== 'undefined') {
                document.dispatchEvent(new Event('selectionchange'))
              }
              current.askAiForSelection(current.activeNoteTabKey, selectedProse)
            } else {
              current.askAiForNote(current.activeNoteTabKey)
            }
          }
          break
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
          className="notes-folders-popover-trigger"
          aria-label={t(NOTES_COPY.toggleSidebar)}
        >
          <span className="pane-action-label">{t(NOTES_COPY.sectionFolders)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false}
          align="start"
          sideOffset={6}
          className="notes-folders-popover"
        >
          <NotesSidebar
            {...sidebarProps}
            onNavigate={() => setFoldersPopoverOpen(false)}
          />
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
      const tabVaultId = session?.vaultId ?? parseNoteTabKey(item.key).vaultId
      return (
        <>
          <DropdownMenuItem
            icon="sparkles"
            shortcut={<Kbd size="sm" desktopOnly>A</Kbd>}
            disabled={isEditing}
            onSelect={() => {
              closeMenu()
              model.askAiForNote(item.key)
            }}
          >
            {t(NOTES_COPY.askAi)}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="history"
            onSelect={() => {
              closeMenu()
              model.historyDrawer.openForTab(item.key)
            }}
          >
            {t(NOTES_COPY.versionHistory)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="copy"
            onSelect={() => {
              closeMenu()
              void model.copyNotePath(note.path)
            }}
          >
            {t(NOTES_COPY.copyPath)}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="refresh-cw"
            disabled={isEditing}
            onSelect={() => {
              closeMenu()
              model.reloadNote(item.key)
            }}
          >
            {t(NOTES_COPY.reloadNote)}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="trash-2"
            danger
            disabled={model.deleting}
            onSelect={() => {
              closeMenu()
              model.requestDelete({ path: note.path, title: note.title, vaultId: tabVaultId })
            }}
          >
            {t(NOTES_COPY.delete)}
          </DropdownMenuItem>
        </>
      )
    },
    [
      model.activeTabKey,
      model.sessionsByPath,
      model.deleting,
      model.askAiForNote,
      model.historyDrawer,
      model.copyNotePath,
      model.reloadNote,
      model.requestDelete,
      t,
    ],
  )

  const autoSaveStatusLabel =
    activeSession?.editing === true
      ? activeSession.saveConflict
        ? t(NOTES_COPY.autoSaveConflict)
        : activeSession.saveError !== undefined
          ? t(NOTES_COPY.autoSaveFailed)
          : savingActive
            ? t(NOTES_COPY.autoSaveSaving)
            : model.activeIsDirty
              ? t(NOTES_COPY.autoSavePending)
              : activeSession.lastSavedAt !== undefined
                ? t(NOTES_COPY.autoSaveSaved)
                : null
      : null
  const autoSaveStatusToneClass =
    activeSession?.saveConflict === true
      ? ' is-warn'
      : activeSession?.saveError !== undefined
        ? ' is-err'
        : ''

  const tabStripTrailing =
    activeNoteTabKey !== '' && activeNote !== undefined ? (
      <div className="notes-tabstrip-actions">
        {activeSession?.editing ? (
          <>
            {autoSaveStatusLabel !== null ? (
              <span
                className={`notes-autosave-status${autoSaveStatusToneClass}`}
                role="status"
                aria-live="polite"
              >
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
            <NoteOutlinePopover
              key={activeNoteTabKey}
              headings={activeHeadings}
              documentTitle={activeNote.title}
              locale={model.locale}
              containerRef={activeReaderContainerRef}
              portalContainer={portalContainer}
              align="end"
            />
            <Button
              variant="secondary"
              size="sm"
              icon="edit"
              title={notesEditShortcutTitle(model.locale)}
              aria-label={t(NOTES_COPY.edit)}
              onClick={() => model.startEdit(activeNoteTabKey, 'body')}
            >
              <span className="pane-action-label">{t(NOTES_COPY.edit)}</span>
            </Button>
          </>
        )}
      </div>
    ) : null

  const renderNoteReaderPane = (tabKey: string, isActiveTab: boolean): ReactNode => {
    const session = model.sessionsByPath[tabKey]
    const parsedTab = parseNoteTabKey(tabKey)
    const notePath = session?.path ?? parsedTab.relPath
    const tabVaultId = session?.vaultId ?? parsedTab.vaultId
    const dirty = isNoteSessionDirty(session)
    return (
      <NoteReaderPane
        locale={model.locale}
        vaultId={tabVaultId}
        vaultLabels={model.vaultLabels}
        notePath={notePath}
        sessionKey={tabKey}
        activeNote={session?.note}
        noteLoading={session?.loading ?? false}
        noteError={session?.error}
        editing={session?.editing ?? false}
        isActiveTab={isActiveTab}
        draftContent={session?.draftContent ?? ''}
        isDirty={dirty}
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
        onSearchNotes={model.searchNotesForLink}
        onRewriteSelection={(request) => model.rewriteSelectionForNote(tabKey, request)}
        onDraftChange={(value) => model.setDraftContent(tabKey, value)}
        onSaveEdit={() => void model.saveEdit(tabKey)}
        onCompleteEdit={() => void model.completeEdit(tabKey)}
        onRetryRead={() => model.reloadNote(tabKey)}
        onReloadFromDisk={() => model.reloadNote(tabKey)}
        onLinkClick={(href, event) =>
          model.handleMarkdownLinkClick(tabKey, href, event)
        }
        resolveImage={model.getResolveImageForNote(tabKey)}
        onDownloadAsset={(assetPath, filename) =>
          model.downloadAsset(assetPath, filename, tabVaultId)
        }
        onUploadAsset={(file) => model.uploadAssetForNote(tabKey, file)}
        onStageRemoveAsset={(assetPath) => model.stageRemoveAssetForNote(tabKey, assetPath)}
        editorLoader={props.editorLoader}
      />
    )
  }

  const listTopbarActions = (
    <>
      <IconButton
        variant="ghost"
        size="sm"
        icon="refresh-cw"
        label={t(NOTES_COPY.refresh)}
        pending={model.refreshing}
        onClick={model.refresh}
      />
      <Button
        variant="secondary"
        size="sm"
        icon="notebook-pen"
        title={t(NOTES_COPY.openAssistantTitle)}
        aria-label={t(NOTES_COPY.openAssistantTitle)}
        onClick={model.openAssistant}
      >
        <span className="pane-action-label">{t(NOTES_COPY.openAssistant)}</span>
      </Button>
      <Button
        variant="primary"
        size="sm"
        icon="plus"
        title={notesNewNoteShortcutTitle(model.locale)}
        aria-label={t(NOTES_COPY.newNote)}
        pending={model.creating}
        disabled={model.creating}
        onClick={() => void model.createNote()}
      >
        <span className="pane-action-label">{t(NOTES_COPY.newNote)}</span>
      </Button>
    </>
  )

  const docNotePath = activeNote?.path ?? model.selectedPath
  const docNoteTitle = activeNote?.title ?? hostDocTabTitle ?? model.selectedPath
  const docVaultId = activeSession?.vaultId ?? model.activeVaultId
  const docEditing = activeSession?.editing === true

  const docTopbarActions = isMultiDocNoteTab ? (
    <>
      {docEditing ? (
        <>
          {autoSaveStatusLabel !== null ? (
            <span
              className={`notes-autosave-status${autoSaveStatusToneClass}`}
              role="status"
              aria-live="polite"
            >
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
          <Button
            variant="secondary"
            size="sm"
            icon="edit"
            title={notesEditShortcutTitle(model.locale)}
            aria-label={t(NOTES_COPY.edit)}
            disabled={activeNote === undefined}
            onClick={() => model.startEdit(activeNoteTabKey, 'body')}
          >
            <span className="pane-action-label">{t(NOTES_COPY.edit)}</span>
          </Button>
        </>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            variant="ghost"
            size="sm"
            icon="more-horizontal"
            label={t(NOTES_COPY.noteActions)}
          />
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent align="end" sideOffset={4}>
            {!docEditing ? (
              <DropdownMenuItem
                icon="sparkles"
                shortcut={<Kbd size="sm" desktopOnly>A</Kbd>}
                disabled={activeNote === undefined}
                onSelect={() => model.askAiForNote(activeNoteTabKey)}
              >
                {t(NOTES_COPY.askAi)}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              icon="history"
              disabled={activeNote === undefined}
              onSelect={() => model.historyDrawer.openForTab(activeNoteTabKey)}
            >
              {t(NOTES_COPY.versionHistory)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="copy"
              onSelect={() => void model.copyNotePath(docNotePath)}
            >
              {t(NOTES_COPY.copyPath)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="refresh-cw"
              onSelect={() => model.reloadNote(activeNoteTabKey)}
            >
              {t(NOTES_COPY.reloadNote)}
            </DropdownMenuItem>
            {!docEditing ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  icon="plus"
                  shortcut={<Kbd size="sm" desktopOnly>N</Kbd>}
                  disabled={model.creating}
                  onSelect={() => void model.createNote()}
                >
                  {t(NOTES_COPY.newNote)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  icon="notebook-pen"
                  onSelect={model.openAssistant}
                >
                  {t(NOTES_COPY.openAssistantTitle)}
                </DropdownMenuItem>
                <DropdownMenuItem
                  icon="book-open"
                  onSelect={model.selectAllNotes}
                >
                  {t(NOTES_COPY.allNotes)}
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="trash-2"
              danger
              disabled={activeNote === undefined || model.deleting}
              onSelect={() =>
                model.requestDelete({
                  path: docNotePath,
                  title: docNoteTitle,
                  vaultId: docVaultId,
                })
              }
            >
              {t(NOTES_COPY.delete)}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </>
  ) : null

  const stageBody = isMultiDocNoteTab ? (
    <div className="notes-stage-body">
      {renderNoteReaderPane(activeNoteTabKey, model.hostTabActive)}
    </div>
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
        action={
          <Button variant="secondary" size="sm" icon="refresh-cw" onClick={model.refresh}>
            {t(NOTES_COPY.retry)}
          </Button>
        }
      />
    </div>
  ) : model.indexError !== undefined && model.index === undefined ? (
    <div className="notes-stage-state">
      <Callout tone="err">
        <Stack gap="xs" align="start">
          <div className="break-word">{model.indexError}</div>
          <Button variant="secondary" size="xs" icon="rotate-cw" onClick={model.refresh}>
            {t(NOTES_COPY.retry)}
          </Button>
        </Stack>
      </Callout>
    </div>
  ) : isMultiDocListTab ? (
    <div className="notes-stage-body">
      <NoteStreamView
        locale={model.locale}
        folder={model.folder}
        totalNoteCount={model.totalNoteCount}
        scopedNoteCount={model.scopedNoteCount}
        notes={model.filteredNotes}
        tags={model.scopedTags}
        tagFilter={model.tagFilter}
        query={model.query}
        globalSearchMatchCount={model.globalSearchMatchCount}
        creating={model.creating}
        portalContainer={portalContainer}
        foldersTrigger={foldersPopover ?? undefined}
        onSelectTag={model.setTagFilter}
        onSelectFolder={model.selectFolder}
        onSelectAllNotes={model.selectAllNotes}
        onOpenNotePinned={model.openNotePinned}
        onResetFilters={model.resetFilters}
        onRescueSearchInAllNotes={model.rescueSearchInAllNotes}
        onCreateNote={() => void model.createNote()}
        onOpenAssistant={model.openAssistant}
      />
    </div>
  ) : (
    <div className="notes-stage-body">
      <KeepAliveBoundary active={activeNoteTabKey === ''}>
        <NoteStreamView
          locale={model.locale}
          folder={model.folder}
          totalNoteCount={model.totalNoteCount}
          scopedNoteCount={model.scopedNoteCount}
          notes={model.filteredNotes}
          tags={model.scopedTags}
          tagFilter={model.tagFilter}
          query={model.query}
          globalSearchMatchCount={model.globalSearchMatchCount}
          creating={model.creating}
          portalContainer={portalContainer}
          foldersTrigger={!showTabStrip ? foldersPopover : undefined}
          onSelectTag={model.setTagFilter}
          onSelectFolder={model.selectFolder}
          onSelectAllNotes={model.selectAllNotes}
          onOpenNotePinned={model.openNotePinned}
          onResetFilters={model.resetFilters}
          onRescueSearchInAllNotes={model.rescueSearchInAllNotes}
          onCreateNote={() => void model.createNote()}
          onOpenAssistant={model.openAssistant}
        />
      </KeepAliveBoundary>

      {model.keptAliveNotePaths.map((tabKey) => (
        <KeepAliveBoundary
          key={tabKey}
          active={tabKey === activeNoteTabKey}
        >
          {renderNoteReaderPane(tabKey, tabKey === activeNoteTabKey)}
        </KeepAliveBoundary>
      ))}
    </div>
  )

  return (
    <Screen
      layout="full-bleed"
      className="notes-screen"
      title={t(NOTES_COPY.screenTitle)}
      sidebar={sidebarContent}
      sidebarTitle={t(NOTES_COPY.screenTitle)}
      tabTitle={isMultiDocNoteTab ? hostDocTabTitle : undefined}
      tabIcon={isMultiDocNoteTab ? 'file-text' : isMultiDocListTab ? 'book-open' : undefined}
      tabTooltip={isMultiDocNoteTab ? model.selectedPath : undefined}
      tabDirty={isMultiDocNoteTab ? model.activeIsDirty : model.hasAnyDirtyTab}
      onBeforeTabClose={isMultiDocNoteTab ? model.handleBeforeHostTabClose : undefined}
      actions={isMultiDocNoteTab ? docTopbarActions : listTopbarActions}
    >
      <div ref={assignWorkspaceRef} className="notes-workspace">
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
              <div className="notes-tabstrip-leading">
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="book-open"
                  className="notes-list-tab-btn"
                  active={activeNoteTabKey === ''}
                  aria-pressed={activeNoteTabKey === ''}
                  label={
                    model.folder !== ''
                      ? `${t(NOTES_COPY.showNotesList)} · ${model.folder}`
                      : t(NOTES_COPY.showNotesList)
                  }
                  onClick={model.showListView}
                />
                {foldersPopover}
              </div>
            }
            trailing={tabStripTrailing}
          />
        ) : null}

        {!isMultiDocNoteTab && model.indexError !== undefined && model.index !== undefined ? (
          <div className="notes-inline-banner">
            <Callout tone="warn">
              <span className="break-word">{model.indexError}</span>
            </Callout>
          </div>
        ) : null}

        {stageBody}

        <ConfirmDialog
          open={model.pendingDelete !== null}
          onOpenChange={(open) => {
            if (!open) model.requestDelete(null)
          }}
          title={t(NOTES_COPY.confirmDeleteTitle)}
          description={
            model.pendingDelete !== null
              ? notesConfirmDeleteBody(
                  model.pendingDelete.title,
                  model.pendingDelete.path,
                  model.locale,
                )
              : ''
          }
          confirmText={t(NOTES_COPY.delete)}
          cancelText={t(NOTES_COPY.cancel)}
          danger
          pending={model.deleting || model.pendingDeleteAssets.status === 'loading'}
          inline={props.inlineDrawer}
          onConfirm={model.confirmDelete}
          onCancel={() => model.requestDelete(null)}
        >
          {model.pendingDeleteAssets.status === 'loading' ? (
            <div className="notes-delete-assets-box">
              <span className="notes-delete-assets-loading">
                {t(NOTES_COPY.checkingAttachments)}
              </span>
            </div>
          ) : model.pendingDeleteAssets.status === 'error' ? (
            <div className="notes-delete-assets-box">
              <span className="notes-delete-assets-note">
                {t(NOTES_COPY.checkingAttachmentsFailed)}
              </span>
            </div>
          ) : model.pendingDeleteAssets.status === 'ready' &&
            (model.pendingDeleteAssets.orphanAssets.length > 0 ||
              model.pendingDeleteAssets.sharedAssets.length > 0) ? (
            <div className="notes-delete-assets-box">
              {!model.pendingDeleteAssets.scanComplete ? (
                <span className="notes-delete-assets-note">
                  {t(NOTES_COPY.deleteOrphanScanIncomplete)}
                </span>
              ) : model.pendingDeleteAssets.orphanAssets.length > 0 ? (
                <>
                  <Checkbox
                    checked={model.deleteOrphanAssetsChecked}
                    onChange={model.setDeleteOrphanAssetsChecked}
                    disabled={model.deleting}
                    label={notesDeleteOrphanCheckboxLabel(
                      model.pendingDeleteAssets.orphanAssets.length,
                      model.locale,
                    )}
                  />
                  <div className="notes-delete-assets-list">
                    {model.pendingDeleteAssets.orphanAssets.slice(0, 5).map((item) => (
                      <span
                        key={item.path}
                        className="notes-delete-assets-item mono"
                        title={item.path}
                      >
                        {item.name}
                      </span>
                    ))}
                    {model.pendingDeleteAssets.orphanAssets.length > 5 ? (
                      <span className="notes-delete-assets-item">
                        {`+${model.pendingDeleteAssets.orphanAssets.length - 5}`}
                      </span>
                    ) : null}
                  </div>
                </>
              ) : null}
              {model.pendingDeleteAssets.sharedAssets.length > 0 ? (
                <span className="notes-delete-assets-note">
                  {notesDeleteSharedAssetsNotice(
                    model.pendingDeleteAssets.sharedAssets.length,
                    model.locale,
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
        </ConfirmDialog>

        <ConfirmDialog
          open={model.pendingClose !== null}
          onOpenChange={(open) => {
            if (!open) model.cancelPendingClose()
          }}
          title={t(NOTES_COPY.discardChangesTitle)}
          description={
            model.pendingClose !== null
              ? notesDiscardCloseTabsBody(model.pendingClose.dirtyCount, model.locale)
              : ''
          }
          confirmText={t(NOTES_COPY.discardChangesConfirm)}
          cancelText={t(NOTES_COPY.keepEditing)}
          danger
          inline={props.inlineDrawer}
          onConfirm={model.confirmPendingClose}
          onCancel={model.cancelPendingClose}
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
