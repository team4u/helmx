/**
 * Unified Vault navigation sidebar (`NotesSidebar`):
 * - Top subtle `<SearchBox surface="subtle" size="sm" />` filtering both tree and stream;
 * - Fixed top entry: "All Notes" with total note count (`tabular-nums`);
 * - Unified "Folders" tree covering all visible folders (`inbox/`, `topics/`, `projects/`, etc.)
 *   with compact `10px/level` indentation tuned for the `236px` host left sidebar;
 * - Tree click ergonomics: every directory renders TWO sibling `<button>` controls
 *   (independent 24x24px chevron expand/collapse button — NEVER marked with
 *   `data-sidebar-nav-close="true"` so mobile drawers stay open when expanding folders —
 *   plus directory label select+auto-expand button marked `data-sidebar-nav-close="true"`).
 * - File rows open pinned tabs on single click (`onSelectNote`) and double-click
 *   (`onOpenNotePinned`), marked `data-sidebar-nav-close="true"`, omitting file icons
 *   so note titles get full horizontal breathing room;
 * - Folders start collapsed by default (only active/selected ancestor chains expand);
 * - Roving `ArrowUp`/`ArrowDown`/`Home`/`End` navigation via `@helmx/ui` `useArrowItemNavigation`,
 *   plus `ArrowLeft`/`ArrowRight` collapse/expand on directory rows.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { KeyboardEvent, ReactNode } from 'react'
import { Button, EmptyState, HelmxIcon, SearchBox, useArrowItemNavigation } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { NotesVaultInfo, NoteTreeNode } from './models.ts'
import { VaultSwitcher } from './VaultSwitcher.tsx'
import { NOTES_COPY, notesToggleFolderLabel } from './copy.ts'

export interface NotesSidebarProps {
  locale: HelmxLocale
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  tree: readonly NoteTreeNode[]
  totalNoteCount: number
  folder: string
  selectedPath: string
  query: string
  expandedDirs: ReadonlySet<string>
  onSelectVault: (vaultId: string) => void
  onOpenLinkFolder: () => void
  onOpenManageVaults: () => void
  onQueryChange: (query: string) => void
  onSelectAllNotes: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onOpenNotePinned: (notePath: string) => void
  onResetFilters: () => void
  /** Optional callback fired only after navigation clicks (All Notes / folder / file), never on chevron toggle. */
  onNavigate?: () => void
}

function renderTreeNodes(
  nodes: readonly NoteTreeNode[],
  depth: number,
  locale: HelmxLocale,
  expandedDirs: ReadonlySet<string>,
  activeFolder: string,
  selectedPath: string,
  onToggleDir: (dirPath: string) => void,
  onSelectFolder: (dirPath: string) => void,
  onSelectNote: (notePath: string) => void,
  onOpenNotePinned: (notePath: string) => void,
  onNavigate?: () => void,
): ReactNode {
  return nodes.map((node) => {
    const indentPx = 2 + depth * 10
    if (node.kind === 'dir') {
      const expanded = expandedDirs.has(node.path)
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
        <div key={node.path} className="notes-tree-branch flex-col">
          <div
            className={`notes-tree-dir-row flex-row min-w-0${dirSelected ? ' is-selected' : ''}`}
            style={{ paddingLeft: `${indentPx}px` }}
          >
            <button
              type="button"
              className="notes-tree-chevron shrink-0"
              aria-expanded={expanded}
              aria-label={notesToggleFolderLabel(node.name, expanded, locale)}
              onClick={() => onToggleDir(node.path)}
            >
              <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
            </button>
            <button
              type="button"
              className="notes-tree-row notes-nav-item notes-tree-dir-btn flex-row flex-1 min-w-0"
              data-sidebar-nav-close="true"
              aria-current={dirSelected ? 'page' : undefined}
              title={node.path}
              onClick={() => {
                onSelectFolder(node.path)
                onNavigate?.()
              }}
              onKeyDown={handleDirKeyDown}
            >
              <HelmxIcon name={expanded ? 'folder-open' : 'folder'} size={13} />
              <span className="notes-tree-label flex-1 truncate">{node.name}</span>
              {node.count !== undefined ? (
                <span className="notes-tree-count shrink-0 text-muted tabular-nums">{node.count}</span>
              ) : null}
            </button>
          </div>
          {expanded && node.children !== undefined ? (
            <div className="notes-tree-children flex-col">
              {renderTreeNodes(
                node.children,
                depth + 1,
                locale,
                expandedDirs,
                activeFolder,
                selectedPath,
                onToggleDir,
                onSelectFolder,
                onSelectNote,
                onOpenNotePinned,
                onNavigate,
              )}
            </div>
          ) : null}
        </div>
      )
    }

    const fileSelected = node.path === selectedPath
    return (
      <button
        key={node.path}
        type="button"
        className={`notes-tree-row notes-nav-item notes-tree-file flex-row w-full min-w-0${fileSelected ? ' is-selected' : ''}`}
        data-sidebar-nav-close="true"
        aria-current={fileSelected ? 'page' : undefined}
        style={{ paddingLeft: `${indentPx + 24}px` }}
        title={node.path}
        onClick={(ev) => {
          if (ev.metaKey || ev.ctrlKey) {
            onOpenNotePinned(node.path)
          } else {
            onSelectNote(node.path)
          }
          onNavigate?.()
        }}
        onDoubleClick={() => {
          onOpenNotePinned(node.path)
          onNavigate?.()
        }}
      >
        <span className="notes-tree-label flex-1 truncate">{node.title ?? node.name}</span>
      </button>
    )
  })
}

export function NotesSidebar({
  locale,
  vaults,
  activeVaultId,
  tree,
  totalNoteCount,
  folder,
  selectedPath,
  query,
  expandedDirs,
  onSelectVault,
  onOpenLinkFolder,
  onOpenManageVaults,
  onQueryChange,
  onSelectAllNotes,
  onToggleDir,
  onSelectFolder,
  onSelectNote,
  onOpenNotePinned,
  onResetFilters,
  onNavigate,
}: NotesSidebarProps): ReactNode {
  const t = usePluginTranslator()
  const allNotesSelected = folder === '' && selectedPath === ''
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-nav-item',
    orientation: 'vertical',
    roving: true,
  })

  return (
    <div className="notes-sidebar-inner flex-col flex-1 min-w-0">
      <div className="notes-sidebar-vault shrink-0">
        <VaultSwitcher
          vaults={vaults}
          activeVaultId={activeVaultId}
          onSelectVault={onSelectVault}
          onOpenLinkFolder={() => {
            onNavigate?.()
            onOpenLinkFolder()
          }}
          onOpenManageVaults={() => {
            onNavigate?.()
            onOpenManageVaults()
          }}
        />
      </div>

      <div className="notes-sidebar-search shrink-0">
        <SearchBox
          surface="subtle"
          size="sm"
          value={query}
          onChange={onQueryChange}
          placeholder={t(NOTES_COPY.searchPlaceholder)}
          ariaLabel={t(NOTES_COPY.searchPlaceholder)}
        />
      </div>

      <div
        ref={nav.containerRef}
        className="notes-sidebar-scroll flex-col flex-1"
        role="navigation"
        aria-label={t(NOTES_COPY.masterLabel)}
        onKeyDown={nav.onKeyDown}
        onFocusCapture={nav.onFocusCapture}
      >
        <div className="notes-sidebar-top flex-col">
          <button
            type="button"
            className={`notes-tree-row notes-nav-item notes-all-notes-btn flex-row w-full min-w-0${allNotesSelected ? ' is-selected' : ''}`}
            data-sidebar-nav-close="true"
            aria-current={allNotesSelected ? 'page' : undefined}
            onClick={() => {
              onSelectAllNotes()
              onNavigate?.()
            }}
          >
            <HelmxIcon name="book-open" size={13} />
            <span className="notes-tree-label flex-1 truncate">{t(NOTES_COPY.allNotes)}</span>
            <span className="notes-tree-count shrink-0 text-muted tabular-nums">{totalNoteCount}</span>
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
          <div className="notes-sidebar-group flex-col">
            <div className="notes-sidebar-heading text-muted">{t(NOTES_COPY.sectionFolders)}</div>
            {renderTreeNodes(
              tree,
              0,
              locale,
              expandedDirs,
              folder,
              selectedPath,
              onToggleDir,
              onSelectFolder,
              onSelectNote,
              onOpenNotePinned,
              onNavigate,
            )}
          </div>
        )}
      </div>
    </div>
  )
}
