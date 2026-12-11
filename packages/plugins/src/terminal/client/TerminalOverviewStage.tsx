/**
 * Recent Terminals Card Overview Stage (`TerminalOverviewStage`):
 * - Single calm `<ScreenSection>` + `<CardGrid minWidth="md">` + canonical `<SelectCard>`
 *   (ZERO dual-section layout thrashing when agent statuses transition);
 * - Sorted strictly by `Math.max(recentOpenedAt[id], lastActivityAt, createdAt)` descending;
 * - Zero nested `<button>`, zero Emoji, sibling `actions` slot for Rename & Close,
 *   sharp `5px` `<Badge tone="neutral">` tags, and single-line `tabular-nums` footer metadata.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  CardGrid,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  PaneToolbar,
  PointDropdownMenu,
  ScreenSection,
  SelectCard,
  StatusLight,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  useContextMenuTrigger,
  type CardTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  formatAttachedClientsCount,
  formatRelativeActivityTime,
  resolvePresetIcon,
  resolveTerminalRecencyTimestamp,
  resolveTerminalStatusPresentation,
  sortTerminalsByRecentActivity,
  type TerminalListItem,
  type TerminalOverviewStatusFilter,
  type TerminalPreset,
} from './types.ts'

export interface TerminalOverviewStageProps {
  items: readonly TerminalListItem[]
  presets: readonly TerminalPreset[]
  nodeNames: ReadonlyMap<string, string>
  recentOpenedAt: Readonly<Record<string, number>>
  selectedNodeFilter: string
  statusFilter: TerminalOverviewStatusFilter
  onStatusFilterChange: (next: TerminalOverviewStatusFilter) => void
  searchQuery: string
  onSelectTerminal: (id: string) => void
  onOpenSplitTerminal?: (id: string) => void
  onRequestRestart?: (item: TerminalListItem) => void
  onRequestNewFromTerminal?: (item: TerminalListItem) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
  onPruneExited?: () => void
  pruningExited?: boolean
  onResetFilters: () => void
}

function resolveCardTone(item: TerminalListItem): CardTone {
  if (item.processState === 'error' || item.processState === 'offline') {
    return 'danger'
  }
  if (item.agentSignal.kind === 'needs_attention') {
    return 'warn'
  }
  return 'default'
}

function resolveCardContextSummary(item: TerminalListItem): string | undefined {
  const signalSummary = item.agentSignal.summary?.trim()
  if (signalSummary) return signalSummary
  const fgCmd = item.foregroundCommand?.trim()
  if (fgCmd) return fgCmd
  if (item.processState === 'exited' && item.exitCode !== undefined && item.exitCode !== null) {
    return `exit ${item.exitCode}`
  }
  const errText = item.errorMessage?.trim()
  if (item.processState === 'error' && errText) return errText
  return undefined
}

function formatFullTimestampTitle(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return new Date(ts).toISOString()
  }
}

export function TerminalOverviewStage({
  items,
  presets,
  nodeNames,
  recentOpenedAt,
  selectedNodeFilter,
  statusFilter,
  onStatusFilterChange,
  searchQuery,
  onSelectTerminal,
  onOpenSplitTerminal,
  onRequestRestart,
  onRequestNewFromTerminal,
  onRequestRename,
  onRequestClose,
  onPruneExited,
  pruningExited = false,
  onResetFilters,
}: TerminalOverviewStageProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const presetNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const preset of presets) {
      map.set(preset.id, preset.name)
    }
    return map
  }, [presets])

  const nodeScopedItems = useMemo(
    () =>
      selectedNodeFilter === 'all'
        ? items
        : items.filter((item) => item.nodeId === selectedNodeFilter),
    [items, selectedNodeFilter],
  )

  const statusCounts = useMemo(() => {
    let attention = 0
    let running = 0
    let exited = 0
    for (const item of nodeScopedItems) {
      if (item.agentSignal.kind === 'needs_attention' || item.unreadAttention) {
        attention += 1
      }
      if (item.processState === 'running' || item.processState === 'starting') {
        running += 1
      }
      if (item.processState === 'exited') {
        exited += 1
      }
    }
    return { all: nodeScopedItems.length, attention, running, exited }
  }, [nodeScopedItems])

  const sortedFiltered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const filtered = nodeScopedItems.filter((item) => {
      if (
        statusFilter === 'attention' &&
        item.agentSignal.kind !== 'needs_attention' &&
        !item.unreadAttention
      ) {
        return false
      }
      if (
        statusFilter === 'running' &&
        item.processState !== 'running' &&
        item.processState !== 'starting'
      ) {
        return false
      }
      if (statusFilter === 'exited' && item.processState !== 'exited') {
        return false
      }
      if (q === '') return true
      const nodeLabel = (nodeNames.get(item.nodeId) ?? item.nodeId).toLowerCase()
      const presetLabel = (presetNameById.get(item.presetId) ?? item.presetId).toLowerCase()
      return (
        item.title.toLowerCase().includes(q) ||
        item.cwd.toLowerCase().includes(q) ||
        item.nodeId.toLowerCase().includes(q) ||
        nodeLabel.includes(q) ||
        item.presetId.toLowerCase().includes(q) ||
        presetLabel.includes(q) ||
        (item.model?.toLowerCase().includes(q) ?? false) ||
        (item.foregroundCommand?.toLowerCase().includes(q) ?? false) ||
        (item.agentSignal.summary?.toLowerCase().includes(q) ?? false)
      )
    })
    return sortTerminalsByRecentActivity(filtered, recentOpenedAt)
  }, [nodeScopedItems, statusFilter, searchQuery, nodeNames, presetNameById, recentOpenedAt])

  const [now, setNow] = useState<number>(() => Date.now())
  const [openBtnMenuId, setOpenBtnMenuId] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuId(null), [])
  const contextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: '.helmx-select-card-trigger',
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close

  const contextTargetItem = useMemo(
    () =>
      contextMenu.target !== null
        ? (sortedFiltered.find((item) => item.id === contextMenu.target) ?? null)
        : null,
    [sortedFiltered, contextMenu.target],
  )

  useEffect(() => {
    if (contextMenu.open && contextTargetItem === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetItem, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuId !== null && !sortedFiltered.some((item) => item.id === openBtnMenuId)) {
      setOpenBtnMenuId(null)
    }
  }, [openBtnMenuId, sortedFiltered])

  const renderCardMenuItems = useCallback(
    (item: TerminalListItem, closeMenu: () => void): ReactNode => (
      <>
        {onOpenSplitTerminal !== undefined ? (
          <DropdownMenuItem
            icon="columns"
            data-testid={`terminal-overview-split-${item.id}`}
            onSelect={() => {
              closeMenu()
              onOpenSplitTerminal(item.id)
            }}
          >
            {t(TERMINAL_COPY.openInRightSplit)}
          </DropdownMenuItem>
        ) : null}
        {item.processState === 'exited' && onRequestRestart ? (
          <DropdownMenuItem
            icon="rotate-cw"
            data-testid={`terminal-overview-restart-${item.id}`}
            onSelect={() => {
              closeMenu()
              onRequestRestart(item)
            }}
          >
            {t(TERMINAL_COPY.restart)}
          </DropdownMenuItem>
        ) : null}
        {onRequestNewFromTerminal ? (
          <DropdownMenuItem
            icon="copy"
            data-testid={`terminal-overview-new-from-${item.id}`}
            onSelect={() => {
              closeMenu()
              onRequestNewFromTerminal(item)
            }}
          >
            {t(TERMINAL_COPY.newFromTerminal)}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          icon="edit-3"
          data-testid={`terminal-overview-rename-${item.id}`}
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
          data-testid={`terminal-overview-close-${item.id}`}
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

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 30_000)
    return () => {
      clearInterval(timer)
    }
  }, [])

  return (
    <div className="term-overview-stage" data-testid="terminal-overview-stage">
      <PaneToolbar
        surface="transparent"
        border="none"
        className="term-overview-filter-bar"
        label={t(TERMINAL_COPY.recentTerminals)}
        start={
          <Tabs
            variant="pills"
            size="sm"
            value={statusFilter}
            onValueChange={(next) => onStatusFilterChange(next as TerminalOverviewStatusFilter)}
          >
            <TabsList scrollable>
              <TabsTrigger value="all" data-testid="terminal-overview-filter-all">
                {t(TERMINAL_COPY.statusFilterAll)}
                <TabCount>{statusCounts.all}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="attention" data-testid="terminal-overview-filter-attention">
                {t(TERMINAL_COPY.statusFilterAttention)}
                <TabCount>{statusCounts.attention}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="running" data-testid="terminal-overview-filter-running">
                {t(TERMINAL_COPY.statusFilterRunning)}
                <TabCount>{statusCounts.running}</TabCount>
              </TabsTrigger>
              <TabsTrigger value="exited" data-testid="terminal-overview-filter-exited">
                {t(TERMINAL_COPY.statusFilterExited)}
                <TabCount>{statusCounts.exited}</TabCount>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        }
        actions={
          statusCounts.exited > 0 && onPruneExited ? (
            <Button
              variant="secondary"
              size="sm"
              icon="trash-2"
              pending={pruningExited}
              disabled={pruningExited}
              title={`${t(TERMINAL_COPY.pruneExited)} (${statusCounts.exited})`}
              aria-label={`${t(TERMINAL_COPY.pruneExited)} (${statusCounts.exited})`}
              data-testid="terminal-overview-prune-exited"
              onClick={onPruneExited}
            >
              <span className="pane-action-label">
                {t(TERMINAL_COPY.pruneExited)} ({statusCounts.exited})
              </span>
            </Button>
          ) : undefined
        }
      />

      <ScreenSection
        title={t(TERMINAL_COPY.recentTerminals)}
        count={sortedFiltered.length}
      >
        {sortedFiltered.length === 0 ? (
          <EmptyState
            compact
            icon="search"
            title={t(TERMINAL_COPY.noMatchingTerminals)}
            hint={t(TERMINAL_COPY.noMatchingTerminalsHint)}
            action={
              <Button variant="secondary" size="sm" onClick={onResetFilters}>
                {t(TERMINAL_COPY.resetFilters)}
              </Button>
            }
          />
        ) : (
          <CardGrid minWidth="md">
            {sortedFiltered.map((item) => {
              const status = resolveTerminalStatusPresentation(item, locale)
              const nodeLabel =
                nodeNames.get(item.nodeId) ??
                (item.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : item.nodeId)
              const subtitleText = `${nodeLabel} · ${item.cwd}`
              const contextSummary = resolveCardContextSummary(item)
              const presetName = presetNameById.get(item.presetId) ?? item.presetId
              const recencyTs = resolveTerminalRecencyTimestamp(item, recentOpenedAt)
              const relativeTime = formatRelativeActivityTime(recencyTs, locale, now)
              const fullTimeTitle = formatFullTimestampTitle(recencyTs)

              return (
                <SelectCard
                  key={item.id}
                  tone={resolveCardTone(item)}
                  className="term-overview-card"
                  data-testid="terminal-overview-card"
                  data-terminal-id={item.id}
                  {...contextMenu.getTriggerProps(item.id)}
                  icon={resolvePresetIcon(item.presetId, presets)}
                  title={item.title}
                  status={
                    status.tone !== null ? (
                      <StatusLight
                        size="sm"
                        tone={status.tone}
                        label={status.badgeLabel ?? status.tooltip}
                        title={status.tooltip}
                      />
                    ) : undefined
                  }
                  actions={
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
                          data-testid={`terminal-overview-actions-${item.id}`}
                        />
                      </DropdownMenuTrigger>
                      <DropdownMenuPortal>
                        <DropdownMenuContent align="end" sideOffset={4}>
                          {renderCardMenuItems(item, closeBtnMenu)}
                        </DropdownMenuContent>
                      </DropdownMenuPortal>
                    </DropdownMenu>
                  }
                  subtitle={
                    <span className="term-overview-card-subtitle mono" title={subtitleText}>
                      {subtitleText}
                    </span>
                  }
                  footer={
                    <div className="term-overview-card-footer">
                      <span
                        className="term-overview-card-meta tabular-nums"
                        title={fullTimeTitle || undefined}
                      >
                        {relativeTime !== '' ? (
                          <>
                            <HelmxIcon name="clock" size={11} />
                            <span>{relativeTime}</span>
                          </>
                        ) : null}
                      </span>
                      {item.attachedClients > 0 ? (
                        <span className="term-overview-card-meta tabular-nums">
                          <HelmxIcon name="monitor" size={11} />
                          <span>{formatAttachedClientsCount(item.attachedClients, locale)}</span>
                        </span>
                      ) : null}
                    </div>
                  }
                  onSelect={() => onSelectTerminal(item.id)}
                >
                  {contextSummary !== undefined ? (
                    <span className="term-overview-card-context" title={contextSummary}>
                      {contextSummary}
                    </span>
                  ) : null}
                  <div className="term-overview-card-tags">
                    <Badge tone="neutral">{presetName}</Badge>
                    {item.model ? (
                      <Badge tone="neutral" mono>
                        {item.model}
                      </Badge>
                    ) : null}
                  </div>
                </SelectCard>
              )
            })}
          </CardGrid>
        )}
      </ScreenSection>
      <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {contextTargetItem !== null ? renderCardMenuItems(contextTargetItem, closeContextMenu) : null}
      </PointDropdownMenu>
    </div>
  )
}
