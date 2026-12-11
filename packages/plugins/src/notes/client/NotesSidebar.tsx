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
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  PointDropdownMenu,
  SearchBox,
  createNavigableItemHandlers,
  useArrowItemNavigation,
  useContextMenuTrigger,
  type ContextMenuSurfaceTriggerProps,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { getNoteBasenameTitle, type NotesVaultInfo, type NoteTreeNode } from './models.ts'
import { isImeComposingEvent } from './shortcuts.ts'
import { VaultSwitcher } from './VaultSwitcher.tsx'
import {
  NOTES_COPY,
  notesFolderActionsAria,
  notesNoteActionsAria,
  notesToggleFolderLabel,
} from './copy.ts'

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
  portalContainer?: HTMLElement | null
  onSelectVault: (vaultId: string) => void
  onOpenLinkFolder: () => void
  onOpenManageVaults: () => void
  onQueryChange: (query: string) => void
  onSelectAllNotes: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onOpenNotePinned: (notePath: string) => void
  onOpenNoteSplit?: (notePath: string) => void
  onResetFilters: () => void
  onCreateNoteInFolder?: (folderPath: string) => void
  onRequestCreateFolder?: (parentFolder: string) => void
  onRequestRenameFolder?: (folderPath: string) => void
  onRequestDeleteFolder?: (folderPath: string, noteCount: number) => void
  onRequestRenameNote?: (notePath: string, title: string) => void
  onRequestMoveNote?: (notePath: string, title: string) => void
  onRequestDeleteNote?: (notePath: string, title: string) => void
  /** Optional callback fired only after navigation clicks (All Notes / folder / file), never on chevron toggle. */
  onNavigate?: () => void
}

interface RenderTreeCallbacks {
  locale: HelmxLocale
  expandedDirs: ReadonlySet<string>
  activeFolder: string
  selectedPath: string
  portalContainer?: HTMLElement | null
  hasDirMenu: boolean
  hasFileMenu: boolean
  openBtnMenuKey: string | null
  onBtnMenuOpenChange: (menuKey: string, open: boolean) => void
  getContextMenuTriggerProps: (menuKey: string, disabled: boolean) => ContextMenuSurfaceTriggerProps
  renderDirMenuItems: (node: NoteTreeNode, closeMenu: () => void) => ReactNode
  renderFileMenuItems: (node: NoteTreeNode, closeMenu: () => void) => ReactNode
  closeBtnMenu: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onOpenNotePinned: (notePath: string) => void
  onOpenNoteSplit?: (notePath: string) => void
  onNavigate?: () => void
}

function collectTreeNodesByMenuKey(
  nodes: readonly NoteTreeNode[],
  out: Map<string, NoteTreeNode>,
): void {
  for (const node of nodes) {
    out.set(`${node.kind}:${node.path}`, node)
    if (node.kind === 'dir' && node.children !== undefined && node.children.length > 0) {
      collectTreeNodesByMenuKey(node.children, out)
    }
  }
}

function renderTreeNodes(
  nodes: readonly NoteTreeNode[],
  depth: number,
  cb: RenderTreeCallbacks,
): ReactNode {
  const {
    locale,
    expandedDirs,
    activeFolder,
    selectedPath,
    portalContainer,
    hasDirMenu,
    hasFileMenu,
    openBtnMenuKey,
    onBtnMenuOpenChange,
    getContextMenuTriggerProps,
    renderDirMenuItems,
    renderFileMenuItems,
    closeBtnMenu,
    onToggleDir,
    onSelectFolder,
    onSelectNote,
    onOpenNotePinned,
    onOpenNoteSplit,
    onNavigate,
  } = cb

  return nodes.map((node) => {
    const indentPx = 2 + depth * 10
    if (node.kind === 'dir') {
      const dirKey = `dir:${node.path}`
      const expanded = expandedDirs.has(node.path)
      const dirSelected = activeFolder === node.path && selectedPath === ''
      const handleDirKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
        if (isImeComposingEvent(e)) return
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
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
            {...getContextMenuTriggerProps(dirKey, !hasDirMenu)}
          >
            <button
              type="button"
              className="notes-tree-chevron shrink-0"
              tabIndex={-1}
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
            {hasDirMenu ? (
              <DropdownMenu
                open={openBtnMenuKey === dirKey}
                onOpenChange={(open) => onBtnMenuOpenChange(dirKey, open)}
              >
                <DropdownMenuTrigger asChild>
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="more-horizontal"
                    className="notes-tree-more-btn shrink-0"
                    tabIndex={-1}
                    label={notesFolderActionsAria(node.name, locale)}
                    onClick={(ev) => ev.stopPropagation()}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuPortal container={portalContainer ?? undefined}>
                  <DropdownMenuContent align="end" sideOffset={4}>
                    {renderDirMenuItems(node, closeBtnMenu)}
                  </DropdownMenuContent>
                </DropdownMenuPortal>
              </DropdownMenu>
            ) : null}
          </div>
          {expanded && node.children !== undefined && node.children.length > 0 ? (
            <div className="notes-tree-children flex-col">
              {renderTreeNodes(node.children, depth + 1, cb)}
            </div>
          ) : null}
        </div>
      )
    }

    const fileKey = `file:${node.path}`
    const fileSelected = node.path === selectedPath
    const displayTitle = node.title ?? getNoteBasenameTitle(node.path)
    const { buttonHandlers } = createNavigableItemHandlers({
      onOpen: ({ pinned }) => {
        if (pinned) onOpenNotePinned(node.path)
        else onSelectNote(node.path)
        onNavigate?.()
      },
      ...(onOpenNoteSplit !== undefined
        ? {
            onOpenSplit: () => {
              onOpenNoteSplit(node.path)
              onNavigate?.()
            },
          }
        : {}),
    })
    return (
      <div
        key={node.path}
        className={`notes-tree-file-row flex-row min-w-0${fileSelected ? ' is-selected' : ''}`}
        {...getContextMenuTriggerProps(fileKey, !hasFileMenu)}
      >
        <button
          type="button"
          className={`notes-tree-row notes-nav-item notes-tree-file flex-row flex-1 min-w-0${fileSelected ? ' is-selected' : ''}`}
          data-sidebar-nav-close="true"
          aria-current={fileSelected ? 'page' : undefined}
          style={{ paddingLeft: `${indentPx + 24}px` }}
          title={node.path}
          {...buttonHandlers}
        >
          <span className="notes-tree-label flex-1 truncate">{node.title ?? node.name}</span>
        </button>
        {hasFileMenu ? (
          <DropdownMenu
            open={openBtnMenuKey === fileKey}
            onOpenChange={(open) => onBtnMenuOpenChange(fileKey, open)}
          >
            <DropdownMenuTrigger asChild>
              <IconButton
                variant="ghost"
                size="xs"
                icon="more-horizontal"
                className="notes-tree-more-btn shrink-0"
                tabIndex={-1}
                label={notesNoteActionsAria(displayTitle, locale)}
                onClick={(ev) => ev.stopPropagation()}
              />
            </DropdownMenuTrigger>
            <DropdownMenuPortal container={portalContainer ?? undefined}>
              <DropdownMenuContent align="end" sideOffset={4}>
                {renderFileMenuItems(node, closeBtnMenu)}
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenu>
        ) : null}
      </div>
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
  portalContainer,
  onSelectVault,
  onOpenLinkFolder,
  onOpenManageVaults,
  onQueryChange,
  onSelectAllNotes,
  onToggleDir,
  onSelectFolder,
  onSelectNote,
  onOpenNotePinned,
  onOpenNoteSplit,
  onResetFilters,
  onCreateNoteInFolder,
  onRequestCreateFolder,
  onRequestRenameFolder,
  onRequestDeleteFolder,
  onRequestRenameNote,
  onRequestMoveNote,
  onRequestDeleteNote,
  onNavigate,
}: NotesSidebarProps): ReactNode {
  const t = usePluginTranslator()
  const allNotesSelected = folder === '' && selectedPath === ''
  const [openBtnMenuKey, setOpenBtnMenuKey] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuKey(null), [])
  const contextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: '.notes-nav-item',
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-nav-item',
    rowSelector: '.notes-tree-dir-row, .notes-tree-file-row',
    rowActionSelector: '.notes-tree-more-btn',
    orientation: 'vertical',
    roving: true,
  })

  const hasDirMenu =
    onCreateNoteInFolder !== undefined ||
    onRequestCreateFolder !== undefined ||
    onRequestRenameFolder !== undefined ||
    onRequestDeleteFolder !== undefined
  const hasFileMenu =
    onOpenNoteSplit !== undefined ||
    onRequestRenameNote !== undefined ||
    onRequestMoveNote !== undefined ||
    onRequestDeleteNote !== undefined

  const nodeByMenuKey = useMemo(() => {
    const map = new Map<string, NoteTreeNode>()
    collectTreeNodesByMenuKey(tree, map)
    return map
  }, [tree])

  const contextTargetNode =
    contextMenu.target !== null ? (nodeByMenuKey.get(contextMenu.target) ?? null) : null

  useEffect(() => {
    if (contextMenu.open && contextTargetNode === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetNode, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuKey !== null && !nodeByMenuKey.has(openBtnMenuKey)) {
      setOpenBtnMenuKey(null)
    }
  }, [openBtnMenuKey, nodeByMenuKey])

  const handleBtnMenuOpenChange = useCallback(
    (menuKey: string, open: boolean): void => {
      if (open) closeContextMenu()
      setOpenBtnMenuKey(open ? menuKey : null)
    },
    [closeContextMenu],
  )

  const getContextMenuTriggerProps = useCallback(
    (menuKey: string, disabled: boolean): ContextMenuSurfaceTriggerProps =>
      contextMenu.getTriggerProps(menuKey, { disabled }),
    [contextMenu],
  )

  const renderDirMenuItems = useCallback(
    (node: NoteTreeNode, closeMenu: () => void): ReactNode => {
      const hasCreateSection =
        onCreateNoteInFolder !== undefined || onRequestCreateFolder !== undefined
      const hasManageSection =
        onRequestRenameFolder !== undefined || onRequestDeleteFolder !== undefined
      return (
        <>
          {onCreateNoteInFolder !== undefined ? (
            <DropdownMenuItem
              icon="plus"
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onCreateNoteInFolder(node.path)
              }}
            >
              {t(NOTES_COPY.newNoteInFolder)}
            </DropdownMenuItem>
          ) : null}
          {onRequestCreateFolder !== undefined ? (
            <DropdownMenuItem
              icon="folder"
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onRequestCreateFolder(node.path)
              }}
            >
              {t(NOTES_COPY.newSubfolder)}
            </DropdownMenuItem>
          ) : null}
          {hasCreateSection && hasManageSection ? <DropdownMenuSeparator /> : null}
          {onRequestRenameFolder !== undefined ? (
            <DropdownMenuItem
              icon="edit-3"
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onRequestRenameFolder(node.path)
              }}
            >
              {t(NOTES_COPY.renameFolder)}
            </DropdownMenuItem>
          ) : null}
          {onRequestDeleteFolder !== undefined ? (
            <DropdownMenuItem
              icon="trash-2"
              danger
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onRequestDeleteFolder(node.path, node.count ?? 0)
              }}
            >
              {t(NOTES_COPY.deleteFolder)}
            </DropdownMenuItem>
          ) : null}
        </>
      )
    },
    [
      onCreateNoteInFolder,
      onRequestCreateFolder,
      onRequestRenameFolder,
      onRequestDeleteFolder,
      onNavigate,
      t,
    ],
  )

  const renderFileMenuItems = useCallback(
    (node: NoteTreeNode, closeMenu: () => void): ReactNode => {
      const displayTitle = node.title ?? getNoteBasenameTitle(node.path)
      const hasPrimarySection =
        onOpenNoteSplit !== undefined ||
        onRequestRenameNote !== undefined ||
        onRequestMoveNote !== undefined
      return (
        <>
          {onOpenNoteSplit !== undefined ? (
            <DropdownMenuItem
              icon="columns"
              data-testid={`notes-sidebar-split-${node.path}`}
              onSelect={() => {
                closeMenu()
                onOpenNoteSplit(node.path)
                onNavigate?.()
              }}
            >
              {t(NOTES_COPY.openInRightSplit)}
            </DropdownMenuItem>
          ) : null}
          {onRequestRenameNote !== undefined ? (
            <DropdownMenuItem
              icon="edit-3"
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onRequestRenameNote(node.path, displayTitle)
              }}
            >
              {t(NOTES_COPY.renameNote)}
            </DropdownMenuItem>
          ) : null}
          {onRequestMoveNote !== undefined ? (
            <DropdownMenuItem
              icon="folder"
              onSelect={() => {
                closeMenu()
                onNavigate?.()
                onRequestMoveNote(node.path, displayTitle)
              }}
            >
              {t(NOTES_COPY.moveNote)}
            </DropdownMenuItem>
          ) : null}
          {onRequestDeleteNote !== undefined ? (
            <>
              {hasPrimarySection ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                icon="trash-2"
                danger
                onSelect={() => {
                  closeMenu()
                  onNavigate?.()
                  onRequestDeleteNote(node.path, displayTitle)
                }}
              >
                {t(NOTES_COPY.delete)}
              </DropdownMenuItem>
            </>
          ) : null}
        </>
      )
    },
    [onOpenNoteSplit, onRequestRenameNote, onRequestMoveNote, onRequestDeleteNote, onNavigate, t],
  )

  const contextMenuAriaLabel =
    contextTargetNode === null
      ? undefined
      : contextTargetNode.kind === 'dir'
        ? notesFolderActionsAria(contextTargetNode.name, locale)
        : notesNoteActionsAria(
            contextTargetNode.title ?? getNoteBasenameTitle(contextTargetNode.path),
            locale,
          )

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

        {query.trim() !== '' && tree.length === 0 ? (
          <EmptyState
            compact
            icon="search"
            title={t(NOTES_COPY.emptyFilterTitle)}
            action={
              <Button variant="secondary" size="xs" onClick={onResetFilters}>
                {t(NOTES_COPY.resetFilters)}
              </Button>
            }
          />
        ) : (
          <div className="notes-sidebar-group flex-col">
            <div className="notes-sidebar-heading-row flex-row">
              <div className="notes-sidebar-heading text-muted flex-1">{t(NOTES_COPY.sectionFolders)}</div>
              {onRequestCreateFolder !== undefined ? (
                <IconButton
                  variant="ghost"
                  size="xs"
                  icon="plus"
                  className="notes-sidebar-new-folder-btn shrink-0"
                  label={t(NOTES_COPY.newFolder)}
                  onClick={() => {
                    onNavigate?.()
                    onRequestCreateFolder('')
                  }}
                />
              ) : null}
            </div>
            {tree.length === 0 && totalNoteCount === 0 ? (
              <EmptyState
                compact
                icon="book-open"
                title={t(NOTES_COPY.emptyVaultTitle)}
                hint={t(NOTES_COPY.emptyVaultHint)}
              />
            ) : (
              renderTreeNodes(tree, 0, {
                locale,
                expandedDirs,
                activeFolder: folder,
                selectedPath,
                portalContainer,
                hasDirMenu,
                hasFileMenu,
                openBtnMenuKey,
                onBtnMenuOpenChange: handleBtnMenuOpenChange,
                getContextMenuTriggerProps,
                renderDirMenuItems,
                renderFileMenuItems,
                closeBtnMenu,
                onToggleDir,
                onSelectFolder,
                onSelectNote,
                onOpenNotePinned,
                onOpenNoteSplit,
                onNavigate,
              })
            )}
          </div>
        )}
      </div>
      <PointDropdownMenu
        {...contextMenu.menuProps}
        container={portalContainer ?? undefined}
        aria-label={contextMenuAriaLabel}
      >
        {contextTargetNode !== null
          ? contextTargetNode.kind === 'dir'
            ? renderDirMenuItems(contextTargetNode, closeContextMenu)
            : renderFileMenuItems(contextTargetNode, closeContextMenu)
          : null}
      </PointDropdownMenu>
    </div>
  )
}
