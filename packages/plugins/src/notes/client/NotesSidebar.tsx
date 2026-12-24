/**
 * Unified Vault navigation sidebar (`NotesSidebar`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSeparator,
  DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, PointDropdownMenu, SearchBox,
  createNavigableItemHandlers, isImeComposingEvent, useArrowItemNavigation, useContextMenuTrigger,
  type ContextMenuSurfaceTriggerProps,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { getNoteBasenameTitle, type NotesVaultInfo, type NoteTreeNode } from './models.ts'
import { VaultSwitcher } from './VaultSwitcher.tsx'
import { NOTES_COPY, notesFolderActionsAria, notesNoteActionsAria, notesToggleFolderLabel } from './copy.ts'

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
  onRefresh: () => void
  refreshing: boolean
  onOpenLinkFolder: () => void
  onOpenManageVaults: () => void
  onQueryChange: (query: string) => void
  onSelectAllNotes: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onOpenNoteSplit?: (notePath: string) => void
  onResetFilters: () => void
  onCreateNoteInFolder?: (folderPath: string) => void
  onRequestCreateFolder?: (parentFolder: string) => void
  onRequestRenameFolder?: (folderPath: string) => void
  onRequestDeleteFolder?: (folderPath: string, noteCount: number) => void
  onRequestRenameNote?: (notePath: string, title: string) => void
  onRequestMoveNote?: (notePath: string, title: string) => void
  onRequestDeleteNote?: (notePath: string, title: string) => void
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
  renderNodeMenuItems: (node: NoteTreeNode, closeMenu: () => void) => ReactNode
  closeBtnMenu: () => void
  onToggleDir: (dirPath: string) => void
  onSelectFolder: (dirPath: string) => void
  onSelectNote: (notePath: string) => void
  onOpenNoteSplit?: (notePath: string) => void
  onNavigate?: () => void
}

function collectTreeNodesByMenuKey(nodes: readonly NoteTreeNode[], out: Map<string, NoteTreeNode>): void {
  for (const node of nodes) {
    out.set(`${node.kind}:${node.path}`, node)
    if (node.kind === 'dir' && node.children?.length) collectTreeNodesByMenuKey(node.children, out)
  }
}

function renderRowMenu(
  node: NoteTreeNode, menuKey: string, label: string, cb: RenderTreeCallbacks,
): ReactNode {
  return (
    <DropdownMenu open={cb.openBtnMenuKey === menuKey} onOpenChange={(open) => cb.onBtnMenuOpenChange(menuKey, open)}>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost" size="xs" icon="more-horizontal" className="notes-tree-more-btn shrink-0"
          tabIndex={-1} label={label} onClick={(ev) => ev.stopPropagation()}
        />
      </DropdownMenuTrigger>
      <DropdownMenuPortal container={cb.portalContainer ?? undefined}>
        <DropdownMenuContent align="end" sideOffset={4}>
          {cb.renderNodeMenuItems(node, cb.closeBtnMenu)}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}

function renderTreeNodes(nodes: readonly NoteTreeNode[], depth: number, cb: RenderTreeCallbacks): ReactNode {
  const { locale, expandedDirs, activeFolder, selectedPath, onToggleDir, onSelectFolder, onSelectNote, onOpenNoteSplit, onNavigate } = cb
  return nodes.map((node) => {
    const indentPx = 2 + depth * 10
    if (node.kind === 'dir') {
      const dirKey = `dir:${node.path}`
      const expanded = expandedDirs.has(node.path)
      const dirSelected = activeFolder === node.path && selectedPath === ''
      const handleDirKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
        if (isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        if ((e.key === 'ArrowRight' && !expanded) || (e.key === 'ArrowLeft' && expanded)) {
          e.preventDefault()
          onToggleDir(node.path)
        }
      }
      return (
        <div key={node.path} className="notes-tree-branch flex-col">
          <div
            className={`notes-tree-dir-row flex-row min-w-0${dirSelected ? ' is-selected' : ''}`}
            style={{ paddingLeft: `${indentPx}px` }}
            {...cb.getContextMenuTriggerProps(dirKey, !cb.hasDirMenu)}
          >
            <button
              type="button" className="notes-tree-chevron shrink-0" tabIndex={-1}
              aria-expanded={expanded} aria-label={notesToggleFolderLabel(node.name, expanded, locale)}
              onClick={() => onToggleDir(node.path)}
            >
              <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
            </button>
            <button
              type="button"
              className="notes-tree-row notes-nav-item notes-tree-dir-btn flex-row flex-1 min-w-0"
              data-sidebar-nav-close="true" aria-current={dirSelected ? 'page' : undefined} title={node.path}
              onClick={() => { onSelectFolder(node.path); onNavigate?.() }}
              onKeyDown={handleDirKeyDown}
            >
              <HelmxIcon name={expanded ? 'folder-open' : 'folder'} size={13} />
              <span className="notes-tree-label flex-1 truncate">{node.name}</span>
              {node.count !== undefined ? <span className="notes-tree-count shrink-0 text-muted tabular-nums">{node.count}</span> : null}
            </button>
            {cb.hasDirMenu ? renderRowMenu(node, dirKey, notesFolderActionsAria(node.name, locale), cb) : null}
          </div>
          {expanded && node.children?.length ? (
            <div className="notes-tree-children flex-col">{renderTreeNodes(node.children, depth + 1, cb)}</div>
          ) : null}
        </div>
      )
    }

    const fileKey = `file:${node.path}`
    const fileSelected = node.path === selectedPath
    const displayTitle = node.title ?? getNoteBasenameTitle(node.path)
    const { buttonHandlers } = createNavigableItemHandlers({
      onOpen: () => { onSelectNote(node.path); onNavigate?.() },
      ...(onOpenNoteSplit !== undefined ? { onOpenSplit: () => { onOpenNoteSplit(node.path); onNavigate?.() } } : {}),
    })
    return (
      <div
        key={node.path}
        className={`notes-tree-file-row flex-row min-w-0${fileSelected ? ' is-selected' : ''}`}
        {...cb.getContextMenuTriggerProps(fileKey, !cb.hasFileMenu)}
      >
        <button
          type="button"
          className={`notes-tree-row notes-nav-item notes-tree-file flex-row flex-1 min-w-0${fileSelected ? ' is-selected' : ''}`}
          data-sidebar-nav-close="true" aria-current={fileSelected ? 'page' : undefined}
          style={{ paddingLeft: `${indentPx + 24}px` }} title={node.path}
          {...buttonHandlers}
        >
          <span className="notes-tree-label flex-1 truncate">{node.title ?? node.name}</span>
        </button>
        {cb.hasFileMenu ? renderRowMenu(node, fileKey, notesNoteActionsAria(displayTitle, locale), cb) : null}
      </div>
    )
  })
}

export function NotesSidebar(props: NotesSidebarProps): ReactNode {
  const {
    locale, vaults, activeVaultId, tree, totalNoteCount, folder, selectedPath, query, expandedDirs,
    onRefresh, refreshing, portalContainer, onSelectVault, onOpenLinkFolder, onOpenManageVaults, onQueryChange, onSelectAllNotes,
    onToggleDir, onSelectFolder, onSelectNote, onOpenNoteSplit, onResetFilters,
    onCreateNoteInFolder, onRequestCreateFolder, onRequestRenameFolder, onRequestDeleteFolder,
    onRequestRenameNote, onRequestMoveNote, onRequestDeleteNote, onNavigate,
  } = props
  const t = usePluginTranslator()
  const allNotesSelected = folder === '' && selectedPath === ''
  const [openBtnMenuKey, setOpenBtnMenuKey] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuKey(null), [])
  const contextMenu = useContextMenuTrigger<string>({ returnFocusSelector: '.notes-nav-item', onOpen: closeBtnMenu })
  const closeContextMenu = contextMenu.close
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-nav-item',
    rowSelector: '.notes-tree-dir-row, .notes-tree-file-row',
    rowActionSelector: '.notes-tree-more-btn',
    orientation: 'vertical',
    roving: true,
  })

  const hasDirMenu = Boolean(onCreateNoteInFolder || onRequestCreateFolder || onRequestRenameFolder || onRequestDeleteFolder)
  const hasFileMenu = Boolean(onOpenNoteSplit || onRequestRenameNote || onRequestMoveNote || onRequestDeleteNote)

  const nodeByMenuKey = useMemo(() => {
    const map = new Map<string, NoteTreeNode>()
    collectTreeNodesByMenuKey(tree, map)
    return map
  }, [tree])

  const contextTargetNode = contextMenu.target !== null ? (nodeByMenuKey.get(contextMenu.target) ?? null) : null
  useEffect(() => { if (contextMenu.open && contextTargetNode === null) closeContextMenu() }, [contextMenu.open, contextTargetNode, closeContextMenu])
  useEffect(() => { if (openBtnMenuKey !== null && !nodeByMenuKey.has(openBtnMenuKey)) setOpenBtnMenuKey(null) }, [openBtnMenuKey, nodeByMenuKey])

  const handleBtnMenuOpenChange = useCallback(
    (menuKey: string, open: boolean): void => { if (open) closeContextMenu(); setOpenBtnMenuKey(open ? menuKey : null) },
    [closeContextMenu],
  )
  const getContextMenuTriggerProps = useCallback(
    (menuKey: string, disabled: boolean): ContextMenuSurfaceTriggerProps => contextMenu.getTriggerProps(menuKey, { disabled }),
    [contextMenu],
  )

  const renderNodeMenuItems = useCallback(
    (node: NoteTreeNode, closeMenu: () => void): ReactNode => {
      const act = (fn: () => void) => () => { closeMenu(); onNavigate?.(); fn() }
      if (node.kind === 'dir') {
        const hasCreate = Boolean(onCreateNoteInFolder || onRequestCreateFolder)
        const hasManage = Boolean(onRequestRenameFolder || onRequestDeleteFolder)
        return (
          <>
            {onCreateNoteInFolder ? <DropdownMenuItem icon="plus" onSelect={act(() => onCreateNoteInFolder(node.path))}>{t(NOTES_COPY.newNoteInFolder)}</DropdownMenuItem> : null}
            {onRequestCreateFolder ? <DropdownMenuItem icon="folder" onSelect={act(() => onRequestCreateFolder(node.path))}>{t(NOTES_COPY.newSubfolder)}</DropdownMenuItem> : null}
            {hasCreate && hasManage ? <DropdownMenuSeparator /> : null}
            {onRequestRenameFolder ? <DropdownMenuItem icon="edit-3" onSelect={act(() => onRequestRenameFolder(node.path))}>{t(NOTES_COPY.renameFolder)}</DropdownMenuItem> : null}
            {onRequestDeleteFolder ? <DropdownMenuItem icon="trash-2" danger onSelect={act(() => onRequestDeleteFolder(node.path, node.count ?? 0))}>{t(NOTES_COPY.deleteFolder)}</DropdownMenuItem> : null}
          </>
        )
      }
      const displayTitle = node.title ?? getNoteBasenameTitle(node.path)
      const hasPrimary = Boolean(onOpenNoteSplit || onRequestRenameNote || onRequestMoveNote)
      return (
        <>
          {onOpenNoteSplit ? (
            <DropdownMenuItem
              icon="columns" data-testid={`notes-sidebar-split-${node.path}`}
              onSelect={() => { closeMenu(); onOpenNoteSplit(node.path); onNavigate?.() }}
            >
              {t(NOTES_COPY.openInRightSplit)}
            </DropdownMenuItem>
          ) : null}
          {onRequestRenameNote ? <DropdownMenuItem icon="edit-3" onSelect={act(() => onRequestRenameNote(node.path, displayTitle))}>{t(NOTES_COPY.renameNote)}</DropdownMenuItem> : null}
          {onRequestMoveNote ? <DropdownMenuItem icon="folder" onSelect={act(() => onRequestMoveNote(node.path, displayTitle))}>{t(NOTES_COPY.moveNote)}</DropdownMenuItem> : null}
          {onRequestDeleteNote ? (
            <>
              {hasPrimary ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem icon="trash-2" danger onSelect={act(() => onRequestDeleteNote(node.path, displayTitle))}>{t(NOTES_COPY.delete)}</DropdownMenuItem>
            </>
          ) : null}
        </>
      )
    },
    [onCreateNoteInFolder, onRequestCreateFolder, onRequestRenameFolder, onRequestDeleteFolder, onOpenNoteSplit, onRequestRenameNote, onRequestMoveNote, onRequestDeleteNote, onNavigate, t],
  )

  const contextMenuAriaLabel = contextTargetNode === null ? undefined
    : contextTargetNode.kind === 'dir'
      ? notesFolderActionsAria(contextTargetNode.name, locale)
      : notesNoteActionsAria(contextTargetNode.title ?? getNoteBasenameTitle(contextTargetNode.path), locale)

  return (
    <div className="notes-sidebar-inner flex-col flex-1 min-w-0">
      <div className="notes-sidebar-vault shrink-0">
        <VaultSwitcher
          vaults={vaults} activeVaultId={activeVaultId} onSelectVault={onSelectVault}
          onOpenLinkFolder={() => { onNavigate?.(); onOpenLinkFolder() }}
          onOpenManageVaults={() => { onNavigate?.(); onOpenManageVaults() }}
        />
      </div>
      <div className="notes-sidebar-search shrink-0">
        <SearchBox
          surface="subtle" size="sm" value={query} onChange={onQueryChange}
          placeholder={t(NOTES_COPY.searchPlaceholder)} ariaLabel={t(NOTES_COPY.searchPlaceholder)}
        />
      </div>
      <div
        ref={nav.containerRef} className="notes-sidebar-scroll flex-col flex-1"
        role="navigation" aria-label={t(NOTES_COPY.masterLabel)}
        onKeyDown={nav.onKeyDown} onFocusCapture={nav.onFocusCapture}
      >
        <div className="notes-sidebar-top flex-col">
          <button
            type="button"
            className={`notes-tree-row notes-nav-item notes-all-notes-btn flex-row w-full min-w-0${allNotesSelected ? ' is-selected' : ''}`}
            data-sidebar-nav-close="true" aria-current={allNotesSelected ? 'page' : undefined}
            onClick={() => { onSelectAllNotes(); onNavigate?.() }}
          >
            <HelmxIcon name="book-open" size={13} />
            <span className="notes-tree-label flex-1 truncate">{t(NOTES_COPY.allNotes)}</span>
            <span className="notes-tree-count shrink-0 text-muted tabular-nums">{totalNoteCount}</span>
          </button>
        </div>

        {query.trim() !== '' && tree.length === 0 ? (
          <EmptyState
            compact icon="search" title={t(NOTES_COPY.emptyFilterTitle)}
            action={<Button variant="secondary" size="xs" onClick={onResetFilters}>{t(NOTES_COPY.resetFilters)}</Button>}
          />
        ) : (
          <div className="notes-sidebar-group flex-col">
            <div className="notes-sidebar-heading-row flex-row">
              <div className="notes-sidebar-heading text-muted flex-1">{t(NOTES_COPY.sectionFolders)}</div>
              <IconButton variant="ghost" size="xs" icon="refresh-cw" label={t(NOTES_COPY.refresh)} pending={refreshing} onClick={onRefresh} />
              {onRequestCreateFolder !== undefined ? (
                <IconButton
                  variant="ghost" size="xs" icon="plus" className="notes-sidebar-new-folder-btn shrink-0"
                  label={t(NOTES_COPY.newFolder)}
                  onClick={() => { onNavigate?.(); onRequestCreateFolder('') }}
                />
              ) : null}
            </div>
            {tree.length === 0 && totalNoteCount === 0 ? (
              <EmptyState compact icon="book-open" title={t(NOTES_COPY.emptyVaultTitle)} hint={t(NOTES_COPY.emptyVaultHint)} />
            ) : renderTreeNodes(tree, 0, {
              locale, expandedDirs, activeFolder: folder, selectedPath, portalContainer,
              hasDirMenu, hasFileMenu, openBtnMenuKey, onBtnMenuOpenChange: handleBtnMenuOpenChange,
              getContextMenuTriggerProps, renderNodeMenuItems, closeBtnMenu,
              onToggleDir, onSelectFolder, onSelectNote, onOpenNoteSplit, onNavigate,
            })}
          </div>
        )}
      </div>
      <PointDropdownMenu {...contextMenu.menuProps} container={portalContainer ?? undefined} aria-label={contextMenuAriaLabel}>
        {contextTargetNode !== null ? renderNodeMenuItems(contextTargetNode, closeContextMenu) : null}
      </PointDropdownMenu>
    </div>
  )
}
