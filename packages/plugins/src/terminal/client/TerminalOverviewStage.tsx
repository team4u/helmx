/**
 * Grouped Terminal Overview Stage (`TerminalOverviewStage`):
 * - Mirrors `ConversationOverview`: collapsible `<ScreenSection rule>` groups (default by status,
 *   switchable to by project / by node), smart redundant-header hiding, and quiet lightweight cards
 *   (no 32x32 icon box, no heavy footer divider, restrained title weight hierarchy);
 * - Single-stop WAI-ARIA arrow navigation (`useArrowItemNavigation`), desktop context menu alias
 *   (`<PointDropdownMenu>` + `useContextMenuTrigger`), constant right-edge `<StatusLight>` slot.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type MouseEvent,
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
  useArrowItemNavigation,
  useContextMenuTrigger,
  type StatusLightTone,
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
  isTerminalNeedsAttention,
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
  recentOpenedAt: Readonly<Record<string, number>>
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

const CARD_INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [contenteditable=""], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="option"], [role="tab"], [role="slider"], [role="menuitem"], [role="link"]'

const SECTION_BUCKET_TONE: Partial<Record<TerminalStatusBucket, StatusLightTone>> = {
  attention: 'blocked',
  running: 'working',
}

function shouldActivateCardClick(event: MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented) return false
  if (typeof window !== 'undefined') {
    const selection = window.getSelection?.()
    if (
      selection !== null &&
      selection !== undefined &&
      selection.isCollapsed !== true &&
      selection.toString().length > 0
    ) {
      const { anchorNode, focusNode } = selection
      if (
        (anchorNode !== null && event.currentTarget.contains(anchorNode)) ||
        (focusNode !== null && event.currentTarget.contains(focusNode))
      ) {
        return false
      }
    }
  }
  const target = event.target
  if (target instanceof Element) {
    const interactive = target.closest(CARD_INTERACTIVE_SELECTOR)
    if (interactive !== null && event.currentTarget.contains(interactive)) return false
  }
  return true
}

function formatFullTimestampTitle(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return new Date(ts).toISOString()
  }
}

function interleaveSubSeparators(parts: ReactNode[]): ReactNode[] {
  return parts.flatMap((part, index) =>
    index === 0
      ? [part]
      : [
          <span key={`sep-${index}`} className="term-overview-card-sub-sep" aria-hidden="true">
            ·
          </span>,
          part,
        ],
  )
}

export function TerminalOverviewStage({
  items,
  presets,
  nodeNames,
  nodeOnlineMap,
  recentOpenedAt,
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
    return sortTerminalsByRecentActivity(matched, recentOpenedAt)
  }, [
    items,
    selectedNodeFilter,
    selectedProjectFilter,
    statusFilter,
    searchQuery,
    nodeNames,
    presetNameById,
    recentOpenedAt,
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
            recentOpenedAt,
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
      recentOpenedAt,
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
    returnFocusSelector: '.term-overview-card-open',
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close
  const cardNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.term-overview-card-open',
    rowSelector: 'article.term-overview-card',
    rowActionSelector: '.term-overview-card-actions button',
    orientation: 'grid',
    roving: true,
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
    const isErrorTone = item.processState === 'error' || item.processState === 'offline'
    const isAttention = isTerminalNeedsAttention(item)
    const isWorking = !isAttention && item.agentSignal.kind === 'working'
    const presetName = presetNameById.get(item.presetId) ?? item.presetId
    const nodeLabel =
      nodeNames.get(item.nodeId) ??
      (item.nodeId === 'local' ? t(TERMINAL_COPY.localNode) : item.nodeId)
    const projectKey = resolveTerminalProjectKey(item)
    const projectLabel =
      projectKey !== '' ? resolveTerminalProjectLabel(projectKey, allProjectKeys, locale) : ''
    const contextSummary = resolveTerminalContextSummary(item)
    const recencyTs = resolveTerminalRecencyTimestamp(item, recentOpenedAt)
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

    const cardToneClass = isErrorTone
      ? ' term-overview-card--error'
      : isAttention
        ? ' term-overview-card--attention'
        : isWorking
          ? ' term-overview-card--working'
          : ''

    return (
      <article
        key={item.id}
        className={`term-overview-card term-overview-card-${bucket}${cardToneClass}${!emphasized ? ' term-overview-card--quiet' : ''}`}
        data-testid="terminal-overview-card"
        data-terminal-id={item.id}
        onClick={(event) => {
          if (shouldActivateCardClick(event)) onSelectTerminal(item.id)
        }}
        {...contextMenu.getTriggerProps(item.id)}
      >
        <div className="term-overview-card-head">
          <button
            type="button"
            className="term-overview-card-open"
            title={item.title}
            onClick={(event) => {
              event.stopPropagation()
              onSelectTerminal(item.id)
            }}
            onKeyDown={(event) => {
              if (
                onOpenSplitTerminal !== undefined &&
                event.key === 'Enter' &&
                (event.metaKey || event.ctrlKey) &&
                !event.altKey &&
                !event.shiftKey
              ) {
                event.preventDefault()
                event.stopPropagation()
                onOpenSplitTerminal(item.id)
              }
            }}
          >
            <span className="term-overview-card-title">{item.title}</span>
          </button>

          <div
            className={`term-overview-card-head-meta${status.tone === null ? ' term-overview-card-head-meta--actions-only' : ''}`}
          >
            {status.tone !== null ? (
              <span className="term-overview-card-status-slot">
                <StatusLight
                  size="sm"
                  tone={status.tone}
                  label={status.badgeLabel ?? status.tooltip}
                  title={status.tooltip}
                />
              </span>
            ) : null}
            <div
              className="term-overview-card-actions"
              onClick={(event) => event.stopPropagation()}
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
            </div>
          </div>
        </div>

        {isAttention && contextSummary !== undefined ? (
          <p className="term-overview-card-attention" title={contextSummary}>
            {contextSummary}
          </p>
        ) : null}

        {subParts.length > 0 ? (
          <div className="term-overview-card-sub">{interleaveSubSeparators(subParts)}</div>
        ) : null}

        {showProjectPill && projectLabel !== '' ? (
          <div className="term-overview-card-context">
            {onSelectProjectFilter !== undefined ? (
              <button
                type="button"
                className="term-overview-card-project mono"
                title={item.cwd}
                onClick={(event) => {
                  event.stopPropagation()
                  onSelectProjectFilter(projectKey)
                }}
              >
                <span className="term-overview-card-project-label">{projectLabel}</span>
              </button>
            ) : (
              <span className="term-overview-card-project mono" title={item.cwd}>
                <span className="term-overview-card-project-label">{projectLabel}</span>
              </span>
            )}
          </div>
        ) : null}
      </article>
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
                  <div className="term-overview-grid">{group.items.map(renderCard)}</div>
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
          <div
            ref={cardNav.containerRef}
            className="term-overview-grid"
            onKeyDown={cardNav.onKeyDown}
            onFocusCapture={cardNav.onFocusCapture}
          >
            {filteredItems.map(renderCard)}
          </div>
        </>
      )}

      <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {contextTargetItem !== null ? renderCardMenuItems(contextTargetItem, closeContextMenu) : null}
      </PointDropdownMenu>
    </div>
  )
}
