/**
 * Full-screen Notes Library view (`screen:builtin:notes/library`):
 * - Unified `<Screen layout="full-bleed">` shell with topbar Refresh + Open Notes Assistant CTA;
 * - Single-layer `<ScreenToolbar>` with `SegmentedControl` (Captures / Documents) on the left
 *   and `SearchBox(variant="toolbar", size="sm")` on the right;
 * - Chronological Captures view with tag pills + `DetailDrawer`, and Documents view with
 *   `<MasterDetail>` folder tree + single-surface Markdown reader/editor;
 * - `<ConfirmDialog danger>` gating irreversible note deletion.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import type { ReactNode } from 'react'
import {
  Button,
  Callout,
  ConfirmDialog,
  LoadingState,
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  Stack,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { CapturesView } from './CapturesView.tsx'
import { DocsView } from './DocsView.tsx'
import {
  useNotesLibraryModel,
  type NotesLibraryScreenProps,
} from './useNotesLibraryModel.ts'
import type { NotesLibraryTab } from './models.ts'
import { NOTES_COPY, notesConfirmDeleteBody } from './copy.ts'

export type { NotesLibraryScreenProps }

export function NotesLibraryScreen(props: NotesLibraryScreenProps): ReactNode {
  const model = useNotesLibraryModel(props)
  const t = usePluginTranslator()

  const viewSegments = [
    { value: 'captures', label: t(NOTES_COPY.tabCaptures) },
    { value: 'docs', label: t(NOTES_COPY.tabDocs) },
  ]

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
  ) : model.tab === 'captures' ? (
    <CapturesView
      locale={model.locale}
      inlineDrawer={props.inlineDrawer}
      totalCaptureCount={model.index?.captures.length ?? 0}
      captures={model.filteredCaptures}
      tags={model.captureTags}
      tagFilter={model.tagFilter}
      query={model.query}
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
      onSelectTag={model.setTagFilter}
      onResetFilters={model.resetFilters}
      onSelectCapture={model.selectNote}
      onCloseDrawer={model.closeSelectedNote}
      onOpenAssistant={model.openAssistant}
      onStartEdit={model.startEdit}
      onCancelEdit={model.cancelEdit}
      onDraftChange={model.setDraftContent}
      onSaveEdit={() => void model.saveEdit()}
      onRetryRead={model.reloadActiveNote}
      onReloadFromDisk={model.reloadActiveNote}
      onRequestDelete={model.requestDelete}
      onLinkClick={model.handleMarkdownLinkClick}
    />
  ) : (
    <DocsView
      locale={model.locale}
      tree={model.filteredTree}
      recent={model.filteredRecent}
      totalTreeCount={model.index?.tree.length ?? 0}
      totalRecentCount={model.index?.recent.length ?? 0}
      query={model.query}
      collapsedDirs={model.collapsedDirs}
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
      onToggleDir={model.toggleDir}
      onSelectNote={model.selectNote}
      onBackToList={model.closeSelectedNote}
      onResetFilters={model.resetFilters}
      onOpenAssistant={model.openAssistant}
      onStartEdit={model.startEdit}
      onCancelEdit={model.cancelEdit}
      onDraftChange={model.setDraftContent}
      onSaveEdit={() => void model.saveEdit()}
      onRetryRead={model.reloadActiveNote}
      onReloadFromDisk={model.reloadActiveNote}
      onRequestDelete={model.requestDelete}
      onLinkClick={model.handleMarkdownLinkClick}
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
          <SegmentedControl
            size="sm"
            aria-label={t(NOTES_COPY.viewSwitchLabel)}
            value={model.tab}
            items={viewSegments}
            onValueChange={(next) => model.setTab(next as NotesLibraryTab)}
          />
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
    </Screen>
  )
}
