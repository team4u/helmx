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
  Stack,
  StatusLight,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  TabStrip,
  createNavigableItemHandlers,
  formatShortcutDisplay,
  isImeComposingEvent,
  useArrowItemNavigation,
  useContextMenuTrigger,
  usePersistedState,
  useScreenSidebarHosted,
  useScreenTabHost,
  type StatusLightTone,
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
  isPluginActive,
  parsePersistedCollapsedNodes,
  parsePersistedRecentOpenedAt,
  parseTerminalListRuntimeDetails,
  pruneRecentOpenedAt,
  recordRecentOpenedAt,
  resolvePresetIcon,
  resolveTerminalStatusPresentation,
  type TerminalCreateResult,
  type TerminalListItem,
  type TerminalOverviewStatusFilter,
  type TerminalPreset,
  type TerminalRuntimeDetail,
} from './types.ts'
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
  searchQuery: string
  onSearchChange: (q: string) => void
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap: ReadonlyMap<string, boolean>
  collapsedNodes: Readonly<Record<string, boolean>>
  onToggleNode: (nodeId: string) => void
  onOpenOverview: () => void
  onSelectTerminal: (id: string) => void
  onOpenSplitTerminal: (id: string) => void
  onRequestRestart: (item: TerminalListItem) => void
  onRequestNewFromTerminal: (item: TerminalListItem) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
  onOpenCreate: (nodeId?: string) => void
}

function shouldSkipTerminalRowClick(target: EventTarget | null, rowEl: HTMLElement): boolean {
  if (!(target instanceof Element)) return false
  const interactive = target.closest(
    'button, a, input, select, textarea, [role="button"], [role="menuitem"], .term-sidebar-row-actions',
  )
  return interactive !== null && interactive !== rowEl
}

function resolveCollapsedGroupTone(groupItems: readonly TerminalListItem[]): StatusLightTone | null {
  let hasUnread = false
  for (const item of groupItems) {
    if (item.processState === 'error' || item.processState === 'offline') return 'failed'
    if (item.agentSignal.kind === 'needs_attention') return 'blocked'
    if (item.unreadAttention) hasUnread = true
  }
  return hasUnread ? 'done' : null
}

function sortNodeEntries<T>(entries: [string, T][]): [string, T][] {
  return entries.sort(([a], [b]) => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b)))
}

function TerminalSidebar({
  items,
  presets,
  activeId,
  isOverviewMode,
  searchQuery,
  onSearchChange,
  nodeNames,
  nodeOnlineMap,
  collapsedNodes,
  onToggleNode,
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

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (q === '') return items
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.cwd.toLowerCase().includes(q) ||
        item.nodeId.toLowerCase().includes(q) ||
        item.presetId.toLowerCase().includes(q),
    )
  }, [items, searchQuery])

  const groupedByNode = useMemo(() => {
    const groups = new Map<string, TerminalListItem[]>()
    for (const item of filtered) {
      const bucket = groups.get(item.nodeId)
      if (bucket) bucket.push(item)
      else groups.set(item.nodeId, [item])
    }
    return sortNodeEntries(Array.from(groups.entries()))
  }, [filtered])

  const contextTargetItem = useMemo(() => {
    if (contextMenu.target === null) return null
    const matched = filtered.find((item) => item.id === contextMenu.target)
    if (matched === undefined || collapsedNodes[matched.nodeId] === true) return null
    return matched
  }, [filtered, collapsedNodes, contextMenu.target])

  useEffect(() => {
    if (contextMenu.open && contextTargetItem === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetItem, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuId === null) return
    const matched = filtered.find((item) => item.id === openBtnMenuId)
    if (matched === undefined || collapsedNodes[matched.nodeId] === true) {
      setOpenBtnMenuId(null)
    }
  }, [openBtnMenuId, filtered, collapsedNodes])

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
      <div className="term-sidebar-search">
        <SearchBox
          size="sm"
          surface="subtle"
          value={searchQuery}
          placeholder={t(TERMINAL_COPY.searchTerminals)}
          onChange={onSearchChange}
        />
      </div>

      <div
        ref={nav.containerRef}
        className="term-sidebar-groups"
        onKeyDown={nav.onKeyDown}
        onFocusCapture={nav.onFocusCapture}
      >
        <div
          className={`term-sidebar-row term-sidebar-overview-row${isOverviewMode || activeId === '' ? ' term-sidebar-row--active' : ''}`}
        >
          <button
            type="button"
            className="term-sidebar-row-main"
            data-sidebar-nav-close="true"
            data-testid="terminal-sidebar-all-btn"
            aria-current={isOverviewMode || activeId === '' ? 'page' : undefined}
            onClick={onOpenOverview}
          >
            <HelmxIcon name="layout-grid" size={14} />
            <span className="term-sidebar-row-title">{t(TERMINAL_COPY.allTerminals)}</span>
            <span className="term-node-group-count term-sidebar-overview-count">{items.length}</span>
          </button>
        </div>

        {groupedByNode.length === 0 ? (
          <EmptyState
            compact
            icon="terminal"
            title={t(TERMINAL_COPY.noTerminalsTitle)}
            action={
              <Button
                variant="secondary"
                size="sm"
                icon="plus"
                data-sidebar-nav-close="true"
                onClick={() => onOpenCreate()}
              >
                {t(TERMINAL_COPY.newTerminal)}
              </Button>
            }
          />
        ) : (
          groupedByNode.map(([nodeId, groupItems]) => {
            const collapsed = collapsedNodes[nodeId] === true
            const nodeLabel =
              nodeNames.get(nodeId) ?? (nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId)
            const isOnline = nodeOnlineMap.get(nodeId) !== false
            const collapsedTone = collapsed ? resolveCollapsedGroupTone(groupItems) : null
            return (
              <div key={nodeId} className="term-node-group">
                <div className="term-node-group-head">
                  <button
                    type="button"
                    className="term-node-group-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => onToggleNode(nodeId)}
                  >
                    <HelmxIcon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} />
                    <HelmxIcon name={nodeId === 'local' ? 'laptop' : 'server'} size={12} />
                    <span className="term-node-group-name">{nodeLabel}</span>
                    {!isOnline ? <Badge tone="warn">{t(TERMINAL_COPY.nodeOffline)}</Badge> : null}
                    <span className="term-node-group-count">{groupItems.length}</span>
                    {collapsedTone !== null ? (
                      <span
                        className="term-node-group-attention"
                        data-testid={`terminal-node-collapsed-attention-${nodeId}`}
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
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="plus"
                    label={t(TERMINAL_COPY.nodeSlotNew)}
                    data-sidebar-nav-close="true"
                    onClick={() => onOpenCreate(nodeId)}
                  />
                </div>

                {!collapsed ? (
                  <div className="term-node-group-list" role="list">
                    {groupItems.map((item) => {
                      const isActive = item.id === activeId
                      const status = resolveTerminalStatusPresentation(item, locale)
                      const { rowHandlers, buttonHandlers } = createNavigableItemHandlers({
                        onOpen: () => onSelectTerminal(item.id),
                        onOpenSplit: () => onOpenSplitTerminal(item.id),
                        shouldIgnoreRowEvent: shouldSkipTerminalRowClick,
                      })
                      return (
                        <div
                          key={item.id}
                          role="listitem"
                          data-sidebar-nav-close="true"
                          className={`term-sidebar-row${isActive ? ' term-sidebar-row--active' : ''}`}
                          {...rowHandlers}
                          {...contextMenu.getTriggerProps(item.id)}
                        >
                          <button
                            type="button"
                            className="term-sidebar-row-main"
                            data-sidebar-nav-close="true"
                            aria-current={isActive ? 'page' : undefined}
                            {...buttonHandlers}
                          >
                            <HelmxIcon name={resolvePresetIcon(item.presetId, presets)} size={13} />
                            <div className="term-sidebar-row-text">
                              <span className="term-sidebar-row-title">{item.title}</span>
                              <span className="term-sidebar-row-cwd mono">{item.cwd}</span>
                            </div>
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
                      )
                    })}
                  </div>
                ) : null}
              </div>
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
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedNodeFilter, setSelectedNodeFilter] = useState('all')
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

  const [collapsedNodes, setCollapsedNodes] = usePersistedState<Record<string, boolean>>(
    'sidebar-collapsed-nodes',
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

  const distinctNodeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of terminals) counts.set(item.nodeId, (counts.get(item.nodeId) ?? 0) + 1)
    return sortNodeEntries(Array.from(counts.entries()))
  }, [terminals])

  useEffect(() => {
    if (selectedNodeFilter !== 'all' && !distinctNodeCounts.some(([id]) => id === selectedNodeFilter)) {
      setSelectedNodeFilter('all')
    }
  }, [selectedNodeFilter, distinctNodeCounts])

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
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      nodeNames={nodeNames}
      nodeOnlineMap={nodeOnlineMap}
      collapsedNodes={collapsedNodes}
      onToggleNode={(nodeId) =>
        setCollapsedNodes({ ...collapsedNodes, [nodeId]: !collapsedNodes[nodeId] })
      }
      onOpenOverview={handleOpenOverview}
      onSelectTerminal={handleSelectTerminal}
      onOpenSplitTerminal={handleOpenSplitTerminal}
      onRequestRestart={(item) => void handleRestart(item)}
      onRequestNewFromTerminal={handleNewFromTerminal}
      onRequestRename={startRename}
      onRequestClose={handleRequestCloseTerminal}
      onOpenCreate={(nodeId) => handleOpenCreateDrawer(nodeId)}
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

  const showOverviewNodeTabs = distinctNodeCounts.length >= 2
  const showOverviewToolbarSearch = !sidebarHosted
  const overviewToolbar =
    isOverviewMode && (showOverviewNodeTabs || showOverviewToolbarSearch) ? (
      <ScreenToolbar
        actions={
          showOverviewToolbarSearch ? (
            <SearchBox
              variant="toolbar"
              size="sm"
              value={searchQuery}
              placeholder={t(TERMINAL_COPY.searchTerminals)}
              onChange={setSearchQuery}
            />
          ) : undefined
        }
      >
        {showOverviewNodeTabs ? (
          <Tabs
            variant="pills"
            size="sm"
            value={selectedNodeFilter}
            onValueChange={setSelectedNodeFilter}
          >
            <TabsList scrollable>
              <TabsTrigger value="all">
                {t(TERMINAL_COPY.allNodes)}
                <TabCount>{terminals.length}</TabCount>
              </TabsTrigger>
              {distinctNodeCounts.map(([nodeId, count]) => (
                <TabsTrigger key={nodeId} value={nodeId}>
                  {nodeNames.get(nodeId) ??
                    (nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId)}
                  <TabCount>{count}</TabCount>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        ) : null}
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
      title={activeTerminal ? activeTerminal.title : t(TERMINAL_COPY.screenTitle)}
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
      tabTitle={isMultiDocTerminalTab ? activeTerminal?.title ?? paramId : undefined}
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
              recentOpenedAt={recentOpenedAt}
              selectedNodeFilter={selectedNodeFilter}
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              searchQuery={searchQuery}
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
                setStatusFilter('all')
                setSearchQuery('')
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
