import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { OVERVIEW_CARD_META_SLOT, type AskSpec, type ConversationDetail, type ConversationSummary } from '@helmx/protocol/browser'
import { PluginSlot, useSharedNowMs } from '@helmx/plugin-client'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, HelmxIcon, IconButton, LoadingState, Popover, PopoverContent, PopoverHeader, PopoverPortal, PopoverTrigger, Screen, ScreenSection, ScreenToolbar,
  isImeComposingEvent,
  SearchBox, SegmentedControl, Select, StatusLight, TabCount, Tooltip, ToggleChip,
  TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard, TriageCardGrid, TriageProjectPill,
  VirtualGrid, type VirtualGridRow, type VirtualGridSection, useContextMenuTrigger,
  type StatusLightTone, type TriageCardTone,
} from '@helmx/ui'
import { OverviewAskCards, OverviewAskList } from '../conversation/ask-dock/OverviewAskCards.js'
import { conversationScopeKey } from './conversation-groups.js'
import { ConversationAncestorPath } from './ConversationAncestorPath.js'
import { ConversationScopeStatus } from './ConversationScopeStatus.js'
import { isVisibleRun } from '../shell/conversation-status-model.js'
import { useConversationTracking } from './use-conversation-tracking.js'
import { useOverviewBatch } from './use-overview-batch.js'
import { useArchivedOverview } from './use-archived-overview.js'
import { useConversationGrouping, type ScopeIssue } from './use-conversation-grouping.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { serverNow } from '../lib/server-clock.js'
import { formatDurationMs, formatFullTimestamp, formatStopwatchMs } from '../lib/format.js'
import {
  useAuthConnection, useConversations, useGroupedUi, useHelmxExternalStore, useLocationTargets,
  usePendingAsks, usePluginCatalogReady, usePlugins, useProfilesSlice, useStoreActions,
} from '../lib/store-context.js'
import { ConversationBatchBar } from '../shell/ConversationBatchBar.js'
import { ElapsedTimer } from '../shell/ElapsedTimer.js'
import { NewTopicButton } from '../shell/NewTopicButton.js'
import { buildNewTopicCandidates, isConversationBulkSelectable } from '../shell/sidebar-model.js'
import { useActivityBackground, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { useExpandedCards, useCollapsibleGroups } from '../shell/use-collapsible-groups.js'
import { ConversationBatchCheckbox, ConversationUpdatedTime, ConversationViewActionsMenu } from '../ui/ConversationItemPrimitives.js'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import {
  OVERVIEW_DESCENDANT_LIMIT, acknowledgeConversationErrors, batchModeToggleLabel, batchToggleLabel,
  buildConversationDescendantModel, buildConversationTreeItemModel, buildOverviewActiveFilters, buildOverviewCards,
  clearErrorBatchNotice, conversationGroupOptions, filterOverviewCards, getOverviewSearchDebounceMs, groupOverviewCards,
  isOverviewLongRunning, isOverviewLongWaiting, markConversationsRead,
  markReadBatchNotice, countMatchingBuckets, overviewFilterOptions, overviewFilterParamsRepair,
  overviewProjectKey, overviewProjectLabel, overviewRowId,
  overviewShouldShowSectionHeaders, parseOverviewFilterParams, resolveErrorJumpTarget,
  resolveOverviewCardTiming, resolveUnreadFinalResultTarget,
  type ConversationOpenRequest, type OverviewBucketFilter, type OverviewCard, type OverviewCardBucket, type OverviewCardGroup,
  type OverviewDescendant, type OverviewFilterParamKey, type OverviewFilterState, type OverviewGroupBy,
} from './overview-model.js'

export interface ConversationOverviewProps { isSplit?: boolean }

const EMPTY_PENDING_ASKS: ReadonlyArray<AskSpec> = []
const SECTION_BUCKET_TONE: Record<Exclude<OverviewCardBucket, 'archived'>, StatusLightTone> = {
  needs_attention: 'blocked', running: 'working', unread_done: 'done', quiet: 'idle',
}

interface OverviewSection extends VirtualGridSection<OverviewCard> {
  group?: Omit<OverviewCardGroup, 'cards'>
  /** Includes matches on pages that have not been fetched yet. */
  rows: readonly Pick<OverviewCard, 'root' | 'childMatch'>[]
}

const batchDisabled = (card: OverviewCard) => !!card.childMatch || !isConversationBulkSelectable(card.root)
const estimateOverviewRow = ({ first, section, items }: VirtualGridRow<OverviewCard, OverviewSection>) => {
  const heading = first && section.key !== 'flat' ? 42 : 0
  return heading + items.reduce((height, card) => Math.max(height, card.childMatch ? 90 : card.bucket === 'needs_attention' ? 170 : card.bucket === 'unread_done' ? 120 : 90), 0)
}

interface OverviewCardCtx {
  batchMode: boolean
  viewedConversationIds: ReadonlySet<number>
  getDetail?: (id: number) => ConversationDetail | undefined
  onOpenConversation: (id: number) => void
  onOpenTarget: (req: ConversationOpenRequest) => void
  onOpenSplit: (id: number) => void
  onSelectProject: (projectKey: string) => void
  onClearErrors: (members: ReadonlyArray<ConversationSummary>) => Promise<void>
  onMarkRead: (conv: ConversationSummary) => Promise<void>
  onToggleSelect: (id: number, shiftKey?: boolean) => void
  onToggleExpanded: (rootId: number) => void
}

const cardToneOf = (bucket: OverviewCardBucket): TriageCardTone =>
  bucket === 'needs_attention' ? 'attention' : bucket === 'running' ? 'running' : 'default'

function OverviewLiveDurationReadout({
  waitingSince, runningSince, priorRunDurationMs, leadingSeparator, trailingSeparator,
}: {
  waitingSince?: number; runningSince?: number; priorRunDurationMs?: number; leadingSeparator: boolean; trailingSeparator: boolean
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
  const tips = [
    startedLabel && t(isWaiting ? 'shell.overview.waitingSince' : 'shell.overview.startedAt', { time: startedLabel }),
    !isWaiting && typeof priorRunDurationMs === 'number' && priorRunDurationMs > 0 && t('shell.overview.priorTotalRun', { duration: formatDurationMs(priorRunDurationMs) }),
    !isWaiting && isLong && t('shell.overview.longTaskHint'),
  ].filter(Boolean)
  return (
    <>
      {leadingSeparator && <span className="overview-card-sub-sep" aria-hidden="true">·</span>}
      <span
        className={isWaiting ? `overview-card-sub-time overview-card-sub-time-warn${isLong ? ' overview-card-sub-time-long-warn' : ''} mono tabular-nums` : `overview-card-sub-time${isLong ? ' overview-card-sub-time-long' : ''} mono tabular-nums`}
        data-long={isLong ? 'true' : undefined}
        title={tips.length ? tips.join('\n') : undefined}
      >
        {t(isWaiting ? 'shell.overview.waited' : 'shell.overview.runningElapsed', { duration: formatted })}
      </span>
      {trailingSeparator && <span className="overview-card-sub-sep" aria-hidden="true">·</span>}
    </>
  )
}

function OverviewErrorActions({ errors, conversationId, ctx }: {
  errors: readonly ConversationSummary[]; conversationId: number; ctx: OverviewCardCtx
}) {
  const { t } = useWebLocale()
  const [pending, setPending] = useState(false)
  const dismiss = async () => {
    if (pending) return
    setPending(true)
    try { await ctx.onClearErrors(errors) } finally { setPending(false) }
  }
  return <div className="overview-card-inline-actions overview-card-error-actions" onClick={event => event.stopPropagation()}>
    {errors.slice(0, 3).map(error => (
      <Button key={error.id} variant="secondary" size="xs" icon="arrow-up-right" className="overview-error-jump-btn" title={error.lastError?.trim() || undefined}
        onClick={() => ctx.onOpenTarget(resolveErrorJumpTarget(error, ctx.getDetail?.(error.id)))}>
        {error.id === conversationId ? t('shell.overview.jumpToError') : t('shell.overview.jumpToErrorMember', { id: error.id })}
      </Button>
    ))}
    <Button variant="ghost" size="xs" pending={pending} className="overview-error-clear-btn" onClick={dismiss}>{t('shell.overview.dismissError')}</Button>
  </div>
}

function OverviewChildMatch({ hit, asks, tabIndex, ctx }: {
  hit: OverviewDescendant; asks: readonly AskSpec[]; tabIndex: number; ctx: OverviewCardCtx
}) {
  const { t } = useWebLocale()
  const { batchMode } = ctx
  const pathId = useId()
  const menu = useContextMenuTrigger({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR, disabled: batchMode })
  const { conv, titleText, status } = buildConversationDescendantModel(hit, ctx.viewedConversationIds, t)
  const failed = conv.status === 'error'
  const attention = failed || asks.length > 0
  return (
    <TriageCard
      className="overview-card"
      tone={attention ? 'attention' : 'default'}
      attentionClassName="overview-card-attention"
      attention={failed ? conv.lastError?.trim() || t('shell.overview.hasError') : undefined}
      disabled={batchMode}
      onActivate={() => ctx.onOpenConversation(conv.id)}
      onSplitOpen={batchMode ? undefined : () => ctx.onOpenSplit(conv.id)}
      headClassName="overview-card-head"
      triggerClassName="overview-card-open"
      triggerProps={{ tabIndex, 'aria-describedby': pathId, title: batchMode ? t('shell.overview.batchChild') : t('shell.attention.openConversation', { id: conv.id }) }}
      leading={<span className="overview-card-id mono tabular-nums">#{conv.id}</span>}
      title={titleText}
      titleClassName="overview-card-title"
      headMetaClassName="overview-card-head-meta"
      statusSlotClassName="overview-card-status-slot"
      status={status.hasLight ? <ConversationStatusLight conv={conv} background={status.background} showDone={status.showDone} /> : undefined}
      actionsClassName="overview-card-actions"
      actions={batchMode ? undefined : <ConversationViewActionsMenu conversation={conv} targetConversationId={conv.id} onOpenSplit={ctx.onOpenSplit} triggerTabIndex={-1} contextMenu={menu.menuProps} />}
      subtitleClassName="overview-card-sub"
      subtitle={<ConversationAncestorPath id={pathId} conversation={conv} />}
      {...menu.triggerProps}
    >
      {!batchMode && failed && <OverviewErrorActions errors={[conv]} conversationId={conv.id} ctx={ctx} />}
      {!batchMode && asks.length > 0 && <OverviewAskList asks={asks} hostConversationId={conv.id} sourceTitle={() => titleText} />}
    </TriageCard>
  )
}

const OverviewCardView = memo(function OverviewCardView({
  card, tabIndex, workLabel, cardPendingAsks = EMPTY_PENDING_ASKS, projectLabel, hideProject = false, selected = false, expanded = false, ctx,
}: {
  card: OverviewCard
  tabIndex: number
  workLabel?: string
  cardPendingAsks?: ReadonlyArray<AskSpec>
  projectLabel?: string
  hideProject?: boolean
  selected?: boolean
  expanded?: boolean
  ctx: OverviewCardCtx
}): ReactNode {
  const { t } = useWebLocale()
  const attentionId = useId()
  const [markingRead, setMarkingRead] = useState(false)
  const { batchMode, viewedConversationIds, getDetail } = ctx

  const needsAttention = card.bucket === 'needs_attention'
  const isUnreadDone = card.bucket === 'unread_done'
  const unreadResultTarget = isUnreadDone ? resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id)) : undefined
  const { titleText, errorText, remoteNodeId, waitingSince, runningSince, selectable, status } = buildConversationTreeItemModel(card, viewedConversationIds, t)
  const staticTiming = waitingSince === undefined && runningSince === undefined ? resolveOverviewCardTiming(card) : undefined
  const projectKey = overviewProjectKey(card.root)
  const showProjectTag = !hideProject && projectKey !== '' && Boolean(projectLabel)

  const leadingParts: ReactNode[] = []
  if (card.profileLabel) leadingParts.push(<span key="profile" className="overview-card-sub-profile">{card.profileLabel}</span>)
  if (remoteNodeId !== null) {
    leadingParts.push(<span key="node" className="overview-card-sub-node mono" title={t('shell.node.title', { id: remoteNodeId })}>@{remoteNodeId}</span>)
  }
  if (staticTiming?.settledRunMs !== undefined) {
    const cAt = formatFullTimestamp(card.root.createdAt)
    const uAt = formatFullTimestamp(card.root.updatedAt)
    const tip = [cAt && t('shell.overview.createdAt', { time: cAt }), uAt && t('shell.overview.updatedAt', { time: uAt })].filter(Boolean).join('\n')
    leadingParts.push(<span key="timing" className="overview-card-sub-time mono tabular-nums" title={tip || undefined}>{t('shell.overview.totalRun', { duration: formatDurationMs(staticTiming.settledRunMs) })}</span>)
  }
  const trailingSummary = needsAttention ? null : workLabel && card.bucket !== 'running' ? workLabel : isVisibleRun(card.root) ? (
    <ConversationActivityLine conversationId={card.root.id} status="working" className="overview-card-sub-summary" />
  ) : card.summaryText ? <span className="overview-card-sub-summary" title={card.summaryText}>{card.summaryText}</span> : null
  const liveTimerNode = waitingSince !== undefined || runningSince !== undefined ? (
    <OverviewLiveDurationReadout waitingSince={waitingSince} runningSince={runningSince} priorRunDurationMs={card.root.runDurationMs} leadingSeparator={leadingParts.length > 0} trailingSeparator={trailingSummary !== null} />
  ) : null

  const toggleCardSelect = (shiftKey: boolean) => { if (selectable) ctx.onToggleSelect(card.root.id, shiftKey) }
  const openPrimary = () => {
    if (card.directOpen) return ctx.onOpenConversation(card.targetConversationId)
    if (isUnreadDone) return ctx.onOpenTarget(resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id)))
    if (card.hasError && !card.hasWaiting && card.errorMembers.length > 0) {
      const err = card.errorMembers[0]!
      return ctx.onOpenTarget(resolveErrorJumpTarget(err, getDetail?.(err.id)))
    }
    ctx.onOpenConversation(card.targetConversationId)
  }
  const buttonLabel = batchMode ? batchToggleLabel(titleText, t) : t('shell.attention.openConversation', { id: card.targetConversationId })
  const descendants = card.directDescendants
  const collapseByDefault = card.bucket === 'quiet' || card.bucket === 'archived'
  const shownDescendants = expanded ? descendants : collapseByDefault ? [] : descendants.slice(0, OVERVIEW_DESCENDANT_LIMIT)
  const hiddenCount = Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT)
  const showDescToggle = collapseByDefault ? descendants.length > 0 : hiddenCount > 0
  const descToggleLabel = expanded
    ? t('shell.overview.collapseDescendants')
    : collapseByDefault
      ? descendants.length === 1 ? t('shell.overview.quietDescendantOne') : t('shell.overview.quietDescendants', { count: descendants.length })
      : t('shell.overview.moreDescendants', { count: hiddenCount })

  const markRead = async () => {
    if (markingRead) return
    setMarkingRead(true)
    try { await ctx.onMarkRead(card.root) } finally { setMarkingRead(false) }
  }
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR, disabled: batchMode })
  const isHeadActionsOnly = !card.root.pinned && !status.hasLight && !batchMode
  const hasSubtitle = leadingParts.length > 0 || liveTimerNode !== null || trailingSummary !== null

  return (
    <TriageCard
      className={`overview-card overview-card-${card.bucket}`}
      tone={cardToneOf(card.bucket)}
      quiet={collapseByDefault}
      selected={selected}
      data-batch={batchMode || undefined}
      onActivate={event => batchMode ? toggleCardSelect(event.shiftKey) : openPrimary()}
      onSplitOpen={batchMode ? undefined : () => ctx.onOpenSplit(card.targetConversationId)}
      headClassName="overview-card-head"
      batchCheckbox={batchMode ? <ConversationBatchCheckbox className="overview-card-batch-check" conversationId={card.root.id} titleText={titleText} selectable={selectable} selected={selected} onToggleSelect={ctx.onToggleSelect} /> : undefined}
      triggerClassName="overview-card-open"
      triggerProps={{ tabIndex, title: buttonLabel, 'aria-label': batchMode ? buttonLabel : undefined, 'aria-pressed': batchMode ? selected : undefined, disabled: batchMode && !selectable }}
      leading={<span className="overview-card-id mono tabular-nums">#{card.root.id}</span>}
      title={titleText}
      titleClassName="overview-card-title"
      headMetaClassName={isHeadActionsOnly ? 'overview-card-head-meta overview-card-head-meta-actions-only' : 'overview-card-head-meta'}
      headLeading={card.root.pinned ? <span className="overview-card-pin" title={t('shell.overview.pinnedTitle')} aria-label={t('shell.overview.pinnedTitle')}><HelmxIcon name="pin" size={11} /></span> : undefined}
      statusSlotClassName="overview-card-status-slot"
      status={status.hasLight ? <ConversationStatusLight conv={status.conv} background={status.background} aggregate={status.aggregate} showDone={status.showDone} /> : undefined}
      actionsClassName="overview-card-actions"
      actions={batchMode ? undefined : <ConversationViewActionsMenu conversation={card.root} targetConversationId={card.targetConversationId} onOpenSplit={ctx.onOpenSplit} triggerTabIndex={-1} contextMenu={contextMenu.menuProps} />}
      attentionClassName="overview-card-attention"
      attentionId={needsAttention ? attentionId : undefined}
      attentionProps={needsAttention && errorText ? { title: errorText } : undefined}
      attention={needsAttention ? <>{!card.hasWaiting && !card.hasError && (workLabel ?? t('status.needsAttention'))}{card.hasWaiting && t('shell.overview.waitingForYou')}{card.hasError && card.hasWaiting && ' · '}{card.hasError && t('shell.overview.hasError')}{errorText && ` · ${errorText}`}</> : undefined}
      subtitleClassName="overview-card-sub"
      subtitle={
        hasSubtitle ? (
          <>
            {leadingParts.flatMap((part, idx) => (idx === 0 ? [part] : [<span key={`sep-${idx}`} className="overview-card-sub-sep" aria-hidden="true">·</span>, part]))}
            {liveTimerNode}
            {liveTimerNode === null && leadingParts.length > 0 && trailingSummary !== null && <span className="overview-card-sub-sep" aria-hidden="true">·</span>}
            {trailingSummary}
            {(card.bucket === 'quiet' || card.bucket === 'unread_done' || card.bucket === 'archived') && <ConversationUpdatedTime updatedAt={card.root.updatedAt} />}
          </>
        ) : undefined
      }
      contextClassName="overview-card-context"
      context={showProjectTag ? <TriageProjectPill className="overview-card-project" labelClassName="overview-card-project-label" icon="folder" label={projectLabel!} title={projectKey} aria-label={`${t('shell.overview.projectFilterLabel')}: ${projectKey}`} onClick={() => ctx.onSelectProject(projectKey)} /> : undefined}
      {...contextMenu.triggerProps}
    >
      {needsAttention && card.hasError && !batchMode && <OverviewErrorActions errors={card.errorMembers} conversationId={card.root.id} ctx={ctx} />}
      {isUnreadDone && !batchMode && (
        <div className="overview-card-inline-actions overview-card-unread-actions" onClick={(e) => e.stopPropagation()}>
          <Button variant="secondary" size="xs" icon="arrow-up-right" className="overview-unread-jump-btn" onClick={() => ctx.onOpenTarget(resolveUnreadFinalResultTarget(card.root, getDetail?.(card.root.id)))}>
            {t(unreadResultTarget?.hasAssistantResult === false ? 'shell.overview.openLatestUpdate' : 'shell.overview.viewFinalResult')}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            icon="check"
            pending={markingRead}
            className="overview-unread-mark-btn"
            onClick={markRead}
          >
            {t('shell.overview.markRead')}
          </Button>
        </div>
      )}
      {needsAttention && cardPendingAsks.length > 0 && !batchMode && (
        <OverviewAskList
          asks={cardPendingAsks}
          hostConversationId={card.root.id}
          sourceTitle={id => card.descendants.find(d => d.conv.id === id)?.conv.title ?? ''}
        />
      )}
      <PluginSlot ownerPluginId="builtin:overview" name={OVERVIEW_CARD_META_SLOT} conversationId={card.root.id} slotProps={{ rootConversation: card.root, memberIds: card.memberIds }} className="overview-card-meta-slot" />
      {descendants.length > 0 && (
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
                onClick={(e) => { e.stopPropagation(); if (batchMode) toggleCardSelect(e.shiftKey); else ctx.onOpenConversation(descendant.conv.id) }}
              >
                <span className="overview-chip-label">{dm.titleText}</span>
                {subCount > 0 && <span className="overview-chip-elapsed tabular-nums" title={t('shell.sidebar.overviewDirectSubBadge', { count: subCount })}>{subCount}</span>}
                {dm.anchor && <ElapsedTimer since={dm.anchor.since} className={`overview-chip-elapsed mono tabular-nums${dm.anchor.kind === 'waiting' ? ' overview-chip-elapsed-warn' : ''}`} />}
                <ConversationStatusLight conv={dm.status.conv} background={dm.status.background} aggregate={dm.status.aggregate} showDone={dm.status.showDone} />
              </button>
            )
          })}
          {showDescToggle && (
            <button
              type="button"
              className={`overview-chip-more tabular-nums${collapseByDefault && !expanded ? ' overview-chip-quiet-summary' : ''}`}
              aria-expanded={expanded}
              title={descToggleLabel}
              onClick={(e) => { e.stopPropagation(); ctx.onToggleExpanded(card.root.id) }}
            >
              {descToggleLabel}
            </button>
          )}
        </div>
      )}
    </TriageCard>
  )
})

function useGroupingDay(active: boolean) {
  const [day, setDay] = useState<number>()
  useEffect(() => {
    if (!active) return
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      const now = serverNow()
      setDay(new Date(now).setHours(0, 0, 0, 0))
      timer = setTimeout(refresh, new Date(now).setHours(24, 0, 0, 0) - now)
    }
    refresh()
    return () => clearTimeout(timer)
  }, [active])
  return active ? day : undefined
}

export function ConversationOverview({ isSplit = false }: ConversationOverviewProps): ReactNode {
  const { t } = useWebLocale()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { openTarget, openRightConversation, setScreenParams } = useStoreActions()
  const pendingAsks = usePendingAsks()
  const openConversation = useCallback((id: number) => openTarget({ kind: 'conversation', conversationId: id }, isSplit ? { split: true } : undefined), [openTarget, isSplit])
  const target = isSplit ? rightTarget : primaryTarget
  const params = target?.kind === 'overview' ? target.params : undefined
  const fixed = params?.fixed === '1'
  const fixedScope = fixed ? params.scope : undefined
  const filters = useMemo(() => parseOverviewFilterParams(params), [params])
  const grouping = useConversationGrouping(filters.groupBy, params?.scope)
  const { scope, independent, all } = grouping
  const catalogReady = usePluginCatalogReady()
  // Without a directory the independent filter would silently accept every root.
  let issue: ScopeIssue | undefined = grouping.scopeIssue
  if (fixed && !fixedScope) issue = { status: 'invalid' }
  if (!issue && fixedScope && independent && !all.length) issue = { status: catalogReady ? 'invalid' : 'loading' }
  const redundantGroup = !!fixedScope && !!grouping.groupingDirectory && (independent || filters.groupBy === scope?.directory.key)
  useEffect(() => {
    const repair = overviewFilterParamsRepair(params)
    if (!fixed && issue?.status === 'invalid') setScreenParams({ ...repair, scope: undefined }, { split: isSplit })
    else if (redundantGroup) setScreenParams({ ...repair, group: undefined }, { split: isSplit })
    else if (repair) setScreenParams(repair, { split: isSplit })
  }, [params, fixed, issue?.status, redundantGroup, setScreenParams, isSplit])

  const scopeLabel = independent ? t('shell.overview.independent')
    : scope && `${scope.directory.label} ${scope.group?.label ?? t('shell.scope.unlinked')}`
  const title = fixedScope && scopeLabel ? `${scopeLabel} · ${t('shell.overview.title')}` : t('shell.overview.title')
  // Selection and search belong to the scope. An in-progress answer belongs to the pending request.
  return (
    <OverviewAskCards pendingAsks={pendingAsks} isSplit={isSplit} onOpenSource={isSplit ? openConversation : openRightConversation}>
      {issue ? (
        <Screen topbar className={`conversation-overview${isSplit ? ' is-split' : ''}`} dataView="conversation-overview" icon="layout-grid" title={title}>
          <ConversationScopeStatus issue={issue} onClear={() => fixed
            ? openTarget({ kind: 'overview' }, { split: isSplit })
            : setScreenParams({ scope: undefined }, { split: isSplit })} />
        </Screen>
      ) : (
        <OverviewContent key={fixedScope} isSplit={isSplit} title={title} fixedScope={fixedScope} params={params}
          filters={filters} grouping={grouping} pendingAsks={pendingAsks} openConversation={openConversation} />
      )}
    </OverviewAskCards>
  )
}

function OverviewContent({ isSplit, title, fixedScope, params: overviewParams, filters: routeFilters, grouping, pendingAsks, openConversation }: {
  openConversation: (id: number) => void
  pendingAsks: readonly AskSpec[]
  isSplit: boolean
  title: string
  fixedScope?: string
  params?: Record<string, string>
  filters: OverviewFilterState
  grouping: ReturnType<typeof useConversationGrouping<OverviewGroupBy>>
}): ReactNode {
  const { locale, t } = useWebLocale()
  const externalStore = useHelmxExternalStore()
  const { openTarget, openRightConversation, setScreenParams, pushNotice } = useStoreActions()
  const { background } = useActivityBackground()
  const viewedConversationIds = useViewedConversations(useReadingTargets(true))
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, assetsLoaded } = useProfilesSlice()
  const { sseConnected } = useAuthConnection()
  const [markingAllRead, setMarkingAllRead] = useState(false)
  const { expandedCardIds, toggleCardExpanded } = useExpandedCards(isSplit ? 'overview-split-expanded-cards' : 'overview-expanded-cards')
  const sectionIdPrefix = useId()

  const { bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: routeQueryFilter } = routeFilters
  const { directories, groupingDirectory, groupBy, scope, independent, includeRoot } = grouping
  const groupDirectories = fixedScope ? directories.filter(d => !independent && d !== scope?.directory) : directories
  const [searchDraft, setSearchDraft] = useState(routeQueryFilter)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevRouteQueryRef = useRef(routeQueryFilter)

  const clearSearchTimer = useCallback(() => {
    if (searchTimerRef.current !== null) { clearTimeout(searchTimerRef.current); searchTimerRef.current = null }
  }, [])
  useEffect(() => {
    if (prevRouteQueryRef.current === routeQueryFilter) return
    prevRouteQueryRef.current = routeQueryFilter
    clearSearchTimer()
    setSearchDraft((prev) => (prev === routeQueryFilter ? prev : routeQueryFilter))
  }, [routeQueryFilter, clearSearchTimer])
  useEffect(() => clearSearchTimer, [clearSearchTimer])

  // 窄容器（<= 680px）下搜索按需展开：仅在用户点开或深链/外部导航带入检索词时展开，空检索词 Esc 收起。
  const [searchOpen, setSearchOpen] = useState(() => routeQueryFilter.trim() !== '')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchToggleRef = useRef<HTMLButtonElement | null>(null)
  const filterTriggerRef = useRef<HTMLButtonElement | null>(null)
  const viewMenuRef = useRef<HTMLButtonElement | null>(null)
  const pendingSearchFocusRef = useRef(false)
  // 搜索收起或条件标签被移除后，焦点落到仍可见的工具栏入口（display:none 的入口 focus 无效，顺延到下一个），不停在 body
  const pendingToolbarFocusRef = useRef<'search' | 'filters' | null>(null)
  const focusToolbarEntry = useCallback((kind: 'search' | 'filters') => {
    const order = kind === 'search' ? [searchToggleRef, filterTriggerRef, viewMenuRef] : [filterTriggerRef, viewMenuRef, searchToggleRef]
    for (const ref of order) {
      const target = ref.current
      if (!target) continue
      target.focus({ preventScroll: true })
      if (document.activeElement === target) return
    }
  }, [])
  useEffect(() => { if (routeQueryFilter.trim() !== '') setSearchOpen(true) }, [routeQueryFilter])
  useEffect(() => {
    if (!searchOpen || !pendingSearchFocusRef.current) return
    pendingSearchFocusRef.current = false
    searchInputRef.current?.focus({ preventScroll: true })
  }, [searchOpen])
  const openSearch = useCallback(() => { pendingSearchFocusRef.current = true; setSearchOpen(true) }, [])
  const closeSearchFromKeyboard = useCallback(() => {
    if (!searchOpen) { focusToolbarEntry('search'); return }
    pendingToolbarFocusRef.current = 'search'
    setSearchOpen(false)
  }, [searchOpen, focusToolbarEntry])

  const applyFilterParam = useCallback((patch: Partial<Record<OverviewFilterParamKey, string | undefined>>) => setScreenParams(patch, { split: isSplit }), [setScreenParams, isSplit])
  const handleSearchChange = useCallback((next: string) => {
    setSearchDraft(next)
    clearSearchTimer()
    if (fixedScope || !next) { applyFilterParam({ q: next || undefined }); return }
    searchTimerRef.current = setTimeout(() => { searchTimerRef.current = null; applyFilterParam({ q: next.trim() ? next : undefined }) }, getOverviewSearchDebounceMs())
  }, [applyFilterParam, clearSearchTimer, fixedScope])

  const clearAllFilters = useCallback(() => {
    clearSearchTimer()
    setSearchDraft('')
    applyFilterParam({ bucket: undefined, profile: undefined, node: undefined, project: undefined, source: undefined, q: undefined, scope: fixedScope })
  }, [applyFilterParam, clearSearchTimer, fixedScope])

  const { tracking, attention, workLabels } = useConversationTracking(directories, scope)
  const cards = useMemo(() => buildOverviewCards({ conversations, background, profiles, plugins, viewedConversationIds, t, includeRoot, attention }),
    [conversations, background, profiles, plugins, viewedConversationIds, t, includeRoot, attention])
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
  const filters = useMemo(() => ({
    profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: searchDraft, directories,
  }), [profileFilter, nodeFilter, projectFilter, sourceFilter, searchDraft, directories])
  const searchPending = searchDraft.trim() !== routeQueryFilter.trim()
  const archivePage = useArchivedOverview({
    conversations, background, profiles, plugins, filters, includeRoot, enabled: isArchivedView && !searchPending,
  })
  const matching = useMemo(() => filterOverviewCards(cards, { ...filters, bucket: 'all' }), [cards, filters])
  const bucketCounts = useMemo(() => countMatchingBuckets(matching, archivePage.matching.length), [matching, archivePage.matching.length])
  const visibleCards = useMemo(() => bucketFilter === 'archived' ? archivePage.cards
    : bucketFilter === 'all' ? matching : matching.filter(card => card.bucket === bucketFilter), [matching, archivePage.cards, bucketFilter])
  const splitAuto = !isArchivedView && sourceFilter === 'all'
  const partitionAutomatedCards = useMemo(() => (splitAuto ? visibleCards.filter((c) => c.automated) : []), [visibleCards, splitAuto])
  const humanVisibleCards = useMemo(() => (splitAuto ? visibleCards.filter((c) => !c.automated) : visibleCards), [visibleCards, splitAuto])

  const showSectionHeaders = groupBy !== scope?.directory.key && overviewShouldShowSectionHeaders({ bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, groupBy })
  const groupingDay = useGroupingDay(groupBy === 'date')
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(searchDraft, { persistKey: isSplit ? 'overview-split-collapsed-groups' : 'overview-collapsed-groups', scopeKey: fixedScope, tier: 'local' })
  const sections = useMemo(() => {
    const list: OverviewSection[] = []
    if (!showSectionHeaders) {
      if (isArchivedView || humanVisibleCards.length) list.push({ key: 'flat', items: humanVisibleCards, rows: isArchivedView ? archivePage.matching : humanVisibleCards })
    } else if (isArchivedView) {
      const loaded = new Map(humanVisibleCards.map(card => [overviewRowId(card), card]))
      for (const group of groupOverviewCards(archivePage.matching, groupBy, t, { directory: groupingDirectory, nowMs: groupingDay })) {
        const items = group.cards.map(row => loaded.get(overviewRowId(row))).filter(card => card !== undefined)
        list.push({ key: group.key, group, items, rows: group.cards, collapsed: activeCollapsedKeys.has(group.key) })
      }
    } else {
      for (const group of groupOverviewCards(humanVisibleCards, groupBy, t, { directory: groupingDirectory, nowMs: groupingDay, tracking })) {
        list.push({ key: group.key, group, items: group.cards, rows: group.cards, collapsed: activeCollapsedKeys.has(group.key) })
      }
    }
    if (partitionAutomatedCards.length > 0) {
      const key = 'partition:automated'
      list.push({ key, items: partitionAutomatedCards, rows: partitionAutomatedCards, collapsed: activeCollapsedKeys.has(key) })
    }
    return list
  }, [showSectionHeaders, isArchivedView, humanVisibleCards, archivePage.matching, groupBy, t, groupingDirectory, groupingDay, tracking, partitionAutomatedCards, activeCollapsedKeys])

  const dataReady = (conversations.length > 0 || (assetsLoaded && sseConnected)) &&
    !(isArchivedView && (searchPending || (archivePage.loading && !visibleCards.length)))
  const automatedCount = useMemo(() => cards.filter((c) => c.automated).length, [cards])
  const automatedNeedsAttentionCount = useMemo(() => cards.filter((c) => c.automated && c.bucket === 'needs_attention').length, [cards])
  const { profileOptions, nodeOptions, projectLabelByKey, available } = useMemo(
    () => overviewFilterOptions([...cards, ...archivePage.roots], automatedCount, sourceFilter),
    [cards, archivePage.roots, automatedCount, sourceFilter],
  )
  const sourcePoolTotal = isArchivedView ? archivePage.roots.length : sourceFilter === 'human' ? cards.length - automatedCount : sourceFilter === 'automated' ? automatedCount : cards.length
  const activeFilters = useMemo(
    () => buildOverviewActiveFilters({ ...(!fixedScope && { scope, independent }), project: projectFilter, profileId: profileFilter, nodeId: nodeFilter, source: sourceFilter, archivedView: isArchivedView, profileOptions, t }),
    [fixedScope, scope, independent, projectFilter, profileFilter, nodeFilter, sourceFilter, isArchivedView, profileOptions, t],
  )
  const anySubFilterActive = activeFilters.length > 0 || searchDraft.trim() !== ''
  const anyFilterActive = bucketFilter !== 'all' || anySubFilterActive
  useEffect(() => {
    const pending = pendingToolbarFocusRef.current
    if (pending === null) return
    pendingToolbarFocusRef.current = null
    focusToolbarEntry(pending)
  }, [searchOpen, activeFilters, focusToolbarEntry])
  const removeFilterFromChip = useCallback((param: OverviewFilterParamKey) => {
    pendingToolbarFocusRef.current = 'filters'
    applyFilterParam({ [param]: undefined })
  }, [applyFilterParam])
  const clearAllFiltersFromChip = useCallback(() => {
    pendingToolbarFocusRef.current = 'filters'
    clearAllFilters()
  }, [clearAllFilters])
  const unreadVisibleCards = useMemo(() => visibleCards.filter((c) => !c.childMatch && c.bucket === 'unread_done' && c.root.unread), [visibleCards])
  const renderedRoots = useMemo(() => sections.flatMap(section => section.collapsed ? [] : section.items.filter(card => !card.childMatch).map(card => card.root)), [sections])
  const batchRoots = useMemo(() => isArchivedView
    ? sections.flatMap(section => section.collapsed ? [] : section.rows.filter(row => !row.childMatch).map(row => row.root))
    : renderedRoots, [isArchivedView, sections, renderedRoots])
  const batch = useOverviewBatch(batchRoots, isArchivedView, overviewParams?.scope)

  const openTargetRequest = useCallback(
    (req: ConversationOpenRequest) => openTarget({ kind: 'conversation', conversationId: req.conversationId }, { ...(isSplit ? { split: true } : {}), ...(req.highlightEntryId !== undefined ? { highlightEntryId: req.highlightEntryId } : {}) }),
    [openTarget, isSplit],
  )
  const handleSelectProject = useCallback((pk: string) => applyFilterParam({ project: projectFilter === pk ? undefined : pk }), [applyFilterParam, projectFilter])
  const handleClearErrors = useCallback(async (members: ReadonlyArray<ConversationSummary>) => {
    const outcome = await acknowledgeConversationErrors(members)
    if (outcome.rejected > 0) pushNotice(clearErrorBatchNotice(outcome, t))
  }, [pushNotice, t])
  const handleMarkOneRead = useCallback(async (conv: ConversationSummary) => {
    const outcome = await markConversationsRead([conv])
    if (outcome.rejected > 0) pushNotice(markReadBatchNotice(outcome, t))
  }, [pushNotice, t])
  const handleMarkAllRead = useCallback(async () => {
    if (markingAllRead || unreadVisibleCards.length === 0) return
    setMarkingAllRead(true)
    try {
      const outcome = await markConversationsRead(unreadVisibleCards.map((c) => c.root), batch.checkScope)
      if (outcome.attempted > 0) pushNotice(markReadBatchNotice(outcome, t))
    } finally { setMarkingAllRead(false) }
  }, [markingAllRead, unreadVisibleCards, pushNotice, t, batch.checkScope])
  const lastCreatedProfileId = useLastCreatedProfileId()
  const newTopicCandidates = useMemo(() => buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId), [profiles, conversations, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId])

  const statsSubtitle = searchDraft.trim() ? t('shell.overview.searchResults', { count: isArchivedView ? bucketCounts.archived : visibleCards.length })
    : isArchivedView
      ? anySubFilterActive ? t('shell.overview.statsArchivedFiltered', { count: bucketCounts.archived, total: sourcePoolTotal }) : t('shell.overview.statsArchived', { count: bucketCounts.archived })
      : anyFilterActive ? t('shell.overview.statsFiltered', { count: visibleCards.length, total: sourcePoolTotal }) : t('shell.overview.stats', { count: visibleCards.length })

  const cardCtx = useMemo<OverviewCardCtx>(() => ({
    batchMode: batch.batchMode, viewedConversationIds, getDetail: externalStore?.getConversationDetail,
    onOpenConversation: openConversation, onOpenTarget: openTargetRequest, onOpenSplit: openRightConversation,
    onSelectProject: handleSelectProject, onClearErrors: handleClearErrors, onMarkRead: handleMarkOneRead,
    onToggleSelect: batch.toggleSelect, onToggleExpanded: toggleCardExpanded,
  }), [batch.batchMode, batch.toggleSelect, viewedConversationIds, externalStore, openConversation, openTargetRequest, openRightConversation, handleSelectProject, handleClearErrors, handleMarkOneRead, toggleCardExpanded])

  const renderCards = (list: ReadonlyArray<OverviewCard>, tabStop?: OverviewCard) => list.map((card) => {
    const id = overviewRowId(card)
    // Each request has a single form host, including when both a root and its child match.
    const asks = pendingAsksByConv.size === 0 ? EMPTY_PENDING_ASKS : searchDraft.trim() ? pendingAsksByConv.get(id) ?? EMPTY_PENDING_ASKS
      : card.memberIds.flatMap(member => pendingAsksByConv.get(member) ?? []).sort((a, b) => a.createdAt - b.createdAt)
    if (card.childMatch) return <OverviewChildMatch key={id} hit={card.childMatch} asks={asks} tabIndex={card === tabStop ? 0 : -1} ctx={cardCtx} />
    const pk = overviewProjectKey(card.root)
    return (
      <OverviewCardView
        key={card.root.id}
        card={card}
        tabIndex={card === tabStop ? 0 : -1}
        workLabel={isArchivedView ? undefined : workLabels.get(card.root.id)}
        cardPendingAsks={asks}
        projectLabel={pk ? (projectLabelByKey.get(pk) ?? overviewProjectLabel(pk)) : undefined}
        hideProject={groupBy === 'project' || projectFilter !== ''}
        selected={batch.selectedIds.has(card.root.id)}
        expanded={expandedCardIds.has(card.root.id)}
        ctx={cardCtx}
      />
    )
  })

  const projectSelectOptions = useMemo(() => {
    const base = Array.from(projectLabelByKey, ([value, label]) => ({ value, label }))
    if (projectFilter && !projectLabelByKey.has(projectFilter)) base.unshift({ value: projectFilter, label: overviewProjectLabel(projectFilter) || projectFilter })
    return [{ value: '', label: t('shell.overview.projectFilter') }, ...base]
  }, [projectLabelByKey, projectFilter, t])

  // 高级筛选只在能真正改变结果时出现；深链已带入的维度即使当前无效果也保留控件供调整与清除。
  const showSourceFilter = !isArchivedView && available.source
  const selectFilter = (key: 'project' | 'profile' | 'node' | 'source', value: string, options: { value: string; label: string }[]) => (
    <Select
      size="sm"
      className="overview-filter-select"
      aria-label={t(`shell.overview.${key}FilterLabel`)}
      value={value}
      options={options}
      onChange={event => applyFilterParam({ [key]: event.target.value === (key === 'source' ? 'human' : '') ? undefined : event.target.value })}
    />
  )
  const showProjectFilter = available.project || projectFilter !== ''
  const showProfileFilter = available.profile || profileFilter !== ''
  const showNodeFilter = available.node || nodeFilter !== ''
  const showFilterEntry = (!fixedScope && directories.length > 0) || showProjectFilter || showProfileFilter || showNodeFilter || showSourceFilter

  const markAllReadButton = unreadVisibleCards.length > 0 && !batch.batchMode ? (
    <Button variant="secondary" size="xs" icon="check" pending={markingAllRead} className="overview-mark-all-read-btn" onClick={() => void handleMarkAllRead()}>
      {t('shell.overview.markAllRead', { count: unreadVisibleCards.length })}
    </Button>
  ) : null

  const renderRow = ({ section, first, items }: VirtualGridRow<OverviewCard, OverviewSection>, tabStop: OverviewCard | undefined, index: number) => {
    const { group, key } = section
    const grid = (
      <TriageCardGrid
        className={first ? 'overview-grid' : 'overview-grid overview-grid-next'}
        keyboardNav={false}
        role={!first && key !== 'flat' ? 'group' : undefined}
        aria-label={!first && key !== 'flat' ? group?.label ?? t('shell.overview.automationPartition') : undefined}
      >
        {renderCards(items, tabStop)}
      </TriageCardGrid>
    )
    if (!first || key === 'flat') return grid
    const automation = group === undefined
    const label = group?.label ?? t('shell.overview.automationPartition')
    const groupIds = batch.batchMode && !section.collapsed ? section.rows.map(overviewRowId).filter(id => batch.selectable.has(id)) : []
    const allSelected = groupIds.length > 0 && groupIds.every(id => batch.selectedIds.has(id))
    const groupCheck = groupIds.length > 0 && (
      <IconButton
        size="xs" className="overview-group-batch-check" disabled={batch.busy}
        icon={<HelmxIcon name={allSelected ? 'check-square' : 'square'} size={12} />}
        aria-label={t(allSelected ? 'shell.overview.deselectGroup' : 'shell.overview.selectGroup', { label })}
        aria-pressed={allSelected} onClick={() => batch.setRangeSelected(groupIds, !allSelected)}
      />
    )
    const className = automation ? 'overview-automation-partition' : `overview-section-${group.kind}${group.bucket ? ` overview-section-${group.bucket}` : ''}`
    return (
      <ScreenSection
        className={`overview-section ${className}${index > 0 ? ' overview-section-next' : ''}`}
        data-group-key={key}
        headingId={`${sectionIdPrefix}-${key}`}
        collapsible
        open={!section.collapsed}
        onOpenChange={() => toggleGroupCollapsed(key)}
        rule
        leading={
          automation ? <HelmxIcon name="cpu" size={12} className="overview-section-icon" />
          : group.kind === 'bucket' && group.bucket && group.bucket !== 'archived'
            ? <StatusLight tone={SECTION_BUCKET_TONE[group.bucket]} size="sm" decorative />
          : group.kind === 'date' ? <HelmxIcon name="clock" size={12} className="overview-section-icon" />
          : group.kind === 'profile' ? <HelmxIcon name="bot" size={12} className="overview-section-icon" />
          : group.kind === 'linked' ? <HelmxIcon name={groupingDirectory?.icon ?? 'layers'} size={12} className="overview-section-icon" />
          : group.kind === 'project' ? <HelmxIcon name="folder" size={12} className="overview-section-icon" />
          : group.kind === 'node' ? <HelmxIcon name={group.nodeId === 'local' ? 'laptop' : 'server'} size={12} className="overview-section-icon" />
          : undefined
        }
        title={label}
        titleClassName={group?.kind === 'node' && group.nodeId !== 'local' ? 'mono' : undefined}
        count={section.rows.length}
        titleExtra={batch.batchMode ? groupCheck : automation ? (
          <>
            {showSectionHeaders && markAllReadButton && !sections.some(s => s.group?.bucket === 'unread_done') && markAllReadButton}
            <Button variant="inline" size="xs" className="overview-automation-view-all" onClick={() => applyFilterParam({ source: 'automated' })}>
              {t('shell.overview.viewAllAutomated')}
            </Button>
          </>
        ) : group.bucket === 'unread_done' ? markAllReadButton : undefined}
      >
        {grid}
      </ScreenSection>
    )
  }

  return (
    <ConversationRowMenuHost roots={renderedRoots} isSplit={isSplit}>
    <Screen
      topbar
      layout="contained"
      className={`conversation-overview${isSplit ? ' is-split' : ''}`}
      dataView="conversation-overview"
      icon="layout-grid"
      title={title}
      subtitle={<span className="tabular-nums">{statsSubtitle}</span>}
      actions={!scope?.group?.archived && <NewTopicButton variant="toolbar" profileId={profileFilter || undefined} scope={scope} className={scope?.group ? 'overview-scoped-newtopic-btn' : 'overview-newtopic-btn'} candidates={newTopicCandidates} profiles={profiles} panel={isSplit ? 'split' : 'primary'} />}
      toolbar={
        <ScreenToolbar
          className="overview-toolbar"
          label={title}
          actions={
            <div className="overview-toolbar-entries" data-search-open={searchOpen ? 'true' : undefined}>
              {showFilterEntry && (
                <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      ref={filterTriggerRef}
                      size="sm"
                      variant="secondary"
                      icon="list-filter"
                      className="overview-filter-trigger"
                      data-active={activeFilters.length > 0 ? 'true' : undefined}
                      aria-label={activeFilters.length > 0 ? `${t('shell.overview.advancedFilters')} (${activeFilters.length})` : t('shell.overview.advancedFilters')}
                    >
                      <span className="pane-action-label">{t('shell.overview.advancedFilters')}{activeFilters.length > 0 ? ` (${activeFilters.length})` : ''}</span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverPortal>
                    <PopoverContent className="overview-filter-popover" align="end" sideOffset={4} aria-label={t('shell.overview.advancedFilters')}>
                      <PopoverHeader title={t('shell.overview.advancedFilters')} divider />
                      <div className="overview-filter-fields">
                        {!fixedScope && directories.map((directory) => (
                          <Select
                            key={directory.key} size="sm" searchable className="overview-filter-select" aria-label={directory.label}
                            value={scope?.directory === directory ? conversationScopeKey(directory, scope.group?.id) : ''}
                            options={[
                              { value: '', label: `${directory.label} · ${t('shell.scope.all')}` },
                              { value: conversationScopeKey(directory), label: t('shell.scope.unlinked') },
                              ...Array.from(directory.groups.values()).filter((g) => !g.archived || g === scope?.group).map((g) => ({ value: conversationScopeKey(directory, g.id), label: g.label })),
                            ]}
                            onChange={(e) => applyFilterParam({ scope: e.target.value || undefined })}
                          />
                        ))}
                        {showProjectFilter && selectFilter('project', projectFilter, projectSelectOptions)}
                        {showProfileFilter && selectFilter('profile', profileFilter, [
                          { value: '', label: t('shell.overview.profileFilter') },
                          ...profileOptions.map(({ id, label }) => ({ value: id, label })),
                        ])}
                        {showNodeFilter && selectFilter('node', nodeFilter, [
                          { value: '', label: t('shell.overview.nodeFilter') },
                          ...nodeOptions.map(id => ({ value: id, label: id === 'local' ? t('common.localMachine') : id })),
                        ])}
                        {showSourceFilter && selectFilter('source', sourceFilter, [
                          { value: 'human', label: t('shell.overview.sourceHuman') },
                          { value: 'automated', label: automatedCount > 0 ? t('shell.overview.sourceAutomatedWithCount', { count: automatedCount }) : t('shell.overview.sourceAutomated') },
                          { value: 'all', label: t('shell.overview.sourceFilter') },
                        ])}
                      </div>
                    </PopoverContent>
                  </PopoverPortal>
                </Popover>
              )}
              <DropdownMenu>
                <Tooltip content={t('shell.overview.viewMenu')} side="top">
                  <DropdownMenuTrigger asChild>
                    <IconButton ref={viewMenuRef} variant="ghost" size="sm" className="overview-view-menu-btn" active={batch.batchMode} icon={<HelmxIcon name="more" size={14} />} aria-label={t('shell.overview.viewMenu')} />
                  </DropdownMenuTrigger>
                </Tooltip>
                <DropdownMenuPortal>
                  <DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>
                    <DropdownMenuLabel>{t('shell.overview.groupByLabel')}</DropdownMenuLabel>
                    {conversationGroupOptions(groupDirectories, t).map((opt) => (
                      <DropdownMenuItem
                        key={opt.value}
                        icon={opt.icon}
                        checked={groupBy === opt.value}
                        aria-checked={groupBy === opt.value}
                        data-group-by-option={opt.value}
                        onSelect={() => applyFilterParam({ group: opt.value === 'status' ? undefined : opt.value })}
                      >
                        {opt.label}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem icon="check-square" checked={batch.batchMode} aria-checked={batch.batchMode} data-overview-action="batch" disabled={batch.busy} onSelect={() => batch.toggleBatchMode()}>
                      {batchModeToggleLabel(batch.batchMode, t)}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenuPortal>
              </DropdownMenu>
              <IconButton ref={searchToggleRef} variant="ghost" size="sm" className="overview-search-toggle" icon={<HelmxIcon name="search" size={13} />} aria-label={t('shell.overview.openSearch')} data-search-toggle="true" onClick={openSearch} />
              <SearchBox
                variant="toolbar"
                size="sm"
                className="overview-search-box"
                inputRef={searchInputRef}
                value={searchDraft}
                onChange={handleSearchChange}
                onCleared={() => { clearSearchTimer(); setSearchDraft(''); applyFilterParam({ q: undefined }) }}
                placeholder={t('shell.overview.searchPlaceholder')}
                ariaLabel={t('shell.overview.searchLabel')}
                clearLabel={t('common.clearSearch')}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
                  if (e.key === 'Escape' && !searchDraft) closeSearchFromKeyboard()
                  if (e.key !== 'Enter' || batch.batchMode || !anyFilterActive || visibleCards.length !== 1) return
                  if (isArchivedView && (searchPending || archivePage.loading || archivePage.error || archivePage.matching.length !== 1)) return
                  e.preventDefault()
                  clearSearchTimer()
                  openConversation(overviewRowId(visibleCards[0]!))
                }}
              />
            </div>
          }
        >
          <SegmentedControl<OverviewBucketFilter>
            size="sm"
            value={bucketFilter}
            aria-label={t('shell.overview.title')}
            onValueChange={(value) => applyFilterParam({ bucket: value === 'all' ? undefined : value })}
            items={[
              { value: 'all', label: t('common.all'), badge: <TabCount>{bucketCounts.all}</TabCount> },
              { value: 'needs_attention', label: t('status.needsAttention'), badge: <TabCount>{bucketCounts.needs_attention}</TabCount> },
              { value: 'unread_done', label: t('shell.overview.filterUnread'), badge: <TabCount>{bucketCounts.unread_done}</TabCount> },
              { value: 'running', label: t('shell.overview.filterRunning'), badge: <TabCount>{bucketCounts.running}</TabCount> },
              ...(archivePage.roots.length > 0 || isArchivedView ? [{ value: 'archived' as const, label: t('shell.overview.filterArchived'), badge: <TabCount>{bucketCounts.archived}</TabCount> }] : []),
            ]}
          />
          {activeFilters.length > 0 && (
            <div className="overview-active-filters" role="group" aria-label={t('shell.overview.activeFilters')}>
              {activeFilters.map((filter) => (
                <ToggleChip
                  key={filter.kind}
                  size="sm"
                  selected
                  icon={filter.icon}
                  className="overview-filter-chip"
                  title={filter.clearLabel}
                  aria-label={filter.clearLabel}
                  onClick={() => removeFilterFromChip(filter.param)}
                >
                  {filter.label}
                </ToggleChip>
              ))}
              <Button variant="inline" size="xs" className="overview-clear-filters-inline" onClick={clearAllFiltersFromChip}>{t('shell.overview.clearFilters')}</Button>
            </div>
          )}
        </ScreenToolbar>
      }
      banner={
        !isArchivedView && sourceFilter === 'human' && automatedNeedsAttentionCount > 0 ? (
          <div className="callout callout-warn overview-automated-banner" role="status">
            <HelmxIcon name="alert-triangle" size={13} />
            <span className="callout-text">{t('shell.overview.automatedNeedsAttention', { count: automatedNeedsAttentionCount })}</span>
            <Button size="xs" className="overview-automated-banner-btn" onClick={() => applyFilterParam({ source: 'automated', bucket: 'needs_attention' })}>
              {t('shell.overview.viewAutomatedAttention')}
            </Button>
          </div>
        ) : undefined
      }
    >
      {batch.batchMode && (
        <div className="overview-batch-bar-wrap">
          <ConversationBatchBar className="overview-batch-bar" batch={batch} restore={isArchivedView} busy={!!batch.patching} extraActions={
            <>
              {batch.pinTargets.length > 0 && (
                <Button size="sm" icon={batch.pin ? 'pin' : 'pin-off'} disabled={batch.busy} pending={batch.patching === 'pin'} onClick={() => void batch.patch('pin')}>
                  {t(batch.pin ? 'shell.overview.batchPin' : 'shell.overview.batchUnpin', { count: batch.pinTargets.length })}
                </Button>
              )}
              {batch.unread.length > 0 && (
                <Button size="sm" icon="check" className="overview-batch-mark-read-btn" disabled={batch.busy} pending={batch.patching === 'read'} onClick={() => void batch.patch('read')}>
                  {t('shell.overview.markSelectedRead', { count: batch.unread.length })}
                </Button>
              )}
            </>
          } />
        </div>
      )}

      {!dataReady ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          <div className="overview-empty overview-loading"><LoadingState label={t('shell.overview.loading')} iconSize={13} /></div>
        </TriageCardGrid>
      ) : isArchivedView && archivePage.hasMore && !visibleCards.length ? null : visibleCards.length === 0 ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          {!isArchivedView && !anyFilterActive && sourcePoolTotal === 0 ? (
            <EmptyState compact className="overview-empty" title={t(fixedScope ? 'shell.overview.emptyScope' : 'shell.overview.emptySystem')} />
          ) : (
            <div className="overview-empty">
              <span>{t(isArchivedView && archivePage.roots.length === 0 ? 'shell.overview.emptyArchived' : 'shell.overview.emptyFiltered')}</span>
              <Button variant="secondary" size="sm" icon="rotate-ccw" className="overview-clear-filters" onClick={clearAllFilters}>{t('shell.overview.clearFilters')}</Button>
            </div>
          )}
        </TriageCardGrid>
      ) : (
        <>
          {!showSectionHeaders && bucketFilter === 'unread_done' && markAllReadButton && <div className="overview-unread-bar">{markAllReadButton}</div>}
          <VirtualGrid<OverviewCard, OverviewSection>
            className="overview-sections"
            sections={sections}
            getItemKey={overviewRowId}
            isDisabled={batch.batchMode ? batchDisabled : undefined}
            anchorKey={JSON.stringify([overviewParams, searchDraft])}
            minColumnWidth={360}
            columnGap={12}
            cardSelector={TRIAGE_CARD_SELECTOR}
            triggerSelector={TRIAGE_CARD_TRIGGER_SELECTOR}
            actionSelector={TRIAGE_CARD_ACTION_SELECTOR}
            estimateSize={estimateOverviewRow}
            renderRow={renderRow}
          />
        </>
      )}
      {isArchivedView && archivePage.hasMore && dataReady && (
        <div className="overview-empty">
          {archivePage.error && <span role="alert">{archivePage.error}</span>}
          <Button size="sm" pending={archivePage.loading} onClick={archivePage.load}>
            {archivePage.error ? t('common.retry') : t('shell.overview.loadMoreArchived', { count: visibleCards.length, total: bucketCounts.archived })}
          </Button>
        </div>
      )}
    </Screen>
    </ConversationRowMenuHost>
  )
}
