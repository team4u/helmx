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
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  isImeComposingEvent,
  Kbd,
  LoadingState,
  SearchBox,
  Tooltip,
  useContextMenuTrigger,
  usePersistedState,
  VirtualRows,
  WorkingSetActionBar,
  WorkingSetControlRow,
  WorkingSetList,
  WorkingSetRow,
  WorkingSetSection,
  useModelDisplay,
} from '@helmx/ui'
import type { ConversationDetail, ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { ConversationPreviewCard, ConversationPreviewRow } from '../conversation/ConversationPreviewCard.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import { usePrimaryPaneTarget } from '../lib/command-focus.js'
import { activeTargetForPanel } from '../lib/panel-focus.js'
import { useAuthConnection, useHelmxExternalStore, useHelmxSelector, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import {
  buildConversationDescendantModel,
  buildConversationTreeItemModel,
  buildOverviewCards,
  buildSidebarGroupedWorkingSet,
  hasConversationRowActions,
  projectViewedOverviewCards,
  resolveSidebarOverviewDescendants,
  resolveSidebarOverviewPrimaryTarget,
  type OverviewCard,
  type OverviewDescendant,
  type SidebarWorkingSetGroup,
  type SidebarOverviewDescendantsSlice,
} from '../overview/overview-model.js'
import { ConversationItemHeadMeta, ConversationUpdatedTime } from '../ui/ConversationItemPrimitives.js'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import { ConversationRowActionsMenu, type RowMenuPrependItem } from '../ui/ConversationRowActionsMenu.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { executeSingleArchiveWithUndo } from './archive-ops.js'
import { SidebarGroupMainSetup } from './SidebarGroupMainSetup.js'
import { useSidebarWindow } from './use-sidebar-window.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import { ElapsedTimer } from './ElapsedTimer.js'
import { hasActiveTextSelection, hasBlockingOverlay } from './mobile-drawer-gesture.js'
import { conversationRootFilter, type ConversationDirectory } from '../overview/conversation-groups.js'
import { sidebarOverviewTarget, type SidebarScope } from '../overview/sidebar-conversation-groups.js'
import { useConversationTracking } from '../overview/use-conversation-tracking.js'
import { useSidebarPosition } from './use-sidebar-navigation.js'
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
  type RowSwipeDirection,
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
  buildAgentStandings,
  buildConversationHoverPreview,
  orderNewTopicCandidates,
  getConversationPresence,
  isConversationArchivable,
  isConversationPinnable,
  isConversationRenamable,
  isPinnedOpenClickEvent,
  isSplitOpenClickEvent,
  presenceNavClassSuffix,
  resolveLocateConversationTarget,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  type SidebarStoreView,
} from './sidebar-model.js'
import { parsePositiveIntArray, useCollapsibleGroups } from './use-collapsible-groups.js'

export interface SidebarConversationListProps {
  store: SidebarStoreView
  background: ConversationBackgroundIndex
  viewedConversationIds: ReadonlySet<number>
  onNavigate?: () => void
}

interface SidebarRowContext {
  readConversationCache: (id: number) => { detail?: ConversationDetail; live?: ConversationLive }
  onTitleDraftChange: (next: string) => void
  onStartRename: (conv: ConversationSummary) => void
  onCommitRename: (conv: ConversationSummary) => void
  onCancelRename: (convId: number) => void
  onSwipeArchive: (conv: ConversationSummary) => Promise<void>
  onSwipeTogglePin: (conv: ConversationSummary) => Promise<void>
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenPinnedNoClose: (conversationId: number) => void
  splitLabel: string
  onOpenSplit: (conversationId: number) => void
  onToggleExpanded: (rootConversationId: number) => void
}

const EMPTY_DESCENDANTS: ReadonlyArray<OverviewDescendant> = []
const EMPTY_VIEWED_IDS: ReadonlySet<number> = new Set()
const EMPTY_EXPANDED_IDS: number[] = []
const EMPTY_EXPANDED_ID_SET: ReadonlySet<number> = new Set()

function makeConversationRowHandlers(opts: {
  renaming: boolean
  renamable: boolean
  openConversationId: number
  shouldSuppressClick: () => boolean
  ctx: SidebarRowContext
  onStartRename: () => void
}) {
  const { renaming, renamable, openConversationId, shouldSuppressClick, ctx, onStartRename } = opts
  const activate = (e: MouseEvent): void => {
    if (renaming || shouldSuppressClick()) { e.preventDefault(); e.stopPropagation(); return }
    if (isSplitOpenClickEvent(e)) { e.preventDefault(); ctx.onOpenSplit(openConversationId); return }
    const pinned = isPinnedOpenClickEvent(e)
    if (pinned) e.preventDefault()
    ctx.onOpenConversation(openConversationId, pinned ? { pinned: true } : undefined)
  }
  const handleDoubleClick = (): void => {
    if (renaming) return
    ctx.onOpenPinnedNoClose(openConversationId)
    if (renamable) onStartRename()
  }
  const openPinned = (): void => { if (!renaming) ctx.onOpenConversation(openConversationId, { pinned: true }) }
  const skip = (e: MouseEvent<HTMLDivElement>) => shouldSkipNavRowClick(e.target, e.currentTarget)

  return {
    rowHandlers: {
      onClick: (e: MouseEvent<HTMLDivElement>) => {
        if (renaming || shouldSuppressClick()) { e.preventDefault(); e.stopPropagation(); return }
        if (!skip(e)) activate(e)
      },
      onDoubleClick: (e: MouseEvent<HTMLDivElement>) => { if (!renaming && !skip(e)) handleDoubleClick() },
      onMouseDown: (e: MouseEvent<HTMLDivElement>) => { if (!renaming && e.button === 1 && !skip(e)) e.preventDefault() },
      onAuxClick: (e: MouseEvent<HTMLDivElement>) => { if (!renaming && e.button === 1 && !skip(e)) { e.preventDefault(); openPinned() } },
    },
    buttonHandlers: {
      onClick: activate,
      onDoubleClick: (e: MouseEvent<HTMLButtonElement>) => { e.stopPropagation(); handleDoubleClick() },
      onMouseDown: (e: MouseEvent<HTMLButtonElement>) => { if (!renaming && e.button === 1) e.preventDefault() },
      onAuxClick: (e: MouseEvent<HTMLButtonElement>) => { if (!renaming && e.button === 1) { e.preventDefault(); openPinned() } },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (renaming || isImeComposingEvent(e)) return
        if (isModEnter(e)) { e.preventDefault(); e.stopPropagation(); ctx.onOpenSplit(openConversationId); return }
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
  titleDraft, pending, ariaLabel, onDraftChange, onCommit, onCancel,
}: {
  titleDraft: string; pending: boolean; ariaLabel: string; onDraftChange: (next: string) => void; onCommit: () => void; onCancel: () => void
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
      value={titleDraft}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => onDraftChange(e.target.value)}
      onKeyDown={(e) => {
        if (isImeComposingEvent(e)) return
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onCommit() }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelledRef.current = true; onCancel() }
      }}
      onBlur={() => { if (cancelledRef.current) { cancelledRef.current = false; return } onCommit() }}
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
  const facts = [preview.profileLabel, preview.nodeLabel, preview.turnsText, preview.subCountText].filter(Boolean)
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

const SidebarWorkingSetDescendantRow = memo(function SidebarWorkingSetDescendantRow({
  descendant, navigation, viewedConversationIds, ctx, renaming, titleDraft, renamePending, located,
}: {
  descendant: OverviewDescendant
  navigation: Parameters<typeof getConversationPresence>[0]
  viewedConversationIds: ReadonlySet<number>
  ctx: SidebarRowContext
  renaming: boolean
  titleDraft: string
  renamePending: boolean
  located: boolean
}): ReactNode {
  const { t } = useWebLocale()
  const presence = getConversationPresence(navigation, descendant.conv.id)
  const { titleText, anchor: chipAnchor, status } = buildConversationDescendantModel(descendant, viewedConversationIds, t)
  const renamable = isConversationRenamable(descendant.conv)
  const subtreeCount = descendant.subtreeDescendantCount ?? 0
  const descSignals = [
    (descendant.subtreeErrorCount ?? 0) > 0 ? t('shell.sidebar.overviewSubtreeError', { count: descendant.subtreeErrorCount ?? 0 }) : '',
    (descendant.subtreeWaitingCount ?? 0) > 0 ? t('shell.sidebar.overviewSubtreeWaiting', { count: descendant.subtreeWaitingCount ?? 0 }) : '',
  ].filter(Boolean)
  const descBranchLabel = t('shell.sidebar.overviewDirectSubBadge', { count: subtreeCount })
  const descMetaTitle = descSignals.length > 0 ? `${descBranchLabel} · ${descSignals.join(' · ')}` : descBranchLabel

  const { rowHandlers, buttonHandlers } = makeConversationRowHandlers({
    renaming, renamable,
    openConversationId: descendant.conv.id, shouldSuppressClick: () => false, ctx, onStartRename: () => ctx.onStartRename(descendant.conv),
  })
  const hasActions = hasConversationRowActions({ conversation: descendant.conv, enableDelete: true, prependItemsCount: 1 })
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: renaming || !hasActions })
  const prependItems: RowMenuPrependItem[] = [{
    key: 'open-split', icon: 'panel-right', label: ctx.splitLabel,
    shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>, onSelect: () => ctx.onOpenSplit(descendant.conv.id),
  }]

  return (
    <div
      data-conversation-id={descendant.conv.id}
      data-located={located ? 'true' : undefined}
      className={`nav-item nav-item-sub sidebar-overview-descendant${presenceNavClassSuffix(presence)}${renaming ? ' is-renaming' : ''}${located ? ' is-located' : ''}`}
      {...rowHandlers}
      {...contextMenu.triggerProps}
    >
      {renaming ? (
        <InlineTitleInput
          titleDraft={titleDraft}
          pending={renamePending}
          ariaLabel={t('common.rename')}
          onDraftChange={ctx.onTitleDraftChange}
          onCommit={() => ctx.onCommitRename(descendant.conv)}
          onCancel={() => ctx.onCancelRename(descendant.conv.id)}
        />
      ) : (
        <button
          type="button"
          className="nav-item-main nav-open"
          {...buttonHandlers}
          aria-current={presence.active ? 'page' : undefined}
          title={titleText}
        >
          <span className="nav-item-label">{titleText}</span>
        </button>
      )}
      <ConversationItemHeadMeta
        className="nav-item-meta sidebar-overview-head-meta"
        actionsOnlyClassName="sidebar-overview-head-meta-actions-only"
        statusSlotClassName="sidebar-status-slot"
        actionsClassName="nav-item-row-actions"
        leading={
          subtreeCount > 0 || chipAnchor !== undefined ? (
            <>
              {subtreeCount > 0 && (
                <span className={`sidebar-overview-desc-children tabular-nums${(descendant.subtreeActiveCount ?? 0) > 0 ? ' is-active' : ''}`} title={descMetaTitle}>
                  <HelmxIcon name="git-branch" size={9} /> {subtreeCount}
                </span>
              )}
              {chipAnchor && (
                <ElapsedTimer since={chipAnchor.since} className={`sidebar-overview-desc-time mono tabular-nums${chipAnchor.kind === 'waiting' ? ' is-warn' : ''}`} />
              )}
            </>
          ) : undefined
        }
        status={status}
        actions={
          renaming ? null : (
            <ConversationRowActionsMenu
              conversation={descendant.conv}
              enableDelete
              prependItems={prependItems}
              onRequestRename={renamable ? () => ctx.onStartRename(descendant.conv) : undefined}
              triggerTabIndex={-1}
              contextMenu={contextMenu.menuProps}
            />
          )
        }
      />
    </div>
  )
})

const SidebarWorkingSetTreeItem = memo(function SidebarWorkingSetTreeItem({
  card, main, tracking, visibleDescendants, descendantNavigation, viewedConversationIds, active, split, navClassSuffix, branchActive,
  expanded, ctx, profileAmbiguous = false,
  renamingId, titleDraft, renamePending, locatedConversationId,
}: {
  card: OverviewCard
  main: boolean
  tracking?: 'open' | 'resolved'
  visibleDescendants: ReadonlyArray<OverviewDescendant>
  descendantNavigation?: Parameters<typeof getConversationPresence>[0]
  viewedConversationIds: ReadonlySet<number>
  active: boolean
  split: boolean
  navClassSuffix: string
  branchActive: boolean
  expanded: boolean
  ctx: SidebarRowContext
  /** 当前列表里是否同时存在多个角色；只有一个角色时角色名可由上下文推导，行内不再重复。 */
  profileAmbiguous?: boolean
  renamingId: number | null
  titleDraft: string
  renamePending: boolean
  locatedConversationId: number | null
}): ReactNode {
  const { t, locale } = useWebLocale()
  const { titleText, errorText, remoteNodeId, waitingSince, runningSince, status } = buildConversationTreeItemModel(card, viewedConversationIds, t)
  const primaryTargetId = resolveSidebarOverviewPrimaryTarget(card, visibleDescendants)

  const isRenamingRoot = renamingId === card.root.id
  const isLocatedRoot = locatedConversationId === card.root.id
  const renamableRoot = isConversationRenamable(card.root)
  const canSwipeArchive = isConversationArchivable(card.root)
  const canSwipePin = isConversationPinnable(card.root)
  const swipeEnabled = !isRenamingRoot && (canSwipeArchive || canSwipePin)

  const [hoverPreviewOpen, setHoverPreviewOpen] = useState(false)
  const [swipeUi, setSwipeUi] = useState<{ direction: RowSwipeDirection; offsetPx: number; pastThreshold: boolean } | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const gestureRef = useRef<RowTouchGestureSession | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressClickUntilRef = useRef(0)

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) { clearTimeout(longPressTimerRef.current); longPressTimerRef.current = null }
  }, [])
  useEffect(() => () => clearLongPress(), [clearLongPress])

  const hasActions = hasConversationRowActions({ conversation: card.root, enableDelete: true, prependItemsCount: 1 })
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: isRenamingRoot || !hasActions })
  const shouldSuppressClick = useCallback(() => Date.now() < suppressClickUntilRef.current, [])

  const handleTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    clearLongPress()
    gestureRef.current = null
    if (isRenamingRoot || event.touches.length !== 1) return
    const rowEl = rowRef.current
    const touch = event.touches[0]
    if (!rowEl || !touch || hasBlockingOverlay(rowEl.ownerDocument)) return
    if (event.target instanceof Element && event.target.closest('input, textarea, .nav-item-row-actions, .sidebar-overview-desc-toggle')) return
    const win = rowEl.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const session = beginRowTouchGesture({
      x: touch.clientX, y: touch.clientY, timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
      viewportWidth: win?.innerWidth ?? rowEl.clientWidth,
      rowWidth: rowEl.getBoundingClientRect().width || rowEl.clientWidth || 260,
      canSwipeLeft: canSwipeArchive, canSwipeRight: canSwipePin, canLongPress: hasActions,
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
  }, [isRenamingRoot, canSwipeArchive, canSwipePin, hasActions, clearLongPress, contextMenu])

  const handleTouchMove = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const current = gestureRef.current
    if (!current) return
    const touch = event.touches.length === 1 ? event.touches[0] : undefined
    if (!touch) { clearLongPress(); gestureRef.current = null; setSwipeUi(null); return }
    const next = moveRowTouchGesture(current, { x: touch.clientX, y: touch.clientY })
    gestureRef.current = next
    if (next.movedPastLongPressTolerance) clearLongPress()
    if (next.phase === 'locked' && next.direction !== null) {
      setHoverPreviewOpen(false)
      setSwipeUi({ direction: next.direction, offsetPx: next.offsetPx, pastThreshold: isRowSwipePastThreshold(next.offsetPx, next.rowWidth) })
    } else setSwipeUi(null)
  }, [clearLongPress])

  const handleTouchEnd = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    clearLongPress()
    const active = gestureRef.current
    gestureRef.current = null
    setSwipeUi(null)
    if (!active) return
    if (active.phase === 'long-pressed') { suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS; return }
    const touch = event.changedTouches[0]
    const win = rowRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const action = endRowTouchGesture(active, { x: touch?.clientX ?? active.lastX, y: touch?.clientY ?? active.lastY, hasNonCollapsedSelection: hasActiveTextSelection(win) })
    if (!action) return
    suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
    if (action === 'archive') void ctx.onSwipeArchive(card.root)
    else if (action === 'toggle-pin') void ctx.onSwipeTogglePin(card.root)
  }, [clearLongPress, ctx, card.root])

  const handleTouchCancel = useCallback(() => { clearLongPress(); gestureRef.current = null; setSwipeUi(null) }, [clearLongPress])

  // 角色名仅在分组或上下文无法推导时显示；本机节点从不显示，远程节点与异常/等待在任何状态下都保留
  const leadingParts: ReactNode[] = []
  if (profileAmbiguous && card.profileLabel && card.profileLabel.trim() !== titleText.trim()) {
    leadingParts.push(<span key="profile" className="sidebar-overview-meta-profile" title={card.profileLabel}>{card.profileLabel}</span>)
  }
  if (remoteNodeId !== null) {
    leadingParts.push(<span key="node" className="sidebar-overview-meta-node mono" title={t('shell.node.title', { id: remoteNodeId })}>@{remoteNodeId}</span>)
  }
  const trailingParts: ReactNode[] = []
  let statusSummaryText = ''
  if (card.bucket === 'needs_attention') {
    if (!card.hasWaiting && !card.hasError) {
      statusSummaryText = t('status.needsAttention')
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
    statusSummaryText = card.root.status === 'working' ? t('status.running') : (card.summaryText || t('status.running'))
    // The sidebar stays quiet: the status light, elapsed time and attention facts are stable; live activity reads in the tray, overview and conversation.
    if (card.root.status !== 'working' && card.summaryText && (card.backgroundActive || visibleDescendants.length === 0)) {
      trailingParts.push(<span key="summary" className="sidebar-overview-meta-summary" title={card.summaryText}>{card.summaryText}</span>)
    }
  } else {
    statusSummaryText = card.bucket === 'unread_done' ? t('shell.overview.sectionUnread') : t('status.idle')
  }

  const showDescendantToggle = card.directDescendants.length > 0
  const activeDescCount = card.activeDescendantCount
  const descToggleLabel = activeDescCount > 0
    ? t('shell.sidebar.overviewSubBadgeWithActivity', { active: activeDescCount, total: card.descendants.length })
    : t('shell.sidebar.overviewSubBadge', { count: card.descendants.length })
  const subtreeSignals = [card.hasError ? t('shell.overview.hasError') : '', card.hasWaiting ? t('shell.overview.waitingForYou') : ''].filter(Boolean)
  const showUpdatedTime = !showDescendantToggle && (card.bucket === 'quiet' || card.bucket === 'unread_done') && card.root.updatedAt > 0
  const runningTimer = card.bucket === 'running' && runningSince !== undefined
    ? <ElapsedTimer since={runningSince} className="sidebar-overview-meta-time mono tabular-nums" /> : undefined
  const trailingNode: ReactNode = showUpdatedTime || showDescendantToggle || runningTimer !== undefined ? (
    <>
      {runningTimer}
      {showUpdatedTime && <ConversationUpdatedTime updatedAt={card.root.updatedAt} />}
      {showDescendantToggle && (
        <Tooltip content={subtreeSignals.length > 0 ? `${descToggleLabel} · ${subtreeSignals.join(' · ')}` : descToggleLabel} side="top">
          <button
            type="button"
            tabIndex={-1}
            className={`sidebar-overview-desc-toggle tabular-nums${expanded ? ' is-expanded' : ''}${card.hasError ? ' is-error' : card.hasWaiting ? ' is-warn' : activeDescCount > 0 ? ' is-active' : ''}`}
            aria-expanded={expanded}
            aria-label={descToggleLabel}
            onClick={(e) => { e.stopPropagation(); ctx.onToggleExpanded(card.root.id) }}
          >
            <HelmxIcon name="git-branch" size={10} />
            <span>{String(card.descendants.length)}</span>
          </button>
        </Tooltip>
      )}
    </>
  ) : undefined
  // 空闲且无需补充信息（无角色、远程节点、等待、异常、活跃摘要）时单行：更新时间与子会话折叠挪到标题行
  const singleLine = leadingParts.length === 0 && runningTimer === undefined && trailingParts.length === 0
  const headLeadingNode = singleLine ? trailingNode : undefined

  const { rowHandlers, buttonHandlers } = makeConversationRowHandlers({
    renaming: isRenamingRoot, renamable: renamableRoot,
    openConversationId: primaryTargetId, shouldSuppressClick, ctx, onStartRename: () => ctx.onStartRename(card.root),
  })
  const prependItems: RowMenuPrependItem[] = [{
    key: 'open-split', icon: 'panel-right', label: ctx.splitLabel,
    shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>, onSelect: () => ctx.onOpenSplit(card.targetConversationId),
  }]
  const isHeadActionsOnly = !status.hasLight && headLeadingNode === undefined && !isRenamingRoot
  const previewDisabled = isRenamingRoot || contextMenu.open || swipeUi !== null

  return (
    <div className="sidebar-overview-tree">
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
              className={`sidebar-swipe-backdrop sidebar-swipe-${swipeUi.direction}${swipeUi.pastThreshold ? ' is-ready' : ''}`}
              data-swipe-threshold={resolveRowSwipeCommitThreshold(260)}
              aria-hidden="true"
            >
              <span className="sidebar-swipe-cue">
                <HelmxIcon name={swipeUi.direction === 'left' ? 'archive' : card.root.pinned ? 'pin-off' : 'pin'} size={13} />
                <span>
                  {swipeUi.direction === 'left'
                    ? t(swipeUi.pastThreshold ? 'shell.sidebar.swipeArchiveRelease' : 'shell.sidebar.swipeArchive')
                    : card.root.pinned
                      ? t(swipeUi.pastThreshold ? 'shell.sidebar.swipeUnpinRelease' : 'shell.sidebar.swipeUnpin')
                      : t(swipeUi.pastThreshold ? 'shell.sidebar.swipePinRelease' : 'shell.sidebar.swipePin')}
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
            className={`nav-item sidebar-overview-item sidebar-overview-item-${card.bucket}${singleLine ? ' sidebar-overview-item-single' : ''}${card.root.pinned ? ' sidebar-overview-item-pinned' : ''}${navClassSuffix}${branchActive ? ' sidebar-overview-item-branch' : ''}${swipeUi !== null ? ' is-swiping' : ''}`}
            style={swipeUi !== null ? { transform: `translate3d(${swipeUi.offsetPx}px, 0, 0)` } : undefined}
            {...rowHandlers}
            {...contextMenu.triggerProps}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
            headClassName="sidebar-overview-head"
            titleSlot={
              isRenamingRoot ? (
                <InlineTitleInput
                  titleDraft={titleDraft}
                  pending={renamePending}
                  ariaLabel={t('common.rename')}
                  onDraftChange={ctx.onTitleDraftChange}
                  onCommit={() => ctx.onCommitRename(card.root)}
                  onCancel={() => ctx.onCancelRename(card.root.id)}
                />
              ) : undefined
            }
            title={titleText}
            titleLeading={<>
              {main && <Badge tone="accent" className="shrink-0"><HelmxIcon name="star" size={11} aria-hidden="true" />{locale === 'zh-CN' ? '主会话' : 'Main'}</Badge>}
              {tracking && <span className="sidebar-tracking" title={t(tracking === 'open' ? 'shell.sidebar.following' : 'shell.sidebar.resolved')}>
                <HelmxIcon name={tracking === 'open' ? 'bookmark-plus' : 'check-circle'} size={12} />
              </span>}
              {card.root.pinned && <HelmxIcon name="pin" size={11} className="sidebar-pin-indicator" aria-hidden="true" />}
            </>}
            triggerClassName="nav-item-main nav-open sidebar-overview-open"
            titleClassName="nav-item-label"
            triggerProps={{
              ...buttonHandlers,
              'aria-current': active ? 'page' : undefined,
              title: titleText,
            }}
            headLeading={headLeadingNode}
            headMetaClassName={isHeadActionsOnly ? 'nav-item-meta sidebar-overview-head-meta sidebar-overview-head-meta-actions-only' : 'nav-item-meta sidebar-overview-head-meta'}
            statusSlotClassName="sidebar-status-slot"
            status={status.hasLight ? <ConversationStatusLight conv={status.conv} background={status.background} aggregate={status.aggregate} showDone={status.showDone} /> : undefined}
            actionsClassName="nav-item-row-actions"
            actions={
              isRenamingRoot ? undefined : (
                <ConversationRowActionsMenu
                  conversation={card.root}
                  enableDelete
                  prependItems={prependItems}
                  onRequestRename={renamableRoot ? () => ctx.onStartRename(card.root) : undefined}
                  triggerTabIndex={-1}
                  contextMenu={contextMenu.menuProps}
                />
              )
            }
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

      {descendantNavigation !== undefined && (
        <div className="sidebar-overview-descendants">
          {visibleDescendants.map((descendant) => (
            <SidebarWorkingSetDescendantRow
              key={descendant.conv.id}
              descendant={descendant}
              navigation={descendantNavigation}
              viewedConversationIds={viewedConversationIds}
              ctx={ctx}
              renaming={renamingId === descendant.conv.id}
              titleDraft={titleDraft}
              renamePending={renamePending}
              located={locatedConversationId === descendant.conv.id}
            />
          ))}
        </div>
      )}
    </div>
  )
})

interface ConversationRow {
  key: string | number
  group: SidebarWorkingSetGroup
  card?: OverviewCard
  descendant?: OverviewDescendant
}

const NO_DIRECTORIES: readonly ConversationDirectory[] = []

export function SidebarConversationList({ store, background, viewedConversationIds, onNavigate, scopeKey = 'all', scope, followPrimary, directories = NO_DIRECTORIES }: SidebarConversationListProps & {
  scopeKey?: string
  followPrimary?: boolean
  scope?: SidebarScope
  directories?: readonly ConversationDirectory[]
}): ReactNode {
  const { t } = useWebLocale()
  const { sseConnected } = useAuthConnection()
  const { assetsLoaded } = useProfilesSlice()
  const { openRightConversation, setSidebarWorkingSet } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const sectionIdPrefix = useId()
  const rovingContainerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)

  const [search, setSearch] = usePersistedState('sidebar-filter', '', { scopeKey, tier: 'session', parse: v => typeof v === 'string' ? v : undefined })
  const [searchOpen, setSearchOpen] = useState(false)
  const { tracking, attention } = useConversationTracking(directories, scope)
  const [expandedCardIdList, setExpandedCardIdList] = usePersistedState<number[]>('sidebar-expanded-trees', EMPTY_EXPANDED_IDS, { tier: 'session', scopeKey, parse: parsePositiveIntArray })
  const expandedCardIds = useMemo<ReadonlySet<number>>(() => (expandedCardIdList.length === 0 ? EMPTY_EXPANDED_ID_SET : new Set(expandedCardIdList)), [expandedCardIdList])

  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [titleDraft, setTitleDraft] = useState('')
  const [renamePendingId, setRenamePendingId] = useState<number | null>(null)
  const titleDraftRef = useRef('')
  titleDraftRef.current = titleDraft
  const renamingIdRef = useRef(renamingId)
  renamingIdRef.current = renamingId

  const [heldUnreadIds, setHeldUnreadIds] = useState<ReadonlySet<number>>(() => new Set())
  const heldUnreadTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const [locatedConversationId, setLocatedConversationId] = useState<number | null>(null)
  const [pendingLocate, setPendingLocate] = useState<number | null>(null)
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
      setHeldUnreadIds((prev) => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next })
    }, 750))
  }, [externalStore])

  const effectiveConversations = useMemo(
    () => (heldUnreadIds.size === 0 ? store.conversations : store.conversations.map((c) => (heldUnreadIds.has(c.id) && !c.unread ? { ...c, unread: true } : c))),
    [store.conversations, heldUnreadIds],
  )
  const effectiveViewedIds = useMemo(() => {
    if (heldUnreadIds.size === 0 && renamingId === null) return viewedConversationIds
    let changed = false
    const next = new Set(viewedConversationIds)
    for (const id of heldUnreadIds) if (next.delete(id)) changed = true
    if (renamingId !== null && next.delete(renamingId)) changed = true
    return changed ? next : viewedConversationIds
  }, [viewedConversationIds, heldUnreadIds, renamingId])

  const filterOpen = searchOpen || search !== ''
  useEffect(() => { if (searchOpen) searchInputRef.current?.focus() }, [searchOpen])

  const reading = useHelmxSelector(state => state.readingPaneTarget)
  const primary = usePrimaryPaneTarget(store.primaryTarget)
  const navigation = reading ? { primaryTarget: reading, rightTarget: null, rightOpen: false, focusedPanel: 'primary' as const }
    : { primaryTarget: primary, rightTarget: store.rightTarget, rightOpen: store.rightOpen, focusedPanel: store.focusedPanel }
  const activeConversationIds = useMemo(() => activeConversationIdsOf(navigation), [navigation.primaryTarget, navigation.rightTarget])
  const focusedTarget = activeTargetForPanel(navigation.primaryTarget, navigation.rightTarget, navigation.focusedPanel, navigation.rightOpen)
  const focusedConversationId = focusedTarget.kind === 'conversation' ? focusedTarget.conversationId : null

  const includeRoot = useMemo(() => conversationRootFilter(scope, directories), [scope, directories])
  const baseCards = useMemo(
    () => buildOverviewCards({ conversations: effectiveConversations, background, profiles: store.profiles, plugins: store.plugins, t, includeRoot, attention }),
    [effectiveConversations, background, store.profiles, store.plugins, t, includeRoot, attention],
  )
  const allCards = useMemo(() => projectViewedOverviewCards(baseCards, effectiveViewedIds), [baseCards, effectiveViewedIds])
  // 仅一个角色时角色名可由上下文推导，行内不再重复显示
  const profileAmbiguous = useMemo(() => new Set(allCards.filter((c) => !c.automated).map((c) => c.root.profileId)).size > 1, [allCards])
  const standingsInput = useMemo(
    () => ({ profiles: store.profiles, conversations: store.conversations, plugins: store.plugins, sidebarItems: store.groupedUi.sidebarItems, locale: store.locale }),
    [store.profiles, store.conversations, store.plugins, store.groupedUi.sidebarItems, store.locale],
  )
  const agentStandings = useMemo(() => buildAgentStandings(standingsInput), [standingsInput])
  const lastCreatedProfileId = useLastCreatedProfileId()
  const newTopicCandidates = useMemo(() => orderNewTopicCandidates(agentStandings, lastCreatedProfileId), [agentStandings, lastCreatedProfileId])
  const { activeCollapsedKeys, toggleGroupCollapsed, normalizedQuery } = useCollapsibleGroups(search, { persistKey: 'sidebar-collapsed-groups', scopeKey, tier: 'local' })
  const mainConversationId = scope?.group.mainConversationId
  const workingSet = useMemo(() => buildSidebarGroupedWorkingSet({
    mainConversationId, tracking, directories, cards: allCards, query: search, t,
    retainedIds: renamingId === null ? activeConversationIds : new Set([...activeConversationIds, renamingId]),
  }), [mainConversationId, tracking, directories, allCards, search, t, activeConversationIds, renamingId])
  const cardGroups = workingSet.groups
  const renderedCards = useMemo(() => cardGroups.flatMap(g => activeCollapsedKeys.has(g.key) ? [] : g.cards), [cardGroups, activeCollapsedKeys])
  const renderedRoots = useMemo(() => renderedCards.map(c => c.root), [renderedCards])

  const toggleCardExpanded = useCallback((id: number) => {
    setExpandedCardIdList((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }, [setExpandedCardIdList])

  useEffect(() => { setSidebarWorkingSet(renderedCards.map(c => c.targetConversationId)) }, [renderedCards, setSidebarWorkingSet])
  useEffect(() => () => setSidebarWorkingSet([]), [setSidebarWorkingSet])
  const descendantSlicesByRoot = useMemo(() => {
    const map = new Map<number, SidebarOverviewDescendantsSlice>()
    for (const card of renderedCards) {
      if (card.directDescendants.length === 0) continue
      const slice = resolveSidebarOverviewDescendants({ card, expanded: expandedCardIds.has(card.root.id), activeConversationIds, query: search })
      // Normally only direct branches are listed. A deep link also needs a focusable destination.
      for (const d of card.descendants) if (!d.direct && activeConversationIds.has(d.conv.id)) slice.visible.push(d)
      map.set(card.root.id, slice)
    }
    return map
  }, [renderedCards, expandedCardIds, activeConversationIds, search])

  const entries = useMemo(() => {
    const rows: ConversationRow[] = []
    for (const group of cardGroups) {
      if (group.kind !== 'main') rows.push({ key: group.key, group })
      if (activeCollapsedKeys.has(group.key)) continue
      for (const card of group.cards) {
        rows.push({ key: card.root.id, group, card })
        const slice = descendantSlicesByRoot.get(card.root.id)
        if (slice) for (const descendant of slice.visible) rows.push({ key: descendant.conv.id, group, card, descendant })
      }
    }
    return rows
  }, [cardGroups, activeCollapsedKeys, descendantSlicesByRoot])
  const listWindow = useSidebarWindow(entries, rovingContainerRef, SIDEBAR_WORKING_SET_ROVING_SELECTOR)
  const retained = useMemo(() => {
    const indices = [listWindow.pendingIndex]
    for (const id of [pendingLocate, renamingId]) if (id !== null) indices.push(entries.findIndex(row => row.key === id))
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
  const openOverview = (scope = scopeKey, query = normalizedQuery) => {
    openTarget(sidebarOverviewTarget(scope, query))
    onNavigate?.()
  }

  const handleStartRename = useCallback((conv: ConversationSummary) => {
    holdUnreadForDoubleClick(conv.id)
    titleDraftRef.current = conv.title
    setRenamingId(conv.id)
    setTitleDraft(conv.title)
  }, [holdUnreadForDoubleClick])

  const handleCommitRename = useCallback(async (conv: ConversationSummary) => {
    if (renamePendingId === conv.id) return
    const next = titleDraftRef.current.trim()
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
      await executeSingleArchiveWithUndo({ conversation: conv, targetArchived: true, getConversation: externalStore?.getConversationSummary, undoHistory: externalStore?.archiveUndoHistory, pushNotice, t })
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
    if (locatedConversationId === null) return
    const timer = setTimeout(() => setLocatedConversationId(null), 900)
    return () => clearTimeout(timer)
  }, [locatedConversationId])

  useEffect(() => {
    if (pendingLocate === null) return
    const row = rovingContainerRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${pendingLocate}"]`)
    if (!row) {
      // Clearing a search restores the saved collapsed sections before locating the row.
      const owner = cardGroups.find(g => g.cards.some(card => card.memberIds.includes(pendingLocate)))
      if (owner && activeCollapsedKeys.has(owner.key)) { toggleGroupCollapsed(owner.key); return }
    } else {
      if (listWindow.apiRef.current) listWindow.apiRef.current.scrollToIndex(entries.findIndex(entry => entry.key === pendingLocate))
      else row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      row.querySelector<HTMLButtonElement>('.nav-open')?.focus({ preventScroll: true })
      setLocatedConversationId(pendingLocate)
    }
    setPendingLocate(null)
  }, [pendingLocate, cardGroups, activeCollapsedKeys, toggleGroupCollapsed, listWindow.apiRef, entries])

  const primaryId = primary.kind === 'conversation' ? primary.conversationId : undefined
  const topicProfile = primary.kind === 'agent' && primary.draftScope?.id === scope?.group.id && primary.draftScope?.pluginId === scope?.directory.pluginId
    ? primary.profileId : primaryId && allCards.some(c => c.memberIds.includes(primaryId)) ? externalStore?.getConversationSummary(primaryId)?.profileId : undefined
  const lastPrimary = useRef(followPrimary ? undefined : primaryId)
  useEffect(() => {
    if (primaryId !== undefined && lastPrimary.current !== primaryId) {
      const row = rovingContainerRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${primaryId}"]`)
      if (row) row.scrollIntoView?.({ block: 'nearest' })
      else listWindow.apiRef.current?.scrollToIndex(entries.findIndex(entry => entry.key === primaryId))
    }
    lastPrimary.current = primaryId
  }, [primaryId, entries, listWindow.apiRef])

  const handleLocateActive = () => {
    const res = resolveLocateConversationTarget({
      activeConversationIds, focusedConversationId, allCards, groups: cardGroups,
      collapsedKeys: activeCollapsedKeys, expandedCardIds, searchActive: workingSet.searchActive, conversations: store.conversations,
    })
    if (res.kind === 'none') return
    if (res.kind === 'archived' || res.kind === 'automated') {
      store.pushNotice({ type: 'notification', level: 'info', title: t(res.kind === 'archived' ? 'shell.sidebar.locateUnavailableArchived' : 'shell.sidebar.locateUnavailableAutomated') })
      return
    }
    if (res.needsClearSearch) { setSearch(''); setSearchOpen(false) }
    if (res.needsUncollapseGroup && res.groupKey) toggleGroupCollapsed(res.groupKey)
    if (res.needsExpandTree) setExpandedCardIdList((prev) => (prev.includes(res.rootId) ? prev : [...prev, res.rootId]))
    setPendingLocate(res.targetId)
  }

  const splitLabel = t(store.primaryTarget.kind === 'group' ? 'shell.sidebar.openInGroup' : 'shell.sidebar.openInRightSplit')
  const rowCtx = useMemo<SidebarRowContext>(() => ({
    readConversationCache,
    onTitleDraftChange: setTitleDraft, onStartRename: handleStartRename, onCommitRename: handleCommitRename,
    onCancelRename: handleCancelRename, onSwipeArchive: handleSwipeArchive, onSwipeTogglePin: handleSwipeTogglePin,
    onOpenConversation: openConversation, onOpenPinnedNoClose: openPinnedNoClose, onOpenSplit: openSplit, splitLabel,
    onToggleExpanded: toggleCardExpanded,
  }), [readConversationCache, handleStartRename, handleCommitRename, handleCancelRename, handleSwipeArchive, handleSwipeTogglePin, openConversation, openPinnedNoClose, openSplit, splitLabel, toggleCardExpanded])

  const dataReady = store.conversations.length > 0 || (assetsLoaded && sseConnected)
  useSidebarPosition(scopeKey, rovingContainerRef, dataReady)
  const showListControls = workingSet.totalRootCount > 0 || filterOpen
  const overviewActive = resolveSidebarTargetPresence(navigation, target => target.kind === 'overview' && target.params?.fixed !== '1').active
  const standbyPresence = resolveSidebarTargetPresence(navigation, (target) => target.kind === 'agent' && target.draftScope?.id === scope?.group.id && target.draftScope?.pluginId === scope?.directory.pluginId)
  const newTopicButtonClass = `sidebar-new-topic-btn${standbyPresence.active ? ' is-active' : standbyPresence.splitSecondary ? ' is-split' : ''}${standbyPresence.focused ? ' nav-item-focused' : ''}`

  const topicActions = (
    <WorkingSetActionBar className="sidebar-topic-actions">
      {!scope && <Button
        size="sm"
        icon="activity"
        aria-label={t('shell.overview.title')}
        aria-current={overviewActive ? 'page' : undefined}
        title={t('shell.overview.title')}
        onClick={() => openOverview('all', '')}
      >
        {t('shell.sidebar.overview')}
      </Button>}
      {!scope?.group.archived && <NewTopicButton profileId={topicProfile} scope={scope} panel="primary" variant="sidebar" className={newTopicButtonClass} candidates={newTopicCandidates} profiles={store.profiles} active={standbyPresence.active} onNavigate={onNavigate} />}
    </WorkingSetActionBar>
  )

  const renderCard = (card: OverviewCard) => {
    const rootPresence = getConversationPresence(navigation, card.root.id)
    const visibleDescendants = descendantSlicesByRoot.get(card.root.id)?.visible ?? EMPTY_DESCENDANTS
    const usesViewedIds = card.root.unread || visibleDescendants.some((descendant) => descendant.conv.unread)
    const branchActive = !rootPresence.active && !rootPresence.splitSecondary && card.descendants.some((descendant) => activeConversationIds.has(descendant.conv.id))
    return (
      <SidebarWorkingSetTreeItem
        key={card.root.id}
        card={card}
        main={card.root.id === mainConversationId}
        tracking={tracking.get(card.root.id)}
        visibleDescendants={visibleDescendants}
        descendantNavigation={!listWindow.enabled && visibleDescendants.length > 0 ? navigation : undefined}
        viewedConversationIds={usesViewedIds ? effectiveViewedIds : EMPTY_VIEWED_IDS}
        active={rootPresence.active}
        split={rootPresence.splitSecondary}
        navClassSuffix={presenceNavClassSuffix(rootPresence)}
        branchActive={branchActive}
        expanded={expandedCardIds.has(card.root.id)}
        ctx={rowCtx}
        profileAmbiguous={profileAmbiguous}
        renamingId={renamingId}
        titleDraft={titleDraft}
        renamePending={renamePendingId !== null && (renamePendingId === card.root.id || card.descendants.some((d) => d.conv.id === renamePendingId))}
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
    const { card, descendant } = entries[index]!
    if (!card) return index ? 34 : 26
    if (descendant) return 26
    return card.bucket === 'needs_attention' || card.bucket === 'running' || profileAmbiguous ||
      (card.root.nodeId && card.root.nodeId !== 'local') ? 48 : 32
  }
  const renderEntry = (index: number) => {
    const { group, card, descendant } = entries[index]!
    if (!card) return renderSection(group)
    if (!descendant) return renderCard(card)
    return <div className="sidebar-overview-descendants">
      <SidebarWorkingSetDescendantRow descendant={descendant} navigation={navigation} viewedConversationIds={effectiveViewedIds}
        ctx={rowCtx}
        renaming={renamingId === descendant.conv.id} titleDraft={titleDraft} renamePending={renamePendingId === descendant.conv.id}
        located={locatedConversationId === descendant.conv.id} />
    </div>
  }

  const list = (
    <div className="sidebar-working-set-scroll" ref={rovingContainerRef}>
      {showListControls && (
        <WorkingSetControlRow
          className="sidebar-working-set-header"
          start={<span className="sidebar-group-header">{t('shell.sidebar.conversations')}</span>}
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
                  onClick={() => { if (filterOpen) { setSearch(''); setSearchOpen(false) } else setSearchOpen(true) }}
                />
              </Tooltip>
              {focusedConversationId !== null && (!directories.length || allCards.some(c => c.memberIds.includes(focusedConversationId))) && (
                <IconButton className="sidebar-header-icon-btn" data-sidebar-action="locate" size="sm" icon="arrow-down-to-line"
                  label={t('shell.sidebar.locateCurrent')} onClick={handleLocateActive} />
              )}
            </>
          }
        />
      )}

      {filterOpen && (
        <SearchBox
          size="sm"
          surface="subtle"
          className="sidebar-search"
          inputClassName="sidebar-search-input"
          inputRef={searchInputRef}
          value={search}
          onChange={setSearch}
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
            } else if (e.key === 'Enter' && workingSet.searchActive) {
              e.preventDefault(); openOverview()
            } else if (e.key === 'Escape') {
              e.preventDefault(); e.stopPropagation()
              if (search) setSearch('')
              else { setSearchOpen(false); filterToggleRef.current?.focus({ preventScroll: true }) }
            }
          }}
        />
      )}

      {!dataReady ? (
        <LoadingState label={t('shell.overview.loading')} iconSize={12} className="sidebar-search-empty" />
      ) : (
        <WorkingSetList
          className="sidebar-overview-sections"
          itemSelector={SIDEBAR_WORKING_SET_ROVING_SELECTOR}
          rowSelector={SIDEBAR_WORKING_SET_ROW_SELECTOR}
          rowActionSelector={SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR}
          onKeyDown={event => { listWindow.onKeyDown(event); handleSidebarNavKeys(event) }}
        >
          {scope && !scope.group.archived && !mainConversationId && !workingSet.searchActive && (
            <SidebarGroupMainSetup scope={scope} onNavigate={onNavigate} />
          )}
          {listWindow.enabled ? (
            <VirtualRows count={entries.length} threshold={0} scrollRef={rovingContainerRef} apiRef={listWindow.apiRef}
              getKey={listWindow.getKey} pinnedIndices={retained} anchorKey={`${scopeKey}:${normalizedQuery}`}
              gap={2} estimateSize={estimateRow} renderRow={renderEntry} />
          ) : cardGroups.map(group => group.kind === 'main'
            ? group.cards.map(renderCard)
            : renderSection(group, <WorkingSetList className="sidebar-overview-list" keyboardNav={false}>
                {!activeCollapsedKeys.has(group.key) && group.cards.map(renderCard)}
              </WorkingSetList>))}
          {!cardGroups.length && (workingSet.searchActive
            ? <EmptyState compact className="sidebar-search-empty" title={t('shell.overview.emptyFiltered')} />
            : !workingSet.totalRootCount && <EmptyState compact className="sidebar-overview-empty" title={t('shell.sidebar.overviewEmpty')} />)}
        </WorkingSetList>
      )}
    </div>
  )
  return <ConversationRowMenuHost roots={renderedRoots}>
    <div className="sidebar-group sidebar-overview-group">
      {topicActions}
      {list}
      {dataReady && (
        <button type="button" className="sidebar-view-all-btn" onClick={() => openOverview()}>
          <span>{t(workingSet.searchActive ? 'shell.sidebar.viewMatchesInOverview' : 'shell.sidebar.viewAll')}</span>
          {workingSet.searchActive ? <Kbd size="sm" desktopOnly>Enter</Kbd> : <HelmxIcon name="chevron-right" size={13} />}
        </button>
      )}
    </div>
  </ConversationRowMenuHost>
}
