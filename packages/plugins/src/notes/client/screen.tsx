/**
 * Full-screen unified Notes Library view (`screen:builtin:notes/library`):
 * - Unified `<Screen layout="full-bleed">` + `<MasterDetail masterWidth={250}>` shell;
 * - Topbar actions: Refresh (`secondary`, `sm`) + Open Notes Assistant (`primary`, `sm`, rightmost);
 * - Single-layer `<ScreenToolbar>`: narrow-only Folders toggle + clickable scope breadcrumb
 *   with live count on the left, `SearchBox(variant="toolbar", size="sm")` on the right;
 * - Left sidebar (`NotesSidebar`): All Notes + unified Vault folder tree (`inbox/`, `topics/`, etc.);
 * - Right main stage: Mode A (`NoteStreamView` card stream) when `selectedPath === ''`,
 *   Mode B (`NoteReaderPane` reader/editor) when `selectedPath !== ''` — zero `DetailDrawer`;
 * - `<ConfirmDialog danger>` gating both permanent deletion and unsaved-draft navigation.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import type { ReactNode } from 'react'
import {
  Button,
  Callout,
  ConfirmDialog,
  LoadingState,
  MasterDetail,
  Screen,
  ScreenToolbar,
  SearchBox,
  Stack,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { NotesSidebar } from './NotesSidebar.tsx'
import { NoteStreamView } from './NoteStreamView.tsx'
import { NoteReaderPane } from './NoteReaderPane.tsx'
import {
  useNotesLibraryModel,
  type NotesLibraryScreenProps,
} from './useNotesLibraryModel.ts'
import { splitFolderSegments } from './models.ts'
import { NOTES_COPY, notesConfirmDeleteBody } from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const t = usePluginTranslator()
  const folderSegments = splitFolderSegments(model.folder)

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
    <MasterDetail
      className="notes-master-detail"
      masterWidth={250}
      masterLabel={t(NOTES_COPY.masterLabel)}
      detailLabel={t(NOTES_COPY.detailLabel)}
      mobilePane={model.mobileNavOpen ? 'master' : 'detail'}
      masterClassName="notes-sidebar"
      detailClassName="notes-detail-pane"
      master={
        <NotesSidebar
          locale={model.locale}
          tree={model.filteredTree}
          totalNoteCount={model.totalNoteCount}
          folder={model.folder}
          selectedPath={model.selectedPath}
          query={model.query}
          collapsedDirs={model.collapsedDirs}
          onSelectAllNotes={model.selectAllNotes}
          onToggleDir={model.toggleDir}
          onSelectFolder={model.selectFolder}
          onSelectNote={model.selectNote}
          onResetFilters={model.resetFilters}
        />
      }
      detail={
        model.selectedPath === '' ? (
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
            onResetFilters={model.resetFilters}
            onRescueSearchInAllNotes={model.rescueSearchInAllNotes}
            onOpenAssistant={model.openAssistant}
          />
        ) : (
          <NoteReaderPane
            locale={model.locale}
            activeFolder={model.folder}
            selectedPath={model.selectedPath}
            activeNote={model.activeNote}
            noteLoading={model.noteLoading}
            noteError={model.noteError}
            editing={model.editing}
            draftContent={model.draftContent}
            isDirty={model.isDirty}
            saving={model.saving}
            saveConflict={model.saveConflict}
            saveError={model.saveError}
            deleting={model.deleting}
            onBackToStream={model.closeSelectedNote}
            onSelectFolder={model.selectFolder}
            onStartEdit={model.startEdit}
            onCancelEdit={model.cancelEdit}
            onDraftChange={model.setDraftContent}
            onSaveEdit={() => void model.saveEdit()}
            onRetryRead={model.reloadActiveNote}
            onReloadFromDisk={model.reloadActiveNote}
            onRequestDelete={model.requestDelete}
            onLinkClick={model.handleMarkdownLinkClick}
            editorLoader={props.editorLoader}
          />
        )
      }
    />
  )

  return (
    <Screen
      layout="full-bleed"
      className="notes-screen"
      title={t(NOTES_COPY.screenTitle)}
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
      toolbar={
        <ScreenToolbar
          label={t(NOTES_COPY.screenTitle)}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={model.query}
              onChange={model.setQuery}
              placeholder={t(NOTES_COPY.searchPlaceholder)}
              ariaLabel={t(NOTES_COPY.searchPlaceholder)}
            />
          }
        >
          <div className="notes-toolbar-left">
            <Button
              variant="secondary"
              size="sm"
              icon={model.mobileNavOpen ? 'x' : 'list-tree'}
              className="notes-mobile-nav-toggle"
              aria-pressed={model.mobileNavOpen}
              aria-label={t(NOTES_COPY.toggleSidebar)}
              onClick={model.toggleMobileNav}
            >
              {t(NOTES_COPY.sectionFolders)}
            </Button>
            <nav
              className="notes-breadcrumb"
              aria-label={t(NOTES_COPY.scopeBreadcrumbLabel)}
            >
              <button
                type="button"
                className={`notes-breadcrumb-btn${folderSegments.length === 0 ? ' is-current' : ''}`}
                aria-current={folderSegments.length === 0 ? 'location' : undefined}
                onClick={model.selectAllNotes}
              >
                {t(NOTES_COPY.allNotes)}
              </button>
              {folderSegments.map((seg, idx) => {
                const isLast = idx === folderSegments.length - 1
                return (
                  <span key={seg.path} className="notes-breadcrumb-seg">
                    <span className="notes-breadcrumb-sep" aria-hidden="true">
                      /
                    </span>
                    <button
                      type="button"
                      className={`notes-breadcrumb-btn${isLast ? ' is-current' : ''}`}
                      aria-current={isLast ? 'location' : undefined}
                      onClick={() => model.selectFolder(seg.path)}
                    >
                      {seg.label}
                    </button>
                  </span>
                )
              })}
              {model.index !== undefined ? (
                <span className="notes-scope-count tabular-nums">
                  {model.filteredNotes.length}
                </span>
              ) : null}
            </nav>
          </div>
        </ScreenToolbar>
      }
    >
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
            ? notesConfirmDeleteBody(model.pendingDelete.title, model.pendingDelete.path, model.locale)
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
        open={model.hasPendingNavigation}
        onOpenChange={(open) => {
          if (!open) model.cancelPendingNavigation()
        }}
        title={t(NOTES_COPY.discardChangesTitle)}
        description={t(NOTES_COPY.discardChangesBody)}
        confirmText={t(NOTES_COPY.discardChangesConfirm)}
        cancelText={t(NOTES_COPY.keepEditing)}
        danger
        inline={props.inlineDrawer}
        onConfirm={model.confirmPendingNavigation}
        onCancel={model.cancelPendingNavigation}
      />
    </Screen>
  )
}
