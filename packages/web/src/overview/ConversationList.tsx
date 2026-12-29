import { useOverviewResultTail } from './use-overview-result-tail.js'
import type { TrackedWork } from './tracked-work.js'
import { resultPreview } from '../assistant/result-preview.js'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { ConversationCard, ConversationReadActions, ConversationSection, MarkAllReadButton } from './ConversationCard.js'
import { memo, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { OVERVIEW_CARD_META_SLOT, type AskSpec, type ConversationDetail, type ConversationSummary, type ConversationTracking } from '@helmx/protocol/browser'
import { PluginSlot, useSharedNowMs } from '@helmx/plugin-client'
import {
  Button, HelmxIcon, IconButton, List, TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard, TriageCardGrid, TriageProjectPill,
  VirtualGrid, VirtualRows, type VirtualRowsHandle, useIsomorphicLayoutEffect, type VirtualGridRow, type VirtualGridProps, useContextMenuTrigger,
} from '@helmx/ui'
import { AskReminder } from '../conversation/ask-dock/AskReminder.js'
import { ConversationAncestorPath } from './ConversationAncestorPath.js'
import { OverviewRunningActivity, OverviewRunningDescendants } from './OverviewRunningCard.js'
import type { useOverviewBatch } from './use-overview-batch.js'
import type { OverviewGridSlot, usePagedOverview } from './use-paged-overview.js'
import { overviewCardHeight, type OverviewPosition } from './overview-window.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatDurationMs, formatFullTimestamp, formatStopwatchMs } from '../lib/format.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { ElapsedTimer } from '../shell/ElapsedTimer.js'
import { isConversationBulkSelectable } from '../shell/sidebar-model.js'
import { isVisibleRun } from '../shell/conversation-status-model.js'
import { ConversationBatchCheckbox, ConversationUpdatedTime, ConversationViewActionsMenu } from '../ui/ConversationItemPrimitives.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import {
  OVERVIEW_DESCENDANT_LIMIT, acknowledgeConversationErrors, batchToggleLabel, conversationItemTitle,
  buildConversationDescendantModel, buildConversationTreeItemModel, clearErrorBatchNotice, isOverviewLongRunning, isOverviewLongWaiting, isRunningOverviewDescendant, markConversationsRead,
  markReadBatchNotice, overviewDescendantRows, overviewRowId,
  resolveErrorJumpTarget,
  resolveOverviewCardTiming, resolveUnreadFinalResultTarget, unreadResultTarget, unreadResultTargets,
  type ConversationListSection, type ConversationOpenRequest, type OverviewCard, type OverviewDescendant,
} from './overview-model.js'

import { useConversationScopeCheck } from './use-conversation-grouping.js'
import { useConversationTrackingDocs } from './use-conversation-tracking.js'
import { useTrackingHistory, type ResolvedConversationTracking } from './use-tracking-history.js'
import { conversationScopeKey, projectOf, type ConversationDirectory } from './conversation-groups.js'
import type { PendingRequests } from './tree-attention.js'

const EMPTY_PENDING_ASKS: ReadonlyArray<AskSpec> = []
const cardTrigger = (origin: HTMLElement) => origin.matches(TRIAGE_CARD_TRIGGER_SELECTOR)
  ? origin : origin.querySelector<HTMLElement>(TRIAGE_CARD_TRIGGER_SELECTOR) ?? undefined
type GridSection = Omit<ConversationListSection, 'items'> & { items: readonly OverviewGridSlot[]; cards: readonly OverviewCard[] }
const slotKey = (slot: OverviewGridSlot) => slot.key
const slotLoaded = (slot: OverviewGridSlot) => !!slot.card
const slotPosition = ({ groupKey, index, id }: OverviewGridSlot): OverviewPosition => ({ groupKey, index, id })
const batchDisabled = ({ card, disabled }: OverviewGridSlot) => card
  ? !!card.childMatch || !isConversationBulkSelectable(card.root) : !!disabled
const estimateOverviewRow = ({ first, section, items }: VirtualGridRow<OverviewGridSlot, GridSection>) => {
  const heading = first && section.key !== 'flat' ? 42 : 0
  return heading + items.reduce((height, slot) => Math.max(height, slot.estimate), 0)
}

type ListRequest = { ask: AskSpec; context?: string; isCurrent?: () => boolean }
interface EmbeddedList {
  resolvedTracking?: ResolvedConversationTracking
  viewerId?: number
  receipt: (id: number) => number | undefined
  preview: (id: number) => void
  previewLabel: string
  leave: () => void
  focusedRequest?: string
  expandedCardIds: ReadonlySet<number>
  toggleCardExpanded: (id: number) => void
  supplement: (card: OverviewCard) => {
    actions: ReactNode; content: ReactNode; requests: ListRequest[]; restricted: boolean; work?: TrackedWork; workLabel?: string; previewResult: boolean
  }
}

export function ConversationRequests({ asks, split, focus, leave, onPreview }: {
  asks: readonly ListRequest[]; split?: boolean; focus?: string; leave?: () => void
  onPreview?: (ask: AskSpec, origin: HTMLElement) => void
}) {
  const { t } = useWebLocale()
  const [all, setAll] = useState(false)
  // A panel can keep several requests in reach. On the overview grid, expand the rest on demand.
  const ordered = asks.toSorted((a, b) => a.ask.createdAt - b.ask.createdAt)
  const visible = all || leave ? ordered : ordered.slice(0, 1)
  const list = useRef<HTMLDivElement>(null)
  const rows = useRef<VirtualRowsHandle>(null)
  const focused = useRef<HTMLElement | null>(null)
  const [active, setActive] = useState<string>()
  const [destination, setDestination] = useState<number>()
  useIsomorphicLayoutEffect(() => {
    if (destination !== undefined) {
      list.current?.querySelector<HTMLElement>(`[data-virtual-index="${destination}"] .helmx-list-row-trigger`)?.focus()
      setDestination(undefined)
      return
    }
    const previous = focused.current
    if (!previous || previous.isConnected || previous.ownerDocument.activeElement !== previous.ownerDocument.body) return
    focused.current = null
    const row = Array.from(list.current!.querySelectorAll<HTMLElement>('[data-request-key]')).find(el => el.dataset.requestKey === previous.dataset.requestKey)
    row?.querySelector('button')?.focus({ preventScroll: true })
  })
  return <List ref={list} density="compact" className="ask-reminders" onFocusCapture={event => {
    focused.current = event.target.closest('[data-request-key]')
    setActive(focused.current?.dataset.requestKey)
  }} onBlurCapture={event => {
    if (event.relatedTarget) focused.current = null
  }} onKeyDownCapture={event => {
    if (!rows.current || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-virtual-index]')
    if (!row || !list.current?.contains(row)) return
    const index = Number(row.dataset.virtualIndex)
    const next = event.key === 'End' ? visible.length - 1 : event.key === 'Home' ? 0
      : event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : undefined
    if (next === undefined || next < 0 || next >= visible.length) return
    event.preventDefault()
    event.stopPropagation()
    rows.current.scrollToIndex(next)
    setDestination(next)
  }}>
    <VirtualRows apiRef={rows} count={visible.length} estimateSize={() => 54} getKey={i => visible[i]!.ask.id}
      pinnedIndices={[destination ?? -1, visible.findIndex(row => `ask:${row.ask.id}` === (active ?? focus))]}
      renderRow={i => <AskReminder {...visible[i]!} split={split} onLeave={leave} onPreview={onPreview} />} />
    {!leave && asks.length > 1 && <Button variant="inline" size="xs" onClick={() => setAll(!all)} aria-expanded={all}>
      {all ? t('shell.overview.collapsePendingAsks') : t('shell.overview.morePendingAsks', { count: asks.length - 1 })}
    </Button>}
  </List>
}

interface CardContext {
  isSplit: boolean
  batchMode: boolean
  viewedConversationIds: ReadonlySet<number>
  getDetail?: (id: number) => ConversationDetail | undefined
  onOpenTarget: (req: ConversationOpenRequest, origin?: HTMLElement) => void
  onOpenSplit: (id: number) => void
  onSelectProject?: (projectKey: string) => void
  checkScope: NonNullable<ReturnType<typeof useConversationScopeCheck>>
  expectedScope?: string
  notifyScopeError: (error: string) => void
  onClearErrors: (members: ReadonlyArray<ConversationSummary>, rootId: number, path?: OverviewDescendant['ancestorPath']) => Promise<void>
  mark: (id: number | string, targets: readonly ConversationSummary[]) => Promise<void>
  pending?: number | string
  embedded?: EmbeddedList
  onToggleSelect?: (id: number, shiftKey?: boolean) => void
}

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

function OverviewErrorActions({ errors, conversationId, rootId = conversationId, path, ctx }: {
  errors: readonly ConversationSummary[]; conversationId: number; rootId?: number; path?: OverviewDescendant['ancestorPath']; ctx: CardContext
}) {
  const { t } = useWebLocale()
  const [pending, setPending] = useState(false)
  const dismiss = async () => {
    if (pending) return
    setPending(true)
    try { await ctx.onClearErrors(errors, rootId, path) } finally { setPending(false) }
  }
  return <div className="overview-card-inline-actions overview-card-error-actions" onClick={event => event.stopPropagation()}>
    {errors.map(error => (
      <Button key={error.id} variant="secondary" size="xs" icon="arrow-up-right" className="overview-error-jump-btn" title={error.lastError?.trim() || undefined}
        onClick={event => ctx.onOpenTarget(resolveErrorJumpTarget(error, ctx.getDetail?.(error.id)), event.currentTarget)}>
        {error.id === conversationId ? t('shell.overview.jumpToError') : t('shell.overview.jumpToErrorMember', { id: error.id })}
      </Button>
    ))}
    <Button variant="ghost" size="xs" pending={pending} className="overview-error-clear-btn" onClick={dismiss}>{t('shell.overview.dismissError')}</Button>
  </div>
}

type OverviewProject = { key: string; label: string }

function OverviewProjectTag({ project, ctx }: { project: OverviewProject; ctx: CardContext }) {
  const { t } = useWebLocale()
  const label = t('shell.sidebar.filterProjectRow', { name: project.label })
  return <TriageProjectPill className="overview-card-project" icon="folder" mono={false} tabIndex={-1}
    label={project.label} title={ctx.batchMode ? project.label : label} aria-label={label}
    onClick={!ctx.batchMode && ctx.onSelectProject ? () => ctx.onSelectProject?.(project.key) : undefined} />
}

function OverviewChildMatch({ hit, rootId, asks, tabIndex, ctx, project }: {
  hit: OverviewDescendant; rootId: number; asks: readonly AskSpec[]; tabIndex: number; ctx: CardContext; project?: OverviewProject
}) {
  const { t } = useWebLocale()
  const { batchMode } = ctx
  const pathId = useId()
  const menu = useContextMenuTrigger({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR, disabled: batchMode })
  const { conv, titleText, status } = buildConversationDescendantModel(hit, ctx.viewedConversationIds, t)
  const failed = conv.status === 'error'
  const attention = failed || asks.length > 0
  const checkScope = (ids: readonly number[]) => ctx.checkScope(ids, rootId, hit.ancestorPath)
  const openSplit = () => {
    const error = checkScope([conv.id])
    if (error) ctx.notifyScopeError(error)
    else ctx.onOpenSplit(conv.id)
  }
  return (
    <TriageCard
      className="overview-card"
      tone={attention ? 'attention' : 'default'}
      attentionClassName="overview-card-attention"
      attention={failed ? conv.lastError?.trim() : undefined}
      disabled={batchMode}
      onActivate={event => ctx.onOpenTarget({ conversationId: conv.id }, cardTrigger(event.currentTarget))}
      onSplitOpen={batchMode ? undefined : openSplit}
      headClassName="overview-card-head"
      triggerClassName="overview-card-open"
      triggerProps={{ tabIndex, 'aria-describedby': pathId, 'aria-haspopup': batchMode ? undefined : 'dialog', title: batchMode ? t('shell.overview.batchChild') : t('shell.overview.previewConversation') }}
      leading={<span className="overview-card-id mono tabular-nums">#{conv.id}</span>}
      title={titleText}
      titleTrailing={project && <OverviewProjectTag project={project} ctx={ctx} />}
      titleClassName="overview-card-title"
      headMetaClassName="overview-card-head-meta"
      statusSlotClassName="overview-card-status-slot"
      status={status.hasLight ? <ConversationStatusLight conv={conv} background={status.background} showDone={status.showDone} /> : undefined}
      actionsClassName="overview-card-actions"
      actions={batchMode ? undefined : <ConversationViewActionsMenu conversation={conv} targetConversationId={conv.id} onOpenSplit={ctx.onOpenSplit} checkScope={checkScope} expectedScope={ctx.expectedScope} triggerTabIndex={-1} contextMenu={menu.menuProps} />}
      subtitleClassName="overview-card-sub"
      subtitle={<ConversationAncestorPath id={pathId} conversation={conv} serverPath={hit.ancestorPath} />}
      {...menu.triggerProps}
    >
      {!batchMode && failed && <OverviewErrorActions errors={[conv]} conversationId={conv.id} rootId={rootId} path={hit.ancestorPath} ctx={ctx} />}
      {!batchMode && asks.length > 0 && <ConversationRequests asks={asks.map(ask => ({ ask }))}
        onPreview={(ask, origin) => ctx.onOpenTarget({ conversationId: ask.conversationId, askId: ask.id }, origin)} />}
    </TriageCard>
  )
}

interface CardProps {
  card: OverviewCard
  trackingGroup?: ConversationTracking
  tabIndex: number
  workLabel?: string
  cardPendingAsks?: ReadonlyArray<AskSpec>
  project?: OverviewProject
  selected?: boolean
  expanded?: boolean
  ctx: CardContext
  resolvedTrackingDocs?: ReadonlySet<string>
  extra?: ReturnType<EmbeddedList['supplement']>
}

const OverviewCardView = memo(function OverviewCardView({
  card, trackingGroup, resolvedTrackingDocs, tabIndex, workLabel, cardPendingAsks = EMPTY_PENDING_ASKS, project, selected = false, expanded = false, ctx, extra,
}: CardProps): ReactNode {
  const { t } = useWebLocale()
  const attentionId = useId()
  const { batchMode, viewedConversationIds, getDetail } = ctx

  const needsAttention = card.bucket === 'needs_attention'
  const running = card.bucket === 'running'
  const result = unreadResultTarget(card)
  const tail = useOverviewResultTail(!ctx.embedded || extra?.previewResult ? result : undefined)
  const summary = useMemo(() => {
    if (!result || !tail) return
    const text = resultPreview({ source: result, work: extra?.work }, tail)?.text
    return text && stripInlineMarkdown(text.slice(0, 640))
  }, [result, extra?.work, tail])
  const resultTarget = (conv: ConversationSummary) => extra?.work?.resultEntryId
    ? { conversationId: conv.id, highlightEntryId: extra.work.resultEntryId, hasAssistantResult: true }
    : resolveUnreadFinalResultTarget(conv, extra?.restricted ? undefined : tail.length ? { entries: tail } : getDetail?.(conv.id))
  const { titleText, errorText, remoteNodeId, waitingSince, runningSince, selectable, status } = buildConversationTreeItemModel(card, viewedConversationIds, t)
  const requests = extra?.requests ?? cardPendingAsks.map(ask => ({ ask }))
  const firstRequest = !ctx.embedded && cardPendingAsks.reduce<AskSpec | undefined>((first, ask) =>
    first === undefined || ask.createdAt < first.createdAt ? ask : first, undefined)
  const reason = needsAttention && (errorText || (!card.hasWaiting && workLabel) ||
    (card.hasWaiting && !requests.length && (!ctx.embedded || !status.hasLight) && t('shell.overview.waitingForYou')))
  const backgroundRun = running && !isVisibleRun(card.root)
  const aggregate = ctx.embedded ? status.aggregate : {
    errorCount: Number(!!(card.hasError || card.trackedFailure)),
    waitingCount: Number(card.hasWaiting),
    needsAttention: card.trackedAttention,
  }
  const hasStatusLight = status.hasLight || !ctx.embedded && (backgroundRun || !!aggregate?.waitingCount || !!aggregate?.errorCount)
  const staticTiming = !running && !extra?.restricted && waitingSince === undefined ? resolveOverviewCardTiming(card) : undefined

  const leadingParts: ReactNode[] = []
  if (card.profileLabel) leadingParts.push(<span key="profile" className="overview-card-sub-profile">{card.profileLabel}</span>)
  if (!extra?.restricted && remoteNodeId !== null) {
    leadingParts.push(<span key="node" className="overview-card-sub-node mono" title={t('shell.node.title', { id: remoteNodeId })}>@{remoteNodeId}</span>)
  }
  if (staticTiming?.settledRunMs !== undefined) {
    const cAt = formatFullTimestamp(card.root.createdAt)
    const uAt = formatFullTimestamp(card.root.updatedAt)
    const tip = [cAt && t('shell.overview.createdAt', { time: cAt }), uAt && t('shell.overview.updatedAt', { time: uAt })].filter(Boolean).join('\n')
    leadingParts.push(<span key="timing" className="overview-card-sub-time mono tabular-nums" title={tip || undefined}>{t('shell.overview.totalRun', { duration: formatDurationMs(staticTiming.settledRunMs) })}</span>)
  }
  const text = summary || card.summaryText
  const overviewResult = !ctx.embedded && summary
  const trailingSummary = needsAttention || running || overviewResult ? null : workLabel && !summary ? workLabel
    : text ? <span className="overview-card-sub-summary" title={text}>{text}</span> : null
  const liveTimerNode = waitingSince !== undefined || runningSince !== undefined ? (
    <OverviewLiveDurationReadout waitingSince={waitingSince} runningSince={runningSince} priorRunDurationMs={card.root.runDurationMs} leadingSeparator={leadingParts.length > 0} trailingSeparator={trailingSummary !== null} />
  ) : null

  const toggleCardSelect = (shiftKey: boolean) => { if (selectable) ctx.onToggleSelect?.(card.root.id, shiftKey) }
  const openPrimary = (origin?: HTMLElement) => {
    if (ctx.embedded) return ctx.embedded.preview(card.root.id)
    if (firstRequest) return ctx.onOpenTarget({ conversationId: firstRequest.conversationId, askId: firstRequest.id }, origin)
    if (card.directOpen) return ctx.onOpenTarget({ conversationId: card.targetConversationId }, origin)
    if (result) return ctx.onOpenTarget(resultTarget(result), origin)
    if (card.hasError && !card.hasWaiting && card.errorMembers.length > 0) {
      const err = card.errorMembers[0]!
      return ctx.onOpenTarget(resolveErrorJumpTarget(err, getDetail?.(err.id)), origin)
    }
    ctx.onOpenTarget({ conversationId: card.targetConversationId }, origin)
  }
  const buttonLabel = batchMode ? batchToggleLabel(titleText, t) : `${ctx.embedded?.previewLabel ?? t('shell.overview.previewConversation')} · ${titleText}`
  const branches = ctx.embedded ? overviewDescendantRows(card) : undefined
  const runningDescendants = running ? branches?.all : undefined
  const activeCount = runningDescendants?.filter(isRunningOverviewDescendant).length ?? 0
  const descendants = branches?.direct ?? []
  const collapseByDefault = card.bucket === 'quiet' || card.bucket === 'archived'
  const shownDescendants = running ? [] : expanded ? descendants : collapseByDefault ? [] : descendants.slice(0, OVERVIEW_DESCENDANT_LIMIT)
  const hiddenCount = Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT)
  const showDescToggle = collapseByDefault ? descendants.length > 0 : hiddenCount > 0
  const descToggleLabel = expanded
    ? t('shell.overview.collapseDescendants')
    : collapseByDefault
      ? descendants.length === 1 ? t('shell.overview.quietDescendantOne') : t('shell.overview.quietDescendants', { count: descendants.length })
      : t('shell.overview.moreDescendants', { count: hiddenCount })
  const runningDescCount = runningDescendants?.length ?? 0
  const runningDescLabel = activeCount === 1 && runningDescCount === 1 ? t('shell.overview.activeDescendantOne')
    : activeCount > 0 ? t('shell.overview.runningDescendants', { count: runningDescCount, active: activeCount })
      : runningDescCount > 0 ? t(runningDescCount === 1 ? 'shell.overview.quietDescendantOne' : 'shell.overview.quietDescendants', { count: runningDescCount }) : undefined
  const descToggle = !running && showDescToggle && (
    <button type="button" className={`overview-chip-more tabular-nums${collapseByDefault && !expanded ? ' overview-chip-quiet-summary' : ''}`}
      aria-expanded={expanded} title={descToggleLabel} onClick={e => { e.stopPropagation(); ctx.embedded?.toggleCardExpanded(card.root.id) }}>
      {descToggleLabel}
    </button>
  )
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR, disabled: batchMode || extra?.restricted })
  const isHeadActionsOnly = !card.root.pinned && !hasStatusLight && !batchMode
  const metadata = <>
    {leadingParts.flatMap((part, idx) => (idx === 0 ? [part] : [<span key={`sep-${idx}`} className="overview-card-sub-sep" aria-hidden="true">·</span>, part]))}
    {liveTimerNode}
  </>
  const hasSubtitle = leadingParts.length > 0 || liveTimerNode !== null || trailingSummary !== null
  const runningSubtitle = running && <>
    {card.activeSource ? <OverviewRunningActivity rootId={card.root.id} conversation={card.activeSource} showProgress={!extra?.restricted} overview={!ctx.embedded} />
      : <span className="overview-running-activity truncate">{ctx.embedded && text ? text : t('status.running')}</span>}
    {(hasSubtitle || runningDescLabel) && <div className="overview-running-footer">
      {hasSubtitle && <div className="overview-running-metadata">{metadata}
        {!ctx.embedded && backgroundRun && card.activeSource && isVisibleRun(card.activeSource) && <>
          <span className="overview-card-sub-sep" aria-hidden="true">·</span>
          <span className="truncate">{t('shell.overview.runningInBackground')}</span>
        </>}
      </div>}
      {runningDescLabel && <Button variant="inline" size="xs" icon={expanded ? 'chevron-up' : 'chevron-down'}
        className="overview-running-descendants tabular-nums" aria-expanded={expanded} title={runningDescLabel}
        onClick={event => { event.stopPropagation(); ctx.embedded?.toggleCardExpanded(card.root.id) }}>{runningDescLabel}</Button>}
    </div>}
  </>

  return (
    <ConversationCard conversationId={card.root.id} data-conversation-id={card.root.id} bucket={card.bucket}
      selected={selected}
      data-batch={batchMode || undefined}
      onActivate={event => batchMode ? toggleCardSelect(event.shiftKey) : openPrimary(cardTrigger(event.currentTarget))}
      onSplitOpen={batchMode ? undefined : () => ctx.onOpenSplit(card.targetConversationId)}
      batchCheckbox={batchMode ? <ConversationBatchCheckbox className="overview-card-batch-check" conversationId={card.root.id} titleText={titleText} selectable={selectable} selected={selected} onToggleSelect={ctx.onToggleSelect!} /> : undefined}
      triggerProps={{ tabIndex, title: buttonLabel, 'aria-haspopup': batchMode ? undefined : 'dialog', 'aria-label': batchMode ? buttonLabel : undefined, 'aria-pressed': batchMode ? selected : undefined, disabled: batchMode && !selectable }}
      title={titleText}
      titleTrailing={project && <OverviewProjectTag project={project} ctx={ctx} />}
      headMetaClassName={isHeadActionsOnly ? 'overview-card-head-meta overview-card-head-meta-actions-only' : 'overview-card-head-meta'}
      headLeading={card.root.pinned ? <span className="overview-card-pin" title={t('shell.overview.pinnedTitle')} aria-label={t('shell.overview.pinnedTitle')}><HelmxIcon name="pin" size={11} /></span> : undefined}
      status={hasStatusLight
        ? <ConversationStatusLight conv={status.conv} background={!ctx.embedded && backgroundRun ? { active: true, summary: '' } : status.background} aggregate={aggregate} showDone={status.showDone} /> : undefined}
      actions={batchMode ? undefined : <>{extra?.actions}{!extra?.restricted && <ConversationViewActionsMenu conversation={card.root} targetConversationId={card.targetConversationId} onOpenSplit={ctx.onOpenSplit} checkScope={ids => ctx.checkScope(ids, card.root.id)} expectedScope={ctx.expectedScope} triggerTabIndex={-1} contextMenu={contextMenu.menuProps} descendantCount={card.serverDescendantCount} />}</>}
      attentionId={reason ? attentionId : undefined}
      attentionProps={reason ? { title: reason } : undefined}
      attention={reason || undefined}
      subtitle={running ? runningSubtitle : hasSubtitle ? <>
        {overviewResult && <span className="overview-card-result truncate" title={summary}>{summary}</span>}
        <div className="overview-card-metadata">
          {metadata}
          {liveTimerNode === null && leadingParts.length > 0 && trailingSummary !== null && <span className="overview-card-sub-sep" aria-hidden="true">·</span>}
          {trailingSummary}
          {!needsAttention && <ConversationUpdatedTime updatedAt={card.root.updatedAt} />}
        </div>
      </> : undefined}
      context={<>
        {!extra?.restricted && <PluginSlot ownerPluginId="builtin:overview" name={OVERVIEW_CARD_META_SLOT} conversationId={card.root.id} scopeTarget={card.root}
          slotProps={{ rootConversation: card.root, memberIds: card.tree.members.map(member => member.id), trackingGroup, resolvedTrackingDocs }} className="overview-card-meta-slot" />}
        {collapseByDefault && descToggle}
      </>}
      {...contextMenu.triggerProps}
    >
      {needsAttention && card.errorMembers.length > 0 && !batchMode && <OverviewErrorActions errors={card.errorMembers} conversationId={card.root.id} ctx={ctx} />}
      {result && !batchMode && <ConversationReadActions pending={ctx.pending === result.id} disabled={ctx.pending !== undefined} onMark={() => ctx.mark(result.id, [result])}
        hasResult={resultTarget(result).hasAssistantResult}
        onJump={event => ctx.onOpenTarget(resultTarget(result), event.currentTarget)} />}
      {card.bucket !== 'archived' && !batchMode && requests.length > 0 && (
        <ConversationRequests asks={requests} split={ctx.embedded ? undefined : ctx.isSplit} leave={ctx.embedded?.leave} focus={ctx.embedded?.focusedRequest}
          onPreview={ctx.embedded ? undefined : (ask, origin) => ctx.onOpenTarget({ conversationId: ask.conversationId, askId: ask.id }, origin)} />
      )}
      {extra?.content}
      {expanded && runningDescendants && runningDescLabel && <OverviewRunningDescendants descendants={runningDescendants}
        viewed={viewedConversationIds} label={runningDescLabel}
        onSelect={(event, id) => batchMode ? toggleCardSelect(event.shiftKey) : ctx.onOpenTarget({ conversationId: id }, event.currentTarget)} />}
      {shownDescendants.length > 0 && (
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
                onClick={(e) => { e.stopPropagation(); if (batchMode) toggleCardSelect(e.shiftKey); else ctx.onOpenTarget({ conversationId: descendant.conv.id }, e.currentTarget) }}
              >
                <span className="overview-chip-label">{dm.titleText}</span>
                {subCount > 0 && <span className="overview-chip-elapsed tabular-nums" title={t('shell.sidebar.overviewDirectSubBadge', { count: subCount })}>{subCount}</span>}
                {dm.anchor && <ElapsedTimer since={dm.anchor.since} className={`overview-chip-elapsed mono tabular-nums${dm.anchor.kind === 'waiting' ? ' overview-chip-elapsed-warn' : ''}`} />}
                <ConversationStatusLight conv={dm.status.conv} background={dm.status.background} aggregate={dm.status.aggregate} showDone={dm.status.showDone} />
              </button>
            )
          })}
          {!collapseByDefault && descToggle}
        </div>
      )}
    </ConversationCard>
  )
})

interface PageControls {
  batch: ReturnType<typeof useOverviewBatch>
  groupingDirectory?: ConversationDirectory
  projectDirectories: readonly ConversationDirectory[]
  onSelectProject: (key: string) => void
  showAutomated: () => void
  searching: boolean
  workLabels?: ReadonlyMap<number, string>
  pendingAsksByConv: PendingRequests
  onWindowChange: ReturnType<typeof usePagedOverview>['onWindowChange']
  restored: ReturnType<typeof usePagedOverview>['restored']
  restoring: boolean
}

export function ConversationList({ sections, toggleGroup, anchorKey, viewed, isSplit = false, onTarget, onSplit, scopeKey, page, embedded }: {
  sections: (ConversationListSection & { slots?: readonly OverviewGridSlot[] })[]; toggleGroup: (key: string) => void; anchorKey: string
  viewed: ReadonlySet<number>; isSplit?: boolean; onTarget: (request: ConversationOpenRequest, origin?: HTMLElement) => void
  onSplit: (id: number) => void; scopeKey?: string
} & ({ page: PageControls; embedded?: never } | { page?: never; embedded: EmbeddedList })) {
  const { t } = useWebLocale()
  const sectionIdPrefix = useId()
  const store = useHelmxExternalStore()
  const { pushNotice } = useStoreActions()
  const checkScope = useConversationScopeCheck(scopeKey)
  // Embedded work can expose a receipt outside the viewer's group. Only that receipt is exempt.
  const scopeForRead = useCallback((id: number) => embedded?.receipt(id) === undefined ? scopeKey : undefined, [embedded, scopeKey])
  const checkTargets = useCallback<NonNullable<ReturnType<typeof useConversationScopeCheck>>>((ids, knownRootId, path) => {
    const viewer = embedded?.viewerId
    const scoped = viewer ? [viewer] : []
    for (const id of ids) {
      const receipt = embedded?.receipt(id)
      if (receipt === undefined) scoped.push(id)
      else if (store?.getConversationSummary(id)?.completionSeq !== receipt) return t('shell.overview.scopeChanged')
    }
    return checkScope?.(scoped, knownRootId, path)
  }, [checkScope, embedded, store, t])
  const [pending, setPending] = useState<number | string>()
  const [error, setError] = useState('')
  const mark = useCallback(async (id: string | number, targets: readonly ConversationSummary[]) => {
    if (pending !== undefined) return
    setPending(id)
    setError('')
    try {
      const outcome = await markConversationsRead(targets, checkTargets, scopeForRead)
      if (embedded) setError(outcome.rejected ? outcome.firstError || t('shell.overview.markReadFailedTitle') : '')
      else if (outcome.rejected || typeof id === 'string' && outcome.attempted) pushNotice(markReadBatchNotice(outcome, t))
    } finally { setPending(undefined) }
  }, [checkTargets, scopeForRead, pending, t, pushNotice, embedded])
  const clear = useCallback<CardContext['onClearErrors']>(async (members, rootId, path) => {
    const outcome = await acknowledgeConversationErrors(members, ids => checkTargets(ids, rootId, path), scopeKey)
    if (outcome.rejected) pushNotice(clearErrorBatchNotice(outcome, t))
  }, [pushNotice, t, checkTargets, scopeKey])
  const batch = page?.batch
  const notifyScopeError = useCallback((title: string) => pushNotice({ type: 'notification', level: 'error', title }), [pushNotice])
  const cardCtx = useMemo<CardContext>(() => ({
    batchMode: !!batch?.batchMode, viewedConversationIds: viewed, getDetail: store?.getConversationDetail,
    isSplit, onOpenTarget: onTarget, onOpenSplit: onSplit,
    onSelectProject: page?.onSelectProject, onClearErrors: clear, checkScope: checkTargets, expectedScope: scopeKey, notifyScopeError, mark, pending, embedded,
    onToggleSelect: batch?.toggleSelect,
  }), [isSplit, batch?.batchMode, batch?.toggleSelect, viewed, store, onTarget, onSplit, page?.onSelectProject, clear, checkTargets, scopeKey, notifyScopeError, mark, pending, embedded])
  const { docs } = useConversationTrackingDocs()
  const { resolved, error: trackingError, retry: retryTracking } = useTrackingHistory(docs, page ? sections.flatMap(section => section.collapsed ? [] :
    section.items.filter(card => !card.childMatch && card.root.parentConversationId === undefined).map(card => card.root.id)) : [])
  const resolvedTracking = embedded?.resolvedTracking ?? resolved
  const pendingAsksByConv = page?.pendingAsksByConv
  const renderCards = (list: readonly OverviewGridSlot[], trackingGroup?: ConversationTracking, tabStop?: OverviewGridSlot) => list.map((slot) => {
    const { card, pending } = slot
    if (pending) return <TriageCard key={pending.id} aria-busy="true" title={conversationItemTitle(pending, t)}
      leading={<span className="mono tabular-nums">#{pending.id}</span>} subtitle={t('shell.connection.syncing')}
      triggerProps={{ tabIndex: slot === tabStop ? 0 : -1 }} onActivate={event => onTarget({ conversationId: pending.id }, cardTrigger(event.currentTarget))} />
    if (!card) return <div key={slot.key} data-virtual-cell-placeholder="" aria-hidden="true" />
    const id = overviewRowId(card)
    // Search renders matching descendants separately. Keep their requests off the parent card.
    const asks = !pendingAsksByConv?.size ? EMPTY_PENDING_ASKS
      : (page?.searching ? pendingAsksByConv.get(id) ?? []
        : [...new Set([card.waitingConversationId ?? card.targetConversationId, ...card.tree.members.map(member => member.id)])]
          .flatMap(memberId => pendingAsksByConv.get(memberId) ?? [])).filter(ask => ask.status === 'pending')
    const extra = embedded?.supplement(card)
    const owner = page?.projectDirectories.length ? projectOf(page.projectDirectories, card.root.id) : undefined
    const project = owner?.group && !extra?.restricted
      ? { key: conversationScopeKey(owner.directory, owner.group.id), label: owner.group.label } : undefined
    if (card.childMatch) return <OverviewChildMatch key={id} hit={card.childMatch} rootId={card.root.id} asks={asks} tabIndex={slot === tabStop ? 0 : -1} ctx={cardCtx} project={project} />
    return (
      <OverviewCardView extra={extra}
        key={card.root.id}
        card={card}
        trackingGroup={trackingGroup}
        resolvedTrackingDocs={resolvedTracking.get(card.root.id)}
        tabIndex={slot === tabStop ? 0 : -1}
        workLabel={extra?.workLabel ?? page?.workLabels?.get(card.root.id)}
        cardPendingAsks={asks}
        project={project}
        selected={batch?.selectedIds.has(card.root.id)}
        expanded={embedded?.expandedCardIds.has(card.root.id)}
        ctx={cardCtx}
      />
    )
  })

  const readButton = (section: GridSection) => {
    if (batch) {
      if (!section.unreadRootCount || batch.batchMode) return null
      return <MarkAllReadButton count={section.unreadRootCount} pending={batch.readingGroup === section.key}
        disabled={batch.busy || pending !== undefined} onMark={() => void batch.markGroupRead(section.key)} />
    }
    const targets = unreadResultTargets(section.cards)
    if (!targets.length) return null
    return <MarkAllReadButton count={targets.length} pending={pending === section.key} disabled={pending !== undefined}
      onMark={() => mark(section.key, targets)} />
  }
  const renderRow = ({ section, first, items }: VirtualGridRow<OverviewGridSlot, GridSection>, tabStop: OverviewGridSlot | undefined, index: number) => {
    const { group, key } = section
    const grid = (
      <TriageCardGrid
        className={first ? 'overview-grid' : 'overview-grid overview-grid-next'}
        keyboardNav={false} data-section={!first ? key : undefined}
        role={!first && key !== 'flat' ? 'group' : undefined}
        aria-label={!first && key !== 'flat' ? group?.label ?? t('shell.overview.automationPartition') : undefined}
      >
        {renderCards(items, group?.trackingGroup, tabStop)}
      </TriageCardGrid>
    )
    if (!first || key === 'flat') return grid
    const automation = group === undefined
    const label = group?.label ?? t('shell.overview.automationPartition')
    const pagedGroup = batch?.batchMode ? batch.groupSelection(key) : undefined
    const groupCheck = batch && pagedGroup?.available && (
      <IconButton
        size="xs" className="overview-group-batch-check" disabled={batch.busy}
        icon={<HelmxIcon name={pagedGroup.allSelected ? 'check-square' : 'square'} size={12} />}
        aria-label={t(pagedGroup.allSelected ? 'shell.overview.deselectGroup' : 'shell.overview.selectGroup', { label })}
        aria-pressed={pagedGroup.allSelected} onClick={pagedGroup.toggle}
      />
    )
    const className = automation ? 'overview-automation-partition' : group.kind === 'bucket' ? '' : `overview-section-${group.kind}`
    return (
      <ConversationSection bucket={group?.bucket} className={`${className}${index > 0 ? ' overview-section-next' : ''}`}
        data-group-key={key} data-section={key}
        headingId={`${sectionIdPrefix}-${key}`}
        open={!section.collapsed}
        onOpenChange={() => toggleGroup(key)}
        leading={
          automation ? <HelmxIcon name="cpu" size={12} className="overview-section-icon" />
          : group.kind === 'date' ? <HelmxIcon name="clock" size={12} className="overview-section-icon" />
          : group.kind === 'profile' ? <HelmxIcon name="bot" size={12} className="overview-section-icon" />
          : group.kind === 'linked' ? <HelmxIcon name={page?.groupingDirectory?.icon ?? 'layers'} size={12} className="overview-section-icon" />
          : group.kind === 'project' ? <HelmxIcon name="folder" size={12} className="overview-section-icon" />
          : group.kind === 'node' ? <HelmxIcon name={group.nodeId === 'local' ? 'laptop' : 'server'} size={12} className="overview-section-icon" />
          : undefined
        }
        title={label}
        titleClassName={group?.kind === 'node' && group.nodeId !== 'local' ? 'mono' : undefined}
        count={section.count ?? section.rows.length}
        titleExtra={batch?.batchMode ? groupCheck : <>
          {readButton(section)}
          {automation && <Button variant="inline" size="xs" className="overview-automation-view-all" onClick={page?.showAutomated}>
            {t('shell.overview.viewAllAutomated')}
          </Button>}
        </>}
      >
        {grid}
      </ConversationSection>
    )
  }

  const gridSections = useMemo<GridSection[]>(() => sections.map(section => ({
    ...section, cards: section.items, items: section.slots ?? section.items.map((card, index) => ({
      groupKey: section.key, index, key: overviewRowId(card), estimate: overviewCardHeight(card.bucket, !!card.childMatch), card,
    })),
  })), [sections])
  const restored = page?.restored
  const restorePosition = restored && {
    request: restored, key: `slot:${restored.groupKey}:${restored.index}`, sectionKey: restored.groupKey, offset: restored.offset, ready: !page?.restoring,
  }
  const onWindowChange = page?.onWindowChange
  const reportWindow = useCallback<NonNullable<VirtualGridProps<OverviewGridSlot>['onWindowChange']>>(({ visible, pinned, anchor, offset }) => onWindowChange?.({
    visible: visible.map(slotPosition), pinned: pinned.map(slotPosition),
    anchor: anchor?.id === undefined ? undefined : { ...slotPosition(anchor), id: anchor.id, offset },
  }), [onWindowChange])
  const flat = gridSections.find(section => section.key === 'flat')
  const markFlat = flat && readButton(flat)
  return <>
    {error && <p role="alert">{error}</p>}
    {trackingError && <div className="callout callout-warn" role="status">
      <span className="callout-text" title={trackingError}>{t('shell.overview.trackingUnavailable')}</span>
      <Button size="xs" onClick={retryTracking}>{t('common.retry')}</Button>
    </div>}
    {markFlat && <div className="overview-unread-bar">{markFlat}</div>}
    <VirtualGrid<OverviewGridSlot, GridSection>
      className="overview-sections"
      sections={gridSections}
      getItemKey={slotKey}
      isLoaded={page ? slotLoaded : undefined}
      restorePosition={restorePosition}
      onWindowChange={page && reportWindow}
      isDisabled={batch?.batchMode ? batchDisabled : undefined}
      anchorKey={anchorKey}
      minColumnWidth={360}
      columnGap={12}
      cardSelector={TRIAGE_CARD_SELECTOR}
      triggerSelector={TRIAGE_CARD_TRIGGER_SELECTOR}
      actionSelector={TRIAGE_CARD_ACTION_SELECTOR}
      estimateSize={estimateOverviewRow}
      renderRow={renderRow}
    />
  </>
}
