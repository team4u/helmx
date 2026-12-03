/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`):
 * - `<Screen layout="full-bleed" sidebar={...} sidebarTitle={...}>` Portal takeover
 *   eliminating the triple sidebar (zero `<ScreenToolbar>`, zero `<MasterDetail>`);
 * - Split-pane / standalone fallback (`!useScreenSidebarHosted().hosted`): renders a
 *   compact "Folders" `<Popover>` trigger inside the top `36px` `<TabStrip>` row,
 *   reusing `NotesSidebar` without stealing the primary host sidebar;
 * - Top `36px` `<TabStrip variant="panel">`: fixed `__list__` tab + dynamic preview/pinned
 *   note tabs, with compact `size="sm"` Edit/Cancel/Save/Delete controls in `trailing`;
 * - Bounded React `<Activity>` keep-alive preserving open editor state, unsaved drafts,
 *   and Milkdown Undo/Redo history across tab switches without confirm-dialog friction;
 * - `<ConfirmDialog danger>` gating permanent deletion and closing dirty tabs.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { Activity, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  Callout,
  ConfirmDialog,
  LoadingState,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  Screen,
  Stack,
  TabStrip,
  useScreenSidebarHosted,
  type TabStripLabels,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { NotesSidebar } from './NotesSidebar.tsx'
import { NoteStreamView } from './NoteStreamView.tsx'
import { NoteReaderPane } from './NoteReaderPane.tsx'
import {
  isNoteSessionDirty,
  useNotesLibraryModel,
  type NotesLibraryScreenProps,
} from './useNotesLibraryModel.ts'
import { NOTES_LIST_TAB_KEY } from './models.ts'
import {
  NOTES_COPY,
  notesConfirmDeleteBody,
  notesDiscardCloseTabsBody,
  notesOpenTabsCountLabel,
} from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const t = usePluginTranslator()
  const { hosted: sidebarHosted } = useScreenSidebarHosted()
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)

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
    tree: model.filteredTree,
    totalNoteCount: model.totalNoteCount,
    folder: model.folder,
    selectedPath: model.selectedPath,
    query: model.query,
    collapsedDirs: model.collapsedDirs,
    onQueryChange: model.setQuery,
    onSelectAllNotes: model.selectAllNotes,
    onToggleDir: model.toggleDir,
    onSelectFolder: model.selectFolder,
    onSelectNote: model.selectNote,
    onOpenNotePinned: model.openNotePinned,
    onResetFilters: model.resetFilters,
  }

  const sidebarContent = <NotesSidebar {...sidebarProps} />

  const activeNotePath = model.selectedPath
  const activeSession = model.activeSession
  const activeNote = activeSession?.note
  const savingActive = activeNotePath !== '' && model.savingPath === activeNotePath

  const tabStripTrailing =
    activeNotePath !== '' && activeNote !== undefined ? (
      <div className="notes-tabstrip-actions">
        {activeSession?.editing ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={savingActive}
              onClick={() => model.cancelEdit(activeNotePath)}
            >
              {t(NOTES_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="save"
              disabled={!model.activeIsDirty || savingActive}
              pending={savingActive}
              onClick={() => void model.saveEdit(activeNotePath)}
            >
              {t(NOTES_COPY.save)}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              size="sm"
              icon="edit"
              onClick={() => model.startEdit(activeNotePath)}
            >
              {t(NOTES_COPY.edit)}
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              disabled={model.deleting}
              pending={model.deleting}
              onClick={() =>
                model.requestDelete({ path: activeNote.path, title: activeNote.title })
              }
            >
              {t(NOTES_COPY.delete)}
            </Button>
          </>
        )}
      </div>
    ) : null

  const stageBody = model.initialLoading ? (
    <div className="notes-stage-state">
      <LoadingState label={t(NOTES_COPY.loadingIndex)} />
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
  ) : (
    <div className="notes-stage-body">
      <Activity mode={model.activeTabKey === NOTES_LIST_TAB_KEY ? 'visible' : 'hidden'}>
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
          onSelectTag={model.setTagFilter}
          onSelectFolder={model.selectFolder}
          onSelectAllNotes={model.selectAllNotes}
          onSelectNote={model.selectNote}
          onOpenNotePinned={model.openNotePinned}
          onResetFilters={model.resetFilters}
          onRescueSearchInAllNotes={model.rescueSearchInAllNotes}
          onOpenAssistant={model.openAssistant}
        />
      </Activity>

      {model.keptAliveNotePaths.map((notePath) => {
        const session = model.sessionsByPath[notePath]
        const dirty = isNoteSessionDirty(session)
        return (
          <Activity
            key={notePath}
            mode={notePath === activeNotePath ? 'visible' : 'hidden'}
          >
            <NoteReaderPane
              locale={model.locale}
              notePath={notePath}
              activeNote={session?.note}
              noteLoading={session?.loading ?? false}
              noteError={session?.error}
              editing={session?.editing ?? false}
              draftContent={session?.draftContent ?? ''}
              isDirty={dirty}
              saving={model.savingPath === notePath}
              saveConflict={session?.saveConflict ?? false}
              saveError={session?.saveError}
              onSelectFolder={model.selectFolder}
              onDraftChange={(value) => model.setDraftContent(notePath, value)}
              onSaveEdit={() => void model.saveEdit(notePath)}
              onRetryRead={() => model.reloadNote(notePath)}
              onReloadFromDisk={() => model.reloadNote(notePath)}
              onLinkClick={(href, event) =>
                model.handleMarkdownLinkClick(notePath, href, event)
              }
              resolveImage={model.getResolveImageForNote(notePath)}
              onDownloadAsset={model.downloadAsset}
              onUploadAsset={(file) => model.uploadAssetForNote(notePath, file)}
              registerEditorCleanup={model.getRegisterEditorCleanup(notePath)}
              editorLoader={props.editorLoader}
            />
          </Activity>
        )
      })}
    </div>
  )

  return (
    <Screen
      layout="full-bleed"
      className="notes-screen"
      title={t(NOTES_COPY.screenTitle)}
      sidebar={sidebarContent}
      sidebarTitle={t(NOTES_COPY.screenTitle)}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            icon="refresh-cw"
            pending={model.refreshing}
            title={t(NOTES_COPY.refresh)}
            aria-label={t(NOTES_COPY.refresh)}
            onClick={model.refresh}
          >
            <span className="pane-action-label">{t(NOTES_COPY.refresh)}</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="notebook-pen"
            title={t(NOTES_COPY.openAssistant)}
            aria-label={t(NOTES_COPY.openAssistant)}
            onClick={model.openAssistant}
          >
            <span className="pane-action-label">{t(NOTES_COPY.openAssistant)}</span>
          </Button>
        </>
      }
    >
      <div ref={setPortalContainer} className="notes-workspace">
        <div className="notes-tabstrip-row">
          {!sidebarHosted ? (
            <div className="notes-folders-popover-slot">
              <Popover open={foldersPopoverOpen} onOpenChange={setFoldersPopoverOpen}>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="list-tree"
                    className="notes-folders-popover-trigger"
                    aria-label={t(NOTES_COPY.toggleSidebar)}
                  >
                    {t(NOTES_COPY.sectionFolders)}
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
            </div>
          ) : null}

          <TabStrip
            variant="panel"
            className="notes-tabstrip"
            ariaLabel={t(NOTES_COPY.tabStripLabel)}
            items={model.tabItems}
            activeKey={model.activeTabKey}
            onActivate={model.activateTabByKey}
            onPin={model.pinTabByKey}
            onClose={model.requestCloseTab}
            onCloseOthers={model.requestCloseOtherTabs}
            onCloseToRight={model.requestCloseTabsToRight}
            onCloseAll={model.requestCloseAllTabs}
            labels={tabStripLabels}
            trailing={tabStripTrailing}
          />
        </div>

        {model.indexError !== undefined && model.index !== undefined ? (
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
          inline={props.inlineDrawer}
          onConfirm={model.confirmDelete}
          onCancel={() => model.requestDelete(null)}
        />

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
      </div>
    </Screen>
  )
}
