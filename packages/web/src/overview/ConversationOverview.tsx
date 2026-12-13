import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { OVERVIEW_CARD_META_SLOT } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Button, HelmxIcon, IconButton, LoadingState, Screen, ScreenSection, ScreenToolbar,
  SearchBox, SegmentedControl, Select, StatusLight, TabCount, Tooltip,
  useArrowItemNavigation, useContextMenuTrigger, usePersistedState, type StatusLightTone,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp } from '../lib/format.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import {
  useAuthConnection, useConversations, useGroupedUi, useLocationTargets,
  usePlugins, useProfilesSlice, useStoreActions,
} from '../lib/store-context.js'
import { ConversationBatchBar } from '../shell/ConversationBatchBar.js'
import { ElapsedTimer } from '../shell/ElapsedTimer.js'
import { NewTopicButton } from '../shell/NewTopicButton.js'
import { buildNewTopicCandidates } from '../shell/sidebar-model.js'
import { useGlobalAttention } from '../shell/use-attention-indicator.js'
import { useBulkArchive } from '../shell/use-bulk-archive.js'
import { parsePositiveIntArray, useCollapsibleGroups } from '../shell/use-collapsible-groups.js'
import {
  ConversationBatchCheckbox,
  ConversationItemHeadMeta,
  ConversationUpdatedTime,
  ConversationViewActionsMenu,
} from '../ui/ConversationItemPrimitives.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { hasConversationRowActions } from './conversation-item-model.js'
import {
  OVERVIEW_DESCENDANT_LIMIT, batchModeToggleLabel, batchToggleLabel, buildArchivedOverviewCards,
  buildConversationDescendantModel, buildConversationTreeItemModel, buildOverviewCards,
  filterOverviewCards, getOverviewSearchDebounceMs, groupOverviewCards, overviewBucketCounts,
  overviewFilterParamsRepair, overviewNodeOptions, overviewProfileOptions, overviewShouldShowSectionHeaders,
  parseOverviewFilterParams, resolveOverviewCardTiming,
  type OverviewBucketFilter, type OverviewCard, type OverviewCardBucket,
  type OverviewFilterParamKey, type OverviewGroupBy, type OverviewSourceFilter,
} from './overview-model.js'

export interface ConversationOverviewProps { isSplit?: boolean }

const EMPTY_EXPANDED_IDS: number[] = []
const EMPTY_EXPANDED_ID_SET: ReadonlySet<number> = new Set()
/**
 * Status lights for bucket headers: active attention buckets map to semantic tones, quiet uses neutral idle.
 * `archived` is a lifecycle filter rather than a live run state, so archived sections omit status lights.
 */
const SECTION_BUCKET_TONE: Record<Exclude<OverviewCardBucket, 'archived'>, StatusLightTone> = {
  needs_attention: 'blocked', running: 'working', unread_done: 'done', quiet: 'idle',
}

const OverviewCardView = memo(function OverviewCardView({
  card, onOpenConversation, onOpenSplit, viewedConversationIds, batchMode = false,
  selected = false, expanded = false, onToggleSelect, onToggleExpanded,
}: {
  card: OverviewCard; onOpenConversation: (id: number) => void; onOpenSplit: (id: number) => void
  viewedConversationIds: ReadonlySet<number>; batchMode?: boolean; selected?: boolean; expanded?: boolean
  onToggleSelect: (id: number) => void; onToggleExpanded?: (rootId: number) => void
}): ReactNode {
  const { t } = useWebLocale()
  const attentionId = useId()
  const needsAttention = card.bucket === 'needs_attention'
  const { titleText: cardTitleText, errorText, remoteNodeId, waitingSince, runningSince, selectable, status } =
    buildConversationTreeItemModel(card, viewedConversationIds, t)
  const staticTiming = waitingSince === undefined && runningSince === undefined ? resolveOverviewCardTiming(card) : undefined

  const leadingParts: ReactNode[] = []
  if (card.profileLabel !== '') {
    leadingParts.push(<span key="profile" className="overview-card-sub-profile">{card.profileLabel}</span>)
  }
  if (remoteNodeId !== null) {
    leadingParts.push(
      <span key="node" className="overview-card-sub-node mono" title={t('shell.node.title', { id: remoteNodeId })}>
        @{remoteNodeId}
      </span>,
    )
  }
  if (staticTiming?.settledRunMs !== undefined) {
    const cAt = formatFullTimestamp(card.root.createdAt)
    const uAt = formatFullTimestamp(card.root.updatedAt)
    const tip = [
      cAt && t('shell.overview.createdAt', { time: cAt }),
      uAt && t('shell.overview.updatedAt', { time: uAt }),
    ]
      .filter(Boolean)
      .join('\n')
    leadingParts.push(
      <span key="timing" className="overview-card-sub-time mono tabular-nums" title={tip || undefined}>
        {t('shell.overview.totalRun', { duration: formatDurationMs(staticTiming.settledRunMs) })}
      </span>,
    )
  }
  const trailingSummary = !needsAttention && card.summaryText !== '' ? (
    <span key="summary" className="overview-card-sub-summary" title={card.summaryText}>
      {card.summaryText}
    </span>
  ) : null
  const timerSince = waitingSince ?? runningSince
  const liveTimerNode = timerSince !== undefined ? (
    <ElapsedTimer
      since={timerSince}
      formatText={waitingSince !== undefined ? (duration) => t('shell.overview.waited', { duration }) : undefined}
      className={
        `overview-card-sub-time${waitingSince !== undefined ? ' overview-card-sub-time-warn' : ''} mono tabular-nums`
      }
      leadingSeparator={leadingParts.length > 0}
      trailingSeparator={trailingSummary !== null}
    />
  ) : null

  const toggleCardSelect = () => { if (selectable) onToggleSelect(card.root.id) }
  const activateCard = () => (batchMode ? toggleCardSelect() : onOpenConversation(card.targetConversationId))
  const buttonLabel = batchMode
    ? batchToggleLabel(cardTitleText, t)
    : t('shell.attention.openConversation', { id: card.targetConversationId })
  const descendantItems = card.directDescendants
  const collapseByDefault = card.bucket === 'quiet' || card.bucket === 'archived'
  const shownDescendants = expanded
    ? descendantItems
    : collapseByDefault
      ? []
      : descendantItems.slice(0, OVERVIEW_DESCENDANT_LIMIT)
  const hiddenCount = Math.max(0, descendantItems.length - OVERVIEW_DESCENDANT_LIMIT)
  const showDescendantToggle = collapseByDefault ? descendantItems.length > 0 : hiddenCount > 0
  const descendantToggleLabel = expanded
    ? t('shell.overview.collapseDescendants')
    : collapseByDefault
      ? descendantItems.length === 1
        ? t('shell.overview.quietDescendantOne')
        : t('shell.overview.quietDescendants', { count: descendantItems.length })
      : t('shell.overview.moreDescendants', { count: hiddenCount })

  // Disable custom context menu when row has zero actions so native browser context menu is preserved.
  const hasActions = hasConversationRowActions({ conversation: card.root, enableDelete: true, prependItemsCount: 1 })
  const contextMenu = useContextMenuTrigger({
    returnFocusSelector: '.overview-card-open',
    disabled: batchMode || !hasActions,
  })

  // Real button on title cluster avoids nested interactive controls while card surface delegates click.
  return (
    <article
      className={`overview-card overview-card-${card.bucket}${selected ? ' is-selected' : ''}`}
      onClick={activateCard}
      {...contextMenu.triggerProps}
    >
      <div className="overview-card-head">
        {batchMode && (
          <ConversationBatchCheckbox
            className="overview-card-batch-check"
            conversationId={card.root.id}
            titleText={cardTitleText}
            selectable={selectable}
            selected={selected}
            onToggleSelect={onToggleSelect}
          />
        )}
        <button
          type="button"
          className="overview-card-open"
          title={buttonLabel}
          aria-label={batchMode ? buttonLabel : undefined}
          aria-pressed={batchMode ? selected : undefined}
          aria-describedby={needsAttention ? attentionId : undefined}
          disabled={batchMode && !selectable}
          onClick={(e) => {
            e.stopPropagation()
            activateCard()
          }}
          onKeyDown={(e) => {
            if (batchMode || !isModEnter(e)) return
            e.preventDefault()
            e.stopPropagation()
            onOpenSplit(card.targetConversationId)
          }}
        >
          <span className="overview-card-id mono tabular-nums">#{card.root.id}</span>
          <span className="overview-card-title">{cardTitleText}</span>
        </button>
        <ConversationItemHeadMeta
          className="overview-card-head-meta"
          actionsOnlyClassName="overview-card-head-meta-actions-only"
          statusSlotClassName="overview-card-status-slot"
          actionsClassName="overview-card-actions"
          status={status}
          actions={
            batchMode ? null : (
              <ConversationViewActionsMenu
                conversation={card.root}
                targetConversationId={card.targetConversationId}
                onOpenSplit={onOpenSplit}
                triggerTabIndex={-1}
                contextMenu={contextMenu.menuProps}
              />
            )
          }
        />
      </div>
      {needsAttention && (
        <p id={attentionId} className="overview-card-attention" title={errorText}>
          {card.hasWaiting && t('shell.overview.waitingForYou')}
          {card.hasError && card.hasWaiting && ' · '}
          {card.hasError && t('shell.overview.hasError')}
          {errorText && ` · ${errorText}`}
        </p>
      )}
      {(leadingParts.length > 0 || liveTimerNode !== null || trailingSummary !== null) && (
        <div className="overview-card-sub">
          {leadingParts.flatMap((part, idx) =>
            idx === 0
              ? [part]
              : [<span key={`sep-${idx}`} className="overview-card-sub-sep" aria-hidden="true">·</span>, part],
          )}
          {liveTimerNode}
          {liveTimerNode === null && leadingParts.length > 0 && trailingSummary !== null && (
            <span className="overview-card-sub-sep" aria-hidden="true">·</span>
          )}
          {trailingSummary}
          {(card.bucket === 'quiet' || card.bucket === 'unread_done' || card.bucket === 'archived') && (
            <ConversationUpdatedTime updatedAt={card.root.updatedAt} />
          )}
        </div>
      )}
      <PluginSlot
        ownerPluginId="builtin:overview"
        name={OVERVIEW_CARD_META_SLOT}
        conversationId={card.root.id}
        slotProps={{ rootConversation: card.root, memberIds: card.memberIds }}
        className="overview-card-meta-slot"
      />
      {descendantItems.length > 0 && (
        <div className="overview-chips">
          {shownDescendants.map((descendant) => {
            const dm = buildConversationDescendantModel(descendant, viewedConversationIds, t)
            const subCount = descendant.subtreeDescendantCount ?? 0
            return (
              <button
                key={descendant.conv.id}
                type="button"
                className="overview-chip"
                title={t('shell.attention.openConversation', { id: descendant.conv.id })}
                onClick={(e) => {
                  e.stopPropagation()
                  if (batchMode) toggleCardSelect()
                  else onOpenConversation(descendant.conv.id)
                }}
              >
                <span className="overview-chip-label">{dm.titleText}</span>
                {subCount > 0 && (
                  <span
                    className="overview-chip-elapsed tabular-nums"
                    title={t('shell.sidebar.overviewDirectSubBadge', { count: subCount })}
                  >
                    {subCount}
                  </span>
                )}
                {dm.anchor && (
                  <ElapsedTimer
                    since={dm.anchor.since}
                    className={
                      `overview-chip-elapsed mono tabular-nums${dm.anchor.kind === 'waiting' ? ' overview-chip-elapsed-warn' : ''}`
                    }
                  />
                )}
                <ConversationStatusLight
                  conv={dm.status.conv}
                  background={dm.status.background}
                  aggregate={dm.status.aggregate}
                  showDone={dm.status.showDone}
                />
              </button>
            )
          })}
          {showDescendantToggle && (
            <button
              type="button"
              className={
                `overview-chip-more tabular-nums${collapseByDefault && !expanded ? ' overview-chip-quiet-summary' : ''}`
              }
              aria-expanded={expanded}
              title={descendantToggleLabel}
              onClick={(e) => {
                e.stopPropagation()
                onToggleExpanded?.(card.root.id)
              }}
            >
              {descendantToggleLabel}
            </button>
          )}
        </div>
      )}
    </article>
  )
})

export function ConversationOverview({ isSplit = false }: ConversationOverviewProps): ReactNode {
  const { locale, t } = useWebLocale()
  const { openTarget, openRightConversation, setScreenParams, pushNotice } = useStoreActions()
  const { background, viewedConversationIds } = useGlobalAttention()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, assetsLoaded } = useProfilesSlice()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { sseConnected } = useAuthConnection()
  const [expandedCardIdList, setExpandedCardIdList] = usePersistedState<number[]>(
    isSplit ? 'overview-split-expanded-cards' : 'overview-expanded-cards',
    EMPTY_EXPANDED_IDS,
    { tier: 'session', parse: parsePositiveIntArray },
  )
  const expandedCardIds = useMemo<ReadonlySet<number>>(
    () => (expandedCardIdList.length === 0 ? EMPTY_EXPANDED_ID_SET : new Set(expandedCardIdList)),
    [expandedCardIdList],
  )
  const sectionIdPrefix = useId()

  // Filter/group state lives in the unique Hash URL (`sp.*` / `ssp.*` params via store.setScreenParams, replace by default).
  const routeTarget = isSplit ? rightTarget : primaryTarget
  const overviewParams = routeTarget?.kind === 'overview' ? routeTarget.params : undefined
  const filter = useMemo(() => parseOverviewFilterParams(overviewParams), [overviewParams])
  const {
    bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter,
    source: sourceFilter, query: routeQueryFilter, groupBy,
  } = filter
  const [searchDraft, setSearchDraft] = useState(routeQueryFilter)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevRouteQueryRef = useRef(routeQueryFilter)

  const clearSearchTimer = useCallback(() => {
    if (searchTimerRef.current !== null) {
      clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
  }, [])
  useEffect(() => {
    if (prevRouteQueryRef.current === routeQueryFilter) return
    prevRouteQueryRef.current = routeQueryFilter
    clearSearchTimer()
    setSearchDraft((prev) => (prev === routeQueryFilter ? prev : routeQueryFilter))
  }, [routeQueryFilter, clearSearchTimer])
  useEffect(() => clearSearchTimer, [clearSearchTimer])

  const applyFilterParam = useCallback(
    (patch: Partial<Record<OverviewFilterParamKey, string | undefined>>) =>
      setScreenParams(patch, { split: isSplit === true }),
    [setScreenParams, isSplit],
  )
  const handleSearchChange = useCallback((next: string) => {
    setSearchDraft(next)
    clearSearchTimer()
    if (next === '') {
      applyFilterParam({ q: undefined })
      return
    }
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = null
      applyFilterParam({ q: next.trim() === '' ? undefined : next })
    }, getOverviewSearchDebounceMs())
  }, [applyFilterParam, clearSearchTimer])

  const clearAllFilters = useCallback(() => {
    clearSearchTimer()
    setSearchDraft('')
    applyFilterParam({ bucket: undefined, profile: undefined, node: undefined, source: undefined, q: undefined })
  }, [applyFilterParam, clearSearchTimer])

  // Deep-link self-repair: strip unknown keys / invalid enum values once at the boundary (replace history).
  useEffect(() => {
    const repair = overviewFilterParamsRepair(overviewParams)
    if (repair !== null) setScreenParams(repair, { split: isSplit === true })
  }, [overviewParams, isSplit, setScreenParams])

  const cards = useMemo(
    () => buildOverviewCards({ conversations, background, profiles, plugins, viewedConversationIds, t }),
    [conversations, background, profiles, plugins, viewedConversationIds, t],
  )
  const archivedCards = useMemo(
    () => buildArchivedOverviewCards({ conversations, background, profiles, plugins }),
    [conversations, background, profiles, plugins],
  )
  const isArchivedView = bucketFilter === 'archived'
  const activePoolCards = isArchivedView ? archivedCards : cards
  const visibleCards = useMemo(
    () =>
      filterOverviewCards(activePoolCards, {
        bucket: isArchivedView ? 'all' : bucketFilter,
        profileId: profileFilter,
        nodeId: nodeFilter,
        source: isArchivedView ? 'all' : sourceFilter,
        query: searchDraft,
      }),
    [activePoolCards, isArchivedView, bucketFilter, profileFilter, nodeFilter, sourceFilter, searchDraft],
  )
  const showSectionHeaders = overviewShouldShowSectionHeaders({
    bucket: bucketFilter,
    profileId: profileFilter,
    nodeId: nodeFilter,
    groupBy,
  })
  const cardGroups = useMemo(
    () => (showSectionHeaders ? groupOverviewCards(visibleCards, groupBy, t) : []),
    [showSectionHeaders, visibleCards, groupBy, t],
  )
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(searchDraft, {
    persistKey: isSplit ? 'overview-split-collapsed-groups' : 'overview-collapsed-groups',
    tier: 'local',
  })
  const renderedCards = useMemo(
    () => (showSectionHeaders ? cardGroups.flatMap((g) => (activeCollapsedKeys.has(g.key) ? [] : g.cards)) : visibleCards),
    [showSectionHeaders, visibleCards, cardGroups, activeCollapsedKeys],
  )
  // Data readiness gate: show loading until conversations arrive or assets + SSE are both ready so
  // an unloaded initial snapshot is never misreported as an empty system.
  const dataReady = conversations.length > 0 || (assetsLoaded && sseConnected)
  const allKnownCards = useMemo(() => [...cards, ...archivedCards], [cards, archivedCards])
  const profileOptions = useMemo(() => overviewProfileOptions(allKnownCards), [allKnownCards])
  const nodeOptions = useMemo(() => overviewNodeOptions(allKnownCards), [allKnownCards])
  const automatedCount = useMemo(() => cards.filter((c) => c.automated).length, [cards])
  const automatedNeedsAttentionCount = useMemo(
    () => cards.filter((c) => c.automated && c.bucket === 'needs_attention').length,
    [cards],
  )
  // Denominator tracks the active source pool so filtered counts stay aligned with the visible context.
  const sourcePoolTotal = isArchivedView
    ? archivedCards.length
    : sourceFilter === 'human'
      ? cards.length - automatedCount
      : sourceFilter === 'automated'
        ? automatedCount
        : cards.length
  const anySubFilterActive =
    profileFilter !== '' ||
    nodeFilter !== '' ||
    (!isArchivedView && sourceFilter !== 'human') ||
    searchDraft.trim() !== ''
  const anyFilterActive = bucketFilter !== 'all' || anySubFilterActive
  const bucketCounts = useMemo(
    () =>
      overviewBucketCounts(
        cards,
        { profileId: profileFilter, nodeId: nodeFilter, source: sourceFilter, query: searchDraft },
        archivedCards,
      ),
    [cards, archivedCards, profileFilter, nodeFilter, sourceFilter, searchDraft],
  )

  // Batch selection operates only on currently visible (non-collapsed) roots; server bulk-delete enforces plugin guards.
  const renderedRoots = useMemo(() => renderedCards.map((c) => c.root), [renderedCards])
  const archiveSourceRoots = useMemo(() => activePoolCards.map((c) => c.root), [activePoolCards])
  const batch = useBulkArchive({ renderedRoots, archiveSourceRoots, targetArchived: !isArchivedView, pushNotice, t })

  const toggleCardExpanded = useCallback(
    (rootId: number) =>
      setExpandedCardIdList((prev) => (prev.includes(rootId) ? prev.filter((id) => id !== rootId) : [...prev, rootId])),
    [setExpandedCardIdList],
  )
  const openConversation = useCallback(
    (conversationId: number) =>
      openTarget({ kind: 'conversation', conversationId }, isSplit ? { split: true } : undefined),
    [openTarget, isSplit],
  )
  const openSplit = useCallback(
    (conversationId: number) => openRightConversation(conversationId),
    [openRightConversation],
  )
  const { containerRef: cardStageRef, onKeyDown: onCardArrowKeyDown, onFocusCapture: onCardFocusCapture } =
    useArrowItemNavigation({
      itemSelector: '.overview-card-open',
      orientation: 'grid',
      rowSelector: 'article.overview-card',
      rowActionSelector: '.overview-card-actions button',
    })
  const newTopicCandidates = useMemo(
    () => buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems: groupedUi.sidebarItems, locale }),
    [profiles, conversations, plugins, groupedUi.sidebarItems, locale],
  )
  const openNewTopic = useCallback(
    (profileId: string, opts?: { flush?: boolean }) =>
      openStandbyWithFocus(
        { panel: isSplit ? 'split' : 'primary', profileId },
        () => openTarget({ kind: 'agent', profileId }, isSplit ? { split: true } : undefined),
        opts,
      ),
    [isSplit, openTarget],
  )

  const statsSubtitle = isArchivedView
    ? anySubFilterActive
      ? t('shell.overview.statsArchivedFiltered', { count: visibleCards.length, total: archivedCards.length })
      : t('shell.overview.statsArchived', { count: visibleCards.length })
    : anyFilterActive
      ? t('shell.overview.statsFiltered', { count: visibleCards.length, total: sourcePoolTotal })
      : t('shell.overview.stats', { count: visibleCards.length })

  const renderCards = (list: ReadonlyArray<OverviewCard>) =>
    list.map((card) => (
      <OverviewCardView
        key={card.root.id}
        card={card}
        onOpenConversation={openConversation}
        onOpenSplit={openSplit}
        viewedConversationIds={viewedConversationIds}
        batchMode={batch.batchMode}
        selected={batch.selectedIds.has(card.root.id)}
        expanded={expandedCardIds.has(card.root.id)}
        onToggleSelect={batch.toggleSelect}
        onToggleExpanded={toggleCardExpanded}
      />
    ))

  return (
    <Screen
      topbar
      layout="contained"
      className={`conversation-overview${isSplit ? ' is-split' : ''}`}
      dataView="conversation-overview"
      icon="activity"
      title={t('shell.overview.title')}
      subtitle={<span className="tabular-nums">{statsSubtitle}</span>}
      actions={
        <NewTopicButton
          variant="toolbar"
          className="overview-newtopic-btn"
          candidates={newTopicCandidates}
          onSelectProfile={openNewTopic}
        />
      }
      toolbar={
        <ScreenToolbar
          className="overview-toolbar"
          label={t('shell.overview.title')}
          actions={
            <>
              <SearchBox
                variant="toolbar"
                size="sm"
                className="overview-search-box"
                value={searchDraft}
                onChange={handleSearchChange}
                onCleared={() => {
                  clearSearchTimer()
                  setSearchDraft('')
                  applyFilterParam({ q: undefined })
                }}
                placeholder={t('shell.overview.searchPlaceholder')}
                ariaLabel={t('shell.overview.searchLabel')}
                clearLabel={t('shell.overview.clearSearch')}
              />
              <Tooltip content={batchModeToggleLabel(batch.batchMode, t)} side="top">
                <IconButton
                  variant="ghost"
                  size="sm"
                  active={batch.batchMode}
                  className="overview-batch-toggle"
                  icon="check-square"
                  aria-label={batchModeToggleLabel(batch.batchMode, t)}
                  aria-pressed={batch.batchMode}
                  onClick={batch.toggleBatchMode}
                />
              </Tooltip>
            </>
          }
        >
          <SegmentedControl<OverviewBucketFilter>
            size="sm"
            value={bucketFilter}
            aria-label={t('shell.overview.title')}
            onValueChange={(value) => applyFilterParam({ bucket: value === 'all' ? undefined : value })}
            items={[
              { value: 'all', label: t('shell.overview.filterAll'), badge: <TabCount>{bucketCounts.all}</TabCount> },
              {
                value: 'needs_attention',
                label: t('shell.overview.filterNeeds'),
                badge: <TabCount>{bucketCounts.needs_attention}</TabCount>,
              },
              {
                value: 'unread_done',
                label: t('shell.overview.filterUnread'),
                badge: <TabCount>{bucketCounts.unread_done}</TabCount>,
              },
              {
                value: 'running',
                label: t('shell.overview.filterRunning'),
                badge: <TabCount>{bucketCounts.running}</TabCount>,
              },
              ...(archivedCards.length > 0 || isArchivedView
                ? [{
                    value: 'archived' as const,
                    label: t('shell.overview.filterArchived'),
                    badge: <TabCount>{bucketCounts.archived}</TabCount>,
                  }]
                : []),
            ]}
          />
          <div className="overview-filter-selects">
            <Select
              size="sm"
              className="overview-filter-select"
              aria-label={t('shell.overview.profileFilterLabel')}
              value={profileFilter}
              options={[
                { value: '', label: t('shell.overview.profileFilter') },
                ...profileOptions.map((o) => ({ value: o.id, label: o.label })),
              ]}
              onChange={(e) => applyFilterParam({ profile: e.target.value || undefined })}
            />
            <Select
              size="sm"
              className="overview-filter-select"
              aria-label={t('shell.overview.nodeFilterLabel')}
              value={nodeFilter}
              options={[
                { value: '', label: t('shell.overview.nodeFilter') },
                ...nodeOptions.map((id) => ({
                  value: id,
                  label: id === 'local' ? t('shell.overview.localNode') : id,
                })),
              ]}
              onChange={(e) => applyFilterParam({ node: e.target.value || undefined })}
            />
            {!isArchivedView && (sourceFilter !== 'human' || automatedCount > 0) && (
              <Select
                size="sm"
                className="overview-filter-select"
                aria-label={t('shell.overview.sourceFilterLabel')}
                value={sourceFilter}
                options={[
                  { value: 'human', label: t('shell.overview.sourceHuman') },
                  {
                    value: 'automated',
                    label: automatedCount > 0
                      ? t('shell.overview.sourceAutomatedWithCount', { count: automatedCount })
                      : t('shell.overview.sourceAutomated'),
                  },
                  { value: 'all', label: t('shell.overview.sourceFilter') },
                ]}
                onChange={(e) =>
                  applyFilterParam({
                    source: e.target.value === 'human' ? undefined : (e.target.value as OverviewSourceFilter),
                  })
                }
              />
            )}
            <Select<OverviewGroupBy>
              size="sm"
              className="overview-filter-select overview-group-select"
              prefixIcon="layers"
              aria-label={t('shell.overview.groupByLabel')}
              value={groupBy}
              options={[
                { value: 'status', label: t('shell.overview.groupByStatus') },
                { value: 'profile', label: t('shell.overview.groupByProfile') },
                { value: 'node', label: t('shell.overview.groupByNode') },
              ]}
              onChange={(e) =>
                applyFilterParam({
                  group: e.target.value === 'status' ? undefined : (e.target.value as OverviewGroupBy),
                })
              }
            />
          </div>
        </ScreenToolbar>
      }
      banner={
        !isArchivedView && sourceFilter === 'human' && automatedNeedsAttentionCount > 0 ? (
          <div className="callout callout-warn overview-automated-banner" role="status">
            <HelmxIcon name="alert-triangle" size={13} />
            <span className="callout-text">
              {t('shell.overview.automatedNeedsAttention', { count: automatedNeedsAttentionCount })}
            </span>
            <Button
              size="xs"
              className="overview-automated-banner-btn"
              onClick={() => applyFilterParam({ source: 'automated', bucket: 'needs_attention' })}
            >
              {t('shell.overview.viewAutomatedAttention')}
            </Button>
          </div>
        ) : undefined
      }
    >
      {batch.batchMode && (
        <div className="overview-batch-bar-wrap">
          <ConversationBatchBar className="overview-batch-bar" batch={batch} restore={isArchivedView} />
        </div>
      )}

      {!dataReady ? (
        <div className="overview-grid">
          <div className="overview-empty overview-loading">
            <LoadingState label={t('shell.overview.loading')} iconSize={13} />
          </div>
        </div>
      ) : visibleCards.length === 0 ? (
        <div className="overview-grid">
          {!isArchivedView && !anyFilterActive && sourcePoolTotal === 0 ? (
            <div className="overview-empty">{t('shell.overview.emptySystem')}</div>
          ) : (
            <div className="overview-empty">
              <span>
                {t(
                  isArchivedView && archivedCards.length === 0
                    ? 'shell.overview.emptyArchived'
                    : 'shell.overview.emptyFiltered',
                )}
              </span>
              <Button
                variant="secondary"
                size="sm"
                icon="rotate-ccw"
                className="overview-clear-filters"
                onClick={clearAllFilters}
              >
                {t('shell.overview.clearFilters')}
              </Button>
            </div>
          )}
        </div>
      ) : showSectionHeaders ? (
        <div
          ref={cardStageRef}
          className="overview-sections"
          onKeyDown={onCardArrowKeyDown}
          onFocusCapture={onCardFocusCapture}
        >
          {cardGroups.map((group) => (
            <ScreenSection
              key={group.key}
              className={`overview-section overview-section-${group.kind}${group.bucket ? ` overview-section-${group.bucket}` : ''}`}
              data-group-key={group.key}
              headingId={`${sectionIdPrefix}-${group.key}`}
              collapsible
              open={!activeCollapsedKeys.has(group.key)}
              onOpenChange={() => toggleGroupCollapsed(group.key)}
              rule
              leading={
                group.kind === 'bucket' && group.bucket !== undefined && group.bucket !== 'archived' ? (
                  <StatusLight tone={SECTION_BUCKET_TONE[group.bucket]} size="sm" decorative />
                ) : group.kind === 'profile' ? (
                  <HelmxIcon name="bot" size={12} className="overview-section-icon" />
                ) : group.kind === 'node' ? (
                  <HelmxIcon name={group.nodeId === 'local' ? 'laptop' : 'server'} size={12} className="overview-section-icon" />
                ) : undefined
              }
              title={group.label}
              titleClassName={group.kind === 'node' && group.nodeId !== 'local' ? 'mono' : undefined}
              count={group.cards.length}
            >
              <div className="overview-grid">{renderCards(group.cards)}</div>
            </ScreenSection>
          ))}
        </div>
      ) : (
        <div
          ref={cardStageRef}
          className="overview-grid"
          onKeyDown={onCardArrowKeyDown}
          onFocusCapture={onCardFocusCapture}
        >
          {renderCards(visibleCards)}
        </div>
      )}
    </Screen>
  )
}
