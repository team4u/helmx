/**
 * Full-screen Terminal Workspace (`screen:builtin:terminal/workspace`):
 * Unified 46px `<Screen>` topbar, grouped sidebar, centered dialogs,
 * `<ConfirmDialog>` for close/prune, and `<ModalDialog>` for rename.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Badge, Button, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, LoadingState, PointDropdownMenu, Popover,
  PopoverContent, PopoverPortal, PopoverTrigger, Screen, ScreenToolbar, SearchBox, Select, Stack, StatusLight,
  TabCount, Tabs, TabsList, TabsTrigger, Tooltip, WORKING_SET_ROW_TRIGGER_SELECTOR,
  WorkingSetActionBar, WorkingSetControlRow, WorkingSetGroupTrigger, WorkingSetList, WorkingSetRow,
  WorkingSetSection, createNavigableItemHandlers, formatShortcutDisplay, isImeComposingEvent,
  usePersistedState, useScreenSidebarHosted, useScreenTabHost, type HelmxIconName,
} from '@helmx/ui'
import {
  useHostNodes, usePluginClientHost, usePluginCommand, usePluginContext, usePluginLocale, usePluginTranslator,
  usePlugins, useScreenDialog, useScreenParams,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY, buildChangesSplitTarget, buildTerminalScreenTarget, isPluginActive, parsePersistedCollapsedNodes,
  resolvePresetIcon, type TerminalListItem,
  type TerminalOverviewStatusFilter, type TerminalPreset,
} from './types.ts'
import {
  buildTerminalNodeOptions, buildTerminalProjectOptions, collectTerminalProjectKeys, computeTerminalStatusCounts,
  groupTerminalItems, isTerminalEmphasized, matchesTerminalSearch, parsePersistedTerminalGroupBy,
  resolveCollapsedTerminalGroupTone, resolveTerminalItemDisplay, resolveTerminalProjectKey,
  type TerminalCreateSeed, type TerminalGroupBy,
} from './list-model.ts'
import {
  buildNodeDisplayNames, getTerminalScreenRuntime,
  useNowTick, useTerminalActions, useTerminalItemMenus, useTerminalList, useTerminalLiveDocs,
  useTerminalPreferences, useTerminalRuntimeDetails, useTerminalViewportControls,
} from './live-docs.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { TerminalMoreMenu, TerminalViewport } from './TerminalViewport.tsx'
import { TerminalOverviewStage } from './TerminalOverviewStage.tsx'
import { TerminalTitlePopover } from './TerminalTitlePopover.tsx'
import { CreateTerminalDialog, PresetManagerDialog } from './TerminalDialogs.tsx'
import { TerminalShortcutsDialog, type TerminalShortcutCreateSeed } from './ShortcutDialogs.tsx'
import {
  TerminalActionMenu, TerminalActionMenuItems, TerminalCloseConfirmDialog, TerminalRenameModal,
  TerminalStatusLight, TerminalViewportToolbarControls,
} from './terminal-actions.tsx'

export interface TerminalWorkspaceScreenProps extends Partial<ScreenProps> {
  inlineDialog?: boolean
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

interface SidebarListProps {
  items: readonly TerminalListItem[]; presets: readonly TerminalPreset[]; activeId: string; isOverviewMode: boolean
  createDialogOpen: boolean; groupBy: TerminalGroupBy; onGroupByChange: (next: TerminalGroupBy) => void
  searchQuery: string; onSearchChange: (q: string) => void; nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap: ReadonlyMap<string, boolean>; collapsedGroups: Readonly<Record<string, boolean>>
  onToggleGroup: (groupKey: string) => void; onOpenOverview: () => void; onSelectTerminal: (id: string) => void
  onOpenSplitTerminal: (id: string) => void; onRequestRestart: (item: TerminalListItem) => void
  onRequestNewFromTerminal: (item: TerminalListItem) => void; onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void; onOpenCreate: (seed?: TerminalCreateSeed) => void
}

function shouldSkipTerminalRowClick(target: EventTarget | null, rowEl: HTMLElement): boolean {
  if (!(target instanceof Element)) return false
  const interactive = target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"], .helmx-working-set-row-actions')
  return interactive !== null && interactive !== rowEl
}

function TerminalSidebar(props: SidebarListProps): ReactNode {
  const {
    items, presets, activeId, isOverviewMode, createDialogOpen, groupBy, onGroupByChange, searchQuery, onSearchChange,
    nodeNames, nodeOnlineMap, collapsedGroups, onToggleGroup, onOpenOverview, onSelectTerminal, onOpenSplitTerminal,
    onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose, onOpenCreate,
  } = props
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const now = useNowTick()
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)
  const listContainerRef = useRef<HTMLDivElement | null>(null)

  const presetNameById = useMemo(() => new Map(presets.map((p) => [p.id, p.name])), [presets])
  const allProjectKeys = useMemo(() => collectTerminalProjectKeys(items), [items])
  const searchActive = searchQuery.trim() !== ''
  const filterOpen = searchOpen || searchActive

  const filtered = useMemo(
    () => (searchActive ? items.filter((i) => matchesTerminalSearch(i, searchQuery, nodeNames, presetNameById)) : items),
    [items, searchActive, searchQuery, nodeNames, presetNameById],
  )
  const groups = useMemo(
    () => groupTerminalItems({ items: filtered, groupBy, nodeNames, nodeOnlineMap, locale, allProjectKeys }),
    [filtered, groupBy, nodeNames, nodeOnlineMap, locale, allProjectKeys],
  )
  const visibleItemIds = useMemo(() => {
    const visible = new Set<string>()
    for (const g of groups) if (searchActive || collapsedGroups[g.key] !== true) for (const i of g.items) visible.add(i.id)
    return visible
  }, [groups, searchActive, collapsedGroups])

  const menus = useTerminalItemMenus(filtered, visibleItemIds, WORKING_SET_ROW_TRIGGER_SELECTOR)
  useEffect(() => { if (searchOpen) searchInputRef.current?.focus({ preventScroll: true }) }, [searchOpen])

  const groupByOptions: ReadonlyArray<{ value: TerminalGroupBy; label: string; icon: HelmxIconName }> = [
    { value: 'status', label: t(TERMINAL_COPY.groupByStatus), icon: 'activity' },
    { value: 'project', label: t(TERMINAL_COPY.groupByProject), icon: 'folder' },
    { value: 'node', label: t(TERMINAL_COPY.groupByNode), icon: 'server' },
  ]
  const currentGroupLabel = groupByOptions.find((o) => o.value === groupBy)?.label ?? t(TERMINAL_COPY.groupByStatus)
  const menuActions = { testIdPrefix: 'terminal-sidebar', onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose }
  const localNodeLabel = t(TERMINAL_COPY.localNode)

  return (
    <div className="term-sidebar" data-testid="terminal-sidebar">
      <WorkingSetActionBar>
        <Button
          size="sm" icon="layout-grid" aria-label={t(TERMINAL_COPY.allTerminalsOverview)}
          aria-current={isOverviewMode || activeId === '' ? 'page' : undefined} title={t(TERMINAL_COPY.allTerminalsOverview)}
          data-sidebar-nav-close="true" data-testid="terminal-sidebar-all-btn" onClick={onOpenOverview}
        >
          {t(TERMINAL_COPY.sidebarOverview)}
        </Button>
        <Button
          size="sm" icon="plus" aria-label={t(TERMINAL_COPY.newTerminal)} aria-current={createDialogOpen ? 'page' : undefined}
          title={`${t(TERMINAL_COPY.newTerminal)} (${formatShortcutDisplay(TERMINAL_SHORTCUTS['new-terminal'])})`}
          data-sidebar-nav-close="true" data-testid="terminal-sidebar-new-btn" onClick={() => onOpenCreate()}
        >
          {t(TERMINAL_COPY.newTerminal)}
        </Button>
      </WorkingSetActionBar>

      {items.length > 0 || searchActive ? (
        <WorkingSetControlRow
          start={
            <DropdownMenu open={groupMenuOpen} onOpenChange={setGroupMenuOpen}>
              <Tooltip content={t(TERMINAL_COPY.groupByLabel)} side="top">
                <DropdownMenuTrigger asChild>
                  <WorkingSetGroupTrigger
                    label={currentGroupLabel} data-testid="terminal-sidebar-group-by-btn"
                    aria-label={`${t(TERMINAL_COPY.groupByLabel)}: ${currentGroupLabel}`} aria-haspopup="menu" aria-expanded={groupMenuOpen}
                  />
                </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuPortal>
                <DropdownMenuContent align="start" sideOffset={4}>
                  {groupByOptions.map((o) => (
                    <DropdownMenuItem
                      key={o.value} icon={o.icon} checked={groupBy === o.value} aria-checked={groupBy === o.value}
                      data-testid={`terminal-sidebar-group-by-${o.value}`} onSelect={() => onGroupByChange(o.value)}
                    >
                      {o.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </DropdownMenu>
          }
          actions={
            <Tooltip content={filterOpen ? t(TERMINAL_COPY.collapseFilters) : t(TERMINAL_COPY.sidebarFilter)} side="top">
              <IconButton
                ref={filterToggleRef} variant="ghost" size="sm" className="term-sidebar-header-icon-btn"
                icon={<HelmxIcon name="list-filter" size={13} />} aria-label={t(TERMINAL_COPY.sidebarFilter)}
                active={filterOpen} data-testid="terminal-sidebar-filter-toggle"
                onClick={() => { if (filterOpen) { onSearchChange(''); setSearchOpen(false) } else setSearchOpen(true) }}
              />
            </Tooltip>
          }
        />
      ) : null}

      {filterOpen ? (
        <div className="term-sidebar-search">
          <SearchBox
            size="sm" surface="subtle" inputRef={searchInputRef} value={searchQuery}
            placeholder={t(TERMINAL_COPY.searchTerminals)} ariaLabel={t(TERMINAL_COPY.sidebarFilter)} clearLabel={t(TERMINAL_COPY.clearFilter)}
            onChange={onSearchChange} onCleared={() => searchInputRef.current?.focus()}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              if (event.key === 'ArrowDown') {
                const first = listContainerRef.current?.querySelector<HTMLButtonElement>(WORKING_SET_ROW_TRIGGER_SELECTOR)
                if (first) { event.preventDefault(); first.focus() }
                return
              }
              if (event.key !== 'Escape') return
              event.preventDefault(); event.stopPropagation()
              if (searchQuery !== '') onSearchChange('')
              else { setSearchOpen(false); filterToggleRef.current?.focus({ preventScroll: true }) }
            }}
          />
        </div>
      ) : null}

      <WorkingSetList ref={listContainerRef} variant="sections" keyboardNav>
        {groups.length === 0 ? (
          <EmptyState compact className="term-sidebar-empty" title={t(searchActive ? TERMINAL_COPY.noMatchingTerminals : TERMINAL_COPY.noTerminalsTitle)} />
        ) : (
          groups.map((group) => {
            const collapsed = !searchActive && collapsedGroups[group.key] === true
            const collapsedTone = collapsed ? resolveCollapsedTerminalGroupTone(group.items) : null
            const groupCreateLabel = t(group.kind === 'project' ? TERMINAL_COPY.projectSlotNew : TERMINAL_COPY.nodeSlotNew)
            return (
              <WorkingSetSection
                key={group.key} data-group-key={group.key} title={group.label} monoTitle={group.monoTitle}
                open={!collapsed} onToggle={() => onToggleGroup(group.key)} toggleTitle={group.title} count={group.items.length}
                badge={group.nodeOnline === false ? <Badge tone="warn">{t(TERMINAL_COPY.nodeOffline)}</Badge> : undefined}
                collapsedAttention={collapsedTone ? <StatusLight size="sm" tone={collapsedTone} label={t(TERMINAL_COPY.collapsedAttentionBadge)} title={t(TERMINAL_COPY.collapsedAttentionBadge)} /> : undefined}
                collapsedAttentionProps={collapsedTone ? { 'data-testid': group.nodeId !== undefined ? `terminal-node-collapsed-attention-${group.nodeId}` : `terminal-group-collapsed-attention-${group.key}` } : undefined}
                actions={group.createSeed ? (
                  <Tooltip content={groupCreateLabel} side="top">
                    <IconButton
                      variant="ghost" size="xs" tabIndex={-1} className="term-sidebar-section-new-btn"
                      icon={<HelmxIcon name="plus" size={13} />} label={groupCreateLabel} data-sidebar-nav-close="true"
                      onClick={() => onOpenCreate(group.createSeed)}
                    />
                  </Tooltip>
                ) : undefined}
              >
                <WorkingSetList role="list" keyboardNav={false}>
                  {group.items.map((item) => {
                    const d = resolveTerminalItemDisplay(item, { locale, now, localNodeLabel, nodeNames, presetNameById, allProjectKeys })
                    const metaSpan = (key: string, cls: string, text: string, title?: string): ReactNode => (
                      <span key={key} className={`term-sidebar-meta-item ${cls}`} title={title ?? text}>{text}</span>
                    )
                    const nodeMeta = item.nodeId !== 'local' && groupBy !== 'node' ? metaSpan('node', 'term-sidebar-meta-node mono', `@${d.nodeLabel}`, d.nodeLabel) : null
                    const projectMeta = groupBy !== 'project' && d.projectLabel ? metaSpan('project', 'term-sidebar-meta-project mono', d.projectLabel, item.cwd) : null
                    const metaParts: ReactNode[] = []
                    if (d.isAttention && d.summaryText !== undefined) {
                      if (nodeMeta) metaParts.push(nodeMeta)
                      else if (projectMeta) metaParts.push(projectMeta)
                      metaParts.push(metaSpan('summary', d.isErrorTone ? 'term-sidebar-meta-err' : 'term-sidebar-meta-warn', d.summaryText))
                    } else {
                      if (nodeMeta) metaParts.push(nodeMeta)
                      if (projectMeta) metaParts.push(projectMeta)
                      if (metaParts.length < 2 && d.presetName && d.presetName.trim() !== item.title.trim()) metaParts.push(metaSpan('preset', 'term-sidebar-meta-preset', d.presetName))
                      if (metaParts.length < 2 && d.summaryText !== undefined) metaParts.push(metaSpan('summary', 'term-sidebar-meta-summary', d.summaryText))
                    }
                    const { rowHandlers, buttonHandlers } = createNavigableItemHandlers({
                      onOpen: () => onSelectTerminal(item.id), onOpenSplit: () => onOpenSplitTerminal(item.id), shouldIgnoreRowEvent: shouldSkipTerminalRowClick,
                    })
                    return (
                      <WorkingSetRow
                        key={item.id} role="listitem" data-terminal-row-id={item.id} data-sidebar-nav-close="true"
                        title={item.title} titleTitle={item.title} active={item.id === activeId} quiet={!isTerminalEmphasized(item)}
                        triggerProps={{ 'data-sidebar-nav-close': 'true', ...buttonHandlers }}
                        status={d.status.tone !== null ? <TerminalStatusLight status={d.status} /> : undefined}
                        actionsProps={{ 'data-sidebar-nav-close': 'false' }}
                        actions={
                          <TerminalActionMenu
                            {...menuActions} item={item} open={menus.openBtnMenuId === item.id} closeMenu={menus.closeBtnMenu}
                            onOpenChange={(open) => { if (open) menus.closeContextMenu(); menus.setOpenBtnMenuId(open ? item.id : null) }}
                          />
                        }
                        meta={metaParts.length > 0 ? metaParts : undefined}
                        metaTrailing={d.relativeTime ? <span className="term-sidebar-row-time tabular-nums">{d.relativeTime}</span> : undefined}
                        {...rowHandlers}
                        {...menus.contextMenu.getTriggerProps(item.id)}
                      />
                    )
                  })}
                </WorkingSetList>
              </WorkingSetSection>
            )
          })
        )}
      </WorkingSetList>
      <PointDropdownMenu {...menus.contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {menus.contextTargetItem ? <TerminalActionMenuItems {...menuActions} item={menus.contextTargetItem} closeMenu={menus.closeContextMenu} /> : null}
      </PointDropdownMenu>
    </div>
  )
}

interface CreateDialogSeed { nodeId?: string; cwd?: string; presetId?: string; model?: string }

export function TerminalWorkspaceScreen(props: TerminalWorkspaceScreenProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const nodes = useHostNodes()
  const { plugins } = usePlugins()
  const screenScope = useScreenParams()
  const tabHost = useScreenTabHost()
  const runtimeStore = getTerminalScreenRuntime(usePluginClientHost())
  const isSplit = screenScope?.isSplit ?? props.isSplit ?? false
  const { hosted: sidebarHosted, closeMobileSidebar } = useScreenSidebarHosted()

  const changesPluginActive = useMemo(() => isPluginActive(plugins, 'builtin:changes'), [plugins])
  const { rawSessions, rawSummary, presets, ...liveDocs } = useTerminalLiveDocs()

  const params = screenScope?.params ?? props.params
  const setParams = screenScope?.setParams ?? props.setParams

  const openTerminalTarget = useCallback((target: string, options?: { tabMode?: 'preview' | 'pinned'; history?: 'push' | 'replace' }): void => {
    if (isSplit) ctx.openSplitScreen(target, options)
    else ctx.openScreen(target, options)
  }, [ctx, isSplit])

  const dialog = useScreenDialog({
    param: 'drawer', createParam: 'create',
    hasItem: (id) => id === 'presets' || id === 'shortcuts' || id === 'shortcuts-create' || id === 'toolbar',
    scope: { params, setParams },
  })

  const [sidebarSearchQuery, setSidebarSearchQuery] = useState('')
  const [overviewSearchQuery, setOverviewSearchQuery] = useState('')
  const [selectedNodeFilter, setSelectedNodeFilter] = useState('all')
  const [selectedProjectFilter, setSelectedProjectFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<TerminalOverviewStatusFilter>('all')
  const [sidebarPopoverOpen, setSidebarPopoverOpen] = useState(false)
  const [titlePopoverOpen, setTitlePopoverOpen] = useState(false)
  const [pendingMacroSeed, setPendingMacroSeed] = useState<TerminalShortcutCreateSeed | null>(null)
  const [createSeed, setCreateSeed] = useState<CreateDialogSeed>({})

  const createDialogOpen = dialog.creating
  const presetsDialogOpen = dialog.itemId === 'presets'
  const keybindingDialogOpen = dialog.itemId === 'shortcuts' || dialog.itemId === 'shortcuts-create'
  const toolbarDialogOpen = dialog.itemId === 'toolbar'

  const [sidebarGroupBy, setSidebarGroupBy] = usePersistedState<TerminalGroupBy>('terminal-sidebar-group-by', 'status', { tier: 'local', parse: parsePersistedTerminalGroupBy })
  const [overviewGroupBy, setOverviewGroupBy] = usePersistedState<TerminalGroupBy>('terminal-overview-group-by', 'status', { tier: 'local', parse: parsePersistedTerminalGroupBy })
  const [sidebarCollapsedGroups, setSidebarCollapsedGroups] = usePersistedState<Record<string, boolean>>('terminal-sidebar-collapsed-groups', {}, { tier: 'local', parse: parsePersistedCollapsedNodes })
  const [overviewCollapsedGroups, setOverviewCollapsedGroups] = usePersistedState<Record<string, boolean>>('terminal-overview-collapsed-groups', {}, { tier: 'local', parse: parsePersistedCollapsedNodes })

  const preferences = useTerminalPreferences()
  const paramId = params?.['id'] ?? ''
  const hasOpenSessions = liveDocs.sessions.some((session) => session.desiredState !== 'closing')
  const showList = tabHost.active && hasOpenSessions && (paramId === '' || sidebarHosted || sidebarPopoverOpen)
  const showDetails = tabHost.active && titlePopoverOpen && paramId !== ''
  const runtimeById = useTerminalRuntimeDetails(runtimeStore, { rawSessions, rawSummary }, {
    enabled: showList || showDetails, force: showDetails, watchVisibility: showList,
  })
  const terminals = useTerminalList(liveDocs, nodes, runtimeById)
  const nodeNames = useMemo(() => buildNodeDisplayNames(nodes, t(TERMINAL_COPY.localNode)), [nodes, t])
  const nodeOnlineMap = useMemo(() => new Map((nodes ?? []).map((n) => [n.id, n.online])), [nodes])

  useEffect(() => {
    if (!tabHost.active) return
    if (params?.['create'] === '1' && setParams === undefined) {
      if (!dialog.creating) {
        setCreateSeed({ nodeId: params?.['node'] || undefined })
        dialog.openCreate()
      }
    } else if (params?.['presets'] === '1') dialog.openItem('presets', { presets: undefined })
    else if (params?.['shortcuts'] === '1') dialog.openItem('shortcuts', { shortcuts: undefined })
    else if (params?.['toolbar'] === '1') dialog.openItem('toolbar', { toolbar: undefined })
    else if (params?.['drawer'] && setParams === undefined) {
      const d = params?.['drawer']
      if ((d === 'presets' || d === 'shortcuts' || d === 'shortcuts-create' || d === 'toolbar') && dialog.itemId !== d) dialog.openItem(d)
    } else if (params?.['attention'] === 'next' && rawSummary !== undefined && rawSessions !== undefined) {
      const attentionList = terminals.filter((i) => i.agentSignal.kind === 'needs_attention' || i.unreadAttention)
      const nextTarget = attentionList.find((i) => i.id !== paramId) ?? attentionList[0] ?? terminals[0]
      setParams?.({ attention: undefined })
      if (nextTarget) openTerminalTarget(buildTerminalScreenTarget({ id: nextTarget.id }))
    }
  }, [params, setParams, dialog, terminals, openTerminalTarget, rawSessions, rawSummary, paramId, tabHost.active])

  const activeTerminal = useMemo(
    () => terminals.find((item) => item.id === paramId),
    [paramId, terminals],
  )
  const isMissingTerminal = paramId !== '' && activeTerminal === undefined
  const isDocsLoaded = rawSessions !== undefined || rawSummary !== undefined
  const isOverviewMode = !isMissingTerminal && activeTerminal === undefined && terminals.length > 0
  const activeTerminalId = activeTerminal?.id
  const hasActiveTerminal = activeTerminal !== undefined
  const viewport = useTerminalViewportControls(activeTerminalId, preferences, (mode) => {
    setPendingMacroSeed(null)
    dialog.openItem(mode)
  }, runtimeStore.update)
  const { controllerRef, viewportState, shortcutsPopoverOpen } = viewport

  usePluginCommand('search-terminal', () => controllerRef.current?.openSearch(), { enabled: hasActiveTerminal })
  usePluginCommand('toggle-sendbox', () => controllerRef.current?.toggleSendBox(), { enabled: hasActiveTerminal })
  usePluginCommand('open-macros', viewport.toggleShortcuts, { enabled: hasActiveTerminal })
  usePluginCommand('clear-terminal', () => void controllerRef.current?.clearTerminal(), { enabled: hasActiveTerminal })

  useEffect(() => setTitlePopoverOpen(false), [activeTerminalId])

  const nodeOptions = useMemo(() => buildTerminalNodeOptions(terminals, nodeNames, locale), [terminals, nodeNames, locale])
  const projectOptions = useMemo(() => buildTerminalProjectOptions(terminals, locale), [terminals, locale])

  useEffect(() => { if (selectedNodeFilter !== 'all' && !nodeOptions.some((o) => o.nodeId === selectedNodeFilter)) setSelectedNodeFilter('all') }, [selectedNodeFilter, nodeOptions])
  useEffect(() => { if (selectedProjectFilter !== 'all' && !projectOptions.some((o) => o.key === selectedProjectFilter)) setSelectedProjectFilter('all') }, [selectedProjectFilter, projectOptions])

  const overviewStatusCounts = useMemo(
    () => computeTerminalStatusCounts(terminals.filter((i) =>
      (selectedNodeFilter === 'all' || i.nodeId === selectedNodeFilter) &&
      (selectedProjectFilter === 'all' || resolveTerminalProjectKey(i) === selectedProjectFilter),
    )),
    [terminals, selectedNodeFilter, selectedProjectFilter],
  )

  const handleSelectTerminal = useCallback((id: string): void => {
    setSidebarPopoverOpen(false)
    openTerminalTarget(buildTerminalScreenTarget({ id }))
  }, [openTerminalTarget])

  const handleOpenSplitTerminal = useCallback((id: string): void => {
    setSidebarPopoverOpen(false); ctx.openSplitScreen(buildTerminalScreenTarget({ id }))
  }, [ctx])

  const handleOpenOverview = useCallback((): void => {
    setSidebarPopoverOpen(false)
    openTerminalTarget(buildTerminalScreenTarget())
  }, [openTerminalTarget])

  const closeCreateDialog = useCallback(() => {
    dialog.close({ node: undefined, cwd: undefined, preset: undefined, model: undefined })
    setCreateSeed({})
  }, [dialog])

  const handleOpenCreateDialog = useCallback((explicitNodeId?: string, explicitCwd?: string): void => {
    setSidebarPopoverOpen(false)
    const inheritedNodeId = explicitNodeId ?? activeTerminal?.nodeId
    const inheritedCwd = explicitCwd !== undefined ? explicitCwd : explicitNodeId !== undefined && explicitNodeId !== activeTerminal?.nodeId ? undefined : activeTerminal?.cwd
    setCreateSeed({ nodeId: inheritedNodeId, cwd: inheritedCwd })
    dialog.openCreate({ node: inheritedNodeId || undefined })
  }, [activeTerminal, dialog])

  const handleNewFromTerminal = useCallback((item: TerminalListItem): void => {
    setSidebarPopoverOpen(false)
    setCreateSeed({ nodeId: item.nodeId, cwd: item.cwd, presetId: item.presetId, model: item.model })
    dialog.openCreate({ node: item.nodeId || undefined })
  }, [dialog])

  const handleCreated = useCallback((terminalId: string): void => {
    closeCreateDialog()
    openTerminalTarget(buildTerminalScreenTarget({ id: terminalId }), { tabMode: 'pinned' })
  }, [closeCreateDialog, openTerminalTarget])

  const actions = useTerminalActions({
    requestIdPrefix: 'dup',
    onDuplicated: handleCreated,
    onClosed: (target) => {
      setSidebarPopoverOpen(false)
      if (target.id === paramId) {
        if (tabHost.closeTab) tabHost.closeTab({ force: true })
        else ctx.closeScreen?.(buildTerminalScreenTarget({ id: target.id }), { force: true })
      }
      closeMobileSidebar?.()
    },
  })

  const sidebarElement = (
    <TerminalSidebar
      items={terminals} presets={presets} activeId={activeTerminal?.id ?? ''} isOverviewMode={isOverviewMode}
      createDialogOpen={createDialogOpen} groupBy={sidebarGroupBy} onGroupByChange={setSidebarGroupBy}
      searchQuery={sidebarSearchQuery} onSearchChange={setSidebarSearchQuery} nodeNames={nodeNames} nodeOnlineMap={nodeOnlineMap}
      collapsedGroups={sidebarCollapsedGroups} onToggleGroup={(k) => setSidebarCollapsedGroups({ ...sidebarCollapsedGroups, [k]: !sidebarCollapsedGroups[k] })}
      onOpenOverview={handleOpenOverview} onSelectTerminal={handleSelectTerminal} onOpenSplitTerminal={handleOpenSplitTerminal}
      onRequestRestart={(item) => void actions.restart(item)} onRequestNewFromTerminal={handleNewFromTerminal}
      onRequestRename={actions.startRename} onRequestClose={actions.requestClose}
      onOpenCreate={(seed) => handleOpenCreateDialog(seed?.nodeId, seed?.cwd)}
    />
  )

  const isMultiDocTerminalTab = tabHost.multiDocHosted && paramId !== ''
  const topbarActions = (
    <>
      {!sidebarHosted ? (
        <Popover open={sidebarPopoverOpen} onOpenChange={setSidebarPopoverOpen}>
          <PopoverTrigger asChild><IconButton variant="ghost" size="sm" icon="list-tree" label={t(TERMINAL_COPY.screenTitle)} /></PopoverTrigger>
          <PopoverPortal><PopoverContent align="end" className="term-sidebar-popover">{sidebarElement}</PopoverContent></PopoverPortal>
        </Popover>
      ) : null}
      {activeTerminal ? (
        <>
          <TerminalViewportToolbarControls terminal={activeTerminal} {...viewport.toolbarProps} sendBoxDesktopOnly />
          {changesPluginActive ? (
            <IconButton
              variant="ghost" size="sm" icon="file-diff" label={t(TERMINAL_COPY.splitChanges)} className="term-topbar-desktop-only"
              data-testid="terminal-split-changes-btn"
              onClick={() => ctx.openSplitScreen(buildChangesSplitTarget(activeTerminal.conversationId, activeTerminal.id))}
            />
          ) : null}
        </>
      ) : null}
      <TerminalMoreMenu
        terminal={activeTerminal} viewportState={viewportState} controllerRef={controllerRef} inline={props.inlineDialog}
        onOpenPresets={() => dialog.openItem('presets')} onOpenShortcutsManager={() => dialog.openItem('shortcuts')}
        onOpenToolbarManager={() => dialog.openItem('toolbar')} onOpenCreate={() => handleOpenCreateDialog()}
        onRequestDuplicate={activeTerminal ? () => void actions.duplicate(activeTerminal) : undefined}
        onRequestNewFromTerminal={activeTerminal ? () => handleNewFromTerminal(activeTerminal) : undefined}
        onRequestRename={activeTerminal ? () => actions.startRename(activeTerminal) : undefined}
        onRestart={activeTerminal ? () => void actions.restart(activeTerminal) : undefined}
        onRequestClose={activeTerminal ? () => actions.requestClose(activeTerminal) : undefined}
      />
      <Button
        variant="primary" size="sm" icon="plus" className="term-topbar-new-terminal-btn" data-testid="terminal-topbar-new-terminal"
        title={`${t(TERMINAL_COPY.newTerminal)} (${formatShortcutDisplay(TERMINAL_SHORTCUTS['new-terminal'])})`} onClick={() => handleOpenCreateDialog()}
      >
        <span className="pane-action-label">{t(TERMINAL_COPY.newTerminal)}</span>
      </Button>
    </>
  )

  const statusTabs: ReadonlyArray<{ value: TerminalOverviewStatusFilter; label: string; count: number; show: boolean }> = [
    { value: 'all', label: t(TERMINAL_COPY.statusFilterAll), count: overviewStatusCounts.all, show: true },
    { value: 'attention', label: t(TERMINAL_COPY.statusFilterAttention), count: overviewStatusCounts.attention, show: true },
    { value: 'running', label: t(TERMINAL_COPY.statusFilterRunning), count: overviewStatusCounts.running, show: true },
    { value: 'unread', label: t(TERMINAL_COPY.statusFilterUnread), count: overviewStatusCounts.unread, show: overviewStatusCounts.unread > 0 || statusFilter === 'unread' },
    { value: 'idle', label: t(TERMINAL_COPY.statusFilterIdle), count: overviewStatusCounts.idle, show: overviewStatusCounts.idle > 0 || statusFilter === 'idle' },
    { value: 'exited', label: t(TERMINAL_COPY.statusFilterExited), count: overviewStatusCounts.exited, show: true },
  ]

  const overviewToolbar = isOverviewMode ? (
    <ScreenToolbar
      className="term-overview-toolbar" label={t(TERMINAL_COPY.allTerminalsOverview)}
      actions={
        <SearchBox
          variant="toolbar" size="sm" className="term-overview-search-box" value={overviewSearchQuery}
          placeholder={t(TERMINAL_COPY.searchTerminals)} ariaLabel={t(TERMINAL_COPY.sidebarFilter)} clearLabel={t(TERMINAL_COPY.clearFilter)}
          onChange={setOverviewSearchQuery}
        />
      }
    >
      <Tabs variant="segmented" size="sm" value={statusFilter} onValueChange={(next) => setStatusFilter(next as TerminalOverviewStatusFilter)}>
        <TabsList aria-label={t(TERMINAL_COPY.allTerminalsOverview)}>
          {statusTabs.filter((tab) => tab.show).map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value} data-testid={`terminal-overview-filter-${tab.value}`}>
              {tab.label}<TabCount>{tab.count}</TabCount>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="term-overview-filter-selects">
        {projectOptions.length > 0 || selectedProjectFilter !== 'all' ? (
          <Select
            size="sm" className="term-overview-filter-select" aria-label={t(TERMINAL_COPY.projectFilterLabel)} value={selectedProjectFilter}
            options={[{ value: 'all', label: t(TERMINAL_COPY.projectFilterAll) }, ...projectOptions.map((o) => ({ value: o.key, label: o.label }))]}
            onChange={(e) => setSelectedProjectFilter(e.target.value || 'all')}
          />
        ) : null}
        {nodeOptions.length >= 2 || selectedNodeFilter !== 'all' ? (
          <Select
            size="sm" className="term-overview-filter-select" aria-label={t(TERMINAL_COPY.nodeFilterLabel)} value={selectedNodeFilter}
            options={[{ value: 'all', label: t(TERMINAL_COPY.allNodes) }, ...nodeOptions.map((o) => ({ value: o.nodeId, label: o.label }))]}
            onChange={(e) => setSelectedNodeFilter(e.target.value || 'all')}
          />
        ) : null}
        <Select<TerminalGroupBy>
          size="sm" className="term-overview-filter-select term-overview-group-select" prefixIcon="layers"
          aria-label={t(TERMINAL_COPY.groupByLabel)} value={overviewGroupBy}
          options={[
            { value: 'status', label: t(TERMINAL_COPY.groupByStatus) },
            { value: 'project', label: t(TERMINAL_COPY.groupByProject) },
            { value: 'node', label: t(TERMINAL_COPY.groupByNode) },
          ]}
          onChange={(e) => setOverviewGroupBy(e.target.value as TerminalGroupBy)}
        />
      </div>
    </ScreenToolbar>
  ) : undefined

  const hasOverlayOpen = createDialogOpen || presetsDialogOpen || keybindingDialogOpen || toolbarDialogOpen ||
    actions.renamingItem !== null || actions.pendingCloseItem !== null || actions.confirmPruneOpen ||
    titlePopoverOpen || shortcutsPopoverOpen || sidebarPopoverOpen

  return (
    <Screen
      layout={isOverviewMode ? 'contained' : 'full-bleed'} toolbar={overviewToolbar} className="term-screen"
      title={activeTerminal ? activeTerminal.title : t(TERMINAL_COPY.allTerminalsOverview)}
      titlePopover={activeTerminal ? (
        <TerminalTitlePopover terminal={activeTerminal} presets={presets} nodeNames={nodeNames} onRequestRename={() => { setTitlePopoverOpen(false); actions.startRename(activeTerminal) }} />
      ) : undefined}
      titlePopoverOpen={activeTerminal ? titlePopoverOpen : undefined}
      onTitlePopoverOpenChange={activeTerminal ? setTitlePopoverOpen : undefined}
      sidebar={sidebarElement} sidebarTitle={t(TERMINAL_COPY.screenTitle)}
      // Header title follows the open terminal in every hosting mode: the split pane is hosted
      // (title slot) but never `multiDocHosted`, so keying on it left the screen name there.
      tabTitle={activeTerminal ? activeTerminal.title : isMultiDocTerminalTab ? paramId : isOverviewMode ? t(TERMINAL_COPY.allTerminalsOverview) : undefined}
      tabIcon={activeTerminal ? resolvePresetIcon(activeTerminal.presetId, presets) : isMissingTerminal ? 'terminal' : undefined}
      tabTooltip={activeTerminal ? `${activeTerminal.nodeId} · ${activeTerminal.cwd}` : undefined}
      actions={topbarActions}
    >
      <div className={`term-workspace${isOverviewMode ? ' term-workspace--overview' : ''}`}>
        <div className={`term-stage-body${isOverviewMode ? ' term-stage-body--overview' : ''}`}>
          {activeTerminal !== undefined ? (
            <TerminalViewport
              key={activeTerminal.id} terminal={activeTerminal} active={tabHost.active} autoFocusOnActivate autoFocusBlocked={hasOverlayOpen}
              {...viewport.viewportProps} inlineDialog={props.inlineDialog}
              onSaveDraftAsMacro={(draftText, proc) => {
                setPendingMacroSeed({ text: draftText, process: proc ?? activeTerminal.activeProcess ?? activeTerminal.presetId })
                dialog.openItem('shortcuts')
              }}
              onRestart={() => void actions.restart(activeTerminal)}
              wsOptionsOverride={props.wsOptionsOverride} xtermCtors={props.xtermCtors}
            />
          ) : isMissingTerminal ? (
            <div className="term-empty-stage">
              {!isDocsLoaded ? <LoadingState label={t(TERMINAL_COPY.loading)} /> : (
                <EmptyState
                  icon="terminal" title={t(TERMINAL_COPY.terminalNotFoundTitle)} hint={t(TERMINAL_COPY.terminalNotFoundDesc)}
                  action={
                    <Stack direction="horizontal" gap="sm" wrap>
                      {tabHost.multiDocHosted && tabHost.closeTab ? (
                        <Button variant="secondary" size="md" icon="x" onClick={() => tabHost.closeTab?.({ force: true })}>{t(TERMINAL_COPY.closeTab)}</Button>
                      ) : null}
                      <Button variant="secondary" size="md" icon="layout-grid" onClick={handleOpenOverview}>{t(TERMINAL_COPY.backToOverview)}</Button>
                      <Button variant="primary" size="md" icon="plus" onClick={() => handleOpenCreateDialog()}>{t(TERMINAL_COPY.newTerminal)}</Button>
                    </Stack>
                  }
                />
              )}
            </div>
          ) : terminals.length === 0 ? (
            <div className="term-empty-stage">
              <EmptyState
                icon="terminal" title={t(TERMINAL_COPY.noTerminalsTitle)} hint={t(TERMINAL_COPY.noTerminalsDesc)}
                action={<Button variant="primary" size="md" icon="plus" onClick={() => handleOpenCreateDialog()}>{t(TERMINAL_COPY.newTerminal)}</Button>}
              />
            </div>
          ) : (
            <TerminalOverviewStage
              items={terminals} presets={presets} nodeNames={nodeNames} nodeOnlineMap={nodeOnlineMap}
              groupBy={overviewGroupBy} collapsedGroups={overviewCollapsedGroups}
              onToggleGroup={(k) => setOverviewCollapsedGroups({ ...overviewCollapsedGroups, [k]: !overviewCollapsedGroups[k] })}
              selectedNodeFilter={selectedNodeFilter} selectedProjectFilter={selectedProjectFilter} onSelectProjectFilter={setSelectedProjectFilter}
              statusFilter={statusFilter} searchQuery={overviewSearchQuery}
              onSelectTerminal={handleSelectTerminal} onOpenSplitTerminal={handleOpenSplitTerminal}
              onRequestRestart={(item) => void actions.restart(item)} onRequestNewFromTerminal={handleNewFromTerminal}
              onRequestRename={actions.startRename} onRequestClose={actions.requestClose}
              onPruneExited={() => actions.setConfirmPruneOpen(true)} pruningExited={actions.pruningExited}
              onResetFilters={() => { setSelectedNodeFilter('all'); setSelectedProjectFilter('all'); setStatusFilter('all'); setOverviewSearchQuery('') }}
            />
          )}
        </div>

        <CreateTerminalDialog
          open={createDialogOpen} inline={props.inlineDialog} nodes={nodes} presets={presets} sessions={liveDocs.sessions}
          initialNodeId={createSeed.nodeId ?? (params?.['node'] || undefined)} initialCwd={createSeed.cwd ?? params?.['cwd']}
          initialPresetId={createSeed.presetId ?? params?.['preset']} initialModel={createSeed.model ?? params?.['model']}
          onClose={closeCreateDialog} onCreated={handleCreated}
        />

        <PresetManagerDialog open={presetsDialogOpen} inline={props.inlineDialog} presets={presets} onClose={() => dialog.close()} />

        <TerminalShortcutsDialog
          open={keybindingDialogOpen || toolbarDialogOpen} inline={props.inlineDialog}
          initialTab={toolbarDialogOpen ? 'keybar' : 'macros'} initialMode={dialog.itemId === 'shortcuts-create' ? 'create' : 'list'}
          initialCreateSeed={keybindingDialogOpen ? pendingMacroSeed : null} presets={presets}
          onClose={() => { setPendingMacroSeed(null); dialog.close() }} preferencesOverride={preferences}
        />

        <ConfirmDialog
          open={actions.confirmPruneOpen} onOpenChange={actions.setConfirmPruneOpen}
          title={t(TERMINAL_COPY.pruneExitedConfirmTitle)} description={t(TERMINAL_COPY.pruneExitedConfirmDesc)}
          confirmText={t(TERMINAL_COPY.pruneExited)} cancelText={t(TERMINAL_COPY.cancel)}
          danger pending={actions.pruningExited} inline={props.inlineDialog}
          onConfirm={() => void actions.confirmPruneExited(selectedNodeFilter)} onCancel={() => actions.setConfirmPruneOpen(false)}
        />

        <TerminalCloseConfirmDialog
          item={actions.pendingCloseItem} pending={actions.closing} inline={props.inlineDialog} showItemContext
          onConfirm={(item) => void actions.executeClose(item)} onClose={() => actions.setPendingCloseItem(null)}
        />

        <TerminalRenameModal
          open={actions.renamingItem !== null} value={actions.renameDraft} pending={actions.renaming} error={actions.renameError} inline={props.inlineDialog}
          onChange={actions.setRenameDraft} onConfirm={() => void actions.confirmRename()} onClose={() => actions.setRenamingItem(null)}
        />
      </div>
    </Screen>
  )
}

export { TerminalActivityPreview } from './TerminalActivityPreview.tsx'
