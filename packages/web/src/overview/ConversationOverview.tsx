import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { OVERVIEW_CARD_META_SLOT, type AskSpec, type ConversationDetail, type ConversationSummary } from '@helmx/protocol/browser'
import { PluginSlot, useSharedNowMs } from '@helmx/plugin-client'
import {
  Badge, Button, HelmxIcon, IconButton, List, ListRow, LoadingState, Screen, ScreenSection, ScreenToolbar,
  SearchBox, SegmentedControl, Select, StatusLight, TabCount, Tooltip,
  useArrowItemNavigation, useContextMenuTrigger, usePersistedState, type StatusLightTone,
} from '@helmx/ui'
import { AskCard } from '../conversation/ask-dock/AskCard.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatStopwatchMs } from '../lib/format.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import {
  useAuthConnection, useConversations, useGroupedUi, useHelmxExternalStore, useLocationTargets,
  usePendingAsks, usePlugins, useProfilesSlice, useStoreActions,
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
  acknowledgeConversationErrors, clearErrorBatchNotice, markConversationsRead, markReadBatchNotice,
  resolveErrorJumpTarget, resolveUnreadFinalResultTarget, type ConversationOpenRequest,
} from './overview-actions-model.js'
import {
  OVERVIEW_DESCENDANT_LIMIT, batchModeToggleLabel, batchToggleLabel, buildArchivedOverviewCards,
  buildConversationDescendantModel, buildConversationTreeItemModel, buildOverviewCards,
  filterOverviewCards, getOverviewSearchDebounceMs, groupOverviewCards, isOverviewLongRunning,
  isOverviewLongWaiting, overviewBucketCounts, overviewFilterParamsRepair, overviewNodeOptions,
  overviewProfileOptions, overviewProjectKey, overviewProjectLabel, overviewProjectOptions,
  overviewShouldShowSectionHeaders, parseOverviewFilterParams, resolveOverviewCardTiming,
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

const EMPTY_PENDING_ASKS: ReadonlyArray<AskSpec> = []
const OVERVIEW_CARD_INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [contenteditable=""], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="option"], [role="tab"], [role="slider"], [role="menuitem"], [role="link"]'

function shouldActivateOverviewCardClick(event: MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented) return false
  if (typeof window !== 'undefined') {
    const selection = window.getSelection?.()
    if (selection !== null && selection !== undefined && selection.isCollapsed !== true && selection.toString().length > 0) {
      const { anchorNode, focusNode } = selection
      if ((anchorNode !== null && event.currentTarget.contains(anchorNode)) ||
          (focusNode !== null && event.currentTarget.contains(focusNode))) {
        return false
      }
    }
  }
  const target = event.target
  if (target instanceof Element) {
    const interactive = target.closest(OVERVIEW_CARD_INTERACTIVE_SELECTOR)
    if (interactive !== null && event.currentTarget.contains(interactive)) return false
  }
  return true
}

function OverviewLiveDurationReadout({
  waitingSince,
  runningSince,
  priorRunDurationMs,
  leadingSeparator,
  trailingSeparator,
}: {
  waitingSince?: number
  runningSince?: number
  priorRunDurationMs?: number
  leadingSeparator: boolean
  trailingSeparator: boolean
}): ReactNode {
  const { t } = useWebLocale()
  const since = waitingSince ?? runningSince
  const nowMs = useSharedNowMs(since !== undefined)
  if (since === undefined || nowMs === undefined) return null
  const elapsedMs = Math.max(0, nowMs - since)
  const formatted = formatStopwatchMs(elapsedMs)
  const isWaiting = waitingSince !== undefined
  const isLong = isWaiting ? isOverviewLongWaiting(elapsedMs) : isOverviewLongRunning(elapsedMs)
  const startedLabel = formatFullTimestamp(since)
  const tipParts: string[] = []
  if (startedLabel) {
    tipParts.push(t(isWaiting ? 'shell.overview.waitingSince' : 'shell.overview.startedAt', { time: startedLabel }))
  }
  if (!isWaiting && typeof priorRunDurationMs === 'number' && priorRunDurationMs > 0) {
    tipParts.push(t('shell.overview.priorTotalRun', { duration: formatDurationMs(priorRunDurationMs) }))
  }
  if (!isWaiting && isLong) {
    tipParts.push(t('shell.overview.longTaskHint'))
  }
  const className = isWaiting
    ? `overview-card-sub-time overview-card-sub-time-warn${isLong ? ' overview-card-sub-time-long-warn' : ''} mono tabular-nums`
    : `overview-card-sub-time${isLong ? ' overview-card-sub-time-long' : ''} mono tabular-nums`
  const text = isWaiting
    ? t('shell.overview.waited', { duration: formatted })
    : t('shell.overview.runningElapsed', { duration: formatted })
  return (
    <>
      {leadingSeparator && (
        <span className="overview-card-sub-sep" aria-hidden="true">·</span>
      )}
      <span
        className={className}
        data-long={isLong ? 'true' : undefined}
        title={tipParts.length > 0 ? tipParts.join('\n') : undefined}
      >
        {text}
      </span>
      {trailingSeparator && (
        <span className="overview-card-sub-sep" aria-hidden="true">·</span>
      )}
    </>
  )
}

const OverviewCardView = memo(function OverviewCardView({
  card,
  cardPendingAsks = EMPTY_PENDING_ASKS,
  projectLabel,
  hideProject = false,
  isSplit = false,
  onOpenConversation,
  onOpenTarget,
  onOpenSplit,
  onSelectProject,
  onClearErrors,
  onMarkRead,
  getDetail,
  viewedConversationIds,
  batchMode = false,
  selected = false,
  expanded = false,
  onToggleSelect,
  onToggleExpanded,
}: {
  card: OverviewCard
  cardPendingAsks?: ReadonlyArray<AskSpec>
  projectLabel?: string
  hideProject?: boolean
  isSplit?: boolean
  onOpenConversation: (id: number) => void
  onOpenTarget: (req: ConversationOpenRequest) => void
  onOpenSplit: (id: number) => void
  onSelectProject?: (projectKey: string) => void
  onClearErrors?: (members: ReadonlyArray<ConversationSummary>) => Promise<void>
  onMarkRead?: (conv: ConversationSummary) => Promise<void>
  getDetail?: (conversationId: number) => ConversationDetail | undefined
  viewedConversationIds: ReadonlySet<number>
  batchMode?: boolean
  selected?: boolean
  expanded?: boolean
  onToggleSelect: (id: number) => void
  onToggleExpanded?: (rootId: number) => void
}): ReactNode {
  const { t } = useWebLocale()
  const attentionId = useId()
  const [asksExpanded, setAsksExpanded] = useState(false)
  const [clearingError, setClearingError] = useState(false)
  const [markingRead, setMarkingRead] = useState(false)
  const needsAttention = card.bucket === 'needs_attention'
  const isUnreadDone = card.bucket === 'unread_done'
  const unreadResultTarget = isUnreadDone
    ? resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id))
    : undefined
  const { titleText: cardTitleText, errorText, remoteNodeId, waitingSince, runningSince, selectable, status } =
    buildConversationTreeItemModel(card, viewedConversationIds, t)
  const staticTiming = waitingSince === undefined && runningSince === undefined ? resolveOverviewCardTiming(card) : undefined
  const projectKey = overviewProjectKey(card.root)
  const showProjectTag = !hideProject && projectKey !== '' && projectLabel !== undefined && projectLabel !== ''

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
    <OverviewLiveDurationReadout
      waitingSince={waitingSince}
      runningSince={runningSince}
      priorRunDurationMs={card.root.runDurationMs}
      leadingSeparator={leadingParts.length > 0}
      trailingSeparator={trailingSummary !== null}
    />
  ) : null

  const toggleCardSelect = () => { if (selectable) onToggleSelect(card.root.id) }
  const openPrimaryCardTarget = () => {
    if (isUnreadDone) {
      onOpenTarget(resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id)))
      return
    }
    if (card.hasError && !card.hasWaiting && card.errorMembers.length > 0) {
      const errTarget = card.errorMembers[0]!
      onOpenTarget(resolveErrorJumpTarget(errTarget, getDetail?.(errTarget.id)))
      return
    }
    onOpenConversation(card.targetConversationId)
  }
  const activateCard = () => (batchMode ? toggleCardSelect() : openPrimaryCardTarget())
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
  const visibleAsks = asksExpanded ? cardPendingAsks : cardPendingAsks.slice(0, 1)
  const hiddenAsksCount = Math.max(0, cardPendingAsks.length - visibleAsks.length)

  // Real button on title cluster avoids nested interactive controls while card surface delegates click.
  return (
    <article
      className={`overview-card overview-card-${card.bucket}${selected ? ' is-selected' : ''}`}
      onClick={(e) => {
        if (shouldActivateOverviewCardClick(e)) activateCard()
      }}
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
          leading={
            card.root.pinned ? (
              <span className="overview-card-pin" title={t('shell.overview.pinnedTitle')} aria-label={t('shell.overview.pinnedTitle')}>
                <HelmxIcon name="pin" size={11} />
              </span>
            ) : undefined
          }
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
      {needsAttention && card.hasError && !batchMode && (
        <div className="overview-card-inline-actions overview-card-error-actions" onClick={(e) => e.stopPropagation()}>
          {(card.errorMembers.length > 0 ? card.errorMembers : [card.representative]).slice(0, 3).map((errConv) => (
            <Button
              key={errConv.id}
              variant="secondary"
              size="xs"
              icon="arrow-up-right"
              className="overview-error-jump-btn"
              title={errConv.lastError?.trim() || undefined}
              onClick={() => onOpenTarget(resolveErrorJumpTarget(errConv, getDetail?.(errConv.id)))}
            >
              {errConv.id === card.root.id
                ? t('shell.overview.jumpToError')
                : t('shell.overview.jumpToErrorMember', { id: errConv.id })}
            </Button>
          ))}
          {onClearErrors !== undefined && (
            <Button
              variant="ghost"
              size="xs"
              pending={clearingError}
              className="overview-error-clear-btn"
              onClick={() => {
                if (clearingError) return
                setClearingError(true)
                void onClearErrors(card.errorMembers.length > 0 ? card.errorMembers : [card.representative]).finally(() =>
                  setClearingError(false),
                )
              }}
            >
              {t('shell.overview.dismissError')}
            </Button>
          )}
        </div>
      )}
      {isUnreadDone && !batchMode && (
        <div className="overview-card-inline-actions overview-card-unread-actions" onClick={(e) => e.stopPropagation()}>
          <Button
            variant="secondary"
            size="xs"
            icon="arrow-up-right"
            className="overview-unread-jump-btn"
            onClick={() => onOpenTarget(resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id)))}
          >
            {unreadResultTarget?.hasAssistantResult === false
              ? t('shell.overview.openLatestUpdate')
              : t('shell.overview.viewFinalResult')}
          </Button>
          {onMarkRead !== undefined && (
            <Button
              variant="ghost"
              size="xs"
              icon="check"
              pending={markingRead}
              className="overview-unread-mark-btn"
              onClick={() => {
                if (markingRead) return
                setMarkingRead(true)
                void onMarkRead(card.root).finally(() => setMarkingRead(false))
              }}
            >
              {t('shell.overview.markRead')}
            </Button>
          )}
        </div>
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
      {showProjectTag && (
        <div className="overview-card-context" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="overview-card-project"
            title={projectKey}
            aria-label={`${t('shell.overview.projectFilterLabel')}: ${projectKey}`}
            onClick={() => onSelectProject?.(projectKey)}
          >
            <HelmxIcon name="folder" size={11} />
            <span className="overview-card-project-label mono">{projectLabel}</span>
          </button>
        </div>
      )}
      {needsAttention && visibleAsks.length > 0 && !batchMode && (
        <div className="overview-card-asks" onClick={(e) => e.stopPropagation()}>
          {visibleAsks.map((ask) => (
            <AskCard
              key={ask.id}
              ask={ask}
              hostConversationId={card.root.id}
              isPrimaryCard={false}
              hasNextPendingAsk={cardPendingAsks.length > 1}
              shortcutPanel={isSplit ? 'split' : 'primary'}
              shortcutActive={false}
              compact
              onOpenSource={isSplit ? onOpenConversation : onOpenSplit}
              {...(ask.conversationId !== card.root.id
                ? {
                    source: {
                      conversationId: ask.conversationId,
                      title:
                        card.descendants.find((d) => d.conv.id === ask.conversationId)?.conv.title ?? '',
                    },
                  }
                : {})}
            />
          ))}
          {(hiddenAsksCount > 0 || asksExpanded) && cardPendingAsks.length > 1 && (
            <Button
              variant="inline"
              size="xs"
              className="overview-card-asks-toggle"
              onClick={() => setAsksExpanded((prev) => !prev)}
            >
              {asksExpanded
                ? t('shell.overview.collapsePendingAsks')
                : t('shell.overview.morePendingAsks', { count: hiddenAsksCount })}
            </Button>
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
  const externalStore = useHelmxExternalStore()
  const { openTarget, openRightConversation, setScreenParams, pushNotice } = useStoreActions()
  const { background, viewedConversationIds } = useGlobalAttention()
  const conversations = useConversations()
  const pendingAsks = usePendingAsks()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, assetsLoaded } = useProfilesSlice()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { sseConnected } = useAuthConnection()
  const [markingAllRead, setMarkingAllRead] = useState(false)
  const [markingSelectedRead, setMarkingSelectedRead] = useState(false)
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
    project: projectFilter, source: sourceFilter, query: routeQueryFilter, groupBy,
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
    applyFilterParam({
      bucket: undefined,
      profile: undefined,
      node: undefined,
      project: undefined,
      source: undefined,
      q: undefined,
    })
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
  const pendingAsksByConv = useMemo(() => {
    const map = new Map<number, AskSpec[]>()
    for (const ask of pendingAsks) {
      if (ask.status !== 'pending') continue
      const list = map.get(ask.conversationId)
      if (list) list.push(ask)
      else map.set(ask.conversationId, [ask])
    }
    return map
  }, [pendingAsks])
  const isArchivedView = bucketFilter === 'archived'
  const activePoolCards = isArchivedView ? archivedCards : cards
  const visibleCards = useMemo(
    () =>
      filterOverviewCards(activePoolCards, {
        bucket: isArchivedView ? 'all' : bucketFilter,
        profileId: profileFilter,
        nodeId: nodeFilter,
        project: projectFilter,
        source: isArchivedView ? 'all' : sourceFilter,
        query: searchDraft,
      }),
    [activePoolCards, isArchivedView, bucketFilter, profileFilter, nodeFilter, projectFilter, sourceFilter, searchDraft],
  )
  const partitionAutomatedCards = useMemo(
    () =>
      !isArchivedView && sourceFilter === 'human'
        ? filterOverviewCards(cards, {
            bucket: bucketFilter,
            profileId: profileFilter,
            nodeId: nodeFilter,
            project: projectFilter,
            source: 'automated',
            query: searchDraft,
          })
        : [],
    [cards, isArchivedView, sourceFilter, bucketFilter, profileFilter, nodeFilter, projectFilter, searchDraft],
  )
  const showSectionHeaders = overviewShouldShowSectionHeaders({
    bucket: bucketFilter,
    profileId: profileFilter,
    nodeId: nodeFilter,
    project: projectFilter,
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
  const projectOptions = useMemo(() => overviewProjectOptions(allKnownCards), [allKnownCards])
  const projectLabelByKey = useMemo(
    () => new Map(projectOptions.map((opt) => [opt.id, opt.label] as const)),
    [projectOptions],
  )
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
    projectFilter !== '' ||
    (!isArchivedView && sourceFilter !== 'human') ||
    searchDraft.trim() !== ''
  const anyFilterActive = bucketFilter !== 'all' || anySubFilterActive
  const bucketCounts = useMemo(
    () =>
      overviewBucketCounts(
        cards,
        { profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: searchDraft },
        archivedCards,
      ),
    [cards, archivedCards, profileFilter, nodeFilter, projectFilter, sourceFilter, searchDraft],
  )
  const unreadVisibleCards = useMemo(
    () => visibleCards.filter((c) => c.bucket === 'unread_done' && c.root.unread),
    [visibleCards],
  )

  // Batch selection operates only on currently visible (non-collapsed) roots; server bulk-delete enforces plugin guards.
  const renderedRoots = useMemo(() => renderedCards.map((c) => c.root), [renderedCards])
  const archiveSourceRoots = useMemo(() => activePoolCards.map((c) => c.root), [activePoolCards])
  const batch = useBulkArchive({ renderedRoots, archiveSourceRoots, targetArchived: !isArchivedView, pushNotice, t })
  const selectedUnreadRoots = useMemo(
    () => renderedRoots.filter((r) => batch.selectedIds.has(r.id) && r.unread),
    [renderedRoots, batch.selectedIds],
  )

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
  const openTargetRequest = useCallback(
    (req: ConversationOpenRequest) =>
      openTarget(
        { kind: 'conversation', conversationId: req.conversationId },
        {
          ...(isSplit ? { split: true } : {}),
          ...(req.highlightEntryId !== undefined ? { highlightEntryId: req.highlightEntryId } : {}),
        },
      ),
    [openTarget, isSplit],
  )
  const openSplit = useCallback(
    (conversationId: number) => openRightConversation(conversationId),
    [openRightConversation],
  )
  const handleSelectProject = useCallback(
    (projectKey: string) =>
      applyFilterParam({ project: projectFilter === projectKey ? undefined : projectKey }),
    [applyFilterParam, projectFilter],
  )
  const handleClearErrors = useCallback(
    async (members: ReadonlyArray<ConversationSummary>) => {
      const liveMembers = members.map((m) => externalStore?.getConversationSummary(m.id) ?? m)
      const outcome = await acknowledgeConversationErrors(liveMembers)
      if (outcome.rejected > 0) {
        pushNotice(clearErrorBatchNotice(outcome, t))
      }
    },
    [externalStore, pushNotice, t],
  )
  const handleMarkOneRead = useCallback(
    async (conv: ConversationSummary) => {
      const liveConv = externalStore?.getConversationSummary(conv.id) ?? conv
      const outcome = await markConversationsRead([liveConv])
      if (outcome.rejected > 0) {
        pushNotice(markReadBatchNotice(outcome, t))
      }
    },
    [externalStore, pushNotice, t],
  )
  const handleMarkAllRead = useCallback(async () => {
    if (markingAllRead || unreadVisibleCards.length === 0) return
    setMarkingAllRead(true)
    try {
      const targets = unreadVisibleCards.map((c) => externalStore?.getConversationSummary(c.root.id) ?? c.root)
      const outcome = await markConversationsRead(targets)
      if (outcome.attempted > 0) {
        pushNotice(markReadBatchNotice(outcome, t))
      }
    } finally {
      setMarkingAllRead(false)
    }
  }, [markingAllRead, unreadVisibleCards, externalStore, pushNotice, t])
  const handleMarkSelectedRead = useCallback(async () => {
    if (markingSelectedRead || selectedUnreadRoots.length === 0) return
    setMarkingSelectedRead(true)
    try {
      const targets = selectedUnreadRoots.map((r) => externalStore?.getConversationSummary(r.id) ?? r)
      const outcome = await markConversationsRead(targets)
      if (outcome.attempted > 0) {
        pushNotice(markReadBatchNotice(outcome, t))
      }
      if (outcome.rejected === 0) {
        batch.exitBatchMode()
      }
    } finally {
      setMarkingSelectedRead(false)
    }
  }, [markingSelectedRead, selectedUnreadRoots, externalStore, pushNotice, t, batch])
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

  const cardPendingAsksOf = useCallback(
    (card: OverviewCard): AskSpec[] => {
      if (pendingAsksByConv.size === 0) return []
      const collected: AskSpec[] = []
      for (const memberId of card.memberIds) {
        const list = pendingAsksByConv.get(memberId)
        if (list) collected.push(...list)
      }
      return collected.sort((a, b) => a.createdAt - b.createdAt)
    },
    [pendingAsksByConv],
  )

  const renderCards = (list: ReadonlyArray<OverviewCard>) =>
    list.map((card) => {
      const pk = overviewProjectKey(card.root)
      return (
        <OverviewCardView
          key={card.root.id}
          card={card}
          cardPendingAsks={cardPendingAsksOf(card)}
          projectLabel={pk !== '' ? (projectLabelByKey.get(pk) ?? overviewProjectLabel(pk)) : undefined}
          hideProject={groupBy === 'project' || projectFilter !== ''}
          isSplit={isSplit}
          onOpenConversation={openConversation}
          onOpenTarget={openTargetRequest}
          onOpenSplit={openSplit}
          onSelectProject={handleSelectProject}
          onClearErrors={handleClearErrors}
          onMarkRead={handleMarkOneRead}
          getDetail={externalStore?.getConversationDetail}
          viewedConversationIds={viewedConversationIds}
          batchMode={batch.batchMode}
          selected={batch.selectedIds.has(card.root.id)}
          expanded={expandedCardIds.has(card.root.id)}
          onToggleSelect={batch.toggleSelect}
          onToggleExpanded={toggleCardExpanded}
        />
      )
    })

  const projectSelectOptions = useMemo(() => {
    const base = projectOptions.map((o) => ({ value: o.id, label: o.label }))
    if (projectFilter !== '' && !projectOptions.some((o) => o.id === projectFilter)) {
      base.unshift({ value: projectFilter, label: overviewProjectLabel(projectFilter) || projectFilter })
    }
    return [{ value: '', label: t('shell.overview.projectFilter') }, ...base]
  }, [projectOptions, projectFilter, t])

  const markAllReadButton = unreadVisibleCards.length > 0 && !batch.batchMode ? (
    <Button
      variant="secondary"
      size="xs"
      icon="check"
      pending={markingAllRead}
      className="overview-mark-all-read-btn"
      onClick={() => void handleMarkAllRead()}
    >
      {t('shell.overview.markAllRead', { count: unreadVisibleCards.length })}
    </Button>
  ) : null

  const automationPartitionSection =
    !isArchivedView && !batch.batchMode && visibleCards.length > 0 && sourceFilter === 'human' && partitionAutomatedCards.length > 0 ? (
      <ScreenSection
        key="partition:automated"
        className="overview-section overview-automation-partition"
        data-group-key="partition:automated"
        headingId={`${sectionIdPrefix}-partition-automated`}
        collapsible
        open={!activeCollapsedKeys.has('partition:automated')}
        onOpenChange={() => toggleGroupCollapsed('partition:automated')}
        rule
        leading={<HelmxIcon name="cpu" size={12} className="overview-section-icon" />}
        title={t('shell.overview.automationPartition')}
        count={partitionAutomatedCards.length}
        titleExtra={
          <Button
            variant="inline"
            size="xs"
            className="overview-automation-view-all"
            onClick={() => applyFilterParam({ source: 'automated' })}
          >
            {t('shell.overview.viewAllAutomated')}
          </Button>
        }
      >
        <List density="compact" className="overview-automation-list" label={t('shell.overview.automationPartition')}>
          {partitionAutomatedCards.map((card) => {
            const tm = buildConversationTreeItemModel(card, viewedConversationIds, t)
            const primaryError = card.errorMembers[0]
            const autoAsks = cardPendingAsksOf(card)
            const rowTone = card.hasError ? 'danger' : card.hasWaiting ? 'warn' : 'default'
            return (
              <ListRow
                key={card.root.id}
                className="overview-automation-row"
                tone={rowTone}
                onSelect={() =>
                  card.hasError && primaryError !== undefined
                    ? openTargetRequest(
                        resolveErrorJumpTarget(primaryError, externalStore?.getConversationDetail(primaryError.id)),
                      )
                    : openConversation(card.targetConversationId)
                }
                title={
                  <span className="overview-automation-title-wrap">
                    <span className="overview-card-id mono tabular-nums">#{card.root.id}</span>
                    <span className="overview-automation-title">{tm.titleText}</span>
                  </span>
                }
                meta={
                  <span className="overview-automation-meta">
                    <span>{card.profileLabel}</span>
                    {tm.remoteNodeId !== null && <span className="mono">@{tm.remoteNodeId}</span>}
                    {card.hasError && <Badge tone="err">{t('shell.overview.hasError')}</Badge>}
                    {card.hasWaiting && <Badge tone="warn">{t('shell.overview.waitingForYou')}</Badge>}
                  </span>
                }
                description={tm.errorText || card.summaryText || undefined}
                trailing={
                  (tm.waitingSince ?? tm.runningSince) !== undefined ? (
                    <ElapsedTimer
                      since={tm.waitingSince ?? tm.runningSince}
                      className={`overview-card-sub-time${tm.waitingSince !== undefined ? ' overview-card-sub-time-warn' : ''} mono tabular-nums`}
                    />
                  ) : undefined
                }
                status={
                  <ConversationStatusLight
                    conv={tm.status.conv}
                    background={tm.status.background}
                    aggregate={tm.status.aggregate}
                    showDone={tm.status.showDone}
                  />
                }
                actions={
                  <>
                    {card.hasError && primaryError !== undefined && (
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="arrow-up-right"
                        label={t('shell.overview.jumpToError')}
                        title={t('shell.overview.jumpToError')}
                        onClick={(e) => {
                          e.stopPropagation()
                          openTargetRequest(
                            resolveErrorJumpTarget(primaryError, externalStore?.getConversationDetail(primaryError.id)),
                          )
                        }}
                      />
                    )}
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="panel-right"
                      label={t('shell.sidebar.openInRightSplit')}
                      title={t('shell.sidebar.openInRightSplit')}
                      onClick={(e) => {
                        e.stopPropagation()
                        openSplit(card.targetConversationId)
                      }}
                    />
                  </>
                }
              >
                {autoAsks.length > 0 && !batch.batchMode ? (
                  <div className="overview-card-asks" onClick={(e) => e.stopPropagation()}>
                    <AskCard
                      ask={autoAsks[0]!}
                      hostConversationId={card.root.id}
                      isPrimaryCard={false}
                      hasNextPendingAsk={autoAsks.length > 1}
                      shortcutPanel={isSplit ? 'split' : 'primary'}
                      shortcutActive={false}
                      compact
                      onOpenSource={isSplit ? openConversation : openSplit}
                      {...(autoAsks[0]!.conversationId !== card.root.id
                        ? {
                            source: {
                              conversationId: autoAsks[0]!.conversationId,
                              title:
                                card.descendants.find((d) => d.conv.id === autoAsks[0]!.conversationId)?.conv.title ?? '',
                            },
                          }
                        : {})}
                    />
                  </div>
                ) : undefined}
              </ListRow>
            )
          })}
        </List>
      </ScreenSection>
    ) : null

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
            {(projectOptions.length > 0 || projectFilter !== '') && (
              <Select
                size="sm"
                className="overview-filter-select"
                aria-label={t('shell.overview.projectFilterLabel')}
                value={projectFilter}
                options={projectSelectOptions}
                onChange={(e) => applyFilterParam({ project: e.target.value || undefined })}
              />
            )}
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
                { value: 'project', label: t('shell.overview.groupByProject') },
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
          {selectedUnreadRoots.length > 0 && (
            <div className="overview-batch-extra">
              <Button
                variant="secondary"
                size="sm"
                icon="check"
                pending={markingSelectedRead}
                className="overview-batch-mark-read-btn"
                onClick={() => void handleMarkSelectedRead()}
              >
                {t('shell.overview.markSelectedRead', { count: selectedUnreadRoots.length })}
              </Button>
            </div>
          )}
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
                ) : group.kind === 'project' ? (
                  <HelmxIcon name="folder" size={12} className="overview-section-icon" />
                ) : group.kind === 'node' ? (
                  <HelmxIcon name={group.nodeId === 'local' ? 'laptop' : 'server'} size={12} className="overview-section-icon" />
                ) : undefined
              }
              title={group.label}
              titleClassName={group.kind === 'node' && group.nodeId !== 'local' ? 'mono' : undefined}
              count={group.cards.length}
              titleExtra={group.bucket === 'unread_done' ? markAllReadButton : undefined}
            >
              <div className="overview-grid">{renderCards(group.cards)}</div>
            </ScreenSection>
          ))}
          {automationPartitionSection}
        </div>
      ) : (
        <>
          {bucketFilter === 'unread_done' && markAllReadButton !== null && (
            <div className="overview-unread-bar">{markAllReadButton}</div>
          )}
          <div
            ref={cardStageRef}
            className="overview-grid"
            onKeyDown={onCardArrowKeyDown}
            onFocusCapture={onCardFocusCapture}
          >
            {renderCards(visibleCards)}
          </div>
          {automationPartitionSection}
        </>
      )}
    </Screen>
  )
}
