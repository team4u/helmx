/**
 * Full-screen Terminal Workspace (`screen:builtin:terminal/workspace`):
 * - Unified 46px `<Screen>` topbar (ZERO `.term-viewport-bar`), sidebar grouped by compute node,
 *   right-side `<DetailDrawer>`s for creation / presets / shortcuts, `<ConfirmDialog>` for close/prune,
 *   and `<ModalDialog>` for rename.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  LoadingState,
  ModalDialog,
  PointDropdownMenu,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  Screen,
  ScreenToolbar,
  SearchBox,
  Select,
  Stack,
  StatusLight,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  TabStrip,
  Tooltip,
  createNavigableItemHandlers,
  formatShortcutDisplay,
  isImeComposingEvent,
  useArrowItemNavigation,
  useContextMenuTrigger,
  usePersistedState,
  useScreenSidebarHosted,
  useScreenTabHost,
  type HelmxIconName,
  type TabStripItem,
} from '@helmx/ui'
import {
  useHostNodes,
  usePluginCommand,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
  usePlugins,
  useScreenDrawer,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DEFAULT_FONT_SIZE,
  buildChangesSplitTarget,
  buildTerminalScreenTarget,
  formatErrorMessage,
  formatRelativeActivityTime,
  isPluginActive,
  parsePersistedCollapsedNodes,
  parsePersistedRecentOpenedAt,
  parseTerminalListRuntimeDetails,
  pruneRecentOpenedAt,
  recordRecentOpenedAt,
  resolvePresetIcon,
  resolveTerminalRecencyTimestamp,
  resolveTerminalStatusPresentation,
  type TerminalCreateResult,
  type TerminalListItem,
  type TerminalOverviewStatusFilter,
  type TerminalPreset,
  type TerminalRuntimeDetail,
} from './types.ts'
import {
  buildTerminalNodeOptions,
  buildTerminalProjectOptions,
  collectTerminalProjectKeys,
  computeTerminalStatusCounts,
  groupTerminalItems,
  isTerminalEmphasized,
  isTerminalNeedsAttention,
  matchesTerminalSearch,
  parsePersistedTerminalGroupBy,
  resolveCollapsedTerminalGroupTone,
  resolveTerminalContextSummary,
  resolveTerminalProjectKey,
  resolveTerminalProjectLabel,
  type TerminalCreateSeed,
  type TerminalGroupBy,
} from './list-model.ts'
import { buildNodeDisplayNames, useTerminalList, useTerminalLiveDocs, useTerminalPreferences } from './live-docs.ts'
import {
  TERMINAL_INPUT_COPY,
  parseDesktopShortcutPinned,
  parsePersistedProcessOverride,
} from './keybindings.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import {
  TerminalMoreMenu,
  TerminalViewport,
  type TerminalViewportController,
  type TerminalViewportUiState,
} from './TerminalViewport.tsx'
import { TerminalOverviewStage } from './TerminalOverviewStage.tsx'
import { TerminalTitlePopover } from './TerminalTitlePopover.tsx'
import { CreateTerminalDrawer, PresetManagerDrawer } from './TerminalDrawers.tsx'
import {
  DesktopShortcutPopover,
  TerminalShortcutsDrawer,
  type TerminalShortcutCreateSeed,
} from './ShortcutDrawers.tsx'

export interface TerminalWorkspaceScreenProps extends Partial<ScreenProps> {
  inlineDrawer?: boolean
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

const DEFAULT_VIEWPORT_UI_STATE: TerminalViewportUiState = {
  desktopSendBoxOpen: false,
  searchOpen: false,
  fontSize: TERMINAL_DEFAULT_FONT_SIZE,
  defaultFontSize: TERMINAL_DEFAULT_FONT_SIZE,
  keybarVisibility: 'auto',
  keybarChecked: false,
  themeMode: 'follow',
}

interface SidebarListProps {
  items: readonly TerminalListItem[]
  presets: readonly TerminalPreset[]
  activeId: string
  isOverviewMode: boolean
  createDrawerOpen: boolean
  groupBy: TerminalGroupBy
  onGroupByChange: (next: TerminalGroupBy) => void
  searchQuery: string
  onSearchChange: (q: string) => void
  recentOpenedAt: Readonly<Record<string, number>>
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap: ReadonlyMap<string, boolean>
  collapsedGroups: Readonly<Record<string, boolean>>
  onToggleGroup: (groupKey: string) => void
  onExpandGroup: (groupKey: string) => void
  onOpenOverview: () => void
  onSelectTerminal: (id: string) => void
  onOpenSplitTerminal: (id: string) => void
  onRequestRestart: (item: TerminalListItem) => void
  onRequestNewFromTerminal: (item: TerminalListItem) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
  onOpenCreate: (seed?: TerminalCreateSeed) => void
}

function shouldSkipTerminalRowClick(target: EventTarget | null, rowEl: HTMLElement): boolean {
  if (!(target instanceof Element)) return false
  const interactive = target.closest(
    'button, a, input, select, textarea, [role="button"], [role="menuitem"], .term-sidebar-row-actions',
  )
  return interactive !== null && interactive !== rowEl
}

function findTerminalRowElement(container: HTMLElement | null, targetId: string): HTMLElement | null {
  if (container === null) return null
  const rows = container.querySelectorAll<HTMLElement>('[data-terminal-row-id]')
  for (const row of rows) {
    if (row.getAttribute('data-terminal-row-id') === targetId) return row
  }
  return null
}

function interleaveSidebarMeta(parts: ReactNode[]): ReactNode[] {
  return parts.flatMap((part, index) =>
    index === 0
      ? [part]
      : [
          <span key={`sep-${index}`} className="term-sidebar-row-meta-sep" aria-hidden="true">
            ·
          </span>,
          part,
        ],
  )
}

function TerminalSidebar({
  items,
  presets,
  activeId,
  isOverviewMode,
  createDrawerOpen,
  groupBy,
  onGroupByChange,
  searchQuery,
  onSearchChange,
  recentOpenedAt,
  nodeNames,
  nodeOnlineMap,
  collapsedGroups,
  onToggleGroup,
  onExpandGroup,
  onOpenOverview,
  onSelectTerminal,
  onOpenSplitTerminal,
  onRequestRestart,
  onRequestNewFromTerminal,
  onRequestRename,
  onRequestClose,
  onOpenCreate,
}: SidebarListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [openBtnMenuId, setOpenBtnMenuId] = useState<string | null>(null)
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [locatedId, setLocatedId] = useState<string | null>(null)
  const [now, setNow] = useState<number>(() => Date.now())
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)
  const pendingLocateIdRef = useRef<string | null>(null)

  const closeBtnMenu = useCallback(() => setOpenBtnMenuId(null), [])
  const contextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: '.term-sidebar-row-main',
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.term-sidebar-row-main',
    rowSelector: '.term-sidebar-row',
    rowActionSelector: '.term-sidebar-row-actions button',
    orientation: 'vertical',
    roving: true,
  })

  const presetNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const preset of presets) map.set(preset.id, preset.name)
    return map
  }, [presets])

  const allProjectKeys = useMemo(() => collectTerminalProjectKeys(items), [items])
  const searchActive = searchQuery.trim() !== ''
  const filterOpen = searchOpen || searchActive

  const filtered = useMemo(() => {
    if (!searchActive) return items
    return items.filter((item) => matchesTerminalSearch(item, searchQuery, nodeNames, presetNameById))
  }, [items, searchActive, searchQuery, nodeNames, presetNameById])

  const groups = useMemo(
    () =>
      groupTerminalItems({
        items: filtered,
        groupBy,
        recentOpenedAt,
        nodeNames,
        nodeOnlineMap,
        locale,
        allProjectKeys,
      }),
    [filtered, groupBy, recentOpenedAt, nodeNames, nodeOnlineMap, locale, allProjectKeys],
  )

  const visibleItemIds = useMemo(() => {
    const visible = new Set<string>()
    for (const group of groups) {
      const collapsed = !searchActive && collapsedGroups[group.key] === true
      if (!collapsed) {
        for (const item of group.items) visible.add(item.id)
      }
    }
    return visible
  }, [groups, searchActive, collapsedGroups])

  const contextTargetItem = useMemo(() => {
    if (contextMenu.target === null) return null
    if (!visibleItemIds.has(contextMenu.target)) return null
    return filtered.find((item) => item.id === contextMenu.target) ?? null
  }, [filtered, visibleItemIds, contextMenu.target])

  useEffect(() => {
    if (contextMenu.open && contextTargetItem === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetItem, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuId !== null && !visibleItemIds.has(openBtnMenuId)) {
      setOpenBtnMenuId(null)
    }
  }, [openBtnMenuId, visibleItemIds])

  useEffect(() => {
    if (!searchOpen) return
    searchInputRef.current?.focus({ preventScroll: true })
  }, [searchOpen])

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 30_000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (locatedId === null) return
    const timer = setTimeout(() => setLocatedId(null), 900)
    return () => clearTimeout(timer)
  }, [locatedId])

  const scrollRowIntoView = useCallback(
    (targetId: string, focusButton: boolean) => {
      const row = findTerminalRowElement(nav.containerRef.current, targetId)
      if (row === null) return
      row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      if (focusButton) {
        row.querySelector<HTMLButtonElement>('.term-sidebar-row-main')?.focus({ preventScroll: true })
      }
      setLocatedId(targetId)
    },
    [nav.containerRef],
  )

  useEffect(() => {
    const pendingId = pendingLocateIdRef.current
    if (pendingId === null) return
    const row = findTerminalRowElement(nav.containerRef.current, pendingId)
    if (row === null) return
    pendingLocateIdRef.current = null
    scrollRowIntoView(pendingId, true)
  })

  const handleLocateActive = useCallback(() => {
    if (activeId === '') return
    if (searchActive) {
      onSearchChange('')
      setSearchOpen(false)
    }
    const targetGroup = groups.find((g) => g.items.some((item) => item.id === activeId))
    if (targetGroup !== undefined && collapsedGroups[targetGroup.key] === true) {
      pendingLocateIdRef.current = activeId
      onExpandGroup(targetGroup.key)
      return
    }
    const row = findTerminalRowElement(nav.containerRef.current, activeId)
    if (row !== null) {
      scrollRowIntoView(activeId, true)
    } else {
      pendingLocateIdRef.current = activeId
    }
  }, [activeId, searchActive, onSearchChange, groups, collapsedGroups, onExpandGroup, nav.containerRef, scrollRowIntoView])

  const groupByOptions: ReadonlyArray<{ value: TerminalGroupBy; label: string; icon: HelmxIconName }> = [
    { value: 'status', label: t(TERMINAL_COPY.groupByStatus), icon: 'activity' },
    { value: 'project', label: t(TERMINAL_COPY.groupByProject), icon: 'folder' },
    { value: 'node', label: t(TERMINAL_COPY.groupByNode), icon: 'server' },
  ]
  const currentGroupLabel =
    groupByOptions.find((option) => option.value === groupBy)?.label ?? t(TERMINAL_COPY.groupByStatus)
  const showListControls = items.length > 0 || searchActive

  const renderTerminalMenuItems = useCallback(
    (item: TerminalListItem, closeMenu: () => void): ReactNode => (
      <>
        <DropdownMenuItem
          icon="columns"
          data-testid={`terminal-sidebar-split-${item.id}`}
          onSelect={() => {
            closeMenu()
            onOpenSplitTerminal(item.id)
          }}
        >
          {t(TERMINAL_COPY.openInRightSplit)}
        </DropdownMenuItem>
        {item.processState === 'exited' ? (
          <DropdownMenuItem
            icon="rotate-cw"
            data-testid={`terminal-sidebar-restart-${item.id}`}
            onSelect={() => {
              closeMenu()
              onRequestRestart(item)
            }}
          >
            {t(TERMINAL_COPY.restart)}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          icon="copy"
          data-testid={`terminal-sidebar-new-from-${item.id}`}
          onSelect={() => {
            closeMenu()
            onRequestNewFromTerminal(item)
          }}
        >
          {t(TERMINAL_COPY.newFromTerminal)}
        </DropdownMenuItem>
        <DropdownMenuItem
          icon="edit-3"
          data-testid={`terminal-sidebar-rename-${item.id}`}
          onSelect={() => {
            closeMenu()
            onRequestRename(item)
          }}
        >
          {t(TERMINAL_COPY.rename)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          icon="x"
          danger
          data-testid={`terminal-sidebar-close-${item.id}`}
          onSelect={() => {
            closeMenu()
            onRequestClose(item)
          }}
        >
          {t(TERMINAL_COPY.closeTerminal)}
        </DropdownMenuItem>
      </>
    ),
    [onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose, t],
  )

  return (
    <div className="term-sidebar" data-testid="terminal-sidebar">
      <div className="term-sidebar-top-actions">
        <Button
          size="sm"
          icon="layout-grid"
          aria-label={t(TERMINAL_COPY.allTerminalsOverview)}
          aria-current={isOverviewMode || activeId === '' ? 'page' : undefined}
          title={t(TERMINAL_COPY.allTerminalsOverview)}
          data-sidebar-nav-close="true"
          data-testid="terminal-sidebar-all-btn"
          onClick={onOpenOverview}
        >
          {t(TERMINAL_COPY.sidebarOverview)}
        </Button>
        <Button
          size="sm"
          icon="plus"
          aria-label={t(TERMINAL_COPY.newTerminal)}
          aria-current={createDrawerOpen ? 'page' : undefined}
          title={`${t(TERMINAL_COPY.newTerminal)} (${formatShortcutDisplay('Mod+Alt+T')})`}
          data-sidebar-nav-close="true"
          data-testid="terminal-sidebar-new-btn"
          onClick={() => onOpenCreate()}
        >
          {t(TERMINAL_COPY.newTerminal)}
        </Button>
      </div>

      {showListControls ? (
        <div className="term-sidebar-controls">
          <DropdownMenu open={groupMenuOpen} onOpenChange={setGroupMenuOpen}>
            <Tooltip content={t(TERMINAL_COPY.groupByLabel)} side="top">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="term-sidebar-group-by-btn"
                  data-testid="terminal-sidebar-group-by-btn"
                  aria-label={`${t(TERMINAL_COPY.groupByLabel)}: ${currentGroupLabel}`}
                  aria-haspopup="menu"
                  aria-expanded={groupMenuOpen}
                >
                  <span className="term-sidebar-group-by-label">{currentGroupLabel}</span>
                  <HelmxIcon name="chevrons-up-down" size={12} className="term-sidebar-group-by-chevron" />
                </button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuPortal>
              <DropdownMenuContent align="start" sideOffset={4}>
                {groupByOptions.map((option) => {
                  const isSelected = groupBy === option.value
                  return (
                    <DropdownMenuItem
                      key={option.value}
                      icon={option.icon}
                      checked={isSelected}
                      data-testid={`terminal-sidebar-group-by-${option.value}`}
                      aria-checked={isSelected}
                      onSelect={() => onGroupByChange(option.value)}
                    >
                      {option.label}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenu>

          <div className="term-sidebar-controls-actions">
            {activeId !== '' && items.length > 0 ? (
              <Tooltip content={t(TERMINAL_COPY.locateCurrent)} side="top">
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="term-sidebar-header-icon-btn"
                  icon={<HelmxIcon name="arrow-down-to-line" size={13} />}
                  aria-label={t(TERMINAL_COPY.locateCurrent)}
                  data-testid="terminal-sidebar-locate-btn"
                  onClick={handleLocateActive}
                />
              </Tooltip>
            ) : null}
            <Tooltip
              content={filterOpen ? t(TERMINAL_COPY.collapseFilters) : t(TERMINAL_COPY.sidebarFilter)}
              side="top"
            >
              <IconButton
                ref={filterToggleRef}
                variant="ghost"
                size="sm"
                className="term-sidebar-header-icon-btn"
                icon={<HelmxIcon name="list-filter" size={13} />}
                aria-label={t(TERMINAL_COPY.sidebarFilter)}
                active={filterOpen}
                data-testid="terminal-sidebar-filter-toggle"
                onClick={() => {
                  if (filterOpen) {
                    onSearchChange('')
                    setSearchOpen(false)
                  } else {
                    setSearchOpen(true)
                  }
                }}
              />
            </Tooltip>
          </div>
        </div>
      ) : null}

      {filterOpen ? (
        <div className="term-sidebar-search">
          <SearchBox
            size="sm"
            surface="subtle"
            inputRef={searchInputRef}
            value={searchQuery}
            placeholder={t(TERMINAL_COPY.searchTerminals)}
            ariaLabel={t(TERMINAL_COPY.sidebarFilter)}
            clearLabel={t(TERMINAL_COPY.clearFilter)}
            onChange={onSearchChange}
            onCleared={() => searchInputRef.current?.focus()}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isImeComposingEvent(event)) return
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              if (event.key === 'ArrowDown') {
                const first = nav.containerRef.current?.querySelector<HTMLButtonElement>('.term-sidebar-row-main')
                if (first) {
                  event.preventDefault()
                  first.focus()
                }
                return
              }
              if (event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              if (searchQuery !== '') {
                onSearchChange('')
              } else {
                setSearchOpen(false)
                filterToggleRef.current?.focus({ preventScroll: true })
              }
            }}
          />
        </div>
      ) : null}

      <div
        ref={nav.containerRef}
        className="term-sidebar-sections"
        onKeyDown={nav.onKeyDown}
        onFocusCapture={nav.onFocusCapture}
      >
        {groups.length === 0 ? (
          <EmptyState
            compact
            className="term-sidebar-empty"
            title={searchActive ? t(TERMINAL_COPY.noMatchingTerminals) : t(TERMINAL_COPY.noTerminalsTitle)}
          />
        ) : (
          groups.map((group) => {
            const collapsed = !searchActive && collapsedGroups[group.key] === true
            const collapsedTone = collapsed ? resolveCollapsedTerminalGroupTone(group.items) : null
            const groupCreateLabel =
              group.kind === 'project' ? t(TERMINAL_COPY.projectSlotNew) : t(TERMINAL_COPY.nodeSlotNew)
            return (
              <section key={group.key} className="term-sidebar-section" data-group-key={group.key}>
                <div className="term-sidebar-section-head">
                  <button
                    type="button"
                    className="term-sidebar-section-toggle"
                    aria-expanded={!collapsed}
                    title={group.title}
                    onClick={() => onToggleGroup(group.key)}
                  >
                    <span className={`term-sidebar-section-title${group.monoTitle ? ' mono' : ''}`}>
                      {group.label}
                    </span>
                    <HelmxIcon
                      name={collapsed ? 'chevron-right' : 'chevron-down'}
                      size={12}
                      className="term-sidebar-section-chevron"
                    />
                    {group.nodeOnline === false ? (
                      <Badge tone="warn">{t(TERMINAL_COPY.nodeOffline)}</Badge>
                    ) : null}
                    <span className="term-sidebar-section-count tabular-nums">{group.items.length}</span>
                    {collapsedTone !== null ? (
                      <span
                        className="term-sidebar-section-attention"
                        data-testid={
                          group.nodeId !== undefined
                            ? `terminal-node-collapsed-attention-${group.nodeId}`
                            : `terminal-group-collapsed-attention-${group.key}`
                        }
                      >
                        <StatusLight
                          size="sm"
                          tone={collapsedTone}
                          label={t(TERMINAL_COPY.collapsedAttentionBadge)}
                          title={t(TERMINAL_COPY.collapsedAttentionBadge)}
                        />
                      </span>
                    ) : null}
                  </button>
                  {group.createSeed !== undefined ? (
                    <Tooltip content={groupCreateLabel} side="top">
                      <IconButton
                        variant="ghost"
                        size="xs"
                        tabIndex={-1}
                        className="term-sidebar-section-new-btn"
                        icon={<HelmxIcon name="plus" size={13} />}
                        label={groupCreateLabel}
                        data-sidebar-nav-close="true"
                        onClick={() => onOpenCreate(group.createSeed)}
                      />
                    </Tooltip>
                  ) : null}
                </div>

                {!collapsed ? (
                  <div className="term-sidebar-list" role="list">
                    {group.items.map((item) => {
                      const isActive = item.id === activeId
                      const isLocated = item.id === locatedId
                      const status = resolveTerminalStatusPresentation(item, locale)
                      const emphasized = isTerminalEmphasized(item)
                      const isAttention = isTerminalNeedsAttention(item)
                      const isErrorTone = item.processState === 'error' || item.processState === 'offline'
                      const presetName = presetNameById.get(item.presetId) ?? item.presetId
                      const nodeLabel =
                        nodeNames.get(item.nodeId) ??
                        (item.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : item.nodeId)
                      const projectKey = resolveTerminalProjectKey(item)
                      const projectLabel =
                        projectKey !== ''
                          ? resolveTerminalProjectLabel(projectKey, allProjectKeys, locale)
                          : ''
                      const summaryText = resolveTerminalContextSummary(item)
                      const recencyTs = resolveTerminalRecencyTimestamp(item, recentOpenedAt)
                      const relativeTime = formatRelativeActivityTime(recencyTs, locale, now)

                      const metaParts: ReactNode[] = []
                      if (presetName !== '' && presetName.trim() !== item.title.trim()) {
                        metaParts.push(
                          <span key="preset" className="term-sidebar-meta-preset" title={presetName}>
                            {presetName}
                          </span>,
                        )
                      }
                      if (item.nodeId !== 'local' && groupBy !== 'node') {
                        metaParts.push(
                          <span key="node" className="term-sidebar-meta-node mono" title={nodeLabel}>
                            @{nodeLabel}
                          </span>,
                        )
                      }
                      if (groupBy !== 'project' && projectLabel !== '') {
                        metaParts.push(
                          <span key="project" className="term-sidebar-meta-project mono" title={item.cwd}>
                            {projectLabel}
                          </span>,
                        )
                      }
                      if (summaryText !== undefined) {
                        const summaryClass = isErrorTone
                          ? 'term-sidebar-meta-err'
                          : isAttention
                            ? 'term-sidebar-meta-warn'
                            : 'term-sidebar-meta-summary'
                        metaParts.push(
                          <span key="summary" className={summaryClass} title={summaryText}>
                            {summaryText}
                          </span>,
                        )
                      }

                      const { rowHandlers, buttonHandlers } = createNavigableItemHandlers({
                        onOpen: () => onSelectTerminal(item.id),
                        onOpenSplit: () => onOpenSplitTerminal(item.id),
                        shouldIgnoreRowEvent: shouldSkipTerminalRowClick,
                      })
                      return (
                        <div
                          key={item.id}
                          role="listitem"
                          data-terminal-row-id={item.id}
                          data-sidebar-nav-close="true"
                          className={`term-sidebar-row${isActive ? ' term-sidebar-row--active' : ''}${emphasized ? ' term-sidebar-row--emphasized' : ' term-sidebar-row--quiet'}${isLocated ? ' is-located' : ''}`}
                          {...rowHandlers}
                          {...contextMenu.getTriggerProps(item.id)}
                        >
                          <div className="term-sidebar-row-head">
                            <button
                              type="button"
                              className="term-sidebar-row-main"
                              data-sidebar-nav-close="true"
                              aria-current={isActive ? 'page' : undefined}
                              title={item.title}
                              {...buttonHandlers}
                            >
                              <span className="term-sidebar-row-title">{item.title}</span>
                            </button>

                            <div
                              className={`term-sidebar-row-trailing${status.tone === null ? ' term-sidebar-row-trailing--actions-only' : ''}`}
                            >
                              {status.tone !== null ? (
                                <span className="term-sidebar-status-slot">
                                  <StatusLight
                                    size="sm"
                                    tone={status.tone}
                                    label={status.badgeLabel ?? status.tooltip}
                                    title={status.tooltip}
                                  />
                                </span>
                              ) : null}
                              <div
                                className="term-sidebar-row-actions"
                                data-sidebar-nav-close="false"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <DropdownMenu
                                  open={openBtnMenuId === item.id}
                                  onOpenChange={(open) => {
                                    if (open) closeContextMenu()
                                    setOpenBtnMenuId(open ? item.id : null)
                                  }}
                                >
                                  <DropdownMenuTrigger asChild>
                                    <IconButton
                                      variant="ghost"
                                      size="xs"
                                      icon="more-horizontal"
                                      label={t(TERMINAL_COPY.moreActions)}
                                      tabIndex={-1}
                                      data-testid={`terminal-sidebar-actions-${item.id}`}
                                    />
                                  </DropdownMenuTrigger>
                                  <DropdownMenuPortal>
                                    <DropdownMenuContent align="end" sideOffset={4}>
                                      {renderTerminalMenuItems(item, closeBtnMenu)}
                                    </DropdownMenuContent>
                                  </DropdownMenuPortal>
                                </DropdownMenu>
                              </div>
                            </div>
                          </div>

                          {metaParts.length > 0 || relativeTime !== '' ? (
                            <div className="term-sidebar-row-meta">
                              <div className="term-sidebar-row-meta-text">
                                {interleaveSidebarMeta(metaParts)}
                              </div>
                              {relativeTime !== '' ? (
                                <span className="term-sidebar-row-time tabular-nums">{relativeTime}</span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ) : null}
              </section>
            )
          })
        )}
      </div>
      <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {contextTargetItem !== null
          ? renderTerminalMenuItems(contextTargetItem, closeContextMenu)
          : null}
      </PointDropdownMenu>
    </div>
  )
}

export function TerminalWorkspaceScreen(props: TerminalWorkspaceScreenProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodes = useHostNodes()
  const { plugins } = usePlugins()
  const screenScope = useScreenParams()
  const tabHost = useScreenTabHost()
  const { hosted: sidebarHosted, closeMobileSidebar } = useScreenSidebarHosted()

  const changesPluginActive = useMemo(() => isPluginActive(plugins, 'builtin:changes'), [plugins])

  const { rawSessions, rawSummary, presets, ...liveDocs } = useTerminalLiveDocs()

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({
    ...(props.params ?? {}),
  }))
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn !== undefined) {
        setParamsFn(patch, options)
        return
      }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === '') delete next[k]
          else next[k] = v
        }
        return next
      })
    },
    [setParamsFn],
  )

  const drawer = useScreenDrawer({
    param: 'drawer',
    createParam: 'create',
    hasItem: (id) => id === 'presets' || id === 'shortcuts' || id === 'toolbar',
    scope: setParamsFn !== undefined ? { params, setParams: setParamsFn } : undefined,
  })

  const [runtimeById, setRuntimeById] = useState<Map<string, TerminalRuntimeDetail>>(() => new Map())
  const [sidebarSearchQuery, setSidebarSearchQuery] = useState('')
  const [overviewSearchQuery, setOverviewSearchQuery] = useState('')
  const [selectedNodeFilter, setSelectedNodeFilter] = useState('all')
  const [selectedProjectFilter, setSelectedProjectFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<TerminalOverviewStatusFilter>('all')
  const [sidebarPopoverOpen, setSidebarPopoverOpen] = useState(false)
  const [titlePopoverOpen, setTitlePopoverOpen] = useState(false)
  const [shortcutsPopoverOpen, setShortcutsPopoverOpen] = useState(false)
  const [pendingMacroSeed, setPendingMacroSeed] = useState<TerminalShortcutCreateSeed | null>(null)
  const [createDrawerInitialNodeId, setCreateDrawerInitialNodeId] = useState<string | undefined>()
  const [createDrawerInitialCwd, setCreateDrawerInitialCwd] = useState<string | undefined>()
  const [createDrawerInitialPresetId, setCreateDrawerInitialPresetId] = useState<string | undefined>()
  const [createDrawerInitialModel, setCreateDrawerInitialModel] = useState<string | undefined>()
  const [pendingCloseItem, setPendingCloseItem] = useState<TerminalListItem | null>(null)
  const [closing, setClosing] = useState(false)
  const [confirmPruneOpen, setConfirmPruneOpen] = useState(false)
  const [pruningExited, setPruningExited] = useState(false)
  const [renamingItem, setRenamingItem] = useState<TerminalListItem | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [viewportState, setViewportState] = useState<TerminalViewportUiState>(DEFAULT_VIEWPORT_UI_STATE)
  const viewportControllerRef = useRef<TerminalViewportController | null>(null)

  const createDrawerOpen = drawer.creating
  const createDrawerNodeId = createDrawerInitialNodeId ?? (params['node'] || undefined)
  const presetsDrawerOpen = drawer.itemId === 'presets'
  const keybindingDrawerOpen = drawer.itemId === 'shortcuts' || drawer.itemId === 'shortcuts-create'
  const keybindingDrawerCreateMode = drawer.itemId === 'shortcuts-create'
  const toolbarDrawerOpen = drawer.itemId === 'toolbar'

  const [sidebarGroupBy, setSidebarGroupBy] = usePersistedState<TerminalGroupBy>(
    'terminal-sidebar-group-by',
    'status',
    { tier: 'local', parse: parsePersistedTerminalGroupBy },
  )
  const [overviewGroupBy, setOverviewGroupBy] = usePersistedState<TerminalGroupBy>(
    'terminal-overview-group-by',
    'status',
    { tier: 'local', parse: parsePersistedTerminalGroupBy },
  )
  const [sidebarCollapsedGroups, setSidebarCollapsedGroups] = usePersistedState<Record<string, boolean>>(
    'terminal-sidebar-collapsed-groups',
    {},
    { tier: 'local', parse: parsePersistedCollapsedNodes },
  )
  const [overviewCollapsedGroups, setOverviewCollapsedGroups] = usePersistedState<Record<string, boolean>>(
    'terminal-overview-collapsed-groups',
    {},
    { tier: 'local', parse: parsePersistedCollapsedNodes },
  )
  const [recentOpenedAt, setRecentOpenedAt] = usePersistedState<Record<string, number>>(
    'recent-terminal-opened-at',
    {},
    { tier: 'local', parse: parsePersistedRecentOpenedAt },
  )
  const [shortcutsPinned, setShortcutsPinned] = usePersistedState<boolean>(
    'desktop-shortcuts-pinned',
    false,
    { tier: 'local', parse: parseDesktopShortcutPinned },
  )

  const preferences = useTerminalPreferences()
  const terminals = useTerminalList(liveDocs, nodes, runtimeById)

  const nodeNames = useMemo(() => buildNodeDisplayNames(nodes, t(TERMINAL_COPY.localNode)), [nodes, t])
  const nodeOnlineMap = useMemo(() => {
    const online = new Map<string, boolean>()
    for (const n of nodes ?? []) online.set(n.id, n.online)
    return online
  }, [nodes])

  useEffect(() => {
    if (params['create'] === '1' && setParamsFn === undefined) {
      setCreateDrawerInitialNodeId(params['node'] || undefined)
      drawer.openCreate()
    } else if (params['presets'] === '1') {
      drawer.openItem('presets', { presets: undefined })
    } else if (params['shortcuts'] === '1') {
      drawer.openItem('shortcuts', { shortcuts: undefined })
    } else if (params['toolbar'] === '1') {
      drawer.openItem('toolbar', { toolbar: undefined })
    } else if (params['drawer'] && setParamsFn === undefined) {
      const d = params['drawer']
      if (d === 'presets' || d === 'shortcuts' || d === 'shortcuts-create' || d === 'toolbar') {
        drawer.openItem(d)
      }
    } else if (params['attention'] === 'next') {
      const currentId = params['id'] ?? ''
      const attentionList = terminals.filter(
        (item) => item.agentSignal.kind === 'needs_attention' || item.unreadAttention,
      )
      const nextTarget =
        attentionList.find((item) => item.id !== currentId) ?? attentionList[0] ?? terminals[0]
      if (nextTarget !== undefined) {
        if (tabHost.multiDocHosted) {
          ctx.openScreen(buildTerminalScreenTarget({ id: nextTarget.id }))
          updateParams({ attention: undefined })
        } else {
          updateParams({ id: nextTarget.id, attention: undefined }, { push: true })
        }
      } else {
        updateParams({ attention: undefined })
      }
    }
  }, [params, setParamsFn, updateParams, drawer, terminals, tabHost.multiDocHosted, ctx])

  const paramId = params['id'] ?? ''
  const activeTerminal = useMemo(() => {
    if (paramId !== '') return terminals.find((item) => item.id === paramId)
    return tabHost.multiDocHosted ? undefined : terminals[0]
  }, [paramId, terminals, tabHost.multiDocHosted])

  const isMissingTerminal = paramId !== '' && activeTerminal === undefined
  const isDocsLoaded = rawSessions !== undefined || rawSummary !== undefined
  const isOverviewMode = !isMissingTerminal && activeTerminal === undefined && terminals.length > 0
  const activeTerminalId = activeTerminal?.id
  const [processOverride, setProcessOverride] = usePersistedState<string | null>(
    'terminal-shortcut-process',
    null,
    {
      tier: 'local',
      scopeKey: activeTerminalId ? `term:${activeTerminalId}` : undefined,
      enabled: activeTerminalId !== undefined,
      parse: parsePersistedProcessOverride,
    },
  )
  const hasActiveTerminal = activeTerminal !== undefined

  usePluginCommand('search-terminal', () => viewportControllerRef.current?.openSearch(), {
    enabled: hasActiveTerminal,
  })
  usePluginCommand('toggle-sendbox', () => viewportControllerRef.current?.toggleSendBox(), {
    enabled: hasActiveTerminal,
  })
  usePluginCommand('open-macros', () => setShortcutsPopoverOpen((open) => !open), {
    enabled: hasActiveTerminal,
  })
  usePluginCommand('clear-terminal', () => void viewportControllerRef.current?.clearTerminal(), {
    enabled: hasActiveTerminal,
  })

  const touchRecentTerminal = useCallback(
    (id: string): void => {
      if (id) setRecentOpenedAt((prev) => recordRecentOpenedAt(prev, id))
    },
    [setRecentOpenedAt],
  )

  useEffect(() => {
    setTitlePopoverOpen(false)
  }, [activeTerminalId])

  useEffect(() => {
    if (activeTerminalId) touchRecentTerminal(activeTerminalId)
  }, [activeTerminalId, touchRecentTerminal])

  const mergeRuntimeDetails = useCallback((res: unknown): void => {
    const details = parseTerminalListRuntimeDetails(res)
    if (details.length === 0) return
    setRuntimeById((prev) => {
      const next = new Map(prev)
      for (const detail of details) {
        const existing = next.get(detail.id)
        next.set(detail.id, existing ? { ...existing, ...detail } : detail)
      }
      return next
    })
  }, [])

  // Hydrate runtime fields via `list` whenever Overview is active or the title popover opens.
  const shouldHydrateOverview = isOverviewMode
  const shouldHydratePopover = titlePopoverOpen && activeTerminalId !== undefined
  useEffect(() => {
    if (!shouldHydrateOverview && !shouldHydratePopover) return
    let cancelled = false
    void ctx
      .callAction('list', {})
      .then((res) => {
        if (!cancelled) mergeRuntimeDetails(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [shouldHydrateOverview, shouldHydratePopover, activeTerminalId, rawSessions, rawSummary, ctx, mergeRuntimeDetails])

  const nodeOptions = useMemo(
    () => buildTerminalNodeOptions(terminals, nodeNames, locale),
    [terminals, nodeNames, locale],
  )
  const projectOptions = useMemo(
    () => buildTerminalProjectOptions(terminals, locale),
    [terminals, locale],
  )

  useEffect(() => {
    if (selectedNodeFilter !== 'all' && !nodeOptions.some((opt) => opt.nodeId === selectedNodeFilter)) {
      setSelectedNodeFilter('all')
    }
  }, [selectedNodeFilter, nodeOptions])

  useEffect(() => {
    if (selectedProjectFilter !== 'all' && !projectOptions.some((opt) => opt.key === selectedProjectFilter)) {
      setSelectedProjectFilter('all')
    }
  }, [selectedProjectFilter, projectOptions])

  const overviewStatusCounts = useMemo(() => {
    const scoped = terminals.filter((item) => {
      if (selectedNodeFilter !== 'all' && item.nodeId !== selectedNodeFilter) return false
      if (
        selectedProjectFilter !== 'all' &&
        resolveTerminalProjectKey(item) !== selectedProjectFilter
      ) {
        return false
      }
      return true
    })
    return computeTerminalStatusCounts(scoped)
  }, [terminals, selectedNodeFilter, selectedProjectFilter])

  const handleRuntimeUpdate = useCallback((detail: TerminalRuntimeDetail): void => {
    setRuntimeById((prev) => {
      const next = new Map(prev)
      next.set(detail.id, detail)
      return next
    })
  }, [])

  const handleSelectTerminal = useCallback(
    (id: string): void => {
      setSidebarPopoverOpen(false)
      touchRecentTerminal(id)
      if (tabHost.multiDocHosted) ctx.openScreen(buildTerminalScreenTarget({ id }))
      else updateParams({ id }, { push: true })
    },
    [tabHost.multiDocHosted, ctx, updateParams, touchRecentTerminal],
  )

  const handleOpenSplitTerminal = useCallback(
    (id: string): void => {
      setSidebarPopoverOpen(false)
      touchRecentTerminal(id)
      ctx.openSplitScreen(buildTerminalScreenTarget({ id }))
    },
    [ctx, touchRecentTerminal],
  )

  const handleOpenOverview = useCallback((): void => {
    setSidebarPopoverOpen(false)
    if (tabHost.multiDocHosted) ctx.openScreen(buildTerminalScreenTarget())
    else updateParams({ id: undefined }, { push: true })
  }, [tabHost.multiDocHosted, ctx, updateParams])

  const handleOpenCreateDrawer = useCallback(
    (explicitNodeId?: string, explicitCwd?: string): void => {
      setSidebarPopoverOpen(false)
      const inheritedNodeId = explicitNodeId ?? activeTerminal?.nodeId
      const inheritedCwd =
        explicitCwd !== undefined
          ? explicitCwd
          : explicitNodeId !== undefined && explicitNodeId !== activeTerminal?.nodeId
            ? undefined
            : activeTerminal?.cwd
      setCreateDrawerInitialNodeId(inheritedNodeId)
      setCreateDrawerInitialCwd(inheritedCwd)
      setCreateDrawerInitialPresetId(undefined)
      setCreateDrawerInitialModel(undefined)
      drawer.openCreate({ node: inheritedNodeId || undefined })
    },
    [activeTerminal, drawer],
  )

  const handleNewFromTerminal = useCallback(
    (item: TerminalListItem): void => {
      setSidebarPopoverOpen(false)
      setCreateDrawerInitialNodeId(item.nodeId)
      setCreateDrawerInitialCwd(item.cwd)
      setCreateDrawerInitialPresetId(item.presetId)
      setCreateDrawerInitialModel(item.model)
      drawer.openCreate({ node: item.nodeId || undefined })
    },
    [drawer],
  )

  const handleCreated = useCallback(
    (terminalId: string): void => {
      drawer.close({ node: undefined, cwd: undefined, preset: undefined, model: undefined })
      setCreateDrawerInitialNodeId(undefined)
      setCreateDrawerInitialCwd(undefined)
      setCreateDrawerInitialPresetId(undefined)
      setCreateDrawerInitialModel(undefined)
      touchRecentTerminal(terminalId)
      if (tabHost.multiDocHosted) {
        ctx.openScreen(buildTerminalScreenTarget({ id: terminalId }), { tabMode: 'pinned' })
      } else {
        updateParams({ id: terminalId }, { push: true })
      }
    },
    [drawer, tabHost.multiDocHosted, ctx, updateParams, touchRecentTerminal],
  )

  const handleDuplicateTerminal = useCallback(
    async (item: TerminalListItem): Promise<void> => {
      try {
        const res = (await ctx.callAction('duplicate', {
          id: item.id,
          requestId: `dup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        })) as TerminalCreateResult
        handleCreated(res.item.id)
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      }
    },
    [ctx, handleCreated],
  )

  const handleRestart = useCallback(
    async (item: TerminalListItem): Promise<void> => {
      try {
        await ctx.callAction('restart', { id: item.id, expectedGeneration: item.generation })
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      }
    },
    [ctx],
  )

  const executeCloseTerminal = useCallback(
    async (target: TerminalListItem): Promise<void> => {
      setClosing(true)
      try {
        await ctx.callAction('close', { id: target.id })
        setPendingCloseItem(null)
        setSidebarPopoverOpen(false)
        setRecentOpenedAt((prev) => pruneRecentOpenedAt(prev, target.id))
        if (tabHost.multiDocHosted && target.id === paramId) {
          ctx.closeScreen?.(buildTerminalScreenTarget({ id: target.id }), { force: true })
        } else if (target.id === paramId) {
          updateParams({ id: undefined })
        }
        closeMobileSidebar?.()
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      } finally {
        setClosing(false)
      }
    },
    [ctx, tabHost.multiDocHosted, paramId, updateParams, setRecentOpenedAt, closeMobileSidebar],
  )

  const handleRequestCloseTerminal = useCallback(
    (item: TerminalListItem): void => {
      if (item.processState === 'exited' && item.exitCode === 0) void executeCloseTerminal(item)
      else setPendingCloseItem(item)
    },
    [executeCloseTerminal],
  )

  const handleConfirmPruneExited = useCallback(async (): Promise<void> => {
    setPruningExited(true)
    try {
      const res = (await ctx.callAction(
        'prune_exited',
        selectedNodeFilter !== 'all' ? { nodeId: selectedNodeFilter } : {},
      )) as { closedIds?: string[]; tombstonedIds?: string[] }
      const removedIds = [...(res?.closedIds ?? []), ...(res?.tombstonedIds ?? [])]
      if (removedIds.length > 0) {
        setRecentOpenedAt((prev) => removedIds.reduce(pruneRecentOpenedAt, prev))
      }
      setConfirmPruneOpen(false)
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    } finally {
      setPruningExited(false)
    }
  }, [ctx, selectedNodeFilter, setRecentOpenedAt])

  const handleConfirmRename = useCallback(async (): Promise<void> => {
    if (!renamingItem) return
    const nextTitle = renameDraft.trim()
    if (nextTitle === '') return
    setRenaming(true)
    try {
      await ctx.callAction('rename', { id: renamingItem.id, title: nextTitle })
      setRenamingItem(null)
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    } finally {
      setRenaming(false)
    }
  }, [renamingItem, renameDraft, ctx])

  const startRename = (item: TerminalListItem): void => {
    setRenamingItem(item)
    setRenameDraft(item.title)
  }

  const sidebarElement = (
    <TerminalSidebar
      items={terminals}
      presets={presets}
      activeId={activeTerminal?.id ?? ''}
      isOverviewMode={isOverviewMode}
      createDrawerOpen={createDrawerOpen}
      groupBy={sidebarGroupBy}
      onGroupByChange={setSidebarGroupBy}
      searchQuery={sidebarSearchQuery}
      onSearchChange={setSidebarSearchQuery}
      recentOpenedAt={recentOpenedAt}
      nodeNames={nodeNames}
      nodeOnlineMap={nodeOnlineMap}
      collapsedGroups={sidebarCollapsedGroups}
      onToggleGroup={(groupKey) =>
        setSidebarCollapsedGroups({
          ...sidebarCollapsedGroups,
          [groupKey]: !sidebarCollapsedGroups[groupKey],
        })
      }
      onExpandGroup={(groupKey) => {
        if (sidebarCollapsedGroups[groupKey] === true) {
          setSidebarCollapsedGroups({ ...sidebarCollapsedGroups, [groupKey]: false })
        }
      }}
      onOpenOverview={handleOpenOverview}
      onSelectTerminal={handleSelectTerminal}
      onOpenSplitTerminal={handleOpenSplitTerminal}
      onRequestRestart={(item) => void handleRestart(item)}
      onRequestNewFromTerminal={handleNewFromTerminal}
      onRequestRename={startRename}
      onRequestClose={handleRequestCloseTerminal}
      onOpenCreate={(seed) => handleOpenCreateDrawer(seed?.nodeId, seed?.cwd)}
    />
  )

  const isMultiDocTerminalTab = tabHost.multiDocHosted && paramId !== ''
  const tabStripItems = useMemo<TabStripItem[]>(() => {
    if (tabHost.multiDocHosted) return []
    return terminals.map((item) => {
      const status = resolveTerminalStatusPresentation(item, locale)
      return {
        key: item.id,
        label: item.title,
        title: `${item.nodeId} · ${item.cwd}`,
        icon: resolvePresetIcon(item.presetId, presets),
        ...(status.tone !== null ? { statusTone: status.tone, statusLabel: status.tooltip } : {}),
      }
    })
  }, [tabHost.multiDocHosted, terminals, presets, locale])

  const topbarActions = (
    <>
      {!sidebarHosted ? (
        <Popover open={sidebarPopoverOpen} onOpenChange={setSidebarPopoverOpen}>
          <PopoverTrigger asChild>
            <IconButton variant="ghost" size="sm" icon="list-tree" label={t(TERMINAL_COPY.screenTitle)} />
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent align="end" className="term-sidebar-popover">
              {sidebarElement}
            </PopoverContent>
          </PopoverPortal>
        </Popover>
      ) : null}
      {activeTerminal ? (
        <>
          <DesktopShortcutPopover
            className="term-topbar-desktop-only"
            open={shortcutsPopoverOpen}
            onOpenChange={setShortcutsPopoverOpen}
            activePresetId={activeTerminal.presetId}
            activeProcess={activeTerminal.activeProcess}
            foregroundCommand={activeTerminal.foregroundCommand}
            processOverride={processOverride}
            onProcessOverrideChange={setProcessOverride}
            onSendSequence={(seq) => viewportControllerRef.current?.sendSequence(seq)}
            onInsertToSendBox={(text) => viewportControllerRef.current?.insertToSendBox(text)}
            onReturnFocus={() => viewportControllerRef.current?.focusTerminal()}
            onOpenCreate={() => {
              setPendingMacroSeed(null)
              drawer.openItem('shortcuts-create')
            }}
            onOpenManager={() => {
              setPendingMacroSeed(null)
              drawer.openItem('shortcuts')
            }}
            preferencesOverride={preferences}
            pinned={shortcutsPinned}
            onPinnedChange={setShortcutsPinned}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="message-square"
            active={viewportState.desktopSendBoxOpen}
            aria-pressed={viewportState.desktopSendBoxOpen}
            label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
            title={`${t(TERMINAL_INPUT_COPY.toggleSendBox)} (${formatShortcutDisplay('Mod+Shift+E')})`}
            className="term-topbar-desktop-only"
            data-testid="terminal-desktop-sendbox-toggle"
            onClick={() => viewportControllerRef.current?.toggleSendBox()}
          />
          {changesPluginActive ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="file-diff"
              label={t(TERMINAL_COPY.splitChanges)}
              className="term-topbar-desktop-only"
              data-testid="terminal-split-changes-btn"
              onClick={() =>
                ctx.openSplitScreen(
                  buildChangesSplitTarget(activeTerminal.conversationId, activeTerminal.id),
                )
              }
            />
          ) : null}
        </>
      ) : null}
      <TerminalMoreMenu
        terminal={activeTerminal}
        viewportState={viewportState}
        controllerRef={viewportControllerRef}
        inline={props.inlineDrawer}
        onOpenPresets={() => drawer.openItem('presets')}
        onOpenShortcutsManager={() => drawer.openItem('shortcuts')}
        onOpenToolbarManager={() => drawer.openItem('toolbar')}
        onOpenCreate={() => handleOpenCreateDrawer()}
        onRequestDuplicate={activeTerminal ? () => void handleDuplicateTerminal(activeTerminal) : undefined}
        onRequestNewFromTerminal={activeTerminal ? () => handleNewFromTerminal(activeTerminal) : undefined}
        onRequestRename={activeTerminal ? () => startRename(activeTerminal) : undefined}
        onRestart={activeTerminal ? () => void handleRestart(activeTerminal) : undefined}
        onRequestClose={
          activeTerminal ? () => handleRequestCloseTerminal(activeTerminal) : undefined
        }
      />
      <Button
        variant="primary"
        size="sm"
        icon="plus"
        className="term-topbar-new-terminal-btn"
        data-testid="terminal-topbar-new-terminal"
        title={`${t(TERMINAL_COPY.newTerminal)} (${formatShortcutDisplay('Mod+Alt+T')})`}
        onClick={() => handleOpenCreateDrawer()}
      >
        <span className="pane-action-label">{t(TERMINAL_COPY.newTerminal)}</span>
      </Button>
    </>
  )

  const showProjectFilterSelect = projectOptions.length > 0 || selectedProjectFilter !== 'all'
  const showNodeFilterSelect = nodeOptions.length >= 2 || selectedNodeFilter !== 'all'
  const overviewToolbar = isOverviewMode ? (
    <ScreenToolbar
      className="term-overview-toolbar"
      label={t(TERMINAL_COPY.allTerminalsOverview)}
      actions={
        <SearchBox
          variant="toolbar"
          size="sm"
          className="term-overview-search-box"
          value={overviewSearchQuery}
          placeholder={t(TERMINAL_COPY.searchTerminals)}
          ariaLabel={t(TERMINAL_COPY.sidebarFilter)}
          clearLabel={t(TERMINAL_COPY.clearFilter)}
          onChange={setOverviewSearchQuery}
        />
      }
    >
      <Tabs
        variant="segmented"
        size="sm"
        value={statusFilter}
        onValueChange={(next) => setStatusFilter(next as TerminalOverviewStatusFilter)}
      >
        <TabsList aria-label={t(TERMINAL_COPY.allTerminalsOverview)}>
          <TabsTrigger value="all" data-testid="terminal-overview-filter-all">
            {t(TERMINAL_COPY.statusFilterAll)}
            <TabCount>{overviewStatusCounts.all}</TabCount>
          </TabsTrigger>
          <TabsTrigger value="attention" data-testid="terminal-overview-filter-attention">
            {t(TERMINAL_COPY.statusFilterAttention)}
            <TabCount>{overviewStatusCounts.attention}</TabCount>
          </TabsTrigger>
          <TabsTrigger value="running" data-testid="terminal-overview-filter-running">
            {t(TERMINAL_COPY.statusFilterRunning)}
            <TabCount>{overviewStatusCounts.running}</TabCount>
          </TabsTrigger>
          <TabsTrigger value="exited" data-testid="terminal-overview-filter-exited">
            {t(TERMINAL_COPY.statusFilterExited)}
            <TabCount>{overviewStatusCounts.exited}</TabCount>
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="term-overview-filter-selects">
        {showProjectFilterSelect ? (
          <Select
            size="sm"
            className="term-overview-filter-select"
            aria-label={t(TERMINAL_COPY.projectFilterLabel)}
            value={selectedProjectFilter}
            options={[
              { value: 'all', label: t(TERMINAL_COPY.projectFilterAll) },
              ...projectOptions.map((opt) => ({ value: opt.key, label: opt.label })),
            ]}
            onChange={(event) => setSelectedProjectFilter(event.target.value || 'all')}
          />
        ) : null}
        {showNodeFilterSelect ? (
          <Select
            size="sm"
            className="term-overview-filter-select"
            aria-label={t(TERMINAL_COPY.nodeFilterLabel)}
            value={selectedNodeFilter}
            options={[
              { value: 'all', label: t(TERMINAL_COPY.allNodes) },
              ...nodeOptions.map((opt) => ({ value: opt.nodeId, label: opt.label })),
            ]}
            onChange={(event) => setSelectedNodeFilter(event.target.value || 'all')}
          />
        ) : null}
        <Select<TerminalGroupBy>
          size="sm"
          className="term-overview-filter-select term-overview-group-select"
          prefixIcon="layers"
          aria-label={t(TERMINAL_COPY.groupByLabel)}
          value={overviewGroupBy}
          options={[
            { value: 'status', label: t(TERMINAL_COPY.groupByStatus) },
            { value: 'project', label: t(TERMINAL_COPY.groupByProject) },
            { value: 'node', label: t(TERMINAL_COPY.groupByNode) },
          ]}
          onChange={(event) => setOverviewGroupBy(event.target.value as TerminalGroupBy)}
        />
      </div>
    </ScreenToolbar>
  ) : undefined

  const hasOverlayOpen =
    createDrawerOpen ||
    presetsDrawerOpen ||
    keybindingDrawerOpen ||
    toolbarDrawerOpen ||
    renamingItem !== null ||
    pendingCloseItem !== null ||
    confirmPruneOpen ||
    titlePopoverOpen ||
    shortcutsPopoverOpen ||
    sidebarPopoverOpen

  return (
    <Screen
      layout={isOverviewMode ? 'contained' : 'full-bleed'}
      toolbar={overviewToolbar}
      className="term-screen"
      title={activeTerminal ? activeTerminal.title : t(TERMINAL_COPY.allTerminalsOverview)}
      titlePopover={
        activeTerminal !== undefined ? (
          <TerminalTitlePopover
            terminal={activeTerminal}
            presets={presets}
            nodeNames={nodeNames}
            onRequestRename={() => {
              setTitlePopoverOpen(false)
              startRename(activeTerminal)
            }}
          />
        ) : undefined
      }
      titlePopoverOpen={activeTerminal !== undefined ? titlePopoverOpen : undefined}
      onTitlePopoverOpenChange={activeTerminal !== undefined ? setTitlePopoverOpen : undefined}
      sidebar={sidebarElement}
      sidebarTitle={t(TERMINAL_COPY.screenTitle)}
      tabTitle={
        isMultiDocTerminalTab
          ? activeTerminal?.title ?? paramId
          : isOverviewMode
            ? t(TERMINAL_COPY.allTerminalsOverview)
            : undefined
      }
      tabIcon={
        isMultiDocTerminalTab
          ? activeTerminal
            ? resolvePresetIcon(activeTerminal.presetId, presets)
            : 'terminal'
          : undefined
      }
      tabTooltip={
        isMultiDocTerminalTab && activeTerminal
          ? `${activeTerminal.nodeId} · ${activeTerminal.cwd}`
          : undefined
      }
      actions={topbarActions}
    >
      <div className={`term-workspace${isOverviewMode ? ' term-workspace--overview' : ''}`}>
        {!tabHost.multiDocHosted && tabStripItems.length > 0 ? (
          <TabStrip
            variant="panel"
            ariaLabel={t(TERMINAL_COPY.screenTitle)}
            items={tabStripItems}
            activeKey={activeTerminal?.id ?? ''}
            onActivate={handleSelectTerminal}
            onClose={(key) => {
              const found = terminals.find((item) => item.id === key)
              if (found) handleRequestCloseTerminal(found)
            }}
          />
        ) : null}

        <div className={`term-stage-body${isOverviewMode ? ' term-stage-body--overview' : ''}`}>
          {activeTerminal !== undefined ? (
            <TerminalViewport
              key={activeTerminal.id}
              terminal={activeTerminal}
              active={tabHost.active}
              autoFocusOnActivate
              autoFocusBlocked={hasOverlayOpen}
              inlineDrawer={props.inlineDrawer}
              controllerRef={viewportControllerRef}
              preferences={preferences}
              shortcutsPinned={shortcutsPinned}
              processOverride={processOverride}
              onProcessOverrideChange={setProcessOverride}
              onUnpinShortcuts={() => setShortcutsPinned(false)}
              onOpenShortcutsPopover={() => setShortcutsPopoverOpen(true)}
              onOpenShortcutsManager={() => {
                setPendingMacroSeed(null)
                drawer.openItem('shortcuts')
              }}
              onOpenShortcutsCreate={() => {
                setPendingMacroSeed(null)
                drawer.openItem('shortcuts-create')
              }}
              onSaveDraftAsMacro={(draftText, proc) => {
                setPendingMacroSeed({ text: draftText, process: proc ?? activeTerminal.activeProcess ?? activeTerminal.presetId })
                drawer.openItem('shortcuts')
              }}
              onOpenToolbarManager={() => drawer.openItem('toolbar')}
              onViewportStateChange={setViewportState}
              onRuntimeUpdate={handleRuntimeUpdate}
              onRestart={() => void handleRestart(activeTerminal)}
              wsOptionsOverride={props.wsOptionsOverride}
              xtermCtors={props.xtermCtors}
            />
          ) : isMissingTerminal ? (
            <div className="term-empty-stage">
              {!isDocsLoaded ? (
                <LoadingState label={t(TERMINAL_COPY.loading)} />
              ) : (
                <EmptyState
                  icon="terminal"
                  title={t(TERMINAL_COPY.terminalNotFoundTitle)}
                  hint={t(TERMINAL_COPY.terminalNotFoundDesc)}
                  action={
                    <Stack direction="horizontal" gap="sm" wrap>
                      {tabHost.multiDocHosted && tabHost.closeTab !== undefined ? (
                        <Button
                          variant="secondary"
                          size="md"
                          icon="x"
                          onClick={() => tabHost.closeTab?.({ force: true })}
                        >
                          {t(TERMINAL_COPY.closeTab)}
                        </Button>
                      ) : null}
                      <Button variant="secondary" size="md" icon="layout-grid" onClick={handleOpenOverview}>
                        {t(TERMINAL_COPY.backToOverview)}
                      </Button>
                      <Button variant="primary" size="md" icon="plus" onClick={() => handleOpenCreateDrawer()}>
                        {t(TERMINAL_COPY.newTerminal)}
                      </Button>
                    </Stack>
                  }
                />
              )}
            </div>
          ) : terminals.length === 0 ? (
            <div className="term-empty-stage">
              <EmptyState
                icon="terminal"
                title={t(TERMINAL_COPY.noTerminalsTitle)}
                hint={t(TERMINAL_COPY.noTerminalsDesc)}
                action={
                  <Button variant="primary" size="md" icon="plus" onClick={() => handleOpenCreateDrawer()}>
                    {t(TERMINAL_COPY.newTerminal)}
                  </Button>
                }
              />
            </div>
          ) : (
            <TerminalOverviewStage
              items={terminals}
              presets={presets}
              nodeNames={nodeNames}
              nodeOnlineMap={nodeOnlineMap}
              recentOpenedAt={recentOpenedAt}
              groupBy={overviewGroupBy}
              collapsedGroups={overviewCollapsedGroups}
              onToggleGroup={(groupKey) =>
                setOverviewCollapsedGroups({
                  ...overviewCollapsedGroups,
                  [groupKey]: !overviewCollapsedGroups[groupKey],
                })
              }
              selectedNodeFilter={selectedNodeFilter}
              selectedProjectFilter={selectedProjectFilter}
              onSelectProjectFilter={setSelectedProjectFilter}
              statusFilter={statusFilter}
              searchQuery={overviewSearchQuery}
              onSelectTerminal={handleSelectTerminal}
              onOpenSplitTerminal={handleOpenSplitTerminal}
              onRequestRestart={(item) => void handleRestart(item)}
              onRequestNewFromTerminal={handleNewFromTerminal}
              onRequestRename={startRename}
              onRequestClose={handleRequestCloseTerminal}
              onPruneExited={() => setConfirmPruneOpen(true)}
              pruningExited={pruningExited}
              onResetFilters={() => {
                setSelectedNodeFilter('all')
                setSelectedProjectFilter('all')
                setStatusFilter('all')
                setOverviewSearchQuery('')
              }}
            />
          )}
        </div>

        <CreateTerminalDrawer
          open={createDrawerOpen}
          inline={props.inlineDrawer}
          nodes={nodes}
          presets={presets}
          sessions={liveDocs.sessions}
          initialNodeId={createDrawerNodeId}
          initialCwd={createDrawerInitialCwd ?? params['cwd']}
          initialPresetId={createDrawerInitialPresetId ?? params['preset']}
          initialModel={createDrawerInitialModel ?? params['model']}
          onClose={() => {
            drawer.close({ node: undefined, cwd: undefined, preset: undefined, model: undefined })
            setCreateDrawerInitialNodeId(undefined)
            setCreateDrawerInitialCwd(undefined)
            setCreateDrawerInitialPresetId(undefined)
            setCreateDrawerInitialModel(undefined)
          }}
          onCreated={handleCreated}
        />

        <PresetManagerDrawer
          open={presetsDrawerOpen}
          inline={props.inlineDrawer}
          presets={presets}
          onClose={() => drawer.close()}
        />

        <TerminalShortcutsDrawer
          open={keybindingDrawerOpen || toolbarDrawerOpen}
          inline={props.inlineDrawer}
          initialTab={toolbarDrawerOpen ? 'keybar' : 'macros'}
          initialMode={keybindingDrawerCreateMode ? 'create' : 'list'}
          initialCreateSeed={keybindingDrawerOpen ? pendingMacroSeed : null}
          presets={presets}
          onClose={() => {
            setPendingMacroSeed(null)
            drawer.close()
          }}
          preferencesOverride={preferences}
        />

        <ConfirmDialog
          open={confirmPruneOpen}
          onOpenChange={setConfirmPruneOpen}
          title={t(TERMINAL_COPY.pruneExitedConfirmTitle)}
          description={t(TERMINAL_COPY.pruneExitedConfirmDesc)}
          confirmText={t(TERMINAL_COPY.pruneExited)}
          cancelText={t(TERMINAL_COPY.cancel)}
          danger
          pending={pruningExited}
          inline={props.inlineDrawer}
          onConfirm={() => void handleConfirmPruneExited()}
          onCancel={() => setConfirmPruneOpen(false)}
        />

        <ConfirmDialog
          open={pendingCloseItem !== null}
          onOpenChange={(open) => !open && setPendingCloseItem(null)}
          title={t(TERMINAL_COPY.confirmCloseTitle)}
          description={
            pendingCloseItem
              ? `${pendingCloseItem.title} (${pendingCloseItem.nodeId} · ${pendingCloseItem.cwd}) — ${t(TERMINAL_COPY.confirmCloseDesc)}`
              : t(TERMINAL_COPY.confirmCloseDesc)
          }
          confirmText={t(TERMINAL_COPY.closeTerminal)}
          cancelText={t(TERMINAL_COPY.cancel)}
          danger
          pending={closing}
          inline={props.inlineDrawer}
          onConfirm={() => pendingCloseItem && void executeCloseTerminal(pendingCloseItem)}
          onCancel={() => setPendingCloseItem(null)}
        />

        <ModalDialog
          open={renamingItem !== null}
          onClose={() => setRenamingItem(null)}
          size="sm"
          title={t(TERMINAL_COPY.rename)}
          inline={props.inlineDrawer}
          footer={
            <>
              <div className="flex-1" />
              <Button variant="ghost" size="sm" disabled={renaming} onClick={() => setRenamingItem(null)}>
                {t(TERMINAL_COPY.cancel)}
              </Button>
              <Button
                variant="primary"
                size="sm"
                pending={renaming}
                disabled={renameDraft.trim() === ''}
                onClick={() => void handleConfirmRename()}
              >
                {t(TERMINAL_COPY.save)}
              </Button>
            </>
          }
        >
          <Input
            value={renameDraft}
            placeholder={t(TERMINAL_COPY.renamePlaceholder)}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return
              if (e.key === 'Enter' && renameDraft.trim() !== '') {
                e.preventDefault()
                void handleConfirmRename()
              }
            }}
          />
        </ModalDialog>
      </div>
    </Screen>
  )
}
