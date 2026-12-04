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
  Checkbox,
  ConfirmDialog,
  IconButton,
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
  notesDeleteOrphanCheckboxLabel,
  notesDeleteSharedAssetsNotice,
  notesDiscardCloseTabsBody,
  notesOpenTabsCountLabel,
  notesSaveShortcutTitle,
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
    expandedDirs: model.expandedDirs,
    onQueryChange: model.setQuery,
    onSelectAllNotes: model.selectAllNotes,
    onToggleDir: model.toggleDir,
    onSelectFolder: model.selectFolder,
    onSelectNote: model.selectNote,
    onOpenNotePinned: model.openNotePinned,
    onResetFilters: model.resetFilters,
  }

  const sidebarContent = <NotesSidebar {...sidebarProps} />

  const showTabStrip = model.tabItems.length > 1
  const activeNotePath = model.selectedPath
  const activeSession = model.activeSession
  const activeNote = activeSession?.note
  const savingActive = activeNotePath !== '' && model.savingPath === activeNotePath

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
  ) : null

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
              title={notesSaveShortcutTitle(model.locale)}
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
              variant="ghost"
              size="sm"
              icon="sparkles"
              title={t(NOTES_COPY.askAiTitle)}
              aria-label={t(NOTES_COPY.askAiTitle)}
              onClick={() => model.askAiForNote(activeNotePath)}
            >
              {t(NOTES_COPY.askAi)}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon="edit"
              onClick={() => model.startEdit(activeNotePath)}
            >
              {t(NOTES_COPY.edit)}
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
          portalContainer={portalContainer}
          foldersTrigger={!showTabStrip ? foldersPopover : undefined}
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
              deleting={model.deleting}
              draftContent={session?.draftContent ?? ''}
              isDirty={dirty}
              saving={model.savingPath === notePath}
              saveConflict={session?.saveConflict ?? false}
              saveError={session?.saveError}
              portalContainer={portalContainer}
              onSelectFolder={model.selectFolder}
              onSelectTag={model.selectTagFromNote}
              onAskAi={model.askAiForNote}
              onCopyPath={(p) => void model.copyNotePath(p)}
              onRequestDelete={model.requestDelete}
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
              onStageRemoveAsset={(assetPath) => model.stageRemoveAssetForNote(notePath, assetPath)}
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
          <IconButton
            variant="ghost"
            size="sm"
            icon="refresh-cw"
            label={t(NOTES_COPY.refresh)}
            pending={model.refreshing}
            onClick={model.refresh}
          />
          <Button
            variant="primary"
            size="sm"
            icon="notebook-pen"
            title={t(NOTES_COPY.openAssistantTitle)}
            aria-label={t(NOTES_COPY.openAssistantTitle)}
            onClick={model.openAssistant}
          >
            <span className="pane-action-label">{t(NOTES_COPY.openAssistant)}</span>
          </Button>
        </>
      }
    >
      <div ref={setPortalContainer} className="notes-workspace">
        {showTabStrip ? (
          <div className="notes-tabstrip-row">
            {foldersPopover !== null ? (
              <div className="notes-folders-popover-slot">{foldersPopover}</div>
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
        ) : null}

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
      </div>
    </Screen>
  )
}
