/**
 * Grouped Terminal Overview Stage (`TerminalOverviewStage`) using shared `@helmx/ui`
 * `<TriageCardGrid>`, `<TriageCard>`, `<TriageProjectPill>`, and collapsible `<ScreenSection>`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useId, useMemo, type ReactNode } from 'react'
import {
  Button, EmptyState, PointDropdownMenu, ScreenSection, StatusLight,
  TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard, TriageCardGrid, TriageProjectPill, useArrowItemNavigation,
  type StatusLightTone, type TriageCardTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY, formatAttachedClientsCount, sortTerminalsByCreatedAt,
  type TerminalListItem, type TerminalOverviewStatusFilter, type TerminalPreset,
} from './types.ts'
import {
  collectTerminalProjectKeys, groupTerminalItems, isTerminalEmphasized, matchesTerminalSearch,
  matchesTerminalStatusFilter, resolveTerminalItemDisplay, resolveTerminalProjectKey,
  shouldShowTerminalOverviewSectionHeaders, type TerminalGroupBy, type TerminalStatusBucket,
} from './list-model.ts'
import { useNowTick, useTerminalItemMenus } from './live-docs.ts'
import { TerminalActionMenu, TerminalActionMenuItems, TerminalStatusLight } from './terminal-actions.tsx'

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
  attention: 'blocked', running: 'working', unread: 'done',
}

function formatFullTimestampTitle(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try { return new Date(ts).toLocaleString() } catch { return new Date(ts).toISOString() }
}

export function TerminalOverviewStage(props: TerminalOverviewStageProps): ReactNode {
  const {
    items, presets, nodeNames, nodeOnlineMap, groupBy, collapsedGroups, onToggleGroup,
    selectedNodeFilter, selectedProjectFilter, onSelectProjectFilter, statusFilter, searchQuery,
    onSelectTerminal, onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename,
    onRequestClose, onPruneExited, pruningExited = false, onResetFilters,
  } = props
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const sectionIdPrefix = useId()
  const now = useNowTick()

  const presetNameById = useMemo(() => new Map(presets.map((p) => [p.id, p.name])), [presets])
  const allProjectKeys = useMemo(() => collectTerminalProjectKeys(items), [items])

  const filteredItems = useMemo(
    () => sortTerminalsByCreatedAt(items.filter((item) =>
      (selectedNodeFilter === 'all' || item.nodeId === selectedNodeFilter) &&
      (selectedProjectFilter === 'all' || resolveTerminalProjectKey(item) === selectedProjectFilter) &&
      matchesTerminalStatusFilter(item, statusFilter) &&
      matchesTerminalSearch(item, searchQuery, nodeNames, presetNameById),
    )),
    [items, selectedNodeFilter, selectedProjectFilter, statusFilter, searchQuery, nodeNames, presetNameById],
  )

  const exitedCountInScope = useMemo(
    () => items.filter((i) => (selectedNodeFilter === 'all' || i.nodeId === selectedNodeFilter) && i.processState === 'exited').length,
    [items, selectedNodeFilter],
  )

  const showSectionHeaders = shouldShowTerminalOverviewSectionHeaders({
    groupBy, statusFilter, nodeFilter: selectedNodeFilter, projectFilter: selectedProjectFilter,
  })
  const groups = useMemo(
    () => (showSectionHeaders ? groupTerminalItems({ items: filteredItems, groupBy, nodeNames, nodeOnlineMap, locale, allProjectKeys }) : []),
    [showSectionHeaders, filteredItems, groupBy, nodeNames, nodeOnlineMap, locale, allProjectKeys],
  )

  const menus = useTerminalItemMenus(filteredItems, null, TRIAGE_CARD_TRIGGER_SELECTOR)
  const cardNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: TRIAGE_CARD_TRIGGER_SELECTOR, rowSelector: TRIAGE_CARD_SELECTOR, rowActionSelector: TRIAGE_CARD_ACTION_SELECTOR,
    orientation: 'grid', roving: true, enabled: showSectionHeaders,
  })

  const menuActions = {
    testIdPrefix: 'terminal-overview', onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose,
  }
  const pruneLabel = `${t(TERMINAL_COPY.pruneExited)} (${exitedCountInScope})`
  const pruneExitedButton = exitedCountInScope > 0 && onPruneExited ? (
    <Button
      variant="secondary" size="xs" icon="trash-2" pending={pruningExited} disabled={pruningExited}
      title={pruneLabel} aria-label={pruneLabel} data-testid="terminal-overview-prune-exited" onClick={onPruneExited}
    >
      {pruneLabel}
    </Button>
  ) : null

  const hasSearchActive = searchQuery.trim() !== ''
  const showProjectPill = groupBy !== 'project' && selectedProjectFilter === 'all'
  const localNodeLabel = t(TERMINAL_COPY.localNode)

  const renderCard = (item: TerminalListItem): ReactNode => {
    const d = resolveTerminalItemDisplay(item, { locale, now, localNodeLabel, nodeNames, presetNameById, allProjectKeys })
    const subParts: ReactNode[] = [
      d.presetName ? <span key="preset" className="term-overview-card-sub-preset">{d.presetName}</span> : null,
      item.model ? <span key="model" className="term-overview-card-sub-model mono" title={item.model}>{item.model}</span> : null,
      item.nodeId !== 'local' && groupBy !== 'node' ? <span key="node" className="term-overview-card-sub-node mono" title={d.nodeLabel}>@{d.nodeLabel}</span> : null,
      d.relativeTime ? <span key="time" className="term-overview-card-sub-time tabular-nums" title={formatFullTimestampTitle(d.recencyTs) || undefined}>{d.relativeTime}</span> : null,
      item.attachedClients > 0 ? <span key="clients" className="term-overview-card-sub-clients tabular-nums">{formatAttachedClientsCount(item.attachedClients, locale)}</span> : null,
      !d.isAttention && d.summaryText !== undefined ? <span key="summary" className="term-overview-card-sub-summary" title={d.summaryText}>{d.summaryText}</span> : null,
    ].filter(Boolean)

    const cardTone: TriageCardTone = d.isErrorTone ? 'danger' : d.isAttention ? 'attention' : d.bucket === 'running' ? 'running' : 'default'
    return (
      <TriageCard
        key={item.id} tone={cardTone} quiet={!isTerminalEmphasized(item)}
        data-testid="terminal-overview-card" data-terminal-id={item.id}
        title={item.title} titleTitle={item.title}
        onActivate={() => onSelectTerminal(item.id)}
        onSplitOpen={onOpenSplitTerminal ? () => onOpenSplitTerminal(item.id) : undefined}
        status={d.status.tone !== null ? <TerminalStatusLight status={d.status} /> : undefined}
        actions={
          <TerminalActionMenu
            {...menuActions} item={item} open={menus.openBtnMenuId === item.id} closeMenu={menus.closeBtnMenu}
            onOpenChange={(open) => { if (open) menus.closeContextMenu(); menus.setOpenBtnMenuId(open ? item.id : null) }}
          />
        }
        attention={d.isAttention && d.summaryText !== undefined ? d.summaryText : undefined}
        attentionProps={d.isAttention && d.summaryText !== undefined ? { title: d.summaryText } : undefined}
        subtitle={subParts.length > 0 ? subParts : undefined} subtitleClassName="term-overview-card-sub"
        context={showProjectPill && d.projectLabel ? (
          <TriageProjectPill label={d.projectLabel} title={item.cwd} onClick={onSelectProjectFilter ? () => onSelectProjectFilter(d.projectKey) : undefined} />
        ) : undefined}
        {...menus.contextMenu.getTriggerProps(item.id)}
      />
    )
  }

  const hasExitedSection = showSectionHeaders && groups.some((g) => g.kind === 'status' && g.bucket === 'exited')

  return (
    <div className="term-overview-stage" data-testid="terminal-overview-stage">
      {filteredItems.length === 0 ? (
        <EmptyState
          compact icon="search" title={t(TERMINAL_COPY.noMatchingTerminals)} hint={t(TERMINAL_COPY.noMatchingTerminalsHint)}
          action={<Button variant="secondary" size="sm" onClick={onResetFilters}>{t(TERMINAL_COPY.resetFilters)}</Button>}
        />
      ) : showSectionHeaders ? (
        <>
          {!hasExitedSection && pruneExitedButton ? <div className="term-overview-action-bar">{pruneExitedButton}</div> : null}
          <div ref={cardNav.containerRef} className="term-overview-sections" onKeyDown={cardNav.onKeyDown} onFocusCapture={cardNav.onFocusCapture}>
            {groups.map((group) => {
              const bucketTone = group.kind === 'status' && group.bucket ? SECTION_BUCKET_TONE[group.bucket] : undefined
              return (
                <ScreenSection
                  key={group.key}
                  className={`term-overview-section term-overview-section-${group.kind}${group.bucket ? ` term-overview-section-${group.bucket}` : ''}`}
                  data-group-key={group.key} headingId={`${sectionIdPrefix}-${group.key}`}
                  collapsible open={hasSearchActive || collapsedGroups[group.key] !== true} onOpenChange={() => onToggleGroup(group.key)}
                  rule leading={bucketTone ? <StatusLight tone={bucketTone} size="sm" decorative /> : undefined}
                  title={group.label} titleClassName={group.monoTitle ? 'mono' : undefined} count={group.items.length}
                  titleExtra={group.kind === 'status' && group.bucket === 'exited' ? (pruneExitedButton ?? undefined) : undefined}
                >
                  <TriageCardGrid keyboardNav={false}>{group.items.map(renderCard)}</TriageCardGrid>
                </ScreenSection>
              )
            })}
          </div>
        </>
      ) : (
        <>
          {pruneExitedButton && (statusFilter === 'exited' || statusFilter === 'all') ? <div className="term-overview-action-bar">{pruneExitedButton}</div> : null}
          <TriageCardGrid keyboardNav>{filteredItems.map(renderCard)}</TriageCardGrid>
        </>
      )}

      <PointDropdownMenu {...menus.contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
        {menus.contextTargetItem ? <TerminalActionMenuItems {...menuActions} item={menus.contextTargetItem} closeMenu={menus.closeContextMenu} /> : null}
      </PointDropdownMenu>
    </div>
  )
}
