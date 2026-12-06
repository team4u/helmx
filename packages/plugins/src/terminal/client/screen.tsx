/**
 * Full-screen Terminal Workspace (`screen:builtin:terminal/workspace`):
 * - Single unified 46px `<Screen layout="full-bleed">` topbar (ZERO `.term-viewport-bar`):
 *   Desktop (`> 680px`): `[SendBox]` + `[Split Diff]` (when `builtin:changes` active) + `[...]` + `[+ 新建终端]`;
 *   Mobile (`<= 680px`): `[...]` + `[+]` (plus host `[N]` tab count), giving the title 200+ px of calm space;
 * - Sidebar grouped by compute node with 3-axis status indicator (`processState`, `agentSignal`,
 *   `unreadAttention`) and `<SearchBox surface="subtle" size="sm">`;
 * - Right-side `520~560px` `<DetailDrawer>` for creating terminals and managing CLI presets;
 * - `<ConfirmDialog danger />` for terminal close and `<ModalDialog>` for rename.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './xterm.css'
import './terminal.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ScreenProps } from '@helmx/protocol/browser'
import {
  Button,
  ConfirmDialog,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  ModalDialog,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
  Screen,
  ScreenToolbar,
  SearchBox,
  StatusLight,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  TabStrip,
  usePersistedState,
  useScreenSidebarHosted,
  useScreenTabHost,
  type TabStripItem,
} from '@helmx/ui'
import {
  useHostNodes,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginTranslator,
  usePlugins,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DEFAULT_FONT_SIZE,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  buildChangesSplitTarget,
  buildTerminalScreenTarget,
  formatErrorMessage,
  isPluginActive,
  parsePersistedCollapsedNodes,
  parsePersistedRecentOpenedAt,
  parsePresetsDoc,
  parseSessionsDoc,
  parseSummaryDoc,
  parseTerminalListRuntimeDetails,
  pruneRecentOpenedAt,
  recordRecentOpenedAt,
  resolvePresetIcon,
  resolveTerminalStatusPresentation,
  synthesizeTerminalList,
  type TerminalListItem,
  type TerminalPreset,
  type TerminalRuntimeDetail,
} from './types.ts'
import {
  TERMINAL_INPUT_COPY,
  TERMINAL_PREFERENCES_DOC,
  parseDesktopShortcutPinned,
  parsePreferencesDoc,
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
  KeybindingManagerDrawer,
  MobileToolbarManagerDrawer,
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
  desktopNotifications: false,
  keybarVisibility: 'auto',
  keybarChecked: false,
}

interface SidebarListProps {
  items: readonly TerminalListItem[]
  presets: readonly TerminalPreset[]
  activeId: string
  searchQuery: string
  onSearchChange: (q: string) => void
  nodeNames: ReadonlyMap<string, string>
  collapsedNodes: Readonly<Record<string, boolean>>
  onToggleNode: (nodeId: string) => void
  onOpenOverview: () => void
  onSelectTerminal: (id: string) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
  onOpenCreate: (nodeId?: string) => void
}

function TerminalSidebar({
  items,
  presets,
  activeId,
  searchQuery,
  onSearchChange,
  nodeNames,
  collapsedNodes,
  onToggleNode,
  onOpenOverview,
  onSelectTerminal,
  onRequestRename,
  onRequestClose,
  onOpenCreate,
}: SidebarListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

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
    return Array.from(groups.entries()).sort(([a], [b]) => {
      if (a === 'local') return -1
      if (b === 'local') return 1
      return a.localeCompare(b)
    })
  }, [filtered])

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
        className={`term-sidebar-row term-sidebar-overview-row${activeId === '' ? ' term-sidebar-row--active' : ''}`}
      >
        <button
          type="button"
          className="term-sidebar-row-main"
          data-sidebar-nav-close="true"
          data-testid="terminal-sidebar-all-btn"
          aria-current={activeId === '' ? 'page' : undefined}
          onClick={onOpenOverview}
        >
          <HelmxIcon name="layout-grid" size={14} />
          <span className="term-sidebar-row-title">{t(TERMINAL_COPY.allTerminals)}</span>
          <span className="term-node-group-count term-sidebar-overview-count">{items.length}</span>
        </button>
      </div>

      <div className="term-sidebar-groups">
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
              nodeNames.get(nodeId) ??
              (nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId)
            return (
              <div key={nodeId} className="term-node-group">
                <div className="term-node-group-head">
                  <button
                    type="button"
                    className="term-node-group-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => onToggleNode(nodeId)}
                  >
                    <HelmxIcon
                      name={collapsed ? 'chevron-right' : 'chevron-down'}
                      size={12}
                    />
                    <HelmxIcon name={nodeId === 'local' ? 'laptop' : 'server'} size={12} />
                    <span className="term-node-group-name">{nodeLabel}</span>
                    <span className="term-node-group-count">{groupItems.length}</span>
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
                      return (
                        <div
                          key={item.id}
                          role="listitem"
                          className={`term-sidebar-row${isActive ? ' term-sidebar-row--active' : ''}`}
                        >
                          <button
                            type="button"
                            className="term-sidebar-row-main"
                            data-sidebar-nav-close="true"
                            aria-current={isActive ? 'page' : undefined}
                            onClick={() => onSelectTerminal(item.id)}
                          >
                            {status.tone !== null ? (
                              <StatusLight
                                size="sm"
                                tone={status.tone}
                                label={status.badgeLabel ?? status.tooltip}
                                title={status.tooltip}
                              />
                            ) : null}
                            <HelmxIcon
                              name={resolvePresetIcon(item.presetId, presets)}
                              size={13}
                            />
                            <div className="term-sidebar-row-text">
                              <span className="term-sidebar-row-title">{item.title}</span>
                              <span className="term-sidebar-row-cwd mono">{item.cwd}</span>
                            </div>
                          </button>

                          <div className="term-sidebar-row-trailing">
                            <div className="term-sidebar-row-actions">
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="edit-3"
                                label={t(TERMINAL_COPY.rename)}
                                onClick={() => onRequestRename(item)}
                              />
                              <IconButton
                                variant="ghost"
                                size="xs"
                                icon="x"
                                label={t(TERMINAL_COPY.closeTerminal)}
                                onClick={() => onRequestClose(item)}
                              />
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

  const changesPluginActive = useMemo(
    () => isPluginActive(plugins, 'builtin:changes'),
    [plugins],
  )

  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const rawPreferences = usePluginDoc(TERMINAL_PREFERENCES_DOC)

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

  const [runtimeById, setRuntimeById] = useState<Map<string, TerminalRuntimeDetail>>(
    () => new Map(),
  )
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedNodeFilter, setSelectedNodeFilter] = useState('all')
  const [sidebarPopoverOpen, setSidebarPopoverOpen] = useState(false)
  const [titlePopoverOpen, setTitlePopoverOpen] = useState(false)
  const [createDrawerNodeId, setCreateDrawerNodeId] = useState<string | undefined>(undefined)
  const [createDrawerOpen, setCreateDrawerOpen] = useState(false)
  const [presetsDrawerOpen, setPresetsDrawerOpen] = useState(false)
  const [keybindingDrawerOpen, setKeybindingDrawerOpen] = useState(false)
  const [toolbarDrawerOpen, setToolbarDrawerOpen] = useState(false)
  const [pendingCloseItem, setPendingCloseItem] = useState<TerminalListItem | null>(null)
  const [closing, setClosing] = useState(false)
  const [renamingItem, setRenamingItem] = useState<TerminalListItem | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [viewportState, setViewportState] = useState<TerminalViewportUiState>(
    DEFAULT_VIEWPORT_UI_STATE,
  )
  const viewportControllerRef = useRef<TerminalViewportController | null>(null)

  const [collapsedNodes, setCollapsedNodes] = usePersistedState<Record<string, boolean>>(
    'sidebar-collapsed-nodes',
    {},
    {
      tier: 'local',
      parse: parsePersistedCollapsedNodes,
    },
  )
  const [recentOpenedAt, setRecentOpenedAt] = usePersistedState<Record<string, number>>(
    'recent-terminal-opened-at',
    {},
    {
      tier: 'local',
      parse: parsePersistedRecentOpenedAt,
    },
  )
  const [shortcutsPinned, setShortcutsPinned] = usePersistedState<boolean>(
    'desktop-shortcuts-pinned',
    false,
    {
      tier: 'local',
      parse: parseDesktopShortcutPinned,
    },
  )

  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const { byId: summaryById } = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  const preferences = useMemo(() => parsePreferencesDoc(rawPreferences), [rawPreferences])

  const terminals = useMemo(
    () => synthesizeTerminalList(sessions, summaryById, runtimeById, nodes),
    [sessions, summaryById, runtimeById, nodes],
  )

  const nodeNames = useMemo(() => {
    const map = new Map<string, string>()
    if (nodes) {
      for (const n of nodes) {
        map.set(n.id, n.hostname || (n.id === 'local' ? t(TERMINAL_COPY.localNode) : n.id))
      }
    }
    return map
  }, [nodes, t])

  // Sync deep-link query params (?create=1, ?presets=1, ?shortcuts=1, ?toolbar=1, ?attention=next, ?node=...)
  useEffect(() => {
    if (params['create'] === '1') {
      setCreateDrawerNodeId(params['node'])
      setCreateDrawerOpen(true)
      updateParams({ create: undefined, node: undefined })
    } else if (params['presets'] === '1') {
      setPresetsDrawerOpen(true)
      updateParams({ presets: undefined })
    } else if (params['shortcuts'] === '1') {
      setKeybindingDrawerOpen(true)
      updateParams({ shortcuts: undefined })
    } else if (params['toolbar'] === '1') {
      setToolbarDrawerOpen(true)
      updateParams({ toolbar: undefined })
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
  }, [params, updateParams, terminals, tabHost.multiDocHosted, ctx])

  const paramId = params['id'] ?? ''
  const activeTerminal = useMemo(() => {
    if (paramId !== '') {
      return terminals.find((item) => item.id === paramId)
    }
    return tabHost.multiDocHosted ? undefined : terminals[0]
  }, [paramId, terminals, tabHost.multiDocHosted])

  const isOverviewMode = activeTerminal === undefined && terminals.length > 0

  const touchRecentTerminal = useCallback(
    (id: string): void => {
      if (!id) return
      setRecentOpenedAt((prev) => recordRecentOpenedAt(prev, id))
    },
    [setRecentOpenedAt],
  )

  const activeTerminalId = activeTerminal?.id

  // Reset title detail popover when switching terminals or entering Overview.
  useEffect(() => {
    setTitlePopoverOpen(false)
  }, [activeTerminalId])

  // Track recent activation timestamp whenever an active terminal opens or switches.
  useEffect(() => {
    if (!activeTerminalId) return
    touchRecentTerminal(activeTerminalId)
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

  // Hydrate rich runtime fields (`lastActivityAt`, `foregroundCommand`, `paneTitle`, `agentSignal`,
  // `exitCode`, `errorMessage`, `nodeOnline`) via `list` whenever Overview mounts or discrete docs change.
  useEffect(() => {
    if (!isOverviewMode) return
    let cancelled = false
    void ctx
      .callAction('list', {})
      .then((res) => {
        if (cancelled) return
        mergeRuntimeDetails(res)
      })
      .catch(() => {
        // Keep rendering calm overview from sessions + summary docs on transient errors.
      })
    return () => {
      cancelled = true
    }
  }, [isOverviewMode, rawSessions, rawSummary, ctx, mergeRuntimeDetails])

  // Hydrate fresh runtime details (`cols`, `rows`, `foregroundCommand`, `paneTitle`,
  // `lastActivityAt`, `attachedClients`) whenever the topbar title detail popover opens.
  useEffect(() => {
    if (!titlePopoverOpen || activeTerminalId === undefined) return
    let cancelled = false
    void ctx
      .callAction('list', {})
      .then((res) => {
        if (cancelled) return
        mergeRuntimeDetails(res)
      })
      .catch(() => {
        // Keep displaying existing session/runtime metadata on transient list errors.
      })
    return () => {
      cancelled = true
    }
  }, [titlePopoverOpen, activeTerminalId, ctx, mergeRuntimeDetails])

  const distinctNodeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of terminals) {
      counts.set(item.nodeId, (counts.get(item.nodeId) ?? 0) + 1)
    }
    return Array.from(counts.entries()).sort(([a], [b]) => {
      if (a === 'local') return -1
      if (b === 'local') return 1
      return a.localeCompare(b)
    })
  }, [terminals])

  useEffect(() => {
    if (
      selectedNodeFilter !== 'all' &&
      !distinctNodeCounts.some(([nodeId]) => nodeId === selectedNodeFilter)
    ) {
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

  const handleOpenOverview = useCallback((): void => {
    setSidebarPopoverOpen(false)
    if (tabHost.multiDocHosted) {
      ctx.openScreen(buildTerminalScreenTarget(), { history: 'push' })
    } else {
      updateParams({ id: undefined }, { push: true })
    }
  }, [tabHost.multiDocHosted, ctx, updateParams])

  const handleSelectTerminal = useCallback(
    (id: string): void => {
      setSidebarPopoverOpen(false)
      touchRecentTerminal(id)
      if (tabHost.multiDocHosted) {
        ctx.openScreen(buildTerminalScreenTarget({ id }))
      } else {
        updateParams({ id }, { push: true })
      }
    },
    [tabHost.multiDocHosted, ctx, updateParams, touchRecentTerminal],
  )

  const handleCreated = useCallback(
    (terminalId: string): void => {
      setCreateDrawerOpen(false)
      touchRecentTerminal(terminalId)
      if (tabHost.multiDocHosted) {
        ctx.openScreen(buildTerminalScreenTarget({ id: terminalId }), { tabMode: 'pinned' })
      } else {
        updateParams({ id: terminalId }, { push: true })
      }
    },
    [tabHost.multiDocHosted, ctx, updateParams, touchRecentTerminal],
  )

  const handleRestart = useCallback(
    async (item: TerminalListItem): Promise<void> => {
      try {
        await ctx.callAction('restart', {
          id: item.id,
          expectedGeneration: item.generation,
        })
      } catch (err) {
        ctx.notify(formatErrorMessage(err), 'error')
      }
    },
    [ctx],
  )

  const handleConfirmClose = useCallback(async (): Promise<void> => {
    if (!pendingCloseItem) return
    const target = pendingCloseItem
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
  }, [
    pendingCloseItem,
    ctx,
    tabHost.multiDocHosted,
    paramId,
    updateParams,
    setRecentOpenedAt,
    closeMobileSidebar,
  ])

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

  const sidebarElement = (
    <TerminalSidebar
      items={terminals}
      presets={presets}
      activeId={activeTerminal?.id ?? ''}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      nodeNames={nodeNames}
      collapsedNodes={collapsedNodes}
      onToggleNode={(nodeId) =>
        setCollapsedNodes({
          ...collapsedNodes,
          [nodeId]: !collapsedNodes[nodeId],
        })
      }
      onOpenOverview={handleOpenOverview}
      onSelectTerminal={handleSelectTerminal}
      onRequestRename={(item) => {
        setRenamingItem(item)
        setRenameDraft(item.title)
      }}
      onRequestClose={(item) => setPendingCloseItem(item)}
      onOpenCreate={(nodeId) => {
        setSidebarPopoverOpen(false)
        setCreateDrawerNodeId(nodeId)
        setCreateDrawerOpen(true)
      }}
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
        ...(status.tone !== null
          ? { statusTone: status.tone, statusLabel: status.tooltip }
          : {}),
      }
    })
  }, [tabHost.multiDocHosted, terminals, presets, locale])

  // Single unified 46px topbar actions: ZERO `node · cwd` text in `.pane-actions`.
  // Desktop (> 680px): [Shortcuts] + [SendBox] + [Split Diff]? + [...] + [+ New Terminal]
  // Mobile (<= 680px): [...] + [+]
  const topbarActions = (
    <>
      {!sidebarHosted ? (
        <Popover open={sidebarPopoverOpen} onOpenChange={setSidebarPopoverOpen}>
          <PopoverTrigger asChild>
            <IconButton
              variant="ghost"
              size="sm"
              icon="list-tree"
              label={t(TERMINAL_COPY.screenTitle)}
            />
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
            onSendSequence={(seq) => viewportControllerRef.current?.sendSequence(seq)}
            onOpenManager={() => setKeybindingDrawerOpen(true)}
            onOpenToolbarManager={() => setToolbarDrawerOpen(true)}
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
                ctx.openSplitScreen(buildChangesSplitTarget(activeTerminal.conversationId))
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
        onOpenPresets={() => setPresetsDrawerOpen(true)}
        onOpenShortcutsManager={() => setKeybindingDrawerOpen(true)}
        onOpenToolbarManager={() => setToolbarDrawerOpen(true)}
        onRestart={activeTerminal ? () => void handleRestart(activeTerminal) : undefined}
        onRequestClose={activeTerminal ? () => setPendingCloseItem(activeTerminal) : undefined}
      />
      <Button
        variant="primary"
        size="sm"
        icon="plus"
        onClick={() => {
          setCreateDrawerNodeId(undefined)
          setCreateDrawerOpen(true)
        }}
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
              {distinctNodeCounts.map(([nodeId, count]) => {
                const nodeLabel =
                  nodeNames.get(nodeId) ??
                  (nodeId === 'local' ? t(TERMINAL_COPY.localNode) : nodeId)
                return (
                  <TabsTrigger key={nodeId} value={nodeId}>
                    {nodeLabel}
                    <TabCount>{count}</TabCount>
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </Tabs>
        ) : null}
      </ScreenToolbar>
    ) : undefined

  const titlePopoverNode =
    activeTerminal !== undefined ? (
      <TerminalTitlePopover
        terminal={activeTerminal}
        presets={presets}
        nodeNames={nodeNames}
      />
    ) : undefined

  return (
    <Screen
      layout={isOverviewMode ? 'contained' : 'full-bleed'}
      toolbar={overviewToolbar}
      className="term-screen"
      title={activeTerminal ? activeTerminal.title : t(TERMINAL_COPY.screenTitle)}
      titlePopover={titlePopoverNode}
      titlePopoverOpen={activeTerminal !== undefined ? titlePopoverOpen : undefined}
      onTitlePopoverOpenChange={activeTerminal !== undefined ? setTitlePopoverOpen : undefined}
      sidebar={sidebarElement}
      sidebarTitle={t(TERMINAL_COPY.screenTitle)}
      tabTitle={isMultiDocTerminalTab ? activeTerminal?.title ?? paramId : undefined}
      tabIcon={
        isMultiDocTerminalTab && activeTerminal
          ? resolvePresetIcon(activeTerminal.presetId, presets)
          : isMultiDocTerminalTab
            ? 'terminal'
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
            onActivate={(key) => handleSelectTerminal(key)}
            onClose={(key) => {
              const found = terminals.find((item) => item.id === key)
              if (found) setPendingCloseItem(found)
            }}
          />
        ) : null}

        <div className={`term-stage-body${isOverviewMode ? ' term-stage-body--overview' : ''}`}>
          {activeTerminal !== undefined ? (
            <TerminalViewport
              key={activeTerminal.id}
              terminal={activeTerminal}
              active={tabHost.active}
              inlineDrawer={props.inlineDrawer}
              controllerRef={viewportControllerRef}
              preferences={preferences}
              onOpenShortcutsManager={() => setKeybindingDrawerOpen(true)}
              onOpenToolbarManager={() => setToolbarDrawerOpen(true)}
              onViewportStateChange={setViewportState}
              onRuntimeUpdate={handleRuntimeUpdate}
              onRestart={() => void handleRestart(activeTerminal)}
              wsOptionsOverride={props.wsOptionsOverride}
              xtermCtors={props.xtermCtors}
            />
          ) : terminals.length === 0 ? (
            <div className="term-empty-stage">
              <EmptyState
                icon="terminal"
                title={t(TERMINAL_COPY.noTerminalsTitle)}
                hint={t(TERMINAL_COPY.noTerminalsDesc)}
                action={
                  <Button
                    variant="primary"
                    size="md"
                    icon="plus"
                    onClick={() => {
                      setCreateDrawerNodeId(undefined)
                      setCreateDrawerOpen(true)
                    }}
                  >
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
              searchQuery={searchQuery}
              onSelectTerminal={handleSelectTerminal}
              onRequestRename={(item) => {
                setRenamingItem(item)
                setRenameDraft(item.title)
              }}
              onRequestClose={(item) => setPendingCloseItem(item)}
              onResetFilters={() => {
                setSelectedNodeFilter('all')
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
          initialNodeId={createDrawerNodeId}
          onClose={() => setCreateDrawerOpen(false)}
          onCreated={handleCreated}
        />

        <PresetManagerDrawer
          open={presetsDrawerOpen}
          inline={props.inlineDrawer}
          presets={presets}
          onClose={() => setPresetsDrawerOpen(false)}
        />

        <KeybindingManagerDrawer
          open={keybindingDrawerOpen}
          inline={props.inlineDrawer}
          onClose={() => setKeybindingDrawerOpen(false)}
          preferencesOverride={preferences}
        />

        <MobileToolbarManagerDrawer
          open={toolbarDrawerOpen}
          inline={props.inlineDrawer}
          onClose={() => setToolbarDrawerOpen(false)}
          preferencesOverride={preferences}
          onOpenKeybindingManager={() => {
            setToolbarDrawerOpen(false)
            setKeybindingDrawerOpen(true)
          }}
        />

        <ConfirmDialog
          open={pendingCloseItem !== null}
          onOpenChange={(open) => {
            if (!open) setPendingCloseItem(null)
          }}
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
          onConfirm={() => void handleConfirmClose()}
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
              <Button
                variant="ghost"
                size="sm"
                disabled={renaming}
                onClick={() => setRenamingItem(null)}
              >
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
