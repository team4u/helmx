/**
 * Unified Vault navigation sidebar (`NotesSidebar`):
 * - Fixed top entry: "All Notes" with total note count (`tabular-nums`);
 * - Unified "Folders" tree covering all visible folders (`inbox/`, `topics/`, `projects/`, etc.);
 * - Tree click ergonomics: every directory renders TWO sibling `<button>` controls
 *   (independent 24x24px chevron expand/collapse button + directory label select+auto-expand
 *   button — never nested `<button>`).
 * - Roving `ArrowUp`/`ArrowDown`/`Home`/`End` navigation via `@helmx/ui` `useArrowItemNavigation`,
 *   plus `ArrowLeft`/`ArrowRight` collapse/expand on directory rows.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { KeyboardEvent, ReactNode } from 'react'
import { Button, EmptyState, HelmxIcon, useArrowItemNavigation } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { NoteTreeNode } from './models.ts'
import { NOTES_COPY, notesToggleFolderLabel } from './copy.ts'

export interface NotesSidebarProps {
  locale: HelmxLocale
  tree: readonly NoteTreeNode[]
  totalNoteCount: number
  folder: string
  selectedPath: string
  query: string
  collapsedDirs: ReadonlySet<string>
  onSelectAllNotes: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onResetFilters: () => void
}

function renderTreeNodes(
  nodes: readonly NoteTreeNode[],
  depth: number,
  locale: HelmxLocale,
  collapsedDirs: ReadonlySet<string>,
  activeFolder: string,
  selectedPath: string,
  onToggleDir: (dirPath: string) => void,
  onSelectFolder: (dirPath: string) => void,
  onSelectNote: (notePath: string) => void,
): ReactNode {
  return nodes.map((node) => {
    const indentPx = 4 + depth * 14
    if (node.kind === 'dir') {
      const expanded = !collapsedDirs.has(node.path)
      const dirSelected = activeFolder === node.path && selectedPath === ''
      const handleDirKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
        if (e.altKey || e.ctrlKey || e.metaKey) return
        if (e.key === 'ArrowRight' && !expanded) {
          e.preventDefault()
          onToggleDir(node.path)
        } else if (e.key === 'ArrowLeft' && expanded) {
          e.preventDefault()
          onToggleDir(node.path)
        }
      }
      return (
        <div key={node.path} className="notes-tree-branch">
          <div
            className={`notes-tree-dir-row${dirSelected ? ' is-selected' : ''}`}
            style={{ paddingLeft: `${indentPx}px` }}
          >
            <button
              type="button"
              className="notes-tree-chevron"
              aria-expanded={expanded}
              aria-label={notesToggleFolderLabel(node.name, expanded, locale)}
              onClick={() => onToggleDir(node.path)}
            >
              <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
            </button>
            <button
              type="button"
              className="notes-tree-row notes-nav-item notes-tree-dir-btn"
              aria-current={dirSelected ? 'page' : undefined}
              title={node.path}
              onClick={() => onSelectFolder(node.path)}
              onKeyDown={handleDirKeyDown}
            >
              <HelmxIcon name={expanded ? 'folder-open' : 'folder'} size={13} />
              <span className="notes-tree-label">{node.name}</span>
              {node.count !== undefined ? (
                <span className="notes-tree-count tabular-nums">{node.count}</span>
              ) : null}
            </button>
          </div>
          {expanded && node.children !== undefined
            ? renderTreeNodes(
                node.children,
                depth + 1,
                locale,
                collapsedDirs,
                activeFolder,
                selectedPath,
                onToggleDir,
                onSelectFolder,
                onSelectNote,
              )
            : null}
        </div>
      )
    }

    const fileSelected = node.path === selectedPath
    return (
      <button
        key={node.path}
        type="button"
        className={`notes-tree-row notes-nav-item notes-tree-file${fileSelected ? ' is-selected' : ''}`}
        aria-current={fileSelected ? 'page' : undefined}
        style={{ paddingLeft: `${indentPx + 24}px` }}
        title={node.path}
        onClick={() => onSelectNote(node.path)}
      >
        <HelmxIcon name="file-text" size={13} />
        <span className="notes-tree-label">{node.title ?? node.name}</span>
      </button>
    )
  })
}

export function NotesSidebar({
  locale,
  tree,
  totalNoteCount,
  folder,
  selectedPath,
  query,
  collapsedDirs,
  onSelectAllNotes,
  onToggleDir,
  onSelectFolder,
  onSelectNote,
  onResetFilters,
}: NotesSidebarProps): ReactNode {
  const t = usePluginTranslator()
  const allNotesSelected = folder === '' && selectedPath === ''
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-nav-item',
    orientation: 'vertical',
    roving: true,
  })

  return (
    <div
      ref={nav.containerRef}
      className="notes-sidebar-scroll"
      role="navigation"
      aria-label={t(NOTES_COPY.masterLabel)}
      onKeyDown={nav.onKeyDown}
      onFocusCapture={nav.onFocusCapture}
    >
      <div className="notes-sidebar-top">
        <button
          type="button"
          className={`notes-tree-row notes-nav-item notes-all-notes-btn${allNotesSelected ? ' is-selected' : ''}`}
          aria-current={allNotesSelected ? 'page' : undefined}
          onClick={onSelectAllNotes}
        >
          <HelmxIcon name="book-open" size={13} />
          <span className="notes-tree-label">{t(NOTES_COPY.allNotes)}</span>
          <span className="notes-tree-count tabular-nums">{totalNoteCount}</span>
        </button>
      </div>

      {totalNoteCount === 0 ? (
        <EmptyState
          compact
          icon="book-open"
          title={t(NOTES_COPY.emptyVaultTitle)}
          hint={t(NOTES_COPY.emptyVaultHint)}
        />
      ) : tree.length === 0 ? (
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
        <div className="notes-sidebar-group">
          <div className="notes-sidebar-heading">{t(NOTES_COPY.sectionFolders)}</div>
          {renderTreeNodes(
            tree,
            0,
            locale,
            collapsedDirs,
            folder,
            selectedPath,
            onToggleDir,
            onSelectFolder,
            onSelectNote,
          )}
        </div>
      )}
    </div>
  )
}
