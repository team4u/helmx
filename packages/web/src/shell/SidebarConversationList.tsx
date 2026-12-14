/**
 * 侧栏对话空间工作集列表（分组栏动作 + 活跃与近期根会话树）。
 * 身份 / 灯位 / 时间锚 / 勾选口径与 #/overview 共用 overview-model，仅保留侧栏紧凑布局。
 */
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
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
  WorkingSetActionBar,
  WorkingSetControlRow,
  WorkingSetGroupTrigger,
  WorkingSetList,
  WorkingSetRow,
  WorkingSetSection,
} from '@helmx/ui'
import type { ConversationDetail, ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { hasActiveTextSelection, hasBlockingOverlay } from './mobile-drawer-gesture.js'
import { isModEnter } from '../lib/keyboard-modifiers.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import {
  useAuthConnection,
  useHelmxExternalStore,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import {
  batchModeToggleLabel,
  batchToggleLabel,
  buildArchivedOverviewCards,
  buildConversationDescendantModel,
  buildConversationTreeItemModel,
  buildOverviewCards,
  buildSidebarGroupedWorkingSet,
  loadSidebarGroupBy,
  resolveSidebarOverviewDescendants,
  resolveSidebarOverviewPrimaryTarget,
  saveSidebarGroupBy,
  type OverviewCard,
  type OverviewDescendant,
  type SidebarGroupBy,
  type SidebarOverviewDescendantsSlice,
} from '../overview/overview-model.js'
import { hasConversationRowActions } from '../overview/conversation-item-model.js'
import {
  ConversationBatchCheckbox,
  ConversationItemHeadMeta,
  ConversationUpdatedTime,
} from '../ui/ConversationItemPrimitives.js'
import { ConversationRowActionsMenu, type RowMenuPrependItem } from '../ui/ConversationRowActionsMenu.js'
import { ConversationStatusLight } from '../ui/ConversationStatusLight.js'
import { executeSingleArchiveWithUndo } from './archive-ops.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import { ConversationBatchBar } from './ConversationBatchBar.js'
import { ElapsedTimer } from './ElapsedTimer.js'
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
  buildNewTopicCandidates,
  getConversationPresence,
  isConversationArchivable,
  isConversationPinnable,
  isConversationRenamable,
  isPinnedOpenClickEvent,
  isSplitOpenClickEvent,
  openAgentStandby,
  presenceNavClassSuffix,
  resolveLocateConversationTarget,
  resolveShiftRangeIds,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  type SidebarStoreView,
} from './sidebar-model.js'
import { SidebarPaneTag } from './SidebarPrimitives.js'
import { useBulkArchive } from './use-bulk-archive.js'
import { parsePositiveIntArray, useCollapsibleGroups } from './use-collapsible-groups.js'

export interface SidebarConversationListProps {
  store: SidebarStoreView
  background: ConversationBackgroundIndex
  viewedConversationIds: ReadonlySet<number>
  onNavigate?: () => void
}

const EMPTY_DESCENDANT_SLICE: SidebarOverviewDescendantsSlice = Object.freeze({
  visible: [],
  hiddenCount: 0,
  hasCollapsibleQuiet: false,
})
const EMPTY_EXPANDED_IDS: number[] = []
const EMPTY_EXPANDED_ID_SET: ReadonlySet<number> = new Set()

function sameSidebarPresence(a: SidebarStoreView, b: SidebarStoreView): boolean {
  return (
    a.primaryTarget === b.primaryTarget &&
    a.rightTarget === b.rightTarget &&
    a.rightOpen === b.rightOpen &&
    a.focusedPanel === b.focusedPanel
  )
}

function makeConversationRowHandlers(options: {
  batchMode: boolean
  renaming: boolean
  selectable: boolean
  renamable: boolean
  selectConversationId: number
  openConversationId: number
  shouldSuppressClick: () => boolean
  onToggleSelect: (id: number, shiftKey: boolean) => void
  onOpenConversation: (id: number, opts?: { pinned?: boolean }) => void
  onOpenPinnedNoClose: (id: number) => void
  onOpenSplit: (id: number) => void
  onStartRename: () => void
}) {
  const {
    batchMode,
    renaming,
    selectable,
    renamable,
    selectConversationId,
    openConversationId,
    shouldSuppressClick,
    onToggleSelect,
    onOpenConversation,
    onOpenPinnedNoClose,
    onOpenSplit,
    onStartRename,
  } = options

  const activate = (e: MouseEvent): void => {
    if (renaming || shouldSuppressClick()) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (batchMode) {
      e.stopPropagation()
      if (selectable) onToggleSelect(selectConversationId, e.shiftKey)
      return
    }
    if (isSplitOpenClickEvent(e)) {
      e.preventDefault()
      onOpenSplit(openConversationId)
      return
    }
    const pinned = isPinnedOpenClickEvent(e)
    if (pinned) e.preventDefault()
    onOpenConversation(openConversationId, pinned ? { pinned: true } : undefined)
  }
  const handleDoubleClick = (): void => {
    if (batchMode || renaming) return
    onOpenPinnedNoClose(openConversationId)
    if (renamable) onStartRename()
  }
  const openPinned = (): void => {
    if (!batchMode && !renaming) onOpenConversation(openConversationId, { pinned: true })
  }

  return {
    rowHandlers: {
      onClick: (e: MouseEvent<HTMLDivElement>) => {
        if (renaming || shouldSuppressClick()) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        if (batchMode) {
          e.stopPropagation()
          if (!shouldSkipNavRowClick(e.target, e.currentTarget) && selectable) {
            onToggleSelect(selectConversationId, e.shiftKey)
          }
          return
        }
        if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
        activate(e)
      },
      onDoubleClick: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && !renaming && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
          handleDoubleClick()
        }
      },
      onMouseDown: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && !renaming && e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
          e.preventDefault()
        }
      },
      onAuxClick: (e: MouseEvent<HTMLDivElement>) => {
        if (!batchMode && !renaming && e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
          e.preventDefault()
          openPinned()
        }
      },
    },
    buttonHandlers: {
      onClick: activate,
      onDoubleClick: (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        handleDoubleClick()
      },
      onMouseDown: (e: MouseEvent<HTMLButtonElement>) => {
        if (!batchMode && !renaming && e.button === 1) e.preventDefault()
      },
      onAuxClick: (e: MouseEvent<HTMLButtonElement>) => {
        if (!batchMode && !renaming && e.button === 1) {
          e.preventDefault()
          openPinned()
        }
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (batchMode || renaming || isImeComposingEvent(e)) return
        if (isModEnter(e)) {
          e.preventDefault()
          e.stopPropagation()
          onOpenSplit(openConversationId)
          return
        }
        if (
          e.key === 'F2' &&
          renamable &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey
        ) {
          e.preventDefault()
          e.stopPropagation()
          onStartRename()
        }
      },
    },
  }
}

function interleaveMetaSeparators(parts: ReactNode[], prefix: string): ReactNode[] {
  return parts.flatMap((part, index) =>
    index === 0
      ? [part]
      : [
          <span key={`${prefix}-${index}`} className="sidebar-overview-meta-sep" aria-hidden="true">
            ·
          </span>,
          part,
        ],
  )
}

interface InlineTitleInputProps {
  titleDraft: string
  pending: boolean
  ariaLabel: string
  onDraftChange: (next: string) => void
  onCommit: () => void
  onCancel: () => void
}

function InlineTitleInput({
  titleDraft,
  pending,
  ariaLabel,
  onDraftChange,
  onCommit,
  onCancel,
}: InlineTitleInputProps): ReactNode {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const cancelledRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (el === null) return
    el.focus({ preventScroll: true })
    el.select()
  }, [])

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
        if (e.key === 'Enter') {
          e.preventDefault()
          e.stopPropagation()
          onCommit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancelledRef.current = true
          onCancel()
        }
      }}
      onBlur={() => {
        if (cancelledRef.current) {
          cancelledRef.current = false
          return
        }
        onCommit()
      }}
    />
  )
}

function SidebarHoverPreviewContent({
  card,
  statusText,
  readConversationCache,
}: {
  card: OverviewCard
  statusText: string
  readConversationCache: (id: number) => { detail?: ConversationDetail; live?: ConversationLive }
}): ReactNode {
  const { t } = useWebLocale()
  const cached = readConversationCache(card.root.id)
  const preview = buildConversationHoverPreview({
    card,
    statusText,
    detail: cached.detail,
    live: cached.live,
    t,
  })
  const facts = [
    preview.profileLabel,
    preview.nodeLabel,
    preview.turnsText,
    preview.subCountText,
  ].filter((part): part is string => Boolean(part))

  return (
    <div className="sidebar-hover-preview-card">
      <div className="sidebar-hover-preview-head">
        {preview.pinned && <HelmxIcon name="pin" size={11} className="sidebar-hover-preview-pin" />}
        <span className="sidebar-hover-preview-title">{preview.title}</span>
        <span className="sidebar-hover-preview-id mono tabular-nums">{preview.idText}</span>
      </div>
      {preview.statusText !== '' && (
        <div className="sidebar-hover-preview-status">{preview.statusText}</div>
      )}
      {facts.length > 0 && (
        <div className="sidebar-hover-preview-facts tabular-nums">{facts.join(' · ')}</div>
      )}
      {preview.modelText !== '' && (
        <div className="sidebar-hover-preview-row">
          <span className="sidebar-hover-preview-key">{t('shell.sidebar.previewModel')}</span>
          <span className="sidebar-hover-preview-val mono">{preview.modelText}</span>
        </div>
      )}
      {preview.cwd !== '' && (
        <div className="sidebar-hover-preview-row">
          <span className="sidebar-hover-preview-key">{t('shell.sidebar.previewDirectory')}</span>
          <span className="sidebar-hover-preview-val mono">{preview.cwd}</span>
        </div>
      )}
      {preview.snippetText !== '' && (
        <div className="sidebar-hover-preview-snippet">
          <span className="sidebar-hover-preview-key">{t('shell.sidebar.previewLatest')}</span>
          <span>{preview.snippetText}</span>
        </div>
      )}
      {preview.updatedText !== '' && (
        <div className="sidebar-hover-preview-time mono tabular-nums">
          {t('shell.overview.updatedAt', { time: preview.updatedText })}
        </div>
      )}
    </div>
  )
}

interface SidebarWorkingSetTreeItemProps {
  card: OverviewCard
  descendantSlice: SidebarOverviewDescendantsSlice
  expanded: boolean
  store: SidebarStoreView
  viewedConversationIds: ReadonlySet<number>
  hideProfileMeta?: boolean
  hideNodeMeta?: boolean
  batchMode: boolean
  selected: boolean
  renamingId: number | null
  titleDraft: string
  renamePending: boolean
  locatedConversationId: number | null
  readConversationCache: (id: number) => { detail?: ConversationDetail; live?: ConversationLive }
  onTitleDraftChange: (next: string) => void
  onStartRename: (conv: ConversationSummary) => void
  onCommitRename: (conv: ConversationSummary) => void
  onCancelRename: (convId: number) => void
  onSwipeArchive: (conv: ConversationSummary) => Promise<void>
  onSwipeTogglePin: (conv: ConversationSummary) => Promise<void>
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenPinnedNoClose: (conversationId: number) => void
  onOpenSplit: (conversationId: number) => void
  onToggleExpanded: (rootConversationId: number) => void
  onToggleSelect: (conversationId: number, shiftKey?: boolean) => void
}

const SidebarWorkingSetTreeItem = memo(
  function SidebarWorkingSetTreeItem({
    card,
    descendantSlice,
    expanded,
    store,
    viewedConversationIds,
    hideProfileMeta = false,
    hideNodeMeta = false,
    batchMode,
    selected,
    renamingId,
    titleDraft,
    renamePending,
    locatedConversationId,
    readConversationCache,
    onTitleDraftChange,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onSwipeArchive,
    onSwipeTogglePin,
    onOpenConversation,
    onOpenPinnedNoClose,
    onOpenSplit,
    onToggleExpanded,
    onToggleSelect,
  }: SidebarWorkingSetTreeItemProps): ReactNode {
    const { t } = useWebLocale()
    const rootPresence = getConversationPresence(store, card.root.id)
    const hasActiveDescendant = card.descendants.some((d) => {
      const p = getConversationPresence(store, d.conv.id)
      return p.inPrimary || p.inSplit
    })
    const isBranchActive = !rootPresence.active && !rootPresence.splitSecondary && hasActiveDescendant
    const { titleText, errorText, remoteNodeId, waitingSince, runningSince, selectable, status } =
      buildConversationTreeItemModel(card, viewedConversationIds, t)
    const primaryTargetId = resolveSidebarOverviewPrimaryTarget(card, descendantSlice.visible)

    const isRenamingRoot = renamingId === card.root.id
    const isLocatedRoot = locatedConversationId === card.root.id
    const renamableRoot = isConversationRenamable(card.root)
    const canSwipeArchive = isConversationArchivable(card.root)
    const canSwipePin = isConversationPinnable(card.root)
    const swipeEnabled = !batchMode && !isRenamingRoot && (canSwipeArchive || canSwipePin)

    const [hoverPreviewOpen, setHoverPreviewOpen] = useState(false)
    const [swipeUi, setSwipeUi] = useState<{
      direction: RowSwipeDirection
      offsetPx: number
      pastThreshold: boolean
    } | null>(null)

    const rowRef = useRef<HTMLDivElement | null>(null)
    const gestureSessionRef = useRef<RowTouchGestureSession | null>(null)
    const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const suppressClickUntilRef = useRef(0)

    const clearLongPressTimer = useCallback(() => {
      if (longPressTimerRef.current !== null) {
        clearTimeout(longPressTimerRef.current)
        longPressTimerRef.current = null
      }
    }, [])

    useEffect(() => () => clearLongPressTimer(), [clearLongPressTimer])

    const hasActions = hasConversationRowActions({
      conversation: card.root,
      enableDelete: true,
      prependItemsCount: 1,
    })
    const contextMenu = useContextMenuTrigger({
      returnFocusSelector: '.nav-open',
      disabled: batchMode || isRenamingRoot || !hasActions,
    })

    const shouldSuppressClick = useCallback(
      () => Date.now() < suppressClickUntilRef.current,
      [],
    )

    const handleTouchStart = useCallback(
      (event: ReactTouchEvent<HTMLDivElement>) => {
        clearLongPressTimer()
        gestureSessionRef.current = null
        if (batchMode || isRenamingRoot) return
        if (event.touches.length !== 1) return
        const rowEl = rowRef.current
        const touch = event.touches[0]
        if (rowEl === null || touch === undefined) return
        const doc = rowEl.ownerDocument
        if (hasBlockingOverlay(doc)) return
        const target = event.target
        if (
          target instanceof Element &&
          target.closest('input, textarea, .nav-item-row-actions, .sidebar-batch-check, .sidebar-overview-desc-toggle') !== null
        ) {
          return
        }
        const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
        const viewportWidth = win?.innerWidth ?? rowEl.clientWidth
        const rowWidth = rowEl.getBoundingClientRect().width || rowEl.clientWidth || 260
        const session = beginRowTouchGesture({
          x: touch.clientX,
          y: touch.clientY,
          timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
          viewportWidth,
          rowWidth,
          canSwipeLeft: canSwipeArchive,
          canSwipeRight: canSwipePin,
          canLongPress: hasActions,
        })
        if (session === null) return
        gestureSessionRef.current = session
        if (session.canLongPress) {
          const clientX = touch.clientX
          const clientY = touch.clientY
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = null
            const active = gestureSessionRef.current
            if (active === null) return
            const triggered = triggerRowLongPress(active)
            if (triggered === null) return
            gestureSessionRef.current = triggered
            setSwipeUi(null)
            suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
            const syntheticEvent = {
              clientX,
              clientY,
              button: 2,
              shiftKey: false,
              defaultPrevented: false,
              target: rowEl,
              currentTarget: rowEl,
              preventDefault: () => {},
              stopPropagation: () => {},
            } as unknown as MouseEvent<HTMLElement>
            contextMenu.openFor(true, syntheticEvent)
          }, ROW_LONG_PRESS_DELAY_MS)
        }
      },
      [batchMode, isRenamingRoot, canSwipeArchive, canSwipePin, hasActions, clearLongPressTimer, contextMenu],
    )

    const handleTouchMove = useCallback(
      (event: ReactTouchEvent<HTMLDivElement>) => {
        const current = gestureSessionRef.current
        if (current === null) return
        if (event.touches.length !== 1) {
          clearLongPressTimer()
          gestureSessionRef.current = null
          setSwipeUi(null)
          return
        }
        const touch = event.touches[0]
        if (touch === undefined) return
        const next = moveRowTouchGesture(current, { x: touch.clientX, y: touch.clientY })
        gestureSessionRef.current = next
        if (next.movedPastLongPressTolerance) {
          clearLongPressTimer()
        }
        if (next.phase === 'locked' && next.direction !== null) {
          setHoverPreviewOpen(false)
          setSwipeUi({
            direction: next.direction,
            offsetPx: next.offsetPx,
            pastThreshold: isRowSwipePastThreshold(next.offsetPx, next.rowWidth),
          })
        } else {
          setSwipeUi(null)
        }
      },
      [clearLongPressTimer],
    )

    const handleTouchEnd = useCallback(
      (event: ReactTouchEvent<HTMLDivElement>) => {
        clearLongPressTimer()
        const active = gestureSessionRef.current
        gestureSessionRef.current = null
        setSwipeUi(null)
        if (active === null) return
        if (active.phase === 'long-pressed') {
          suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
          return
        }
        const touch = event.changedTouches[0]
        const win = rowRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
        const action = endRowTouchGesture(active, {
          x: touch?.clientX ?? active.lastX,
          y: touch?.clientY ?? active.lastY,
          hasNonCollapsedSelection: hasActiveTextSelection(win),
        })
        if (action === null) return
        suppressClickUntilRef.current = Date.now() + ROW_TOUCH_CLICK_SUPPRESS_MS
        if (action === 'archive') {
          void onSwipeArchive(card.root)
        } else if (action === 'toggle-pin') {
          void onSwipeTogglePin(card.root)
        }
      },
      [clearLongPressTimer, onSwipeArchive, onSwipeTogglePin, card.root],
    )

    const handleTouchCancel = useCallback(() => {
      clearLongPressTimer()
      gestureSessionRef.current = null
      setSwipeUi(null)
    }, [clearLongPressTimer])

    const duplicateProfileTitle =
      card.profileLabel !== '' && card.profileLabel.trim() === titleText.trim()
    const leadingParts: ReactNode[] = []
    if (!hideProfileMeta && !duplicateProfileTitle && card.profileLabel !== '') {
      leadingParts.push(
        <span key="profile" className="sidebar-overview-meta-profile" title={card.profileLabel}>
          {card.profileLabel}
        </span>,
      )
    }

    let runningNode: ReactNode = null
    const trailingParts: ReactNode[] = []
    const pushRemoteNode = () => {
      if (!hideNodeMeta && remoteNodeId !== null) {
        leadingParts.push(
          <span key="node" className="sidebar-overview-meta-node mono" title={t('shell.node.title', { id: remoteNodeId })}>
            @{remoteNodeId}
          </span>,
        )
      }
    }

    let statusSummaryText = ''
    if (card.bucket === 'needs_attention') {
      if (card.hasWaiting) {
        statusSummaryText = t('shell.overview.waitingForYou')
        leadingParts.push(
          <ElapsedTimer
            key="attention"
            since={waitingSince}
            prefixLabel={t('shell.overview.waitingForYou')}
            className="sidebar-overview-meta-warn tabular-nums"
          />,
        )
      }
      if (card.hasError) {
        const errLabel = errorText ? `${t('shell.overview.hasError')} · ${errorText}` : t('shell.overview.hasError')
        statusSummaryText = statusSummaryText ? `${statusSummaryText} · ${errLabel}` : errLabel
        leadingParts.push(
          <span key="attention-err" className="sidebar-overview-meta-err" title={errLabel}>
            {errLabel}
          </span>,
        )
      }
    } else if (card.bucket === 'running') {
      pushRemoteNode()
      const honestSummary =
        card.summaryText !== ''
          ? card.summaryText
          : card.root.status === 'working'
            ? t('shell.status.working')
            : ''
      statusSummaryText = honestSummary || t('shell.status.working')
      if (
        honestSummary !== '' &&
        (card.root.status === 'working' || card.backgroundActive || descendantSlice.visible.length === 0)
      ) {
        trailingParts.push(
          <span key="summary" className="sidebar-overview-meta-summary" title={honestSummary}>
            {honestSummary}
          </span>,
        )
      }
      if (runningSince !== undefined) {
        runningNode = (
          <ElapsedTimer
            since={runningSince}
            className="sidebar-overview-meta-time mono tabular-nums"
            separatorClassName="sidebar-overview-meta-sep"
            leadingSeparator={leadingParts.length > 0}
            trailingSeparator={trailingParts.length > 0}
          />
        )
      }
    } else {
      pushRemoteNode()
      statusSummaryText =
        card.bucket === 'unread_done' ? t('shell.overview.sectionUnread') : t('shell.status.idle')
    }

    const showDescendantToggle = card.directDescendants.length > 0
    const showUpdatedTime =
      !showDescendantToggle &&
      (card.bucket === 'quiet' || card.bucket === 'unread_done') &&
      card.root.updatedAt > 0
    const hasMetaContent = leadingParts.length > 0 || runningNode !== null || trailingParts.length > 0
    const activeDescendantCount = card.activeDescendantCount
    const descToggleLabel =
      activeDescendantCount > 0
        ? t('shell.sidebar.overviewSubBadgeWithActivity', {
            active: activeDescendantCount,
            total: card.descendants.length,
          })
        : t('shell.sidebar.overviewSubBadge', { count: card.descendants.length })
    const subtreeSignals = [
      card.hasError ? t('shell.overview.hasError') : '',
      card.hasWaiting ? t('shell.overview.waitingForYou') : '',
    ].filter(Boolean)

    const { rowHandlers, buttonHandlers } = makeConversationRowHandlers({
      batchMode,
      renaming: isRenamingRoot,
      selectable,
      renamable: renamableRoot,
      selectConversationId: card.root.id,
      openConversationId: primaryTargetId,
      shouldSuppressClick,
      onToggleSelect,
      onOpenConversation,
      onOpenPinnedNoClose,
      onOpenSplit,
      onStartRename: () => onStartRename(card.root),
    })

    const prependItems: RowMenuPrependItem[] = [
      {
        key: 'open-split',
        icon: 'panel-right',
        label: t('shell.sidebar.openInRightSplit'),
        shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>,
        onSelect: () => onOpenSplit(card.targetConversationId),
      },
    ]

    const isHeadActionsOnly = rootPresence.paneTag === null && !status.hasLight && !(batchMode || isRenamingRoot)
    const hasMetaTrailing = showUpdatedTime || showDescendantToggle

    const rowItem = (
      <WorkingSetRow
        ref={rowRef}
        data-conversation-id={card.root.id}
        data-swipe-ignore={swipeEnabled ? 'true' : undefined}
        data-located={isLocatedRoot ? 'true' : undefined}
        quiet={card.bucket === 'quiet'}
        active={rootPresence.active}
        split={rootPresence.splitSecondary}
        selected={selected}
        located={isLocatedRoot}
        renaming={isRenamingRoot}
        className={`nav-item sidebar-overview-item sidebar-overview-item-${card.bucket}${card.root.pinned ? ' sidebar-overview-item-pinned' : ''}${presenceNavClassSuffix(rootPresence)}${isBranchActive ? ' sidebar-overview-item-branch' : ''}${batchMode ? ' is-batch-mode' : ''}${swipeUi !== null ? ' is-swiping' : ''}`}
        style={
          swipeUi !== null
            ? { transform: `translate3d(${swipeUi.offsetPx}px, 0, 0)` }
            : undefined
        }
        {...rowHandlers}
        {...contextMenu.triggerProps}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        headClassName="sidebar-overview-head"
        leading={
          batchMode ? (
            <ConversationBatchCheckbox
              className="sidebar-batch-check"
              checkboxClassName="sidebar-batch-checkbox"
              conversationId={card.root.id}
              titleText={titleText}
              selectable={selectable}
              selected={selected}
              onToggleSelect={(id) => onToggleSelect(id)}
            />
          ) : undefined
        }
        titleSlot={
          isRenamingRoot ? (
            <InlineTitleInput
              titleDraft={titleDraft}
              pending={renamePending}
              ariaLabel={t('shell.sidebar.renameConversation')}
              onDraftChange={onTitleDraftChange}
              onCommit={() => onCommitRename(card.root)}
              onCancel={() => onCancelRename(card.root.id)}
            />
          ) : undefined
        }
        title={titleText}
        titleLeading={
          card.root.pinned ? (
            <HelmxIcon name="pin" size={11} className="sidebar-pin-indicator" aria-hidden="true" />
          ) : undefined
        }
        triggerClassName="nav-item-main nav-open sidebar-overview-open"
        titleClassName="nav-item-label"
        triggerProps={{
          ...buttonHandlers,
          'aria-current': !batchMode && rootPresence.active ? 'page' : undefined,
          'aria-pressed': batchMode ? selected : undefined,
          'aria-label': batchMode ? batchToggleLabel(titleText, t) : undefined,
          disabled: batchMode && !selectable,
          title: titleText,
        }}
        headMetaClassName={
          isHeadActionsOnly
            ? 'nav-item-meta sidebar-overview-head-meta sidebar-overview-head-meta-actions-only'
            : 'nav-item-meta sidebar-overview-head-meta'
        }
        headLeading={rootPresence.paneTag !== null ? <SidebarPaneTag paneTag={rootPresence.paneTag} /> : undefined}
        statusSlotClassName="sidebar-status-slot"
        status={
          status.hasLight ? (
            <ConversationStatusLight
              conv={status.conv}
              background={status.background}
              aggregate={status.aggregate}
              showDone={status.showDone}
            />
          ) : undefined
        }
        actionsClassName="nav-item-row-actions"
        actions={
          batchMode || isRenamingRoot ? undefined : (
            <ConversationRowActionsMenu
              conversation={card.root}
              enableDelete
              prependItems={prependItems}
              onRequestRename={renamableRoot ? () => onStartRename(card.root) : undefined}
              triggerTabIndex={-1}
              contextMenu={contextMenu.menuProps}
            />
          )
        }
        metaClassName="sidebar-overview-meta"
        metaTextClassName="sidebar-overview-meta-text"
        meta={
          hasMetaContent ? (
            <>
              {interleaveMetaSeparators(leadingParts, 'sep')}
              {runningNode}
              {runningNode === null && leadingParts.length > 0 && trailingParts.length > 0 && (
                <span className="sidebar-overview-meta-sep" aria-hidden="true">
                  ·
                </span>
              )}
              {interleaveMetaSeparators(trailingParts, 'trail-sep')}
            </>
          ) : undefined
        }
        metaTrailing={
          hasMetaTrailing ? (
            <>
              {showUpdatedTime && <ConversationUpdatedTime updatedAt={card.root.updatedAt} />}
              {showDescendantToggle && (
                <Tooltip
                  content={
                    subtreeSignals.length > 0 ? `${descToggleLabel} · ${subtreeSignals.join(' · ')}` : descToggleLabel
                  }
                  side="top"
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`sidebar-overview-desc-toggle tabular-nums${expanded ? ' is-expanded' : ''}${card.hasError ? ' is-error' : card.hasWaiting ? ' is-warn' : activeDescendantCount > 0 ? ' is-active' : ''}`}
                    aria-expanded={expanded}
                    aria-label={descToggleLabel}
                    onClick={(e) => {
                      e.stopPropagation()
                      onToggleExpanded(card.root.id)
                    }}
                  >
                    <HelmxIcon name="git-branch" size={10} />
                    <span>{String(card.descendants.length)}</span>
                  </button>
                </Tooltip>
              )}
            </>
          ) : undefined
        }
      />
    )

    const swipeThreshold = resolveRowSwipeCommitThreshold(260)
    const swipeBackdrop =
      swipeUi !== null && Math.abs(swipeUi.offsetPx) > 4 ? (
        <div
          className={`sidebar-swipe-backdrop sidebar-swipe-${swipeUi.direction}${swipeUi.pastThreshold ? ' is-ready' : ''}`}
          data-swipe-threshold={swipeThreshold}
          aria-hidden="true"
        >
          {swipeUi.direction === 'left' ? (
            <span className="sidebar-swipe-cue">
              <HelmxIcon name="archive" size={13} />
              <span>
                {swipeUi.pastThreshold
                  ? t('shell.sidebar.swipeArchiveRelease')
                  : t('shell.sidebar.swipeArchive')}
              </span>
            </span>
          ) : (
            <span className="sidebar-swipe-cue">
              <HelmxIcon name={card.root.pinned ? 'pin-off' : 'pin'} size={13} />
              <span>
                {card.root.pinned
                  ? swipeUi.pastThreshold
                    ? t('shell.sidebar.swipeUnpinRelease')
                    : t('shell.sidebar.swipeUnpin')
                  : swipeUi.pastThreshold
                    ? t('shell.sidebar.swipePinRelease')
                    : t('shell.sidebar.swipePin')}
              </span>
            </span>
          )}
        </div>
      ) : null

    const previewDisabled = batchMode || isRenamingRoot || contextMenu.open || swipeUi !== null

    return (
      <div className="sidebar-overview-tree">
        <Tooltip
          side="right"
          align="start"
          sideOffset={8}
          delayDuration={450}
          open={previewDisabled ? false : hoverPreviewOpen}
          onOpenChange={(next) => {
            if (!previewDisabled) setHoverPreviewOpen(next)
          }}
          className="sidebar-hover-preview-tooltip"
          content={
            <SidebarHoverPreviewContent
              card={card}
              statusText={statusSummaryText}
              readConversationCache={readConversationCache}
            />
          }
        >
          <div className="sidebar-swipe-row">
            {swipeBackdrop}
            {rowItem}
          </div>
        </Tooltip>

        {descendantSlice.visible.length > 0 && (
          <div className="sidebar-overview-descendants">
            {descendantSlice.visible.map((descendant) => (
              <SidebarWorkingSetDescendantRow
                key={descendant.conv.id}
                descendant={descendant}
                store={store}
                viewedConversationIds={viewedConversationIds}
                batchMode={batchMode}
                selectable={selectable}
                rootConversationId={card.root.id}
                renaming={renamingId === descendant.conv.id}
                titleDraft={titleDraft}
                renamePending={renamePending}
                located={locatedConversationId === descendant.conv.id}
                onTitleDraftChange={onTitleDraftChange}
                onStartRename={onStartRename}
                onCommitRename={onCommitRename}
                onCancelRename={onCancelRename}
                onOpenConversation={onOpenConversation}
                onOpenPinnedNoClose={onOpenPinnedNoClose}
                onOpenSplit={onOpenSplit}
                onToggleSelect={onToggleSelect}
              />
            ))}
          </div>
        )}
      </div>
    )
  },
  (prev, next) =>
    prev.card === next.card &&
    prev.descendantSlice === next.descendantSlice &&
    prev.expanded === next.expanded &&
    sameSidebarPresence(prev.store, next.store) &&
    prev.viewedConversationIds === next.viewedConversationIds &&
    prev.hideProfileMeta === next.hideProfileMeta &&
    prev.hideNodeMeta === next.hideNodeMeta &&
    prev.batchMode === next.batchMode &&
    prev.selected === next.selected &&
    prev.renamingId === next.renamingId &&
    (prev.renamingId === null && next.renamingId === null
      ? true
      : prev.titleDraft === next.titleDraft && prev.renamePending === next.renamePending) &&
    prev.locatedConversationId === next.locatedConversationId &&
    prev.onOpenConversation === next.onOpenConversation &&
    prev.onOpenPinnedNoClose === next.onOpenPinnedNoClose &&
    prev.onOpenSplit === next.onOpenSplit &&
    prev.onToggleExpanded === next.onToggleExpanded &&
    prev.onToggleSelect === next.onToggleSelect,
)

interface SidebarWorkingSetDescendantRowProps {
  descendant: OverviewDescendant
  store: SidebarStoreView
  viewedConversationIds: ReadonlySet<number>
  batchMode: boolean
  selectable: boolean
  rootConversationId: number
  renaming: boolean
  titleDraft: string
  renamePending: boolean
  located: boolean
  onTitleDraftChange: (next: string) => void
  onStartRename: (conv: ConversationSummary) => void
  onCommitRename: (conv: ConversationSummary) => void
  onCancelRename: (convId: number) => void
  onOpenConversation: (conversationId: number, opts?: { pinned?: boolean }) => void
  onOpenPinnedNoClose: (conversationId: number) => void
  onOpenSplit: (conversationId: number) => void
  onToggleSelect: (conversationId: number, shiftKey?: boolean) => void
}

const SidebarWorkingSetDescendantRow = memo(
  function SidebarWorkingSetDescendantRow({
    descendant,
    store,
    viewedConversationIds,
    batchMode,
    selectable,
    rootConversationId,
    renaming,
    titleDraft,
    renamePending,
    located,
    onTitleDraftChange,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onOpenConversation,
    onOpenPinnedNoClose,
    onOpenSplit,
    onToggleSelect,
  }: SidebarWorkingSetDescendantRowProps): ReactNode {
    const { t } = useWebLocale()
    const presence = getConversationPresence(store, descendant.conv.id)
    const { titleText, anchor: chipAnchor, status } = buildConversationDescendantModel(
      descendant,
      viewedConversationIds,
      t,
    )
    const renamable = isConversationRenamable(descendant.conv)
    const subtreeCount = descendant.subtreeDescendantCount ?? 0
    const descendantBranchLabel = t('shell.sidebar.overviewDirectSubBadge', { count: subtreeCount })
    const descendantSignals = [
      (descendant.subtreeErrorCount ?? 0) > 0
        ? t('shell.sidebar.overviewSubtreeError', { count: descendant.subtreeErrorCount ?? 0 })
        : '',
      (descendant.subtreeWaitingCount ?? 0) > 0
        ? t('shell.sidebar.overviewSubtreeWaiting', { count: descendant.subtreeWaitingCount ?? 0 })
        : '',
    ].filter(Boolean)
    const descendantMetaTitle =
      descendantSignals.length > 0 ? `${descendantBranchLabel} · ${descendantSignals.join(' · ')}` : descendantBranchLabel

    const { rowHandlers, buttonHandlers } = makeConversationRowHandlers({
      batchMode,
      renaming,
      selectable,
      renamable,
      selectConversationId: rootConversationId,
      openConversationId: descendant.conv.id,
      shouldSuppressClick: () => false,
      onToggleSelect,
      onOpenConversation,
      onOpenPinnedNoClose,
      onOpenSplit,
      onStartRename: () => onStartRename(descendant.conv),
    })
    const hasActions = hasConversationRowActions({
      conversation: descendant.conv,
      enableDelete: true,
      prependItemsCount: 1,
    })
    const contextMenu = useContextMenuTrigger({
      returnFocusSelector: '.nav-open',
      disabled: batchMode || renaming || !hasActions,
    })

    const hasDescLeading = subtreeCount > 0 || chipAnchor !== undefined || presence.paneTag !== null
    const descLeading = hasDescLeading ? (
      <>
        {subtreeCount > 0 && (
          <span
            className={`sidebar-overview-desc-children tabular-nums${(descendant.subtreeActiveCount ?? 0) > 0 ? ' is-active' : ''}`}
            title={descendantMetaTitle}
          >
            <HelmxIcon name="git-branch" size={9} /> {subtreeCount}
          </span>
        )}
        {chipAnchor !== undefined && (
          <ElapsedTimer
            since={chipAnchor.since}
            className={`sidebar-overview-desc-time mono tabular-nums${chipAnchor.kind === 'waiting' ? ' is-warn' : ''}`}
          />
        )}
        <SidebarPaneTag paneTag={presence.paneTag} />
      </>
    ) : undefined

    const prependItems: RowMenuPrependItem[] = [
      {
        key: 'open-split',
        icon: 'panel-right',
        label: t('shell.sidebar.openInRightSplit'),
        shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>,
        onSelect: () => onOpenSplit(descendant.conv.id),
      },
    ]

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
            ariaLabel={t('shell.sidebar.renameConversation')}
            onDraftChange={onTitleDraftChange}
            onCommit={() => onCommitRename(descendant.conv)}
            onCancel={() => onCancelRename(descendant.conv.id)}
          />
        ) : (
          <button
            type="button"
            className="nav-item-main nav-open"
            {...buttonHandlers}
            aria-current={!batchMode && presence.active ? 'page' : undefined}
            disabled={batchMode && !selectable}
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
          leading={descLeading}
          status={status}
          actions={
            batchMode || renaming ? null : (
              <ConversationRowActionsMenu
                conversation={descendant.conv}
                enableDelete
                prependItems={prependItems}
                onRequestRename={renamable ? () => onStartRename(descendant.conv) : undefined}
                triggerTabIndex={-1}
                contextMenu={contextMenu.menuProps}
              />
            )
          }
        />
      </div>
    )
  },
  (prev, next) =>
    prev.descendant === next.descendant &&
    sameSidebarPresence(prev.store, next.store) &&
    prev.viewedConversationIds === next.viewedConversationIds &&
    prev.batchMode === next.batchMode &&
    prev.selectable === next.selectable &&
    prev.rootConversationId === next.rootConversationId &&
    prev.renaming === next.renaming &&
    (!prev.renaming && !next.renaming
      ? true
      : prev.titleDraft === next.titleDraft && prev.renamePending === next.renamePending) &&
    prev.located === next.located &&
    prev.onOpenConversation === next.onOpenConversation &&
    prev.onOpenPinnedNoClose === next.onOpenPinnedNoClose &&
    prev.onOpenSplit === next.onOpenSplit &&
    prev.onToggleSelect === next.onToggleSelect,
)

export function SidebarConversationList({
  store,
  background,
  viewedConversationIds,
  onNavigate,
}: SidebarConversationListProps): ReactNode {
  const { t } = useWebLocale()
  const { sseConnected } = useAuthConnection()
  const { assetsLoaded } = useProfilesSlice()
  const { openRightConversation, setSidebarWorkingSet } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const sectionIdPrefix = useId()

  const rovingContainerRef = useRef<HTMLDivElement | null>(null)

  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [groupBy, setGroupBy] = useState<SidebarGroupBy>(() => loadSidebarGroupBy())
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const [expandedCardIdList, setExpandedCardIdList] = usePersistedState<number[]>(
    'sidebar-expanded-trees',
    EMPTY_EXPANDED_IDS,
    { tier: 'session', parse: parsePositiveIntArray },
  )
  const expandedCardIds = useMemo<ReadonlySet<number>>(
    () => (expandedCardIdList.length === 0 ? EMPTY_EXPANDED_ID_SET : new Set(expandedCardIdList)),
    [expandedCardIdList],
  )
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const filterToggleRef = useRef<HTMLButtonElement | null>(null)

  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [titleDraft, setTitleDraft] = useState('')
  const [renamePendingId, setRenamePendingId] = useState<number | null>(null)
  const titleDraftRef = useRef('')
  titleDraftRef.current = titleDraft
  const [heldUnreadIds, setHeldUnreadIds] = useState<ReadonlySet<number>>(() => new Set())
  const heldUnreadTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const renamingIdRef = useRef(renamingId)
  renamingIdRef.current = renamingId
  const [locatedConversationId, setLocatedConversationId] = useState<number | null>(null)
  const pendingScrollTargetIdRef = useRef<number | null>(null)
  const pendingFocusLocateRef = useRef(false)
  const pendingRestoreFocusConvIdRef = useRef<number | null>(null)
  const [batchQuickBusy, setBatchQuickBusy] = useState(false)
  const lastBatchAnchorIdRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      for (const timer of heldUnreadTimersRef.current.values()) clearTimeout(timer)
      heldUnreadTimersRef.current.clear()
    },
    [],
  )

  const releaseHeldUnread = useCallback((conversationId: number) => {
    const timer = heldUnreadTimersRef.current.get(conversationId)
    if (timer !== undefined) clearTimeout(timer)
    heldUnreadTimersRef.current.delete(conversationId)
    setHeldUnreadIds((prev) => {
      if (!prev.has(conversationId)) return prev
      const next = new Set(prev)
      next.delete(conversationId)
      return next
    })
  }, [])

  const holdUnreadForDoubleClick = useCallback(
    (conversationId: number) => {
      const conversation = store.conversations.find((item) => item.id === conversationId)
      if (conversation?.unread !== true) return
      const existing = heldUnreadTimersRef.current.get(conversationId)
      if (existing !== undefined) clearTimeout(existing)
      setHeldUnreadIds((prev) => {
        if (prev.has(conversationId)) return prev
        const next = new Set(prev)
        next.add(conversationId)
        return next
      })
      const timer = setTimeout(() => {
        heldUnreadTimersRef.current.delete(conversationId)
        if (renamingIdRef.current === conversationId) return
        setHeldUnreadIds((prev) => {
          if (!prev.has(conversationId)) return prev
          const next = new Set(prev)
          next.delete(conversationId)
          return next
        })
      }, 750)
      heldUnreadTimersRef.current.set(conversationId, timer)
    },
    [store.conversations],
  )

  const effectiveConversations = useMemo(() => {
    if (heldUnreadIds.size === 0) return store.conversations
    return store.conversations.map((conversation) =>
      heldUnreadIds.has(conversation.id) && conversation.unread !== true
        ? { ...conversation, unread: true }
        : conversation,
    )
  }, [store.conversations, heldUnreadIds])

  const effectiveViewedConversationIds = useMemo(() => {
    if (heldUnreadIds.size === 0 && renamingId === null) return viewedConversationIds
    let changed = false
    const next = new Set(viewedConversationIds)
    for (const id of heldUnreadIds) {
      if (next.delete(id)) changed = true
    }
    if (renamingId !== null && next.delete(renamingId)) changed = true
    return changed ? next : viewedConversationIds
  }, [viewedConversationIds, heldUnreadIds, renamingId])

  const handleSelectGroupBy = useCallback((next: SidebarGroupBy): void => {
    setGroupBy(saveSidebarGroupBy(next))
    setGroupMenuOpen(false)
  }, [])

  const filterOpen = searchOpen || search !== ''
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  const activeConversationIds = useMemo(
    () => activeConversationIdsOf(store),
    [store.primaryTarget, store.rightTarget],
  )
  const focusedConversationId = useMemo(() => {
    const focused = resolveFocusedPanel(store.focusedPanel ?? 'primary', store.rightOpen ?? true)
    if (focused === 'split' && store.rightTarget?.kind === 'conversation') {
      return store.rightTarget.conversationId
    }
    if (store.primaryTarget.kind === 'conversation') {
      return store.primaryTarget.conversationId
    }
    return store.rightTarget?.kind === 'conversation' ? store.rightTarget.conversationId : null
  }, [store.focusedPanel, store.rightOpen, store.primaryTarget, store.rightTarget])

  const allCards = useMemo(
    () =>
      buildOverviewCards({
        conversations: effectiveConversations,
        background,
        profiles: store.profiles,
        plugins: store.plugins,
        viewedConversationIds: effectiveViewedConversationIds,
        t,
      }),
    [effectiveConversations, background, store.profiles, store.plugins, effectiveViewedConversationIds, t],
  )
  const archivedCount = useMemo(
    () =>
      buildArchivedOverviewCards({
        conversations: store.conversations,
        background,
        profiles: store.profiles,
        plugins: store.plugins,
      }).length,
    [store.conversations, background, store.profiles, store.plugins],
  )
  const standingsInput = useMemo(
    () => ({
      profiles: store.profiles,
      conversations: store.conversations,
      plugins: store.plugins,
      sidebarItems: store.groupedUi.sidebarItems,
      locale: store.locale,
    }),
    [store.profiles, store.conversations, store.plugins, store.groupedUi.sidebarItems, store.locale],
  )
  const agentStandings = useMemo(() => buildAgentStandings(standingsInput), [standingsInput])
  const newTopicCandidates = useMemo(() => buildNewTopicCandidates(standingsInput), [standingsInput])

  const workingSet = useMemo(
    () =>
      buildSidebarGroupedWorkingSet({
        groupBy,
        cards: allCards,
        activeConversationIds,
        agentStandings,
        query: search,
        t,
      }),
    [groupBy, allCards, activeConversationIds, agentStandings, search, t],
  )
  const cardGroups = workingSet.groups
  const { activeCollapsedKeys, toggleGroupCollapsed, normalizedQuery } = useCollapsibleGroups(search, {
    persistKey: 'sidebar-collapsed-groups',
    tier: 'local',
  })

  const toggleCardExpanded = useCallback(
    (rootConversationId: number): void => {
      setExpandedCardIdList((prev) =>
        prev.includes(rootConversationId)
          ? prev.filter((id) => id !== rootConversationId)
          : [...prev, rootConversationId],
      )
    },
    [setExpandedCardIdList],
  )

  const renderedCards = useMemo(
    () => cardGroups.flatMap((group) => (activeCollapsedKeys.has(group.key) ? [] : group.cards)),
    [cardGroups, activeCollapsedKeys],
  )
  const renderedRoots = useMemo(() => renderedCards.map((card) => card.root), [renderedCards])
  useEffect(() => {
    setSidebarWorkingSet(renderedCards.map((card) => card.targetConversationId))
  }, [renderedCards, setSidebarWorkingSet])

  const batch = useBulkArchive({
    renderedRoots,
    targetArchived: true,
    pushNotice: store.pushNotice,
    t,
  })

  useEffect(() => {
    if (!batch.batchMode) {
      lastBatchAnchorIdRef.current = null
    }
  }, [batch.batchMode])

  const orderedRenderedRootIds = useMemo(
    () => renderedRoots.map((c) => c.id),
    [renderedRoots],
  )
  const selectableIdSet = useMemo(() => new Set(batch.selectableIds), [batch.selectableIds])

  const handleToggleSelectWithShift = useCallback(
    (id: number, shiftKey = false) => {
      if (shiftKey && lastBatchAnchorIdRef.current !== null && lastBatchAnchorIdRef.current !== id) {
        const rangeIds = resolveShiftRangeIds(
          orderedRenderedRootIds,
          lastBatchAnchorIdRef.current,
          id,
          selectableIdSet,
        )
        for (const targetId of rangeIds) {
          if (!batch.selectedIds.has(targetId)) {
            batch.toggleSelect(targetId)
          }
        }
        lastBatchAnchorIdRef.current = id
        return
      }
      batch.toggleSelect(id)
      lastBatchAnchorIdRef.current = id
    },
    [orderedRenderedRootIds, selectableIdSet, batch],
  )

  const handleToggleGroupSelect = useCallback(
    (groupCards: ReadonlyArray<OverviewCard>) => {
      const groupSelectable = groupCards
        .map((c) => c.root.id)
        .filter((id) => selectableIdSet.has(id))
      if (groupSelectable.length === 0) return
      const allSelected = groupSelectable.every((id) => batch.selectedIds.has(id))
      for (const id of groupSelectable) {
        const isSelected = batch.selectedIds.has(id)
        if (allSelected ? isSelected : !isSelected) {
          batch.toggleSelect(id)
        }
      }
    },
    [selectableIdSet, batch],
  )

  const selectedConversations = useMemo(
    () => renderedRoots.filter((conv) => batch.selectedIds.has(conv.id)),
    [renderedRoots, batch.selectedIds],
  )
  const batchPinnableSelected = useMemo(
    () => selectedConversations.filter((conv) => isConversationPinnable(conv)),
    [selectedConversations],
  )
  const batchPinTargetState = useMemo(
    () => batchPinnableSelected.some((conv) => !conv.pinned),
    [batchPinnableSelected],
  )
  const batchUnreadSelected = useMemo(
    () => selectedConversations.filter((conv) => conv.unread),
    [selectedConversations],
  )

  const handleBatchPinToggle = useCallback(async () => {
    if (batchQuickBusy || batchPinnableSelected.length === 0) return
    const nextPinned = batchPinTargetState
    const targets = batchPinnableSelected.filter((conv) => Boolean(conv.pinned) !== nextPinned)
    if (targets.length === 0) return
    setBatchQuickBusy(true)
    try {
      const results = await Promise.allSettled(
        targets.map((conv) => conversationsApi.patch(conv.id, { pinned: nextPinned })),
      )
      const fulfilled = results.filter((r) => r.status === 'fulfilled').length
      if (fulfilled > 0) {
        store.pushNotice({
          type: 'notification',
          level: 'info',
          title: nextPinned
            ? t('shell.sidebar.batchPinCompleted', { count: fulfilled })
            : t('shell.sidebar.batchUnpinCompleted', { count: fulfilled }),
        })
      }
      if (fulfilled < targets.length) {
        store.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('shell.sidebar.batchPinFailed'),
        })
      }
      batch.exitBatchMode()
    } finally {
      setBatchQuickBusy(false)
    }
  }, [batchQuickBusy, batchPinnableSelected, batchPinTargetState, store, t, batch])

  const handleBatchMarkRead = useCallback(async () => {
    if (batchQuickBusy || batchUnreadSelected.length === 0) return
    setBatchQuickBusy(true)
    try {
      const results = await Promise.allSettled(
        batchUnreadSelected.map((conv) => conversationsApi.patch(conv.id, { unread: false })),
      )
      const fulfilled = results.filter((r) => r.status === 'fulfilled').length
      if (fulfilled > 0) {
        store.pushNotice({
          type: 'notification',
          level: 'info',
          title: t('shell.sidebar.batchReadCompleted', { count: fulfilled }),
        })
      }
      batch.exitBatchMode()
    } finally {
      setBatchQuickBusy(false)
    }
  }, [batchQuickBusy, batchUnreadSelected, store, t, batch])

  const descendantSlicesByRoot = useMemo(() => {
    const map = new Map<number, SidebarOverviewDescendantsSlice>()
    for (const card of renderedCards) {
      map.set(
        card.root.id,
        resolveSidebarOverviewDescendants({
          card,
          expanded: expandedCardIds.has(card.root.id),
          activeConversationIds,
          query: search,
        }),
      )
    }
    return map
  }, [renderedCards, expandedCardIds, activeConversationIds, search])

  const readConversationCache = useCallback(
    (id: number): { detail?: ConversationDetail; live?: ConversationLive } => {
      const liveState = externalStore?.zustand.getState().live
      return {
        detail: liveState?.conversationDetails[id],
        live: liveState?.conversationLives[id],
      }
    },
    [externalStore],
  )

  const openTarget = store.openTarget
  const openStandby = useCallback(
    (profileId: string, opts?: { flush?: boolean }) =>
      openStandbyWithFocus(
        { panel: 'primary', profileId },
        () => openAgentStandby({ openTarget }, profileId, onNavigate),
        opts,
      ),
    [openTarget, onNavigate],
  )
  const openConversation = useCallback(
    (conversationId: number, opts?: { pinned?: boolean }) => {
      holdUnreadForDoubleClick(conversationId)
      openTarget(
        { kind: 'conversation', conversationId },
        opts?.pinned ? { tabMode: 'pinned' } : undefined,
      )
      onNavigate?.()
    },
    [holdUnreadForDoubleClick, openTarget, onNavigate],
  )
  const openPinnedNoClose = useCallback(
    (conversationId: number) => {
      holdUnreadForDoubleClick(conversationId)
      openTarget({ kind: 'conversation', conversationId }, { tabMode: 'pinned' })
    },
    [holdUnreadForDoubleClick, openTarget],
  )
  const openSplit = useCallback(
    (conversationId: number) => {
      openRightConversation(conversationId)
      onNavigate?.()
    },
    [openRightConversation, onNavigate],
  )
  const openOverview = useCallback(
    (params?: Record<string, string>) => {
      openTarget(params !== undefined ? { kind: 'overview', params } : { kind: 'overview' })
      onNavigate?.()
    },
    [openTarget, onNavigate],
  )

  const handleStartRename = useCallback((conv: ConversationSummary) => {
    holdUnreadForDoubleClick(conv.id)
    titleDraftRef.current = conv.title
    setRenamingId(conv.id)
    setTitleDraft(conv.title)
  }, [holdUnreadForDoubleClick])

  const handleCommitRename = useCallback(
    async (conv: ConversationSummary) => {
      if (renamePendingId === conv.id) return
      const next = titleDraftRef.current.trim()
      if (next === '' || next === conv.title) {
        setRenamingId((cur) => (cur === conv.id ? null : cur))
        releaseHeldUnread(conv.id)
        return
      }
      setRenamePendingId(conv.id)
      try {
        await conversationsApi.patch(conv.id, { title: next })
        store.pushNotice({
          type: 'notification',
          level: 'info',
          title: t('shell.sidebar.renamedTitle'),
          body: next,
        })
        setRenamingId((cur) => (cur === conv.id ? null : cur))
        releaseHeldUnread(conv.id)
      } catch (err) {
        store.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('shell.sidebar.renameFailed'),
          body: err instanceof Error ? err.message : String(err),
        })
      } finally {
        setRenamePendingId((cur) => (cur === conv.id ? null : cur))
      }
    },
    [renamePendingId, releaseHeldUnread, store, t],
  )

  const handleCancelRename = useCallback((convId: number) => {
    pendingRestoreFocusConvIdRef.current = convId
    setRenamingId(null)
    releaseHeldUnread(convId)
  }, [releaseHeldUnread])

  useEffect(() => {
    const convId = pendingRestoreFocusConvIdRef.current
    if (convId === null || renamingId === convId) return
    pendingRestoreFocusConvIdRef.current = null
    const rowBtn = rovingContainerRef.current?.querySelector<HTMLButtonElement>(
      `[data-conversation-id="${convId}"] .nav-open`,
    )
    rowBtn?.focus({ preventScroll: true })
  }, [renamingId, rovingContainerRef])

  const handleSwipeArchive = useCallback(
    async (conv: ConversationSummary): Promise<void> => {
      try {
        await executeSingleArchiveWithUndo({
          conversation: conv,
          targetArchived: true,
          getConversation: externalStore?.getConversationSummary,
          pushNotice: store.pushNotice,
          t,
        })
      } catch (err) {
        store.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.row.archiveFailed'),
          body: t('conv.row.errorBody', {
            id: conv.id,
            error: err instanceof Error ? err.message : String(err),
          }),
        })
      }
    },
    [externalStore, store, t],
  )

  const handleSwipeTogglePin = useCallback(
    async (conv: ConversationSummary): Promise<void> => {
      const nextPinned = !conv.pinned
      try {
        await conversationsApi.patch(conv.id, { pinned: nextPinned })
        store.pushNotice({
          type: 'notification',
          level: 'info',
          title: nextPinned ? t('shell.sidebar.pinnedTitle') : t('shell.sidebar.unpinnedTitle'),
          body: conv.title || t('shell.conversationFallback', { id: conv.id }),
        })
      } catch (err) {
        store.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('shell.sidebar.pinFailed'),
          body: t('conv.row.errorBody', {
            id: conv.id,
            error: err instanceof Error ? err.message : String(err),
          }),
        })
      }
    },
    [store, t],
  )

  const scrollRowIntoView = useCallback(
    (targetId: number, focusButton: boolean) => {
      const container = rovingContainerRef.current
      if (container === null) return
      const row = container.querySelector<HTMLElement>(`[data-conversation-id="${targetId}"]`)
      if (row === null) return
      row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      if (focusButton) {
        row.querySelector<HTMLButtonElement>('.nav-open')?.focus({ preventScroll: true })
      }
      setLocatedConversationId(targetId)
    },
    [rovingContainerRef],
  )

  useEffect(() => {
    if (locatedConversationId === null) return
    const timer = setTimeout(() => setLocatedConversationId(null), 900)
    return () => clearTimeout(timer)
  }, [locatedConversationId])

  useEffect(() => {
    const pendingId = pendingScrollTargetIdRef.current
    if (pendingId === null) return
    const row = rovingContainerRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${pendingId}"]`)
    if (row == null) return
    pendingScrollTargetIdRef.current = null
    const shouldFocus = pendingFocusLocateRef.current
    pendingFocusLocateRef.current = false
    scrollRowIntoView(pendingId, shouldFocus)
  })

  // Auto-scroll active conversation into view when navigation target changes externally.
  const prevFocusedConvIdRef = useRef<number | null>(focusedConversationId)
  useEffect(() => {
    if (focusedConversationId === null || focusedConversationId === prevFocusedConvIdRef.current) {
      prevFocusedConvIdRef.current = focusedConversationId
      return
    }
    prevFocusedConvIdRef.current = focusedConversationId
    const row = rovingContainerRef.current?.querySelector<HTMLElement>(
      `[data-conversation-id="${focusedConversationId}"]`,
    )
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [focusedConversationId, rovingContainerRef])

  const handleLocateActiveConversation = useCallback(() => {
    const resolution = resolveLocateConversationTarget({
      activeConversationIds,
      focusedConversationId,
      allCards,
      groups: cardGroups,
      collapsedKeys: activeCollapsedKeys,
      expandedCardIds,
      searchActive: workingSet.searchActive,
      conversations: store.conversations,
    })
    if (resolution.kind === 'none') return
    if (resolution.kind === 'archived') {
      store.pushNotice({
        type: 'notification',
        level: 'info',
        title: t('shell.sidebar.locateUnavailableArchived'),
      })
      return
    }
    if (resolution.kind === 'automated') {
      store.pushNotice({
        type: 'notification',
        level: 'info',
        title: t('shell.sidebar.locateUnavailableAutomated'),
      })
      return
    }
    if (resolution.needsClearSearch) {
      setSearch('')
      setSearchOpen(false)
    }
    if (resolution.needsUncollapseGroup && resolution.groupKey !== null) {
      toggleGroupCollapsed(resolution.groupKey)
    }
    if (resolution.needsExpandTree) {
      setExpandedCardIdList((prev) =>
        prev.includes(resolution.rootId) ? prev : [...prev, resolution.rootId],
      )
    }
    pendingScrollTargetIdRef.current = resolution.targetId
    pendingFocusLocateRef.current = true
    if (!resolution.needsClearSearch && !resolution.needsUncollapseGroup && !resolution.needsExpandTree) {
      pendingScrollTargetIdRef.current = null
      pendingFocusLocateRef.current = false
      scrollRowIntoView(resolution.targetId, true)
    }
  }, [
    activeConversationIds,
    focusedConversationId,
    allCards,
    cardGroups,
    activeCollapsedKeys,
    expandedCardIds,
    workingSet.searchActive,
    store,
    t,
    toggleGroupCollapsed,
    setExpandedCardIdList,
    scrollRowIntoView,
  ])

  const dataReady = store.conversations.length > 0 || (assetsLoaded && sseConnected)
  const groupByOptions: ReadonlyArray<{ value: SidebarGroupBy; label: string; icon: string }> = [
    { value: 'status', label: t('shell.overview.groupByStatus'), icon: 'activity' },
    { value: 'project', label: t('shell.overview.groupByProject'), icon: 'folder' },
    { value: 'date', label: t('shell.sidebar.groupByDate'), icon: 'clock' },
    { value: 'profile', label: t('shell.overview.groupByProfile'), icon: 'bot' },
    { value: 'node', label: t('shell.overview.groupByNode'), icon: 'server' },
  ]
  const currentGroupLabel =
    groupByOptions.find((option) => option.value === groupBy)?.label ?? t('shell.overview.groupByStatus')
  const showListControls =
    workingSet.totalRootCount > 0 || archivedCount > 0 || filterOpen || batch.batchMode || cardGroups.length > 0
  const hasVisibleMatchedCards = cardGroups.some((group) => group.cards.length > 0)
  const showOverview = () => {
    const params = {
      ...(workingSet.searchActive ? { q: normalizedQuery } : {}),
      ...(groupBy === 'profile' || groupBy === 'node' || groupBy === 'project' ? { group: groupBy } : {}),
    }
    openOverview(Object.keys(params).length > 0 ? params : undefined)
  }
  const overviewActive = resolveSidebarTargetPresence(store, (target) => target.kind === 'overview').active

  const standbyPresence = resolveSidebarTargetPresence(store, (target) => target.kind === 'agent')
  const standbyStateClass = standbyPresence.active
    ? ' is-active'
    : standbyPresence.splitSecondary
      ? ' is-split'
      : ''
  const newTopicButtonClass = `sidebar-new-topic-btn${standbyStateClass}${standbyPresence.focused ? ' nav-item-focused' : ''}`

  return (
    <div className="sidebar-group sidebar-overview-group">
      <WorkingSetActionBar className="sidebar-topic-actions">
        <Button
          size="sm"
          icon="activity"
          aria-label={t('shell.overview.title')}
          aria-current={overviewActive ? 'page' : undefined}
          title={t(workingSet.searchActive ? 'shell.sidebar.viewMatchesInOverview' : 'shell.overview.title')}
          onClick={showOverview}
        >
          {t('shell.sidebar.overview')}
        </Button>
        <NewTopicButton
          variant="sidebar"
          className={newTopicButtonClass}
          candidates={newTopicCandidates}
          active={standbyPresence.active}
          onSelectProfile={openStandby}
        />
      </WorkingSetActionBar>
      {showListControls && (
        <WorkingSetControlRow
          className="sidebar-working-set-header"
          actionsClassName="sidebar-group-header-actions"
          start={
            <DropdownMenu open={groupMenuOpen} onOpenChange={setGroupMenuOpen}>
              <Tooltip content={t('shell.overview.groupByLabel')} side="top">
                <DropdownMenuTrigger asChild>
                  <WorkingSetGroupTrigger
                    className="sidebar-group-by-btn"
                    labelClassName="sidebar-group-by-label"
                    chevronClassName="sidebar-group-by-chevron"
                    label={currentGroupLabel}
                    aria-label={`${t('shell.overview.groupByLabel')}: ${currentGroupLabel}`}
                    aria-haspopup="menu"
                    aria-expanded={groupMenuOpen}
                  />
                </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuPortal>
                <DropdownMenuContent className="pane-more-popover" align="start" sideOffset={4}>
                  {groupByOptions.map((option) => {
                    const isSelected = groupBy === option.value
                    return (
                      <DropdownMenuItem
                        key={option.value}
                        icon={option.icon}
                        checked={isSelected}
                        data-group-by-option={option.value}
                        data-active={isSelected ? 'true' : undefined}
                        aria-checked={isSelected}
                        onSelect={() => handleSelectGroupBy(option.value)}
                      >
                        {option.label}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </DropdownMenu>
          }
          actions={
            <>
              {focusedConversationId !== null && workingSet.totalRootCount > 0 && (
                <Tooltip content={t('shell.sidebar.locateCurrent')} side="top">
                  <IconButton
                    variant="ghost"
                    size="sm"
                    className="sidebar-header-icon-btn sidebar-locate-btn"
                    icon={<HelmxIcon name="arrow-down-to-line" size={13} />}
                    aria-label={t('shell.sidebar.locateCurrent')}
                    onClick={handleLocateActiveConversation}
                  />
                </Tooltip>
              )}
              <Tooltip
                content={filterOpen ? t('shell.agents.collapseFilters') : t('shell.sidebar.overviewFilter')}
                side="top"
              >
                <IconButton
                  ref={filterToggleRef}
                  variant="ghost"
                  size="sm"
                  className="sidebar-header-icon-btn sidebar-filter-toggle"
                  icon={<HelmxIcon name="list-filter" size={13} />}
                  aria-label={t('shell.sidebar.overviewFilter')}
                  active={filterOpen}
                  onClick={() => {
                    if (filterOpen) {
                      setSearch('')
                      setSearchOpen(false)
                    } else {
                      setSearchOpen(true)
                    }
                  }}
                />
              </Tooltip>
              <Tooltip content={batchModeToggleLabel(batch.batchMode, t)} side="top">
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="sidebar-header-icon-btn sidebar-batch-toggle"
                  icon={<HelmxIcon name="check-square" size={13} />}
                  aria-label={batchModeToggleLabel(batch.batchMode, t)}
                  active={batch.batchMode}
                  disabled={batch.deleting || batch.archiving || batchQuickBusy}
                  onClick={batch.toggleBatchMode}
                />
              </Tooltip>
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
            if (e.defaultPrevented || isImeComposingEvent(e)) return
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
            if (e.key === 'ArrowDown') {
              const first = rovingContainerRef.current?.querySelector<HTMLButtonElement>('.nav-item-main.nav-open')
              if (first) {
                e.preventDefault()
                first.focus()
              }
              return
            }
            if (e.key === 'Enter' && workingSet.searchActive && !batch.batchMode) {
              e.preventDefault()
              showOverview()
              return
            }
            if (e.key !== 'Escape') return
            e.preventDefault()
            e.stopPropagation()
            if (search !== '') {
              setSearch('')
            } else {
              setSearchOpen(false)
              filterToggleRef.current?.focus({ preventScroll: true })
            }
          }}
        />
      )}

      {batch.batchMode && (
        <>
          <ConversationBatchBar
            className="sidebar-batch-bar"
            batch={batch}
            exitTitle={t('shell.agents.exitBulk')}
          />
          {batch.selectedIds.size > 0 && (
            <div className="sidebar-batch-quick-actions">
              {batchPinnableSelected.length > 0 && (
                <Button
                  size="xs"
                  variant="secondary"
                  icon={batchPinTargetState ? 'pin' : 'pin-off'}
                  pending={batchQuickBusy}
                  disabled={batch.deleting || batch.archiving}
                  onClick={() => void handleBatchPinToggle()}
                >
                  {batchPinTargetState
                    ? t('shell.sidebar.batchPin', { count: batchPinnableSelected.length })
                    : t('shell.sidebar.batchUnpin', { count: batchPinnableSelected.length })}
                </Button>
              )}
              {batchUnreadSelected.length > 0 && (
                <Button
                  size="xs"
                  variant="secondary"
                  icon="check"
                  pending={batchQuickBusy}
                  disabled={batch.deleting || batch.archiving}
                  onClick={() => void handleBatchMarkRead()}
                >
                  {t('shell.sidebar.batchRead', { count: batchUnreadSelected.length })}
                </Button>
              )}
            </div>
          )}
        </>
      )}

      {!dataReady ? (
        <LoadingState label={t('shell.overview.loading')} iconSize={12} className="sidebar-search-empty" />
      ) : !workingSet.searchActive && workingSet.totalRootCount === 0 && cardGroups.length === 0 ? (
        <EmptyState
          compact
          className="sidebar-overview-empty"
          title={t('shell.sidebar.overviewEmpty')}
        />
      ) : cardGroups.length === 0 ? (
        <EmptyState compact className="sidebar-search-empty" title={t('shell.overview.emptyFiltered')} />
      ) : (
        <WorkingSetList
          ref={rovingContainerRef}
          variant="sections"
          className="sidebar-overview-sections"
          itemSelector={SIDEBAR_WORKING_SET_ROVING_SELECTOR}
          rowSelector={SIDEBAR_WORKING_SET_ROW_SELECTOR}
          rowActionSelector={SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR}
          onKeyDown={(event) => {
            handleSidebarNavKeys(event)
          }}
        >
          {cardGroups.map((group) => {
            if (
              group.kind === 'profile' &&
              group.cards.length === 0 &&
              group.canCreateConversation === true &&
              group.profileId !== undefined
            ) {
              const profileId = group.profileId
              return (
                <WorkingSetSection
                  key={group.key}
                  className="sidebar-overview-section sidebar-overview-section-profile sidebar-overview-section-empty-profile"
                  data-group-key={group.key}
                  headClassName="sidebar-overview-section-head"
                  toggleClassName="sidebar-overview-section-toggle sidebar-overview-section-empty-agent"
                  titleClassName="sidebar-overview-section-title"
                  title={group.label}
                  collapsible={false}
                  open={false}
                  toggleTitle={t('shell.agents.newTopicUnder', { label: group.label })}
                  toggleProps={{
                    'aria-label': t('shell.agents.newTopicUnder', { label: group.label }),
                  }}
                  badge={
                    <span className="sidebar-section-plus-slot" aria-hidden="true">
                      <HelmxIcon name="plus" size={13} className="sidebar-overview-section-plus" />
                    </span>
                  }
                  onToggle={() => openStandby(profileId)}
                />
              )
            }

            const collapsed = activeCollapsedKeys.has(group.key)
            const headingId = `${sectionIdPrefix}-${group.key}`
            const showCount = group.kind !== 'profile' || collapsed
            const groupSelectableIds = batch.batchMode
              ? group.cards.map((c) => c.root.id).filter((id) => selectableIdSet.has(id))
              : []
            const allGroupSelected =
              groupSelectableIds.length > 0 && groupSelectableIds.every((id) => batch.selectedIds.has(id))
            const showGroupBatchCheck = batch.batchMode && !collapsed && groupSelectableIds.length > 0
            const showProfileNewTopic =
              group.kind === 'profile' && group.canCreateConversation === true && group.profileId !== undefined
            const sectionActions =
              showGroupBatchCheck || showProfileNewTopic ? (
                <>
                  {showGroupBatchCheck && (
                    <Tooltip
                      content={t(
                        allGroupSelected ? 'shell.sidebar.deselectGroup' : 'shell.sidebar.selectGroup',
                        { label: group.label },
                      )}
                      side="top"
                    >
                      <IconButton
                        variant="ghost"
                        size="xs"
                        tabIndex={-1}
                        className={`sidebar-group-batch-check${allGroupSelected ? ' is-all-selected' : ''}`}
                        icon={<HelmxIcon name={allGroupSelected ? 'check-square' : 'square'} size={12} />}
                        aria-label={t(
                          allGroupSelected ? 'shell.sidebar.deselectGroup' : 'shell.sidebar.selectGroup',
                          { label: group.label },
                        )}
                        aria-pressed={allGroupSelected}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleToggleGroupSelect(group.cards)
                        }}
                      />
                    </Tooltip>
                  )}
                  {showProfileNewTopic && (
                    <Tooltip content={t('shell.agents.newTopicUnder', { label: group.label })} side="top">
                      <IconButton
                        variant="ghost"
                        size="xs"
                        tabIndex={-1}
                        className="sidebar-section-new-topic-btn"
                        icon={<HelmxIcon name="plus" size={13} />}
                        aria-label={t('shell.agents.newTopicUnder', { label: group.label })}
                        onClick={(e) => {
                          e.stopPropagation()
                          openStandby(group.profileId!)
                        }}
                      />
                    </Tooltip>
                  )}
                </>
              ) : undefined

            return (
              <WorkingSetSection
                key={group.key}
                className={`sidebar-overview-section sidebar-overview-section-${group.kind}${group.bucket ? ` sidebar-overview-section-${group.bucket}` : ''}`}
                data-group-key={group.key}
                aria-labelledby={headingId}
                headClassName="sidebar-overview-section-head"
                toggleId={headingId}
                toggleClassName="sidebar-overview-section-toggle"
                toggleTitle={group.kind === 'project' && group.projectKey ? group.projectKey : undefined}
                titleClassName="sidebar-overview-section-title"
                chevronClassName="sidebar-overview-section-chevron"
                countClassName="sidebar-overview-section-count"
                title={group.label}
                monoTitle={group.kind === 'node' && group.nodeId !== 'local'}
                open={!collapsed}
                onToggle={() => toggleGroupCollapsed(group.key)}
                leading={
                  group.kind === 'pinned' ? (
                    <HelmxIcon name="pin" size={11} className="sidebar-overview-section-pin" />
                  ) : undefined
                }
                count={showCount ? group.cards.length : undefined}
                actions={sectionActions}
              >
                <WorkingSetList className="sidebar-overview-list" keyboardNav={false}>
                  {group.cards.map((card) => (
                    <SidebarWorkingSetTreeItem
                      key={card.root.id}
                      card={card}
                      descendantSlice={descendantSlicesByRoot.get(card.root.id) ?? EMPTY_DESCENDANT_SLICE}
                      expanded={expandedCardIds.has(card.root.id)}
                      store={store}
                      viewedConversationIds={effectiveViewedConversationIds}
                      hideProfileMeta={groupBy === 'profile'}
                      hideNodeMeta={groupBy === 'node'}
                      batchMode={batch.batchMode}
                      selected={batch.selectedIds.has(card.root.id)}
                      renamingId={renamingId}
                      titleDraft={titleDraft}
                      renamePending={
                        renamePendingId !== null &&
                        (renamePendingId === card.root.id ||
                          card.descendants.some((d) => d.conv.id === renamePendingId))
                      }
                      locatedConversationId={locatedConversationId}
                      readConversationCache={readConversationCache}
                      onTitleDraftChange={setTitleDraft}
                      onStartRename={handleStartRename}
                      onCommitRename={handleCommitRename}
                      onCancelRename={handleCancelRename}
                      onSwipeArchive={handleSwipeArchive}
                      onSwipeTogglePin={handleSwipeTogglePin}
                      onOpenConversation={openConversation}
                      onOpenPinnedNoClose={openPinnedNoClose}
                      onOpenSplit={openSplit}
                      onToggleExpanded={toggleCardExpanded}
                      onToggleSelect={handleToggleSelectWithShift}
                    />
                  ))}
                </WorkingSetList>
              </WorkingSetSection>
            )
          })}
        </WorkingSetList>
      )}

      {!workingSet.searchActive && workingSet.omittedQuietCount > 0 && (
        <button
          type="button"
          className="sidebar-view-all-btn"
          onClick={showOverview}
        >
          <span>{t('shell.sidebar.viewAllConversations', { count: workingSet.totalRootCount })}</span>
          <HelmxIcon name="arrow-right" size={12} />
        </button>
      )}

      {workingSet.searchActive && (hasVisibleMatchedCards || archivedCount > 0) && (
        <button type="button" className="sidebar-view-all-btn" onClick={showOverview}>
          <span>{t('shell.sidebar.viewMatchesInOverview')}</span>
          {!batch.batchMode && <Kbd size="sm" desktopOnly>Enter</Kbd>}
        </button>
      )}

      {!workingSet.searchActive && archivedCount > 0 && (
        <button
          type="button"
          className="sidebar-view-all-btn sidebar-view-archived-btn"
          onClick={() => openOverview({ bucket: 'archived' })}
        >
          <span>{t('shell.sidebar.viewArchivedConversations', { count: archivedCount })}</span>
          <HelmxIcon name="arrow-right" size={12} />
        </button>
      )}
    </div>
  )
}
