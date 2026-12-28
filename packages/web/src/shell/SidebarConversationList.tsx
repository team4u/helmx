import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from 'react'
import {
  Button,
  createNavigableItemHandlers,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  isImeComposingEvent,
  Kbd,
  LoadingState,
  SearchBox,
  Select,
  Tooltip,
  useContextMenuTrigger,
  VirtualRows,
  WorkingSetActionBar,
  WorkingSetControlRow,
  WorkingSetList,
  WorkingSetRow,
  WorkingSetSection,
  useModelDisplay,
  usePersistedState,
} from '@helmx/ui'
import { isConversationArchived, parseNavigationTarget, type ConversationDetail, type ConversationLive, type ConversationSummary } from '@helmx/protocol/browser'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { ConversationPreviewCard, ConversationPreviewRow } from '../conversation/ConversationPreviewCard.js'
import { useLastCreatedDraftScope } from '../conversation/last-created-draft-scope.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { useHelmxSelector, useAuthConnection, useHelmxExternalStore, usePluginCatalogReady, usePluginDocsSubset, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import {
  buildConversationTreeItemModel,
  buildSidebarGroupedWorkingSet,
  compareOverviewCards,
  limitOverviewSearch,
  projectViewedOverviewCards,
  type OverviewCard,
  type SidebarWorkingSetGroup,
} from '../overview/overview-model.js'
import { ConversationUpdatedTime } from '../ui/ConversationItemPrimitives.js'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import { ConversationRowActionsMenu, type RowMenuPrependItem } from '../ui/ConversationRowActionsMenu.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { archiveUndoContext, executeSingleArchiveWithUndo } from './archive-ops.js'
import { useSidebarWindow } from './use-sidebar-window.js'
import { collectEnabledPluginIds, isProfileVisible, isVisibleRun, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { ElapsedTimer } from './ElapsedTimer.js'
import { hasActiveTextSelection, hasBlockingOverlay } from './mobile-drawer-gesture.js'
import { conversationScopeKey, conversationRootFilter, resolveConversationScope, projectOf } from '../overview/conversation-groups.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'
import { useConversationGrouping, useDirectoryMembers } from '../overview/use-conversation-grouping.js'
import { trackingSources, useConversationTracking } from '../overview/use-conversation-tracking.js'
import { trackingWithHistory, useTrackingHistory } from '../overview/use-tracking-history.js'
import { SidebarFilterChips } from './SidebarFilterChips.js'
import { useConversationFilters, useSidebarFilterPanel } from './use-conversation-filters.js'
import { useSidebarPosition } from './use-sidebar-position.js'
import { SidebarProjectFilter } from './SidebarProjectFilter.js'
import { NewTopicButton } from './NewTopicButton.js'
import { formatModShortcut } from './shortcuts-model.js'
import {
  ROW_LONG_PRESS_DELAY_MS,
  ROW_TOUCH_CLICK_SUPPRESS_MS,
  beginRowTouchGesture,
  endRowTouchGesture,
  isRowSwipePastThreshold,
  moveRowTouchGesture,
  resolveRowSwipeCommitThreshold,
  triggerRowLongPress,
  type RowTouchGestureSession,
} from './sidebar-gesture-model.js'
import {
  SIDEBAR_WORKING_SET_ROVING_SELECTOR,
  SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR,
  SIDEBAR_WORKING_SET_ROW_SELECTOR,
  handleSidebarNavKeys,
} from './sidebar-keyboard.js'
import {
  activeConversationIdsOf,
  buildNewTopicCandidates,
  buildConversationHoverPreview,
  getConversationPresence,
  isConversationArchivable,
  isConversationPinnable,
  isConversationRenamable,
  presenceNavClassSuffix,
  resolveLocateConversationTarget,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  type SidebarStoreView,
} from './sidebar-model.js'
import { buildSidebarLiveCards, mergeSidebarSearchCards, mergeSidebarTrees, sidebarTrackingIds, SIDEBAR_RECENT_LIMIT } from './sidebar-search-model.js'
import { selectAttentionTrees } from './use-attention-indicator.js'
import { useCollapsibleGroups } from './use-collapsible-groups.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { useSidebarConversationSearch } from './use-sidebar-conversation-search.js'

export interface SidebarLocateRequest {
  conversationId: number
  onHandled: () => void
}

export interface SidebarConversationListProps {
  locateRequest?: SidebarLocateRequest
  store: SidebarStoreView
  background: ConversationBackgroundIndex
  viewedConversationIds: ReadonlySet<number>
  onNavigate?: () => void
}

interface RowProject { key: string; label: string }

function ProjectTag({ project, onSelect }: { project: RowProject; onSelect: (key: string) => void }) {
  const { t } = useWebLocale()
  const label = t('shell.sidebar.filterProjectRow', { name: project.label })
  return <Button size="xs" variant="ghost" className="sidebar-project-tag" tabIndex={-1} title={label} aria-label={label}
    onClick={e => { e.stopPropagation(); onSelect(project.key) }}><span className="truncate">{project.label}</span></Button>
}

interface SidebarRowContext {
  onSelectProject: (key: string) => void
  readConversationCache: (id: number) => { detail?: ConversationDetail; live?: ConversationLive }
  onStartRename: (conv: ConversationSummary) => void
  titleDraft: React.RefObject<string>
  onCommitRename: (conv: ConversationSummary) => void
  onCancelRename: (convId: number) => void
  onSwipeArchive: (conv: ConversationSummary) => Promise<void>
  onSwipeTogglePin: (conv: ConversationSummary) => Promise<void>
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenPinnedNoClose: (conversationId: number) => void
  splitLabel: string
  onOpenSplit: (conversationId: number) => void
}

const EMPTY_VIEWED_IDS: ReadonlySet<number> = new Set()

function useConversationRow(
  ctx: SidebarRowContext, conversation: ConversationSummary, renaming: boolean, pending: boolean,
  shouldSuppressClick: () => boolean,
) {
  const { t } = useWebLocale()
  const renamable = isConversationRenamable(conversation)
  const onStartRename = () => ctx.onStartRename(conversation)
  const prependItems: RowMenuPrependItem[] = [{
    key: 'open-split', icon: 'panel-right', label: ctx.splitLabel,
    shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>, onSelect: () => ctx.onOpenSplit(conversation.id),
  }]
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: renaming })
  const { rowHandlers, buttonHandlers } = createNavigableItemHandlers({
    disabled: renaming,
    shouldIgnoreRowEvent: shouldSkipNavRowClick,
    onOpenSplit: () => ctx.onOpenSplit(conversation.id),
    onOpen: ({ pinned }) => ctx.onOpenConversation(conversation.id, pinned ? { pinned } : undefined),
  })
  const guard = <T extends HTMLElement>(click: (event: MouseEvent<T>) => void) => (event: MouseEvent<T>) => {
    if (renaming || shouldSuppressClick()) { event.preventDefault(); event.stopPropagation(); return }
    click(event)
  }
  const handleDoubleClick = (): void => {
    if (renaming) return
    ctx.onOpenPinnedNoClose(conversation.id)
    if (renamable) onStartRename()
  }

  return {
    contextMenu,
    titleSlot: renaming ? (
      <InlineTitleInput
        draft={ctx.titleDraft}
        pending={pending}
        ariaLabel={t('common.rename')}
        onCommit={() => ctx.onCommitRename(conversation)}
        onCancel={() => ctx.onCancelRename(conversation.id)}
      />
    ) : undefined,
    actions: renaming ? undefined : (
      <ConversationRowActionsMenu
        conversation={conversation}
        enableDelete
        prependItems={prependItems}
        onRequestRename={renamable ? onStartRename : undefined}
        triggerTabIndex={-1}
        contextMenu={contextMenu.menuProps}
      />
    ),
    rowHandlers: {
      ...rowHandlers,
      onClick: guard(rowHandlers.onClick),
      onDoubleClick: (e: MouseEvent<HTMLDivElement>) => { if (!shouldSkipNavRowClick(e.target, e.currentTarget)) handleDoubleClick() },
    },
    buttonHandlers: {
      ...buttonHandlers,
      onClick: guard(buttonHandlers.onClick),
      onDoubleClick: (e: MouseEvent<HTMLButtonElement>) => { e.stopPropagation(); handleDoubleClick() },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (renaming || isImeComposingEvent(e)) return
        buttonHandlers.onKeyDown?.(e)
        if (e.key === 'F2' && renamable && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          e.preventDefault(); e.stopPropagation(); onStartRename()
        }
      },
    },
  }
}

const interleaveMetaSeparators = (parts: ReactNode[], prefix: string): ReactNode[] =>
  parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`${prefix}-${i}`} className="sidebar-overview-meta-sep" aria-hidden="true">·</span>, part]))

function InlineTitleInput({
  draft, pending, ariaLabel, onCommit, onCancel,
}: {
  draft: React.RefObject<string>; pending: boolean; ariaLabel: string; onCommit: () => void; onCancel: () => void
}): ReactNode {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const cancelledRef = useRef(false)
  useEffect(() => { inputRef.current?.focus({ preventScroll: true }); inputRef.current?.select() }, [])
  return (
    <Input
      ref={inputRef}
      size="sm"
      disabled={pending}
      className="sidebar-rename-input"
      aria-label={ariaLabel}
      defaultValue={draft.current}
      onChange={e => { draft.current = e.target.value }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isImeComposingEvent(e)) return
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onCommit() }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelledRef.current = true; onCancel() }
      }}
      onBlur={() => { if (!cancelledRef.current) onCommit() }}
    />
  )
}

function SidebarHoverPreviewContent({
  card, statusText, readConversationCache,
}: {
  card: OverviewCard; statusText: string; readConversationCache: (id: number) => { detail?: ConversationDetail; live?: ConversationLive }
}): ReactNode {
  const { t } = useWebLocale()
  const displayModel = useModelDisplay()
  const cached = readConversationCache(card.root.id)
  const preview = buildConversationHoverPreview({ card, statusText, displayModel, detail: cached.detail, live: cached.live, t })
  const facts = [preview.profileLabel, preview.nodeLabel, preview.turnsText].filter(Boolean)
  return (
    <ConversationPreviewCard title={preview.title} idText={preview.idText} pinned={preview.pinned} status={preview.statusText} facts={facts.join(' · ')}>
      {preview.modelText && (
        <ConversationPreviewRow label={t('common.model')}><div className="mono truncate" title={preview.modelText}>{preview.modelText}</div></ConversationPreviewRow>
      )}
      {preview.cwd && (
        <ConversationPreviewRow label={t('conv.preview.directory')}><div className="mono truncate">{preview.cwd}</div></ConversationPreviewRow>
      )}
      {preview.snippetText && (
        <div className="sidebar-hover-preview-snippet">
          <span className="conversation-preview-key">{t('shell.sidebar.previewLatest')}</span>
          <span>{preview.snippetText}</span>
        </div>
      )}
      {preview.updatedText && (
        <div className="sidebar-hover-preview-time mono tabular-nums">
          {t('shell.overview.updatedAt', { time: preview.updatedText })}
        </div>
      )}
    </ConversationPreviewCard>
  )
}

const SidebarWorkingSetRootRow = memo(function SidebarWorkingSetRootRow({
  card, tracking, workLabel, viewedConversationIds, active, split, navClassSuffix,
  ctx, project, profileAmbiguous = false,
  renamingId, renamePending, locatedConversationId,
}: {
  card: OverviewCard
  tracking?: 'open' | 'resolved'
  workLabel?: string
  viewedConversationIds: ReadonlySet<number>
  active: boolean
  split: boolean
  navClassSuffix: string
  ctx: SidebarRowContext
  project?: RowProject
  /** 当前列表里是否同时存在多个角色；只有一个角色时角色名可由上下文推导，行内不再重复。 */
  profileAmbiguous?: boolean
  renamingId: number | null
  renamePending: boolean
  locatedConversationId: number | null
}): ReactNode {
  const { t } = useWebLocale()
  const { titleText, errorText, remoteNodeId, waitingSince, runningSince, status } = buildConversationTreeItemModel(card, viewedConversationIds, t)

  const isRenamingRoot = renamingId === card.root.id
  const isLocatedRoot = locatedConversationId === card.root.id
  const canSwipeArchive = isConversationArchivable(card.root)
  const canSwipePin = isConversationPinnable(card.root)
  const swipeEnabled = !isRenamingRoot && (canSwipeArchive || canSwipePin)

  const [hoverPreviewOpen, setHoverPreviewOpen] = useState(false)
  const [swipeUi, setSwipeUi] = useState<RowTouchGestureSession | null>(null)
  const pastThreshold = swipeUi && isRowSwipePastThreshold(swipeUi.offsetPx, swipeUi.rowWidth)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const gestureRef = useRef<RowTouchGestureSession | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressClickUntilRef = useRef(0)

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) { clearTimeout(longPressTimerRef.current); longPressTimerRef.current = null }
  }, [])
  useEffect(() => () => clearLongPress(), [clearLongPress])

  const { rowHandlers, buttonHandlers, contextMenu, titleSlot, actions } = useConversationRow(
    ctx, card.root, isRenamingRoot, renamePending, () => Date.now() < suppressClickUntilRef.current,
  )

  const handleTouchCancel = useCallback(() => {
    clearLongPress()
    gestureRef.current = null
    setSwipeUi(null)
  }, [clearLongPress])

  const handleTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    clearLongPress()
    gestureRef.current = null
    if (isRenamingRoot || event.touches.length !== 1) return
    const rowEl = rowRef.current
    const touch = event.touches[0]
    if (!rowEl || !touch || hasBlockingOverlay(rowEl.ownerDocument)) return
    if (event.target instanceof Element && event.target.closest('input, textarea, .nav-item-row-actions, .sidebar-project-tag')) return
    const win = rowEl.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const session = beginRowTouchGesture({
      x: touch.clientX, y: touch.clientY, timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
      viewportWidth: win?.innerWidth ?? rowEl.clientWidth,
      rowWidth: rowEl.getBoundingClientRect().width || rowEl.clientWidth || 260,
      canSwipeLeft: canSwipeArchive, canSwipeRight: canSwipePin, canLongPress: true,
    })
    if (!session) return
    gestureRef.current = session
    if (session.canLongPress) {
      const { clientX, clientY } = touch
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null
        const triggered = gestureRef.current ? triggerRowLongPress(gestureRef.current) : null
        if (!triggered) return
        gestureRef.current = triggered
        setSwipeUi(null)
        suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
        contextMenu.openFor(true, {
          clientX, clientY, button: 2, shiftKey: false, defaultPrevented: false,
          target: rowEl, currentTarget: rowEl, preventDefault: () => {}, stopPropagation: () => {},
        } as unknown as MouseEvent<HTMLElement>)
      }, ROW_LONG_PRESS_DELAY_MS)
    }
  }, [isRenamingRoot, canSwipeArchive, canSwipePin, clearLongPress, contextMenu])

  const handleTouchMove = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const current = gestureRef.current
    if (!current) return
    const touch = event.touches.length === 1 ? event.touches[0] : undefined
    if (!touch) return handleTouchCancel()
    const next = moveRowTouchGesture(current, { x: touch.clientX, y: touch.clientY })
    gestureRef.current = next
    if (next.movedPastLongPressTolerance) clearLongPress()
    if (next.phase === 'locked' && next.direction !== null) {
      setHoverPreviewOpen(false)
      setSwipeUi(next)
    } else setSwipeUi(null)
  }, [clearLongPress, handleTouchCancel])

  const handleTouchEnd = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    handleTouchCancel()
    if (!active) return
    if (active.phase === 'long-pressed') { suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS; return }
    const touch = event.changedTouches[0]
    const win = rowRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const action = endRowTouchGesture(active, { x: touch?.clientX ?? active.lastX, y: touch?.clientY ?? active.lastY, hasNonCollapsedSelection: hasActiveTextSelection(win) })
    if (!action) return
    suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
    if (action === 'archive') void ctx.onSwipeArchive(card.root)
    else if (action === 'toggle-pin') void ctx.onSwipeTogglePin(card.root)
  }, [handleTouchCancel, ctx, card.root])

  // 角色名仅在分组或上下文无法推导时显示；本机节点从不显示，远程节点与异常/等待在任何状态下都保留
  const leadingParts: ReactNode[] = []
  const profile = profileAmbiguous && card.profileLabel && card.profileLabel.trim() !== titleText.trim()
    ? <span key="profile" className="sidebar-overview-meta-profile" title={card.profileLabel}>{card.profileLabel}</span> : null
  const inlineProfile = card.bucket === 'quiet' && remoteNodeId === null && profile
  if (profile && !inlineProfile) leadingParts.push(profile)
  if (remoteNodeId !== null) {
    leadingParts.push(<span key="node" className="sidebar-overview-meta-node mono" title={t('shell.node.title', { id: remoteNodeId })}>@{remoteNodeId}</span>)
  }
  const trailingParts: ReactNode[] = []
  let statusSummaryText = ''
  if (card.bucket === 'needs_attention') {
    if (!card.hasWaiting && !card.hasError) {
      statusSummaryText = workLabel ?? t('status.needsAttention')
      leadingParts.push(<span key="attention" className="sidebar-overview-meta-warn">{statusSummaryText}</span>)
    }
    if (card.hasWaiting) {
      statusSummaryText = t('shell.overview.waitingForYou')
      leadingParts.push(<ElapsedTimer key="attention" since={waitingSince} prefixLabel={t('shell.overview.waitingForYou')} className="sidebar-overview-meta-warn tabular-nums" />)
    }
    if (card.hasError) {
      const errLabel = errorText ? `${t('shell.overview.hasError')} · ${errorText}` : t('shell.overview.hasError')
      statusSummaryText = statusSummaryText ? `${statusSummaryText} · ${errLabel}` : errLabel
      leadingParts.push(<span key="attention-err" className="sidebar-overview-meta-err" title={errLabel}>{errLabel}</span>)
    }
  } else if (card.bucket === 'running') {
    statusSummaryText = isVisibleRun(card.root) ? t('status.running') : (card.summaryText || t('status.running'))
    // The sidebar stays quiet: the status light, elapsed time and attention facts are stable; live activity reads in the tray, overview and conversation.
    if (!isVisibleRun(card.root) && card.summaryText) {
      trailingParts.push(<span key="summary" className="sidebar-overview-meta-summary" title={card.summaryText}>{card.summaryText}</span>)
    }
  } else {
    if (workLabel) leadingParts.push(<span key="work">{workLabel}</span>)
    statusSummaryText = workLabel ?? (card.bucket === 'unread_done' ? t('shell.overview.sectionUnread') : t('status.idle'))
  }

  const showUpdatedTime = (card.bucket === 'quiet' || card.bucket === 'unread_done') && card.root.updatedAt > 0
  const runningTimer = card.bucket === 'running' && runningSince !== undefined
    ? <ElapsedTimer since={runningSince} className="sidebar-overview-meta-time mono tabular-nums" /> : undefined
  const trailingNode = showUpdatedTime ? <ConversationUpdatedTime updatedAt={card.root.updatedAt} /> : runningTimer
  const singleLine = leadingParts.length === 0 && runningTimer === undefined && trailingParts.length === 0
  const headLeadingNode = singleLine ? trailingNode : undefined

  const isHeadActionsOnly = !status.hasLight && headLeadingNode === undefined && !isRenamingRoot
  const previewDisabled = isRenamingRoot || contextMenu.open || swipeUi !== null

  return (
    <Tooltip
      side="right"
      align="start"
      sideOffset={8}
      delayDuration={450}
      open={previewDisabled ? false : hoverPreviewOpen}
      onOpenChange={(next) => { if (!previewDisabled) setHoverPreviewOpen(next) }}
      className="sidebar-hover-preview-tooltip"
      content={<SidebarHoverPreviewContent card={card} statusText={statusSummaryText} readConversationCache={ctx.readConversationCache} />}
    >
      <div className="sidebar-swipe-row">
        {swipeUi !== null && Math.abs(swipeUi.offsetPx) > 4 && (
          <div
            className={`sidebar-swipe-backdrop sidebar-swipe-${swipeUi.direction}${pastThreshold ? ' is-ready' : ''}`}
            data-swipe-threshold={resolveRowSwipeCommitThreshold(260)}
            aria-hidden="true"
          >
            <span className="sidebar-swipe-cue">
              <HelmxIcon name={swipeUi.direction === 'left' ? 'archive' : card.root.pinned ? 'pin-off' : 'pin'} size={13} />
              <span>
                {swipeUi.direction === 'left'
                  ? t(pastThreshold ? 'shell.sidebar.swipeArchiveRelease' : 'shell.sidebar.swipeArchive')
                  : card.root.pinned
                    ? t(pastThreshold ? 'shell.sidebar.swipeUnpinRelease' : 'shell.sidebar.swipeUnpin')
                    : t(pastThreshold ? 'shell.sidebar.swipePinRelease' : 'shell.sidebar.swipePin')}
              </span>
            </span>
          </div>
        )}
        <WorkingSetRow
          ref={rowRef}
          data-conversation-id={card.root.id}
          data-swipe-ignore={swipeEnabled ? 'true' : undefined}
          data-located={isLocatedRoot ? 'true' : undefined}
          quiet={card.bucket === 'quiet'}
          active={active}
          split={split}
          located={isLocatedRoot}
          renaming={isRenamingRoot}
          className={`nav-item sidebar-overview-item sidebar-overview-item-${card.bucket}${singleLine ? ' sidebar-overview-item-single' : ''}${card.root.pinned ? ' sidebar-overview-item-pinned' : ''}${navClassSuffix}${swipeUi !== null ? ' is-swiping' : ''}`}
          style={swipeUi !== null ? { transform: `translate3d(${swipeUi.offsetPx}px, 0, 0)` } : undefined}
          {...rowHandlers}
          {...contextMenu.triggerProps}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
          headClassName="sidebar-overview-head"
          titleSlot={titleSlot}
          title={inlineProfile ? <><span className="truncate">{titleText}</span>{inlineProfile}</> : titleText}
          titleLeading={<>
            {tracking && <span className="sidebar-tracking" title={t(tracking === 'open' ? 'shell.sidebar.following' : 'shell.sidebar.resolved')}>
              <HelmxIcon name={tracking === 'open' ? 'bookmark-plus' : 'check-circle'} size={12} />
            </span>}
            {card.root.pinned && <HelmxIcon name="pin" size={11} className="sidebar-pin-indicator" aria-hidden="true" />}
          </>}
          triggerClassName="nav-item-main nav-open sidebar-overview-open"
          titleClassName={inlineProfile ? 'nav-item-label sidebar-inline-profile' : 'nav-item-label'}
          triggerProps={{
            ...buttonHandlers,
            'aria-current': active ? 'page' : undefined,
            title: titleText,
          }}
          titleTrailing={project && !isRenamingRoot && <ProjectTag project={project} onSelect={ctx.onSelectProject} />}
          headLeading={headLeadingNode}
          headMetaClassName={isHeadActionsOnly ? 'nav-item-meta sidebar-overview-head-meta sidebar-overview-head-meta-actions-only' : 'nav-item-meta sidebar-overview-head-meta'}
          statusSlotClassName="sidebar-status-slot"
          status={status.hasLight ? <ConversationStatusLight conv={status.conv} background={status.background} aggregate={status.aggregate} showDone={status.showDone} /> : undefined}
          actionsClassName="nav-item-row-actions"
          actions={actions}
          metaClassName="sidebar-overview-meta"
          metaTextClassName="sidebar-overview-meta-text"
          meta={
            singleLine ? undefined : (
              <>
                {interleaveMetaSeparators(leadingParts, 'sep')}
                {leadingParts.length > 0 && trailingParts.length > 0 && <span className="sidebar-overview-meta-sep" aria-hidden="true">·</span>}
                {interleaveMetaSeparators(trailingParts, 'trail-sep')}
              </>
            )
          }
          metaTrailing={singleLine ? undefined : trailingNode}
        />
      </div>
    </Tooltip>
  )
})

interface ConversationRow {
  key: string | number
  group: SidebarWorkingSetGroup
  card?: OverviewCard
}

export function SidebarConversationList({ store, background, viewedConversationIds, onNavigate, locateRequest }: SidebarConversationListProps): ReactNode {
  const { t } = useWebLocale()
  const { sseConnected } = useAuthConnection()
  const { assetsLoaded } = useProfilesSlice()
  const { openRightConversation, setSidebarWorkingSet } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const sectionIdPrefix = useId()
  const rovingContainerRef = useRef<HTMLDivElement | null>(null)
  const [selectedScope, setSelectedScope] = usePersistedState('sidebar-project-filter', '', {
    tier: 'session', parse: v => typeof v === 'string' ? v : undefined,
  })
  const catalogReady = usePluginCatalogReady()
  const grouping = useConversationGrouping('status', selectedScope)
  const { all: catalog, directories: populatedDirectories, scope, directoryIssue } = grouping
  const invalidScope = grouping.scopeIssue?.status === 'invalid' || selectedScope === 'independent' && catalogReady && !catalog.length && !directoryIssue
  const activeScope = invalidScope ? '' : selectedScope
  const scopeIssue = activeScope ? grouping.scopeIssue ?? (activeScope === 'independent' && !catalogReady ? { status: 'loading' as const } : undefined) : undefined
  const scopeKey = activeScope || 'all'
  const catalogFilter = activeScope ? grouping.includeRoot : undefined
  useEffect(() => { if (invalidScope) setSelectedScope('') }, [invalidScope, setSelectedScope])
  const { filterOpen, setFilterOpen, searchInputRef, filterToggleRef, focusToggle, toggleFilters } = useSidebarFilterPanel()
  const [picker, setPicker] = useState<'project' | 'profile'>()
  const openPicker = (next: 'project' | 'profile') => { setFilterOpen(true); setPicker(next) }
  const { search, profileId, setSearch, setProfileId, clearFilters } = useConversationFilters()
  const onSelectProject = useCallback((key: string) => {
    setSelectedScope(key)
    focusToggle()
  }, [setSelectedScope, focusToggle])
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const liveById = useHelmxSelector(s => s.summaryById)
  const liveTrees = useHelmxSelector(selectAttentionTrees)
  const query = limitOverviewSearch(search.trim())
  const searchActive = !!(query || profileId)
  const trackingKeys = useMemo(() => [...trackingSources(store.groupedUi.pluginSlots, store.plugins).keys()], [store.groupedUi.pluginSlots, store.plugins])
  const trackingDocs = usePluginDocsSubset(trackingKeys)
  const trackedIds = useMemo(() => sidebarTrackingIds(Object.values(trackingDocs)), [trackingDocs])
  const recentRevision = useMemo(() => {
    if (!activeScope || searchActive) return ''
    return JSON.stringify(liveTrees.flatMap(tree => {
      const { root } = tree
      return root.parentConversationId === undefined && root.ownedBy !== 'helmx'
        ? [[root.id, tree.bucket === null ? root.updatedAt : undefined, root.pinned, tree.bucket,
          asks.size > 0 && tree.members.some(member => asks.has(member.id))]] : []
    }))
  }, [activeScope, searchActive, liveTrees, asks])
  const remoteSearch = useSidebarConversationSearch({
    q: query || undefined, profileId: profileId || undefined, scope: activeScope || undefined,
    locale: store.locale, blocked: !!scopeIssue, profiles: store.profiles, recentRevision, directoryRevision: catalog, trackingDocs,
  })

  // Keep the edit across virtual row remounts without re-rendering the working set on every keystroke.
  const titleDraft = useRef('')
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renamePendingId, setRenamePendingId] = useState<number | null>(null)
  const renamingIdRef = useRef(renamingId)
  renamingIdRef.current = renamingId

  const [heldUnreadIds, setHeldUnreadIds] = useState<ReadonlySet<number>>(() => new Set())
  const heldUnreadTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const [located, setLocated] = useState<{ conversationId: number; rootId: number } | null>(null)
  const [pendingLocate, setPendingLocate] = useState<typeof located>(null)
  const locatedConversationId = located?.rootId ?? null
  const handledLocate = useRef<SidebarLocateRequest | undefined>(undefined)
  const pendingRestoreFocusConvIdRef = useRef<number | null>(null)

  useEffect(() => () => {
    for (const timer of heldUnreadTimersRef.current.values()) clearTimeout(timer)
    heldUnreadTimersRef.current.clear()
  }, [])

  const releaseHeldUnread = useCallback((id: number) => {
    const timer = heldUnreadTimersRef.current.get(id)
    if (timer !== undefined) clearTimeout(timer)
    heldUnreadTimersRef.current.delete(id)
    setHeldUnreadIds((prev) => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next })
  }, [])

  const holdUnreadForDoubleClick = useCallback((id: number) => {
    if (!externalStore?.getConversationSummary(id)?.unread) return
    const existing = heldUnreadTimersRef.current.get(id)
    if (existing !== undefined) clearTimeout(existing)
    setHeldUnreadIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
    heldUnreadTimersRef.current.set(id, setTimeout(() => {
      heldUnreadTimersRef.current.delete(id)
      if (renamingIdRef.current === id) return
      releaseHeldUnread(id)
    }, 750))
  }, [externalStore, releaseHeldUnread])

  const primary = store.primaryTarget
  const requestedId = locateRequest?.conversationId ?? pendingLocate?.conversationId ?? located?.conversationId ?? null
  const retainedIds = useMemo(() => {
    const ids = activeConversationIdsOf(store)
    if (requestedId !== null) ids.add(requestedId)
    if (renamingId !== null) ids.add(renamingId)
    return ids
  }, [primary, store.rightTarget, requestedId, renamingId])
  const discoveryIds = useMemo(() => new Set([...retainedIds, ...trackedIds]), [retainedIds, trackedIds])
  const retainedSummaries = useRetainedConversationSummaries(discoveryIds, 'parents')
  const retainedById = useMemo(() => conversationIndex(retainedSummaries.summaries), [retainedSummaries.summaries])
  const coldRetained = useMemo(() => retainedSummaries.summaries.filter(c => !liveById.has(c.id)), [retainedSummaries.summaries, liveById])
  const trees = useMemo(() => mergeSidebarTrees(liveTrees, coldRetained, retainedById, background), [liveTrees, coldRetained, retainedById, background])
  const queryIds = useMemo(() => new Set(remoteSearch.result?.rows.map(({ row }) => row.root.id)), [remoteSearch.result])
  const queryRoots = useMemo(() => {
    const roots = new Map(coldRetained.map(c => [c.id, c]))
    for (const { row } of remoteSearch.result?.rows ?? []) if (!liveById.has(row.root.id)) roots.set(row.root.id, row.root)
    return roots.size ? roots : undefined
  }, [coldRetained, remoteSearch.result, liveById])
  const membershipIds = useMemo(() => [...trees.map(tree => tree.root.id), ...queryIds, ...trackedIds], [trees, queryIds, trackedIds])
  const membership = useDirectoryMembers(catalog, membershipIds)
  const directories = membership.directories
  const resolvedScope = useMemo(() => resolveConversationScope(directories, activeScope), [directories, activeScope])
  const includeRoot = useMemo(() => activeScope && !scopeIssue
    ? conversationRootFilter(resolvedScope, activeScope === 'independent' ? directories : undefined) : catalogFilter,
    [activeScope, scopeIssue, resolvedScope, directories, catalogFilter])
  const { tracking, attention, failures, workLabels } = useConversationTracking(directories, resolvedScope, queryRoots)
  const { profileLabels, hiddenProfileIds } = useMemo(() => {
    const enabled = collectEnabledPluginIds(store.plugins)
    return {
      profileLabels: new Map(store.profiles.map(profile => [profile.id, profile.name || profile.id])),
      hiddenProfileIds: new Set(store.profiles.filter(profile => !isProfileVisible(profile, enabled)).map(profile => profile.id)),
    }
  }, [store.profiles, store.plugins])
  const effectiveViewedIds = useMemo(() => {
    if (heldUnreadIds.size === 0 && renamingId === null) return viewedConversationIds
    let changed = false
    const next = new Set(viewedConversationIds)
    for (const id of heldUnreadIds) if (next.delete(id)) changed = true
    if (renamingId !== null && next.delete(renamingId)) changed = true
    return changed ? next : viewedConversationIds
  }, [viewedConversationIds, heldUnreadIds, renamingId])

  const resetFilters = () => {
    clearFilters()
    setSelectedScope('')
    const target = filterOpen ? searchInputRef : filterToggleRef
    target.current?.focus({ preventScroll: true })
  }
  const baseCards = useMemo(() => buildSidebarLiveCards({
    trees, background, profileLabels, hiddenProfileIds, tracking, viewed: effectiveViewedIds,
    heldUnreadIds, retainedIds, queryIds, includeRoot, attention, failures, asks, t,
  }), [trees, background, profileLabels, hiddenProfileIds, tracking, effectiveViewedIds, heldUnreadIds,
    retainedIds, queryIds, includeRoot, attention, failures, asks, t])
  const allCards = useMemo(() => includeRoot ? baseCards.filter(card => includeRoot(card.root)) : baseCards, [baseCards, includeRoot])
  const liveSeq = externalStore?.getLiveState().seq ?? 0
  const searchCards = useMemo(() => {
    if (!remoteSearch.result) return searchActive ? [] : allCards
    const cards = projectViewedOverviewCards(mergeSidebarSearchCards({
      liveCards: allCards, liveById: { get: id => liveById.get(id) ?? retainedById.get(id) }, liveSeq,
      result: remoteSearch.result, includeRoot, background, attention, failures, asks, t,
    }), effectiveViewedIds)
    if (!remoteSearch.recent) return cards
    const byRoot = new Map(allCards.map(card => [card.root.id, card]))
    for (const card of cards) byRoot.set(card.root.id, card)
    return [...byRoot.values()].sort(compareOverviewCards)
  }, [remoteSearch.result, remoteSearch.recent, searchActive, allCards, liveById, retainedById, liveSeq,
    includeRoot, background, attention, failures, asks, t, effectiveViewedIds])
  const rowProject = (id: number) => {
    if (activeScope) return
    const owner = projectOf(directories, id)
    if (owner?.group) return { key: conversationScopeKey(owner.directory, owner.group.id), label: owner.group.label }
  }
  // 仅一个角色时角色名可由上下文推导，行内不再重复显示
  const profiles = useMemo(() => {
    const known = new Map([...profileLabels].filter(([id]) => !hiddenProfileIds.has(id)))
    for (const { root } of trees) {
      if (root.parentConversationId === undefined && root.ownedBy !== 'helmx' && !isConversationArchived(root) && !hiddenProfileIds.has(root.profileId)) {
        if (!known.has(root.profileId)) known.set(root.profileId, root.profileId)
      }
    }
    for (const card of searchCards) if (!known.has(card.root.profileId)) known.set(card.root.profileId, card.profileLabel)
    const counts = new Map<string, number>()
    for (const name of known.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
    return [...known].map(([id, name]) => ({ id, label: (counts.get(name) ?? 0) > 1 ? `${name} · @${id}` : name }))
  }, [profileLabels, hiddenProfileIds, trees, searchCards])
  const multipleScopedProfiles = useMemo(() => {
    const ids = new Set<string>()
    for (const cards of [allCards, searchCards]) for (const card of cards) {
      if (!card.automated && ids.add(card.root.profileId).size > 1) return true
    }
    return false
  }, [allCards, searchCards])
  const profileAmbiguous = !profileId && multipleScopedProfiles
  const lastCreatedProfileId = useLastCreatedProfileId()
  const topicAliasIds = useMemo(() => new Set(store.groupedUi.sidebarItems.flatMap(({ spec }) => {
    const target = parseNavigationTarget(spec.target)
    return target?.kind === 'conversation' ? [target.conversationId] : []
  })), [store.groupedUi.sidebarItems])
  const { summaries: topicAliasSummaries } = useRetainedConversationSummaries(topicAliasIds)
  const newTopicCandidates = useMemo(() => buildNewTopicCandidates({ ...store, conversations: topicAliasSummaries, sidebarItems: store.groupedUi.sidebarItems }, lastCreatedProfileId),
    [store.profiles, topicAliasSummaries, store.plugins, store.groupedUi.sidebarItems, store.locale, lastCreatedProfileId])
  const filterKey = profileId || query ? JSON.stringify([profileId, query]) : ''
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(filterKey, { persistKey: 'sidebar-collapsed-groups', scopeKey, tier: 'local' })
  const workingSet = useMemo(() => buildSidebarGroupedWorkingSet({
    tracking, cards: searchCards, query, profileId, t, retainedIds,
  }), [tracking, searchCards, query, profileId, t, retainedIds])
  const { groups: cardGroups, singleMatchId } = workingSet
  const { entries, renderedRoots, workingIds } = useMemo(() => {
    const entries: ConversationRow[] = []
    const renderedRoots: ConversationSummary[] = []
    const workingIds: number[] = []
    for (const group of cardGroups) {
      entries.push({ key: group.key, group })
      if (activeCollapsedKeys.has(group.key)) continue
      for (const card of group.cards) {
        renderedRoots.push(card.root)
        workingIds.push(card.root.id)
        entries.push({ key: card.root.id, group, card })
      }
    }
    return { entries, renderedRoots, workingIds }
  }, [cardGroups, activeCollapsedKeys])
  const { resolved } = useTrackingHistory(trackingDocs, workingIds)
  useEffect(() => { setSidebarWorkingSet(workingIds) }, [workingIds, setSidebarWorkingSet])
  useEffect(() => () => setSidebarWorkingSet([]), [setSidebarWorkingSet])
  const listWindow = useSidebarWindow(entries, rovingContainerRef, SIDEBAR_WORKING_SET_ROVING_SELECTOR)
  const retained = useMemo(() => {
    const indices = [listWindow.pendingIndex]
    for (const id of [pendingLocate?.rootId, renamingId]) if (typeof id === 'number') indices.push(entries.findIndex(row => row.key === id))
    return indices
  }, [entries, pendingLocate, renamingId, listWindow.pendingIndex])

  const readConversationCache = useCallback((id: number): { detail?: ConversationDetail; live?: ConversationLive } => {
    const live = externalStore?.zustand.getState().live
    return { detail: live?.conversationDetails[id], live: live?.conversationLives[id] }
  }, [externalStore])

  const { openTarget, pushNotice } = store
  const openConversation = useCallback((conversationId: number, opts?: { pinned?: boolean }) => {
    holdUnreadForDoubleClick(conversationId)
    openTarget({ kind: 'conversation', conversationId }, opts?.pinned ? { tabMode: 'pinned' } : undefined)
    onNavigate?.()
  }, [holdUnreadForDoubleClick, openTarget, onNavigate])
  const openPinnedNoClose = useCallback((conversationId: number) => {
    holdUnreadForDoubleClick(conversationId)
    openTarget({ kind: 'conversation', conversationId }, { tabMode: 'pinned' })
  }, [holdUnreadForDoubleClick, openTarget])
  const openSplit = useCallback((conversationId: number) => { openRightConversation(conversationId); onNavigate?.() }, [openRightConversation, onNavigate])
  const openOverview = () => {
    openTarget({ kind: 'overview' })
    onNavigate?.()
  }

  const handleStartRename = useCallback((conv: ConversationSummary) => {
    holdUnreadForDoubleClick(conv.id)
    titleDraft.current = conv.title
    setRenamingId(conv.id)
  }, [holdUnreadForDoubleClick])

  const handleCommitRename = useCallback(async (conv: ConversationSummary) => {
    if (renamePendingId === conv.id) return
    const next = titleDraft.current.trim()
    if (!next || next === conv.title) { setRenamingId((cur) => (cur === conv.id ? null : cur)); releaseHeldUnread(conv.id); return }
    setRenamePendingId(conv.id)
    try {
      await conversationsApi.patch(conv.id, { title: next })
      pushNotice({ type: 'notification', level: 'success', title: t('conv.pane.conversationRenamed') })
      setRenamingId((cur) => (cur === conv.id ? null : cur))
      releaseHeldUnread(conv.id)
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t('conv.pane.renameFailed'), body: err instanceof Error ? err.message : String(err) })
    } finally {
      setRenamePendingId((cur) => (cur === conv.id ? null : cur))
    }
  }, [renamePendingId, releaseHeldUnread, pushNotice, t])

  const handleCancelRename = useCallback((convId: number) => {
    pendingRestoreFocusConvIdRef.current = convId
    setRenamingId(null)
    releaseHeldUnread(convId)
  }, [releaseHeldUnread])

  useEffect(() => {
    const convId = pendingRestoreFocusConvIdRef.current
    if (convId === null || renamingId === convId) return
    pendingRestoreFocusConvIdRef.current = null
    rovingContainerRef.current?.querySelector<HTMLButtonElement>(`[data-conversation-id="${convId}"] .nav-open`)?.focus({ preventScroll: true })
  }, [renamingId])

  const handleSwipeArchive = useCallback(async (conv: ConversationSummary) => {
    try {
      await executeSingleArchiveWithUndo({ conversation: conv, targetArchived: true, ...archiveUndoContext(externalStore), pushNotice, t })
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t('conv.row.archiveFailed'), body: t('conv.row.errorBody', { id: conv.id, error: err instanceof Error ? err.message : String(err) }) })
    }
  }, [externalStore, pushNotice, t])

  const handleSwipeTogglePin = useCallback(async (conv: ConversationSummary) => {
    const nextPinned = !conv.pinned
    try {
      await conversationsApi.patch(conv.id, { pinned: nextPinned })
      pushNotice({
        type: 'notification', level: 'success', tag: `conversation-pin:${conv.id}`,
        title: t(nextPinned ? 'shell.sidebar.pinnedTitle' : 'shell.sidebar.unpinnedTitle', { title: conv.title || t('conv.labelWithId', { id: conv.id }) }),
      })
    } catch (err) {
      pushNotice({ type: 'notification', level: 'error', title: t('shell.sidebar.pinFailed'), body: t('conv.row.errorBody', { id: conv.id, error: err instanceof Error ? err.message : String(err) }) })
    }
  }, [pushNotice, t])

  useEffect(() => {
    if (!located) return
    const timer = setTimeout(() => setLocated(null), 900)
    return () => clearTimeout(timer)
  }, [located])

  useEffect(() => {
    if (pendingLocate === null) return
    const { rootId } = pendingLocate
    const row = rovingContainerRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${rootId}"]`)
    if (!row) {
      // Clearing a search restores the saved collapsed sections before locating the row.
      const owner = cardGroups.find(g => g.cards.some(card => card.root.id === rootId))
      if (owner && activeCollapsedKeys.has(owner.key)) { toggleGroupCollapsed(owner.key); return }
    } else {
      if (listWindow.apiRef.current) listWindow.apiRef.current.scrollToIndex(entries.findIndex(entry => entry.key === rootId))
      else row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      row.querySelector<HTMLButtonElement>('.nav-open')?.focus({ preventScroll: true })
      setLocated(pendingLocate)
    }
    setPendingLocate(null)
  }, [pendingLocate, cardGroups, activeCollapsedKeys, toggleGroupCollapsed, listWindow.apiRef, entries])

  const rememberedScope = useLastCreatedDraftScope()
  const rememberedGroup = rememberedScope && directories.some(directory => {
    const group = directory.pluginId === rememberedScope.pluginId && directory.groups.get(rememberedScope.id)
    return group && !group.archived
  })
  const topicDraftScope = scope?.group ? { pluginId: scope.directory.pluginId, id: scope.group.id }
    : !activeScope && rememberedGroup ? rememberedScope : undefined
  const primaryId = primary.kind === 'conversation' ? primary.conversationId : undefined
  const primaryRoot = primaryId === undefined ? undefined : allCards.find(card => card.tree.members.some(member => member.id === primaryId))?.root.id
  const currentProfile = primary.kind === 'agent' && primary.draftScope?.id === topicDraftScope?.id && primary.draftScope?.pluginId === topicDraftScope?.pluginId
    ? primary.profileId : primaryId !== undefined && primaryRoot !== undefined ? (liveById.get(primaryId) ?? retainedById.get(primaryId))?.profileId : undefined
  const topicProfile = profileId || scope?.group?.profileId || currentProfile
  const lastPrimary = useRef(primaryId)
  useEffect(() => {
    if (lastPrimary.current === primaryId) return
    if (primaryId !== undefined && primaryRoot === undefined && retainedSummaries.pending.has(primaryId)) return
    lastPrimary.current = primaryId
    if (primaryRoot === undefined) return
    const row = rovingContainerRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${primaryRoot}"]`)
    if (row) row.scrollIntoView?.({ block: 'nearest' })
    else listWindow.apiRef.current?.scrollToIndex(entries.findIndex(entry => entry.key === primaryRoot))
  }, [primaryId, primaryRoot, retainedSummaries.pending, entries, listWindow.apiRef])

  useEffect(() => {
    if (!locateRequest || handledLocate.current === locateRequest) return
    const { conversationId, onHandled } = locateRequest
    const base = activeScope && baseCards.find(card => card.tree.members.some(member => member.id === conversationId))
    if (base && !allCards.some(card => card.root.id === base.root.id)) {
      const scopedDirectories = activeScope === 'independent' ? directories : resolvedScope ? [resolvedScope.directory] : []
      if (scopeIssue || membership.pending || membership.error) return
      if (scopedDirectories.every(({ membership }) => !membership || membership.values?.has(base.root.id))) {
        setSelectedScope('')
        return
      }
    }
    const directHit = searchCards.find(card => card.root.id === conversationId)
    if (!directHit && retainedSummaries.pending.has(conversationId)) return
    const res = resolveLocateConversationTarget({
      conversationId, allCards: directHit ? [directHit] : allCards,
      hasRow: id => cardGroups.some(group => group.cards.some(card => card.root.id === id)),
      searchActive: workingSet.searchActive, conversations: retainedSummaries.summaries,
    })
    if (res.kind === 'locate' && res.needsClearSearch && remoteSearch.loading) return
    handledLocate.current = locateRequest
    onHandled()
    if (res.kind !== 'locate') {
      focusToggle()
      if (res.kind !== 'none') store.pushNotice({ type: 'notification', level: 'info', title: t(res.kind === 'archived' ? 'shell.sidebar.locateUnavailableArchived' : 'shell.sidebar.locateUnavailableAutomated') })
      return
    }
    if (res.needsClearSearch) { clearFilters(); setPicker(undefined); setFilterOpen(false) }
    setPendingLocate({ conversationId, rootId: res.targetId })
  }, [locateRequest, activeScope, scopeIssue, membership.pending, membership.error, directories, resolvedScope, baseCards, allCards, searchCards, setSelectedScope, cardGroups,
    workingSet.searchActive, store, t, clearFilters, setFilterOpen, focusToggle,
    retainedSummaries.summaries, retainedSummaries.pending, remoteSearch.loading])

  const splitLabel = t('common.openInWorkbench')
  const rowCtx = useMemo<SidebarRowContext>(() => ({
    readConversationCache,
    titleDraft, onStartRename: handleStartRename, onCommitRename: handleCommitRename,
    onCancelRename: handleCancelRename, onSwipeArchive: handleSwipeArchive, onSwipeTogglePin: handleSwipeTogglePin,
    onOpenConversation: openConversation, onOpenPinnedNoClose: openPinnedNoClose, onOpenSplit: openSplit, splitLabel,
    onSelectProject,
  }), [readConversationCache, handleStartRename, handleCommitRename, handleCancelRename, handleSwipeArchive, handleSwipeTogglePin, openConversation, openPinnedNoClose, openSplit, splitLabel, onSelectProject])

  const dataReady = remoteSearch.result !== undefined || liveTrees.length > 0 || (assetsLoaded && sseConnected)
  useSidebarPosition(scopeKey, rovingContainerRef, dataReady && !scopeIssue && !remoteSearch.loading)
  const filtersActive = !!activeScope || workingSet.searchActive
  const canFilterProject = populatedDirectories.length > 0 || !!activeScope
  const complete = !filtersActive && renderedRoots.length === workingSet.totalRootCount &&
    (cardGroups.find(group => group.key === 'bucket:quiet')?.cards.length ?? 0) < SIDEBAR_RECENT_LIMIT
  const standbyPresence = resolveSidebarTargetPresence(store, (target) => target.kind === 'agent' && target.draftScope?.id === topicDraftScope?.id && target.draftScope?.pluginId === topicDraftScope?.pluginId)
  const newTopicButtonClass = `sidebar-new-topic-btn${standbyPresence.active ? ' is-active' : standbyPresence.splitSecondary ? ' is-split' : ''}${standbyPresence.focused ? ' nav-item-focused' : ''}`

  const topicActions = (
    <WorkingSetActionBar className="sidebar-topic-actions">
      {!scopeIssue && !scope?.group?.archived && <NewTopicButton profileId={topicProfile} scope={activeScope === 'independent' ? null : scope} panel="primary" variant="sidebar" className={newTopicButtonClass} candidates={newTopicCandidates} profiles={store.profiles} active={standbyPresence.active} onNavigate={onNavigate} />}
    </WorkingSetActionBar>
  )

  const renderCard = (card: OverviewCard) => {
    const rootPresence = getConversationPresence(store, card.root.id)
    return (
      <SidebarWorkingSetRootRow
        key={card.root.id}
        card={card}
        tracking={trackingWithHistory(tracking.get(card.root.id), resolved, card.root.id)}
        workLabel={workLabels.get(card.root.id)}
        viewedConversationIds={card.root.unread ? effectiveViewedIds : EMPTY_VIEWED_IDS}
        active={rootPresence.active}
        split={rootPresence.splitSecondary}
        navClassSuffix={presenceNavClassSuffix(rootPresence)}
        ctx={rowCtx}
        project={rowProject(card.root.id)}
        profileAmbiguous={profileAmbiguous}
        renamingId={renamingId}
        renamePending={renamePendingId === card.root.id}
        locatedConversationId={locatedConversationId}
      />
    )
  }

  const renderSection = (group: SidebarWorkingSetGroup, children?: ReactNode) => {
    const collapsed = activeCollapsedKeys.has(group.key)
    const headingId = `${sectionIdPrefix}-${group.key}`
    return (
      <WorkingSetSection
        key={group.key}
        className={`sidebar-overview-section sidebar-overview-section-${group.kind}${group.bucket ? ` sidebar-overview-section-${group.bucket}` : ''}`}
        data-group-key={group.key}
        aria-labelledby={headingId}
        headClassName="sidebar-overview-section-head"
        toggleId={headingId}
        toggleClassName="sidebar-overview-section-toggle"
        titleClassName="sidebar-overview-section-title"
        chevronClassName="sidebar-overview-section-chevron"
        countClassName="sidebar-overview-section-count"
        title={group.label}
        open={!collapsed}
        onToggle={() => toggleGroupCollapsed(group.key)}
        leading={group.kind === 'pinned' ? <HelmxIcon name="pin" size={11} className="sidebar-overview-section-pin" /> : undefined}
        count={group.cards.length}
      >
        {children}
      </WorkingSetSection>
    )
  }

  const estimateRow = (index: number) => {
    const { card } = entries[index]!
    if (!card) return index ? 34 : 26
    return card.bucket === 'needs_attention' || card.bucket === 'running' || (card.bucket !== 'quiet' && profileAmbiguous) ||
      (card.root.nodeId && card.root.nodeId !== 'local') ? 48 : 32
  }
  const renderEntry = (index: number) => {
    const { group, card } = entries[index]!
    return card ? renderCard(card) : renderSection(group)
  }

  const list = (
    <>
      <WorkingSetControlRow
        className="sidebar-working-set-header"
        start={<span className="sidebar-group-header"><span className="truncate">{t('shell.mobileNav.conversationsAria')}</span></span>}
        actionsClassName="sidebar-group-header-actions"
        actions={
          <>
            <Tooltip content={t(filterOpen ? 'shell.agents.collapseFilters' : 'shell.sidebar.overviewFilter')} side="top">
              <IconButton
                ref={filterToggleRef}
                variant="ghost"
                size="sm"
                className="sidebar-header-icon-btn sidebar-filter-toggle"
                icon={<HelmxIcon name="list-filter" size={13} />}
                aria-label={t('shell.sidebar.overviewFilter')}
                active={filterOpen}
                aria-expanded={filterOpen}
                onClick={toggleFilters}
              />
            </Tooltip>
          </>
        }
      />

      {!filterOpen && filtersActive && <SidebarFilterChips onRemove={focusToggle}
        project={{ value: scope?.group?.label ?? (activeScope === 'independent' ? t('shell.sidebar.unlinkedProject') : activeScope),
          clear: () => setSelectedScope(''), edit: () => openPicker('project') }}
        query={{ value: query, clear: () => setSearch('') }}
        profile={{ value: profiles.find(p => p.id === profileId)?.label ?? profileId, clear: () => setProfileId(''), edit: () => openPicker('profile') }} />}
      {filterOpen && (canFilterProject || directoryIssue) && <SidebarProjectFilter directories={directories} scope={scope} value={activeScope}
        onChange={setSelectedScope} incomplete={!!directoryIssue} background={background} viewed={viewedConversationIds}
        open={picker === 'project'} onOpenChange={open => setPicker(current => open ? 'project' : current === 'project' ? undefined : current)} />}
      {filterOpen && (profiles.length > 1 || profileId) && (
        <Select size="sm" searchable prefixIcon="bot" aria-label={t('shell.overview.profileFilterLabel')}
          value={profileId} onChange={event => setProfileId(event.target.value)}
          open={picker === 'profile'} onOpenChange={open => setPicker(current => open ? 'profile' : current === 'profile' ? undefined : current)}
          options={[{ value: '', label: t('shell.overview.profileFilter') }, ...profiles.map(({ id, label }) => ({ value: id, label }))]} />
      )}
      {filterOpen && (
        <SearchBox
          size="sm"
          surface="subtle"
          className="sidebar-search"
          inputClassName="sidebar-search-input"
          inputRef={searchInputRef}
          value={limitOverviewSearch(search)}
          onChange={value => setSearch(limitOverviewSearch(value))}
          placeholder={t('shell.sidebar.overviewFilterPlaceholder')}
          ariaLabel={t('shell.sidebar.overviewFilter')}
          clearLabel={t('shell.agents.clearFilter')}
          onCleared={() => searchInputRef.current?.focus()}
          onKeyDown={(e) => {
            if (e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
            if (e.key === 'ArrowDown') {
              if (listWindow.enabled) { e.preventDefault(); listWindow.focusIndex(entries.findIndex(row => row.card)); return }
              const first = rovingContainerRef.current?.querySelector<HTMLButtonElement>('.nav-item-main.nav-open:not(:disabled)')
              if (first) { e.preventDefault(); first.focus() }
            } else if (e.key === 'Enter' && remoteSearch.result?.total === 1 && !remoteSearch.loading && !remoteSearch.error && singleMatchId !== undefined) {
              e.preventDefault()
              openConversation(singleMatchId)
            } else if (e.key === 'Escape') {
              e.preventDefault(); e.stopPropagation()
              if (search || profileId || activeScope) resetFilters()
              else toggleFilters()
            }
          }}
        />
      )}

      {filterOpen && !scopeIssue && directoryIssue?.status === 'error' && <Button size="sm" variant="inline" onClick={directoryIssue.retry}>
        {t('shell.sidebar.retryProjects')}
      </Button>}
      <div className="sidebar-working-set-scroll" key={scopeKey} ref={rovingContainerRef} onScroll={event => {
        const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
        if (scrollTop > 0 && scrollHeight - scrollTop - clientHeight < 120 && !remoteSearch.error) remoteSearch.loadMore()
      }}>
        {scopeIssue || (activeScope && (membership.pending || membership.error)) ? <ConversationScopeStatus issue={scopeIssue ?? (membership.error ? { status: 'error', retry: membership.retry } : { status: 'loading' })} onClear={() => setSelectedScope('')} /> : !dataReady && !remoteSearch.error ? (
          <LoadingState label={t('shell.overview.loading')} iconSize={12} className="sidebar-search-empty" />
        ) : (
          <WorkingSetList
            className="sidebar-overview-sections"
            itemSelector={SIDEBAR_WORKING_SET_ROVING_SELECTOR}
            rowSelector={SIDEBAR_WORKING_SET_ROW_SELECTOR}
            rowActionSelector={SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR}
            onKeyDown={event => { listWindow.onKeyDown(event); handleSidebarNavKeys(event) }}
          >
            {listWindow.enabled ? (
              <VirtualRows count={entries.length} threshold={0} scrollRef={rovingContainerRef} apiRef={listWindow.apiRef}
                getKey={listWindow.getKey} pinnedIndices={retained} anchorKey={`${scopeKey}:${filterKey}`}
                gap={2} estimateSize={estimateRow} renderRow={renderEntry} />
            ) : cardGroups.map(group => renderSection(group, <WorkingSetList className="sidebar-overview-list" keyboardNav={false}>
              {!activeCollapsedKeys.has(group.key) && group.cards.map(renderCard)}
            </WorkingSetList>))}
            {remoteSearch.error ? <EmptyState compact className="sidebar-search-empty" title={remoteSearch.error}
              action={<Button size="sm" variant="inline" onClick={remoteSearch.retry}>{t('common.retry')}</Button>} />
              : remoteSearch.loading ? <LoadingState label={t('shell.overview.loading')} iconSize={12} className="sidebar-search-empty" />
                : remoteSearch.hasMore ? <Button size="sm" variant="inline" onClick={remoteSearch.loadMore}>{t('shell.sidebar.loadMoreConversations')}</Button>
                  : !cardGroups.length && (filtersActive
              ? <EmptyState compact className="sidebar-search-empty" title={t('shell.overview.emptyFiltered')}
                  action={<Button size="sm" variant="inline" onClick={resetFilters}>{t('shell.agents.clearFilter')}</Button>} />
              : !workingSet.totalRootCount && <EmptyState compact className="sidebar-overview-empty" title={t('shell.sidebar.overviewEmpty')} />)}
          </WorkingSetList>
        )}
      </div>
    </>
  )
  return <ConversationRowMenuHost roots={renderedRoots} sidebar>
    <div className="sidebar-group sidebar-overview-group">
      {topicActions}
      {list}
      {dataReady && (
        <button type="button" className="sidebar-view-all-btn" data-complete={complete || undefined} onClick={openOverview}>
          <span>{t('shell.scope.all')}</span>
          <HelmxIcon name="chevron-right" size={13} />
        </button>
      )}
    </div>
  </ConversationRowMenuHost>
}
