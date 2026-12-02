/**
 * Documents library view (`DocsView`): `<MasterDetail>` with collapsible folder
 * tree + recent notes sidebar on the left and a single-surface Markdown reader /
 * editor on the right (`@container (max-width: 680px)` auto-collapses to mobile pane).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useMemo, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  MasterDetail,
  MonoId,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  collectVisibleFilePaths,
  formatNoteTimestamp,
  type NoteReadResult,
  type NoteSummary,
  type NoteTreeNode,
} from './models.ts'
import type { PendingDeleteTarget } from './useNotesLibraryModel.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NOTES_COPY } from './copy.ts'

export interface DocsViewProps {
  locale: HelmxLocale
  tree: readonly NoteTreeNode[]
  recent: readonly NoteSummary[]
  totalTreeCount: number
  totalRecentCount: number
  query: string
  collapsedDirs: ReadonlySet<string>
  selectedPath: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  deleting: boolean
  onToggleDir: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onBackToList: () => void
  onResetFilters: () => void
  onOpenAssistant: () => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSaveEdit: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onRequestDelete: (target: PendingDeleteTarget) => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

function renderTreeNodes(
  nodes: readonly NoteTreeNode[],
  depth: number,
  collapsedDirs: ReadonlySet<string>,
  selectedPath: string,
  onToggleDir: (dirPath: string) => void,
  onSelectNote: (notePath: string) => void,
): ReactNode {
  return nodes.map((node) => {
    const indentPx = 8 + depth * 14
    if (node.kind === 'dir') {
      const expanded = !collapsedDirs.has(node.path)
      return (
        <div key={node.path} className="notes-tree-branch">
          <button
            type="button"
            className="notes-tree-row notes-tree-dir"
            aria-expanded={expanded}
            style={{ paddingLeft: `${indentPx}px` }}
            onClick={() => onToggleDir(node.path)}
          >
            <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
            <HelmxIcon name={expanded ? 'folder-open' : 'folder'} size={13} />
            <span className="notes-tree-label">{node.name}</span>
            {node.count !== undefined ? (
              <span className="notes-tree-count tabular-nums">{node.count}</span>
            ) : null}
          </button>
          {expanded && node.children !== undefined
            ? renderTreeNodes(
                node.children,
                depth + 1,
                collapsedDirs,
                selectedPath,
                onToggleDir,
                onSelectNote,
              )
            : null}
        </div>
      )
    }

    const selected = node.path === selectedPath
    return (
      <button
        key={node.path}
        type="button"
        role="option"
        aria-selected={selected}
        className={`notes-tree-row notes-tree-file${selected ? ' is-selected' : ''}`}
        style={{ paddingLeft: `${indentPx + 14}px` }}
        title={node.path}
        onClick={() => onSelectNote(node.path)}
      >
        <HelmxIcon name="file-text" size={13} />
        <span className="notes-tree-label">{node.title ?? node.name}</span>
      </button>
    )
  })
}

export function DocsView({
  locale,
  tree,
  recent,
  totalTreeCount,
  totalRecentCount,
  query,
  collapsedDirs,
  selectedPath,
  activeNote,
  noteLoading,
  noteError,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  deleting,
  onToggleDir,
  onSelectNote,
  onBackToList,
  onResetFilters,
  onOpenAssistant,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSaveEdit,
  onRetryRead,
  onReloadFromDisk,
  onRequestDelete,
  onLinkClick,
}: DocsViewProps): ReactNode {
  const t = usePluginTranslator()
  const hasAnyNotes = totalTreeCount > 0 || totalRecentCount > 0
  const hasMatches = tree.length > 0 || recent.length > 0

  const navOrderPaths = useMemo(() => {
    const ordered: string[] = []
    const seen = new Set<string>()
    for (const p of collectVisibleFilePaths(tree, collapsedDirs)) {
      if (!seen.has(p)) {
        seen.add(p)
        ordered.push(p)
      }
    }
    for (const item of recent.slice(0, 12)) {
      if (!seen.has(item.path)) {
        seen.add(item.path)
        ordered.push(item.path)
      }
    }
    return ordered
  }, [tree, collapsedDirs, recent])

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (navOrderPaths.length === 0) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const idx = selectedPath !== '' ? navOrderPaths.indexOf(selectedPath) : -1
    const nextIdx =
      e.key === 'ArrowDown'
        ? Math.min(navOrderPaths.length - 1, idx < 0 ? 0 : idx + 1)
        : Math.max(0, idx <= 0 ? 0 : idx - 1)
    const nextPath = navOrderPaths[nextIdx]
    if (nextPath !== undefined) onSelectNote(nextPath)
  }

  const recentSlice = recent.slice(0, 12)
  const detailTime =
    activeNote !== undefined
      ? formatNoteTimestamp(activeNote.capturedAt, activeNote.modifiedAt, locale)
      : ''

  return (
    <MasterDetail
      className="notes-master-detail"
      masterWidth={280}
      masterLabel={t(NOTES_COPY.masterLabel)}
      detailLabel={t(NOTES_COPY.detailLabel)}
      mobilePane={selectedPath !== '' ? 'detail' : 'master'}
      masterClassName="notes-sidebar"
      detailClassName="notes-detail-pane"
      master={
        <div
          className="notes-sidebar-scroll"
          role="listbox"
          aria-label={t(NOTES_COPY.masterLabel)}
          tabIndex={0}
          onKeyDown={handleTreeKeyDown}
        >
          {!hasAnyNotes ? (
            <EmptyState
              compact
              icon="book-open"
              title={t(NOTES_COPY.emptyDocsTitle)}
              hint={t(NOTES_COPY.emptyDocsHint)}
            />
          ) : !hasMatches ? (
            <EmptyState
              compact
              icon="search"
              title={t(NOTES_COPY.emptyFilterTitle)}
              action={
                query.trim() !== '' ? (
                  <Button variant="secondary" size="xs" onClick={onResetFilters}>
                    {t(NOTES_COPY.resetFilters)}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              {tree.length > 0 ? (
                <div className="notes-sidebar-group">
                  <div className="notes-sidebar-heading">{t(NOTES_COPY.sectionFolders)}</div>
                  {renderTreeNodes(tree, 0, collapsedDirs, selectedPath, onToggleDir, onSelectNote)}
                </div>
              ) : null}

              {recentSlice.length > 0 ? (
                <div className="notes-sidebar-group">
                  <div className="notes-sidebar-heading">{t(NOTES_COPY.sectionRecent)}</div>
                  {recentSlice.map((item) => {
                    const selected = item.path === selectedPath
                    return (
                      <button
                        key={`recent:${item.path}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`notes-tree-row notes-recent-row${selected ? ' is-selected' : ''}`}
                        title={item.path}
                        onClick={() => onSelectNote(item.path)}
                      >
                        <HelmxIcon name={item.isCapture ? 'notebook-pen' : 'file-text'} size={13} />
                        <span className="notes-recent-text">
                          <span className="notes-tree-label">{item.title}</span>
                          <span className="notes-recent-path mono">{item.path}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </>
          )}
        </div>
      }
      detail={
        selectedPath === '' ? (
          <div className="notes-detail-empty">
            <EmptyState
              prominent
              icon="book-open"
              title={hasAnyNotes ? t(NOTES_COPY.selectNoteTitle) : t(NOTES_COPY.emptyDocsTitle)}
              hint={hasAnyNotes ? t(NOTES_COPY.selectNoteHint) : t(NOTES_COPY.emptyDocsHint)}
              action={
                !hasAnyNotes ? (
                  <Button variant="secondary" size="sm" icon="notebook-pen" onClick={onOpenAssistant}>
                    {t(NOTES_COPY.openAssistant)}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="notes-detail-surface">
            <div className="notes-detail-head">
              <div className="notes-detail-head-main">
                <Button
                  variant="ghost"
                  size="sm"
                  icon="arrow-left"
                  className="notes-mobile-back"
                  onClick={onBackToList}
                >
                  {t(NOTES_COPY.backToList)}
                </Button>
                <div className="notes-detail-title-wrap">
                  <div className="notes-detail-title">{activeNote?.title ?? selectedPath}</div>
                  <div className="notes-detail-sub">
                    <MonoId value={selectedPath} />
                    {detailTime !== '' ? (
                      <span className="notes-detail-time tabular-nums">{detailTime}</span>
                    ) : null}
                  </div>
                </div>
              </div>
              {activeNote !== undefined ? (
                <div className="notes-detail-actions">
                  {editing ? (
                    <>
                      <Button variant="ghost" size="sm" disabled={saving} onClick={onCancelEdit}>
                        {t(NOTES_COPY.cancel)}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        icon="save"
                        disabled={!isDirty || saving}
                        pending={saving}
                        onClick={onSaveEdit}
                      >
                        {t(NOTES_COPY.save)}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="secondary" size="sm" icon="edit" onClick={onStartEdit}>
                        {t(NOTES_COPY.edit)}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        icon="trash-2"
                        disabled={deleting}
                        pending={deleting}
                        onClick={() => onRequestDelete({ path: activeNote.path, title: activeNote.title })}
                      >
                        {t(NOTES_COPY.delete)}
                      </Button>
                    </>
                  )}
                </div>
              ) : null}
            </div>

            {activeNote !== undefined && activeNote.tags.length > 0 && !editing ? (
              <div className="notes-detail-tags">
                {activeNote.tags.map((tag) => (
                  <Badge key={tag} tone="neutral">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : null}

            <div className="notes-detail-body">
              <NoteBodySurface
                note={activeNote}
                loading={noteLoading}
                error={noteError}
                editing={editing}
                draftContent={draftContent}
                isDirty={isDirty}
                saving={saving}
                saveConflict={saveConflict}
                saveError={saveError}
                onDraftChange={onDraftChange}
                onSave={onSaveEdit}
                onRetryRead={onRetryRead}
                onReloadFromDisk={onReloadFromDisk}
                onLinkClick={onLinkClick}
              />
            </div>
          </div>
        )
      }
    />
  )
}
