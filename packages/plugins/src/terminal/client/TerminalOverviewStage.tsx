/**
 * Grouped Terminal Overview Stage (`TerminalOverviewStage`):
 * - Uses shared `@helmx/ui` `<TriageCardGrid>`, `<TriageCard>`, and `<TriageProjectPill>` inside
 *   collapsible `<ScreenSection rule>` groups (default by status, switchable to by project / by node),
 *   with smart redundant-header hiding and honest 1:1 status-bucket alignment;
 * - Single-stop WAI-ARIA arrow navigation (outer `useArrowItemNavigation` across grouped sections,
 *   built-in `TriageCardGrid` navigation when flat), desktop context menu alias
 *   (`<PointDropdownMenu>` + `useContextMenuTrigger`), constant right-edge `<StatusLight>` slot.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  PointDropdownMenu,
  ScreenSection,
  StatusLight,
  TRIAGE_CARD_ACTION_SELECTOR,
  TRIAGE_CARD_SELECTOR,
  TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard,
  TriageCardGrid,
  TriageProjectPill,
  useArrowItemNavigation,
  useContextMenuTrigger,
  type StatusLightTone,
  type TriageCardTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  formatAttachedClientsCount,
  formatRelativeActivityTime,
  resolveTerminalRecencyTimestamp,
  resolveTerminalStatusPresentation,
  sortTerminalsByRecentActivity,
  type TerminalListItem,
  type TerminalOverviewStatusFilter,
  type TerminalPreset,
} from './types.ts'
import {
  collectTerminalProjectKeys,
  groupTerminalItems,
  isTerminalEmphasized,
  matchesTerminalSearch,
  matchesTerminalStatusFilter,
  resolveTerminalContextSummary,
  resolveTerminalProjectKey,
  resolveTerminalProjectLabel,
  resolveTerminalStatusBucket,
  shouldShowTerminalOverviewSectionHeaders,
  type TerminalGroupBy,
  type TerminalStatusBucket,
} from './list-model.ts'

export interface TerminalOverviewStageProps {
  items: readonly TerminalListItem[]
  presets: readonly TerminalPreset[]
  nodeNames: ReadonlyMap<string, string>
  nodeOnlineMap?: ReadonlyMap<string, boolean>
  groupBy: TerminalGroupBy
  collapsedGroups: Readonly<Record<string, boolean>>
  onToggleGroup: (groupKey: string) => void
  selectedNodeFilter: string
  selectedProjectFilter: string
  onSelectProjectFilter?: (projectKey: string) => void
  statusFilter: TerminalOverviewStatusFilter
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

const SECTION_BUCKET_TONE: Partial<Record<TerminalStatusBucket, StatusLightTone>> = {
  attention: 'blocked',
  running: 'working',
  unread: 'done',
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
  nodeOnlineMap,
  groupBy,
  collapsedGroups,
  onToggleGroup,
  selectedNodeFilter,
  selectedProjectFilter,
  onSelectProjectFilter,
  statusFilter,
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
  const sectionIdPrefix = useId()

  const presetNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const preset of presets) {
      map.set(preset.id, preset.name)
    }
    return map
  }, [presets])

  const allProjectKeys = useMemo(() => collectTerminalProjectKeys(items), [items])

  const filteredItems = useMemo(() => {
    const matched = items.filter((item) => {
      if (selectedNodeFilter !== 'all' && item.nodeId !== selectedNodeFilter) return false
      if (
        selectedProjectFilter !== 'all' &&
        resolveTerminalProjectKey(item) !== selectedProjectFilter
      ) {
        return false
      }
      if (!matchesTerminalStatusFilter(item, statusFilter)) return false
      return matchesTerminalSearch(item, searchQuery, nodeNames, presetNameById)
    })
    return sortTerminalsByRecentActivity(matched)
  }, [
    items,
    selectedNodeFilter,
    selectedProjectFilter,
    statusFilter,
    searchQuery,
    nodeNames,
    presetNameById,
  ])

  const exitedCountInScope = useMemo(
    () =>
      items.filter(
        (item) =>
          (selectedNodeFilter === 'all' || item.nodeId === selectedNodeFilter) &&
          item.processState === 'exited',
      ).length,
    [items, selectedNodeFilter],
  )

  const showSectionHeaders = shouldShowTerminalOverviewSectionHeaders({
    groupBy,
    statusFilter,
    nodeFilter: selectedNodeFilter,
    projectFilter: selectedProjectFilter,
  })

  const groups = useMemo(
    () =>
      showSectionHeaders
        ? groupTerminalItems({
            items: filteredItems,
            groupBy,
            nodeNames,
            nodeOnlineMap,
            locale,
            allProjectKeys,
          })
        : [],
    [
      showSectionHeaders,
      filteredItems,
      groupBy,
      nodeNames,
      nodeOnlineMap,
      locale,
      allProjectKeys,
    ],
  )

  const [now, setNow] = useState<number>(() => Date.now())
  const [openBtnMenuId, setOpenBtnMenuId] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuId(null), [])
  const contextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR,
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close
  const cardNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: TRIAGE_CARD_TRIGGER_SELECTOR,
    rowSelector: TRIAGE_CARD_SELECTOR,
    rowActionSelector: TRIAGE_CARD_ACTION_SELECTOR,
    orientation: 'grid',
    roving: true,
    enabled: showSectionHeaders,
  })

  const contextTargetItem = useMemo(
    () =>
      contextMenu.target !== null
        ? (filteredItems.find((item) => item.id === contextMenu.target) ?? null)
        : null,
    [filteredItems, contextMenu.target],
  )

  useEffect(() => {
    if (contextMenu.open && contextTargetItem === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetItem, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuId !== null && !filteredItems.some((item) => item.id === openBtnMenuId)) {
      setOpenBtnMenuId(null)
    }
  }, [openBtnMenuId, filteredItems])

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 30_000)
    return () => {
      clearInterval(timer)
    }
  }, [])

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
    [
      onOpenSplitTerminal,
      onRequestRestart,
      onRequestNewFromTerminal,
      onRequestRename,
      onRequestClose,
      t,
    ],
  )

  const pruneExitedButton =
    exitedCountInScope > 0 && onPruneExited !== undefined ? (
      <Button
        variant="secondary"
        size="xs"
        icon="trash-2"
        pending={pruningExited}
        disabled={pruningExited}
        title={`${t(TERMINAL_COPY.pruneExited)} (${exitedCountInScope})`}
        aria-label={`${t(TERMINAL_COPY.pruneExited)} (${exitedCountInScope})`}
        data-testid="terminal-overview-prune-exited"
        onClick={onPruneExited}
      >
        {t(TERMINAL_COPY.pruneExited)} ({exitedCountInScope})
      </Button>
    ) : null

  const hasSearchActive = searchQuery.trim() !== ''
  const showProjectPill = groupBy !== 'project' && selectedProjectFilter === 'all'

  const renderCard = (item: TerminalListItem): ReactNode => {
    const status = resolveTerminalStatusPresentation(item, locale)
    const bucket = resolveTerminalStatusBucket(item)
    const emphasized = isTerminalEmphasized(item)
    const isErrorTone =
      item.processState === 'error' ||
      item.processState === 'offline' ||
      (item.processState === 'exited' &&
        item.unreadAttention &&
        item.exitCode !== undefined &&
        item.exitCode !== null &&
        item.exitCode !== 0)
    const isAttention = bucket === 'attention'
    const presetName = presetNameById.get(item.presetId) ?? item.presetId
    const nodeLabel =
      nodeNames.get(item.nodeId) ??
      (item.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : item.nodeId)
    const projectKey = resolveTerminalProjectKey(item)
    const projectLabel =
      projectKey !== '' ? resolveTerminalProjectLabel(projectKey, allProjectKeys, locale) : ''
    const contextSummary = resolveTerminalContextSummary(item)
    const recencyTs = resolveTerminalRecencyTimestamp(item)
    const relativeTime = formatRelativeActivityTime(recencyTs, locale, now)
    const fullTimeTitle = formatFullTimestampTitle(recencyTs)

    const subParts: ReactNode[] = []
    if (presetName !== '') {
      subParts.push(
        <span key="preset" className="term-overview-card-sub-preset">
          {presetName}
        </span>,
      )
    }
    if (item.model) {
      subParts.push(
        <span key="model" className="term-overview-card-sub-model mono" title={item.model}>
          {item.model}
        </span>,
      )
    }
    if (item.nodeId !== 'local' && groupBy !== 'node') {
      subParts.push(
        <span key="node" className="term-overview-card-sub-node mono" title={nodeLabel}>
          @{nodeLabel}
        </span>,
      )
    }
    if (relativeTime !== '') {
      subParts.push(
        <span
          key="time"
          className="term-overview-card-sub-time tabular-nums"
          title={fullTimeTitle || undefined}
        >
          {relativeTime}
        </span>,
      )
    }
    if (item.attachedClients > 0) {
      subParts.push(
        <span key="clients" className="term-overview-card-sub-clients tabular-nums">
          {formatAttachedClientsCount(item.attachedClients, locale)}
        </span>,
      )
    }
    if (!isAttention && contextSummary !== undefined) {
      subParts.push(
        <span key="summary" className="term-overview-card-sub-summary" title={contextSummary}>
          {contextSummary}
        </span>,
      )
    }

    const cardTone: TriageCardTone = isErrorTone
      ? 'danger'
      : isAttention
        ? 'attention'
        : bucket === 'running'
          ? 'running'
          : 'default'

    return (
      <TriageCard
        key={item.id}
        tone={cardTone}
        quiet={!emphasized}
        data-testid="terminal-overview-card"
        data-terminal-id={item.id}
        title={item.title}
        titleTitle={item.title}
        onActivate={() => onSelectTerminal(item.id)}
        onSplitOpen={
          onOpenSplitTerminal !== undefined ? () => onOpenSplitTerminal(item.id) : undefined
        }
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
                tabIndex={-1}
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
        attention={isAttention && contextSummary !== undefined ? contextSummary : undefined}
        attentionProps={
          isAttention && contextSummary !== undefined ? { title: contextSummary } : undefined
        }
        subtitle={subParts.length > 0 ? subParts : undefined}
        subtitleClassName="term-overview-card-sub"
        context={
          showProjectPill && projectLabel !== '' ? (
            <TriageProjectPill
              label={projectLabel}
              title={item.cwd}
              onClick={
                onSelectProjectFilter !== undefined
                  ? () => onSelectProjectFilter(projectKey)
                  : undefined
              }
            />
          ) : undefined
        }
        {...contextMenu.getTriggerProps(item.id)}
      />
    )
  }

  const hasExitedSection =
    showSectionHeaders && groups.some((group) => group.kind === 'status' && group.bucket === 'exited')

  return (
    <div className="term-overview-stage" data-testid="terminal-overview-stage">
      {filteredItems.length === 0 ? (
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
      ) : showSectionHeaders ? (
        <>
          {!hasExitedSection && pruneExitedButton !== null ? (
            <div className="term-overview-action-bar">{pruneExitedButton}</div>
          ) : null}
          <div
            ref={cardNav.containerRef}
            className="term-overview-sections"
            onKeyDown={cardNav.onKeyDown}
            onFocusCapture={cardNav.onFocusCapture}
          >
            {groups.map((group) => {
              const isOpen = hasSearchActive || collapsedGroups[group.key] !== true
              const bucketTone =
                group.kind === 'status' && group.bucket !== undefined
                  ? SECTION_BUCKET_TONE[group.bucket]
                  : undefined
              return (
                <ScreenSection
                  key={group.key}
                  className={`term-overview-section term-overview-section-${group.kind}${group.bucket ? ` term-overview-section-${group.bucket}` : ''}`}
                  data-group-key={group.key}
                  headingId={`${sectionIdPrefix}-${group.key}`}
                  collapsible
                  open={isOpen}
                  onOpenChange={() => onToggleGroup(group.key)}
                  rule
                  leading={
                    bucketTone !== undefined ? (
                      <StatusLight tone={bucketTone} size="sm" decorative />
                    ) : undefined
                  }
                  title={group.label}
                  titleClassName={group.monoTitle ? 'mono' : undefined}
                  count={group.items.length}
                  titleExtra={
                    group.kind === 'status' && group.bucket === 'exited'
                      ? (pruneExitedButton ?? undefined)
                      : undefined
                  }
                >
                  <TriageCardGrid keyboardNav={false}>{group.items.map(renderCard)}</TriageCardGrid>
                </ScreenSection>
              )
            })}
          </div>
        </>
      ) : (
        <>
          {pruneExitedButton !== null && (statusFilter === 'exited' || statusFilter === 'all') ? (
            <div className="term-overview-action-bar">{pruneExitedButton}</div>
          ) : null}
          <TriageCardGrid keyboardNav>{filteredItems.map(renderCard)}</TriageCardGrid>
        </>
      )}

      <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {contextTargetItem !== null ? renderCardMenuItems(contextTargetItem, closeContextMenu) : null}
      </PointDropdownMenu>
    </div>
  )
}
